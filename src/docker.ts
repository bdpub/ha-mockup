// The host side of the container: build the image, start one long-lived, locked-down container per user (`up`), stop
// it (`down`), show it (`status`). Every docker call is an argv array (no shell); mounts are read-only bind mounts of
// only what a render needs, at the same absolute paths, so project paths read the same inside and out.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { MockupError } from "./chrome";
import { stateDir } from "./procs";
import { type Config, CONFIG_NAME, allowedRoots, checkOut, configIn, loadConfig, realUnder, within, writableUnder } from "./config";

const HERE = resolve(dirname(import.meta.path), "..");
export const VERSION = (await Bun.file(join(HERE, "package.json")).json()).version as string;
/**
 * The image tag: the version plus a hash of everything the image is built from, so a checkout always runs its own
 * code and two checkouts (a branch, an installed copy) never overwrite each other's image.
 */
export const IMAGE = (() => {
  const h = createHash("sha256");
  const walk = (rel: string) => {
    const p = join(HERE, rel);
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) { for (const f of readdirSync(p).sort()) walk(join(rel, f)); return; }
    h.update(rel + "\0").update(readFileSync(p)).update("\0");
  };
  for (const x of ["package.json", "bin", "src", "harness", "icons", "docker"]) walk(x);
  return `ha-mockup:${VERSION}-${h.digest("hex").slice(0, 12)}`;
})();
const userPart = () => userInfo().username.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
/** The `up` container: one per user, or HA_MOCKUP_CONTAINER (tests, or a second session that wants its own). */
export const containerName = () => {
  const n = process.env.HA_MOCKUP_CONTAINER;
  if (n && !/^ha-mockup-[a-z0-9][a-z0-9_.-]{0,50}$/.test(n)) throw new MockupError("HA_MOCKUP_CONTAINER must look like ha-mockup-<name> ([a-z0-9_.-])");
  return n || `ha-mockup-${userPart()}`;
};
const LABEL = "ha-mockup";
const MOCK_LABEL = "ha-mockup.mock"; // the one-shot containers of `ha-mockup mock`: never touched by up/down

