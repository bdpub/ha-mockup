// Headless Chrome driven over the DevTools protocol through --remote-debugging-pipe (fds 3 and 4: no port, no
// socket). One browser per process, kept warm between renders; each render gets a fresh browser context (no cache,
// storage or service worker carries over), and every request in it is answered from memory or failed.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { PROFILE_PREFIX, killGroup, killGroupNow, killProfile, ps, stateDir, track, untrackGroup } from "./procs";

export class MockupError extends Error {}

/** One origin for everything we serve; ".invalid" never resolves (and the resolver rules fail every lookup anyway). */
export const ORIGIN = "https://mockup.invalid";
export interface Served { body: Uint8Array | string; type: string }

function findChrome(): string {
  const c = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];
  for (const p of c) if (p && existsSync(p)) return p;
  for (const n of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    const r = spawnSync("sh", ["-c", `command -v ${n}`], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  throw new MockupError("no Chrome or Chromium found (set CHROME=/path/to/chrome)");
}

/** Hardening, added last so nothing overrides it. Chrome's own network is the second wall (the first: Fetch below; in Docker, --network none). */
const HARDENING = [
  "--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
  "--disable-sync", "--disable-background-networking", "--disable-component-update", "--disable-default-apps",
  "--disable-breakpad", "--disable-crash-reporter", "--disable-domain-reliability", "--disable-client-side-phishing-detection",
  "--disable-features=OptimizationHints,MediaRouter,Translate,AutofillServerCommunication,NetworkTimeServiceQuerying,DnsOverHttps",
  "--dns-prefetch-disable", "--no-pings", "--metrics-recording-only", "--use-mock-keychain", "--password-store=basic",
  "--disk-cache-size=1", "--media-cache-size=1", "--mute-audio", "--disable-gpu", "--hide-scrollbars", "--lang=en-US",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND",
];
const REFUSED_FLAG = /^--(remote-debugging-port|remote-debugging-address|proxy|disable-web-security|no-sandbox|user-data-dir|allow-file-access|host-resolver|load-extension)/;

export interface Shot { x: number; y: number; width: number; height: number; scale: number }
export interface PageResult { shots: Buffer[]; blocked: number; notReady: number; texts?: string[]; blockedOrigins?: string[] }

/** `p`, or a MockupError after `ms` (the timer never keeps the process alive afterwards). */
function within<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: Timer;
  return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new MockupError(msg)), ms); })]).finally(() => clearTimeout(t));
}

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string };

/** Live browsers of this process (for exit handlers). */
const live = new Set<Browser>();
process.on("exit", () => { for (const b of live) b.killNow(); });

export class Browser {
  private id = 0;
  private waiting = new Map<number, { ok: (r: any) => void; no: (e: Error) => void }>();
  private handlers = new Set<(m: Msg) => void>();
  private stderr = "";
  dead = false;
  private constructor(private child: ChildProcess, readonly profile: string, private out: Writable) {}

