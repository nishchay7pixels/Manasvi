/**
 * Minimal MCP (Model Context Protocol) client over stdio.
 *
 * Speaks newline-delimited JSON-RPC 2.0 to an MCP server process. Implements
 * only what Manasvi needs to expose MCP tools as governed tools:
 *   - initialize handshake
 *   - tools/list  (discovery)
 *   - tools/call  (execution)
 *
 * The server process is spawned by the caller (execution-manager). Each tool
 * call still flows through Manasvi's policy/intent/approval chain before it
 * reaches this client — the client itself performs no authorization.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError: boolean;
}

export interface McpStdioClientOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Per-request timeout. Default 30s. */
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const PROTOCOL_VERSION = "2024-11-05";

export class McpStdioClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, PendingRequest>();
  private readonly requestTimeoutMs: number;
  private started = false;

  constructor(private readonly options: McpStdioClientOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  /** Spawn the server and run the initialize handshake. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    this.child = spawn(this.options.command, this.options.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.options.env ?? {}) },
      ...(this.options.cwd ? { cwd: this.options.cwd } : {})
    }) as ChildProcessWithoutNullStreams;

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("exit", () => this.failAllPending(new Error("MCP server process exited")));
    this.child.on("error", (error) => this.failAllPending(error));

    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "manasvi", version: "0.1.0" }
    });
    this.notify("notifications/initialized", {});
    this.started = true;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const result = (await this.request("tools/list", {})) as { tools?: McpToolDefinition[] };
    return result.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const result = (await this.request("tools/call", { name, arguments: args })) as {
      content?: McpToolCallResult["content"];
      isError?: boolean;
    };
    return { content: result.content ?? [], isError: Boolean(result.isError) };
  }

  async stop(): Promise<void> {
    this.failAllPending(new Error("MCP client stopped"));
    this.child?.kill("SIGTERM");
    this.started = false;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) this.handleMessage(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private handleMessage(line: string): void {
    let message: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(line);
    } catch {
      return; // ignore non-JSON (e.g. server log noise on stdout)
    }
    if (typeof message.id !== "number") return; // notification or unrelated
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(message.error.message ?? "MCP error"));
    } else {
      pending.resolve(message.result);
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child) {
      return Promise.reject(new Error("MCP client not started"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(payload);
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  private failAllPending(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
