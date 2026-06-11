/**
 * GitHub read-only connector.
 *
 * A small, focused connector over the GitHub REST API for read actions
 * (repositories and issues). It uses a token supplied by the caller (the API
 * gateway holds it) and never mutates anything. Returned content is treated as
 * EXTERNAL_UNTRUSTED by the rest of the system.
 *
 * Write actions are intentionally not implemented here — they belong behind an
 * approval gate in a later change, mirroring the Gmail/Calendar write pattern.
 */
const GITHUB_API = "https://api.github.com";

export interface GitHubRepoSummary {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  description: string | null;
  htmlUrl: string;
  updatedAt: string | null;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  user: string | null;
  createdAt: string | null;
  isPullRequest: boolean;
}

export class GitHubReadError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export class GitHubReadConnector {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private async get(path: string): Promise<unknown> {
    const response = await this.fetchImpl(`${GITHUB_API}${path}`, {
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "manasvi"
      }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message =
        body && typeof body === "object" && "message" in body
          ? String((body as { message?: unknown }).message)
          : `GitHub request failed (${response.status})`;
      throw new GitHubReadError(response.status, message);
    }
    return body;
  }

  /** List repositories the authenticated user can access. */
  async listRepos(
    input: { perPage?: number | undefined; sort?: "created" | "updated" | "pushed" | "full_name" | undefined } = {}
  ): Promise<{ repos: GitHubRepoSummary[] }> {
    const perPage = Math.min(Math.max(input.perPage ?? 30, 1), 100);
    const sort = input.sort ?? "updated";
    const data = (await this.get(`/user/repos?per_page=${perPage}&sort=${sort}`)) as Array<Record<string, unknown>>;
    return {
      repos: data.map((repo) => ({
        id: Number(repo.id),
        name: String(repo.name),
        fullName: String(repo.full_name),
        private: Boolean(repo.private),
        description: (repo.description as string | null) ?? null,
        htmlUrl: String(repo.html_url),
        updatedAt: (repo.updated_at as string | null) ?? null
      }))
    };
  }

  /** List issues for a repository (open by default). */
  async listIssues(input: {
    owner: string;
    repo: string;
    state?: "open" | "closed" | "all" | undefined;
    perPage?: number | undefined;
  }): Promise<{ issues: GitHubIssueSummary[] }> {
    const perPage = Math.min(Math.max(input.perPage ?? 30, 1), 100);
    const state = input.state ?? "open";
    const data = (await this.get(
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues?state=${state}&per_page=${perPage}`
    )) as Array<Record<string, unknown>>;
    return {
      issues: data.map((issue) => ({
        number: Number(issue.number),
        title: String(issue.title),
        state: String(issue.state),
        htmlUrl: String(issue.html_url),
        user: issue.user && typeof issue.user === "object" ? String((issue.user as { login?: unknown }).login) : null,
        createdAt: (issue.created_at as string | null) ?? null,
        isPullRequest: Boolean(issue.pull_request)
      }))
    };
  }
}
