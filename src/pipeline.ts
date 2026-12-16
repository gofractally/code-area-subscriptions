import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod";
import { runAgent, type AgentMeta } from "./agents.ts";
import { mapLimit } from "./concurrency.ts";
import type { Area } from "./config.ts";
import { notificationMarker } from "./discussions.ts";
import { addWorktree, ensurePullCommits, pullDiff, type PullDiff } from "./git.ts";
import type { PullRequest } from "./github.ts";
import * as log from "./log.ts";
import { prefilter, type PrefilterOptions, type PrefilterResult } from "./prefilter.ts";
import { render, type Prompts } from "./prompts.ts";

export interface AgentSettings {
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface PipelineContext {
  repo: string;
  repoPath: string;
  prompts: Prompts;
  prefilter: PrefilterOptions;
  classifier: AgentSettings;
  summarizer: AgentSettings;
  maxConcurrency: number;
  maxInlineDiffChars: number;
  /** Delivers a rendered notification. Absent in dry-run mode. */
  deliver?: (area: Area, pr: PullRequest, body: string) => Promise<{ status: "posted" | "already-posted"; url: string }>;
  /** Returns the URL of an existing notification for this PR and area, if one was already posted. */
  existingNotification?: (area: Area, pr: PullRequest) => Promise<string | undefined>;
}

export interface Classification {
  affected: boolean;
  relevantFiles: string[];
  reasoning: string;
}

export type ClassificationResult =
  | ({ status: "ok"; meta: AgentMeta } & Classification)
  | { status: "error"; error: string; meta: AgentMeta };

export type NotificationResult =
  | { status: "would-post" | "posted" | "already-posted"; body: string; url?: string; meta: AgentMeta }
  | { status: "error"; error: string; body?: string; meta?: AgentMeta };

export interface AreaResult {
  areaId: string;
  areaName: string;
  /** Set when a notification for this PR already exists, so the area was not re-evaluated. */
  alreadyNotified?: string;
  prefilter?: PrefilterResult;
  classification?: ClassificationResult;
  notification?: NotificationResult;
  /** An unexpected failure outside the stages above. */
  error?: string;
}

export interface PullResult {
  number: number;
  title: string;
  url: string;
  author: string;
  mergedAt: string;
  mergeCommitSha: string;
  diff?: { chars: number; files: number };
  latencyMs: number;
  error?: string;
  areas: AreaResult[];
}

const SummarySchema = z.object({ summary: z.string().trim().min(1).max(8000) });

function normalizePath(path: string): string {
  return path.trim().replace(/^\.\//, "").replace(/^[ab]\//, "");
}

function classificationSchema(diffFiles: Set<string>): z.ZodType<Classification> {
  return z
    .object({
      affected: z.boolean(),
      relevantFiles: z.array(z.string().transform(normalizePath)),
      reasoning: z.string().trim().min(1).max(4000),
    })
    .superRefine((value, ctx) => {
      const unknown = value.relevantFiles.filter((f) => !diffFiles.has(f));
      if (unknown.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["relevantFiles"],
          message: `relevantFiles must be paths changed in the diff; not in the diff: ${unknown.join(", ")}`,
        });
      }
      if (value.affected && value.relevantFiles.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["relevantFiles"],
          message: "relevantFiles must list at least one changed file when affected is true",
        });
      }
    });
}

function diffSection(diff: PullDiff, diffPath: string, maxInline: number): string {
  if (diff.text.length <= maxInline) {
    return `The complete diff is below (also saved at \`${diffPath}\`).\n\n\`\`\`diff\n${diff.text}\n\`\`\``;
  }
  return (
    `The diff is ${diff.text.length} characters, too large to include here. ` +
    `Read the complete diff from \`${diffPath}\` in chunks with the read tool before deciding.`
  );
}

export function renderNotification(repo: string, pr: PullRequest, area: Area, summary: string): string {
  const linked = summary.includes(pr.url) ? summary : `**[#${pr.number}: ${pr.title}](${pr.url})**\n\n${summary}`;
  return `${linked}\n\n${notificationMarker(repo, pr.number, area.id)}`;
}

