// Static checks (required test 1, second half): no code that could open a listening socket or an HTTP transport, and
// no stdout writes in the server's code path.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
let failed = 0;
const files = ["src", "bin", "harness"].flatMap((d) => readdirSync(join(ROOT, d)).map((f) => join(d, f))).filter((f) => /\.(ts|js)$/.test(f));
for (const f of files) {
  const t = readFileSync(join(ROOT, f), "utf8");
  for (const bad of [/Bun\.serve/, /createServer/, /\.listen\(/, /StreamableHTTP/, /SSEServerTransport/, /remote-debugging-port=/, /node:net|node:http|node:https|node:dgram/]) {
    if (bad.test(t)) { console.log(`FAIL ${f}: ${bad}`); failed++; }
  }
  if (f.startsWith("src/") && f !== "src/jsonrpc.ts" && /console\.log\(|process\.stdout\.write/.test(t.replace(/console\.log = console\.error/, ""))) { console.log(`FAIL ${f}: writes to stdout`); failed++; }
  if (/@modelcontextprotocol/.test(t)) { console.log(`FAIL ${f}: imports the MCP SDK at runtime (tests only)`); failed++; }
}
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
if (Object.keys(pkg.dependencies ?? {}).length) { console.log("FAIL package.json: runtime dependencies"); failed++; }
for (const [n, v] of Object.entries(pkg.devDependencies ?? {})) if (!/^\d+\.\d+\.\d+$/.test(String(v))) { console.log(`FAIL package.json: ${n} is not pinned exactly`); failed++; }
console.log(failed ? `static: ${failed} FAILED` : `static: ok (${files.length} files, no runtime dependencies)`);
process.exit(failed ? 1 : 0);
