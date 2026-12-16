import type { Area } from "./config.ts";
import { splitRepo, type GitHub } from "./github.ts";
import * as log from "./log.ts";

const AREA_MARKER = /<!--\s*code-area-subscriptions:area\s+id=([a-z0-9._-]+)\s*-->/;
const STATUS_MARKER = "<!-- code-area-subscriptions:status -->";
const JEV_EVENT_MARKER = /<!--\s*code-area-subscriptions:status-event\s+jev=(failing|ok)\s*-->/;
const STATUS_TITLE = "Code area subscriptions status";
const ACTION_URL = "https://github.com/gofractally/code-area-subscriptions";

export interface AreaDiscussion {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
}

export interface Category {
  repositoryId: string;
  categoryId: string;
  name: string;
}

export type ReconcileAction = "created" | "updated" | "unchanged" | "would-create" | "would-update";

export interface ReconcileResult {
  discussions: Map<string, AreaDiscussion>;
  /** Discussion for operational notices such as Jev failing; undefined in a dry run before it exists. */
  status?: AreaDiscussion;
  actions: { areaId: string; action: ReconcileAction; url?: string }[];
  inactive: { areaId: string; url: string }[];
}

export function areaMarker(areaId: string): string {
  return `<!-- code-area-subscriptions:area id=${areaId} -->`;
}

export function notificationMarker(repo: string, pr: number, areaId: string): string {
  return `<!-- code-area-subscriptions:notification area=${areaId} pr=${repo}#${pr} -->`;
}

export function renderAreaBody(area: Area): string {
  return [
    area.description,
    "",
    "---",
    "",
    "**Subscribe to this discussion** to be notified when a merged pull request meaningfully affects this area. " +
      "Each notification is posted here as a comment with an area-specific summary of the change.",
    "",
    `<sub>Managed automatically by [code-area-subscriptions](${ACTION_URL}). ` +
      "Edits to this post are overwritten; change the area definition in the repository's `CODE_AREAS` variable instead.</sub>",
    "",
    areaMarker(area.id),
  ].join("\n");
}

export function renderStatusBody(): string {
  return [
    "Operational notices from code-area-subscriptions, such as the Jev prefilter failing (for example when the TypeSafe account is out of funds) and recovering.",
    "",
    "**Subscribe to this discussion** to be notified of them.",
    "",
    `<sub>Managed automatically by [code-area-subscriptions](${ACTION_URL}).</sub>`,
    "",
    STATUS_MARKER,
  ].join("\n");
}

function byNumber(a: AreaDiscussion, b: AreaDiscussion): number {
  return a.number - b.number;
}

export class Discussions {
  readonly #client: GitHub;
  readonly #repo: string;
  readonly #pullRepo: string;

  /** `repo` holds the discussions; `pullRepo` is the repository whose pull requests are announced. */
  constructor(client: GitHub, repo: string, pullRepo: string = repo) {
    this.#client = client;
    this.#repo = repo;
    this.#pullRepo = pullRepo;
  }

  async getCategory(nameOrSlug: string): Promise<Category> {
    const { owner, name } = splitRepo(this.#repo);
    const data = await this.#client.graphql<{
      repository: {
        id: string;
        hasDiscussionsEnabled: boolean;
        discussionCategories: { nodes: { id: string; name: string; slug: string }[] };
      };
    }>(
      `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          id
          hasDiscussionsEnabled
          discussionCategories(first: 100) { nodes { id name slug } }
        }
      }`,
      { owner, name },
    );
    const repo = data.repository;
    if (!repo.hasDiscussionsEnabled) {
      throw new Error(`Discussions are not enabled on ${this.#repo}. Enable them in Settings → General → Features.`);
    }
    const wanted = nameOrSlug.trim().toLowerCase();
    const category = repo.discussionCategories.nodes.find(
      (c) => c.name.toLowerCase() === wanted || c.slug.toLowerCase() === wanted,
    );
    if (!category) {
      throw new Error(
        `Discussion category "${nameOrSlug}" does not exist on ${this.#repo}. ` +
          "Create it under Discussions → Categories (the GitHub API cannot create categories).",
      );
    }
    return { repositoryId: repo.id, categoryId: category.id, name: category.name };
  }

  /** All discussions in the category that carry an area marker, grouped by area id and sorted by number. */
  async listAreaDiscussions(category: Category): Promise<Map<string, AreaDiscussion[]>> {
    const byArea = new Map<string, AreaDiscussion[]>();
    for (const discussion of await this.#listCategory(category)) {
      const id = AREA_MARKER.exec(discussion.body)?.[1];
      if (!id) continue;
      const list = byArea.get(id) ?? [];
      list.push(discussion);
      byArea.set(id, list);
    }
    for (const list of byArea.values()) list.sort(byNumber);
    return byArea;
  }

