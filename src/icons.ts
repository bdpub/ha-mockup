// Material Design Icons for <ha-icon>: only those a render needs (mdi:<name> in the bundle, the scenario and the
// variants), from the set shipped here (icons/mdi.json) and the project's own file ("icons" in its config). Renders
// never use the network; `ha-mockup --fetch-icons` (on the host, on request) adds missing ones to the project's file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const MDI_VERSION = "7.4.47";
const BASE = join(dirname(import.meta.path), "..", "icons", "mdi.json");

const read = (f?: string): Record<string, string> => {
  try { return f && existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}; } catch { return {}; }
};
const SVG = /^<svg [^<>]*viewBox="[0-9 .]+"[^<>]*>(<path d="[-0-9A-Za-z.,\s]+"\s*\/>)+<\/svg>$/;

export function iconNames(...texts: string[]): string[] {
  const s = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/mdi:([a-z0-9]+(?:-[a-z0-9]+)*)/g)) s.add(m[1]);
  return [...s].sort();
}

/** name → <svg> (only plain MDI path markup is accepted from the project's file); and the names not found. */
export function icons(names: string[], projectFile?: string): { icons: Record<string, string>; missing: string[] } {
  const base = read(BASE), extra = read(projectFile);
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const n of names) {
    const svg = base[n] ?? (typeof extra[n] === "string" && SVG.test(extra[n].trim()) ? extra[n].trim() : undefined);
    if (svg) out[n] = svg; else missing.push(n);
  }
  return { icons: out, missing };
}

/** Fetch `names` from @mdi/svg on jsDelivr into `file` (the project's icons file). Host only, on request. */
export async function fetchIcons(names: string[], file: string): Promise<{ added: string[]; failed: string[] }> {
  const have = read(file);
  const added: string[] = [], failed: string[] = [];
  for (const n of names) {
    if (have[n] || read(BASE)[n]) continue;
    try {
      const r = await fetch(`https://cdn.jsdelivr.net/npm/@mdi/svg@${MDI_VERSION}/svg/${n}.svg`, { signal: AbortSignal.timeout(8000) });
      const t = (await r.text()).trim();
      if (!r.ok || !SVG.test(t)) throw new Error();
      have[n] = t;
      added.push(n);
    } catch {
      failed.push(n);
    }
  }
  if (added.length) writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(have).sort()), null, 1) + "\n");
  return { added, failed };
}