  /** Start Chrome: own process group, own 0700 profile on tmp, no stdio but the CDP pipe (and stderr, kept in memory). */
  static async launch(project = "-"): Promise<Browser> {
    stateDir();
    const profile = mkdtempSync(PROFILE_PREFIX);
    const extra = (process.env.HA_MOCKUP_CHROME_FLAGS || "").split(" ").filter(Boolean);
    for (const f of extra) if (REFUSED_FLAG.test(f)) throw new MockupError(`refused Chrome flag in HA_MOCKUP_CHROME_FLAGS: ${f.slice(0, 40)}`);
    // inside the container only (non-root, all capabilities dropped, Docker's default seccomp): see README "Security"
    const sandbox = process.env.HA_MOCKUP_IN_CONTAINER === "1" ? ["--no-sandbox"] : [];
    const args = [...extra, `--user-data-dir=${profile}`, ...sandbox, ...HARDENING, "about:blank"];
    const child = spawn(findChrome(), args, { detached: true, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
    const b = new Browser(child, profile, child.stdio[3] as Writable);
    live.add(b);
    track(child.pid!, project);
    child.stderr!.on("data", (d) => { if (b.stderr.length < 20000) b.stderr += d; });
    child.on("exit", () => {
      b.dead = true;
      for (const w of b.waiting.values()) w.no(new MockupError("Chrome exited"));
      b.waiting.clear();
    });
    let buf = Buffer.alloc(0);
    (child.stdio[4] as Readable).on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      let i;
      while ((i = buf.indexOf(0)) >= 0) {
        let m: Msg;
        try { m = JSON.parse(buf.subarray(0, i).toString("utf8")); } catch { m = {}; }
        buf = buf.subarray(i + 1);
        if (m.id && b.waiting.has(m.id)) {
          const w = b.waiting.get(m.id)!;
          b.waiting.delete(m.id);
          if (m.error) w.no(new MockupError(`Chrome: ${String(m.error.message).slice(0, 200)}`)); else w.ok(m.result);
        } else if (m.method) for (const h of b.handlers) h(m);
      }
    });
    // every new target anywhere in the browser (pages, iframes, popups, workers) is attached paused, intercepted, then resumed
    b.handlers.add((m) => {
      if (m.method === "Target.detachedFromTarget") { for (const [t, s] of b.attached) if (s === m.params.sessionId) b.attached.delete(t); return; }
      if (m.method !== "Target.attachedToTarget") return;
      const s = m.params.sessionId;
      if (m.params.targetInfo?.targetId) b.attached.set(m.params.targetInfo.targetId, s);
      void b.intercept(s).catch(() => {}).then(() => b.send("Runtime.runIfWaitingForDebugger", {}, s)).catch(() => {});
    });
    try {
      await within(b.send("Browser.getVersion"), 30000, "Chrome did not start within 30 s");
      await b.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    } catch (e) {
      await b.close();
      throw e;
    }
    return b;
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    if (this.dead) return Promise.reject(new MockupError("Chrome is not running"));
    return new Promise((ok, no) => {
      const n = ++this.id;
      this.waiting.set(n, { ok, no });
      this.out.write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }

  /** Requests from a session: only `files` (on our origin, GET) are answered; everything else fails. */
  private routes = new Map<string, { files: Map<string, Served>; blocked: number; where: string[] }>(); // browserContextId → route
  private sessionContext = new Map<string, string>();
  private async intercept(sessionId: string) {
    await this.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId);
  }
  private onRequest = (m: Msg) => {
    if (m.method !== "Fetch.requestPaused") return;
    const { requestId, request } = m.params;
    const route = [...this.routes.values()][0]; // one render at a time per browser (the caller's mutex)
    let f: Served | undefined;
    let where = "?";
    try {
      const u = new URL(request.url);
      where = u.protocol === "file:" ? "file:" : u.origin;
      f = route && u.origin === ORIGIN && request.method === "GET" ? route.files.get(u.pathname) : undefined;
    } catch { /* not a URL we serve */ }
    if (f) {
      const body = Buffer.from(f.body as Uint8Array);
      void this.send("Fetch.fulfillRequest", { requestId, responseCode: 200, body: body.toString("base64"),
        responseHeaders: [{ name: "Content-Type", value: f.type }, { name: "Cache-Control", value: "no-store" }] }, m.sessionId).catch(() => {});
    } else {
      if (route) { route.blocked++; if (route.where.length < 100) route.where.push(where); }
      void this.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, m.sessionId).catch(() => {});
    }
  };

