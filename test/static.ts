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
  if (f.startsWith("src/") && /console\.log\(|process\.stdout\.write/.test(t.replace(/console\.log = console\.error/, ""))) { console.log(`FAIL ${f}: writes to stdout`); failed++; }
}
console.log(failed ? `static: ${failed} FAILED` : `static: ok (${files.length} files)`);
process.exit(failed ? 1 : 0);
