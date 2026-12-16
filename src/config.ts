import * as z from "zod";
import type { GitHub } from "./github.ts";

export const AreaSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "must be 1-100 chars of lowercase letters, digits, '.', '_' or '-'"),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(10_000),
});

export type Area = z.infer<typeof AreaSchema>;

const AreasSchema = z
  .array(AreaSchema)
  .min(1, "at least one area is required")
  .superRefine((areas, ctx) => {
    const seen = new Set<string>();
    for (const [index, area] of areas.entries()) {
      if (seen.has(area.id)) {
        ctx.addIssue({ code: "custom", path: [index, "id"], message: `duplicate area id "${area.id}"` });
      }
      seen.add(area.id);
    }
  });

export function parseAreas(json: string, source: string): Area[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = AreasSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${source} is invalid:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export async function loadAreas(options: {
  inline: string;
  variableName: string;
  variableRepo: string;
  client: GitHub;
}): Promise<{ areas: Area[]; source: string }> {
  if (options.inline.trim() !== "") {
    return { areas: parseAreas(options.inline, "`areas` input"), source: "areas input" };
  }
  const source = `${options.variableRepo} variable ${options.variableName}`;
  const value = await options.client.getRepoVariable(options.variableRepo, options.variableName);
  return { areas: parseAreas(value, source), source };
}

export function filterAreas(areas: Area[], ids: string[]): Area[] {
  if (ids.length === 0) return areas;
  const known = new Set(areas.map((a) => a.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`area-filter references unknown area ids: ${unknown.join(", ")}`);
  return areas.filter((a) => ids.includes(a.id));
}
