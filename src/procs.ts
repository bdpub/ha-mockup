// Nothing left running: every headless Chrome ha-mockup starts gets its own process group and its own temporary
// profile under STATE, is recorded in STATE/chrome.pids ("<pgid> <driver pid>"), and is killed with its whole group
// when the render ends, fails or is interrupted. teardown() kills whatever a previous run left; verify() checks with
// ps and lsof that no process of the tool and no listening port remains.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

export const STATE = join(process.env.HA_MOCKUP_STATE_DIR || tmpdir(), `ha-mockup-${userInfo().uid}`);
const PIDS = join(STATE, "chrome.pids");
export const PROFILE_PREFIX = join(STATE, "chrome-"); // every Chrome of ours carries --user-data-dir=<this>…

/** The per-user state folder (0700, ours, not a symlink): Chrome profiles and the PID file live here. */
export function stateDir() {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const st = lstatSync(STATE);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0)
    throw new Error(`unsafe state folder ${STATE}: must be a 0700 folder owned by this user`);
  return STATE;
}

// one line per render: "<pgid> <driver pid> <project key>"; pgid 0 while Chrome is starting (the line is also the
// per-project lock: one render at a time per project, across processes)
interface Entry { pgid: number; owner: number; project: string }
function entries(): Entry[] {
  if (!existsSync(PIDS)) return [];
  return readFileSync(PIDS, "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 2)
    .map(([g, o, p]) => ({ pgid: Number(g) || 0, owner: Number(o) || 0, project: p || "" }));
}
const save = (list: Entry[]) => {
  if (list.length) writeFileSync(PIDS, list.map((e) => `${e.pgid} ${e.owner} ${e.project}\n`).join(""), { mode: 0o600 });
  else rmSync(PIDS, { force: true });
};
/** Claim the project for this process; false when another live process is rendering it. */
export function reserve(project: string): boolean {
  stateDir();
  const list = entries().filter((e) => e.pgid > 1 || alive(e.owner)); // drop reservations of dead drivers
  if (list.some((e) => e.project === project && e.owner !== process.pid && alive(e.owner))) return false;
  if (list.some((e) => e.project === project && e.owner === process.pid)) return false;
  save([...list, { pgid: 0, owner: process.pid, project }]);
  return true;
}
export function track(pgid: number, project: string) {
  stateDir();
  save([...entries(), { pgid, owner: process.pid, project }]);
}
export function untrackGroup(pgid: number) {
  save(entries().filter((e) => e.pgid !== pgid || e.owner !== process.pid));
}
export function release(project: string) {
  save(entries().filter((e) => !(e.owner === process.pid && e.project === project)));
}

const alive = (pid: number) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

export interface Proc { pid: number; pgid: number; command: string }
export function ps(): Proc[] {
  const r = spawnSync("ps", ["-A", "-ww", "-o", "pid=,pgid=,command="], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ps failed: " + r.stderr);
  return r.stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => !!m)
    .map((m) => ({ pid: Number(m![1]), pgid: Number(m![2]), command: m![3] }));
}

/**
 * Processes that belong to the tool: a Chrome process that names one of our profiles (the browser, and its crash
 * handler, which runs in a group of its own), or one in a recorded group (helpers). The Chrome test keeps a reused
 * group number from ever matching someone else's processes.
 */
function ours(list: Proc[], groups: Set<number>) {
  return list.filter((p) => p.pid !== process.pid &&
    /chrom/i.test(p.command) && (p.command.includes(PROFILE_PREFIX) || groups.has(p.pgid)));
}

/** Kill one process group: TERM, a short wait, then KILL; returns when it is empty (or after ~3 s). */
export async function killGroup(pgid: number) {
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    try { process.kill(-pgid, sig); } catch { /* already gone */ }
    for (let i = 0; i < 15; i++) {
      if (!ps().some((p) => p.pgid === pgid)) return;
      await Bun.sleep(100);
    }
  }
}
/** The same, synchronously, for process exit handlers (no waiting possible there). */
export function killGroupNow(pgid: number) {
  try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ }
}

interface Listener { pid: number; command: string; name: string }
function listeners(): Listener[] | undefined {
  const r = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], { encoding: "utf8" });
  if (r.error) return undefined; // no lsof
  const out: Listener[] = [];
  let pid = 0, command = "";
  for (const l of r.stdout.split("\n")) {
    if (l[0] === "p") pid = Number(l.slice(1));
    else if (l[0] === "c") command = l.slice(1);
    else if (l[0] === "n") out.push({ pid, command, name: l.slice(1) });
  }
  return out;
}

export interface Check { ok: boolean; left: number; listening: number; lines: string[] }
/**
 * No process of the tool and no port it listens on. Groups whose driver is still running (another render in
 * progress) are reported but not counted, unless `all`. Other listeners from Bun, Python, Node or Chrome are listed as
 * warnings: not the tool's, but exactly what the "Nothing left running" rule is about.
 */