async function evaluateArea(
  ctx: PipelineContext,
  pr: PullRequest,
  area: Area,
  diff: PullDiff,
  worktree: string,
  contextDir: string,
): Promise<AreaResult> {
  const result: AreaResult = { areaId: area.id, areaName: area.name };
  const tag = `#${pr.number}/${area.id}`;

  if (ctx.existingNotification) {
    const existing = await ctx.existingNotification(area, pr);
    if (existing) {
      log.info(`[${tag}] already notified at ${existing}; skipping`);
      result.alreadyNotified = existing;
      return result;
    }
  }

  result.prefilter = await prefilter(ctx.prefilter, area, diff.text);
  const pf = result.prefilter;
  log.info(
    `[${tag}] prefilter ${pf.status}${pf.probability !== undefined ? ` p=${pf.probability.toFixed(4)}` : ""}` +
      `${pf.error ? ` (${pf.error})` : ""}`,
  );
  if (pf.status === "error") log.warning(`[${tag}] Jev prefilter failed; continuing to classification: ${pf.error}`);
  if (pf.status === "short-circuited") return result;

  const diffPath = join(contextDir, "pr.diff");
  const common = {
    area_id: area.id,
    area_name: area.name,
    area_description: area.description,
    repository_path: worktree,
    diff_path: diffPath,
    changed_files: diff.files.map((f) => `- ${f}`).join("\n"),
    diff_section: diffSection(diff, diffPath, ctx.maxInlineDiffChars),
  };

  const classified = await runAgent({
    ...ctx.classifier,
    name: `classify ${tag}`,
    cwd: worktree,
    contextDir,
    prompt: render(ctx.prompts.classifier, common),
    schema: classificationSchema(new Set(diff.files)),
  });
  if (!classified.ok) {
    log.error(`[${tag}] classification failed: ${classified.error}`);
    result.classification = { status: "error", error: classified.error, meta: classified.meta };
    return result;
  }
  result.classification = { status: "ok", ...classified.value, meta: classified.meta };
  log.info(`[${tag}] classified affected=${classified.value.affected} (${classified.meta.latencyMs}ms)`);
  if (!classified.value.affected) return result;

  const summarized = await runAgent({
    ...ctx.summarizer,
    name: `summarize ${tag}`,
    cwd: worktree,
    contextDir,
    prompt: render(ctx.prompts.summarizer, {
      ...common,
      pr_number: String(pr.number),
      pr_title: pr.title,
      pr_url: pr.url,
      pr_author: pr.author,
      merged_at: pr.mergedAt,
      classification_json: JSON.stringify(classified.value, null, 2),
    }),
    schema: SummarySchema,
  });
  if (!summarized.ok) {
    log.error(`[${tag}] summarization failed: ${summarized.error}`);
    result.notification = { status: "error", error: summarized.error, meta: summarized.meta };
    return result;
  }

  const body = renderNotification(ctx.repo, pr, area, summarized.value.summary);
  if (!ctx.deliver) {
    result.notification = { status: "would-post", body, meta: summarized.meta };
    return result;
  }
  try {
    const delivered = await ctx.deliver(area, pr, body);
    result.notification = { ...delivered, body, meta: summarized.meta };
    log.info(`[${tag}] notification ${delivered.status}: ${delivered.url}`);
  } catch (err) {
    log.error(`[${tag}] posting notification failed: ${log.errorMessage(err)}`);
    result.notification = { status: "error", error: log.errorMessage(err), body, meta: summarized.meta };
  }
  return result;
}

export async function processPull(ctx: PipelineContext, pr: PullRequest, areas: Area[]): Promise<PullResult> {
  const started = performance.now();
  const result: PullResult = {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author,
    mergedAt: pr.mergedAt,
    mergeCommitSha: pr.mergeCommitSha,
    latencyMs: 0,
    areas: [],
  };
  let contextDir: string | undefined;
  let worktree: Awaited<ReturnType<typeof addWorktree>> | undefined;
  try {
    await ensurePullCommits(ctx.repoPath, pr);
    const diff = await pullDiff(ctx.repoPath, pr);
    result.diff = { chars: diff.text.length, files: diff.files.length };
    log.info(`PR #${pr.number}: ${diff.files.length} files, ${diff.text.length} diff chars, merge ${pr.mergeCommitSha}`);
    if (diff.files.length === 0) {
      result.error = "the PR has an empty diff";
      return result;
    }
    worktree = await addWorktree(ctx.repoPath, pr.mergeCommitSha);
    contextDir = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "code-area-context-"));
    await writeFile(join(contextDir, "pr.diff"), diff.text);
    const tree = worktree.path;
    const dir = contextDir;
    result.areas = await mapLimit(areas, ctx.maxConcurrency, (area) =>
      evaluateArea(ctx, pr, area, diff, tree, dir).catch((err: unknown): AreaResult => {
        log.error(`[#${pr.number}/${area.id}] ${log.errorMessage(err)}`);
        return { areaId: area.id, areaName: area.name, error: log.errorMessage(err) };
      }),
    );
  } catch (err) {
    result.error = log.errorMessage(err);
    log.error(`PR #${pr.number}: ${result.error}`);
  } finally {
    await worktree?.dispose();
    if (contextDir) await rm(contextDir, { recursive: true, force: true });
    result.latencyMs = Math.round(performance.now() - started);
  }
  return result;
}
