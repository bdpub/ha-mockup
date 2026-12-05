// Test only: what a previous render left behind (localStorage, a service worker), then try to leave something.
const out = document.createElement("pre");
out.id = "storage";
document.body.appendChild(out);
const seen = localStorage.getItem("probe") || "none";
return navigator.serviceWorker.getRegistrations().then((r) => {
  out.textContent = `seen-storage=${seen} seen-sw=${r.length}`;
  localStorage.setItem("probe", "left-by-previous");
  return navigator.serviceWorker.register("/sw.js").then(() => (out.textContent += " sw-registered"), () => (out.textContent += " sw-refused"));
});
