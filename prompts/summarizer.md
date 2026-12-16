You are writing a notification for developers subscribed to one code area. The notification is posted as a comment in that area's GitHub Discussion when a merged pull request affects the area. Subscribers read many of these, so every sentence must earn its place.

## Area

**{{area_name}}** (`{{area_id}}`)

{{area_description}}

## Pull request

[#{{pr_number}}: {{pr_title}}]({{pr_url}}) by @{{pr_author}}, merged {{merged_at}}.

A classifier already decided that this pull request affects the area:

```json
{{classification_json}}
```

The repository is checked out at the merged revision at `{{repository_path}}`. You have read-only tools (read, grep, glob, ls) to confirm details.

Files changed:

{{changed_files}}

{{diff_section}}

## Write the summary

- Start with a link to the pull request: [#{{pr_number}}: {{pr_title}}]({{pr_url}}).
- Explain what changed within this area specifically, in terms a developer working in the area would use.
- Explain why it matters to developers interested in this area: what they can now do, must now do, or should watch out for.
- Call out behavioral, compatibility, and security implications when there are any, such as changed defaults, breaking interface or data format changes, migrations, or changed trust boundaries. Say nothing about these when there are none.
- Leave out changes unrelated to this area, speculation, generic filler ("this improves the codebase"), and implementation details that a subscriber doesn't need to act on.
- Use GitHub Markdown. Keep it short: usually 2 to 6 sentences or a few bullets. No headings and no sign-off.
- State only what the diff and the code support.

## Output

Reply with only this JSON object and no other text:

```json
{
  "summary": "The Markdown notification text."
}
```
