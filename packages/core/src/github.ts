import { readFile } from "node:fs/promises";

/** Hidden marker that identifies the harness's own comment so it can be updated in place. */
export const COMMENT_MARKER = "<!-- dqh-design-check -->";

const MAX_COMMENT_CHARS = 60_000;

export class GithubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubError";
  }
}

export interface PrTarget {
  /** "owner/name" */
  repo: string;
  pr: number;
}

export interface PrTargetInput {
  repo?: string;
  pr?: string | number;
  env: Record<string, string | undefined>;
}

/** Repo and PR number from flags, else from GitHub Actions environment variables. */
export async function resolvePrTarget(input: PrTargetInput): Promise<PrTarget> {
  const repo = input.repo ?? input.env["GITHUB_REPOSITORY"];
  if (!repo || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) throw new GithubError(`repository must look like "owner/name" (got ${repo ? `"${repo}"` : "nothing"}); pass --repo or run in GitHub Actions`);

  let pr: number | undefined = input.pr !== undefined ? Number(input.pr) : undefined;
  if (pr === undefined) {
    const ref = /^refs\/pull\/(\d+)\//.exec(input.env["GITHUB_REF"] ?? "");
    if (ref) pr = Number(ref[1]);
  }
  if (pr === undefined && input.env["GITHUB_EVENT_PATH"]) {
    try {
      const event = JSON.parse(await readFile(input.env["GITHUB_EVENT_PATH"], "utf8")) as { pull_request?: { number?: number }; number?: number };
      pr = event.pull_request?.number ?? event.number;
    } catch {
      // fall through to the error below
    }
  }
  if (pr === undefined || !Number.isInteger(pr) || pr <= 0) throw new GithubError("could not tell which pull request to comment on; pass --pr <number>");
  return { repo, pr };
}

export interface UpsertOptions {
  target: PrTarget;
  token: string;
  body: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}

interface ApiComment {
  id: number;
  body?: string;
  html_url?: string;
}

/**
 * Post the report as one comment on the pull request, or update the harness's earlier
 * comment in place so a PR never collects a pile of them. The token is never logged.
 */
export async function upsertPrComment(options: UpsertOptions): Promise<{ action: "created" | "updated"; url?: string }> {
  const api = (options.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  const base = `${api}/repos/${options.target.repo}/issues`;
  const headers = {
    authorization: `Bearer ${options.token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };

  let body = `${COMMENT_MARKER}\n${options.body}`;
  if (body.length > MAX_COMMENT_CHARS) body = `${body.slice(0, MAX_COMMENT_CHARS)}\n\n(report truncated)`;

  const call = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await doFetch(url, { ...init, headers });
    } catch (error) {
      throw new GithubError(`could not reach GitHub: ${(error as Error).message.split("\n")[0]}`);
    }
  };

  let existing: ApiComment | undefined;
  for (let page = 1; page <= 20 && !existing; page++) {
    const response = await call(`${base}/${options.target.pr}/comments?per_page=100&page=${page}`, { method: "GET" });
    if (!response.ok) throw new GithubError(`listing comments failed with HTTP ${response.status}`);
    const comments = (await response.json()) as ApiComment[];
    existing = comments.find((c) => c.body?.includes(COMMENT_MARKER));
    if (comments.length < 100) break;
  }

  if (existing) {
    const response = await call(`${base}/comments/${existing.id}`, { method: "PATCH", body: JSON.stringify({ body }) });
    if (response.ok) return { action: "updated", url: ((await response.json()) as ApiComment).html_url };
    // Someone else's comment can carry the marker; do not fight over it, post our own.
    if (response.status !== 403 && response.status !== 404) throw new GithubError(`updating the comment failed with HTTP ${response.status}`);
  }

  const response = await call(`${base}/${options.target.pr}/comments`, { method: "POST", body: JSON.stringify({ body }) });
  if (!response.ok) throw new GithubError(`posting the comment failed with HTTP ${response.status}`);
  return { action: "created", url: ((await response.json()) as ApiComment).html_url };
}
