#!/usr/bin/env bun
// ha-mockup: mockups of Home Assistant custom cards. Host commands (mock, up, down, status, render, list, mcp,
// fetch-icons) and the container's own (watchdog, inside-status, render-json, render-batch). README "Usage".
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Config, CONFIG_NAME, allowedRoots, checkOut, configIn, loadConfig, safeName, writableUnder, tmpRoot } from "../src/config";
import { MockupError, list, render, warmBrowser, type RenderResult } from "../src/core";
import { STATE, sockets, stateDir, teardown, verify } from "../src/procs";

const USAGE = `ha-mockup — side-by-side mockups of a Home Assistant custom card (light/dark × design variants)

One command (nothing to start or stop first; nothing left running after):
  ha-mockup mock <scenario>[:variant,…] … [--all] [--project PATH] [--fixtures DIR] [render options]
                                  one sheet per scenario, rendered in a one-shot container (locked down like the one
                                  below) with one Chromium for all of them; it exits when done and the run checks that
                                  it is gone. --local: this machine's Chrome instead. --all: every scenario.
                                  --build runs the config's "build" command on the host first.

Long-lived container (for the MCP server; one per user, locked down, no network, no port):
  ha-mockup up --project PATH [--name NAME] [--fixtures DIR] [--out DIR] [--project NAME=PATH …]
                                  start it with these projects mounted read-only (replaces a running one)
       options: --idle SECONDS (default 7200) --max SECONDS (default 43200) --rebuild --dry-run (print the mounts only)
  ha-mockup status                running? since when, last use, sessions; verifies no published port
  ha-mockup down                  stop and remove it
  ha-mockup mcp                   the MCP server over stdio, in the container (docker exec -i …)
  ha-mockup render <scenario> [--project NAME] [options]
                                  render in the container; PNGs are written on the host (--out, else the project's "out")
  ha-mockup list [--project NAME]

Local (this machine's Chrome, sandbox on; for fast iteration):
  ha-mockup render <scenario> --local [--project PATH] [options]
  ha-mockup list --local [--project PATH]
  ha-mockup mcp --local --project NAME=PATH [--fixtures NAME=DIR]
  ha-mockup teardown              kill anything of ha-mockup left on this machine, then verify
  ha-mockup fetch-icons [--project PATH]   add icons the card uses but ha-mockup lacks to the project's "icons" file (network)

render options:
  --variants a,b,c   design variants; "today" = the card as built (default)
  --themes light,dark
  --cells            also one PNG per cell
  --height PX        cell height in CSS px
  --out DIR          where the PNGs go
  --build            run the config's "build" command first (local only; the container never builds)
  --timeout S        stop the render after S seconds (default 60, at most 120)
paths: ha-mockup reads only inside HA_MOCKUP_ALLOWED_ROOTS (":"-separated) or HA_DEV_ROOT when set, otherwise only
inside the git repo that holds the current folder; never /, the home folder or above, or hidden (dot) folders.
--fixtures and --out take DIR (one project) or NAME=DIR. environment: CHROME (local browser)`;

function die(msg: string, code = 2): never {
  console.error(msg);
  process.exit(code);
}

interface Opts { [k: string]: string | string[] | boolean | undefined }
function parse(argv: string[], flags: string[], values: string[], multi: string[] = []): { pos: string[]; o: Opts } {
  const o: Opts = {}, pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "-h" || x === "--help") { console.log(USAGE); process.exit(0); }
    if (x.startsWith("--")) {
      const k = x.slice(2);
      if (flags.includes(k)) o[k] = true;
      else if (values.includes(k) || multi.includes(k)) {
        const v = argv[++i];
        if (v === undefined || v.startsWith("--")) die(`${x} needs a value`);
        if (multi.includes(k)) (o[k] = [...((o[k] as string[]) ?? []), v]);
        else o[k] = v;
      } else die(`unknown option ${x}\n\n${USAGE}`);
    } else pos.push(x);
  }
  return { pos, o };
}
const csv = (v: unknown) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const sec = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

/** Write a render's PNGs; prints what it wrote. */
function writeOut(r: RenderResult, dir: string, scenario: string, variants: string[]) {
  mkdirSync(dir, { recursive: true });
  const base = scenario + (variants.join(",") === "today" || !variants.length ? "" : "-" + variants.join("-"));
  const files = [join(dir, `${base}.png`)];
  writeFileSync(files[0], r.sheet);
  for (const c of r.cells) { const f = join(dir, `${scenario}-${c.variant}-${c.theme}.png`); writeFileSync(f, c.png); files.push(f); }
  return files;
}

