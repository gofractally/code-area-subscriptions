import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type PromptName = "prefilter" | "classifier" | "summarizer";

export interface Prompt {
  name: PromptName;
  path: string;
  template: string;
  sha256: string;
}

export type Prompts = Record<PromptName, Prompt>;

export async function loadPrompts(dir: string): Promise<Prompts> {
  const load = async (name: PromptName): Promise<Prompt> => {
    const path = join(dir, `${name}.md`);
    const template = await readFile(path, "utf8");
    return { name, path, template, sha256: createHash("sha256").update(template).digest("hex") };
  };
  const [prefilter, classifier, summarizer] = await Promise.all([
    load("prefilter"),
    load("classifier"),
    load("summarizer"),
  ]);
  return { prefilter, classifier, summarizer };
}

/** Replaces `{{key}}` placeholders. Every placeholder must have a value. */
export function render(prompt: Prompt, values: Record<string, string>): string {
  return prompt.template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`${prompt.path} uses unknown placeholder {{${key}}}`);
    return value;
  });
}
