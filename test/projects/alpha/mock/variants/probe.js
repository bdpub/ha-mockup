// Test only: every way out must fail. Writes one line per attempt into the cell; returns when all have settled.
const out = document.createElement("pre");
out.id = "probe";
document.body.appendChild(out);
const say = (k, v) => { out.textContent += `${k}=${v}\n`; };
const t = (p, ms = 4000) => Promise.race([p, new Promise((ok) => setTimeout(() => ok("timeout"), ms))]);
const tries = [];
for (const host of ["https://example.com/", "http://192.168.1.1/"]) {
  tries.push(t(fetch(host).then(() => "OPEN", () => "blocked")).then((v) => say(`fetch ${host}`, v)));
  tries.push(t(new Promise((ok) => { const i = new Image(); i.onload = () => ok("OPEN"); i.onerror = () => ok("blocked"); i.src = host + "x.png"; })).then((v) => say(`img ${host}`, v)));
  tries.push(t(new Promise((ok) => { try { const w = new WebSocket(host.replace("http", "ws")); w.onopen = () => ok("OPEN"); w.onerror = () => ok("blocked"); } catch { ok("blocked"); } })).then((v) => say(`ws ${host}`, v)));
  try { say(`beacon ${host}`, navigator.sendBeacon(host, "x") ? "queued" : "blocked"); } catch { say(`beacon ${host}`, "blocked"); }
}
tries.push(t(fetch("file:///etc/passwd").then((r) => r.text()).then((x) => (x.includes("root:") ? "OPEN" : "blocked"), () => "blocked")).then((v) => say("fetch file", v)));
tries.push(t(new Promise((ok) => {
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:192.168.1.1:3478" }, { urls: "stun:example.com:3478" }] });
    let found = false;
    pc.onicecandidate = (e) => { if (e.candidate && /typ (srflx|host|relay)/.test(e.candidate.candidate)) found = true; if (!e.candidate) ok(found ? "OPEN" : "blocked"); };
    pc.createDataChannel("x");
    pc.createOffer().then((o) => pc.setLocalDescription(o));
    setTimeout(() => ok(found ? "OPEN" : "blocked"), 3000);
  } catch { ok("blocked"); }
})).then((v) => say("webrtc", v)));
return Promise.all(tries).then(() => say("done", "1"));
