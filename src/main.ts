import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkModels } from "./agents.ts";
import { filterAreas, loadAreas, type Area } from "./config.ts";
import { Discussions, type AreaDiscussion, type ReconcileResult } from "./discussions.ts";
import { GitHub, type PullRequest } from "./github.ts";
import * as log from "./log.ts";
import { processPull, type PipelineContext, type PullResult } from "./pipeline.ts";
import { loadPrompts } from "./prompts.ts";
import { computeTotals, renderJobSummary, writeResults, type RunResults, type RunSettings } from "./report.ts";

type Mode = "notify" | "reconcile" | "dry-run";

function input(name: string, fallback = ""): string {
  const value = process.env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`]?.trim();
  return value ? value : fallback;
}

function numberInput(name: string, fallback: number, { min = 0, integer = false } = {}): number {
  const raw = input(name);
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new Error(`input ${name} must be ${integer ? "an integer" : "a number"} ≥ ${min}, got "${raw}"`);
  }
  return value;
}

function booleanInput(name: string, fallback: boolean): boolean {
  const raw = input(name).toLowerCase();
  if (raw === "") return fallback;
  if (["true", "yes", "1", "enabled"].includes(raw)) return true;
  if (["false", "no", "0", "disabled"].includes(raw)) return false;
  throw new Error(`input ${name} must be true or false, got "${raw}"`);
}

function listInput(name: string): string[] {
  return input(name)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function dateInput(name: string): Date | undefined {
  const raw = input(name);
  if (!raw) return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw new Error(`input ${name} is not a valid date: "${raw}"`);
  return date;
}

function eventPullNumber(): number | undefined {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return undefined;
  const event = JSON.parse(readFileSync(path, "utf8")) as { pull_request?: { number: number; merged?: boolean } };
  if (!event.pull_request) return undefined;
  if (!event.pull_request.merged) {
    log.info(`PR #${event.pull_request.number} was closed without merging; nothing to classify`);
    return undefined;
  }
  return event.pull_request.number;
}

