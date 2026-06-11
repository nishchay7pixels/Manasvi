// A tiny MCP-ish server for tests. Speaks newline-delimited JSON-RPC 2.0 over
// stdio: initialize, tools/list, tools/call. Not a full MCP implementation.
import process from "node:process";

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handle(line);
    idx = buffer.indexOf("\n");
  }
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } });
    return;
  }
  if (msg.method === "notifications/initialized") {
    return; // notification, no reply
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "echo", description: "Echo back the message", inputSchema: { type: "object" } },
          { name: "add", description: "Add two numbers", inputSchema: { type: "object" } }
        ]
      }
    });
    return;
  }
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params ?? {};
    if (name === "echo") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(args?.message ?? "") }] } });
      return;
    }
    if (name === "add") {
      const sum = Number(args?.a ?? 0) + Number(args?.b ?? 0);
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(sum) }] } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "unknown tool" }], isError: true } });
    return;
  }
  if (typeof msg.id === "number") {
    send({ jsonrpc: "2.0", id: msg.id, error: { message: `unknown method ${msg.method}` } });
  }
}
