// The container end to end: launcher refusals, up, two MCP clients at once (images come back, no socket open during
// renders), isolation between projects and clients, no egress, read-only root, no network, stdout is JSON-RPC only,
// a killed client is reaped, nothing written to the host, idle stop → nothing left. Needs Docker; run: scripts/test.sh
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildImage, containerName, docker, status, up } from "../src/docker";
import { MockupError } from "../src/chrome";

const ROOT = join(import.meta.dir, "..");
const P = join(ROOT, "test/projects");
process.env.HA_MOCKUP_ALLOWED_ROOTS = ROOT;
// a container of the tests' own: up and down never touch the user's (or another session's) container
process.env.HA_MOCKUP_CONTAINER = `ha-mockup-test-${process.pid}`;
const NAME = containerName();
let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failed++; };
const refused = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return e instanceof MockupError && re.test(e.message); } };
const snapshot = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f} ${lstatSync(join(dir, f)).mtimeMs}`).join("\n");
const sh = (cmd: string[]) => spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8" });
const exec = (...cmd: string[]) => docker(["exec", NAME, ...cmd]);
const IDLE = 45;

const t0 = performance.now();
const image = buildImage();
console.log(`     image ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

// another session's container (our label, another name) survives this one's up
const OTHER = `${NAME}-other`;
docker(["run", "-d", "--rm", "--name", OTHER, "--label", "ha-mockup", "--network", "none", "--entrypoint", "sleep", image, "300"]);

// launcher refusals (required test 3)
ok(refused(() => up([{ name: "home", path: homedir() }], { idleS: IDLE, maxS: 600 }), /outside the allowed|refusing/), "up refuses $HOME");
ok(refused(() => up([{ name: "x", path: join(P, "alpha,evil") }], { idleS: IDLE, maxS: 600 }), /, : =/), "up refuses a path with a comma");
ok(refused(() => up([{ name: "x", path: "/etc" }], { idleS: IDLE, maxS: 600 }), /outside the allowed/), "up refuses a path outside the allowlist");
ok(refused(() => up([{ name: "Bad/Name", path: join(P, "alpha") }], { idleS: IDLE, maxS: 600 }), /must match/), "up refuses a bad project name");

const before = snapshot(P);
const t1 = performance.now();
const { makeWorktrees, cleanWorktrees } = await import("./wt");
const wt = makeWorktrees();
up([{ name: "alpha", path: join(P, "alpha"), fixtures: join(P, "alpha-private") }, { name: "bravo", path: join(P, "bravo") }, { name: "wt", path: wt.x }], { idleS: IDLE, maxS: 600 });
console.log(`     up in ${((performance.now() - t1) / 1000).toFixed(1)} s`);
ok(docker(["inspect", OTHER]).ok, "up leaves a container of ours with another name alone");
const st = status();
ok(st.running && st.network === "none" && st.publishedPorts === 0, "status: running, network none, no published port");
const insp = JSON.parse(docker(["inspect", NAME]).out)[0];
ok(insp.HostConfig.ReadonlyRootfs && insp.HostConfig.CapDrop?.includes("ALL") && insp.HostConfig.SecurityOpt?.some((s: string) => s.startsWith("no-new-privileges")) && insp.Config.User === "10001:10001" && insp.HostConfig.PidsLimit > 0 && insp.HostConfig.Memory > 0 && insp.HostConfig.NanoCpus > 0, "read-only root, all capabilities dropped, no-new-privileges, non-root, pid/memory/cpu limits");
ok(insp.Mounts.every((m: any) => m.RW === false) && !insp.Mounts.some((m: any) => /docker\.sock/.test(m.Source)), "every mount read-only; no Docker socket");
ok(!exec("sh", "-c", "touch /app/x").ok && !exec("sh", "-c", `touch ${join(P, "alpha/dist/x")}`).ok, "writing to the image or a project fails");
ok(!exec("bun", "-e", "await fetch('https://example.com', { signal: AbortSignal.timeout(3000) })").ok, "no network from inside the container");

