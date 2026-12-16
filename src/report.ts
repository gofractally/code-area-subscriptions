import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TokenUsage } from "@cursor/sdk";
import type { AgentMeta } from "./agents.ts";
import type { Area } from "./config.ts";
import type { ReconcileResult } from "./discussions.ts";
import type { AreaResult, PullResult } from "./pipeline.ts";

export interface RunSettings {
  mode: string;
  repository: string;
  classifierModel: string;
  summarizerModel: string;
  jevModel: string;
  prefilterEnabled: boolean;
  prefilterThreshold: number;
  prefilterMaxInputChars: number;
  maxConcurrency: number;
  maxInlineDiffChars: number;
}

interface StageTotals {
  runs: number;
  latencyMs: number;
  usage?: TokenUsage;
  costCents?: { raw: number; charged: number };
}

export interface Totals {
  pulls: number;
  pullErrors: number;
  areaEvaluations: number;
  alreadyNotified: number;
  prefilter: {
    disabled: number;
    shortCircuited: number;
    passed: number;
    skipped: number;
    errors: number;
    serviceErrors: number;
    latencyMs: number;
    usage: Record<string, number>;
  };
  composerRunsAvoided: number;
  composerRunsAvoidedPct: number;
  classifier: StageTotals & { affected: number; notAffected: number; errors: number };
  summarizer: StageTotals & { errors: number };
  notifications: { wouldPost: number; posted: number; alreadyPosted: number; errors: number };
  areaErrors: number;
}

export interface RunResults {
  schemaVersion: 1;
  generatedAt: string;
  run: { url?: string; actionRef?: string; actionRepository?: string };
  settings: RunSettings;
  prompts: Record<string, string>;
  areasSource: string;
  areas: Area[];
  reconcile?: Pick<ReconcileResult, "actions" | "inactive">;
  pulls: PullResult[];
  totals: Totals;
}

function addTokens(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!b) return a;
  if (!a) return { ...b };
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
  };
}

function addStage(stage: StageTotals, meta: AgentMeta | undefined): void {
  if (!meta) return;
  stage.runs += 1;
  stage.latencyMs += meta.latencyMs;
  stage.usage = addTokens(stage.usage, meta.usage);
  if (meta.costCents) {
    stage.costCents = {
      raw: (stage.costCents?.raw ?? 0) + meta.costCents.raw,
      charged: (stage.costCents?.charged ?? 0) + meta.costCents.charged,
    };
  }
}

/** Sums every numeric field of Jev's usage objects, whatever their shape. */
function addNumericFields(into: Record<string, number>, value: unknown, prefix = ""): void {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof item === "number" && Number.isFinite(item)) into[name] = (into[name] ?? 0) + item;
    else addNumericFields(into, item, name);
  }
}

