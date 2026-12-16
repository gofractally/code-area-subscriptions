Write the notification posted to the "{{area_name}}" code area's GitHub Discussion for a merged pull request that affects it. The reader should grasp what changed for this area in seconds. Be terse: every sentence must tell them something they need.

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

## Format

````markdown
[#N: title](url)

### 1. <Change, named by the action, interface, or type, in backticks>

<One to three sentences: new behavior vs. old, and what a developer in this area must now do.>

<details>
<summary>Diagram</summary>

```mermaid
...
```

</details>

### 2. ...
````

- First line is the pull request link alone. No overview paragraph.
- One numbered section per behavior or interface change to this area, grouped by behavior, not by file; at most three. A single change gets one sentence or two under the link, no section heading.
- Bold **Breaking**, **Changed default**, or **Migration** where they apply.
- Name actions, interfaces, and types exactly as in code, in backticks, only when the reader would call or handle them. Leave out error strings, constants and limits, file paths, internal helpers, UI minutiae, and refactors that change no behavior.
- Changes outside this area's focus get at most one clause.
- A small table is fine for short enumerable facts.
- Only claims the diff and code support.

## Diagrams

Add one only when a picture conveys the change faster than the prose: pick whatever Mermaid diagram type does that best. Collapse it in `<details><summary>Diagram</summary>`. Keep it small, label components rather than functions, and drop it if Before and After would look nearly the same.

## Output

Reply with only this JSON, the notification Markdown as `summary`:

```json
{ "summary": "" }
```