// two MCP clients at once; watch for sockets the whole time (required test 1)
let socketSeen = "";
let watching = true;
const watcher = (async () => { while (watching) { const r = exec("lsof", "-nP", "-i"); if (r.out.trim()) socketSeen = r.out; await Bun.sleep(150); } })();
const client = async () => {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: "docker", args: ["exec", "-i", NAME, "ha-mockup-mcp"], stderr: "ignore" }));
  return c;
};
const [A, B] = await Promise.all([client(), client()]);
const list: any = await A.callTool({ name: "list_scenarios", arguments: { project: "alpha" } });
ok(/"room"/.test(list.content[0].text) && !list.isError, "list_scenarios lists alpha's scenarios");
const tc = performance.now();
const [ra, rb]: any[] = await Promise.all([
  A.callTool({ name: "render_mockup", arguments: { project: "alpha", scenario: "room" } }),
  B.callTool({ name: "render_mockup", arguments: { project: "bravo", scenario: "room", variants: ["today"], cells: true } }),
]);
console.log(`     two concurrent first renders (cold Chromium each): ${((performance.now() - tc) / 1000).toFixed(1)} s`);
ok(!ra.isError && ra.content.some((x: any) => x.type === "image" && x.mimeType === "image/png" && x.data.length > 1000), "client A gets a PNG image");
ok(!rb.isError && rb.content.filter((x: any) => x.type === "image").length === 3, "client B gets the sheet and 2 cells");
ok(/verified: no network socket/.test(ra.content[0].text), "the render's own check says no socket");
const tw = performance.now();
const warm: any = await A.callTool({ name: "render_mockup", arguments: { project: "alpha", scenario: "room" } });
console.log(`     warm render: ${((performance.now() - tw) / 1000).toFixed(1)} s`);
ok(!warm.isError, "a second render in the same session works (warm Chromium)");

// one client's teardown leaves the other's render running (required test 4)
const slow = B.callTool({ name: "render_mockup", arguments: { project: "bravo", scenario: "room", variants: ["today"] } });
await Bun.sleep(300);
const td: any = await A.callTool({ name: "teardown", arguments: {} });
ok(/verified/.test(td.content[0].text), "client A's teardown verifies");
ok(!((await slow) as any).isError, "client B's render, running meanwhile, completes");

// isolation between projects, no egress, fixtures (required tests 2 and 4; data via render-json --texts)
const texts = (project: string, variant: string) => {
  const r = exec("ha-mockup", "render-json", "room", "--project", project, "--variants", variant, "--themes", "light", "--texts");
  return JSON.parse(r.out.split("\n").pop()!);
};
// the idle clock: a CLI render through the container counts as use, like an MCP call
const lastUse = () => Date.parse(JSON.parse(exec("ha-mockup", "inside-status").out).lastUse);
const use0 = lastUse();
await Bun.sleep(1200);
const [ja, jb] = [texts("alpha", "today"), texts("bravo", "today")];
ok(lastUse() > use0, "a CLI render refreshes the idle clock");
ok(/ALPHA-PRIVATE/.test(ja.texts[0]) && !/BRAVO/.test(ja.texts[0]) && /BRAVO-ROOM/.test(jb.texts[0]) && !/ALPHA/.test(jb.texts[0]), "each project's render holds only its own data (alpha's private fixture applies to alpha only)");
const probe = texts("alpha", "probe");
ok(/done=1/.test(probe.texts[0]) && !/=OPEN|=timeout/.test(probe.texts[0]), "fetch, img, WebSocket, WebRTC and file:// all fail in the container");
ok(probe.blockedOrigins.filter((o: string) => o === "https://example.com").length >= 3 && probe.blockedOrigins.filter((o: string) => o === "http://192.168.1.1").length >= 3, "fetch, img and sendBeacon to example.com and a LAN IP were failed by interception");
const fromWorktree = texts("wt", "today");
ok(/ALPHA-ROOM/.test(fromWorktree.texts?.[0] ?? ""), "a project in a registered .claude/worktrees/<name> renders in the container");
const evil = texts("alpha", "evil");
ok(evil.notes.some((n: string) => /ignored evil\.js/.test(n)) && !/FIXTURE-SCRIPT-RAN/.test(evil.texts[0]), "a .js file in fixtures is ignored, with a note");

// stdout is JSON-RPC only, even for bad input; the server survives it (required test 5)
const raw = spawnSync("docker", ["exec", "-i", NAME, "ha-mockup-mcp"], { encoding: "utf8", timeout: 60000, input: [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  "this is not json",
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "render_mockup", arguments: { scenario: "../../../etc/passwd", project: "alpha" } } },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "render_mockup", arguments: { project: "nope", scenario: "room" } } },
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
  { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "render_mockup", arguments: { project: "alpha", scenario: "room", variants: ["escape"] } } },
  { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_scenarios", arguments: { project: "bravo" } } },
].map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join("\n") + "\n" });
const lines = raw.stdout.split("\n").filter(Boolean);
const parsed = lines.map((l) => { try { return JSON.parse(l); } catch { return undefined; } });
ok(lines.length > 0 && parsed.every((m) => m && m.jsonrpc === "2.0"), `stdout holds only JSON-RPC (${lines.length} lines)`);
const byId = (id: number) => parsed.find((m) => m?.id === id);
ok([2, 3, 5].every((id) => byId(id)?.result?.isError === true) && (byId(4)?.error || byId(4)?.result?.isError), "bad names, an unknown project, a symlink escape and an unknown tool are errors");
ok(/BRAVO|room/.test(JSON.stringify(byId(6)?.result ?? "")), "the server still answers after them");

