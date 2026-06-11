/**
 * manasvi approvals <list|inspect|approve|reject>
 *
 * Approval queue management backed by approval-service.
 */

import { InternalTokenService, buildServicePrincipalReference } from "@manasvi/auth";
import { banner, section, info, warn, hint, style, success, table } from "../lib/ui.js";
import { loadConfig } from "../lib/config.js";
import { isPortInUse } from "../lib/health.js";
import { printJson, jsonFail, jsonOk } from "../lib/json.js";
import { envFilePath, readEnvFile } from "../lib/env.js";

export interface ApprovalsOptions {
  json?: boolean;
}

interface ApprovalRequestView {
  approvalRequestId: string;
  intentId: string;
  tenantId: string;
  workspaceId: string;
  actionClass: string;
  summary: string;
  policyReason: string;
  state: "pending" | "approved" | "rejected" | "expired" | "revoked" | "invalid";
  createdAt: string;
  expiresAt: string;
  risk: {
    score: number;
    level: string;
  };
  actor: {
    principalId: string;
    principalType: string;
  };
  target: {
    resourceClass: string;
    resourceId: string;
  };
}

interface ApprovalListResponse {
  requests: ApprovalRequestView[];
  count: number;
}

async function approvalAuthHeaders(projectPath: string): Promise<Record<string, string>> {
  const env = await readEnvFile(envFilePath(projectPath));
  const keyId = env.INTERNAL_AUTH_KEY_ID;
  const signingSecret = env.INTERNAL_AUTH_SIGNING_SECRET;
  const verificationRaw = env.INTERNAL_AUTH_VERIFICATION_KEYS;
  if (!keyId || !signingSecret || !verificationRaw) {
    throw new Error("Missing INTERNAL_AUTH_KEY_ID, INTERNAL_AUTH_SIGNING_SECRET, or INTERNAL_AUTH_VERIFICATION_KEYS in .env.local");
  }
  const verificationKeys = verificationRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .reduce<Record<string, string>>((acc, entry) => {
      const separator = entry.indexOf(":");
      if (separator <= 0 || separator >= entry.length - 1) return acc;
      acc[entry.slice(0, separator)] = entry.slice(separator + 1);
      return acc;
    }, {});
  const tokenService = new InternalTokenService(
    {
      issuer: env.INTERNAL_AUTH_ISSUER ?? "manasvi.internal.auth",
      audience: env.INTERNAL_AUTH_AUDIENCE ?? "manasvi.internal.services",
      keyId,
      secret: signingSecret,
      ttlSeconds: 120
    },
    {
      issuer: env.INTERNAL_AUTH_ISSUER ?? "manasvi.internal.auth",
      audience: env.INTERNAL_AUTH_AUDIENCE ?? "manasvi.internal.services",
      secretsByKeyId: verificationKeys
    }
  );
  const token = tokenService.issueToken({
    caller: buildServicePrincipalReference("cli"),
    scopes: ["approval.queue.manage", "approval.request.decide", "service:cli"]
  });
  return {
    authorization: `Bearer ${token}`
  };
}