  async #listStatusDiscussions(category: Category): Promise<AreaDiscussion[]> {
    return (await this.#listCategory(category)).filter((d) => d.body.includes(STATUS_MARKER)).sort(byNumber);
  }

  async #listCategory(category: Category): Promise<AreaDiscussion[]> {
    const { owner, name } = splitRepo(this.#repo);
    const all: AreaDiscussion[] = [];
    let after: string | null = null;
    for (;;) {
      const data: {
        repository: {
          discussions: {
            nodes: AreaDiscussion[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      } = await this.#client.graphql(
        `query($owner: String!, $name: String!, $category: ID!, $after: String) {
          repository(owner: $owner, name: $name) {
            discussions(first: 100, after: $after, categoryId: $category) {
              nodes { id number title body url }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        { owner, name, category: category.categoryId, after },
      );
      all.push(...data.repository.discussions.nodes);
      const page = data.repository.discussions.pageInfo;
      if (!page.hasNextPage) break;
      after = page.endCursor;
    }
    return all;
  }

  async reconcile(category: Category, areas: Area[], dryRun: boolean): Promise<ReconcileResult> {
    const existing = await this.listAreaDiscussions(category);
    const result: ReconcileResult = { discussions: new Map(), actions: [], inactive: [] };

    for (const area of areas) {
      const title = area.name;
      const body = renderAreaBody(area);
      const matches = existing.get(area.id) ?? [];
      if (matches.length > 1) {
        log.warning(
          `Area ${area.id} has ${matches.length} discussions (${matches.map((d) => `#${d.number}`).join(", ")}); using #${matches[0]!.number}`,
        );
      }
      const current = matches[0];
      if (!current) {
        if (dryRun) {
          result.actions.push({ areaId: area.id, action: "would-create" });
          continue;
        }
        const created = await this.#create(category, title, body, async () =>
        (await this.listAreaDiscussions(category)).get(area.id)?.[0],
      );
        result.discussions.set(area.id, created);
        result.actions.push({ areaId: area.id, action: "created", url: created.url });
        log.info(`Created discussion for area ${area.id}: ${created.url}`);
        continue;
      }
      if (current.title === title && current.body.trim() === body.trim()) {
        result.discussions.set(area.id, current);
        result.actions.push({ areaId: area.id, action: "unchanged", url: current.url });
        continue;
      }
      if (dryRun) {
        result.discussions.set(area.id, current);
        result.actions.push({ areaId: area.id, action: "would-update", url: current.url });
        continue;
      }
      await this.#client.graphql(
        `mutation($id: ID!, $title: String!, $body: String!) {
          updateDiscussion(input: { discussionId: $id, title: $title, body: $body }) { discussion { id } }
        }`,
        { id: current.id, title, body },
      );
      result.discussions.set(area.id, { ...current, title, body });
      result.actions.push({ areaId: area.id, action: "updated", url: current.url });
      log.info(`Updated discussion for area ${area.id}: ${current.url}`);
    }

