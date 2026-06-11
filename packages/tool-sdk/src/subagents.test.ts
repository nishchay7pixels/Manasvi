import assert from "node:assert/strict";
import test from "node:test";

import { toolManifestSchema } from "@manasvi/contracts";

import { BUILTIN_TOOL_SPECS, validateToolInput, validateToolOutput } from "./index.js";

test("subagents manifest parses with governed spawn contract", () => {
  const spec = BUILTIN_TOOL_SPECS["tool.subagents"];
  const manifest = toolManifestSchema.parse(spec.manifest);

  assert.equal(manifest.runtimeBinding.toolRef, "tool:subagents");
  assert.equal(manifest.runtimeHints.approvalSensitive, true);
  assert.equal(manifest.actionClass, "spawn-subagent");
});

test("subagents spawn input accepts bounded child run fields", () => {
  const input = validateToolInput("tool.subagents", {
    operation: "spawn",
    goal: "Summarize the open blockers from project notes.",
    allowedToolIds: ["tool.local-file-read", "tool.memory-search"],
    maxIterations: 2,
    parentSessionId: "session:parent"
  });

  assert.equal(input.operation, "spawn");
  assert.equal(input.goal, "Summarize the open blockers from project notes.");
  assert.deepEqual(input.allowedToolIds, ["tool.local-file-read", "tool.memory-search"]);
  assert.equal(input.maxIterations, 2);
});

test("subagents rejects non-spawn operations", () => {
  assert.throws(() =>
    validateToolInput("tool.subagents", {
      operation: "list",
      goal: "List subagents"
    })
  );
});

test("subagents output accepts child run result", () => {
  const output = validateToolOutput("tool.subagents", {
    operation: "spawn",
    success: true,
    subagentId: "subagent:child",
    status: "completed",
    responseText: "I found the summary.",
    summary: "Found summary."
  });

  assert.equal(output.operation, "spawn");
  assert.equal(output.success, true);
  assert.equal(output.status, "completed");
});
