# Code-area subscriptions

A reusable GitHub Action that tells developers when a merged pull request meaningfully affects a part of the codebase they care about.

Each **code area** is a semantic definition stored in a repository variable. Every area has one persistent GitHub Discussion; developers subscribe to it with GitHub's normal **Subscribe** button. When a PR merges, the action decides which areas the change affects and posts an area-specific summary to each affected area's discussion.

Classification is purely semantic, with no path matching. It runs in two stages so that most areas never need an expensive agent run:

1. **Jev prefilter.** For each area, [Jev](https://docs.grok.com/build/agents-window/agent-sdk/guides/jev) estimates the probability that the diff affects the area. If the probability is at or below the threshold (default `0.08`), classification for that area stops there. Jev only ever stops work early: it never marks an area affected and never triggers a notification. If Jev errors, returns an invalid answer, or the diff is too large for it, the area goes on to stage 2.
2. **Composer classification.** For each area that passes the prefilter, an independent Composer 2.5 agent (run through the [Cursor SDK](https://cursor.com/docs/sdk/typescript)) gets the area definition, the diff, and read-only access to the repository at the merged revision. It returns `{ affected, relevantFiles, reasoning }`. It never sees Jev's score.

For each affected area, a Sonnet agent writes the notification. Deterministic TypeScript, not the agent, posts it to the discussion.

```
merged PR ──► diff + worktree at merge commit
                 │
                 ├─ area 1 ─► Jev p=0.00 ─► short-circuit
                 ├─ area 2 ─► Jev p=0.31 ─► Composer: affected ─► Sonnet summary ─► discussion comment
                 └─ area 3 ─► Jev error ──► Composer: not affected
```

## Contents

| Path | Purpose |
|---|---|
| `action.yml` | Composite action definition (inputs, outputs). |
| `src/` | TypeScript orchestration, run directly by Node 24 with type stripping; there is no build step. |
| `prompts/prefilter.md` | The Jev question for each area. |
| `prompts/classifier.md` | Instructions for the classification agent. |
| `prompts/summarizer.md` | Instructions for the notification summary. |
| `.github/workflows/evaluate.yml` | Manually dispatched historical evaluation, dry-run only. |
| `examples/code-area-subscriptions.yml` | Example consuming workflow for live notifications (Phase 2). |

## Area configuration

Areas are a JSON array in a repository variable, `CODE_AREAS` by default:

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
| `id` | Stable and unique. 1–100 characters of `a-z 0-9 . _ -`. It identifies the area's discussion, so **never change it**. Changing it creates a new discussion and loses the old one's subscribers. |
| `name` | Human-readable name, used as the discussion title. Renaming an area updates the title and keeps the discussion and its subscribers. |
| `description` | The semantic criteria the agents classify against. Say what is in scope and, just as importantly, what is out of scope. |

The action validates the configuration on every run and fails with a precise message on malformed JSON, missing fields, bad ids, or duplicate ids. To add, edit, or remove an area, edit the variable (**Settings → Secrets and variables → Actions → Variables**, or `gh variable set CODE_AREAS -R owner/repo < areas.json`). No code change is needed. Discussions pick up the change on the next merged PR, or immediately if you run the workflow with `mode: reconcile`.

## Discussions

All area discussions live in one dedicated category (for example **Code Areas**). Use the *Announcement* format so that only maintainers and the workflow can start discussions in it. The GitHub API cannot create categories, so create it once by hand under **Discussions → Categories**.

Reconciliation runs in `notify` and `reconcile` modes. It:

- creates a discussion for each new area;
- updates the title and body when an area's name or description changes;
- finds each discussion through a hidden `<!-- code-area-subscriptions:area id=... -->` marker in its body. Renames therefore keep the same discussion and its subscribers;
- leaves discussions for removed areas in place and stops posting to them;
- overwrites manual edits to discussion bodies. Change the variable instead.

The category also gets one **Code area subscriptions status** discussion for operational notices. When Jev fails for a service reason (authentication, billing, quota, rate limit, or outage), the action still classifies every area with Composer, warns in the run, and comments on the status discussion. It comments again when Jev recovers, and stays quiet while the state is unchanged. Subscribe to it to hear when the TypeSafe account needs attention. Jev rejecting an oversized diff is not a service failure.

Each notification comment carries a hidden `<!-- code-area-subscriptions:notification area=... pr=owner/repo#N -->` marker. That marker is what makes posting idempotent.

## Usage

```yaml
- uses: gofractally/code-area-subscriptions@v1
  with:
    mode: notify
    areas: ${{ vars.CODE_AREAS }}
    discussion-category: Code Areas
    cursor-api-key: ${{ secrets.CURSOR_API_KEY }}
    typesafe-api-key: ${{ secrets.TYPESAFE_API_KEY }}
```

The action needs a full-history clone of the target repository (`actions/checkout` with `fetch-depth: 0`) at `repository-path`, except in `reconcile` mode. It fetches PR heads from that clone's `origin` remote when they are missing. For private repositories, keep `persist-credentials` enabled on the checkout so these fetches can authenticate.

A complete workflow with merged-PR and manual dispatch triggers is in [`examples/code-area-subscriptions.yml`](examples/code-area-subscriptions.yml).

### Modes

| Mode | Reconciles discussions | Classifies and summarizes | Posts notifications |
|---|---|---|---|
| `notify` | yes | yes | yes |
| `reconcile` | yes | no | no |
| `dry-run` | preview only, if `discussion-category` is set | yes | no (reports the exact messages) |

PR selection, in priority order: `pull-requests` (explicit numbers), then `latest` / `merged-since` / `merged-until` (these can be combined), then the PR from a `pull_request` or `pull_request_target` event. Closed-but-unmerged PRs are skipped.

### Inputs

| Input | Default | Description |
|---|---|---|
| `mode` | `notify` | `notify`, `reconcile`, or `dry-run`. |
| `github-token` | `github.token` | Token for the target repository: pull request reads, and discussion writes in notify/reconcile. |
| `repository` | current repository | Target repository (`owner/name`). |
| `repository-path` | `github.workspace` | Full-history clone of the target repository. |
| `areas` | | Area JSON. When empty, it is read from `areas-variable`. |
| `areas-variable` | `CODE_AREAS` | Repository variable holding the areas. |
| `areas-repository` | `repository` | Repository holding `areas-variable`. |
| `areas-token` | `github-token` | Token with `Variables: read` on `areas-repository`. |
| `area-filter` | | Comma-separated area ids to evaluate. |
| `discussion-category` | | Category name or slug. Required for notify and reconcile. |
| `discussion-repository` | `repository` | Repository holding the discussions, when it differs from `repository` (e.g. a sandbox). |
| `pull-requests` | | Comma-separated merged PR numbers. |
| `latest` | | The N most recently merged PRs into `base-branch`. |
| `merged-since` / `merged-until` | | ISO 8601 merge date bounds. |
| `base-branch` | default branch | Base branch for `latest` and the date bounds. |
| `max-pull-requests` | `100` | Safety cap on the number of selected PRs. |
| `cursor-api-key` | | Cursor API key for the agents. |
| `typesafe-api-key` | | TypeSafe API key for Jev. Required unless `prefilter: false`. |
| `classifier-model` | `composer-2.5` | Model id or JSON `ModelSelection`. |
| `summarizer-model` | `claude-sonnet-5-5` | Model id or JSON `ModelSelection`, independent of the classifier. |
| `jev-model` | `jev-latest` | Jev model. Pin a concrete version for reproducible comparisons. |
| `prefilter` | `true` | Set to `false` to send every area to the classifier. |
| `prefilter-threshold` | `0.08` | Short-circuit when Jev's probability is at or below this value. |
| `prefilter-max-input-chars` | `75000` | Larger diffs skip Jev and go straight to classification. |
| `max-concurrency` | `4` | Areas evaluated concurrently per PR. |
| `max-inline-diff-chars` | `150000` | Larger diffs are not inlined in agent prompts; the agent reads them from a file instead. |
| `agent-timeout-minutes` | `15` | Timeout per agent run. |
| `prompts-path` | bundled `prompts/` | Directory with your own `prefilter.md`, `classifier.md`, and `summarizer.md`. |
| `output-dir` | `$RUNNER_TEMP/code-area-subscriptions` | Where `results.json` and `report.md` are written. |

### Outputs

| Output | Description |
|---|---|
| `results-path` | Machine-readable `results.json`. |
| `report-path` | Human-readable `report.md`. It is also appended to the job summary. |
| `output-dir` | Directory containing both files. Upload it as an artifact. |
| `notifications` | JSON array of `{pr, area, status, url}`. |
| `discussions` | JSON object mapping area id to discussion URL (notify and reconcile). |
| `error-count` | Number of failed or incomplete evaluations. |
| `prefilter-errors` | Number of Jev prefilter errors; those areas went to the classifier. |
| `prefilter-service-errors` | Jev errors caused by the service rather than the diff (auth, billing, quota, rate limit, outage). |

## Permissions and credentials

| Credential | Where | Used for |
|---|---|---|
| `GITHUB_TOKEN` | automatic | In the consuming workflow: `contents: read`, `pull-requests: read`, and `discussions: write` (notify and reconcile only). |
| `CURSOR_API_KEY` | secret | Cursor SDK agents. Use a user API key from [Cursor Dashboard → Integrations](https://cursor.com/dashboard/integrations) or a team service-account key (**Team Settings → Service accounts**). The agents run locally on the runner, so the key needs no repository access. |
| `TYPESAFE_API_KEY` | secret | The Jev prefilter (`api.typesafe.ai`). Create the key in the TypeSafe dashboard. Not needed when `prefilter: false`. |
| `PSIBASE_VARIABLES_TOKEN` | secret, in this repository only | Lets the evaluation workflow here read `CODE_AREAS` from `gofractally/psibase`. Use a fine-grained personal access token with resource owner **gofractally**, repository access **only `gofractally/psibase`**, and the single repository permission **Variables: Read-only**. A workflow running inside psibase itself doesn't need it, because it reads `${{ vars.CODE_AREAS }}` directly. |

Credentials reach the action only through inputs and are masked in logs. Agents never receive GitHub credentials.

**Agent sandboxing.** Each agent is a local Cursor SDK agent that only has the `read`, `grep`, `glob`, and `ls` tools. An approval handler rejects any write, delete, shell, MCP, or out-of-workspace read request. Ambient Cursor settings, rules, and MCP servers are not loaded (`settingSources: []`). Agents only return JSON, which is validated against a schema; `relevantFiles` must be files from the diff. An invalid reply gets one correction request before the area is recorded as failed.

## Reliability

- **Idempotent retries.** Before classifying, `notify` mode skips areas that already have a notification for the PR. Re-running a failed job only redoes the missing work and never double-posts.
- **Concurrent runs.** Discussions and comments are checked before they're created and re-checked afterwards. If two runs race, the earliest discussion or comment wins, and the losing run deletes only what it created itself. The example workflow also uses a `concurrency` group.
- **Partial failure.** Each area is independent. When one agent fails, successful areas are still posted. In `notify` mode the job then fails so that a retry can fill the gap. In `dry-run` mode the failure is reported and the job succeeds.
- **Logs.** Each PR gets a collapsible log group, with one line per area per stage (Jev probability, classification decision, notification URL) plus agent and run IDs for tracing.

## Historical evaluation

Run **Actions → Evaluate against historical PRs → Run workflow** in this repository. It checks out `gofractally/psibase` (override with the `TARGET_REPOSITORY` variable), reads the live `CODE_AREAS` variable, and runs the real pipeline in `dry-run` mode. Each PR is evaluated against a worktree at its own merge commit, not current `main`. Nothing is written to psibase.

| Input | Effect |
|---|---|
| `pull_requests` | Specific PR numbers, e.g. `2453,2244`. |
| `latest` | The N most recently merged PRs. |
| `merged_since`, `merged_until` | A merge-date window, optionally combined with `latest`. |
| `area_ids` | Restrict to some areas. |
| `prefilter` | `disabled` sends every area to Composer, so you can judge the classifier alone and see what Jev would have skipped. |
| `prefilter_threshold` | Try thresholds above 0 to measure how many more runs Jev could save. |
| `classifier_model`, `summarizer_model`, `max_concurrency` | Compare models and throughput. |

Each run produces:

- **A job summary**: the settings, per-stage results with latency, tokens, and cost, Composer executions avoided (count and percentage), a per-PR table, errors, and collapsible per-PR details.
- **An artifact `code-area-evaluation-N`** containing:
  - `report.md`: the full human-readable report. For every PR it shows the link and title, the Jev probability and short-circuit status for each area, Composer's decision, reasoning, and relevant files, the exact notification text, and per-agent latency, tokens, and cost.
  - `results.json`: the same data in machine-readable form, plus the model settings, threshold, SHA-256 hashes of all three prompts, and the exact area definitions used. Use it to compare runs across prompt, model, threshold, and area changes:

```bash
gh run download <run-id> -R gofractally/code-area-subscriptions -D eval-a
jq -r '.pulls[] | .number as $n | .areas[] | [$n, .areaId, (.prefilter.probability // "-"), (.classification.affected // "-")] | @tsv' \
  eval-a/*/results.json
```

Cost comes from the Cursor SDK's `getUsage()` when your account has usage reporting enabled; otherwise the report shows token counts only. Jev usage fields are recorded whenever the API returns them.

### Suggested refinement loop

1. Evaluate 20–50 recent PRs with `prefilter: disabled`. Read the Composer decisions and fix area descriptions or `prompts/classifier.md` until the decisions are right.
2. Evaluate the same PRs with the prefilter enabled. Any area that Composer marked affected but Jev short-circuited is a prefilter miss. Raise the threshold only while misses stay at zero.
3. Refine `prompts/summarizer.md` against the notification text in the report.

## Phase 2 integration

1. Enable Discussions on the target repository and create the **Code Areas** category in the Announcement format.
2. Add `CURSOR_API_KEY` and `TYPESAFE_API_KEY` as secrets in the target repository.
3. Tag a release of this action, e.g. `v1`, and copy `examples/code-area-subscriptions.yml` into the target's `.github/workflows/`.
4. Run it once with `mode: reconcile` to create the discussions, and announce them so developers can subscribe.

## Development

```bash
npm install
npm run typecheck
# Run locally against a clone (dry run, no GitHub writes):
INPUT_MODE=dry-run INPUT_REPOSITORY=gofractally/psibase INPUT_REPOSITORY_PATH=../psibase \
INPUT_GITHUB_TOKEN=$(gh auth token) INPUT_PULL_REQUESTS=2453 \
INPUT_CURSOR_API_KEY=... INPUT_TYPESAFE_API_KEY=... node src/main.ts
```
