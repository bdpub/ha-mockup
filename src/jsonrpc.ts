// A minimal MCP server transport: JSON-RPC 2.0 over stdio, one message per line (the MCP stdio transport). It
// covers exactly what ha-mockup needs (initialize, ping, tools/list, tools/call, notifications) and nothing else,
// so the runtime has no dependencies; tests check it against the official MCP SDK's client.
// This is the only place that writes to stdout.

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]; // newest first
const MAX_LINE = 1024 * 1024; // a request larger than this is refused

export interface Tool { name: string; description: string; inputSchema: object }
export interface ToolResult { content: object[]; isError?: boolean }
export interface ServerInfo { name: string; version: string }

type Id = string | number;
const ERR = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 };

function send(msg: object) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
const reply = (id: Id, result: object) => send({ jsonrpc: "2.0", id, result });
const fail = (id: Id | null, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

/**
 * Serve `tools` over stdin/stdout until stdin closes (then `onClose`). `call` handles tools/call; it should return
 * an error result (isError) for tool-level failures and only throw for bugs.
 */
export function serveStdio(info: ServerInfo, tools: Tool[], call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>, onClose: () => void) {
  let buf = "";
  let skipping = false; // inside a line that was already refused as too large: drop it up to its newline
  let closed = false;
  const close = () => { if (!closed) { closed = true; onClose(); } };

  const handle = async (line: string) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return fail(null, ERR.parse, "parse error"); }
    if (Array.isArray(m)) return fail(null, ERR.invalidRequest, "batches are not supported");
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      const id = m && (typeof m.id === "string" || typeof m.id === "number") ? m.id : null;
      return fail(id, ERR.invalidRequest, "invalid request");
    }
    const isRequest = "id" in m;
    if (isRequest && typeof m.id !== "string" && typeof m.id !== "number") return fail(null, ERR.invalidRequest, "invalid id");
    if (!isRequest) return; // notifications (initialized, cancelled, …): nothing to answer
    const id: Id = m.id;
    const params = m.params && typeof m.params === "object" ? m.params : {};
    switch (m.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: info,
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools });
      case "tools/call": {
        if (typeof params.name !== "string") return fail(id, ERR.invalidParams, "tools/call needs a tool name");
        if (!tools.some((t) => t.name === params.name)) return fail(id, ERR.invalidParams, "unknown tool");
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!args || typeof args !== "object" || Array.isArray(args)) return fail(id, ERR.invalidParams, "arguments must be an object");
        try {
          return reply(id, await call(params.name, args));
        } catch (e) {
          console.error(e);
          return fail(id, ERR.internal, "internal error");
        }
      }
      default:
        return fail(id, ERR.methodNotFound, "method not found");
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (skipping) { skipping = false; continue; } // the end of the oversized line
      if (line.length > MAX_LINE) { fail(null, ERR.invalidRequest, "message too large"); continue; }
      if (line.trim()) void handle(line);
    }
    if (buf.length > MAX_LINE) {
      if (!skipping) fail(null, ERR.invalidRequest, "message too large");
      skipping = true;
      buf = "";
    }
  });
  process.stdin.on("end", close);
  process.stdin.on("close", close);
}
