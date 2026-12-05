// One render: scenario × variants × themes of a project → a side-by-side sheet (and cells), in memory. Shared by the
// MCP server and the CLI. Nothing here writes to stdout or exits the process; errors are MockupErrors.
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Browser, MockupError, type Served, type Shot } from "./chrome";
import { type Config, allowedRoots, realUnder, safeName, within } from "./config";
import { iconNames, icons } from "./icons";
import { pngSize } from "./png";
import { release, reserve, touchActivity } from "./procs";

export { MockupError };
const HERE = join(dirname(import.meta.path), "..");
const PAD = 16, GAP = 16, CAP = 44, SCALE = 2;
export const LIMITS = { variants: 8, timeoutS: 120, side: 8000, pngBytes: 5 * 1024 * 1024 };

type Json = Record<string, unknown>;
/** Text that came from a project, cut and stripped before it goes into any output. */
export const clean = (s: unknown, n = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").slice(0, n);

/** A file inside `dir` named `name + ext`, whose real path is still inside `dir` (no symlink escapes). */
function fileIn(dir: string | undefined, name: string, ext: string): string | undefined {
  if (!dir) return undefined;
  const p = join(dir, name + ext);
  if (!existsSync(p)) return undefined;
  const r = realpathSync(p);
  if (!within(r, realpathSync(dir))) throw new MockupError(`refused: ${name}${ext} leads outside its folder`);
  return r;
}

function scenarioDirs(c: Config, fixtures?: string) { return [...(fixtures ? [fixtures] : []), c.scenarios]; }

export function loadScenario(c: Config, name: string, fixtures?: string, seen: string[] = []): { file: string; data: Json } {
  safeName(name, "scenario");
  if (seen.length > 8) throw new MockupError(`scenario ${name}: "extends" nests too deep`);
  // a private scenario may extend the project's one of the same name: files already in the chain are skipped
  const file = scenarioDirs(c, fixtures).map((d) => fileIn(d, name, ".json")).find((f) => f && !seen.includes(f));
  if (!file) throw new MockupError(seen.length ? `scenario "${name}" (extended) not found or loops` : `no scenario "${name}"`);
  let data: Json;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { throw new MockupError(`scenario "${name}" is not valid JSON`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new MockupError(`scenario "${name}" must be a JSON object`);
  if (typeof data.extends === "string") {
    const base = loadScenario(c, data.extends, fixtures, [...seen, file]).data;
    data = { ...base, ...data, config: { ...(base.config as Json), ...(data.config as Json) } };
    delete data.extends;
  }
  return { file, data };
}

export interface Variant { name: string; label: string; css?: string; script?: string; config?: Json; flags?: Json; files: string[]; notes: string[] }
/** <name>.css, <name>.json ({label, config, flags, css}); <name>.js only from the project's own variants folder. */
export function loadVariant(c: Config, name: string, fixtures?: string): Variant {
  safeName(name, "variant");
  const fx = fixtures ? join(fixtures, "variants") : undefined;
  const v: Variant = { name, label: name === "today" ? "Today" : name, files: [], notes: [] };
  const pick = (ext: string) => fileIn(fx, name, ext) ?? fileIn(c.variants, name, ext);
  const json = pick(".json"), css = pick(".css"), js = fileIn(c.variants, name, ".js");
  if (fx && fileIn(fx, name, ".js")) v.notes.push(`ignored ${name}.js in the fixtures folder (scripts only from the project)`);
  if (!json && !css && !js) {
    if (name === "today") return v;
    throw new MockupError(`no variant "${name}"`);
  }
  if (json) {
    let j: Json;
    try { j = JSON.parse(readFileSync(json, "utf8")); } catch { throw new MockupError(`variant "${name}" is not valid JSON`); }
    Object.assign(v, { label: clean(j.label ?? name, 80), config: j.config, flags: j.flags, css: typeof j.css === "string" ? j.css : undefined });
    v.files.push(json);
  }
  if (css) {
    const t = readFileSync(css, "utf8");
    v.css = [v.css, t].filter(Boolean).join("\n");
    const first = /^\s*\/\*\s*([^\n*]+)/.exec(t); // the first comment line names it
    if (!json && first) v.label = clean(first[1].trim(), 80);
    v.files.push(css);
  }
  if (js) { v.script = readFileSync(js, "utf8"); v.files.push(js); }
  return v;
}

export interface ListItem { name: string; description: string }
const names = (d: string | undefined, exts: RegExp) =>
  d && existsSync(d) ? [...new Set(readdirSync(d).filter((f) => exts.test(f)).map((f) => f.replace(exts, "")))].filter((n) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(n)).sort() : [];
export function list(c: Config, fixtures?: string): { scenarios: ListItem[]; variants: ListItem[] } {
  if (fixtures) fixtures = realUnder(fixtures, allowedRoots(), "fixtures folder");
  const scen = [...new Set([...names(fixtures, /\.json$/), ...names(c.scenarios, /\.json$/)])].map((n) => {
    let d = "";
    try { d = clean(loadScenario(c, n, fixtures).data.about, 160); } catch { d = "(unreadable)"; }
    return { name: n, description: d };
  });
  const vars = [...new Set([...names(fixtures && join(fixtures, "variants"), /\.(json|css)$/), ...names(c.variants, /\.(json|css|js)$/)])].map((n) => {
    let d = "";
    try { d = loadVariant(c, n, fixtures).label; } catch { d = "(unreadable)"; }
    return { name: n, description: d };
  });
  return { scenarios: scen, variants: [{ name: "today", description: "the card as built" }, ...vars.filter((v) => v.name !== "today")] };
}

// ---------- the page ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
interface Cell { variant: string; theme: string; x: number; y: number }
function sheetHtml(variants: Variant[], themes: string[], w: number, h: number, scenario: string) {
  const cells: Cell[] = [];
  // theme-major: all light cells, then all dark ones, so the variants of one theme sit next to each other
  for (const theme of themes) for (const v of variants) cells.push({ variant: v.name, theme, x: PAD + cells.length * (w + GAP), y: PAD + CAP });
  const width = PAD * 2 + cells.length * w + (cells.length - 1) * GAP;
  const height = PAD * 2 + CAP + h;
  const figs = cells.map((c, i) => {
    const v = variants.find((x) => x.name === c.variant)!;
    return `<figure class="${c.theme}" style="left:${c.x}px"><figcaption><b>${esc(v.label)}</b> <span>· ${c.theme}</span></figcaption><iframe src="/harness.html?v=${variants.indexOf(v)}&amp;theme=${c.theme}&amp;cell=${i}" style="height:${h}px" title="${esc(v.label + ", " + c.theme)}"></iframe></figure>`;
  });
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(scenario)} mockup</title><style>
  html, body { margin: 0; } body { width: ${width}px; height: ${height}px; position: relative; overflow: hidden; background: #8a8f94;
    font: 600 17px/24px -apple-system, system-ui, BlinkMacSystemFont, sans-serif; }
  figure { position: absolute; top: ${PAD}px; margin: 0; width: ${w}px; }
  figcaption { height: ${CAP}px; box-sizing: border-box; padding: 10px 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  figure.light figcaption { background: #fff; color: #212121; } figure.dark figcaption { background: #000; color: #e1e1e1; }
  figcaption span { font-weight: 400; color: #727272; } figure.dark figcaption span { color: #9b9b9b; }
  iframe { display: block; width: ${w}px; border: 0; }
</style></head><body>
${figs.join("\n")}
</body></html>`;
  return { html, cells, width, height };
}

// ---------- render ----------

export interface RenderRequest { scenario: string; variants?: string[]; themes?: string[]; cells?: boolean; fixtures?: string; height?: number; timeoutS?: number; scale?: number; texts?: boolean }
export interface RenderResult {
  sheet: Buffer; sheetSize: { width: number; height: number }; fullSize: { width: number; height: number };
  cells: { variant: string; theme: string; png: Buffer }[];
  variants: { name: string; label: string }[]; notes: string[]; blocked: number; notReady: number;
  ms: { prepare: number; chrome: number; total: number }; texts?: string[]; blockedOrigins?: string[];
}

const mutex = new Map<string, Promise<unknown>>();
/** Run `f` for `project` after any render of the same project in this process, and with the cross-process claim held. */
async function exclusive<T>(project: string, timeoutS: number, f: () => Promise<T>): Promise<T> {
  const prev = mutex.get(project) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((ok) => (done = ok));
  mutex.set(project, prev.then(() => mine));
  await prev.catch(() => {});
  try {
    const t0 = Date.now();
    while (!reserve(project)) {
      if (Date.now() - t0 > timeoutS * 1000) throw new MockupError("another render of this project is still running");
      await Bun.sleep(200);
    }
    try { return await f(); } finally { release(project); }
  } finally {
    done();
  }
}

/** The bundle, the harness, the data: everything the page may load, keyed by path on the one origin. */
function files(c: Config, req: RenderRequest, scenario: Json, variants: Variant[], sheet: string, iconsUsed: Record<string, string>): Map<string, Served> {
  const js = "text/javascript; charset=utf-8";
  const m = new Map<string, Served>();
  m.set("/sheet.html", { body: sheet, type: "text/html; charset=utf-8" });
  m.set("/harness.html", { body: readFileSync(join(HERE, "harness", "harness.html")), type: "text/html; charset=utf-8" });
  m.set("/harness.js", { body: readFileSync(join(HERE, "harness", "harness.js")), type: js });
  m.set("/bundle.js", { body: readFileSync(c.bundle), type: js });
  c.hooks.forEach((h, i) => m.set(`/hooks/${i}.js`, { body: readFileSync(h), type: js }));
  const data = { element: c.element, module: c.module, hooks: c.hooks.map((_, i) => `/hooks/${i}.js`), width: c.width, pin_dialogs: c.pin_dialogs,
    icons: iconsUsed, scenario, variants: variants.map(({ files: _f, notes: _n, ...v }) => v) };
  // JSON inside a script: escape "<" so no string in the data can close the script element
  m.set("/run.js", { body: `window.MOCK = ${JSON.stringify(data).replace(/</g, "\\u003c")};\n`, type: js });
  return m;
}

/** Render with `browser` (kept warm by the caller; a fresh browser context per render inside). */
export async function render(c: Config, req: RenderRequest, browser: () => Promise<Browser>): Promise<RenderResult> {
  touchActivity();
  const t0 = performance.now();
  const variantsN = req.variants?.length ? req.variants : ["today"];
  if (variantsN.length > LIMITS.variants) throw new MockupError(`at most ${LIMITS.variants} variants`);
  if (new Set(variantsN).size !== variantsN.length) throw new MockupError("a variant is listed twice");
  const themes = req.themes?.length ? req.themes : ["light", "dark"];
  for (const t of themes) if (t !== "light" && t !== "dark") throw new MockupError("themes are light and dark");
  if (new Set(themes).size !== themes.length) throw new MockupError("a theme is listed twice");
  const timeoutS = Math.min(LIMITS.timeoutS, Math.max(5, req.timeoutS ?? 60));
  if (req.fixtures) req = { ...req, fixtures: realUnder(req.fixtures, allowedRoots(), "fixtures folder") };
  const sc = loadScenario(c, req.scenario, req.fixtures);
  const variants = variantsN.map((n) => loadVariant(c, n, req.fixtures));
  const hRaw = req.height ?? (typeof sc.data.height === "number" ? sc.data.height : c.height);
  const h = Math.round(Math.min(4000, Math.max(200, hRaw)));
  const page = sheetHtml(variants, themes, c.width, h, req.scenario);
  if (page.width * SCALE > LIMITS.side || page.height * SCALE > LIMITS.side) throw new MockupError(`the sheet would exceed ${LIMITS.side} px; use fewer variants or themes, or a smaller height`);
  if (!existsSync(c.bundle)) throw new MockupError("the bundle is missing (build the card first)");
  const bundleText = readFileSync(c.bundle, "utf8");
  const ic = icons(iconNames(bundleText, JSON.stringify(sc.data), ...variants.map((v) => `${v.css ?? ""}${v.script ?? ""}${JSON.stringify(v.config ?? {})}`)), c.icons);
  const notes = [...variants.flatMap((v) => v.notes), ...(ic.missing.length ? [`icons not available, shown blank: ${ic.missing.slice(0, 20).join(", ")}`] : [])];
  const served = files(c, req, sc.data, variants, page.html, ic.icons);
  const prepare = performance.now() - t0;

  // scale: 2× by default; smaller to fit an image limit (the caller picks it)
  const scale = Math.min(1, Math.max(0.1, req.scale ?? 1));
  const shots: Shot[] = [{ x: 0, y: 0, width: page.width, height: page.height, scale }];
  if (req.cells) for (const cell of page.cells) shots.push({ x: cell.x, y: cell.y, width: c.width, height: h, scale: 1 });

  const t1 = performance.now();
  const r = await exclusive(c.root, timeoutS, async () => (await browser()).render(served, "/sheet.html", page.width, page.height, shots, timeoutS, req.texts));
  const chrome = performance.now() - t1;
  const [sheet, ...cellPngs] = r.shots;
  for (const p of r.shots) if (p.length > LIMITS.pngBytes) throw new MockupError(`an image is over ${LIMITS.pngBytes / 1048576} MB; pass a smaller scale or fewer cells`);
  if (r.notReady) notes.push(`${r.notReady} cell(s) did not finish drawing in time`);
  return {
    sheet, sheetSize: pngSize(sheet), fullSize: { width: page.width * SCALE, height: page.height * SCALE },
    cells: page.cells.map((cell, i) => ({ variant: cell.variant, theme: cell.theme, png: cellPngs[i] })).filter((x) => x.png),
    variants: variants.map((v) => ({ name: v.name, label: v.label })), notes, blocked: r.blocked, notReady: r.notReady,
    ms: { prepare, chrome, total: performance.now() - t0 }, texts: r.texts, blockedOrigins: r.blockedOrigins,
  };
}

/**
 * A warm browser for this process: started on first use, restarted after a crash, every 50 renders and every hour.
 * `project` only labels the process group.
 */
export function warmBrowser() {
  let b: Browser | undefined, started = 0, renders = 0;
  const get = async () => {
    if (b && (b.dead || renders >= 50 || Date.now() - started > 3600_000)) { await b.close(); b = undefined; }
    if (!b) { b = await Browser.launch("warm"); started = Date.now(); renders = 0; }
    renders++;
    return b;
  };
  return { get, close: async () => { if (b) await b.close(); b = undefined; }, killNow: () => { b?.killNow(); b = undefined; }, get pid() { return b?.pid; } };
}
