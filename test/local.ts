// Local mode (this machine's Chrome, sandbox on): sizes, no egress, fresh state per render in a warm browser, path
// checks, fixtures scripts ignored, and nothing left behind (no Chrome, no profile, no socket, no stray file).
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { MockupError, render, warmBrowser } from "../src/core";
import { pngSize } from "../src/png";
import { STATE, ps, verify } from "../src/procs";

const ROOT = join(import.meta.dir, "..");
process.env.HA_MOCKUP_ALLOWED_ROOTS = ROOT;
let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failed++; };
const snapshot = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f} ${statSync(join(dir, f)).mtimeMs}`) : [];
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
const v = verify();
ok(v.ok, "no Chrome of ha-mockup and no listening port left");
ok(!ps().some((x) => x.command.includes(STATE)), "no process names the state folder");
ok(readdirSync(STATE).filter((f) => f.startsWith("chrome-")).length === 0, "no Chrome profile left");
ok(JSON.stringify(snapshot(join(ROOT, "test"))) === JSON.stringify(before.repo) && JSON.stringify(snapshot(join(ROOT, "example"))) === JSON.stringify(before.example), "nothing written into the projects");
console.log(failed ? `local: ${failed} FAILED` : "local: all passed");
process.exit(failed ? 1 : 0);