export function verify(all = false): Check {
  const lines: string[] = [];
  const list = ps();
  const busy = new Set(entries().filter((e) => !all && e.owner !== process.pid && alive(e.owner)).map((e) => e.pgid));
  const groups = new Set(entries().map((e) => e.pgid));
  const mine = ours(list, groups);
  const left = mine.filter((p) => !busy.has(p.pgid));
  for (const p of mine.filter((p) => busy.has(p.pgid))) lines.push(`note: another render in progress: pid ${p.pid}`);
  for (const p of left) lines.push(`LEFT RUNNING: pid ${p.pid} (group ${p.pgid}) ${p.command.slice(0, 160)}`);
  const ls = listeners();
  let portsOk = true;
  let listening = 0;
  if (!ls) {
    lines.push("FAILED: lsof not found, cannot check listening ports");
    portsOk = false;
  } else {
    const pids = new Set(mine.map((p) => p.pid));
    for (const l of ls) {
      if (pids.has(l.pid) && !busy.has(list.find((p) => p.pid === l.pid)?.pgid ?? -1)) {
        lines.push(`LISTENING: ${l.command} pid ${l.pid} on ${l.name}`);
        portsOk = false;
        listening++;
      } else if (/chrom|bun|python|node/i.test(l.command)) lines.push(`warning (not the tool's): ${l.command} pid ${l.pid} listening on ${l.name}`);
    }
  }
  const ok = left.length === 0 && portsOk;
  lines.push(ok ? "verified: no headless Chrome of ha-mockup and no listening port left" : "NOT CLEAN: see above");
  return { ok, left: left.length, listening: listening, lines };
}

/**
 * Kill everything a previous run left (recorded groups and any Chrome with one of our profiles), remove the temporary
 * profiles, then verify. `stale`: spare renders whose driver is still running (used after a crash and on server
 * shutdown, so it never stops someone else's render).
 */
export async function teardown(stale = false): Promise<Check> {
  const killed: string[] = [];
  const live = new Set(stale ? entries().filter((e) => e.owner !== process.pid && alive(e.owner)).map((e) => e.pgid) : []);
  const list = ps();
  // only groups that hold one of our Chrome processes (never a recorded number since reused by something else)
  const groups = new Set(ours(list, new Set(entries().map((e) => e.pgid))).map((p) => p.pgid));
  for (const g of groups) {
    if (g === process.pid || g <= 1 || live.has(g)) continue;
    killed.push(String(g));
    await killGroup(g);
  }
  const othersLive = entries().some((e) => e.owner !== process.pid && alive(e.owner));
  const keep = list.filter((p) => live.has(p.pgid)).map((p) => p.command).join("\n");
  if (existsSync(STATE)) {
    for (const f of readdirSync(STATE))
      if (/^chrome-/.test(f) && !keep.includes(join(STATE, f)) && !(stale && othersLive)) rmSync(join(STATE, f), { recursive: true, force: true });
    save(entries().filter((e) => live.has(e.pgid) || (stale && e.owner !== process.pid && alive(e.owner))));
  }
  const c = verify(!stale);
  c.lines.unshift(killed.length ? `killed process groups: ${killed.join(", ")}` : "nothing of ha-mockup was running");
  return c;
}

/** After a render: anything still naming this profile (the crash handler lives in a group of its own). */
export async function killProfile(profile: string) {
  const left = () => ps().filter((p) => p.pid !== process.pid && p.command.includes(profile) && /chrom/i.test(p.command));
  for (const p of left()) { try { process.kill(p.pid, "SIGTERM"); } catch { /* gone */ } }
  for (let i = 0; i < 15 && left().length; i++) await Bun.sleep(100);
  for (const p of left()) { try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ } }
}

/**
 * Open network sockets (any state): inside the container, of every process (nothing there should have one); on the
 * host, of this process and its Chrome groups. `lsof` missing counts as a failure.
 */
export function sockets(): { count: number; lines: string[] } {
  const inContainer = process.env.HA_MOCKUP_IN_CONTAINER === "1";
  const pids = [process.pid, ...ps().filter((p) => entries().some((e) => e.owner === process.pid && e.pgid > 1 && e.pgid === p.pgid)).map((p) => p.pid)];
  const args = inContainer ? ["-nP", "-i"] : ["-nP", "-a", "-i", "-p", pids.join(",")];
  const r = spawnSync("lsof", args, { encoding: "utf8" });
  if (r.error) return { count: 1, lines: ["lsof not found"] };
  const lines = r.stdout.split("\n").slice(1).filter(Boolean);
  return { count: lines.length, lines };
}

/** After this process stopped its own Chrome: anything of it left, and its sockets (other processes' renders are not touched). */
export function teardownOwn(): { ok: boolean; left: number; sockets: number } {
  const groups = new Set(entries().filter((e) => e.owner === process.pid).map((e) => e.pgid));
  const left = ours(ps(), groups).filter((p) => groups.has(p.pgid)).length;
  save(entries().filter((e) => e.owner !== process.pid));
  const s = process.env.HA_MOCKUP_IN_CONTAINER === "1" ? sockets().count : Number(spawnSync("lsof", ["-nP", "-a", "-i", "-p", String(process.pid)], { encoding: "utf8" }).stdout.split("\n").slice(1).filter(Boolean).length);
  return { ok: left === 0 && s === 0, left, sockets: s };
}

/** Every tool call and every render marks the time: the container's watchdog stops it after a long idle stretch. */
export function touchActivity() {
  try {
    stateDir();
    const f = join(STATE, "activity");
    if (!existsSync(f)) writeFileSync(f, "");
    const t = new Date();
    utimesSync(f, t, t);
  } catch { /* best effort */ }
}