    const active = new Set(areas.map((a) => a.id));
    for (const [areaId, matches] of existing) {
      if (!active.has(areaId)) result.inactive.push({ areaId, url: matches[0]!.url });
    }
    for (const { areaId, url } of result.inactive) {
      log.info(`Area ${areaId} is no longer configured; leaving ${url} in place and not posting to it`);
    }
    result.status = await this.#reconcileStatus(category, dryRun);
    return result;
  }

  async #reconcileStatus(category: Category, dryRun: boolean): Promise<AreaDiscussion | undefined> {
    const body = renderStatusBody();
    const current = (await this.#listStatusDiscussions(category))[0];
    if (!current) {
      if (dryRun) {
        log.info(`Would create the "${STATUS_TITLE}" discussion`);
        return undefined;
      }
      const created = await this.#create(category, STATUS_TITLE, body, async () =>
        (await this.#listStatusDiscussions(category))[0],
      );
      log.info(`Created status discussion: ${created.url}`);
      return created;
    }
    if (current.title === STATUS_TITLE && current.body.trim() === body.trim()) return current;
    if (dryRun) {
      log.info(`Would update status discussion ${current.url}`);
      return current;
    }
    await this.#client.graphql(
      `mutation($id: ID!, $title: String!, $body: String!) {
        updateDiscussion(input: { discussionId: $id, title: $title, body: $body }) { discussion { id } }
      }`,
      { id: current.id, title: STATUS_TITLE, body },
    );
    log.info(`Updated status discussion: ${current.url}`);
    return { ...current, title: STATUS_TITLE, body };
  }

  /**
   * Posts a Jev status comment only when the state changes, so subscribers get
   * one notice when Jev starts failing and one when it recovers.
   */
  async recordJevStatus(
    discussion: AreaDiscussion,
    state: "failing" | "ok",
    message: string,
  ): Promise<{ status: "posted" | "unchanged"; url?: string }> {
    const events = (await this.#listComments(discussion.id))
      .flatMap((c) => {
        const match = JEV_EVENT_MARKER.exec(c.body);
        return match ? [{ ...c, state: match[1] }] : [];
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const previous = events.at(-1)?.state ?? "ok";
    if (previous === state) return { status: "unchanged" };
    const body = `${message}\n\n<!-- code-area-subscriptions:status-event jev=${state} -->`;
    const data = await this.#client.graphql<{ addDiscussionComment: { comment: { url: string } } }>(
      `mutation($id: ID!, $body: String!) {
        addDiscussionComment(input: { discussionId: $id, body: $body }) { comment { url } }
      }`,
      { id: discussion.id, body },
    );
    return { status: "posted", url: data.addDiscussionComment.comment.url };
  }

  /**
   * Creates the discussion, then re-lists. If a concurrent run created one with
   * the same marker first, the lowest-numbered discussion wins and this run
   * deletes only the discussion it just created.
   */
  async #create(
    category: Category,
    title: string,
    body: string,
    findWinner: () => Promise<AreaDiscussion | undefined>,
  ): Promise<AreaDiscussion> {
    const data = await this.#client.graphql<{ createDiscussion: { discussion: AreaDiscussion } }>(
      `mutation($repo: ID!, $category: ID!, $title: String!, $body: String!) {
        createDiscussion(input: { repositoryId: $repo, categoryId: $category, title: $title, body: $body }) {
          discussion { id number title body url }
        }
      }`,
      { repo: category.repositoryId, category: category.categoryId, title, body },
    );
    const created = data.createDiscussion.discussion;
    const winner = await findWinner();
    if (winner && winner.id !== created.id) {
      log.warning(`A concurrent run already created ${winner.url}; deleting duplicate ${created.url}`);
      await this.#client.graphql(`mutation($id: ID!) { deleteDiscussion(input: { id: $id }) { clientMutationId } }`, {
        id: created.id,
      });
      return winner;
    }
    return created;
  }

  async #listComments(discussionId: string): Promise<{ id: string; body: string; url: string; createdAt: string }[]> {
    const comments: { id: string; body: string; url: string; createdAt: string }[] = [];
    let after: string | null = null;
    for (;;) {
      const data: {
        node: {
          comments: {
            nodes: { id: string; body: string; url: string; createdAt: string }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      } = await this.#client.graphql(
        `query($id: ID!, $after: String) {
          node(id: $id) {
            ... on Discussion {
              comments(first: 100, after: $after) {
                nodes { id body url createdAt }
                pageInfo { hasNextPage endCursor }
              }
            }
          }
        }`,
        { id: discussionId, after },
      );
      comments.push(...data.node.comments.nodes);
      if (!data.node.comments.pageInfo.hasNextPage) break;
      after = data.node.comments.pageInfo.endCursor;
    }
    return comments;
  }

  async #findMarked(discussionId: string, marker: string): Promise<{ id: string; url: string }[]> {
    const comments = await this.#listComments(discussionId);
    return comments
      .filter((c) => c.body.includes(marker))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async findNotification(discussion: AreaDiscussion, pr: number, areaId: string): Promise<string | undefined> {
    return (await this.#findMarked(discussion.id, notificationMarker(this.#pullRepo, pr, areaId)))[0]?.url;
  }

  /**
   * Posts at most one notification per (PR, area). Checks before posting, then
   * re-checks after; if a concurrent run posted first, deletes only this run's
   * comment.
   */
  async postNotification(
    discussion: AreaDiscussion,
    pr: number,
    areaId: string,
    body: string,
  ): Promise<{ status: "posted" | "already-posted"; url: string }> {
    const marker = notificationMarker(this.#pullRepo, pr, areaId);
    if (!body.includes(marker)) throw new Error("notification body is missing its marker");
    const before = (await this.#findMarked(discussion.id, marker))[0];
    if (before) return { status: "already-posted", url: before.url };

    const data = await this.#client.graphql<{ addDiscussionComment: { comment: { id: string; url: string } } }>(
      `mutation($id: ID!, $body: String!) {
        addDiscussionComment(input: { discussionId: $id, body: $body }) { comment { id url } }
      }`,
      { id: discussion.id, body },
    );
    const mine = data.addDiscussionComment.comment;
    const winner = (await this.#findMarked(discussion.id, marker))[0];
    if (winner && winner.id !== mine.id) {
      log.warning(`A concurrent run already notified ${winner.url}; deleting duplicate ${mine.url}`);
      await this.#client.graphql(
        `mutation($id: ID!) { deleteDiscussionComment(input: { id: $id }) { clientMutationId } }`,
        { id: mine.id },
      );
      return { status: "already-posted", url: winner.url };
    }
    return { status: "posted", url: mine.url };
  }
}
