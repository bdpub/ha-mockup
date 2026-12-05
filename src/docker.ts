// The host side of the container: build the image, start one long-lived, locked-down container per user (`up`), stop
// it (`down`), show it (`status`). Every docker call is an argv array (no shell); mounts are read-only bind mounts of
// only what a render needs, at the same absolute paths, so project paths read the same inside and out.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { MockupError } from "./chrome";
import { type Config, CONFIG_NAME, allowedRoots, checkOut, configIn, loadConfig, realUnder, within, writableUnder } from "./config";

const HERE = resolve(dirname(import.meta.path), "..");
export const VERSION = (await Bun.file(join(HERE, "package.json")).json()).version as string;
export const IMAGE = `ha-mockup:${VERSION}`;
export const containerName = () => `ha-mockup-${userInfo().username.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}`;
const LABEL = "ha-mockup";

export function docker(args: string[], opts: { input?: string; inherit?: boolean } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input: opts.input, stdio: opts.inherit ? "inherit" : "pipe", env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: homedir(), DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker") } });
  if (r.error) throw new MockupError((r.error as NodeJS.ErrnoException).code === "ENOENT" ? "docker is not available" : `docker failed: ${(r.error as NodeJS.ErrnoException).code}`);
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** Build the image (cached layers make a rebuild quick); returns its ID (sha256:…), which `up` runs by. */
export function buildImage(quiet = true): string {
  const r = docker(["build", ...(quiet ? ["-q"] : []), "-t", IMAGE, "-f", join(HERE, "docker", "Dockerfile"), HERE], { inherit: !quiet });
  if (!r.ok && quiet) throw new MockupError(`image build failed:\n${r.err.split("\n").slice(-20).join("\n")}`);
  return imageId()!;
}
export function imageId(): string | undefined {
  const r = docker(["image", "inspect", "--format", "{{.Id}}", IMAGE]);
  return r.ok ? r.out : undefined;
}

/** A host path the container may see: real, under the launcher's allowlist, not $HOME or /, and no , : = or newline. */
const BAD = /[,:="\n\r]/; // these change how docker parses --mount and -e values
export function checkHostPath(p: string, what: string): string {
  if (BAD.test(p)) throw new MockupError(`${what}: paths with , : = " or a newline are refused`);
  const r = realUnder(resolve(p), allowedRoots(), what);
  if (r === "/" || within(realpathSync(homedir()), r)) throw new MockupError(`${what}: refusing ${r} (/, the home folder or above)`);
  if (BAD.test(r)) throw new MockupError(`${what}: paths with , : = " or a newline are refused`);
  return r;
}

export interface UpProject { name: string; path: string; fixtures?: string; out?: string }
interface Mount { src: string; readonly: boolean }

/** What one project needs inside: its config file, the bundle's folder, scenarios, variants, hooks, icons; fixtures and output if given. */
function mountsFor(p: UpProject): { mounts: Mount[]; entry: { name: string; config: string; fixtures?: string; out?: string } } {
  const root = checkHostPath(p.path, `project ${p.name}`);
  const c: Config = loadConfig(statSync(root).isDirectory() ? (configIn(root) ?? join(root, CONFIG_NAME)) : root);
  if (!existsSync(c.bundle)) throw new MockupError(`project ${p.name}: no bundle at ${c.bundle} (build the card first)`);
  const ro = (src: string) => ({ src: checkHostPath(src, `project ${p.name}`), readonly: true });
  // the whole mock/ folder (config, scenarios, variants, hooks: edits and new files show up without `up` again),
  // the bundle's folder, and anything the config names outside mock/ on its own
  const mock = join(c.root, "mock");
  const mounts: Mount[] = [...(existsSync(mock) ? [ro(mock)] : []), ro(dirname(c.bundle))];
  const covered = (x: string) => mounts.some((m) => within(x, m.src));
  for (const x of [c.file, c.scenarios, ...(existsSync(c.variants) ? [c.variants] : []), ...c.hooks, ...(c.icons && existsSync(c.icons) ? [c.icons] : [])])
    if (!covered(x)) mounts.push(ro(x));
  for (const m of mounts) if (!within(m.src, c.root)) throw new MockupError(`project ${p.name}: ${m.src} is outside the project`);
  if (mounts.some((m) => m.src === c.root)) throw new MockupError(`project ${p.name}: refusing to mount the whole project; keep the bundle and mock files in sub-folders`);
  let fixtures: string | undefined, out: string | undefined;
  // fixtures: from --fixtures, or from the config (loadConfig accepts that only inside an explicitly allowed root)
  const fx = p.fixtures ?? c.fixtures;
  if (fx) { fixtures = checkHostPath(fx, `fixtures of ${p.name}`); mounts.push({ src: fixtures, readonly: true }); }
  if (p.out) {
    checkOut(resolve(p.out), c);
    out = writableUnder(p.out, allowedRoots(), `output folder of ${p.name}`);
    checkOut(checkHostPath(out, `output folder of ${p.name}`), c);
    mounts.push({ src: out, readonly: false });
  }
  return { mounts, entry: { name: p.name, config: c.file, fixtures, out } };
}

export function running(): { running: boolean; started?: string; id?: string } {
  const r = docker(["inspect", "--format", "{{.State.Running}} {{.State.StartedAt}} {{.Id}}", containerName()]);
  if (!r.ok) return { running: false };
  const [run, started, id] = r.out.split(" ");
  return { running: run === "true", started, id };
}

/** Remove any container of ours (by label), running or not: leftovers of a crash, or the previous `up`. */
export function removeLeftovers(): string[] {
  const r = docker(["ps", "-a", "--filter", `label=${LABEL}`, "--format", "{{.ID}} {{.Names}}"]);
  const found = r.out.split("\n").filter(Boolean);
  for (const l of found) docker(["rm", "-f", l.split(" ")[0]]);
  return found.map((l) => l.split(" ")[1]);
}

export interface Plan { name: string; mounts: Mount[]; args: string[] }
/** Check everything and build the docker run command; nothing starts. */
export function planUp(projects: UpProject[], opts: { idleS: number; maxS: number }): Plan {
  if (!projects.length) throw new MockupError("up needs at least one --project PATH");
  const names = new Set<string>();
  const all: Mount[] = [];
  const entries = projects.map((p) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(p.name)) throw new MockupError(`project name "${p.name}" must match [a-z0-9][a-z0-9_-]*`);
    if (names.has(p.name)) throw new MockupError(`two projects named ${p.name}`);
    names.add(p.name);
    const m = mountsFor(p);
    all.push(...m.mounts);
    return m.entry;
  });
  const mounts = [...new Map(all.map((m) => [m.src, m])).values()];
  const name = containerName();
  const args = [
    "run", "-d", "--rm", "--name", name, "--init",
    "--label", LABEL, "--label", `${LABEL}.started=${new Date().toISOString()}`, "--label", `${LABEL}.projects=${[...names].join(" ")}`,
    "--network", "none", "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=768m,mode=1777", "--shm-size", "256m",
    "--user", "10001:10001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", "512", "--memory", "3g", "--cpus", "2",
    "-e", `HA_MOCKUP_PROJECTS=${JSON.stringify(entries)}`,
    "-e", `HA_MOCKUP_ALLOWED_ROOTS=${mounts.map((m) => m.src).join(":")}`,
    "-e", `HA_MOCKUP_IDLE_S=${opts.idleS}`, "-e", `HA_MOCKUP_MAX_S=${opts.maxS}`,
    ...mounts.flatMap((m) => ["--mount", `type=bind,src=${m.src},dst=${m.src}${m.readonly ? ",readonly" : ""}`]),
  ];
  return { name, mounts, args };
}