  /**
   * One render in a fresh browser context: open `path` at width × height CSS px (2×), wait until every cell is
   * ready, take the screenshots, dispose of the context.
   */
  async render(files: Map<string, Served>, path: string, width: number, height: number, shots: Shot[], timeoutS: number, wantTexts = false): Promise<PageResult> {
    this.handlers.add(this.onRequest);
    const route = { files, blocked: 0, where: [] as string[] };
    let ctx: string | undefined;
    let timer: Timer | undefined;
    const deadline = new Promise<never>((_, no) => { timer = setTimeout(() => no(new MockupError(`render took longer than ${timeoutS} s and was stopped`)), timeoutS * 1000); });
    try {
      return await Promise.race([deadline, (async () => {
        ({ browserContextId: ctx } = await this.send("Target.createBrowserContext", { disposeOnDetach: true }));
        this.routes.set(ctx!, route);
        const { targetId } = await this.send("Target.createTarget", { url: "about:blank", browserContextId: ctx });
        // the auto-attach above already attached (and intercepts) this target; find its session
        const sessionId = await this.sessionFor(targetId);
        await this.send("Page.enable", {}, sessionId);
        await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);
        await this.send("Emulation.setScrollbarsHidden", { hidden: true }, sessionId).catch(() => {});
        await this.send("Page.navigate", { url: ORIGIN + path }, sessionId);
        const wait = Math.max(1000, (timeoutS - 5) * 1000);
        const r = await this.send("Runtime.evaluate", { returnByValue: true, awaitPromise: true, expression: `new Promise((ok) => {
          const t0 = performance.now();
          const check = () => {
            const fs = [...document.querySelectorAll("iframe")];
            const left = fs.filter((f) => !(f.contentDocument && f.contentDocument.body && f.contentDocument.body.dataset.ready === "1")).length;
            if (document.readyState === "complete" && fs.length && !left) requestAnimationFrame(() => requestAnimationFrame(() => ok(0)));
            else if (performance.now() - t0 > ${wait}) ok(left || 1);
            else setTimeout(check, 50);
          };
          check();
        })` }, sessionId);
        const notReady = Number(r?.result?.value ?? 0);
        let texts: string[] | undefined;
        if (wantTexts) {
          const t = await this.send("Runtime.evaluate", { returnByValue: true, expression: `[...document.querySelectorAll("iframe")].map((f) => { const d = f.contentDocument; const c = d && d.getElementById("card"); return ((c && c.shadowRoot ? c.shadowRoot.textContent : "") + " " + (d ? d.body.innerText : "")).slice(0, 4000); })` }, sessionId);
          texts = t?.result?.value ?? [];
        }
        const pngs: Buffer[] = [];
        for (const s of shots) {
          const { data } = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, clip: s }, sessionId);
          pngs.push(Buffer.from(data, "base64"));
        }
        return { shots: pngs, blocked: route.blocked, notReady, texts, ...(wantTexts ? { blockedOrigins: route.where } : {}) };
      })()]);
    } finally {
      clearTimeout(timer);
      if (ctx) {
        this.routes.delete(ctx);
        await within(this.send("Target.disposeBrowserContext", { browserContextId: ctx }), 5000, "").catch(() => {});
      }
      this.handlers.delete(this.onRequest);
    }
  }

  private attached = new Map<string, string>(); // targetId → sessionId
  private sessionFor(targetId: string): Promise<string> {
    return new Promise((ok, no) => {
      if (this.attached.has(targetId)) return ok(this.attached.get(targetId)!);
      const t = setTimeout(() => { this.handlers.delete(h); no(new MockupError("Chrome did not attach the page")); }, 10000);
      const h = (m: Msg) => {
        if (m.method === "Target.attachedToTarget" && m.params.targetInfo?.targetId === targetId) {
          clearTimeout(t);
          this.handlers.delete(h);
          ok(m.params.sessionId);
        }
      };
      this.handlers.add(h);
    });
  }

  /** Stop Chrome: its whole process group, its crash handler, its profile. */
  async close() {
    live.delete(this);
    await killGroup(this.child.pid!);
    await killProfile(this.profile);
    rmSync(this.profile, { recursive: true, force: true });
    untrackGroup(this.child.pid!);
    this.dead = true;
  }
  /** The same, synchronously (exit handlers and signals). */
  killNow() {
    live.delete(this);
    killGroupNow(this.child.pid!);
    for (const p of ps()) if (p.command.includes(this.profile) && /chrom/i.test(p.command)) { try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ } }
    rmSync(this.profile, { recursive: true, force: true });
    untrackGroup(this.child.pid!);
    this.dead = true;
  }
  get pid() { return this.child.pid!; }
}
