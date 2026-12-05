#!/usr/bin/env bun
// The MCP server over stdio: same as `ha-mockup mcp` (in the container), or `ha-mockup-mcp --local --project NAME=PATH`.
process.argv.splice(2, 0, "mcp");
await import("./ha-mockup.ts");
