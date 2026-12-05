// The consumer's mockup.config.json, and where ha-mockup may read and write: every path is realpath'd (symlinks
// resolved) and must sit under an allowed root; names are plain file names, never paths.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { MockupError } from "./chrome";

export const CONFIG_NAME = "mockup.config.json";

const home = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };
export const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** HA_MOCKUP_ALLOWED_ROOTS (":"-separated), else ~/src and the current folder. */
export function allowedRoots(): string[] {
  const list = process.env.HA_MOCKUP_ALLOWED_ROOTS ? process.env.HA_MOCKUP_ALLOWED_ROOTS.split(":") : [join(homedir(), "src"), process.cwd()];
  return [...new Set(list.filter(Boolean).map((p) => real(resolve(home(p)))).filter((p): p is string => !!p))];
}

/** The real path of an existing `p`, which must be under one of `roots`. */
export function realUnder(p: string, roots: string[], what: string): string {
  const r = real(p);
  if (!r) throw new MockupError(`${what} not found: ${p}`);
  if (!roots.some((root) => within(r, root))) throw new MockupError(`${what} is outside the allowed folders: ${r}`);
  return r;
}

/** A folder to write into (created if missing), under `roots`; its existing part must not lead elsewhere through a symlink. */
export function writableUnder(p: string, roots: string[], what: string): string {
  const abs = resolve(home(p));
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
  root: string; // the config file's folder (real path); every project path below must be inside it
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

function findConfig(start: string): string | undefined {
  for (let d = start; ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG_NAME))) return join(d, CONFIG_NAME);
    if (dirname(d) === d) return undefined;
  }
}

/** `project` is a folder holding mockup.config.json, or the file itself; default: the current folder or above. */
export function loadConfig(project: string | undefined, roots = allowedRoots()): Config {
  let f = project ? resolve(home(project)) : findConfig(process.cwd());
  if (!f) throw new MockupError(`no ${CONFIG_NAME} here or above (pass a project folder)`);
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, CONFIG_NAME);
  const file = realUnder(f, roots, "project config");
  const root = dirname(file);
  let j: Record<string, unknown>;
  try { j = JSON.parse(readFileSync(file, "utf8")); } catch { throw new MockupError(`not valid JSON: ${file}`); }
  const inProject = (x: unknown, what: string, dflt?: string, must = true) => {
    const v = typeof x === "string" ? x : dflt;
    if (v === undefined) return undefined;
    if (isAbsolute(v) || v.startsWith("~")) throw new MockupError(`${what} must be a path inside the project, relative to ${CONFIG_NAME}`);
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
    fixtures: typeof j.fixtures === "string" ? fixturesDir(j.fixtures, root, roots) : undefined,
    hooks: (Array.isArray(j.hooks) ? j.hooks : typeof j.hooks === "string" ? [j.hooks] : []).map((h) => inProject(h, "hook")!),
    icons: inProject(j.icons, "icons", undefined, false),
    width: typeof j.width === "number" && j.width >= 200 && j.width <= 1200 ? j.width : 390,
    height: typeof j.height === "number" && j.height >= 200 && j.height <= 4000 ? j.height : 844,
    pin_dialogs: j.pin_dialogs !== false,
  };
}

/** A private fixtures folder: under the allowed roots (relative paths are taken from the project). */
export function fixturesDir(p: string, root: string, roots = allowedRoots()): string {
  return realUnder(resolve(root, home(p)), roots, "fixtures folder");
}

export const tmpRoot = () => real(tmpdir())!;
