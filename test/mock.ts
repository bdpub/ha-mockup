// `ha-mockup mock`, end to end: one command renders several scenarios (per-scenario variants, --all, --cells) in a
// one-shot container, writes the sheets on the host and verifies its own teardown; a failed scenario doesn't stop the
// others; Ctrl-C and a killed run leave no container and no process; `down` never touches a run in progress; nothing
// is written into the project; then the same in local mode. Needs Docker; run: scripts/test.sh
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBatch, parseJobs } from "../src/batch";
import { MockupError } from "../src/chrome";
import { buildImage, docker } from "../src/docker";
import { pngSize } from "../src/png";

const ROOT = join(import.meta.dir, "..");
const EX = join(ROOT, "example");
const CLI = join(ROOT, "bin/ha-mockup.ts");
const local = !process.argv.includes("--no-local");
// a container name of the tests' own: `down` below must not touch anyone else's `up` container either
const env = { ...process.env, HA_MOCKUP_ALLOWED_ROOTS: ROOT, HA_MOCKUP_CONTAINER: `ha-mockup-test-${process.pid}` } as Record<string, string>;
let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failed++; };
const refused = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return e instanceof MockupError && re.test(e.message); } };
const snapshot = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f} ${lstatSync(join(dir, f)).mtimeMs}`).join("\n");
const runs = () => docker(["ps", "-a", "--filter", "label=ha-mockup.mock", "--format", "{{.Names}}"]).out.split("\n").filter(Boolean);
const mine = (before: string[]) => runs().filter((n) => !before.includes(n)); // another session's runs are not ours to judge
const cli = (args: string[]) => {
  const t = performance.now();
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, timeout: 300_000 });
  return { code: r.status, out: r.stdout + r.stderr, s: (performance.now() - t) / 1000 };
};
/** "pid command" of every listening TCP socket on this machine. */
const listeners = () => {
  const r: string[] = [];
  let pid = "";
  for (const l of spawnSync("sh", ["-c", "lsof -nP -iTCP -sTCP:LISTEN -F pc 2>/dev/null"], { encoding: "utf8" }).stdout.split("\n")) {
    if (l[0] === "p") pid = l.slice(1);
    else if (l[0] === "c") r.push(`${pid} ${l.slice(1)}`);
  }
  return [...new Set(r)].sort();
};

// names only (no docker needed)
ok(JSON.stringify(parseJobs(["home", "home:today,compact"], ["x"])) === JSON.stringify([{ scenario: "home", variants: ["x"] }, { scenario: "home", variants: ["today", "compact"] }]), "scenario and scenario:variant,variant");
ok(refused(() => parseJobs(["../etc"]), /not a valid scenario/) && refused(() => parseJobs(["a:../b"]), /not a valid variant/) && refused(() => parseJobs(["a:b:c"]), /not a scenario/) && refused(() => parseJobs([]), /at least one/), "bad scenario and variant names refused");
ok(refused(() => checkBatch({ jobs: [{ scenario: "a/b" }] }), /not a valid/) && refused(() => checkBatch({ jobs: [] }), /bad batch/) && refused(() => checkBatch({ jobs: [{ scenario: "a" }], height: "9" }), /bad batch/), "the container accepts only names and numbers");
ok(!Object.hasOwn(checkBatch({ jobs: [{ scenario: "a" }], fixtures: "/etc" } as never), "fixtures"), "a batch can't name a fixtures folder (only the mounts can)");

const t0 = performance.now();
buildImage();
console.log(`     image ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
const before = { example: snapshot(EX), runs: runs(), listeners: listeners() };
const out = mkdtempSync(join(tmpdir(), "ha-mockup-mock-"));
try {
  // one command, three sheets, cells too
  const a = cli(["mock", "basic", "details:large-values,no-history", "--cells", "--project", EX, "--out", out]);
  console.log(`     3 renders (2 scenarios) in ${a.s.toFixed(1)} s, container start to teardown`);
  ok(a.code === 0, `exit 0${a.code ? ": " + a.out.slice(-400) : ""}`);
  const size = (f: string) => existsSync(join(out, f)) ? pngSize(readFileSync(join(out, f))) : undefined;
  ok(JSON.stringify(size("basic.png")) === JSON.stringify({ width: 1656, height: 1352 }), "basic.png: today, light and dark (1656×1352)");
  ok(size("details-large-values-no-history.png")?.width === 3280, "details-large-values-no-history.png: its own two variants × two themes");
  ok(["basic-today-light.png", "basic-today-dark.png", "details-no-history-dark.png"].every((f) => JSON.stringify(size(f)) === JSON.stringify({ width: 780, height: 1200 })), "--cells: one PNG per cell");
  ok(/verified: container ha-mockup-\S+-mock-[0-9a-f]{8} is gone/.test(a.out) && /verified: no network socket was open in the container/.test(a.out) && /verified: no Chromium left in the container/.test(a.out) && /verified: no headless Chrome of ha-mockup and no listening port left/.test(a.out), "the run verifies its own teardown: container gone, no socket, no Chromium, no listener");
  ok(!mine(before.runs).length, "no container of the run is left");

  // --all; a scenario that fails doesn't stop the others
  const all = cli(["mock", "--all", "--project", EX, "--out", out, "--themes", "light"]);
  ok(all.code === 0 && /^basic\s/m.test(all.out) && /^details\s/m.test(all.out), "--all renders every scenario");
  const bad = cli(["mock", "nope", "basic", "--project", EX, "--out", out]);
  ok(bad.code === 1 && /nope\s+FAILED: no scenario "nope"/.test(bad.out) && /^basic\s/m.test(bad.out) && /is gone/.test(bad.out), "an unknown scenario fails on its own (exit 1); the rest render; teardown still verified");
  const name = cli(["mock", "../x", "--project", EX, "--out", out]);
  ok(name.code !== 0 && /not a valid scenario/.test(name.out) && !/container/.test(name.out), "a bad name is refused before anything starts");
  const where = cli(["mock", "basic", "--project", EX, "--out", join(EX, "mock/scenarios")]);
  ok(where.code !== 0 && /overlaps/.test(where.out), "an output folder that overlaps what a render loads is refused");

  // Ctrl-C (SIGINT/SIGTERM): the container is removed at once; a killed run (SIGKILL): the container stops by itself
  const many = ["basic", "details", "basic:large-values", "details:no-history", "basic:no-history", "details:large-values"];
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    const pre = runs();
    const p = spawn(process.execPath, [CLI, "mock", ...many, "--project", EX, "--out", out], { env, stdio: "ignore" });
    let started = false;
    for (let i = 0; i < 100 && !started; i++) { await Bun.sleep(100); started = mine(pre).length > 0; }
    await Bun.sleep(800);
    p.kill(sig);
    await new Promise((r) => p.on("exit", r));
    let gone = false;
    const tk = performance.now();
    for (let i = 0; i < 60 && !gone; i++) { gone = !mine(pre).length; if (!gone) await Bun.sleep(250); }
    ok(started && gone, `${sig} during a run: the container is gone (${((performance.now() - tk) / 1000).toFixed(1)} s after)`);
  }

  // `down` (the long-lived container's command) never touches a mock run in progress
  const pre = runs();
  const p = spawn(process.execPath, [CLI, "mock", "basic", "details", "--project", EX, "--out", out], { env, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  p.stdout!.on("data", (d) => (text += d));
  for (let i = 0; i < 100 && !mine(pre).length; i++) await Bun.sleep(100);
  cli(["down"]);
  const code = await new Promise((r) => p.on("exit", r));
  ok(code === 0 && /is gone/.test(text), "`down` meanwhile leaves the run alone; it completes");

  if (local) {
    const l = cli(["mock", "basic", "details:large-values", "--local", "--project", EX, "--out", out]);
    ok(l.code === 0 && /^details\s/m.test(l.out) && /verified: no headless Chrome of ha-mockup and no listening port left/.test(l.out), `--local: this machine's Chrome, the same sheets, teardown verified (${l.s.toFixed(1)} s)`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
ok(!mine(before.runs).length, "no mock container left");
ok(!spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => /docker run .*ha-mockup\.mock|ha-mockup\.ts mock|chrom.*ha-mockup-\d+\/chrome-/.test(l)), "no host process of a run left (docker CLI, ha-mockup, Chrome)");
const newListeners = listeners().filter((l) => !before.listeners.includes(l));
ok(!newListeners.length, `no new listening port on this machine${newListeners.length ? ": " + newListeners.join(" ") : ""}`);
ok(snapshot(EX) === before.example, "nothing written into the project");
console.log(failed ? `mock: ${failed} FAILED` : "mock: all passed");
process.exit(failed ? 1 : 0);
