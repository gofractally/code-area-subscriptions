import { appendFileSync } from "node:fs";
import { EOL } from "node:os";

const inActions = process.env.GITHUB_ACTIONS === "true";

function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function command(name: string, message: string): void {
  if (inActions) {
    process.stdout.write(`::${name}::${escapeData(message)}${EOL}`);
  } else {
    process.stdout.write(`[${name}] ${message}${EOL}`);
  }
}

export function info(message: string): void {
  process.stdout.write(message + EOL);
}

export function warning(message: string): void {
  command("warning", message);
}

export function error(message: string): void {
  command("error", message);
}

export function notice(message: string): void {
  command("notice", message);
}

export function mask(value: string | undefined): void {
  if (inActions && value) process.stdout.write(`::add-mask::${value}${EOL}`);
}

export async function group<T>(title: string, fn: () => Promise<T>): Promise<T> {
  if (inActions) process.stdout.write(`::group::${title}${EOL}`);
  else info(`── ${title}`);
  try {
    return await fn();
  } finally {
    if (inActions) process.stdout.write(`::endgroup::${EOL}`);
  }
}

export function setOutput(name: string, value: string): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) {
    info(`output ${name}=${value}`);
    return;
  }
  const delimiter = `EOF_${Math.random().toString(36).slice(2)}`;
  appendFileSync(file, `${name}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`);
}

export function appendSummary(markdown: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, markdown + EOL);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
