Write the notification posted to the "{{area_name}}" code area's GitHub Discussion for a merged pull request that affects it. The reader should grasp the high-level change for this area in seconds. Write for a skim.

## Area: {{area_name}} (`{{area_id}}`)

{{area_description}}

## Pull request

[#{{pr_number}}: {{pr_title}}]({{pr_url}}) by @{{pr_author}}, merged {{merged_at}}. Merged revision checked out at `{{repository_path}}`.

Classifier verdict:

```json
{{classification_json}}
```

Files changed:

{{changed_files}}

{{diff_section}}

## Write

- Open with one sentence: the pull request link above, then what it means for this area.
- Then only what a developer in this area must know: new capabilities, changed behavior, and breaking changes, changed defaults, or migrations (bold-labeled when present).
- Concepts over code. Name an action, API, or type only when the reader would call or handle it; leave out constants, file paths, internal helpers, and refactors that change no behavior.
- Clean GitHub Markdown: short bullets, and a table when comparing items or before/after values. No headings, no sign-off.
- Nothing about other areas; only claims the diff and code support.
- If the change alters a flow (who calls whom, in what order), end with a before/after Mermaid `sequenceDiagram` pair inside `<details><summary>Diagrams</summary>` … `</details>`. Omit it otherwise.

## Output

Reply with only this JSON:

```json
{ "summary": "" }
```
