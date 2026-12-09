// Where ha-mockup may read and write (v0.1.2 must-fix): allowed roots, hidden folders, fixtures from configs, the
// launcher's paths, output folders, and the MCP transport's limits. No Chrome, no container needed.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";

const ROOT = realpathSync(join(import.meta.dir, ".."));
const P = join(ROOT, "test/projects");
const HOME = realpathSync(homedir());
let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failed++; };
// a clean environment: none of ha-mockup's or HA_DEV_ROOT's variables unless given
const env = (extra: Record<string, string> = {}) => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^HA_/.test(k)) e[k] = v;
  return { ...e, ...extra };
};
/** Evaluate `code` (with the config module as `cfg`, docker as `dk`) in a fresh process; returns {out, err}. */
const run = (code: string, cwd: string, extra: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, ["-e", `const cfg = await import(${JSON.stringify(join(ROOT, "src/config.ts"))}); const dk = await import(${JSON.stringify(join(ROOT, "src/docker.ts"))});
try { const v = await (async () => { ${code} })(); console.log("OK " + JSON.stringify(v)); } catch (e) { console.log("ERR " + e.message); }`], { cwd, env: env(extra), encoding: "utf8" });
  return (r.stdout || r.stderr).trim();
};
const cli = (args: string[], cwd: string, extra: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [join(ROOT, "bin/ha-mockup.ts"), ...args], { cwd, env: env(extra), encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};

// allowed roots
ok(run("return cfg.allowedRoots()", HOME) === "OK []", "from the home folder with no variables: nothing is allowed");
ok(run("return cfg.allowedRoots()", join(ROOT, "test")) === `OK ${JSON.stringify([ROOT])}`, "inside a repo with no variables: only that repo (never its parent)");
ok(/^ERR .*refusing/.test(run("return cfg.allowedRoots()", ROOT, { HA_DEV_ROOT: HOME })), "HA_DEV_ROOT = the home folder is refused");
ok(/^ERR .*refusing/.test(run("return cfg.allowedRoots()", ROOT, { HA_DEV_ROOT: dirname(HOME) })), "HA_DEV_ROOT above the home folder is refused");
ok(/^ERR .*refusing/.test(run("return cfg.allowedRoots()", ROOT, { HA_MOCKUP_ALLOWED_ROOTS: "/" })), "an allowed root of / is refused");
ok(run("return cfg.allowedRoots()", ROOT, { HA_DEV_ROOT: P }) === `OK ${JSON.stringify([P])}`, "HA_DEV_ROOT, when set, is the allowed root");

// the launcher (planUp checks everything before anything starts)
const hue = join(HOME, ".config", "hue");
for (const [where, cwd] of [["the home folder", HOME], ["inside a repo", ROOT]] as const) {
  const r = cli(["up", "--project", `alpha=${join(P, "alpha")}`, "--fixtures", `alpha=${hue}`], cwd);
  ok(r.code !== 0 && /hidden|no allowed folders|outside the allowed/.test(r.out) && !/started/.test(r.out), `up --fixtures <home>/.config/hue is refused, run from ${where}`);
}
ok(/^ERR .*hidden/.test(run(`return dk.checkHostPath(${JSON.stringify(join(P, ".hidden"))}, "x")`, ROOT)), "a path with a dot folder is refused");
ok(/^ERR .*" or a newline/.test(run(`return dk.checkHostPath(${JSON.stringify(join(P, 'al"pha'))}, "x")`, ROOT)), "a path with a double quote is refused");
ok(/^ERR .*refusing|^ERR .*outside/.test(run(`return dk.checkHostPath(${JSON.stringify(HOME)}, "x")`, ROOT, { HA_MOCKUP_ALLOWED_ROOTS: ROOT })), "the home folder is refused as a mount");
{
  const r = cli(["up", "--project", `alpha=${join(P, "alpha")}`, "--dry-run"], ROOT);
  const lines = r.out.split("\n");
  ok(r.code === 0 && lines.some((l) => l.includes(`${join(P, "alpha/mock")} → ${join(P, "alpha/mock")} (ro)`)) && lines.some((l) => l.includes(`${join(P, "alpha/dist")} → `)) && /dry run: nothing started/.test(r.out), "up prints every mount (source → target, ro/rw) before starting");
}
ok(/^OK .*"mounts"/.test(run(`return dk.planUp([{ name: "alpha", path: ${JSON.stringify(join(P, "alpha"))} }], { idleS: 60, maxS: 60 })`, ROOT)), "a project inside the current repo plans fine");

// fixtures named by a config: only inside an explicitly allowed root
ok(/^ERR .*explicitly allowed/.test(run(`return cfg.loadConfig(${JSON.stringify(join(P, "charlie"))})`, ROOT)), "a config naming a sibling fixtures folder is refused without HA_DEV_ROOT");
ok(/^OK .*alpha-private/.test(run(`return cfg.loadConfig(${JSON.stringify(join(P, "charlie"))})`, ROOT, { HA_DEV_ROOT: P })), "with HA_DEV_ROOT set to the parent, the sibling is allowed");
ok(/^ERR .*hidden/.test(run(`return cfg.loadConfig(${JSON.stringify(join(P, ".hidden"))})`, ROOT)), "a project in a dot folder is refused");

// output folders
const out = (dir: string) => run(`const c = cfg.loadConfig(${JSON.stringify(join(P, "alpha"))}); return cfg.checkOut(${JSON.stringify(dir)}, c)`, ROOT);
ok(/^ERR .*overlaps/.test(out(join(P, "alpha/mock/variants/x"))), "--out inside the variants folder is refused");
ok(/^ERR .*overlaps/.test(out(join(P, "alpha/mock"))), "--out holding the scenarios and variants is refused");
ok(/^ERR .*overlaps/.test(out(join(P, "alpha/dist"))), "--out in the bundle's folder is refused");
ok(/^OK /.test(out(join(P, "alpha/mock/out"))), "--out mock/out is fine");

// the MCP transport: an oversized line is refused once and skipped to its end; prototype keys are unknown arguments
{
  const big = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping", params: { pad: "x".repeat(1_300_000) } });
  const r = spawnSync(process.execPath, [join(ROOT, "bin/ha-mockup.ts"), "mcp", "--local", "--project", `alpha=${join(P, "alpha")}`], {
    cwd: ROOT, env: env({ HA_MOCKUP_ALLOWED_ROOTS: ROOT }), encoding: "utf8", maxBuffer: 64 << 20,
    input: [big, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "render_mockup", arguments: { scenario: "room", constructor: 1 } } }),
      '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_scenarios","arguments":{"__proto__":{"x":1}}}}'].join("\n") + "\n",
  });
  const msgs = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  ok(msgs.filter((m) => m.error?.message === "message too large").length === 1 && !msgs.some((m) => m.error?.code === -32700) && msgs.find((m) => m.id === 1)?.result && !msgs.some((m) => m.id === 9), "a line over 1 MB is refused once, its rest skipped, the next message answered");
  ok(/unknown argument/.test(msgs.find((m) => m.id === 2)?.result?.content?.[0]?.text ?? "") && /unknown argument/.test(msgs.find((m) => m.id === 3)?.result?.content?.[0]?.text ?? ""), "constructor and __proto__ are unknown arguments");
}
// the one dot-folder exception: Claude Code's worktrees at <repo>/.claude/worktrees/<name>, when git lists them
{
  const { makeWorktrees, cleanWorktrees } = await import("./wt");
  const w = makeWorktrees();
  const REPO = w.repo;
  try {
    const J = JSON.stringify;
    ok(/^OK /.test(run(`return cfg.loadConfig(${J(w.x)})`, ROOT)), "a registered worktree at .claude/worktrees/x is accepted");
    ok(run(`return dk.planUp([{ name: "wt", path: ${J(w.x)} }], { idleS: 60, maxS: 60 }).mounts.map((m) => m.src)`, ROOT) === `OK ${J([join(w.x, "mock"), join(w.x, "dist")])}`, "…and its mock/ and dist/ are mounted");
    ok(run("return cfg.allowedRoots()", join(w.x, "mock")) === `OK ${J([w.x])}`, "run from inside the worktree, the worktree is the allowed root");
    ok(/^ERR .*hidden/.test(run(`return cfg.loadConfig(${J(w.y)})`, ROOT)), "a plain folder at .claude/worktrees/y (not a registered worktree) is refused");
    ok(/^ERR .*hidden/.test(run(`return cfg.loadConfig(${J(w.z)})`, ROOT)), ".claude/projects/z is refused");
    ok(/^ERR .*hidden/.test(run(`return dk.checkHostPath(${J(join(w.x, ".config"))}, "x")`, ROOT)), ".claude/worktrees/x/.config is refused");
    ok(/^ERR .*(hidden|outside)/.test(run(`return cfg.loadConfig(${J(w.s)})`, ROOT)), "a symlinked worktree path leading outside the root is refused");
    ok(/^ERR .*hidden/.test(run(`return dk.checkHostPath(${J(join(REPO, ".git/hooks"))}, "x")`, ROOT)), ".git/… is refused");
    ok(/^ERR .*hidden/.test(run(`return dk.checkHostPath(${J(join(REPO, ".claude/settings.json"))}, "x")`, ROOT)), ".claude/settings.json is refused");
  } finally {
    cleanWorktrees();
  }
}
console.log(failed ? `paths: ${failed} FAILED` : "paths: all passed");
process.exit(failed ? 1 : 0);
