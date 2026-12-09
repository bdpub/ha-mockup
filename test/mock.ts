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
// and a state folder of its own (for --local), so other sessions' local renders are neither counted nor touched
const STATE_DIR = mkdtempSync(join(tmpdir(), "ha-mockup-test-"));
process.on("exit", () => rmSync(STATE_DIR, { recursive: true, force: true }));
const env = { ...process.env, HA_MOCKUP_ALLOWED_ROOTS: ROOT, HA_MOCKUP_CONTAINER: `ha-mockup-test-${process.pid}`, HA_MOCKUP_STATE_DIR: STATE_DIR } as Record<string, string>;
let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failed++; };
const refused = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return e instanceof MockupError && re.test(e.message); } };
const snapshot = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f} ${lstatSync(join(dir, f)).mtimeMs}`).join("\n");
// Every run of these tests carries its own HA_MOCKUP_RUN_ID (a label on its container): each check looks only at
// that run's container and that run's own process tree, so another session's runs, in parallel, are never counted.
let seq = 0;
const runs = (id: string) => docker(["ps", "-a", "--filter", `label=ha-mockup.mock.run=${id}`, "--format", "{{.Names}}"]).out.split("\n").filter(Boolean);
const ids: string[] = [];
const seen = new Map<number, string>(); // every process of our runs' trees (pid → command), sampled while they ran
const heard: string[] = []; // any of them found listening on a TCP port
const procs = () => spawnSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n")
  .map((l) => /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(l)).filter((m) => !!m).map((m) => ({ pid: Number(m![1]), ppid: Number(m![2]), command: m![3] }));
const tree = (root: number) => {
  const all = procs();
  const out: typeof all = [];
  for (let q = [root]; q.length;) { const p = q.pop()!; out.push(...all.filter((x) => x.pid === p)); q.push(...all.filter((x) => x.ppid === p).map((x) => x.pid)); }
  return out;
};
const listening = (pids: number[]) => pids.length ? spawnSync("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(",")], { encoding: "utf8" }).stdout.trim() : "";
/** Start `ha-mockup <args>` as a run of its own; while it runs, record its process tree and check that tree never listens. */
function start(args: string[]) {
  const id = `t${process.pid}-${++seq}`;
  ids.push(id);
  const t = performance.now();
  const proc = spawn(process.execPath, [CLI, ...args], { env: { ...env, HA_MOCKUP_RUN_ID: id }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", live = true;
  proc.stdout!.on("data", (d) => (out += d));
  proc.stderr!.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => proc.on("exit", (code) => { live = false; r(code); }));
  void (async () => {
    for (let i = 0; live; i++) {
      const t = tree(proc.pid!);
      for (const p of t) seen.set(p.pid, p.command);
      if (i % 3 === 0) { const l = listening(t.map((p) => p.pid)); if (l) heard.push(l); }
      await Bun.sleep(100);
    }
  })();
  return { id, proc, done: async () => ({ code: await exited, out, s: (performance.now() - t) / 1000 }) };
}
const cli = (args: string[]) => start(args).done();
/** `f` true now, or within `ms` (things that are exiting get a moment). */
const soon = async (f: () => boolean, ms = 5000) => { for (const t = Date.now(); !f(); await Bun.sleep(100)) if (Date.now() - t > ms) return false; return true; };

// names only (no docker needed)
ok(JSON.stringify(parseJobs(["home", "home:today,compact"], ["x"])) === JSON.stringify([{ scenario: "home", variants: ["x"] }, { scenario: "home", variants: ["today", "compact"] }]), "scenario and scenario:variant,variant");
ok(refused(() => parseJobs(["../etc"]), /not a valid scenario/) && refused(() => parseJobs(["a:../b"]), /not a valid variant/) && refused(() => parseJobs(["a:b:c"]), /not a scenario/) && refused(() => parseJobs([]), /at least one/), "bad scenario and variant names refused");
ok(refused(() => checkBatch({ jobs: [{ scenario: "a/b" }] }), /not a valid/) && refused(() => checkBatch({ jobs: [] }), /bad batch/) && refused(() => checkBatch({ jobs: [{ scenario: "a" }], height: "9" }), /bad batch/), "the container accepts only names and numbers");
ok(!Object.hasOwn(checkBatch({ jobs: [{ scenario: "a" }], fixtures: "/etc" } as never), "fixtures"), "a batch can't name a fixtures folder (only the mounts can)");

const t0 = performance.now();
buildImage();
console.log(`     image ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
const before = { example: snapshot(EX) };
const out = mkdtempSync(join(tmpdir(), "ha-mockup-mock-"));
try {
  // one command, three sheets, cells too
  const ra = start(["mock", "basic", "details:large-values,no-history", "--cells", "--project", EX, "--out", out]);
  const a = await ra.done();
  console.log(`     3 renders (2 scenarios) in ${a.s.toFixed(1)} s, container start to teardown`);
  ok(a.code === 0, `exit 0${a.code ? ": " + a.out.slice(-400) : ""}`);
  const size = (f: string) => existsSync(join(out, f)) ? pngSize(readFileSync(join(out, f))) : undefined;
  ok(JSON.stringify(size("basic.png")) === JSON.stringify({ width: 1656, height: 1352 }), "basic.png: today, light and dark (1656×1352)");
  ok(size("details-large-values-no-history.png")?.width === 3280, "details-large-values-no-history.png: its own two variants × two themes");
  ok(["basic-today-light.png", "basic-today-dark.png", "details-no-history-dark.png"].every((f) => JSON.stringify(size(f)) === JSON.stringify({ width: 780, height: 1200 })), "--cells: one PNG per cell");
  ok(/verified: container ha-mockup-\S+-mock-[0-9a-f]{8} is gone/.test(a.out) && /verified: no network socket was open in the container/.test(a.out) && /verified: no Chromium left in the container/.test(a.out) && /verified: no headless Chrome of ha-mockup and no listening port left/.test(a.out), "the run verifies its own teardown: container gone, no socket, no Chromium, no listener");
  ok(new RegExp(`verified: container ${a.out.match(/container (ha-mockup-\S+-mock-[0-9a-f]{8}) \(one-shot\)/)?.[1]} is gone`).test(a.out), "the container it checked is the one it started");
  ok(!runs(ra.id).length, "no container of the run is left");

  // --all; a scenario that fails doesn't stop the others
  const all = await cli(["mock", "--all", "--project", EX, "--out", out, "--themes", "light"]);
  ok(all.code === 0 && /^basic\s/m.test(all.out) && /^details\s/m.test(all.out), "--all renders every scenario");
  const bad = await cli(["mock", "nope", "basic", "--project", EX, "--out", out]);
  ok(bad.code === 1 && /nope\s+FAILED: no scenario "nope"/.test(bad.out) && /^basic\s/m.test(bad.out) && /is gone/.test(bad.out), "an unknown scenario fails on its own (exit 1); the rest render; teardown still verified");
  const name = await cli(["mock", "../x", "--project", EX, "--out", out]);
  ok(name.code !== 0 && /not a valid scenario/.test(name.out) && !/container/.test(name.out), "a bad name is refused before anything starts");
  const where = await cli(["mock", "basic", "--project", EX, "--out", join(EX, "mock/scenarios")]);
  ok(where.code !== 0 && /overlaps/.test(where.out), "an output folder that overlaps what a render loads is refused");

  // Ctrl-C (SIGINT/SIGTERM): the container is removed at once; a killed run (SIGKILL): the container stops by itself
  const many = ["basic", "details", "basic:large-values", "details:no-history", "basic:no-history", "details:large-values"];
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    const r = start(["mock", ...many, "--project", EX, "--out", out]);
    const started = await soon(() => runs(r.id).length > 0, 10000);
    await Bun.sleep(800);
    r.proc.kill(sig);
    await r.done();
    const tk = performance.now();
    const gone = await soon(() => !runs(r.id).length, 15000);
    ok(started && gone, `${sig} during a run: its container is gone (${((performance.now() - tk) / 1000).toFixed(1)} s after)`);
  }

  // `down` (the long-lived container's command) never touches a mock run in progress
  const r = start(["mock", "basic", "details", "--project", EX, "--out", out]);
  await soon(() => runs(r.id).length > 0, 10000);
  await cli(["down"]);
  const d = await r.done();
  ok(d.code === 0 && /is gone/.test(d.out), "`down` meanwhile leaves the run alone; it completes");

  if (local) {
    const l = await cli(["mock", "basic", "details:large-values", "--local", "--project", EX, "--out", out]);
    ok(l.code === 0 && /^details\s/m.test(l.out) && /verified: no headless Chrome of ha-mockup and no listening port left/.test(l.out), `--local: this machine's Chrome, the same sheets, teardown verified (${l.s.toFixed(1)} s)`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
ok(ids.every((id) => !runs(id).length), `no container of any of this test's ${ids.length} runs left`);
// a killed run's docker CLI exits a moment after its container: give the trees a few seconds
// (the same pid with the same command line: a pid reused by something else since doesn't count)
const leftover = () => procs().filter((p) => seen.get(p.pid) === p.command).map((p) => p.pid);
ok(await soon(() => !leftover().length), `no process of any run's tree left (${seen.size} seen${leftover().length ? "; alive: " + leftover().join(", ") : ""})`);
ok(!heard.length, `no process of a run ever listened on a TCP port${heard.length ? ": " + heard[0].slice(0, 200) : ""}`);
ok(snapshot(EX) === before.example, "nothing written into the project");
console.log(failed ? `mock: ${failed} FAILED` : "mock: all passed");
process.exit(failed ? 1 : 0);
