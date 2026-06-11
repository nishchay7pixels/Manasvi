import { requireConfig } from "../lib/config.js";
import { style, table } from "../lib/ui.js";

export async function runClarifications(
  subcommand: string | undefined,
  args: string[],
  options: { json?: boolean }
): Promise<void> {
  switch (subcommand) {
    case "continue":
      await runClarificationsContinue(args[0], args.slice(1).join(" "), options);
      return;
    case "list":
    case undefined:
      await runClarificationsList(options);
      return;
    case "inspect":
      await runClarificationsInspect(args[0], options);
      return;
    case "cancel":
      await runClarificationsCancel(args[0], options);
      return;
    default:
      throw new Error(`Unknown subcommand: clarifications ${subcommand}`);
  }
}

async function runClarificationsContinue(
  clarificationId: string | undefined,
  answer: string,
  options: { json?: boolean }
): Promise<void> {
  if (!clarificationId || !answer.trim()) {
    throw new Error("Usage: pnpm manasvi clarifications continue <clarificationId> \"answer\"");
  }
  const config = await requireConfig();
  const response = await fetch(`http://127.0.0.1:${config.services.gatewayPort}/test-harness/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      message: answer,
      conversationId: "cli-local",
      channelPrincipalId: "channel:cli-local",
      channelMessageId: `clarification:${clarificationId}`
    })
  });
  const body = await response.json().catch(() => ({}));
  if (options.json) {
    console.log(JSON.stringify({ ok: response.ok, clarificationId, result: body }, null, 2));
    return;
  }
  console.log(style.bold("Clarification answer submitted"));
  table([
    { label: "Clarification", value: clarificationId },
    { label: "Status", value: response.ok ? "submitted" : `failed (${response.status})`, status: response.ok ? "ok" : "error" }
  ]);
}

async function runClarificationsList(options: { json?: boolean }): Promise<void> {
  const payload = {
    ok: true,
    clarifications: [],
    note: "Pending clarifications are currently stored in the orchestrator process memory. Backend listing API is not implemented yet."
  };
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(style.bold("Clarifications"));
  table([
    { label: "Pending", value: "available in active orchestrator memory", status: "warn" },
    { label: "List API", value: "not implemented yet", status: "dim" }
  ]);
  console.log(`\n${style.dim("Use the question shown in chat, then reply normally or run:")}`);
  console.log(`  ${style.cyan("pnpm manasvi clarifications continue <clarificationId> \"3 PM\"")}`);
}

async function runClarificationsInspect(clarificationId: string | undefined, options: { json?: boolean }): Promise<void> {
  if (!clarificationId) throw new Error("Usage: pnpm manasvi clarifications inspect <clarificationId>");
  const payload = {
    ok: false,
    clarificationId,
    message: "Inspection requires the pending clarification backend API, which is not implemented yet."
  };
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(style.bold("Clarification Inspect"));
  table([
    { label: "Clarification", value: clarificationId },
    { label: "Status", value: "backend inspect API pending", status: "warn" }
  ]);
}

async function runClarificationsCancel(clarificationId: string | undefined, options: { json?: boolean }): Promise<void> {
  if (!clarificationId) throw new Error("Usage: pnpm manasvi clarifications cancel <clarificationId>");
  const payload = {
    ok: false,
    clarificationId,
    message: "Cancel requires the pending clarification backend API, which is not implemented yet."
  };
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(style.bold("Clarification Cancel"));
  table([
    { label: "Clarification", value: clarificationId },
    { label: "Status", value: "backend cancel API pending", status: "warn" }
  ]);
}
