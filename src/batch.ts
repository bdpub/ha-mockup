// `ha-mockup mock`: several scenarios in one go, with one Chromium for all of them (a fresh browser context per
// render). Shared by the one-shot container (render-batch) and local mode. Nothing here writes to stdout.
import type { Browser } from "./chrome";
import { type Config, safeName } from "./config";
import { MockupError, type RenderResult, render } from "./core";

export interface Job { scenario: string; variants?: string[] }
export interface Batch { jobs: Job[]; themes?: string[]; cells?: boolean; height?: number; timeoutS?: number; fixtures?: string }
export const MAX_JOBS = 64;

/** "home" or "home:today,compact" (that scenario's own variants; otherwise `variants` for all). */
export function parseJobs(args: string[], variants?: string[]): Job[] {
  if (!args.length) throw new MockupError("name at least one scenario (or pass --all)");
  if (args.length > MAX_JOBS) throw new MockupError(`at most ${MAX_JOBS} scenarios in one run`);
  return args.map((a) => {
    const [s, v, ...rest] = a.split(":");
    if (rest.length) throw new MockupError(`not a scenario: ${JSON.stringify(a.slice(0, 80))} (write name or name:variant,variant)`);
    const own = v === undefined ? undefined : v.split(",").map((x) => x.trim()).filter(Boolean);
    for (const n of own ?? []) safeName(n, "variant");
    return { scenario: safeName(s, "scenario"), variants: own?.length ? own : variants };
  });
}

/** A batch as it arrives from the host (render-batch's argument): only names and small numbers get through. */
export function checkBatch(x: unknown): Batch {
  const b = x as Batch;
  if (!b || typeof b !== "object" || !Array.isArray(b.jobs) || !b.jobs.length || b.jobs.length > MAX_JOBS) throw new MockupError("bad batch");
  const names = (v: unknown, what: string) => (v === undefined ? undefined : Array.isArray(v) ? v.map((n) => safeName(String(n), what)) : (() => { throw new MockupError("bad batch"); })());
  const num = (v: unknown) => (v === undefined ? undefined : typeof v === "number" && Number.isFinite(v) ? v : (() => { throw new MockupError("bad batch"); })());
  return {
    jobs: b.jobs.map((j) => ({ scenario: safeName(String(j?.scenario), "scenario"), variants: names(j?.variants, "variant") })),
    themes: names(b.themes, "theme"), cells: b.cells === true, height: num(b.height), timeoutS: num(b.timeoutS),
  };
}

export type JobResult = { job: Job; result: RenderResult; error?: undefined } | { job: Job; error: string; result?: undefined };

/** Render every job in order with one browser; a failed job is reported and the rest go on. */
export async function renderBatch(c: Config, b: Batch, browser: () => Promise<Browser>, each: (r: JobResult) => void | Promise<void>) {
  for (const job of b.jobs) {
    let r: JobResult;
    try {
      r = { job, result: await render(c, { scenario: job.scenario, variants: job.variants, themes: b.themes, cells: b.cells, height: b.height, timeoutS: b.timeoutS, fixtures: b.fixtures }, browser) };
    } catch (e) {
      if (!(e instanceof MockupError)) throw e;
      r = { job, error: e.message };
    }
    await each(r);
  }
}
