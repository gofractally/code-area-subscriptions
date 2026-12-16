import { sleep } from "./concurrency.ts";
import * as log from "./log.ts";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const GRAPHQL = process.env.GITHUB_GRAPHQL_URL ?? `${API}/graphql`;
const MAX_ATTEMPTS = 4;

export class GitHubError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  author: string;
  baseRef: string;
  headSha: string;
  mergeCommitSha: string;
  mergedAt: string;
}

interface RawPull {
  number: number;
  title: string;
  html_url: string;
  user: { login: string } | null;
  base: { ref: string };
  head: { sha: string };
  merge_commit_sha: string | null;
  merged_at: string | null;
  updated_at: string;
}

function toPullRequest(raw: RawPull): PullRequest {
  if (!raw.merged_at || !raw.merge_commit_sha) {
    throw new Error(`PR #${raw.number} is not merged`);
  }
  return {
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    author: raw.user?.login ?? "ghost",
    baseRef: raw.base.ref,
    headSha: raw.head.sha,
    mergeCommitSha: raw.merge_commit_sha,
    mergedAt: raw.merged_at,
  };
}

function splitRepo(repo: string): { owner: string; name: string } {
  const [owner, name, ...rest] = repo.split("/");
  if (!owner || !name || rest.length > 0) throw new Error(`invalid repository "${repo}", expected owner/name`);
  return { owner, name };
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (response.headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset)) {
    return Math.max(1000, reset * 1000 - Date.now());
  }
  return 2 ** attempt * 1000;
}

export class GitHub {
  readonly #token: string;

  constructor(token: string) {
    if (!token) throw new Error("a GitHub token is required");
    this.#token = token;
  }

  async #fetch(url: string, init: RequestInit & { accept?: string }): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          ...init,
          headers: {
            Authorization: `Bearer ${this.#token}`,
            Accept: init.accept ?? "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "code-area-subscriptions",
            ...(init.body ? { "Content-Type": "application/json" } : {}),
          },
        });
      } catch (err) {
        if (attempt >= MAX_ATTEMPTS) throw err;
        log.warning(`GitHub request failed (${log.errorMessage(err)}); retrying`);
        await sleep(2 ** attempt * 1000);
        continue;
      }
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("retry-after") !== null || response.headers.get("x-ratelimit-remaining") === "0"));
      if ((rateLimited || response.status >= 500) && attempt < MAX_ATTEMPTS) {
        const delay = retryDelayMs(response, attempt);
        log.warning(`GitHub returned ${response.status} for ${init.method ?? "GET"} ${url}; retrying in ${Math.round(delay / 1000)}s`);
        await response.body?.cancel();
        await sleep(delay);
        continue;
      }
      return response;
    }
  }

  async rest<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(`${API}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubError(`GitHub ${method} ${path} failed (${response.status}): ${text.slice(0, 500)}`, response.status);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const response = await this.#fetch(GRAPHQL, { method: "POST", body: JSON.stringify({ query, variables }) });
      const text = await response.text();
      if (!response.ok) {
        throw new GitHubError(`GitHub GraphQL failed (${response.status}): ${text.slice(0, 500)}`, response.status);
      }
      const parsed = JSON.parse(text) as { data?: T; errors?: { type?: string; message: string }[] };
      if (parsed.errors?.length) {
        if (parsed.errors.some((e) => e.type === "RATE_LIMITED") && attempt < MAX_ATTEMPTS) {
          await sleep(2 ** attempt * 5000);
          continue;
        }
        throw new GitHubError(`GitHub GraphQL error: ${parsed.errors.map((e) => e.message).join("; ")}`, 200);
      }
      return parsed.data as T;
    }
  }

  async getRepoVariable(repo: string, name: string): Promise<string> {
    const { owner, name: repoName } = splitRepo(repo);
    try {
      const variable = await this.rest<{ value: string }>(
        "GET",
        `/repos/${owner}/${repoName}/actions/variables/${encodeURIComponent(name)}`,
      );
      return variable.value;
    } catch (err) {
      if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) {
        throw new Error(
          `cannot read variable ${name} from ${repo} (${err.status}). The token needs the "Variables: read" ` +
            `repository permission on ${repo}, and the variable must exist.`,
        );
      }
      throw err;
    }
  }

  async getDefaultBranch(repo: string): Promise<string> {
    const { owner, name } = splitRepo(repo);
    return (await this.rest<{ default_branch: string }>("GET", `/repos/${owner}/${name}`)).default_branch;
  }

  async getMergedPull(repo: string, number: number): Promise<PullRequest> {
    const { owner, name } = splitRepo(repo);
    return toPullRequest(await this.rest<RawPull>("GET", `/repos/${owner}/${name}/pulls/${number}`));
  }

  /**
   * Scans closed PRs by most recent update. A PR merged at time T has
   * updated_at >= T, so once updated_at drops below the cutoff no later page
   * can contain a qualifying merge.
   */
  async listMergedPulls(
    repo: string,
    options: { base: string; latest?: number; since?: Date; until?: Date },
  ): Promise<PullRequest[]> {
    const { owner, name } = splitRepo(repo);
    const found: RawPull[] = [];
    const cutoff = (): number => {
      let value = options.since?.getTime() ?? -Infinity;
      if (options.latest !== undefined && found.length >= options.latest) {
        const mergedTimes = found.map((p) => Date.parse(p.merged_at!)).sort((a, b) => b - a);
        value = Math.max(value, mergedTimes[options.latest - 1]!);
      }
      return value;
    };
    for (let page = 1; ; page++) {
      const query = `state=closed&base=${encodeURIComponent(options.base)}&sort=updated&direction=desc&per_page=100&page=${page}`;
      const pulls = await this.rest<RawPull[]>("GET", `/repos/${owner}/${name}/pulls?${query}`);
      for (const pull of pulls) {
        if (!pull.merged_at) continue;
        const merged = Date.parse(pull.merged_at);
        if (options.since && merged < options.since.getTime()) continue;
        if (options.until && merged > options.until.getTime()) continue;
        found.push(pull);
      }
      const last = pulls.at(-1);
      if (pulls.length < 100 || !last || Date.parse(last.updated_at) < cutoff()) break;
    }
    found.sort((a, b) => Date.parse(b.merged_at!) - Date.parse(a.merged_at!));
    const selected = options.latest === undefined ? found : found.slice(0, options.latest);
    return selected.map(toPullRequest);
  }
}

export { splitRepo };
