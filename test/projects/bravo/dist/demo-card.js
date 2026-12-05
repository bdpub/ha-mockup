// A small demo card for ha-mockup's example and tests: a title, one row per entity (icon, name, formatted state),
// an optional history list (callWS) and a details <dialog>. Plain custom element, shadow DOM, no dependencies.
class DemoCard extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: "open" }); }
  setConfig(c) { if (!c || !Array.isArray(c.entities)) throw new Error("demo-card: add entities"); this.config = c; }
  set hass(h) {
    this._hass = h;
    const c = this.config, dark = !!(h.themes && h.themes.darkMode);
    this.classList.toggle("dark", dark);
    const row = (e) => { const s = h.states[e.entity]; return `<button class="row" data-id="${e.entity}"><ha-icon icon="${e.icon || "mdi:information-outline"}"></ha-icon><span class="n">${e.name || e.entity}</span><span class="v">${s ? h.formatEntityState(s) : "unavailable"}</span></button>`; };
    this.shadowRoot.innerHTML = `<style>
      :host { display: block; } .card { background: var(--card-background-color); border-radius: 12px; padding: 12px 16px; color: var(--primary-text-color); }
      h2 { margin: 0 0 8px; font-size: 20px; font-weight: 600; } .row { display: flex; gap: 12px; align-items: center; width: 100%; min-height: 44px; border: 0; background: none; color: inherit; font: inherit; text-align: left; padding: 0; }
      .n { flex: 1; } .v { color: var(--secondary-text-color); } ha-icon { color: var(--state-icon-color); }
      ol { margin: 8px 0 0; padding-left: 20px; color: var(--secondary-text-color); } dialog { border: 0; border-radius: 12px 12px 0 0; }
    </style><div class="card"><h2>${c.title || "Demo"}</h2>${c.entities.map(row).join("")}<ol id="hist"></ol></div><dialog></dialog>`;
    this.shadowRoot.querySelectorAll(".row").forEach((b) => b.addEventListener("click", () => {
      const d = this.shadowRoot.querySelector("dialog"); d.textContent = `Details: ${b.dataset.id}`; d.showModal();
    }));
    if (c.history && h.callWS) h.callWS({ type: "history/history_during_period", entity_ids: [c.history] }).then((r) => {
      this.shadowRoot.getElementById("hist").innerHTML = (r[c.history] || []).map((x) => `<li>${new Date(x.lc * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}: ${x.s}</li>`).join("");
    });
  }
}
customElements.define("demo-card", DemoCard);
