# Code-area subscriptions

A GitHub Action that tells developers when a merged pull request meaningfully affects a part of the codebase they care about.

You define **code areas** in plain language. Each area gets a GitHub Discussion, and developers follow it with GitHub's **Subscribe** button. When a PR merges, the action decides which areas it affects and posts an area-specific summary to each one.

## How it works

Classification is semantic, not path-based, and runs in two stages:

1. **Prefilter.** [Jev](https://docs.grok.com/build/agents-window/agent-sdk/guides/jev) estimates the probability that the diff affects each area. Areas at or below `prefilter-threshold` stop here. The prefilter can only skip work; it never marks an area affected. If it fails or the diff is too large, the area moves on.
2. **Classification.** A read-only agent ([Cursor SDK](https://cursor.com/docs/sdk/typescript), Composer 2.5 by default) reviews the area definition, the diff, and the repository at the merge commit, and decides whether the area is affected.

A summarizer agent writes a notification for each affected area, and the action posts it to that area's discussion.

```
merged PR ──► diff + worktree at merge commit
                 │
                 ├─ area 1 ─► prefilter p=0.00 ─► skipped
                 ├─ area 2 ─► prefilter p=0.31 ─► affected ─► summary ─► discussion comment
                 └─ area 3 ─► prefilter error ──► not affected
```

## Setup

1. Enable Discussions on the repository and create a category for the areas (for example **Code Areas**) in the *Announcement* format, so only maintainers and the workflow can start discussions in it.
2. Add the `CURSOR_API_KEY` and `TYPESAFE_API_KEY` secrets.
3. Define your areas in the `CODE_AREAS` repository variable (see below).
4. Copy [`examples/code-area-subscriptions.yml`](examples/code-area-subscriptions.yml) into `.github/workflows/`.
5. Run the workflow once with `mode: reconcile` to create the discussions, then let developers know they can subscribe.

## Defining areas

Areas are a JSON array in a repository variable:

```json
[
  {
    "id": "auth-cryptography",
    "name": "Authentication & Cryptography",
    "description": "Changes to how accounts prove authority and how cryptography is used: ... Excludes ..."
  }
]
```

| Field | Rules |
|---|---|
| `id` | Unique, 1–100 characters of `a-z 0-9 . _ -`. It identifies the area's discussion, so **don't change it**: a new id creates a new discussion without the old subscribers. |
| `name` | Discussion title. Renaming keeps the discussion and its subscribers. |
| `description` | What the agents classify against. State what is in scope and what is out of scope. |

Edit areas in **Settings → Secrets and variables → Actions → Variables**, or with `gh variable set CODE_AREAS < areas.json`. Changes take effect on the next merged PR, or immediately with `mode: reconcile`. The action fails with a clear message if the configuration is invalid.

When areas change, the action creates, retitles, and updates their discussions. Discussions for removed areas are left in place but receive no new posts. Discussion bodies are managed by the action, so manual edits are overwritten.

The category also holds a **Code area subscriptions status** discussion. The action comments there when the prefilter service fails (authentication, billing, quota, rate limit, or outage) and again when it recovers. Classification continues without the prefilter in the meantime.

## Usage

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0

- uses: gofractally/code-area-subscriptions@v1
  with:
    mode: notify
    areas: ${{ vars.CODE_AREAS }}
    discussion-category: Code Areas
    cursor-api-key: ${{ secrets.CURSOR_API_KEY }}
    typesafe-api-key: ${{ secrets.TYPESAFE_API_KEY }}
```

The action needs a full-history clone of the repository, except in `reconcile` mode. For private repositories, keep `persist-credentials` enabled so the action can fetch missing PR commits.

### Modes

| Mode | Reconciles discussions | Classifies and summarizes | Posts notifications |
|---|---|---|---|
| `notify` | yes | yes | yes |
| `reconcile` | yes | no | no |
| `dry-run` | preview only | yes | no (reports the messages it would post) |

PRs are selected from `pull-requests`, then `latest` / `merged-since` / `merged-until`, then the triggering `pull_request` or `pull_request_target` event. Unmerged PRs are skipped.

### Inputs

| Input | Default | Description |
|---|---|---|
| `mode` | `notify` | `notify`, `reconcile`, or `dry-run`. |
| `github-token` | `github.token` | Reads pull requests; writes discussions in notify and reconcile. |
| `repository` | current repository | Target repository (`owner/name`). |
| `repository-path` | `github.workspace` | Full-history clone of the target repository. |
| `areas` | | Area JSON. When empty, read from `areas-variable`. |
| `areas-variable` | `CODE_AREAS` | Repository variable holding the areas. |
| `areas-repository` | `repository` | Repository holding `areas-variable`. |
| `areas-token` | `github-token` | Token with `Variables: read` on `areas-repository`. |
| `area-filter` | | Comma-separated area ids to evaluate. |
| `discussion-category` | | Category name or slug. Required for notify and reconcile. |
| `discussion-repository` | `repository` | Repository holding the discussions, if different. |
| `pull-requests` | | Comma-separated merged PR numbers. |
| `latest` | | The N most recently merged PRs into `base-branch`. |
| `merged-since` / `merged-until` | | ISO 8601 merge date bounds. |
| `base-branch` | default branch | Base branch for `latest` and the date bounds. |
| `max-pull-requests` | `100` | Maximum number of selected PRs. |
| `cursor-api-key` | | Cursor API key for the agents. |
| `typesafe-api-key` | | TypeSafe API key for the prefilter. Required unless `prefilter: false`. |
| `classifier-model` | `composer-2.5` | Model id or JSON `ModelSelection`. |
| `summarizer-model` | `claude-sonnet-5-5` | Model id or JSON `ModelSelection`. |
| `jev-model` | `jev-latest` | Prefilter model. |
| `prefilter` | `true` | Set to `false` to classify every area. |
| `prefilter-threshold` | `0.08` | Skip an area when the prefilter probability is at or below this value. |
| `prefilter-max-input-chars` | `75000` | Larger diffs skip the prefilter. |
| `max-concurrency` | `4` | Areas evaluated concurrently per PR. |
| `max-inline-diff-chars` | `150000` | Larger diffs are read from a file instead of inlined in prompts. |
| `agent-timeout-minutes` | `15` | Timeout per agent run. |
| `prompts-path` | bundled `prompts/` | Directory with custom `prefilter.md`, `classifier.md`, and `summarizer.md`. |
| `output-dir` | `$RUNNER_TEMP/code-area-subscriptions` | Where `results.json` and `report.md` are written. |

### Outputs

| Output | Description |
|---|---|
| `results-path` | Path to `results.json`. |
| `report-path` | Path to `report.md`, which is also added to the job summary. |
| `output-dir` | Directory containing both files. |
| `notifications` | JSON array of `{pr, area, status, url}`. |
| `discussions` | JSON object mapping area id to discussion URL. |
| `error-count` | Number of failed or incomplete evaluations. |
| `prefilter-errors` | Number of prefilter errors. |
| `prefilter-service-errors` | Prefilter errors caused by the service (auth, billing, quota, rate limit, outage). |

## Credentials and security

| Credential | Used for |
|---|---|
| `GITHUB_TOKEN` | `contents: read`, `pull-requests: read`, and `discussions: write` (notify and reconcile). |
| `CURSOR_API_KEY` | The classifier and summarizer agents. A user key from [Cursor Dashboard → Integrations](https://cursor.com/dashboard/integrations) or a team service-account key. Agents run on the runner, so the key needs no repository access. |
| `TYPESAFE_API_KEY` | The Jev prefilter. Not needed with `prefilter: false`. |

Agents never receive GitHub credentials. They can only read, search, and list files in the checked-out repository; writes, shell commands, MCP servers, and ambient Cursor settings are disabled. Their replies are validated against a schema.

## Reliability

- **Idempotent.** Each notification carries a hidden marker. Re-running a job skips areas already notified for that PR and never double-posts.
- **Safe under concurrency.** Racing runs converge on a single discussion and comment per area.
- **Partial failures.** Areas are independent, so one failed agent doesn't block the others. In `notify` mode the job then fails so a retry can fill the gap.

## Development

```bash
npm install
npm run typecheck

# Dry run against a local clone, with no GitHub writes
INPUT_MODE=dry-run INPUT_REPOSITORY=owner/repo INPUT_REPOSITORY_PATH=../repo \
INPUT_GITHUB_TOKEN=$(gh auth token) INPUT_PULL_REQUESTS=123 \
INPUT_CURSOR_API_KEY=... INPUT_TYPESAFE_API_KEY=... node src/main.ts
```
