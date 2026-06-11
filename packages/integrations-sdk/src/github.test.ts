import assert from "node:assert/strict";
import test from "node:test";

import { GitHubReadConnector, GitHubReadError } from "./github.js";

function fakeFetch(routes: Record<string, { status?: number; body: unknown }>): typeof fetch {
  return (async (url: string | URL) => {
    const key = url.toString().replace("https://api.github.com", "");
    const matched = Object.entries(routes).find(([prefix]) => key.startsWith(prefix));
    const entry = matched?.[1] ?? { status: 404, body: { message: "not found" } };
    return {
      ok: (entry.status ?? 200) < 400,
      status: entry.status ?? 200,
      json: async () => entry.body
    } as Response;
  }) as typeof fetch;
}

test("listRepos normalizes the GitHub response", async () => {
  const connector = new GitHubReadConnector(
    "token",
    fakeFetch({
      "/user/repos": {
        body: [
          { id: 1, name: "manasvi", full_name: "acme/manasvi", private: true, description: "agent", html_url: "https://x", updated_at: "2026-01-01T00:00:00Z" }
        ]
      }
    })
  );
  const { repos } = await connector.listRepos({ perPage: 10 });
  assert.equal(repos.length, 1);
  assert.equal(repos[0]?.fullName, "acme/manasvi");
  assert.equal(repos[0]?.private, true);
});

test("listIssues separates pull requests via the pull_request marker", async () => {
  const connector = new GitHubReadConnector(
    "token",
    fakeFetch({
      "/repos/acme/manasvi/issues": {
        body: [
          { number: 7, title: "bug", state: "open", html_url: "https://x/7", user: { login: "alice" }, created_at: "2026-01-02T00:00:00Z" },
          { number: 8, title: "pr", state: "open", html_url: "https://x/8", user: { login: "bob" }, created_at: "2026-01-03T00:00:00Z", pull_request: { url: "x" } }
        ]
      }
    })
  );
  const { issues } = await connector.listIssues({ owner: "acme", repo: "manasvi" });
  assert.equal(issues.length, 2);
  assert.equal(issues.find((i) => i.number === 7)?.isPullRequest, false);
  assert.equal(issues.find((i) => i.number === 8)?.isPullRequest, true);
});

test("non-OK responses raise GitHubReadError with the API message", async () => {
  const connector = new GitHubReadConnector(
    "token",
    fakeFetch({ "/user/repos": { status: 401, body: { message: "Bad credentials" } } })
  );
  await assert.rejects(
    () => connector.listRepos(),
    (error: unknown) => error instanceof GitHubReadError && error.status === 401 && /Bad credentials/.test(error.message)
  );
});