const dockerEnv = () => ({ PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: homedir(), DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker") });
export function docker(args: string[], opts: { input?: string; inherit?: boolean } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input: opts.input, stdio: opts.inherit ? "inherit" : "pipe", env: dockerEnv() });
  if (r.error) throw new MockupError((r.error as NodeJS.ErrnoException).code === "ENOENT" ? "docker is not available" : `docker failed: ${(r.error as NodeJS.ErrnoException).code}`);
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** Build the image (cached layers make a rebuild quick); returns its ID (sha256:…), which `up` runs by. */
export function buildImage(quiet = true): string {
  const r = docker(["build", ...(quiet ? ["-q"] : []), "-t", IMAGE, "-f", join(HERE, "docker", "Dockerfile"), HERE], { inherit: !quiet });
  if (!r.ok && quiet) throw new MockupError(`image build failed:\n${r.err.split("\n").slice(-20).join("\n")}`);
  pruneOwnImages();
  return imageId()!;
}

/**
 * Each code change builds a new tag (~1.5 GB): remove the older ones that this checkout built (recorded per checkout
 * in the state folder), never an image built by another checkout or an installed copy. An image still used by a
 * container stays (no force) and is tried again next time.
 */
export function pruneOwnImages(): string[] {
  const list = join(stateDir(), `images-${createHash("sha256").update(HERE).digest("hex").slice(0, 12)}`);
  const built = existsSync(list) ? readFileSync(list, "utf8").split("\n").filter((t) => /^ha-mockup:[0-9A-Za-z.+-]+-[0-9a-f]{12}$/.test(t)) : [];
  const removed: string[] = [], kept: string[] = [];
  for (const t of new Set(built)) {
    if (t === IMAGE) continue;
    const gone = docker(["rmi", t]);
    if (gone.ok || /No such image/i.test(gone.err)) removed.push(t); else kept.push(t);
  }
  writeFileSync(list, [...kept, IMAGE].join("\n") + "\n", { mode: 0o600 });
  return removed;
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

/**
 * Remove our `up` container, running or not: leftovers of a crash, or the previous `up`. Only the one with this name
 * (and our label): another session's container, or a `mock` run in progress, is never touched.
 */
export function removeLeftovers(): string[] {
  const r = docker(["ps", "-a", "--filter", `label=${LABEL}`, "--filter", `name=^/${containerName()}$`, "--format", "{{.ID}} {{.Names}}"]);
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
    "run", "-d", "--rm", "--name", name,
    "--label", LABEL, "--label", `${LABEL}.started=${new Date().toISOString()}`, "--label", `${LABEL}.projects=${[...names].join(" ")}`,
    ...lockdown(mounts, entries),
    "-e", `HA_MOCKUP_IDLE_S=${opts.idleS}`, "-e", `HA_MOCKUP_MAX_S=${opts.maxS}`,
  ];
  return { name, mounts, args };
}

/** The isolation every container of ours runs with (README "Security"), its projects and its read-only mounts. */
function lockdown(mounts: Mount[], entries: object[]): string[] {
  return [
    "--init", "--network", "none", "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=768m,mode=1777", "--shm-size", "256m",
    "--user", "10001:10001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", "512", "--memory", "3g", "--cpus", "2",
    "-e", `HA_MOCKUP_PROJECTS=${JSON.stringify(entries)}`,
    "-e", `HA_MOCKUP_ALLOWED_ROOTS=${mounts.map((m) => m.src).join(":")}`,
    ...mounts.flatMap((m) => ["--mount", `type=bind,src=${m.src},dst=${m.src}${m.readonly ? ",readonly" : ""}`]),
  ];
}

export interface MockPlan { name: string; mounts: Mount[]; args: string[]; cmd: string[] }
/**
 * `ha-mockup mock`: a one-shot container for one batch of renders. Same isolation as `up`, every mount read-only (no
 * output folder: the PNGs come back on stdout), a name of its own (never the `up` container's or another run's), and
 * `--rm -i`: it exits when the batch is done, when its stdin closes (the host process went away) or at `maxS`.
 */
export function planMock(p: UpProject, batch: object, maxS: number): MockPlan {
  if (p.out) throw new MockupError("mock: the output folder stays on the host");
  const { mounts, entry } = mountsFor(p);
  const name = `ha-mockup-${userPart()}-mock-${randomBytes(4).toString("hex")}`;
  // HA_MOCKUP_RUN_ID: a caller's own tag for its runs (the tests find their containers by it, never someone else's)
  const run = process.env.HA_MOCKUP_RUN_ID;
  if (run && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(run)) throw new MockupError("HA_MOCKUP_RUN_ID must be [a-z0-9-], at most 40");
  const args = [
    "run", "--rm", "-i", "--name", name, "--label", `${MOCK_LABEL}=${new Date().toISOString()}`, ...(run ? ["--label", `${MOCK_LABEL}.run=${run}`] : []),
    ...lockdown(mounts, [entry]),
    "-e", `HA_MOCKUP_MAX_S=${maxS}`,
    "--entrypoint", "/usr/local/bin/ha-mockup",
  ];
  return { name, mounts, args, cmd: ["render-batch", JSON.stringify(batch)] };
}

/** Start a planned mock container: `docker run` attached, stdout a stream of JSON lines. */
export function spawnMock(plan: MockPlan, image: string) {
  return Bun.spawn(["docker", ...plan.args, image, ...plan.cmd], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: dockerEnv() });
}

/** Containers of `mock` runs still present (any state); `name` narrows to one, `run` to those of one HA_MOCKUP_RUN_ID. */
export function mockContainers(name?: string, run?: string): string[] {
  const r = docker(["ps", "-a", "--filter", `label=${MOCK_LABEL}`, ...(name ? ["--filter", `name=^/${name}$`] : []), ...(run ? ["--filter", `label=${MOCK_LABEL}.run=${run}`] : []), "--format", "{{.Names}}"]);
  if (!r.ok) throw new MockupError(`docker ps failed: ${r.err.slice(0, 200)}`);
  return r.out.split("\n").filter(Boolean);
}

/** Start the planned container (replacing any of ours), by image ID. */
export function startUp(plan: Plan): { name: string; image: string; mounts: Mount[] } {
  const image = imageId() ?? buildImage();
  removeLeftovers();
  let r = docker([...plan.args, image]);
  // Docker Desktop's file sharing can lag a moment behind a folder just created on the host: try again briefly
  for (let i = 0; i < 10 && !r.ok && /bind source path does not exist/.test(r.err); i++) { Bun.sleepSync(300); r = docker([...plan.args, image]); }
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
