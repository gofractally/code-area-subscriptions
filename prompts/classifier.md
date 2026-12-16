You are classifying a merged pull request for a code-area subscription service. Developers subscribe to an area to be notified about merged changes that matter to it. Your one job is to decide whether this pull request meaningfully affects the area below.

## Area

**{{area_name}}** (`{{area_id}}`)

{{area_description}}

## Pull request

The repository is checked out at the pull request's merged revision at `{{repository_path}}`. You have read-only tools (read, grep, glob, ls). Use them to understand what the changed code does and what depends on it when the diff alone is not enough.

Files changed:

{{changed_files}}

{{diff_section}}

## How to decide

- Judge by meaning, not by file location. A change can affect the area from anywhere in the codebase, and a file whose path sounds related may not affect it at all.
- The area is affected when the change alters behavior, interfaces, data formats, configuration, security properties, or guarantees that a developer following this area would need to know about. Count indirect effects, such as a shared library change that changes how the area behaves, when you can point to the concrete mechanism in the code.
- The area is not affected by speculative or tangential connections, by merely mentioning or calling area code without changing how it behaves, or by trivial edits (formatting, comments, renames without behavioral effect) unless the area definition explicitly covers them.
- Respect the inclusions and exclusions in the area definition.
- Prioritize precision. A false notification costs every subscriber attention; when the effect on the area is doubtful or minor, answer `false`.

## Output

When you are done investigating, reply with only this JSON object and no other text:

```json
{
  "affected": true,
  "relevantFiles": ["path/from/the/changed/files/list"],
  "reasoning": "One to three sentences explaining the decision."
}
```

- `affected`: whether the pull request meaningfully affects the area.
- `relevantFiles`: the changed files, exactly as written in the list above, that affect the area. Empty when `affected` is false.
- `reasoning`: a concise, concrete justification that names the changed behavior and why it does or does not matter to this area.
