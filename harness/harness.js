// The fake Home Assistant around one card: states, user, formatEntityState, history and other websocket calls,
// subscriptions, light/dark, a frozen clock, and a design variant (CSS / config / flags / script) laid over the
// card's real bundle. Scenario format: README "Scenarios". Everything is served from memory by src/chrome.ts.
/* global window, document, location, customElements, CSSStyleSheet, MutationObserver, HTMLElement */
(function () {
  const q = new URLSearchParams(location.search);
  const attr = (s) => String(s).replace(/"/g, "%22");
  // run.js (served from memory, like everything here) sets window.MOCK = {element, module, hooks, width, icons, scenario, variants}
  document.write(`<script src="/run.js"><\/script>`);

  const hooks = [];
  const shown = (msg) => {
    const w = document.getElementById("wrap");
    if (w) w.insertAdjacentHTML("afterbegin", `<div class="err"></div>`), w.firstChild.textContent = "ha-mockup: " + msg;
    else window.addEventListener("DOMContentLoaded", () => shown(msg));
  };
  window.addEventListener("error", (e) => shown(e.message + (e.filename ? ` (${e.filename.split("/").pop()}:${e.lineno})` : "")));

  // <ha-icon icon="mdi:x">: the icons this render needs (run.js); a missing one stays blank and is reported
  if (!customElements.get("ha-icon")) customElements.define("ha-icon", class extends HTMLElement {
    static get observedAttributes() { return ["icon"]; }
    connectedCallback() { this.draw(); }
    attributeChangedCallback() { this.draw(); }
    draw() {
      const n = (this.getAttribute("icon") || "").replace(/^mdi:/, "");
      this.style.cssText = "display:inline-block;width:var(--mdc-icon-size,24px);height:var(--mdc-icon-size,24px);fill:currentColor;vertical-align:middle;flex:none";
      const svg = ((window.MOCK || {}).icons || {})[n];
      if (!svg && n) console.warn("ha-mockup: missing icon mdi:" + n);
      this.innerHTML = (svg || "").replace("<svg", '<svg width="100%" height="100%" style="display:block"');
    }
  });

  /** "@HH:MM[:SS]" → epoch seconds on the scenario's day; "@-1d HH:MM" days before; "@iso …" an ISO string; "@ms …" milliseconds. */
  function times(x, day) {
    if (Array.isArray(x)) return x.map((v) => times(v, day));
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, times(v, day)]));
    if (typeof x !== "string" || x[0] !== "@") return x;
    const m = /^@(iso |ms )?(?:-(\d+)d )?(\d{1,2}):(\d\d)(?::(\d\d))?$/.exec(x);
    if (!m) return x;
    const d = new Date(day);
    d.setDate(d.getDate() - Number(m[2] || 0));
    d.setHours(Number(m[3]), Number(m[4]), Number(m[5] || 0), 0);
    return m[1] === "iso " ? d.toISOString() : m[1] === "ms " ? d.getTime() : d.getTime() / 1000;
  }

  /** Freeze the clock at the scenario's "now", so every render of a scenario is the same. */
  function freeze(now) {
    const Real = Date;
    class MockDate extends Real {
      constructor(...a) { super(...(a.length ? a : [now])); }
      static now() { return now; }
    }
    window.Date = MockDate;
  }

  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  /** A state: 690 | "on" | {state, unit, attributes, last_changed, …}. */
  function state(v, at) {
    const iso = at ? new Date(at).toISOString() : new Date().toISOString();
    if (v && typeof v === "object" && "state" in v) {
      const { state: s, unit, attributes = {}, ...rest } = v;
      return { state: String(s), attributes: { ...attributes, ...(unit ? { unit_of_measurement: unit } : {}) }, last_changed: iso, last_updated: iso, ...rest };
    }
    return { state: String(v), attributes: {}, last_changed: iso, last_updated: iso };
  }

  let M, day;
  /** In <head>: freeze the clock, then load the consumer's hooks and the card's bundle (in that order). */
  function load() {
    M = window.MOCK;
    if (!M) return;
    day = new Date(M.scenario.now || Date.now()).getTime();
    freeze(day);
    for (const h of M.hooks || []) document.write(`<script src="${attr(h)}"><\/script>`);
    document.write(`<script${M.module ? ' type="module"' : ""} src="/bundle.js"><\/script>`);
  }

  async function start() {
    const fail = (m) => { shown(m); document.body.dataset.ready = "1"; };
    if (!M) { document.body.dataset.ready = "1"; return fail("no run data"); }
    document.body.style.width = (M.width || 390) + "px";
    const v = M.variants[Number(q.get("v") || 0)] || { name: "today" };
    const dark = q.get("theme") === "dark";
    if (dark) document.body.classList.add("dark");
    const sc = times(M.scenario, day);
    document.getElementById("title").textContent = sc.title || "";
    if (sc.url) history.replaceState(null, "", location.pathname + location.search + "&" + String(sc.url).replace(/^\?/, ""));

    // states; logs (entries JSON-encoded into a text helper's state) and history → the recorder's history
    const states = {};
    for (const [id, s] of Object.entries(sc.states || {})) states[id] = state(s);
    const hist = {};
    const add = (id, rows) => {
      hist[id] = rows;
      const last = rows[rows.length - 1];
      if (last && !(sc.states || {})[id]) states[id] = { ...state({ state: last.s, attributes: last.a || {} }, last.lc * 1000) };
    };
    for (const [id, rows] of Object.entries(sc.logs || {})) add(id, rows.map((e) => ({ s: JSON.stringify(e), lc: e.at })));
    for (const [id, rows] of Object.entries(sc.history || {})) add(id, rows.map((r) => ({ s: String(r.state), ...(r.attributes ? { a: r.attributes } : {}), lc: r.at })));

    const config = JSON.parse(JSON.stringify(sc.config || {}));
    const fmt = (s) => {
      const u = s && s.attributes && s.attributes.unit_of_measurement;
      return s ? (u ? `${s.state} ${u}` : s.state) : "";
    };
    const subs = sc.subscriptions || {};
    const ws = sc.ws || {};
    const hass = {
      states,
      user: { id: "mockup", name: sc.user || "Sam", is_admin: true, is_owner: true },
      themes: { darkMode: dark, default_theme: "default", themes: {} },
      selectedTheme: { theme: "default", dark },
      language: "en",
      locale: { language: "en", number_format: "language", time_format: "language" },
      config: { unit_system: { temperature: "°F", length: "mi", mass: "lb", volume: "gal", pressure: "inHg", wind_speed: "mph" }, time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, version: "2026.12.0", components: [] },
      entities: {}, devices: {}, areas: {},
      localize: (key) => key,
      formatEntityState: fmt,
      formatEntityAttributeValue: (s, a) => String((s && s.attributes && s.attributes[a]) ?? ""),
      formatEntityAttributeName: (_s, a) => a,
      callService: async (domain, service, data) => { (window.MOCK_CALLS ||= []).push({ domain, service, data }); },
      callWS: async (msg) => {
        if (msg.type === "history/history_during_period")
          return Object.fromEntries((msg.entity_ids || Object.keys(hist)).map((id) => [id, hist[id] || []]));
        if (msg.type in ws) return ws[msg.type];
        throw new Error(`ha-mockup: no "ws" response for ${msg.type} in the scenario`);
      },
      connection: {
        subscribeMessage: async (cb, msg) => {
          if (msg && msg.type in subs) setTimeout(() => cb(subs[msg.type]), 10);
          return () => {};
        },
        subscribeEvents: async () => () => {},
      },
      ...(sc.hass || {}),
    };

    // the consumer's hooks (shorthands of its own): (ctx) → may change states, config or hass
    const ctx = { scenario: sc, states, config, hass, state, slug, variant: v, dark };
    for (const h of hooks) {
      try { h(ctx); } catch (e) { return fail("hook: " + (e && e.message ? e.message : e)); }
    }
    Object.assign(config, v.config || {});
    window.MOCK_FLAGS = v.flags || {};

    const tag = M.element;
    try {
      await Promise.race([customElements.whenDefined(tag), new Promise((_, no) => setTimeout(() => no(new Error(`the bundle did not define <${tag}>`)), 2000))]);
    } catch (e) { return fail(e.message); }
    const card = document.createElement(tag);
    card.id = "card";
    for (const [k, val] of Object.entries(window.MOCK_FLAGS)) card.dataset[k] = String(val);
    card.dataset.variant = v.name;
    document.getElementById("wrap").appendChild(card);

    // variant CSS: adopted by the card's shadow root (kept across re-renders, after the card's own styles)
    const css = () => {
      if (!v.css) return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(v.css);
      if (card.shadowRoot) card.shadowRoot.adoptedStyleSheets = [...card.shadowRoot.adoptedStyleSheets, sheet];
      else document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    };
    try {
      if (card.setConfig) card.setConfig(config);
      card.hass = hass;
    } catch (e) { return fail(e && e.message ? e.message : String(e)); }
    css();
    const root = card.shadowRoot || card;
    // native <dialog> sheets pinned to the bottom of the phone, as on iOS
    if (M.pin_dialogs !== false) new MutationObserver(() => {
      const d = root.querySelector("dialog");
      if (d && !d.dataset.pinned) { d.dataset.pinned = "1"; d.style.cssText += `;inset:auto auto 0 0;width:${M.width || 390}px;max-width:${M.width || 390}px;margin:0`; }
    }).observe(root, { childList: true, subtree: true });

    // after the card has drawn (history and subscriptions are async): open something, then the variant's script
    setTimeout(() => {
      for (const sel of [].concat(sc.open || [])) {
        const t = root.querySelector(sel) || document.querySelector(sel);
        if (t) t.click(); else console.warn("ha-mockup: nothing matches open: " + sel);
      }
      // a variant script may return a promise: the cell is ready when it settles (at most 10 s)
      let done = Promise.resolve();
      if (v.script) {
        try { done = Promise.resolve(new Function("root", "card", "flags", "hass", v.script)(root, card, window.MOCK_FLAGS, hass)); }
        catch (e) { shown("variant script " + v.name + ": " + e); }
      }
      Promise.race([done.catch((e) => shown("variant script " + v.name + ": " + e)), new Promise((ok) => setTimeout(ok, 10000))])
        .then(() => { document.body.dataset.ready = "1"; });
    }, sc.settle_ms || 300);
  }

  window.MOCK_HARNESS = { load, start, hooks: { push: (f) => hooks.push(f) } };
})();
