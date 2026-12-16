Write the notification posted to the "{{area_name}}" code area's GitHub Discussion for a merged pull request that affects it. Subscribers read many of these; keep it tight.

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

- Open with the pull request link above.
- Say what changed in this area, and what subscribers can now do, must now do, or should watch for.
- Flag breaking changes, changed defaults, migrations, or changed trust boundaries, if any.
- Nothing about other areas; only claims the diff and code support.
- 2 to 6 sentences or a few bullets of GitHub Markdown. No headings, no sign-off.

## Output

Reply with only this JSON:

```json
{ "summary": "" }
```
