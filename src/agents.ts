import { resolve, sep } from "node:path";
import { Agent, Cursor, CursorAgentError, type ModelSelection, type Run, type RunResult, type TokenUsage } from "@cursor/sdk";
import * as z from "zod";
import * as log from "./log.ts";

export interface AgentMeta {
  model: string;
  agentId?: string;
  runIds: string[];
  latencyMs: number;
  usage?: TokenUsage;
  costCents?: { raw: number; charged: number };
}

export type AgentOutcome<T> = { ok: true; value: T; meta: AgentMeta } | { ok: false; error: string; meta: AgentMeta };

export interface AgentRequest<T> {
  apiKey: string;
  model: string;
  name: string;
  /** Repository worktree at the merged revision; the agent's primary workspace. */
  cwd: string;
  /** Extra read-only folder holding the PR diff and other context files. */
  contextDir: string;
  prompt: string;
  schema: z.ZodType<T>;
  timeoutMs: number;
}

/** Accepts a plain model id or a JSON ModelSelection such as {"id":"composer-2.5","params":[...]}. */
export function parseModel(value: string): ModelSelection {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return { id: trimmed };
  const parsed = z
    .object({ id: z.string().min(1), params: z.array(z.object({ id: z.string(), value: z.string() })).optional() })
    .parse(JSON.parse(trimmed));
  return parsed;
}

/** Fails fast with the valid ids when a configured model is not available to the API key. */
export async function checkModels(apiKey: string, models: string[]): Promise<void> {
  let available: Awaited<ReturnType<typeof Cursor.models.list>>;
  try {
    available = await Cursor.models.list({ apiKey });
  } catch (err) {
    log.warning(`Could not list Cursor models to validate configuration: ${log.errorMessage(err)}`);
    return;
  }
  const known = new Set(available.flatMap((m) => [m.id, ...(m.aliases ?? [])]));
  const missing = models.map((m) => parseModel(m).id).filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new Error(
      `model(s) not available to this Cursor API key: ${missing.join(", ")}. Available: ${available.map((m) => m.id).join(", ")}`,
    );
  }
}

const READ_ONLY_TOOLS = ["read", "grep", "glob", "ls"];

function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(a.reasoningTokens !== undefined || b.reasoningTokens !== undefined
      ? { reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0) }
      : {}),
  };
}

/** Pulls a JSON object out of a final reply, tolerating a Markdown code fence or surrounding prose. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fences = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
  candidates.push(...fences.reverse());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  throw new Error("final reply contains no JSON object");
}

async function waitWithTimeout(run: Run, timeoutMs: number): Promise<RunResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`agent run timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  });
  try {
    return await Promise.race([run.wait(), timeout]);
  } catch (err) {
    if (run.supports("cancel")) await run.cancel().catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function within(path: string, roots: string[]): boolean {
  const target = resolve(path);
  return roots.some((root) => target === root || target.startsWith(root + sep));
}

/**
 * Runs one independent, read-only local agent and validates its final reply
 * as JSON against `schema`, asking once for a corrected reply if it does not match.
 */
export async function runAgent<T>(request: AgentRequest<T>): Promise<AgentOutcome<T>> {
  const started = performance.now();
  const meta: AgentMeta = { model: request.model, runIds: [], latencyMs: 0 };
  const roots = [resolve(request.cwd), resolve(request.contextDir)];
  let agent: Awaited<ReturnType<typeof Agent.create>> | undefined;
  const fail = (error: string): AgentOutcome<T> => {
    meta.latencyMs = Math.round(performance.now() - started);
    return { ok: false, error, meta };
  };

  try {
    agent = await Agent.create({
      apiKey: request.apiKey,
      model: parseModel(request.model),
      name: request.name,
      tools: READ_ONLY_TOOLS,
      local: {
        cwd: request.cwd,
        dirs: [request.contextDir],
        settingSources: [],
        onToolApproval: async (approval) =>
          approval.kind === "read" && within(approval.path, roots)
            ? { kind: "approved" }
            : { kind: "rejected", reason: "This agent has read-only access to the repository and PR context." },
      },
    });
    meta.agentId = agent.agentId;

    let message = request.prompt;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const run = await agent.send(message);
      meta.runIds.push(run.id);
      log.info(`  [${request.name}] agent ${agent.agentId} run ${run.id} started`);
      const result = await waitWithTimeout(run, request.timeoutMs);
      meta.usage = addUsage(meta.usage, result.usage);
      if (result.status !== "finished") {
        return fail(`run ${result.status}${result.error ? `: ${result.error.message}` : ""}`);
      }
      let problem: string;
      try {
        const parsed = request.schema.safeParse(extractJson(result.result ?? ""));
        if (parsed.success) {
          meta.latencyMs = Math.round(performance.now() - started);
          return { ok: true, value: parsed.data, meta };
        }
        problem = z.prettifyError(parsed.error);
      } catch (err) {
        problem = log.errorMessage(err);
      }
      if (attempt === 2) return fail(`invalid structured output: ${problem}`);
      log.warning(`[${request.name}] invalid structured output (${problem}); requesting a corrected reply`);
      message =
        `Your final reply was not valid: ${problem}\n\n` +
        "Reply again with only the JSON object described in the instructions, with no other text.";
    }
    return fail("unreachable");
  } catch (err) {
    const retryable = err instanceof CursorAgentError ? ` (retryable=${err.isRetryable})` : "";
    return fail(`${log.errorMessage(err)}${retryable}`);
  } finally {
    if (agent) {
      try {
        const usage = await agent.getUsage();
        if (usage.cost) meta.costCents = { raw: usage.cost.rawCostCents, charged: usage.cost.chargedCents };
      } catch {
        // Billed cost is not available for every account; token counts are kept regardless.
      }
      await agent[Symbol.asyncDispose]().catch(() => undefined);
    }
  }
}
