Write the notification posted to the "{{area_name}}" code area's GitHub Discussion for a merged pull request that affects it. The reader should grasp the high-level change for this area in seconds.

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
[#N: title](url) <one paragraph: what changes for this area and why, before vs. after in plain terms>

### 1. <Change, usually named by the action, interface, or type, in backticks>

<A few sentences: new behavior, what it replaced, and what a developer in this area must now do or watch for.>

<details>
<summary>Before / after</summary>

```mermaid
flowchart LR
  subgraph Before
    ...
  end
```

```mermaid
flowchart LR
  subgraph After
    ...
  end
```

</details>

### 2. ...
````

- Cover only this area. One numbered section per behavior or interface change, grouped by behavior, not by file. When there is a single change, the paragraph alone is enough: no sections.
- Mark breaking changes, changed defaults, and migrations in bold where they occur.
- Direct and technical; as short as it can be while covering every change to this area. No headings beyond the numbered sections, no closing summary, no sign-off.
- Name actions, interfaces, and types exactly as in code, in backticks, and only when the reader would call or handle them. Leave out constants, file paths, internal helpers, and refactors that change no behavior.
- A small table is fine for short enumerable facts; explanation goes in prose, not cells.
- State incomplete pieces plainly (for example, "action added, returns `NotYetImplemented`").
- Only claims the diff and code support.

## Diagrams

Add a before/after diagram only where a flow changed. It shows which component is responsible for what before and after; it is not a call graph.

- One straight chain per side, 3–5 nodes. No branches, decision diamonds, or error paths.
- Nodes are components (`homepage`, `login prompt`, `tokens service`), not function names. At most one short responsibility line on the node that changed (`checks owner`); `<br/>` for line breaks; quote labels that contain punctuation.
- End the chain at the state that changes, drawn as a store node (`[(token icons)]`).
- When one flow change runs through the whole notification, put a single diagram after the opening paragraph instead of one per section.
- If the difference between Before and After isn't visible within a couple of seconds, simplify.

## Output

Reply with only this JSON, the notification Markdown as `summary`:

```json
{ "summary": "" }
```
