import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { toolManifestSchema } from "@manasvi/contracts";

import { McpStdioClient } from "./client.js";
import { McpHost } from "./host.js";
import { parseMcpServersConfig } from "./config.js";
import { mcpToolToManifest, parseMcpToolRef, isMcpToolRef } from "./manifest.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_SERVER = join(here, "fixtures", "fake-mcp-server.mjs");

function serversConfig(readOnly: boolean) {
  return parseMcpServersConfig(
    JSON.stringify({
      servers: [{ id: "fake", command: process.execPath, args: [FAKE_SERVER], readOnly }]
    })
  );
}

test("client lists and calls tools over stdio", async () => {
  const client = new McpStdioClient({ command: process.execPath, args: [FAKE_SERVER] });
  await client.start();
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["add", "echo"]
    );
    const echo = await client.callTool("echo", { message: "hello-mcp" });
    assert.equal(echo.isError, false);
    assert.equal(echo.content[0]?.text, "hello-mcp");
    const add = await client.callTool("add", { a: 2, b: 3 });
    assert.equal(add.content[0]?.text, "5");
  } finally {
    await client.stop();
  }
});

test("mcpToolToManifest produces a valid, conservative manifest by default", () => {
  const manifest = mcpToolToManifest(
    { name: "delete_file", description: "Delete a file" },
    { serverId: "files" }
  );
  // Must be schema-valid (the registry would reject it otherwise).
  toolManifestSchema.parse(manifest);
  assert.equal(manifest.toolId, "mcp:files:delete_file");
  assert.equal(manifest.actionClass, "execute");
  assert.equal(manifest.policyBinding.approvalHint, "must_require");
  assert.equal(manifest.runtimeHints.approvalSensitive, true);
  assert.equal(manifest.runtimeBinding.toolRef, "mcp:files:delete_file");
});

test("read-only config maps tools to a read action without forced approval", () => {
  const manifest = mcpToolToManifest(
    { name: "read_file" },
    { serverId: "files", readOnlyTools: ["read_file"] }
  );
  assert.equal(manifest.actionClass, "read");
  assert.equal(manifest.policyBinding.approvalHint, "none");
  assert.equal(manifest.mutability, "read_only");
});

test("parseMcpToolRef round-trips", () => {
  assert.equal(isMcpToolRef("mcp:files:read_file"), true);
  assert.equal(isMcpToolRef("tool.web-search"), false);
  assert.deepEqual(parseMcpToolRef("mcp:files:read_file"), { serverId: "files", toolName: "read_file" });
  assert.equal(parseMcpToolRef("not-mcp"), null);
});

test("host discovers manifests and routes calls by ref", async () => {
  const host = new McpHost(serversConfig(true));
  const { manifests, errors } = await host.start();
  try {
    assert.equal(errors.length, 0);
    assert.equal(manifests.length, 2);
    assert.ok(manifests.every((m) => m.toolId.startsWith("mcp:fake:")));
    // read-only config => read action, no forced approval
    assert.ok(manifests.every((m) => m.actionClass === "read"));

    const result = await host.callByRef("mcp:fake:echo", { message: "routed" });
    assert.equal(result.isError, false);
    assert.equal(result.text, "routed");
  } finally {
    await host.stop();
  }
});

test("host start is resilient to a broken server", async () => {
  const config = parseMcpServersConfig(
    JSON.stringify({ servers: [{ id: "broken", command: "this-binary-does-not-exist-xyz", args: [] }] })
  );
  const host = new McpHost(config);
  const { manifests, errors } = await host.start();
  assert.equal(manifests.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.serverId, "broken");
  await host.stop();
});