function printResult(r: RenderResult, files: string[], extra: string[] = []) {
  for (const v of r.variants) console.log(`variant  ${v.name}: ${v.label}`);
  console.log(`sheet    ${r.sheetSize.width}×${r.sheetSize.height} px`);
  for (const f of files) console.log(`wrote    ${f}`);
  for (const n of r.notes) console.log(`note     ${n}`);
  if (r.blocked) console.log(`blocked  ${r.blocked} request(s) the page tried to make`);
  for (const l of extra) console.log(l);
  console.log(`timing   prepare ${sec(r.ms.prepare)} · chrome ${sec(r.ms.chrome)} · total ${sec(r.ms.total)}`);
}

async function renderLocal(argv: string[]) {
  const { pos, o } = parse(argv, ["local", "cells", "build", "texts"], ["project", "variants", "themes", "height", "out", "timeout", "fixtures"]);
  if (pos.length !== 1) die(USAGE);
  const c = loadConfig(o.project as string | undefined);
  if (o.build) {
    if (!c.build) die(`no "build" command in ${c.file}`);
    const b = Bun.spawnSync(["sh", "-c", c.build], { cwd: c.root, stdout: "inherit", stderr: "inherit" });
    if (b.exitCode !== 0) die("build failed", 1);
  }
  const variants = csv(o.variants) ?? ["today"];
  const fixtures = (o.fixtures as string | undefined) ?? c.fixtures;
  const browser = warmBrowser();
  const stop = () => { browser.killNow(); console.error("\ninterrupted: Chrome stopped"); process.exit(130); };
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, stop);
  try {
    const r = await render(c, { scenario: pos[0], variants, themes: csv(o.themes), cells: !!o.cells, height: o.height ? Number(o.height) : undefined, timeoutS: o.timeout ? Number(o.timeout) : undefined, fixtures: fixtures ? resolve(fixtures) : undefined, texts: !!o.texts }, browser.get);
    await browser.close();
    const out = checkOut(writableUnder(checkOut(resolve((o.out as string | undefined) ?? c.out), c), [...allowedRoots(), tmpRoot()], "output folder"), c);
    const files = writeOut(r, out, pos[0], variants);
    const v = verify();
    printResult(r, files, v.lines);
    if (o.texts) console.log("texts " + JSON.stringify({ texts: r.texts, blocked: r.blockedOrigins }));
    if (!v.ok) process.exit(1);
  } finally {
    await browser.close();
  }
}

/** Inside the container: render and print one JSON line (PNGs as base64) for the host CLI to write. */
async function renderJson(argv: string[]) {
  const { pos, o } = parse(argv, ["cells", "texts"], ["project", "variants", "themes", "height", "timeout"]);
  const { projectsFromEnv } = await import("../src/mcp");
  const ps = projectsFromEnv();
  const p = o.project ? ps.find((x) => x.name === safeName(o.project as string, "project")) : ps.length === 1 ? ps[0] : undefined;
  if (!p) die(o.project ? `no project named ${o.project}` : `pass --project (one of: ${ps.map((x) => x.name).join(", ")})`);
  const browser = warmBrowser();
  try {
    const c = loadConfig(p.config);
    const r = await render(c, { scenario: pos[0], variants: csv(o.variants), themes: csv(o.themes), cells: !!o.cells, height: o.height ? Number(o.height) : undefined, timeoutS: o.timeout ? Number(o.timeout) : undefined, fixtures: p.fixtures, texts: !!o.texts }, browser.get);
    await browser.close();
    const s = sockets();
    process.stdout.write(JSON.stringify({ ...r, sheet: r.sheet.toString("base64"), cells: r.cells.map((x) => ({ ...x, png: x.png.toString("base64") })), out: c.out, loads: { scenarios: c.scenarios, variants: c.variants, bundle: c.bundle, hooks: c.hooks, icons: c.icons }, sockets: s.count }) + "\n");
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: e instanceof MockupError ? e.message : String(e) }) + "\n");
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

