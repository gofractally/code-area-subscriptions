import { evaluate } from "@grok/agent-sdk/extensions/jev";
import { sleep } from "./concurrency.ts";
import type { Area } from "./config.ts";
import * as log from "./log.ts";
import { render, type Prompt } from "./prompts.ts";

export interface PrefilterOptions {
  enabled: boolean;
  apiKey: string;
  model: string;
  threshold: number;
  maxInputChars: number;
  prompt: Prompt;
}

export type PrefilterStatus = "disabled" | "short-circuited" | "passed" | "skipped" | "error";

export interface PrefilterResult {
  status: PrefilterStatus;
  probability?: number;
  /** Concrete model version echoed by the API, when present. */
  model?: string;
  latencyMs?: number;
  usage?: unknown;
  error?: string;
  /** `input`: Jev rejected this diff (e.g. too many tokens). `service`: Jev itself is unusable (auth, billing, quota, outage). */
  errorKind?: "input" | "service";
}

const TRANSIENT = /\((?:408|409|425|429|5\d\d)\)|fetch failed|ECONNRESET|ETIMEDOUT|socket/i;
const INPUT_ERROR = /\((?:400|413)\)/;

function failed(error: string, latencyMs?: number): PrefilterResult {
  return { status: "error", latencyMs, error, errorKind: INPUT_ERROR.test(error) ? "input" : "service" };
}

/**
 * Jev is an early-termination optimization only: anything other than a valid
 * probability at or below the threshold sends the area on to classification.
 */
export async function prefilter(options: PrefilterOptions, area: Area, diff: string): Promise<PrefilterResult> {
  if (!options.enabled) return { status: "disabled" };
  if (diff.length > options.maxInputChars) {
    return {
      status: "skipped",
      error: `diff is ${diff.length} chars, above prefilter-max-input-chars (${options.maxInputChars})`,
    };
  }

  const instructions = render(options.prompt, { area_name: area.name, area_description: area.description });
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: Record<string, unknown> | undefined;
    const capture: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      raw = (await response
        .clone()
        .json()
        .catch(() => undefined)) as Record<string, unknown> | undefined;
      return response;
    };
    const started = performance.now();
    try {
      const { answers } = await evaluate({
        apiKey: options.apiKey,
        model: options.model,
        fetch: capture,
        state: { pull_request_diff: diff },
        questions: { affects: { type: "boolean", instructions } },
      });
      const latencyMs = Math.round(performance.now() - started);
      const probability = answers.affects.probability;
      const meta = {
        latencyMs,
        model: typeof raw?.model === "string" ? raw.model : undefined,
        usage: raw?.usage,
      };
      if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
        return { ...meta, status: "error", error: `invalid probability ${String(probability)}`, errorKind: "service" };
      }
      return {
        status: probability <= options.threshold ? "short-circuited" : "passed",
        probability,
        ...meta,
      };
    } catch (err) {
      lastError = log.errorMessage(err);
      if (attempt === 1 && TRANSIENT.test(lastError)) {
        log.warning(`Jev failed for area ${area.id} (${lastError}); retrying once`);
        await sleep(2000);
        continue;
      }
      return failed(lastError, Math.round(performance.now() - started));
    }
  }
  return failed(lastError);
}