async function requestApprovalApi<T>(
  path: string,
  options: {
    method?: "GET" | "POST";
    body?: unknown;
  } = {}
): Promise<T> {
  const config = await loadConfig();
  if (!config?.initialized) {
    throw new Error("Manasvi is not initialized. Run `pnpm manasvi init` first.");
  }
  const approvalRunning = await isPortInUse(config.services.approvalPort);
  if (!approvalRunning) {
    throw new Error("approval-service is not running. Run `pnpm manasvi start approval-service`.");
  }
  const headers = await approvalAuthHeaders(config.projectPath);
  const response = await fetch(`http://127.0.0.1:${config.services.approvalPort}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...headers,
      ...(options.body ? { "content-type": "application/json" } : {})
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  });
  const data = await response.json() as T;
  if (!response.ok) {
    throw new Error(`approval-service returned ${response.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function renderRequest(request: ApprovalRequestView): void {
  table([
    { label: "ID", value: request.approvalRequestId },
    { label: "State", value: request.state, status: request.state === "pending" ? "warn" : request.state === "approved" ? "ok" : "dim" },
    { label: "Action", value: request.actionClass },
    { label: "Risk", value: `${request.risk.level} (${request.risk.score})` },
    { label: "Actor", value: `${request.actor.principalId} (${request.actor.principalType})` },
    { label: "Target", value: `${request.target.resourceClass}:${request.target.resourceId}` },
    { label: "Created", value: request.createdAt },
    { label: "Expires", value: request.expiresAt },
    { label: "Reason", value: request.policyReason }
  ]);
  console.log();
  info(request.summary);
}

async function listApprovals(opts: ApprovalsOptions): Promise<void> {
  const data = await requestApprovalApi<ApprovalListResponse>("/approvals");
  const pending = data.requests.filter((request) => request.state === "pending");
  if (opts.json) {
    printJson(jsonOk("approvals list", { ...data, pendingCount: pending.length }));
    return;
  }
  banner("approvals list");
  if (data.requests.length === 0) {
    info("No approval requests found.");
    return;
  }
  section(`Pending approvals (${pending.length})`);
  for (const request of pending) {
    console.log(`  ${style.cyan(request.approvalRequestId)}  ${request.actionClass}  ${style.dim(request.summary)}`);
  }
  const nonPending = data.requests.length - pending.length;
  if (nonPending > 0) {
    hint(`${nonPending} non-pending approval request(s) hidden from the compact list. Use --json for all.`);
  }
}

async function inspectApproval(id: string | undefined, opts: ApprovalsOptions): Promise<void> {
  if (!id) {
    throw new Error("approval id is required");
  }
  const data = await requestApprovalApi<{ request: ApprovalRequestView; intent?: unknown; artifact?: unknown }>(
    `/approvals/${encodeURIComponent(id)}`
  );
  if (opts.json) {
    printJson(jsonOk("approvals inspect", data));
    return;
  }
  banner("approvals inspect");
  renderRequest(data.request);
  if (data.artifact) {
    success("Approved artifact has been issued.");
  }
}

async function decideApproval(
  id: string | undefined,
  decision: "approved" | "rejected",
  opts: ApprovalsOptions
): Promise<void> {
  if (!id) {
    throw new Error("approval id is required");
  }
  const data = await requestApprovalApi<{ request: ApprovalRequestView; approvalRecord?: unknown; artifact?: unknown }>(
    `/approvals/${encodeURIComponent(id)}/decision`,
    {
      method: "POST",
      body: { decision }
    }
  );
  if (opts.json) {
    printJson(jsonOk(`approvals ${decision === "approved" ? "approve" : "reject"}`, data));
    return;
  }
  banner(`approvals ${decision === "approved" ? "approve" : "reject"}`);
  success(`Approval request ${id} ${decision}.`);
  if (data.artifact) {
    info("Approved artifact issued; orchestrator resume callback queued.");
  } else {
    info("Rejection recorded; orchestrator resume callback queued.");
  }
}

export async function runApprovals(
  sub?: string,
  target?: string,
  opts: ApprovalsOptions = {}
): Promise<void> {
  try {
    switch (sub ?? "list") {
      case "list":
        await listApprovals(opts);
        break;
      case "inspect":
        await inspectApproval(target, opts);
        break;
      case "approve":
        await decideApproval(target, "approved", opts);
        break;
      case "reject":
        await decideApproval(target, "rejected", opts);
        break;
      default:
        if (opts.json) {
          printJson(jsonFail("approvals", [{
            code: "approvals.unknown_sub",
            message: `Unknown subcommand: approvals ${sub}`,
            fix: "Valid: list, inspect, approve, reject"
          }]));
        } else {
          warn(`Unknown subcommand: approvals ${sub}`);
          hint("Valid subcommands: approvals list, inspect <id>, approve <id>, reject <id>");
        }
        process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (opts.json) {
      printJson(jsonFail(`approvals ${sub ?? "list"}`, [{
        code: "approvals.failed",
        message
      }]));
      return;
    }
    warn(message);
    process.exit(1);
  }
}