/** Inside the one-shot container of `mock`: render the batch, one JSON line per scenario (PNGs as base64), then a last line with the checks. */
async function renderBatchJson(argv: string[]) {
  const { checkBatch, renderBatch } = await import("../src/batch");
  const { projectsFromEnv } = await import("../src/mcp");
  const { ps } = await import("../src/procs");
  const line = (x: object) => process.stdout.write(JSON.stringify(x) + "\n");
  const browser = warmBrowser();
  const stop = (why: string) => { browser.killNow(); line({ error: why }); process.exit(1); };
  // the host went away (stdin closed), or the hard limit: stop at once
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => stop("stdin closed"));
  setTimeout(() => stop("time limit reached"), Number(process.env.HA_MOCKUP_MAX_S || 600) * 1000).unref();
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => stop(s));
  try {
    const [p] = projectsFromEnv();
    if (!p) throw new MockupError("no project");
    const b = { ...checkBatch(JSON.parse(argv[0] ?? "null")), fixtures: p.fixtures };
    const c = loadConfig(p.config);
    await renderBatch(c, b, browser.get, (r) => {
      if (r.error !== undefined) return void line({ scenario: r.job.scenario, error: r.error });
      const x = r.result;
      line({ scenario: r.job.scenario, asked: r.job.variants ?? ["today"], ...x, sheet: x.sheet.toString("base64"), cells: x.cells.map((y) => ({ ...y, png: y.png.toString("base64") })) });
    });
    await browser.close();
    line({ done: true, sockets: sockets().count, chromes: ps().filter((q) => /chrom/i.test(q.command)).length });
  } catch (e) {
    line({ error: e instanceof MockupError ? e.message : String(e) });
    process.exitCode = 1;
  } finally {
    await browser.close();
    process.exit();
  }
}

