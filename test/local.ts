// Local mode (this machine's Chrome, sandbox on): sizes, no egress, fresh state per render in a warm browser, path
// checks, fixtures scripts ignored, and nothing left behind (no Chrome, no profile, no socket, no stray file).
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { MockupError, render, warmBrowser } from "../src/core";
import { pngSize } from "../src/png";
import { STATE, ps, verify } from "../src/procs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";

// a state folder of this run's own: other sessions' renders on this machine (same user, same default folder) are
// neither counted nor touched
if (!process.env.HA_MOCKUP_TEST_STATE) {
  const d = mkdtempSync(join(tmpdir(), "ha-mockup-test-"));
  mkdirSync(join(d, `ha-mockup-${userInfo().uid}`), { mode: 0o700 });
  const r = spawnSync(process.execPath, [import.meta.path, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, HA_MOCKUP_STATE_DIR: d, HA_MOCKUP_TEST_STATE: "1" } });
  rmSync(d, { recursive: true, force: true });
  process.exit(r.status ?? 1);
}

const ROOT = join(import.meta.dir, "..");
process.env.HA_MOCKUP_ALLOWED_ROOTS = ROOT;
let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failed++; };
const snapshot = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f} ${lstatSync(join(dir, f)).mtimeMs}`) : [];
const throws = async (f: () => unknown, re: RegExp) => { try { await f(); return false; } catch (e) { return e instanceof MockupError && re.test(e.message); } };

const before = { repo: snapshot(join(ROOT, "test")), example: snapshot(join(ROOT, "example")), state: readdirSync(STATE, { withFileTypes: true }).length };
const b = warmBrowser();
try {
  const ex = loadConfig(join(ROOT, "example"));
  const t0 = performance.now();
  const r = await render(ex, { scenario: "basic", variants: ["today", "large-values", "no-history"], cells: true }, b.get);
  ok(JSON.stringify(r.sheetSize) === JSON.stringify({ width: 4904, height: 1352 }), `sheet 4904×1352 (${r.sheetSize.width}×${r.sheetSize.height}, ${((performance.now() - t0) / 1000).toFixed(1)} s cold)`);
  ok(r.cells.length === 6 && r.cells.every((c) => JSON.stringify(pngSize(c.png)) === JSON.stringify({ width: 780, height: 1200 })), "6 cells of 780×1200");
  ok(!r.cells[0].png.equals(r.cells[1].png), "a CSS overlay changes the render");
  const t1 = performance.now();
  const half = await render(ex, { scenario: "basic", variants: ["today"], scale: 0.5 }, b.get);
  ok(half.sheetSize.width === 828, `scale 0.5 → 828 px wide (warm render ${((performance.now() - t1) / 1000).toFixed(1)} s)`);

  const alpha = loadConfig(join(ROOT, "test/projects/alpha"));
  const p = await render(alpha, { scenario: "room", variants: ["probe"], themes: ["light"], texts: true }, b.get);
  const t = p.texts![0];
  ok(/done=1/.test(t), "egress probe finished");
  ok(!/=OPEN/.test(t) && !/=timeout/.test(t), "fetch, img, WebSocket, WebRTC and file:// all fail");
  const blocked = p.blockedOrigins ?? [];
  ok(blocked.filter((o) => o === "https://example.com").length >= 3 && blocked.filter((o) => o === "http://192.168.1.1").length >= 3, "fetch, img and sendBeacon to example.com and a LAN IP were failed by interception");
  const s1 = await render(alpha, { scenario: "room", variants: ["storage"], themes: ["light"], texts: true }, b.get);
  const s2 = await render(alpha, { scenario: "room", variants: ["storage"], themes: ["light"], texts: true }, b.get);
  ok(/seen-storage=none seen-sw=0/.test(s1.texts![0]) && /seen-storage=none seen-sw=0/.test(s2.texts![0]), "the next render in the same warm browser sees no localStorage or service worker");

  ok(await throws(() => render(alpha, { scenario: "../x" }, b.get), /not a valid scenario name/), "scenario ../x refused");
  ok(await throws(() => render(alpha, { scenario: "a/b" }, b.get), /not a valid/), "scenario a/b refused");
  ok(await throws(() => render(alpha, { scenario: "%2e%2e" }, b.get), /not a valid/), "scenario %2e%2e refused");
  ok(await throws(() => render(alpha, { scenario: "room", variants: ["escape"] }, b.get), /leads outside/), "a symlink in variants/ pointing outside is refused");
  ok(await throws(() => render(alpha, { scenario: "room", variants: Array(9).fill(0).map((_, i) => `v${i}`) }, b.get), /at most 8/), "more than 8 variants refused");
  ok(await throws(() => loadConfig("/etc"), /outside the allowed|not found/), "a project outside the allowed roots is refused");
  const fx = await render(alpha, { scenario: "room", variants: ["evil"], themes: ["light"], fixtures: join(ROOT, "test/projects/alpha-private"), texts: true }, b.get);
  ok(fx.notes.some((n) => /ignored evil\.js/.test(n)) && !/FIXTURE-SCRIPT-RAN/.test(fx.texts![0]) && /ALPHA-PRIVATE/.test(fx.texts![0]), "a .js file in fixtures is ignored (with a note); its JSON and CSS are used");
} finally {
  await b.close();
}
// the built-in MCP transport, checked with the official SDK's client (local mode, this machine's Chrome)
{
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "bin/ha-mockup.ts"), "mcp", "--local", "--project", `alpha=${join(ROOT, "test/projects/alpha")}`], stderr: "ignore", env: { ...process.env, HA_MOCKUP_ALLOWED_ROOTS: ROOT } as Record<string, string> }));
  ok(c.getServerVersion()?.name === "ha-mockup", "MCP: the SDK client initializes against the built-in transport");
  const tools = await c.listTools();
  ok(tools.tools.map((t) => t.name).sort().join() === "list_scenarios,render_mockup,teardown", "MCP: tools/list");
  await c.ping();
  const l: any = await c.callTool({ name: "list_scenarios", arguments: {} });
  ok(/"room"/.test(l.content[0].text), "MCP: list_scenarios");
  const r: any = await c.callTool({ name: "render_mockup", arguments: { scenario: "room" } });
  ok(!r.isError && r.content.some((x: any) => x.type === "image" && x.mimeType === "image/png"), "MCP: render_mockup returns a PNG image");
  const bad: any = await c.callTool({ name: "render_mockup", arguments: { scenario: "room", out: "/etc" } });
  ok(bad.isError && /unknown argument/.test(bad.content[0].text), "MCP: an unknown argument is refused");
  await c.close();
}
{
  const raw = Bun.spawnSync([process.execPath, join(ROOT, "bin/ha-mockup.ts"), "mcp", "--local", "--project", `alpha=${join(ROOT, "test/projects/alpha")}`], {
    env: { ...process.env, HA_MOCKUP_ALLOWED_ROOTS: ROOT },
    stdin: Buffer.from(["not json", "[1,2]", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "nope" }), JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope" } }), JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })].join("\n") + "\n"),
  });
  const out = raw.stdout.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const code = (id: unknown) => out.find((m) => m.id === id)?.error?.code;
  ok(out.length === 5 && out.filter((m) => m.id === null).map((m) => m.error.code).join() === "-32700,-32600" && code(1) === -32601 && code(2) === -32602 && out.find((m) => m.id === 3)?.result, "MCP: parse errors, batches, unknown methods and tools get JSON-RPC errors; ping answers");
}

const v = verify();
ok(v.ok, "no Chrome of ha-mockup and no listening port left");
ok(!ps().some((x) => x.command.includes(STATE)), "no process names the state folder");
ok(readdirSync(STATE).filter((f) => f.startsWith("chrome-")).length === 0, "no Chrome profile left");
ok(JSON.stringify(snapshot(join(ROOT, "test"))) === JSON.stringify(before.repo) && JSON.stringify(snapshot(join(ROOT, "example"))) === JSON.stringify(before.example), "nothing written into the projects");
console.log(failed ? `local: ${failed} FAILED` : "local: all passed");
process.exit(failed ? 1 : 0);
