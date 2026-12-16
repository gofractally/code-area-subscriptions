import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PullRequest } from "./github.ts";

const run = promisify(execFile);

async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repoPath, ...args], {
    maxBuffer: 1024 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout;
}

async function hasCommit(repoPath: string, sha: string): Promise<boolean> {
  try {
    await git(repoPath, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export interface PullDiff {
  text: string;
  files: string[];
}

export async function ensurePullCommits(repoPath: string, pr: PullRequest): Promise<void> {
  const missing: string[] = [];
  if (!(await hasCommit(repoPath, pr.mergeCommitSha))) missing.push(pr.mergeCommitSha);
  if (!(await hasCommit(repoPath, pr.headSha))) missing.push(`+refs/pull/${pr.number}/head:refs/code-area-subscriptions/pr-${pr.number}`);
  if (missing.length === 0) return;
  await git(repoPath, ["fetch", "--no-tags", "--quiet", "origin", ...missing]);
}

/**
 * The PR's changes as GitHub shows them: from the merge base of the target
 * branch (as it was just before the merge) to the PR head. Works for merge,
 * squash and rebase merges because merge^1 is the target branch before merging.
 */
export async function pullDiff(repoPath: string, pr: PullRequest): Promise<PullDiff> {
  const range = `${pr.mergeCommitSha}^1...${pr.headSha}`;
  const text = await git(repoPath, ["diff", "--no-color", "--no-ext-diff", "--find-renames", range]);
  const names = await git(repoPath, ["diff", "--no-color", "--no-ext-diff", "--find-renames", "--name-only", "-z", range]);
  return { text, files: names.split("\0").filter((f) => f !== "") };
}

export interface Worktree {
  path: string;
  dispose(): Promise<void>;
}

export async function addWorktree(repoPath: string, sha: string): Promise<Worktree> {
  const path = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "code-area-worktree-"));
  await git(repoPath, ["worktree", "add", "--detach", "--force", path, sha]);
  return {
    path,
    async dispose() {
      await git(repoPath, ["worktree", "remove", "--force", path]).catch(() => rm(path, { recursive: true, force: true }));
    },
  };
}