/** `ha-mockup mock`: one command, several scenarios, one Chromium; a one-shot container by default, or --local. */
async function mock(argv: string[]) {
  const { parseJobs } = await import("../src/batch");
  const { o, pos } = parse(argv, ["local", "cells", "build", "all"], ["project", "variants", "themes", "height", "out", "timeout", "fixtures"]);
  const t0 = performance.now();
  const c = loadConfig(o.project as string | undefined);
  const fixtures = (o.fixtures as string | undefined) ?? c.fixtures;
  if (o.all && pos.length) die("mock: name scenarios or pass --all, not both");
  const variants = csv(o.variants);
  const jobs = parseJobs(o.all ? list(c, fixtures).scenarios.map((s) => s.name) : pos, variants);
  const batch = { jobs, themes: csv(o.themes), cells: !!o.cells, height: o.height ? Number(o.height) : undefined, timeoutS: o.timeout ? Number(o.timeout) : undefined };
  if (o.build) {
    if (!c.build) die(`no "build" command in ${c.file}`);
    const b = Bun.spawnSync(["sh", "-c", c.build], { cwd: c.root, stdout: "inherit", stderr: "inherit" });
    if (b.exitCode !== 0) die("build failed", 1);
  }
  const out = checkOut(writableUnder(checkOut(resolve((o.out as string | undefined) ?? c.out), c), [...allowedRoots(), tmpRoot()], "output folder"), c);
  let failed = 0;
  const wrote = (scenario: string, asked: string[] | undefined, r: RenderResult) => {
    const files = writeOut(r, out, scenario, asked ?? ["today"]);
    const notes = [...r.notes, ...(r.blocked ? [`blocked ${r.blocked} request(s)`] : [])];
    console.log(`${scenario.padEnd(24)} ${sec(r.ms.total).padStart(7)}  ${files[0]}${files.length > 1 ? ` (+${files.length - 1} cells)` : ""}${notes.length ? "\n" + notes.map((n) => `  note: ${n}`).join("\n") : ""}`);
  };
  const failure = (scenario: string, error: string) => { failed++; console.log(`${scenario.padEnd(24)}  FAILED: ${error}`); };

  if (o.local) {
    const { renderBatch } = await import("../src/batch");
    const browser = warmBrowser();
    const stop = () => { browser.killNow(); console.error("\ninterrupted: Chrome stopped"); process.exit(130); };
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, stop);
    try {
      await renderBatch(c, { ...batch, fixtures: fixtures ? resolve(fixtures) : undefined }, browser.get, (r) => (r.error !== undefined ? failure(r.job.scenario, r.error) : wrote(r.job.scenario, r.job.variants, r.result)));
    } finally {
      await browser.close();
    }
    const v = verify();
    for (const l of v.lines) console.log(l);
    console.log(`total    ${sec(performance.now() - t0)} for ${jobs.length} scenario(s), this machine's Chrome`);
    process.exit(failed || !v.ok ? 1 : 0);
  }

  const d = await import("../src/docker");
  const maxS = Math.min(1800, jobs.length * Math.min(120, Math.max(5, batch.timeoutS ?? 60)) + 60);
  const plan = d.planMock({ name: "project", path: c.file, fixtures }, batch, maxS);
  const image = d.imageId() ?? (console.error("building the image (once per version of ha-mockup)…"), d.buildImage());
  const child = d.spawnMock(plan, image);
  console.error(`container ${plan.name} (one-shot)`);
  // Ctrl-C, or the terminal closing: remove the container at once (it would also stop on its own when its stdin closes)
  const kill = (sig: string) => { d.docker(["rm", "-f", plan.name]); console.error(`\n${sig}: container ${plan.name} removed`); process.exit(130); };
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => kill(s));
  let last: any, buf = "";
  const handle = (l: string) => {
    if (!l.trim()) return;
    let j: any;
    try { j = JSON.parse(l); } catch { return failure("?", "unreadable output from the container"); }
    if (j.done || (j.error && !j.scenario)) { last = j; return; }
    if (j.error) return failure(j.scenario, j.error);
    wrote(j.scenario, j.asked, { ...j, sheet: Buffer.from(j.sheet, "base64"), cells: j.cells.map((x: any) => ({ ...x, png: Buffer.from(x.png, "base64") })) });
  };
  const dec = new TextDecoder();
  for await (const chunk of child.stdout) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  handle(buf);
  child.stdin.end();
  const code = await child.exited;
  const err = (await new Response(child.stderr).text()).trim();
  // teardown, verified: the container is gone (docker run --rm returns after removing it), nothing inside had a socket
  // open, no Chromium was left in it, and nothing of ha-mockup listens on this machine
  const left = d.mockContainers(plan.name);
  if (left.length) d.docker(["rm", "-f", plan.name]);
  const checks = [
    left.length ? `NOT CLEAN: container ${plan.name} was still there (now removed)` : `verified: container ${plan.name} is gone`,
    last?.done ? (last.sockets === 0 ? "verified: no network socket was open in the container" : `NOT CLEAN: ${last.sockets} socket(s) open in the container`) : `FAILED: ${last?.error ?? (err.split("\n").slice(-3).join(" ") || `docker exited with ${code}`)}`,
    ...(last?.done ? [last.chromes === 0 ? "verified: no Chromium left in the container when it stopped" : `NOT CLEAN: ${last.chromes} Chromium process(es) left`] : []),
  ];
  const v = verify();
  for (const l of [...checks, ...v.lines]) console.log(l);
  console.log(`total    ${sec(performance.now() - t0)} for ${jobs.length} scenario(s), one-shot container`);
  const clean = !left.length && last?.done && last.sockets === 0 && last.chromes === 0 && v.ok;
  process.exit(failed || !clean ? 1 : 0);
}

async function renderDocker(argv: string[]) {
  const { docker, execArgs, running } = await import("../src/docker");
  const { pos, o } = parse(argv, ["cells", "texts"], ["project", "variants", "themes", "height", "out", "timeout"]);
  if (pos.length !== 1) die(USAGE);
  if (!running().running) die("ha-mockup: the container is not running; run: ha-mockup up --project PATH", 1);
  const t0 = performance.now();
  const args = ["render-json", pos[0], ...["project", "variants", "themes", "height", "timeout"].flatMap((k) => (o[k] ? [`--${k}`, String(o[k])] : [])), ...(o.cells ? ["--cells"] : []), ...(o.texts ? ["--texts"] : [])];
  const r = docker(execArgs(["ha-mockup", ...args]));
  let j: any;
  try { j = JSON.parse(r.out.split("\n").pop()!); } catch { die(`render failed: ${r.err.slice(-500)}`, 1); }
  if (j.error) die(`ha-mockup: ${j.error}`, 1);
  const res: RenderResult = { ...j, sheet: Buffer.from(j.sheet, "base64"), cells: j.cells.map((x: any) => ({ ...x, png: Buffer.from(x.png, "base64") })) };
  const loads = j.loads as Config;
  const out = checkOut(writableUnder(checkOut(resolve((o.out as string | undefined) ?? j.out), loads), [...allowedRoots(), tmpRoot()], "output folder"), loads);
  const files = writeOut(res, out, pos[0], csv(o.variants) ?? ["today"]);
  printResult(res, files, [j.sockets === 0 ? "verified: no network socket open in the container" : `NOT CLEAN: ${j.sockets} network socket(s) open in the container`, `round trip ${sec(performance.now() - t0)} (docker exec + render)`]);
  if (o.texts) console.log("texts " + JSON.stringify({ texts: res.texts, blocked: res.blockedOrigins }));
  if (j.sockets !== 0) process.exit(1);
}

