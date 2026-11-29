import { readFile } from "node:fs/promises";
import { GithubError } from "./github.js";

/**
 * What a deployment tells a CI job: where the preview is and which commit it was built from.
 * Vercel reports previews to GitHub as `deployment_status` events by default, and can also send a
 * `repository_dispatch` event of type `vercel.deployment.success`. Both shapes are read here.
 * Field names follow Vercel's and GitHub's documentation; neither has been run against a live deployment.
 */
export interface DeploymentInfo {
  source: "deployment_status" | "repository_dispatch";
  /** "success" when the preview is ready. Anything else means there is nothing to check yet. */
  state: string;
  environment?: string;
  /** The preview origin, always with http(s). */
  url?: string;
  sha?: string;
}

function normalizeUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  const withScheme = /^https?:\/\//i.test(text) ? text : /^[a-z][a-z0-9+.-]*:/i.test(text) ? "" : `https://${text}`;
  try {
    const url = new URL(withScheme);
    return url.origin + (url.pathname === "/" ? "" : url.pathname.replace(/\/$/, ""));
  } catch {
    return undefined;
  }
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

export function parseDeploymentEvent(payload: unknown): DeploymentInfo {
  const root = obj(payload);
  const status = obj(root?.["deployment_status"]);
  if (status) {
    const deployment = obj(root?.["deployment"]);
    return {
      source: "deployment_status",
      state: str(status["state"]) ?? "unknown",
      environment: str(deployment?.["environment"]) ?? str(status["environment"]),
      url: normalizeUrl(status["environment_url"]) ?? normalizeUrl(status["target_url"]),
      sha: str(deployment?.["sha"]),
    };
  }
  const client = obj(root?.["client_payload"]);
  if (client) {
    const action = str(root?.["action"]) ?? "";
    const git = obj(client["git"]);
    return {
      source: "repository_dispatch",
      state: action === "vercel.deployment.success" ? "success" : action || "unknown",
      environment: str(client["environment"]),
      url: normalizeUrl(client["url"]),
      sha: str(git?.["sha"]),
    };
  }
  throw new GithubError("the GitHub event is not a deployment_status or a Vercel repository_dispatch event");
}

export async function readDeploymentEvent(file: string): Promise<DeploymentInfo> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new GithubError(`could not read the GitHub event file (${file}); --from-deployment only works inside a GitHub Actions deployment_status job`);
  }
  try {
    return parseDeploymentEvent(JSON.parse(raw));
  } catch (error) {
    if (error instanceof GithubError) throw error;
    throw new GithubError(`the GitHub event file is not valid JSON`);
  }
}

/**
 * Whether there is a preview to check. Production deployments are skipped because they are not a pull
 * request. The environment name Vercel uses for previews is not confirmed, so anything not named
 * production is treated as a preview.
 */
export function previewVerdict(info: DeploymentInfo): { check: true } | { check: false; reason: string } {
  if (info.state !== "success") return { check: false, reason: `the deployment is "${info.state}", not "success", so there is nothing to check yet` };
  if (info.environment && /prod/i.test(info.environment)) return { check: false, reason: `"${info.environment}" is a production deployment, not a pull request preview` };
  if (!info.url) return { check: false, reason: "the deployment event carries no preview URL" };
  return { check: true };
}

export interface PrLookup {
  number: number;
  /** The branch the PR merges into, e.g. "main". */
  baseRef: string;
}

/** The open pull request that contains a commit, with the branch it targets. Needs a token that can read pull requests. */
export async function findPullRequestForSha(options: {
  repo: string;
  sha: string;
  token: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<PrLookup | undefined> {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(options.repo)) throw new GithubError(`repository must look like "owner/name" (got "${options.repo}")`);
  if (!/^[0-9a-f]{7,40}$/i.test(options.sha)) throw new GithubError("the deployment's commit is not a valid sha");
  const api = (options.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(`${api}/repos/${options.repo}/commits/${options.sha}/pulls?per_page=30`, {
      headers: {
        authorization: `Bearer ${options.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch (error) {
    throw new GithubError(`could not reach GitHub: ${(error as Error).message.split("\n")[0]}`);
  }
  if (!response.ok) throw new GithubError(`finding the pull request for ${options.sha.slice(0, 7)} failed with HTTP ${response.status}`);
  const pulls = (await response.json()) as { number?: number; state?: string; base?: { ref?: string } }[];
  const open = pulls.find((p) => p.state === "open" && typeof p.number === "number" && p.base?.ref);
  return open ? { number: open.number!, baseRef: open.base!.ref! } : undefined;
}
