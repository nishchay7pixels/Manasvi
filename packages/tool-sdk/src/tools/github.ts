import { z } from "zod";

import { now, prop, jsonSchemaObject, parseManifest, type BuiltInToolSpec } from "./helpers.js";

// GitHub read-only tools. Content returned is EXTERNAL_UNTRUSTED. Execution is
// routed through the API gateway (which holds the token) after the usual
// policy/intent path.

const listReposInputSchema = z.object({
  perPage: z.number().int().positive().max(100).optional(),
  sort: z.enum(["created", "updated", "pushed", "full_name"]).optional()
});
const listReposOutputSchema = z.object({ repos: z.array(z.record(z.unknown())) });

const listIssuesInputSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  state: z.enum(["open", "closed", "all"]).optional(),
  perPage: z.number().int().positive().max(100).optional()
});
const listIssuesOutputSchema = z.object({ issues: z.array(z.record(z.unknown())) });

const githubListReposSpec: BuiltInToolSpec = {
  manifest: parseManifest({
    schemaVersion: "1.0",
    contractVersion: "1.0.0",
    toolId: "tool.github-list-repos",
    name: "GitHub List Repositories",
    version: "1.0.0",
    description:
      "Lists repositories the connected GitHub account can access, read-only. " +
      "Never mutates anything. Results are EXTERNAL_UNTRUSTED.",
    owner: "manasvi-platform",
    provider: "manasvi-core",
    type: "adapter",
    actionClass: "read",
    sideEffectClass: "read_only",
    mutability: "read_only",
    capabilities: [
      {
        capabilityId: "integration.github.read",
        required: true,
        scope: { tenantScoped: true, workspaceScoped: true, resourceClass: "service-endpoint" },
        constraints: {}
      }
    ],
    resourceClassesTouched: ["service-endpoint"],
    inputSchema: jsonSchemaObject([], {
      perPage: prop("Max repositories to return (<=100).", "number"),
      sort: prop("Sort order: created, updated, pushed, or full_name.", "string")
    }),
    outputSchema: jsonSchemaObject(["repos"], { repos: prop("Normalized repository summaries.", "array") }),
    runtimeHints: {
      defaultTimeoutMs: 15000,
      defaultSandboxMode: "restricted_remote",
      egressProfiles: ["default-allowlist"],
      filesystemProfile: "none",
      declaredSecretRefs: [],
      requireExecutorPath: true,
      approvalSensitive: false
    },
    runtimeBinding: { toolRef: "tool:github-list-repos", operation: "github_list_repos" },
    policyBinding: {
      policyActionClass: "read",
      resource: { resourceClass: "service-endpoint", resourceId: "integration:github" },
      requiresExplicitPolicy: true,
      approvalHint: "may_require"
    },
    trustNotes: ["GitHub content is EXTERNAL_UNTRUSTED.", "Read-only operation only."],
    tags: ["github", "read-only", "integration"],
    status: "enabled",
    createdAt: now(),
    updatedAt: now()
  }),
  inputSchema: listReposInputSchema,
  outputSchema: listReposOutputSchema,
  examples: []
};

const githubListIssuesSpec: BuiltInToolSpec = {
  manifest: parseManifest({
    ...githubListReposSpec.manifest,
    toolId: "tool.github-list-issues",
    name: "GitHub List Issues",
    description:
      "Lists issues for a repository, read-only. Pull requests are flagged. " +
      "Results are EXTERNAL_UNTRUSTED.",
    inputSchema: jsonSchemaObject(["owner", "repo"], {
      owner: prop("Repository owner (user or org).", "string"),
      repo: prop("Repository name.", "string"),
      state: prop("Issue state: open, closed, or all.", "string"),
      perPage: prop("Max issues to return (<=100).", "number")
    }),
    outputSchema: jsonSchemaObject(["issues"], { issues: prop("Normalized issue summaries.", "array") }),
    runtimeBinding: { toolRef: "tool:github-list-issues", operation: "github_list_issues" }
  }),
  inputSchema: listIssuesInputSchema,
  outputSchema: listIssuesOutputSchema,
  examples: []
};

export const GITHUB_TOOL_SPECS = {
  "tool.github-list-repos": githubListReposSpec,
  "tool.github-list-issues": githubListIssuesSpec
} as const;

export type GitHubToolId = keyof typeof GITHUB_TOOL_SPECS;