/** The container's main process: exits after HA_MOCKUP_IDLE_S without a tool call, or HA_MOCKUP_MAX_S in all (--rm then removes the container); reaps renders of clients that went away. */
async function watchdog() {
  const idle = Number(process.env.HA_MOCKUP_IDLE_S || 7200) * 1000, max = Number(process.env.HA_MOCKUP_MAX_S || 43200) * 1000;
  const start = Date.now();
  if (process.env.HOME) mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
  stateDir();
  const activity = join(STATE, "activity");
  writeFileSync(activity, "");
  console.error(`ha-mockup watchdog: idle stop after ${idle / 1000} s, hard stop after ${max / 1000} s`);
  const tick = Math.min(30_000, Math.max(1000, idle / 4));
  for (;;) {
    await Bun.sleep(tick);
    await teardown(true).catch(() => {}); // only what clients that are gone left behind
    const last = existsSync(activity) ? statSync(activity).mtimeMs : start;
    if (Date.now() - last > idle) { console.error("ha-mockup watchdog: idle, stopping"); process.exit(0); }
    if (Date.now() - start > max) { console.error("ha-mockup watchdog: hard limit reached, stopping"); process.exit(0); }
  }
}

function insideStatus() {
  const { ps } = require("../src/procs") as typeof import("../src/procs");
  const activity = join(STATE, "activity");
  const all = ps();
  console.log(JSON.stringify({
    lastUse: existsSync(activity) ? new Date(statSync(activity).mtimeMs).toISOString() : undefined,
    sessions: all.filter((p) => /ha-mockup-mcp|ha-mockup\.ts mcp/.test(p.command)).length,
    chromes: all.filter((p) => /chrom/i.test(p.command) && p.command.includes("--user-data-dir=")).length,
    sockets: sockets().count,
  }));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const local = rest.includes("--local");
  const inContainer = process.env.HA_MOCKUP_IN_CONTAINER === "1";
  switch (cmd) {
    case undefined: case "-h": case "--help": console.log(USAGE); return;
    case "watchdog": return watchdog();
    case "inside-status": return insideStatus();
    case "render-json": return renderJson(rest);
    case "render-batch": return inContainer ? renderBatchJson(rest) : die("render-batch runs in the container; use: ha-mockup mock");
    case "mock": return mock(rest);
    case "mcp": {
      const { serve, projectsFromEnv } = await import("../src/mcp");
      if (inContainer) return serve(projectsFromEnv());
      if (!local) die(`ha-mockup mcp runs in the container: docker exec -i ${(await import("../src/docker")).containerName()} ha-mockup-mcp  (or add --local)`);
      const { o } = parse(rest, ["local"], [], ["project", "fixtures"]);
      const fx = new Map(((o.fixtures as string[]) ?? []).map((s) => s.split("=") as [string, string]));
      const projects = ((o.project as string[]) ?? []).map((s) => {
        const [name, path] = s.includes("=") ? (s.split("=") as [string, string]) : ["project", s];
        safeName(name, "project");
        return { name, config: existsSync(path) && statSync(path).isDirectory() ? (configIn(resolve(path)) ?? join(resolve(path), CONFIG_NAME)) : resolve(path), fixtures: fx.get(name) ? resolve(fx.get(name)!) : undefined };
      });
      return serve(projects);
    }
    case "render": return local || inContainer ? renderLocal(rest) : renderDocker(rest);
    case "list": {
      if (local || inContainer) {
        const { o } = parse(rest, ["local"], ["project", "fixtures"]);
        const c: Config = loadConfig(o.project as string | undefined);
        console.log(JSON.stringify(list(c, (o.fixtures as string | undefined) ?? c.fixtures), null, 1));
        return;
      }
      const { docker, execArgs, running } = await import("../src/docker");
      if (!running().running) die("ha-mockup: the container is not running; run: ha-mockup up --project PATH", 1);
      const { o } = parse(rest, [], ["project"]);
      const req = [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ha-mockup-cli", version: "0" } } }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_scenarios", arguments: o.project ? { project: o.project } : {} } })].join("\n") + "\n";
      const r = docker(execArgs(["ha-mockup-mcp"]), { input: req });
      const line = r.out.split("\n").map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).find((m) => m?.id === 2);
      console.log(line?.result?.content?.[0]?.text ?? r.err);
      return;
    }
    case "teardown": {
      const c = await teardown(false);
      console.log(c.lines.join("\n"));
      process.exit(c.ok ? 0 : 1);
    }
    case "fetch-icons": {
      const { o } = parse(rest, [], ["project"]);
      const c = loadConfig(o.project as string | undefined);
      if (!c.icons) die(`add "icons": "mock/icons.json" to ${c.file} first`);
      const { iconNames, icons, fetchIcons } = await import("../src/icons");
      const texts = [readFileSync(c.bundle, "utf8")];
      const missing = icons(iconNames(...texts), c.icons).missing;
      const r = await fetchIcons(missing, c.icons);
      console.log(`added ${r.added.length}: ${r.added.join(", ") || "-"}${r.failed.length ? `; not found: ${r.failed.join(", ")}` : ""}`);
      return;
    }
    case "up": {
      const d = await import("../src/docker");
      const { o } = parse(rest, ["rebuild", "dry-run"], ["idle", "max", "name"], ["project", "fixtures", "out"]);
      const paths = (o.project as string[]) ?? [];
      // --fixtures and --out: DIR for a single project, or NAME=DIR for one of several
      const per = (k: string) => {
        const m = new Map<string, string>();
        for (const v of (o[k] as string[]) ?? []) {
          const named = /^([a-z0-9][a-z0-9_-]{0,63})=(.+)$/.exec(v);
          if (named) m.set(named[1], named[2]);
          else if (paths.length === 1) m.set("", v);
          else die(`--${k}: with several projects, write NAME=DIR`);
        }
        return m;
      };
      const fx = per("fixtures"), outs = per("out");
      if (paths.length !== 1 && o.name) die("--name applies to a single --project; for several, use --project NAME=PATH");
      const projects = paths.map((s) => {
        const [name, path] = s.includes("=") ? (s.split("=", 2) as [string, string]) : [(o.name as string) ?? d.basename(resolve(s)).toLowerCase().replace(/[^a-z0-9_-]/g, "-"), s];
        return { name, path, fixtures: fx.get(name) ?? fx.get(""), out: outs.get(name) ?? outs.get("") };
      });
      const plan = d.planUp(projects, { idleS: Number(o.idle ?? 7200), maxS: Number(o.max ?? 43200) });
      console.log(`mounts for ${plan.name} (each at the same path inside):`);
      for (const m of plan.mounts) console.log(`  ${m.src} → ${m.src} (${m.readonly ? "ro" : "rw"})`);
      if (o["dry-run"]) { console.log("dry run: nothing started"); return; }
      if (o.rebuild) d.buildImage(false);
      const t0 = performance.now();
      const r = d.startUp(plan);
      console.log(`started ${r.name} (image ${r.image.slice(0, 19)}…) in ${sec(performance.now() - t0)}`);
      console.log(`MCP: docker exec -i ${r.name} ha-mockup-mcp`);
      return;
    }
    case "down": {
      const d = await import("../src/docker");
      const gone = d.down();
      console.log(gone.length ? `removed ${gone.join(", ")}` : "nothing running");
      return;
    }
    case "status": {
      const d = await import("../src/docker");
      const s = d.status();
      console.log(JSON.stringify(s, null, 1));
      if (s.running && (s.publishedPorts !== 0 || s.network !== "none")) die("NOT CLEAN: the container publishes a port or has a network", 1);
      return;
    }
    default: die(`unknown command ${cmd}\n\n${USAGE}`);
  }
}

main().catch((e) => {
  console.error(e instanceof MockupError ? `ha-mockup: ${e.message}` : e);
  process.exit(1);
});
