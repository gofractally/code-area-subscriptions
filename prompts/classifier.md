Decide whether this merged pull request meaningfully affects one code area. Every `true` notifies all of the area's subscribers, so be precise: a false alarm costs every subscriber, a miss costs one reader. Most pull requests affect one or two areas. Default to `false`.

## Area: {{area_name}} (`{{area_id}}`)

{{area_description}}

## Pull request

Merged revision checked out at `{{repository_path}}`.

Files changed:

{{changed_files}}

{{diff_section}}

## Decide

Answer `true` only if you can write one sentence naming what changed in the area itself (its behavior, interfaces, data formats, configuration, or guarantees) that a developer working in the area would want to read. If your sentence is about another area or about the pull request in general, answer `false`.

Not enough on their own:

- Calling, importing, or passing through changed code; mechanical call-site updates.
- A request or data path that runs through the area without changing it.
- Stricter rejection of already-malformed input, unless the area is about that input.
- Renames, moves, formatting, comments, tests, build files, lockfiles, dependency bumps.
- An app using the area's existing machinery unchanged.

File paths are hints, not evidence. The area definition's exclusions are binding.

## Output

Reply with only this JSON:

```json
{ "affected": false, "relevantFiles": [], "reasoning": "" }
```

`relevantFiles`: the changed files that carry the change, copied verbatim from the list; empty when `affected` is false. `reasoning`: your one sentence when `true`; why the area is untouched when `false`.