// a client killed outright: its MCP process and Chromium are reaped (stdin closes, or the watchdog)
const victim = spawn("docker", ["exec", "-i", NAME, "ha-mockup-mcp"], { stdio: ["pipe", "pipe", "ignore"] });
victim.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "v", version: "0" } } }) + "\n");
await Bun.sleep(1500);
const withVictim = countMcp();
victim.kill("SIGKILL");
for (let i = 0; i < 60 && countMcp() > 2; i++) await Bun.sleep(500);
function countMcp() { return exec("ps", "-eo", "args").out.split("\n").filter((l) => l.includes("/app/bin/ha-mockup.ts mcp")).length; }
ok(withVictim === 3 && countMcp() <= 2, `a SIGKILLed client's server process is gone (${withVictim} → ${countMcp()}: the two live clients stay)`);

await A.close();
await B.close();
await Bun.sleep(1000);
ok(countMcp() === 0, "closing stdin ends each MCP process");
ok(!/chrom/i.test(exec("ps", "-eo", "args").out), "no Chromium left after the clients closed");
const tmpFiles = exec("find", "/tmp", "-mindepth", "1", "-not", "-path", "/tmp/home*").out.split("\n").filter(Boolean);
ok(!tmpFiles.some((f) => /chrome-|Crashpad|run\.js|\.png$/.test(f)), `no Chrome profile, crash dump or render file left in the container's tmpfs (${tmpFiles.join(", ")})`);
watching = false;
await watcher;
ok(!socketSeen, `no socket open inside the container at any point${socketSeen ? ": " + socketSeen.slice(0, 200) : ""}`);
ok(snapshot(P) === before, "nothing written to the host projects");

// config edits and new files in mock/ show up without `up` again (an editor-style save: write a copy, rename it over)
const cfg = join(P, "alpha/mock/mockup.config.json"), added = join(P, "alpha/mock/variants/added.css");
const original = readFileSync(cfg, "utf8");
try {
  writeFileSync(cfg + ".tmp", JSON.stringify({ ...JSON.parse(original), height: 520 }));
  renameSync(cfg + ".tmp", cfg);
  writeFileSync(added, "/* Added later */\nh2 { color: #c00; }\n");
  const edited = JSON.parse(exec("ha-mockup", "render-json", "room", "--project", "alpha", "--variants", "today,added", "--themes", "light").out.split("\n").pop()!);
  ok(edited.sheetSize?.height === 2 * (16 * 2 + 44 + 520) && edited.variants?.some((v: any) => v.name === "added"), "an edited config and a new variant are used without up again");
} finally {
  writeFileSync(cfg + ".tmp", original);
  renameSync(cfg + ".tmp", cfg);
  rmSync(added, { force: true });
}

docker(["rm", "-f", OTHER]);

// idle stop: the watchdog ends the container (--rm removes it)
console.log(`     waiting for the idle stop (${IDLE} s)…`);
let gone = false;
for (let i = 0; i < (IDLE + 60) * 2 && !gone; i++) { await Bun.sleep(500); gone = !docker(["ps", "-a", "--filter", "label=ha-mockup", "--filter", `name=^/${NAME}$`, "-q"]).out; }
ok(gone, "after the idle time the container is gone");
// only this test's own: its container's docker execs, and processes below this one (other sessions' are not ours to judge)
ok(!sh(["ps", "-axo", "command"]).stdout.split("\n").some((l) => l.includes(`docker exec`) && l.includes(NAME)), "no host process of ha-mockup left (docker exec into this test's container)");
const kids = (() => {
  const rows = sh(["ps", "-A", "-o", "pid=,ppid="]).stdout.split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r[0]);
  const out: number[] = [];
  for (let q = [process.pid]; q.length;) { const p = q.pop()!; out.push(p); q.push(...rows.filter((r) => r[1] === p).map((r) => r[0])); }
  return out;
})();
ok(!sh(["lsof", "-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", kids.join(",")]).stdout.trim(), "no listener from this test or anything it started");
cleanWorktrees();
console.log(failed ? `docker: ${failed} FAILED` : "docker: all passed");
process.exit(failed ? 1 : 0);