/** Start the planned container (replacing any of ours), by image ID. */
export function startUp(plan: Plan): { name: string; image: string; mounts: Mount[] } {
  const image = imageId() ?? buildImage();
  removeLeftovers();
  const r = docker([...plan.args, image]);
  if (!r.ok) throw new MockupError(`docker run failed: ${r.err.split("\n").slice(-3).join(" ")}`);
  return { name: plan.name, image, mounts: plan.mounts };
}

export const up = (projects: UpProject[], opts: { idleS: number; maxS: number }) => startUp(planUp(projects, opts));

export function down(): string[] {
  return removeLeftovers();
}

export interface Status { running: boolean; name: string; started?: string; lastUse?: string; sessions?: number; chromes?: number; network?: string; publishedPorts: number; projects?: string }
export function status(): Status {
  const name = containerName();
  const r = docker(["inspect", "--format", "{{json .}}", name]);
  if (!r.ok) return { running: false, name, publishedPorts: 0 };
  const j = JSON.parse(r.out);
  const ports = Object.values(j.NetworkSettings?.Ports ?? {}).filter(Boolean).length + Object.keys(j.HostConfig?.PortBindings ?? {}).length;
  const s: Status = { running: !!j.State?.Running, name, started: j.State?.StartedAt, network: j.HostConfig?.NetworkMode, publishedPorts: ports, projects: j.Config?.Labels?.[`${LABEL}.projects`] };
  if (s.running) {
    const e = docker(["exec", name, "ha-mockup", "inside-status"]);
    try { Object.assign(s, JSON.parse(e.out)); } catch { /* older image */ }
  }
  return s;
}

export const execArgs = (cmd: string[]) => ["exec", "-i", containerName(), ...cmd];
export { basename };
