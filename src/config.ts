// The consumer's mockup.config.json, and where ha-mockup may read and write: every path is realpath'd (symlinks
// resolved) and must sit under an allowed root; names are plain file names, never paths.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { MockupError } from "./chrome";

export const CONFIG_NAME = "mockup.config.json";

const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };
export const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** A path with a folder or file whose name starts with a dot (.config, .ssh, .git, .storage): never read or mounted. */
const DOT = /(^|[/\\])\.[^/\\]/;

/**
 * The one dot-folder exception: a Claude Code background-job worktree, <repo>/.claude/worktrees/<name>, where <repo>
 * has no hidden part, <name> is a plain name, the path is not a symlink, and git lists it as a worktree of <repo>.
 * Returns that worktree's path; what lies below it follows the normal rules. Inside the container (no git, no repo)
 * the host launcher has already checked it, and only what it mounted exists.
 */
const WORKTREE = /^(\/.*?)\/\.claude\/worktrees\/([a-z0-9][a-z0-9_-]{0,63})(?=\/|$)/;
function vettedWorktree(p: string): string | undefined {
  const m = WORKTREE.exec(p);
  if (!m || DOT.test(m[1])) return undefined;
  const wt = `${m[1]}/.claude/worktrees/${m[2]}`;
  if (process.env.HA_MOCKUP_IN_CONTAINER === "1") return wt;
  const realWt = real(wt), repo = real(m[1]);
  if (!realWt || !repo || realWt !== wt || repo !== m[1] || !existsSync(join(repo, ".git"))) return undefined; // no symlinks along the way
  const r = spawnSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  if (r.status !== 0) return undefined;
  return r.stdout.split("\n").some((l) => l === `worktree ${realWt}`) ? wt : undefined;
}

export function noHidden(p: string, what: string): string {
  const wt = vettedWorktree(p);
  if (DOT.test(wt ? p.slice(wt.length) : p)) throw new MockupError(`${what}: refusing a hidden (dot) folder or file in ${p}`);
  return p;
}
const homeDir = () => real(homedir()) ?? homedir();

/** An allowed root may not be /, the home folder, or a folder above it, nor hidden. */
export function checkRoot(r: string, what = "allowed root"): string {
  noHidden(r, what);
  if (r === "/" || within(homeDir(), r)) throw new MockupError(`${what}: refusing ${r} (/, the home folder or above)`);
  return r;
}

/** The roots set on purpose: HA_MOCKUP_ALLOWED_ROOTS (":"-separated), else HA_DEV_ROOT; undefined when neither is set. */
export function explicitRoots(): string[] | undefined {
  const raw = process.env.HA_MOCKUP_ALLOWED_ROOTS || process.env.HA_DEV_ROOT;
  if (!raw) return undefined;
  return [...new Set(raw.split(":").filter(Boolean).map((p) => {
    const r = real(resolve(noHidden(resolve(p), "allowed root")));
    if (!r) throw new MockupError(`allowed root not found: ${p}`);
    return checkRoot(r);
  }))];
}

/** The repo that holds the current folder (nearest folder with a .git), if any. */
export function currentRepo(start = process.cwd()): string | undefined {
  for (let d = start; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return real(d);
    if (dirname(d) === d) return undefined;
  }
}

/** Where ha-mockup may read: the explicit roots, else only the repo that holds the current folder (never its parent). */
export function allowedRoots(): string[] {
  const ex = explicitRoots();
  if (ex) return ex;
  const repo = currentRepo();
  return repo ? [checkRoot(repo, "current repo")] : [];
}

/** The real path of an existing `p`, which must be under one of `roots` and not hidden (checked before anything is read). */
export function realUnder(p: string, roots: string[], what: string): string {
  noHidden(resolve(p), what);
  if (!roots.length) throw new MockupError(`${what}: no allowed folders here; run inside the project's git repo, or set HA_DEV_ROOT`);
  const r = real(p);
  if (!r) throw new MockupError(`${what} not found: ${p}`);
  noHidden(r, what);
  if (!roots.some((root) => within(r, root))) throw new MockupError(`${what} is outside the allowed folders: ${r}`);
  return r;
}

/** A folder to write into (created if missing), under `roots`; its existing part must not lead elsewhere through a symlink. */
export function writableUnder(p: string, roots: string[], what: string): string {
  const abs = resolve(p);
  let d = abs;
  while (!existsSync(d)) d = dirname(d);
  const target = join(realUnder(d, roots, what), abs.slice(d.length)); // the missing part can't hold a symlink
  if (!roots.some((root) => within(target, root))) throw new MockupError(`${what} is outside the allowed folders: ${abs}`);
  mkdirSync(abs, { recursive: true, mode: 0o755 });
  return realUnder(abs, roots, what);
}

/** Scenario and variant names: plain names, no folders. */
export function safeName(n: string, what: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(n)) throw new MockupError(`not a valid ${what} name: ${JSON.stringify(n.slice(0, 64))}`);
  return n;
}