export function computeTotals(pulls: PullResult[]): Totals {
  const totals: Totals = {
    pulls: pulls.length,
    pullErrors: pulls.filter((p) => p.error).length,
    areaEvaluations: 0,
    alreadyNotified: 0,
    prefilter: { disabled: 0, shortCircuited: 0, passed: 0, skipped: 0, errors: 0, serviceErrors: 0, latencyMs: 0, usage: {} },
    composerRunsAvoided: 0,
    composerRunsAvoidedPct: 0,
    classifier: { runs: 0, latencyMs: 0, affected: 0, notAffected: 0, errors: 0 },
    summarizer: { runs: 0, latencyMs: 0, errors: 0 },
    notifications: { wouldPost: 0, posted: 0, alreadyPosted: 0, errors: 0 },
    areaErrors: 0,
  };
  for (const area of pulls.flatMap((p) => p.areas)) {
    if (area.alreadyNotified) {
      totals.alreadyNotified++;
      continue;
    }
    if (area.error) totals.areaErrors++;
    if (!area.prefilter) continue;
    totals.areaEvaluations++;
    const pf = area.prefilter;
    totals.prefilter.latencyMs += pf.latencyMs ?? 0;
    addNumericFields(totals.prefilter.usage, pf.usage);
    if (pf.status === "disabled") totals.prefilter.disabled++;
    else if (pf.status === "short-circuited") totals.prefilter.shortCircuited++;
    else if (pf.status === "passed") totals.prefilter.passed++;
    else if (pf.status === "skipped") totals.prefilter.skipped++;
    else {
      totals.prefilter.errors++;
      if (pf.errorKind === "service") totals.prefilter.serviceErrors++;
    }

    const c = area.classification;
    if (c) {
      addStage(totals.classifier, c.meta);
      if (c.status === "error") totals.classifier.errors++;
      else if (c.affected) totals.classifier.affected++;
      else totals.classifier.notAffected++;
    }
    const n = area.notification;
    if (n) {
      addStage(totals.summarizer, n.meta);
      if (n.status === "error") {
        if (!n.body) totals.summarizer.errors++;
        totals.notifications.errors++;
      } else if (n.status === "would-post") totals.notifications.wouldPost++;
      else if (n.status === "posted") totals.notifications.posted++;
      else totals.notifications.alreadyPosted++;
    }
  }
  totals.composerRunsAvoided = totals.prefilter.shortCircuited;
  totals.composerRunsAvoidedPct =
    totals.areaEvaluations === 0 ? 0 : (100 * totals.composerRunsAvoided) / totals.areaEvaluations;
  return totals;
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function tokens(usage: TokenUsage | undefined): string {
  if (!usage) return "n/a";
  return `${usage.totalTokens.toLocaleString("en-US")} (in ${usage.inputTokens.toLocaleString("en-US")}, out ${usage.outputTokens.toLocaleString("en-US")}, cache read ${usage.cacheReadTokens.toLocaleString("en-US")})`;
}

function cost(c: { raw: number; charged: number } | undefined): string {
  return c ? `$${(c.charged / 100).toFixed(4)} charged ($${(c.raw / 100).toFixed(4)} raw)` : "n/a";
}

function prefilterCell(area: AreaResult): string {
  const pf = area.prefilter;
  if (area.alreadyNotified) return "already notified";
  if (!pf) return area.error ? "error" : "–";
  const p = pf.probability !== undefined ? pf.probability.toFixed(4) : "–";
  const label = { disabled: "disabled", "short-circuited": "**short-circuited**", passed: "passed", skipped: "skipped", error: "error" }[
    pf.status
  ];
  return `${p} (${label})`;
}

function classificationCell(area: AreaResult): string {
  const c = area.classification;
  if (!c) return area.prefilter?.status === "short-circuited" ? "not run" : "–";
  if (c.status === "error") return "error";
  return c.affected ? "**affected**" : "not affected";
}

function notificationCell(area: AreaResult): string {
  const n = area.notification;
  if (!n) return "–";
  if (n.status === "error") return "error";
  return n.url ? `[${n.status}](${n.url})` : n.status;
}

function fence(text: string): string {
  return `~~~~markdown\n${text}\n~~~~`;
}

export function renderPull(pull: PullResult): string {
  const lines = [
    `## [#${pull.number}: ${pull.title}](${pull.url})`,
    "",
    `Merged ${pull.mergedAt} by @${pull.author} · merge commit \`${pull.mergeCommitSha.slice(0, 12)}\`` +
      (pull.diff ? ` · ${pull.diff.files} files, ${pull.diff.chars.toLocaleString("en-US")} diff chars` : "") +
      ` · ${seconds(pull.latencyMs)}`,
    "",
  ];
  if (pull.error) lines.push(`> **Error:** ${pull.error}`, "");
  if (pull.areas.length === 0) return lines.join("\n");

  lines.push("| Area | Jev probability | Composer | Notification |", "|---|---|---|---|");
  for (const area of pull.areas) {
    lines.push(`| ${cell(area.areaName)} | ${prefilterCell(area)} | ${classificationCell(area)} | ${notificationCell(area)} |`);
  }
  lines.push("");

  for (const area of pull.areas) {
    const c = area.classification;
    const problems = [
      area.error,
      area.prefilter?.error ? `Jev: ${area.prefilter.error}` : undefined,
      c?.status === "error" ? `Composer: ${c.error}` : undefined,
      area.notification?.status === "error" ? `Notification: ${area.notification.error}` : undefined,
    ].filter(Boolean);
    if (!c && problems.length === 0) continue;
    const verdict = !c ? "error" : c.status === "error" ? "classification error" : c.affected ? "affected" : "not affected";
    lines.push(`<details><summary><b>${area.areaName}</b> — ${verdict}</summary>`, "");
    for (const problem of problems) lines.push(`- ⚠️ ${problem}`);
    if (c?.status === "ok") {
      lines.push(`**Reasoning:** ${c.reasoning}`, "");
      if (c.relevantFiles.length > 0) lines.push(`**Relevant files:** ${c.relevantFiles.map((f) => `\`${f}\``).join(", ")}`, "");
      lines.push(`<sub>Composer: ${seconds(c.meta.latencyMs)}, tokens ${tokens(c.meta.usage)}, cost ${cost(c.meta.costCents)}</sub>`, "");
    }
    const n = area.notification;
    if (n?.body) {
      lines.push("**Notification message:**", "", fence(n.body), "");
    }
    if (n?.meta) {
      lines.push(`<sub>Summarizer: ${seconds(n.meta.latencyMs)}, tokens ${tokens(n.meta.usage)}, cost ${cost(n.meta.costCents)}</sub>`, "");
    }
    lines.push("</details>", "");
  }
  return lines.join("\n");
}

function renderOverview(results: RunResults): string {
  const { settings: s, totals: t } = results;
  const jevUsage = Object.entries(t.prefilter.usage)
    .map(([k, v]) => `${k}: ${v.toLocaleString("en-US")}`)
    .join(", ");
  const lines = [
    `Mode **${s.mode}** on \`${s.repository}\` · ${t.pulls} PRs · ${results.areas.length} areas (${results.areasSource})`,
    "",
    `Classifier \`${s.classifierModel}\` · summarizer \`${s.summarizerModel}\` · prefilter ` +
      (s.prefilterEnabled ? `\`${s.jevModel}\`, short-circuit at p ≤ ${s.prefilterThreshold}` : "**disabled**"),
    "",
    "| Stage | Result | Latency (total) | Tokens | Cost |",
    "|---|---|---|---|---|",
    `| Jev prefilter | ${t.prefilter.shortCircuited} short-circuited, ${t.prefilter.passed} passed, ${t.prefilter.skipped} skipped, ${t.prefilter.errors} errors (${t.prefilter.serviceErrors} service) | ${seconds(t.prefilter.latencyMs)} | ${jevUsage || "n/a"} | n/a |`,
    `| Composer classification | ${t.classifier.affected} affected, ${t.classifier.notAffected} not affected, ${t.classifier.errors} errors | ${seconds(t.classifier.latencyMs)} | ${tokens(t.classifier.usage)} | ${cost(t.classifier.costCents)} |`,
    `| Summarization | ${t.summarizer.runs} runs, ${t.summarizer.errors} errors | ${seconds(t.summarizer.latencyMs)} | ${tokens(t.summarizer.usage)} | ${cost(t.summarizer.costCents)} |`,
    "",
    `**Composer executions avoided:** ${t.composerRunsAvoided} of ${t.areaEvaluations} area evaluations (${t.composerRunsAvoidedPct.toFixed(1)}%)`,
    "",
    `**Notifications:** ${t.notifications.wouldPost} would post, ${t.notifications.posted} posted, ${t.notifications.alreadyPosted} already posted, ${t.notifications.errors} errors` +
      (t.alreadyNotified ? ` · ${t.alreadyNotified} areas skipped as already notified` : ""),
    "",
  ];
  if (results.reconcile) {
    const counts = new Map<string, number>();
    for (const a of results.reconcile.actions) counts.set(a.action, (counts.get(a.action) ?? 0) + 1);
    lines.push(
      `**Discussions:** ${[...counts].map(([k, v]) => `${v} ${k}`).join(", ") || "none"}` +
        (results.reconcile.inactive.length ? ` · inactive (not posted to): ${results.reconcile.inactive.map((i) => i.areaId).join(", ")}` : ""),
      "",
    );
  }
  return lines.join("\n");
}

function renderErrors(results: RunResults): string {
  const lines: string[] = [];
  for (const pull of results.pulls) {
    if (pull.error) lines.push(`- #${pull.number}: ${pull.error}`);
    for (const area of pull.areas) {
      const c = area.classification;
      const n = area.notification;
      if (area.error) lines.push(`- #${pull.number} / ${area.areaId}: ${area.error}`);
      if (area.prefilter?.status === "error") lines.push(`- #${pull.number} / ${area.areaId}: Jev error (sent to Composer): ${area.prefilter.error}`);
      if (area.prefilter?.status === "skipped") lines.push(`- #${pull.number} / ${area.areaId}: Jev skipped (sent to Composer): ${area.prefilter.error}`);
      if (c?.status === "error") lines.push(`- #${pull.number} / ${area.areaId}: **incomplete**, classification failed: ${c.error}`);
      if (n?.status === "error") lines.push(`- #${pull.number} / ${area.areaId}: **incomplete**, notification failed: ${n.error}`);
    }
  }
  return lines.length ? ["## Errors and incomplete evaluations", "", ...lines, ""].join("\n") : "";
}

function renderPullTable(results: RunResults): string {
  const lines = ["| PR | Short-circuited | Affected areas | Errors |", "|---|---|---|---|"];
  for (const pull of results.pulls) {
    const shorted = pull.areas.filter((a) => a.prefilter?.status === "short-circuited").length;
    const affected = pull.areas.filter((a) => a.classification?.status === "ok" && a.classification.affected).map((a) => a.areaName);
    const errors =
      (pull.error ? 1 : 0) +
      pull.areas.filter((a) => a.error || a.classification?.status === "error" || a.notification?.status === "error").length;
    lines.push(
      `| [#${pull.number}](${pull.url}) ${cell(pull.title)} | ${shorted}/${pull.areas.length} | ${cell(affected.join(", ") || "none")} | ${errors || ""} |`,
    );
  }
  return lines.join("\n") + "\n";
}

export function renderReport(results: RunResults): string {
  return [
    "# Code-area subscription report",
    "",
    `Generated ${results.generatedAt}${results.run.url ? ` · [workflow run](${results.run.url})` : ""}`,
    "",
    renderOverview(results),
    renderPullTable(results),
    renderErrors(results),
    ...results.pulls.map(renderPull),
  ].join("\n");
}

const SUMMARY_BUDGET = 900_000;

export function renderJobSummary(results: RunResults, artifactHint: string): string {
  const head = ["## Code-area subscriptions", "", renderOverview(results), renderPullTable(results), renderErrors(results)].join("\n");
  const parts = [head];
  let size = head.length;
  for (const pull of results.pulls) {
    const section = `<details><summary>#${pull.number}: ${pull.title}</summary>\n\n${renderPull(pull)}\n</details>\n`;
    if (size + section.length > SUMMARY_BUDGET) {
      parts.push(`\n_The remaining PRs are omitted to fit the job summary size limit. ${artifactHint}_\n`);
      break;
    }
    parts.push(section);
    size += section.length;
  }
  return parts.join("\n");
}

export async function writeResults(dir: string, results: RunResults): Promise<{ resultsPath: string; reportPath: string }> {
  await mkdir(dir, { recursive: true });
  const resultsPath = join(dir, "results.json");
  const reportPath = join(dir, "report.md");
  await writeFile(resultsPath, JSON.stringify(results, null, 2));
  await writeFile(reportPath, renderReport(results));
  return { resultsPath, reportPath };
}