async function selectPulls(client: GitHub, repo: string): Promise<PullRequest[]> {
  const numbers = listInput("pull-requests").map((n) => {
    const value = Number(n.replace(/^#/, ""));
    if (!Number.isInteger(value) || value <= 0) throw new Error(`invalid PR number "${n}"`);
    return value;
  });
  const latest = input("latest") ? numberInput("latest", 0, { min: 1, integer: true }) : undefined;
  const since = dateInput("merged-since");
  const until = dateInput("merged-until");
  const max = numberInput("max-pull-requests", 100, { min: 1, integer: true });

  let pulls: PullRequest[];
  if (numbers.length > 0) {
    if (latest !== undefined || since || until) throw new Error("use either pull-requests or latest/merged-since/merged-until, not both");
    pulls = [];
    for (const number of numbers) pulls.push(await client.getMergedPull(repo, number));
  } else if (latest !== undefined || since || until) {
    const base = input("base-branch") || (await client.getDefaultBranch(repo));
    pulls = await client.listMergedPulls(repo, { base, latest, since, until });
    log.info(`Selected ${pulls.length} merged PRs into ${base}`);
  } else {
    const number = eventPullNumber();
    pulls = number === undefined ? [] : [await client.getMergedPull(repo, number)];
  }
  if (pulls.length > max) {
    throw new Error(`selected ${pulls.length} PRs, above max-pull-requests (${max}); narrow the selection or raise the limit`);
  }
  return pulls;
}

async function main(): Promise<void> {
  const mode = input("mode", "notify") as Mode;
  if (!["notify", "reconcile", "dry-run"].includes(mode)) throw new Error(`unknown mode "${mode}"`);

  const repo = input("repository", process.env.GITHUB_REPOSITORY ?? "");
  const token = input("github-token");
  const cursorKey = input("cursor-api-key");
  const typesafeKey = input("typesafe-api-key");
  for (const secret of [token, cursorKey, typesafeKey, input("areas-token")]) log.mask(secret);

  const client = new GitHub(token);
  const areasClient = input("areas-token") ? new GitHub(input("areas-token")) : client;
  const { areas: allAreas, source: areasSource } = await loadAreas({
    inline: input("areas"),
    variableName: input("areas-variable", "CODE_AREAS"),
    variableRepo: input("areas-repository", repo),
    client: areasClient,
  });
  log.info(`Loaded ${allAreas.length} areas from ${areasSource}: ${allAreas.map((a) => a.id).join(", ")}`);
  const areas = filterAreas(allAreas, listInput("area-filter"));

  const settings: RunSettings = {
    mode,
    repository: repo,
    classifierModel: input("classifier-model", "composer-2.5"),
    summarizerModel: input("summarizer-model", "claude-sonnet-5-5"),
    jevModel: input("jev-model", "jev-latest"),
    prefilterEnabled: booleanInput("prefilter", true),
    prefilterThreshold: numberInput("prefilter-threshold", 0.08),
    prefilterMaxInputChars: numberInput("prefilter-max-input-chars", 400_000, { min: 1, integer: true }),
    maxConcurrency: numberInput("max-concurrency", 4, { min: 1, integer: true }),
    maxInlineDiffChars: numberInput("max-inline-diff-chars", 150_000, { min: 0, integer: true }),
  };
  if (settings.prefilterThreshold > 1) throw new Error("prefilter-threshold must be between 0 and 1");

  const category = input("discussion-category");
  const discussions = new Discussions(client, input("discussion-repository", repo), repo);
  let reconcile: ReconcileResult | undefined;
  if (mode === "notify" || mode === "reconcile") {
    if (!category) throw new Error(`discussion-category is required in ${mode} mode`);
    reconcile = await log.group("Reconcile discussions", async () =>
      discussions.reconcile(await discussions.getCategory(category), allAreas, false),
    );
  } else if (category) {
    reconcile = await log.group("Reconcile discussions (dry run)", async () => {
      try {
        return await discussions.reconcile(await discussions.getCategory(category), allAreas, true);
      } catch (err) {
        log.warning(`Skipping discussion reconciliation preview: ${log.errorMessage(err)}`);
        return undefined;
      }
    });
  }

  let pulls: PullRequest[] = [];
  if (mode !== "reconcile") pulls = await selectPulls(client, repo);
  if (pulls.length > 0) log.info(`PRs to evaluate: ${pulls.map((p) => `#${p.number}`).join(", ")}`);

  const pullResults: PullResult[] = [];
  if (pulls.length > 0) {
    if (!cursorKey) throw new Error("cursor-api-key is required to classify pull requests");
    if (settings.prefilterEnabled && !typesafeKey) {
      throw new Error("typesafe-api-key is required when the prefilter is enabled (set prefilter: false to disable it)");
    }
    await checkModels(cursorKey, [settings.classifierModel, settings.summarizerModel]);
    const actionRoot = fileURLToPath(new URL("..", import.meta.url));
    const prompts = await loadPrompts(input("prompts-path", join(actionRoot, "prompts")));
    const timeoutMs = numberInput("agent-timeout-minutes", 15, { min: 1 }) * 60_000;
    const areaDiscussions: Map<string, AreaDiscussion> = reconcile?.discussions ?? new Map();

    const ctx: PipelineContext = {
      repo,
      repoPath: input("repository-path", process.env.GITHUB_WORKSPACE ?? process.cwd()),
      prompts,
      prefilter: {
        enabled: settings.prefilterEnabled,
        apiKey: typesafeKey,
        model: settings.jevModel,
        threshold: settings.prefilterThreshold,
        maxInputChars: settings.prefilterMaxInputChars,
        prompt: prompts.prefilter,
      },
      classifier: { apiKey: cursorKey, model: settings.classifierModel, timeoutMs },
      summarizer: { apiKey: cursorKey, model: settings.summarizerModel, timeoutMs },
      maxConcurrency: settings.maxConcurrency,
      maxInlineDiffChars: settings.maxInlineDiffChars,
    };
    if (mode === "notify") {
      const discussionFor = (area: Area): AreaDiscussion => {
        const discussion = areaDiscussions.get(area.id);
        if (!discussion) throw new Error(`no discussion for area ${area.id}`);
        return discussion;
      };
      ctx.existingNotification = (area, pr) => discussions.findNotification(discussionFor(area), pr.number, area.id);
      ctx.deliver = (area, pr, body) => discussions.postNotification(discussionFor(area), pr.number, area.id, body);
    }

    for (const pr of pulls) {
      pullResults.push(await log.group(`PR #${pr.number}: ${pr.title}`, () => processPull(ctx, pr, areas)));
    }

    const results: RunResults = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      run: {
        url: process.env.GITHUB_RUN_ID
          ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
          : undefined,
        actionRef: process.env.ACTION_REF || undefined,
        actionRepository: process.env.ACTION_REPOSITORY || undefined,
      },
      settings,
      prompts: Object.fromEntries(Object.values(prompts).map((p) => [p.name, p.sha256])),
      areasSource,
      areas,
      reconcile: reconcile ? { actions: reconcile.actions, inactive: reconcile.inactive } : undefined,
      pulls: pullResults,
      totals: computeTotals(pullResults),
    };
    const outputDir = input("output-dir", join(process.env.RUNNER_TEMP ?? process.cwd(), "code-area-subscriptions"));
    const { resultsPath, reportPath } = await writeResults(outputDir, results);
    log.appendSummary(renderJobSummary(results, "See report.md in the run's artifact for the full report."));
    log.setOutput("results-path", resultsPath);
    log.setOutput("report-path", reportPath);
    log.setOutput("output-dir", outputDir);

    const notifications = pullResults.flatMap((p) =>
      p.areas.flatMap((a) =>
        a.notification && a.notification.status !== "error"
          ? [{ pr: p.number, area: a.areaId, status: a.notification.status, url: a.notification.url ?? null }]
          : [],
      ),
    );
    log.setOutput("notifications", JSON.stringify(notifications));
    const t = results.totals;
    const errorCount =
      t.pullErrors + t.areaErrors + t.classifier.errors + t.notifications.errors;
    log.setOutput("error-count", String(errorCount));
    log.setOutput("prefilter-errors", String(t.prefilter.errors));
    log.setOutput("prefilter-service-errors", String(t.prefilter.serviceErrors));
    if (settings.prefilterEnabled) await reportJevStatus(results, discussions, mode === "notify" ? reconcile?.status : undefined);
    log.info(
      `Done: ${t.areaEvaluations} area evaluations, ${t.composerRunsAvoided} Composer runs avoided ` +
        `(${t.composerRunsAvoidedPct.toFixed(1)}%), ${t.classifier.affected} affected, ${errorCount} errors. Report: ${reportPath}`,
    );
    if (errorCount > 0) {
      if (mode === "notify") {
        log.error(`${errorCount} evaluations failed; successful notifications were posted. Re-run to retry the failures.`);
        process.exitCode = 1;
      } else {
        log.warning(`${errorCount} evaluations failed or are incomplete; see the report.`);
      }
    }
  } else if (mode !== "reconcile") {
    log.info("No merged pull requests selected; nothing to classify.");
  }

  if (reconcile) {
    log.setOutput(
      "discussions",
      JSON.stringify(Object.fromEntries([...reconcile.discussions].map(([id, d]) => [id, d.url]))),
    );
  }
}

/**
 * Jev service errors never block notifications (Composer covers those areas),
 * so they are surfaced as a warning and, when a status discussion is given,
 * as a comment there whenever Jev starts failing or recovers.
 */
async function reportJevStatus(
  results: RunResults,
  discussions: Discussions,
  statusDiscussion: AreaDiscussion | undefined,
): Promise<void> {
  const t = results.totals.prefilter;
  const answered = t.passed + t.shortCircuited;
  const example = results.pulls
    .flatMap((p) => p.areas)
    .find((a) => a.prefilter?.errorKind === "service")?.prefilter?.error;
  if (t.serviceErrors > 0) {
    log.warning(
      `Jev failed on ${t.serviceErrors} area checks for service reasons (e.g. ${example}); Composer classified those areas instead. ` +
        "Check the TypeSafe account's funds and the TYPESAFE_API_KEY secret.",
    );
  }
  if (!statusDiscussion) return;
  const state = t.serviceErrors > 0 ? "failing" : answered > 0 ? "ok" : undefined;
  if (!state) return;
  const runLink = results.run.url ? `[this run](${results.run.url})` : "this run";
  const message =
    state === "failing"
      ? `**The Jev prefilter is failing.** In ${runLink}, Jev failed on ${t.serviceErrors} of ${t.serviceErrors + answered} area checks, ` +
        "so Composer classified those areas instead. Notifications are unaffected, but classification costs more until Jev recovers.\n\n" +
        `Example error: \`${example}\`\n\nCheck the TypeSafe account's funds and the \`TYPESAFE_API_KEY\` secret.`
      : `**The Jev prefilter has recovered.** It answered normally in ${runLink}.`;
  try {
    const posted = await discussions.recordJevStatus(statusDiscussion, state, message);
    if (posted.status === "posted") log.info(`Posted Jev ${state} notice: ${posted.url}`);
  } catch (err) {
    log.warning(`Could not post the Jev status notice: ${log.errorMessage(err)}`);
  }
}

main().catch((err: unknown) => {
  log.error(log.errorMessage(err));
  process.exitCode = 1;
});