export interface Config {
  file: string;
  root: string; // the project folder (real path): the config's folder, or the one above mock/; every path below is inside it
  bundle: string; // the card's built JS file
  element: string; // its custom element tag
  module: boolean; // load the bundle as an ES module
  build?: string; // shell command that builds the bundle (run in root; CLI only, on the host)
  scenarios: string;
  variants: string;
  out: string; // where saved PNGs go
  fixtures?: string; // a private folder (outside the project) searched first; data only, never scripts
  hooks: string[]; // project scripts loaded into every cell before the card
  icons?: string; // the project's extra icons ({name: "<svg…>"}), see README
  width: number;
  height: number;
  pin_dialogs: boolean;
}

/** Where a project keeps its config: mock/mockup.config.json (preferred: the container then sees edits to it live) or mockup.config.json. */
export function configIn(dir: string): string | undefined {
  return [join(dir, "mock", CONFIG_NAME), join(dir, CONFIG_NAME)].find((f) => existsSync(f));
}
/** The project root of a config file: its folder, or the folder above when the config sits in mock/. */
export const projectRoot = (file: string) => (basename(dirname(file)) === "mock" ? dirname(dirname(file)) : dirname(file));
function findConfig(start: string): string | undefined {
  for (let d = start; ; d = dirname(d)) {
    const f = configIn(d);
    if (f) return f;
    if (dirname(d) === d) return undefined;
  }
}

/** `project` is a folder holding mockup.config.json, or the file itself; default: the current folder or above. */
export function loadConfig(project: string | undefined, roots = allowedRoots()): Config {
  let f = project ? resolve(project) : findConfig(process.cwd());
  if (!f) throw new MockupError(`no ${CONFIG_NAME} here or above (pass a project folder)`);
  if (existsSync(f) && statSync(f).isDirectory()) f = configIn(f) ?? join(f, CONFIG_NAME);
  const file = realUnder(f, roots, "project config");
  const root = projectRoot(file);
  let j: Record<string, unknown>;
  try { j = JSON.parse(readFileSync(file, "utf8")); } catch { throw new MockupError(`not valid JSON: ${file}`); }
  const inProject = (x: unknown, what: string, dflt?: string, must = true) => {
    const v = typeof x === "string" ? x : dflt;
    if (v === undefined) return undefined;
    if (isAbsolute(v) || v.startsWith("~")) throw new MockupError(`${what} must be a path inside the project, relative to the project folder`);
    const p = resolve(root, v);
    if (!must && !existsSync(p)) return p;
    return realUnder(p, [root], what);
  };
  if (typeof j.bundle !== "string" || typeof j.element !== "string") throw new MockupError(`${file}: needs "bundle" (the card's built JS) and "element" (its tag)`);
  if (!/^[a-z][a-z0-9]*-[a-z0-9-]*$/.test(j.element)) throw new MockupError(`${file}: "element" must be a custom element tag like my-card`);
  const out = resolve(root, typeof j.out === "string" ? j.out : "mock/out");
  if (!within(out, root)) throw new MockupError(`"out" must be inside the project`);
  return {
    file, root,
    bundle: inProject(j.bundle, "bundle", undefined, false)!,
    element: j.element,
    module: j.module === true,
    build: typeof j.build === "string" ? j.build : undefined,
    scenarios: inProject(j.scenarios, "scenarios", "mock/scenarios")!,
    variants: inProject(j.variants, "variants", "mock/variants", false)!,
    out,
    fixtures: typeof j.fixtures === "string" ? configFixtures(j.fixtures, root, file) : undefined,
    hooks: (Array.isArray(j.hooks) ? j.hooks : typeof j.hooks === "string" ? [j.hooks] : []).map((h) => inProject(h, "hook")!),
    icons: inProject(j.icons, "icons", undefined, false),
    width: typeof j.width === "number" && j.width >= 200 && j.width <= 1200 ? j.width : 390,
    height: typeof j.height === "number" && j.height >= 200 && j.height <= 4000 ? j.height : 844,
    pin_dialogs: j.pin_dialogs !== false,
  };
}

/** "fixtures" in a config: only inside an explicitly allowed root, so a cloned repo can't pull in a sibling silently. */
function configFixtures(p: string, root: string, file: string): string {
  const ex = explicitRoots();
  if (!ex) throw new MockupError(`"fixtures" in ${file} is only used inside an explicitly allowed folder: set HA_DEV_ROOT (or HA_MOCKUP_ALLOWED_ROOTS), or pass --fixtures`);
  return realUnder(resolve(root, p), ex, "fixtures folder (from the config)");
}

/** The output folder may not be, hold, or sit inside the folders a render loads code or data from. */
export function checkOut(out: string, c: Config): string {
  // folders read by name (scenarios, variants) or holding the bundle: no overlap at all; single files (hooks, icons): not inside
  for (const x of [c.scenarios, c.variants, dirname(c.bundle)]) if (within(out, x) || within(x, out)) throw new MockupError(`output folder ${out} overlaps ${x}, which a render loads from`);
  for (const f of [...c.hooks, ...(c.icons ? [c.icons] : [])]) if (within(f, out)) throw new MockupError(`output folder ${out} holds ${f}, which a render loads`);
  return out;
}

export const tmpRoot = () => real(tmpdir())!;
