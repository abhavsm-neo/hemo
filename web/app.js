import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { CONFIG } from "./config.js";

const sb = createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true },
});

// ------------------------------------------------------------------ state
const S = {
  session: null,
  device: null,
  agentBase: null,       // "" when served by the agent itself, else https://laptop.tailXXXX.ts.net
  servedByAgent: false,
  mode: "connecting",    // direct | cloud | offline
  live: null,
  liveAt: 0,
  history: [],
  spark: [],             // last 20 min of the readings that get a sparkline
  icons: new Map(),      // exe name (lower case) -> PNG data URL
  setup: null,
  tab: "home",
  prevTab: "home",
  appsView: "apps",
  appsSort: "mem",
  homeChart: "cpu",
  storage: null,
  treePath: [],
  rangeH: 24,
  pinCache: null,
  failures: 0,
  realtime: null,
  installEvt: null,
  powerDelay: 30,
  dlThen: "shutdown",
  timerMin: 60,
  timerThen: "shutdown",
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (name, cls = "") => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
const buzz = (p = 8) => { try { navigator.vibrate?.(p); } catch { /* not supported */ } };
const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

// ---------------------------------------------------------------- motion
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const NUMS = /\d+(?:\.\d+)?/g;
// Readings glide to their new value instead of jumping, when only the numbers in them changed.
function easeText(el, to, from = el.textContent) {
  cancelAnimationFrame(el._ease);
  const a = from.match(NUMS);
  if (from === to || !a || reduceMotion.matches || document.hidden || from.replace(NUMS, "#") !== to.replace(NUMS, "#")) {
    el.textContent = to;
    return;
  }
  el.textContent = from;
  let t0;
  const step = (now) => {
    t0 ??= now;
    const p = Math.min(1, (now - t0) / 500), k = 1 - (1 - p) ** 3;
    let i = 0;
    el.textContent = p === 1 ? to : to.replace(NUMS, (n) => {
      const start = Number(a[i++]);
      return (start + (Number(n) - start) * k).toFixed((n.split(".")[1] || "").length);
    });
    if (p < 1) el._ease = requestAnimationFrame(step);
  };
  el._ease = requestAnimationFrame(step);
}

// ---------------------------------------------------------------- format
const fmtBytes = (b, d = 1) => {
  if (b == null || isNaN(b)) return "–";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0; b = Number(b);
  while (Math.abs(b) >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i < 2 ? 0 : d)} ${u[i]}`;
};
const fmtRate = (b) => (b == null ? "–" : `${fmtBytes(b)}/s`);
const fmtPct = (v) => (v == null ? "–" : `${Math.round(v)}%`);
const fmtDur = (s) => {
  if (s == null) return "–";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return `${Math.round(s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const timeStr = (d) => new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const dayStr = (d) => new Date(d).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
const lvl = (v, warn, crit) => (v == null ? "" : v >= crit ? "crit" : v >= warn ? "warn" : "");
const driveName = (m) => String(m || "").replace("\\", "");

function toast(msg, kind = "") {
  const t = $("toast");
  t.innerHTML = `${icon(kind === "bad" ? "warn" : "check")}<span>${esc(msg)}</span>`;
  t.className = `toast ${kind}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 3500);
}

function show(screen) {
  for (const id of ["login", "setup", "app"]) $(id).classList.toggle("hidden", id !== screen);
}

// ---------------------------------------------------------------- sheets
// One bottom sheet, reused. Resolves with whatever the content passes to done().
function openSheet(render) {
  return new Promise((resolve) => {
    const d = $("sheet"), body = $("sheet-body");
    if (d.open) { d.onclose = null; d.close(); }
    let result = null;
    const done = (v) => { result = v; d.close(); };
    body.innerHTML = "";
    render(body, done);
    nav.sheetOpened();
    d.onclose = () => { nav.sheetClosed(); resolve(result); };
    d.onclick = (e) => { if (e.target === d) d.close(); };   // tap the dimmed area to dismiss
    d.showModal();
  });
}

// ------------------------------------------------------------ back button
// Every tab change and open sheet gets a history entry, so the phone's Back button
// closes the sheet, then walks back through tabs, and only leaves after a second press on Home.
const nav = {
  ignore: 0,
  sheetByPop: false,
  lastBack: 0,
  start() {
    history.replaceState({ hemo: "root" }, "");
    // Chrome lets Back skip entries added before you've touched the page, so add the
    // "press back again" guard on your first tap instead of at load.
    const guard = () => { if (history.state?.hemo === "root") history.pushState({ hemo: "tab", tab: S.tab }, ""); };
    document.addEventListener("pointerdown", guard, { once: true, capture: true });
    window.addEventListener("popstate", (e) => this.onPop(e));
  },
  pushTab(tab) { history.pushState({ hemo: "tab", tab }, ""); },
  sheetOpened() { history.pushState({ hemo: "sheet" }, ""); },
  sheetClosed() {
    if (this.sheetByPop) { this.sheetByPop = false; return; }
    if (history.state?.hemo === "sheet") { this.ignore++; history.back(); }
  },
  onPop(e) {
    if (this.ignore > 0) { this.ignore--; return; }
    const d = $("sheet");
    if (d.open) { this.sheetByPop = true; d.close(); return; }
    const st = e.state;
    if (st?.hemo === "tab") { go(st.tab, true); return; }
    if (st?.hemo === "root") {
      if (S.tab !== "home") { history.pushState({ hemo: "tab", tab: "home" }, ""); go("home", true); return; }
      if (Date.now() - this.lastBack < 2000) { history.back(); return; }   // second press: leave
      this.lastBack = Date.now();
      history.pushState({ hemo: "tab", tab: "home" }, "");
      toast("Press back again to exit");
    }
  },
};

function confirmSheet({ title, body = "", confirm = "Confirm", danger = false, rows = null }) {
  return openSheet((el, done) => {
    el.innerHTML = `<h2>${esc(title)}</h2>${body ? `<p class="muted">${esc(body)}</p>` : ""}
      ${rows ? `<dl class="kv">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd></div>`).join("")}</dl>` : ""}
      <div class="actions"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? "danger" : "primary"}" data-ok>${esc(confirm)}</button></div>`;
    el.querySelector("[data-x]").onclick = () => done(false);
    el.querySelector("[data-ok]").onclick = () => { buzz([12, 40, 12]); done(true); };
  });
}

// PIN pad sheet. Resolves with the PIN, or null if cancelled.
function pinSheet({ title, body = "", confirm = "Confirm", danger = true }) {
  if (S.pinCache && S.pinCache.until > Date.now()) {
    return confirmSheet({ title, body: body ? `${body} PIN remembered for a few minutes.` : "PIN remembered for a few minutes.", confirm, danger })
      .then((ok) => (ok ? S.pinCache.pin : null));
  }
  return openSheet((el, done) => {
    let pin = "";
    el.innerHTML = `<h2>${esc(title)}</h2>${body ? `<p class="muted">${esc(body)}</p>` : ""}
      <div class="pin-dots" id="pd">${"<i></i>".repeat(4)}</div>
      <div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button data-n="${n}">${n}</button>`).join("")}
        <button class="fn" data-x>Cancel</button><button data-n="0">0</button><button class="fn" data-del aria-label="Delete">${icon("del")}</button></div>
      <button class="btn ${danger ? "danger" : "primary"} block" data-ok disabled>${esc(confirm)}</button>`;
    const dots = el.querySelector("#pd"), ok = el.querySelector("[data-ok]");
    const draw = () => {
      const n = Math.max(4, pin.length);
      dots.innerHTML = Array.from({ length: n }, (_, i) => `<i class="${i < pin.length ? "on" : ""}"></i>`).join("");
      ok.disabled = pin.length < 4;
    };
    el.querySelectorAll("[data-n]").forEach((b) => (b.onclick = () => { if (pin.length < 8) { pin += b.dataset.n; buzz(); draw(); } }));
    el.querySelector("[data-del]").onclick = () => { pin = pin.slice(0, -1); buzz(); draw(); };
    el.querySelector("[data-x]").onclick = () => done(null);
    ok.onclick = () => { buzz([12, 40, 12]); done(pin); };
    // hardware keyboard works too
    el.onkeydown = (e) => {
      if (/^\d$/.test(e.key) && pin.length < 8) { pin += e.key; draw(); }
      else if (e.key === "Backspace") { pin = pin.slice(0, -1); draw(); }
      else if (e.key === "Enter" && pin.length >= 4) done(pin);
    };
    draw();
  });
}
pinSheet.shake = () => {
  const d = document.querySelector("#pd");
  if (d) { d.classList.remove("shake"); void d.offsetWidth; d.classList.add("shake"); }
};

// --------------------------------------------------------------- agent api
async function agent(path, opts = {}) {
  if (S.agentBase == null) throw new Error("no agent url");
  const token = S.session?.access_token;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || 6000);
  try {
    const res = await fetch(S.agentBase + path, {
      method: opts.method || "GET",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.detail || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ boot
async function boot() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); S.installEvt = e; renderInstall(); });
  window.addEventListener("appinstalled", () => { S.installEvt = null; renderInstall(); toast("Installed"); });
  S.servedByAgent = location.hostname.endsWith(".ts.net") || location.hostname === "127.0.0.1" || location.hostname === "localhost";
  S.agentBase = S.servedByAgent ? "" : null;

  const { data } = await sb.auth.getSession();
  S.session = data.session;
  sb.auth.onAuthStateChange((_e, session) => { S.session = session; });
  if (!S.session) return showLogin();
  await afterLogin();
}

// ----------------------------------------------------------------- login
let signUpMode = false;
function showLogin() {
  show("login");
  $("login-toggle").onclick = () => {
    signUpMode = !signUpMode;
    $("login-submit").textContent = signUpMode ? "Create account" : "Sign in";
    $("login-toggle").textContent = signUpMode ? "I have an account" : "Create an account";
    $("login-pass").autocomplete = signUpMode ? "new-password" : "current-password";
  };
  $("login-form").onsubmit = async (e) => {
    e.preventDefault();
    $("login-error").textContent = "";
    const email = $("login-email").value.trim(), password = $("login-pass").value;
    const { data, error } = signUpMode
      ? await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } })
      : await sb.auth.signInWithPassword({ email, password });
    if (error) return ($("login-error").textContent = error.message);
    if (signUpMode && !data.session) {
      $("login-error").textContent = "Check your email and tap the confirmation link, then sign in here.";
      return;
    }
    S.session = data.session;
    await afterLogin();
  };
}

async function afterLogin() {
  if (S.servedByAgent) {
    try { S.setup = await agent("/api/setup"); } catch { S.setup = null; }
    if (S.setup && (!S.setup.pin_set || !S.setup.paired)) return showSetup();
  }
  await loadDevice();
  if (!S.device) {
    show("setup");
    $("setup-error").textContent = S.servedByAgent
      ? "Couldn't find this laptop in your account."
      : `No laptop linked yet. Open ${CONFIG.defaultAgentUrl} on your phone (with Tailscale on) to set it up.`;
    return;
  }
  startApp();
}

async function loadDevice() {
  const { data, error } = await sb.from("devices").select("*").order("created_at");
  if (error) { toast(error.message, "bad"); return; }
  const want = S.setup?.device_id;
  S.device = (want && data.find((d) => d.id === want)) || data[0] || null;
  if (S.device && !S.servedByAgent) {
    const { data: st } = await sb.from("device_state").select("state").eq("device_id", S.device.id).maybeSingle();
    S.agentBase = st?.state?.agent_url || CONFIG.defaultAgentUrl;
  }
}

// ----------------------------------------------------------------- setup
function showSetup() {
  show("setup");
  const needPin = !S.setup.pin_set;
  $("setup-pin").classList.toggle("hidden", !needPin);
  $("setup-pair").classList.toggle("hidden", needPin || S.setup.paired);
  $("setup-pin-save").onclick = async () => {
    const a = $("setup-pin-1").value, b = $("setup-pin-2").value;
    if (a !== b) return ($("setup-error").textContent = "The PINs don't match");
    try {
      await agent("/api/setup/pin", { method: "POST", body: { pin: a } });
      S.setup.pin_set = true;
      $("setup-error").textContent = "";
      if (S.setup.paired) return afterLogin();
      showSetup();
    } catch (e) { $("setup-error").textContent = e.message; }
  };
  $("setup-pair-go").onclick = async () => {
    const name = $("setup-name").value.trim() || "Laptop";
    $("setup-pair-go").disabled = true;
    try {
      const { data, error } = await sb.rpc("create_device", { p_name: name });
      if (error) throw error;
      await agent("/api/pair", { method: "POST", body: { token: data.token, device_id: data.device_id, name } });
      S.setup = await agent("/api/setup");
      toast("Laptop linked");
      await afterLogin();
    } catch (e) {
      $("setup-error").textContent = e.message;
    } finally { $("setup-pair-go").disabled = false; }
  };
}

// ------------------------------------------------------------------- app
function startApp() {
  show("app");
  $("device-name").textContent = S.device.name;
  document.querySelectorAll("[data-goto]").forEach((b) => (b.onclick = () => go(b.dataset.goto)));
  $("open-settings").onclick = () => go("settings");
  $("back").onclick = () => history.back();
  wireHome();
  wireApps();
  wirePower();
  wireStorage();
  wireInsights();
  wireSettings();
  wirePullToRefresh();
  window.addEventListener("scroll", () => document.querySelector(".top").classList.toggle("scrolled", scrollY > 4), { passive: true });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
  renderInstall();
  nav.start();
  matchMedia("(min-width: 1024px)").addEventListener("change", () => refreshTab()); // phone ↔ desktop layout
  loadAcks().then(() => S.tab === "home" && renderHome());
  setInterval(() => { if (!document.hidden) loadAcks(); }, 120_000);
  loadHistory();
  poll();
  restoreIcons();
  setTimeout(loadIcons, 3000);
  setInterval(() => { if (!document.hidden) loadIcons(); }, 120_000);
  setInterval(poll, 2000);
  setInterval(renderConn, 5000);
  handleLaunchParams();
}

// Manifest shortcuts and notification taps open /?tab=…&do=…
function handleLaunchParams() {
  const p = new URLSearchParams(location.search);
  const tab = p.get("tab"), doit = p.get("do");
  if (tab && document.querySelector(`.tab[data-tab="${tab}"]`)) go(tab);
  history.replaceState(history.state, "", location.pathname);
  if (!doit) return;
  // give the first poll a moment so the action goes the fastest way
  setTimeout(() => {
    if (doit === "shutdown") powerAction("shutdown");
    if (doit === "downloads") armDownloads();
  }, 1200);
}

function go(tab, fromHistory = false) {
  const changed = tab !== S.tab;
  if (tab !== S.tab && S.tab !== "settings") S.prevTab = S.tab;
  if (!fromHistory && tab !== S.tab) nav.pushTab(tab);
  S.tab = tab;
  const swap = () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", t.dataset.tab !== S.tab));
    document.querySelectorAll(".tabbar button").forEach((b) => b.classList.toggle("on", b.dataset.goto === S.tab));
    $("back").classList.toggle("hidden", S.tab !== "settings");
    $("open-settings").classList.toggle("hidden", S.tab === "settings");
    window.scrollTo(0, 0);
    refreshTab();
  };
  if (changed && document.startViewTransition && !reduceMotion.matches) document.startViewTransition(swap);
  else swap();
}

function refreshTab() {
  const tab = S.tab;
  if (tab === "home") renderHome();
  if (tab === "apps") renderApps(true);
  if (tab === "storage") loadStorage();
  if (tab === "power") renderPower();
  if (tab === "insights") loadInsights();
  if (tab === "settings") renderSettings();
}

// ------------------------------------------------------- pull to refresh
function wirePullToRefresh() {
  const ptr = $("ptr");
  let y0 = null, dy = 0, busy = false;
  window.addEventListener("touchstart", (e) => {
    if (scrollY > 0 || busy || $("sheet").open) return;
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  window.addEventListener("touchmove", (e) => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    const p = Math.min(1, dy / 80);
    ptr.style.opacity = p;
    ptr.style.transform = `translateY(${Math.min(dy, 100) * 0.6 - 40}px) rotate(${p * 270}deg)`;
  }, { passive: true });
  window.addEventListener("touchend", async () => {
    if (y0 == null) return;
    y0 = null;
    if (dy < 80) { ptr.style.opacity = 0; ptr.style.transform = ""; return; }
    busy = true; buzz(10);
    ptr.classList.add("spin");
    ptr.style.transform = "translateY(20px)";
    S.failures = 0;
    await Promise.allSettled([poll(true), Promise.resolve(refreshTab())]);
    setTimeout(() => { ptr.classList.remove("spin"); ptr.style.opacity = 0; ptr.style.transform = ""; busy = false; }, 400);
  });
}

// ------------------------------------------------------------------ poll
let polling = false;
async function poll(force = false) {
  if ((document.hidden && !force) || polling) return;
  polling = true;
  try {
    const live = await agent("/api/live", { timeout: 4000 });
    S.live = live; S.liveAt = Date.now(); S.failures = 0;
    if (S.mode !== "direct") { S.mode = "direct"; stopRealtime(); loadHistory(); loadIcons(); }
    addSpark([sparkPoint(live)]);
    S.history.push({ ts: live.ts, cpu: live.cpu?.percent, ram: live.ram?.percent });
    const cutoff = Date.now() / 1000 - 1200;
    while (S.history.length && S.history[0].ts < cutoff) S.history.shift();
  } catch (e) {
    if (e.status === 401 || e.status === 403) toast(e.message, "bad");
    S.failures++;
    if (S.failures >= 2 && S.mode !== "cloud" && S.mode !== "offline") await enterCloudMode();
  } finally { polling = false; }
  renderConn();
  if (S.tab === "home") renderHome();
  if (S.tab === "power") renderPower();
  if (S.tab === "apps" && S.mode !== "direct") renderApps();
}

async function enterCloudMode() {
  const { data } = await sb.from("device_state").select("state, updated_at").eq("device_id", S.device.id).maybeSingle();
  if (data) applyCloudState(data);
  else S.mode = "offline";
  if (!S.realtime) {
    S.realtime = sb.channel(`state-${S.device.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "device_state", filter: `device_id=eq.${S.device.id}` },
        (p) => applyCloudState(p.new))
      .subscribe();
  }
  const { data: rows } = await sb.rpc("metrics_series", { p_device: S.device.id, p_hours: 1 });
  if (rows?.length) S.history = rows.map((r) => ({ ts: new Date(r.t).getTime() / 1000, cpu: r.cpu, ram: r.ram }));
  addSpark((rows || []).map((r) => ({ ts: new Date(r.t).getTime() / 1000, rx: r.net_rx, tx: r.net_tx, cpu_temp: r.cpu_temp })));
  loadIcons();
}

function applyCloudState(row) {
  S.live = row.state;
  S.liveAt = new Date(row.updated_at).getTime();
  S.mode = Date.now() - S.liveAt < 60_000 ? "cloud" : "offline";
  if (S.live?.ts) addSpark([sparkPoint(S.live)]);
  renderConn();
  if (S.tab === "home") renderHome();
}

function stopRealtime() {
  if (S.realtime) { sb.removeChannel(S.realtime); S.realtime = null; }
}

function renderConn() {
  if (S.mode === "cloud" && Date.now() - S.liveAt > 60_000) S.mode = "offline";
  const dot = document.querySelector("#status .dot"), txt = $("status-text"), note = $("conn-note");
  note.classList.add("hidden");
  if (S.mode === "direct") {
    dot.className = "dot good"; txt.textContent = "Live";
  } else if (S.mode === "cloud") {
    dot.className = "dot warn"; txt.textContent = `Via cloud · ${ago(S.liveAt)}`;
    note.textContent = "Can't reach the laptop directly, so this updates every 10 s through the cloud. Buttons still work. Turn on Tailscale on this phone for live data.";
    note.classList.remove("hidden");
  } else if (S.mode === "offline") {
    dot.className = "dot crit";
    txt.textContent = S.liveAt ? `Offline · ${ago(S.liveAt)}` : "Offline";
  } else {
    dot.className = "dot"; txt.textContent = "Connecting";
  }
}

// ----------------------------------------------------- sparklines and icons
const sparkPoint = (s) => ({ ts: s.ts, rx: s.net?.rx, tx: s.net?.tx, rd: s.disk_io?.read, wr: s.disk_io?.write,
  cpu_temp: s.temps?.cpu, gpu_temp: s.gpu?.temp });

function addSpark(points) {
  const byTime = new Map(S.spark.map((p) => [p.ts, p]));
  for (const p of points) byTime.set(p.ts, { ...byTime.get(p.ts), ...p });
  const all = [...byTime.values()].sort((a, b) => a.ts - b.ts);
  const cutoff = (all.at(-1)?.ts || 0) - 1200;
  S.spark = all.filter((p) => p.ts >= cutoff);
}

// A wordless trend beside a reading. Temperatures zoom to their own range (at least 10°), rates start at zero.
function sparkline(key) {
  const pts = S.spark.filter((p) => p[key] != null);
  if (pts.length < 2) return "";
  const t0 = pts[0].ts, span = pts.at(-1).ts - t0 || 1, temp = key.endsWith("temp");
  const cols = new Map();  // highest value in each of 48 columns, so short spikes survive
  for (const p of pts) {
    const x = Math.round(((p.ts - t0) / span) * 47);
    cols.set(x, Math.max(cols.get(x) ?? 0, p[key]));
  }
  const vals = [...cols.values()];
  let lo = temp ? Math.min(...vals) : 0, hi = Math.max(...vals);
  if (temp && hi - lo < 10) { const mid = (hi + lo) / 2; lo = mid - 5; hi = mid + 5; }
  hi = Math.max(hi, lo + 1);
  const d = [...cols].map(([x, v]) => `${x + 0.5},${(14.5 - ((v - lo) / (hi - lo)) * 13).toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 48 16" preserveAspectRatio="none" aria-hidden="true"><polyline points="${d}"/></svg>`;
}

// Icons come from the laptop when it's reachable, otherwise from the cloud copy. Kept on this device too.
const iconsKey = () => `hemo-icons-${S.device.id}`;
function addIcons(entries) {
  for (const [name, src] of entries) {
    if (typeof src === "string" && src.startsWith("data:image/png;base64,")) S.icons.set(name, src);
  }
}
function restoreIcons() {
  try { addIcons(Object.entries(JSON.parse(localStorage.getItem(iconsKey())) || {})); } catch { /* start empty */ }
}
async function loadIcons() {
  const had = S.icons.size;
  try {
    if (S.mode === "direct") addIcons(Object.entries(await agent("/api/icons")));
    else {
      const { data } = await sb.from("app_icons").select("name, icon").eq("device_id", S.device.id);
      addIcons((data || []).map((r) => [r.name, r.icon]));
    }
  } catch { return; }  // placeholders until next time
  if (S.icons.size === had) return;
  try { localStorage.setItem(iconsKey(), JSON.stringify(Object.fromEntries(S.icons))); } catch { /* storage full */ }
  if (S.tab === "apps") renderApps();
}
function appIcon(name) {
  const src = S.icons.get(String(name).toLowerCase());
  return src ? `<img class="ai" src="${esc(src)}" alt="">` : `<span class="ai">${icon("grid")}</span>`;
}

// ----------------------------------------------------------------- gaming
const gameCardOn = () => localStorage.getItem("hemo-game") !== "0";

function renderGame(s) {
  const card = $("game-card"), g = s.game;
  const show = !!g && S.mode !== "offline" && gameCardOn();
  card.classList.toggle("hidden", !show);
  if (!show) return;
  if (card.dataset.exe !== g.exe) {
    card.dataset.exe = g.exe;
    card.innerHTML = `<div class="block-head"><h2></h2><span class="muted mono small"></span></div><div class="gstats">
      <div data-g="gpu"><b></b><span>GPU load</span></div><div data-g="temp"><b></b><span>GPU temp</span></div>
      <div data-g="cpu"><b></b><span>CPU load</span></div></div>`;
  }
  card.querySelector("h2").innerHTML = `${appIcon(g.exe)}${esc(g.name)}`;
  card.querySelector(".block-head .mono").textContent = g.since ? `running ${fmtDur(Math.max(0, s.ts - g.since))}` : "";
  const read = (key, v, unit, level = "") => {
    const el = card.querySelector(`[data-g="${key}"]`);
    el.classList.toggle("hidden", v == null);
    el.className = `${level}${v == null ? " hidden" : ""}`;
    if (v != null) easeText(el.querySelector("b"), `${Math.round(v)}${unit}`);
  };
  read("gpu", s.gpu?.util, "%");
  read("temp", s.gpu?.temp, "°", lvl(s.gpu?.temp, 80, 87));
  read("cpu", s.cpu?.percent, "%", lvl(s.cpu?.percent, 75, 90));
}

// ------------------------------------------------------------------ home
function wireHome() {
  document.querySelectorAll("#home-chart-seg button").forEach((b) => (b.onclick = () => {
    document.querySelectorAll("#home-chart-seg button").forEach((x) => x.classList.toggle("on", x === b));
    S.homeChart = b.dataset.k; renderHomeChart();
  }));
  buildRing($("ring-cpu"), "CPU");
  buildRing($("ring-ram"), "RAM");
  buildRing($("ring-disk"), "Disk");
}

// What needs attention, worst first. Each issue has a stable key (for "Got it"), where to go to
// fix it, and the numbers "until it gets worse" compares against.
const LASTING = (key) => key.startsWith("disk:") || key === "updates" || key === "battery_health";

function findIssues(s) {
  const out = [];
  const add = (key, level, title, sub, goto, cur = {}, extra) => out.push({ key, level, title, sub, goto, cur, extra });
  const cpu = s.cpu?.percent, ram = s.ram?.percent;
  if (cpu >= 90) add("cpu", "crit", `CPU is maxed at ${fmtPct(cpu)}`, topName(s, "cpu"), "apps", {}, { sort: "cpu" });
  else if (cpu >= 75) add("cpu", "warn", `CPU is busy at ${fmtPct(cpu)}`, topName(s, "cpu"), "apps", {}, { sort: "cpu" });
  if (ram >= 92) add("ram", "crit", `RAM is nearly full at ${fmtPct(ram)}`, topName(s, "mem"), "apps", {}, { sort: "mem" });
  else if (ram >= 80) add("ram", "warn", `RAM is high at ${fmtPct(ram)}`, topName(s, "mem"), "apps", {}, { sort: "mem" });
  for (const d of s.drives || []) {
    const l = lvl(d.percent, 85, 92);
    if (l) add(`disk:${driveName(d.mount)}`, l, `${driveName(d.mount)} is ${Math.round(d.percent)}% full`, `${fmtBytes(d.free)} free · see what's using it`, "storage",
      { percent: d.percent, free: d.free });
  }
  const b = s.battery;
  if (b && !b.plugged && b.percent <= 15) add("battery_low", "crit", `Battery at ${b.percent}%`, "Not plugged in", "power");
  else if (b && !b.plugged && b.percent <= 30) add("battery_low", "warn", `Battery at ${b.percent}%`, b.secs_left ? `About ${fmtDur(b.secs_left)} left` : "Not plugged in", "power");
  const t = s.temps?.cpu;
  if (t >= 95) add("temp_cpu", "crit", `CPU is running hot at ${Math.round(t)}°C`, "Check the vents and fans", "apps", {}, { sort: "cpu" });
  else if (t >= 85) add("temp_cpu", "warn", `CPU is warm at ${Math.round(t)}°C`, "Under load", "apps", {}, { sort: "cpu" });
  if (s.gpu?.temp >= 87) add("temp_gpu", "warn", `GPU is warm at ${s.gpu.temp}°C`, `${fmtPct(s.gpu.util)} busy`, "apps", {}, { sort: "cpu" });
  const u = s.updates;
  if (u?.reboot) add("updates", "warn", "Restart needed for updates", u.count ? `${u.count} update${u.count > 1 ? "s" : ""} waiting` : "Windows finished downloading updates", "power",
    { count: u.count, reboot: true });
  const bh = s.battery_health;
  if (bh?.health != null && bh.health < 70) add("battery_health", bh.health < 50 ? "crit" : "warn", `Battery holds ${Math.round(bh.health)}% of its original charge`,
    "Expect much shorter time on battery", "insights", { health: bh.health });
  return out.sort((a, b2) => (a.level === b2.level ? 0 : a.level === "crit" ? -1 : 1));
}

// ---- "Got it": same rules as agent/acks.py, so phone and notifications agree
S.acks = new Map();
async function loadAcks() {
  const { data } = await sb.from("issue_acks").select("issue_key, mode, baseline, until, label").eq("device_id", S.device.id);
  S.acks = new Map((data || []).map((a) => [a.issue_key, a]));
}
function isWorse(key, b, cur) {
  if (key.startsWith("disk:")) return (cur.percent ?? 0) >= (b.percent ?? 0) + 3 || (cur.free ?? 0) <= (b.free ?? 0) / 2;
  if (key === "battery_health") return (cur.health ?? 100) <= (b.health ?? 0) - 5;
  if (key === "updates") return (cur.count ?? 0) > (b.count ?? 0) || (!!cur.reboot && !b.reboot);
  return false;
}
function isHidden(issue) {
  const a = S.acks.get(issue.key);
  if (!a) return false;
  if (a.mode === "forever") return true;
  if (a.mode === "until") return Date.now() < new Date(a.until).getTime();
  return !isWorse(issue.key, a.baseline || {}, issue.cur || {});
}

async function gotItSheet(issue) {
  const lasting = LASTING(issue.key);
  const endOfDay = new Date(); endOfDay.setHours(23, 59, 59, 0);
  const opts = lasting
    ? [["worse", "Until it gets worse", issue.key.startsWith("disk:") ? "Comes back if it fills 3% more or free space halves" : issue.key === "updates" ? "Comes back if more updates arrive" : "Comes back if it drops 5% more"],
       ["week", "For a week", "Comes back in 7 days"],
       ["forever", "Don't show again", "You can bring it back in Settings"]]
    : [["hour", "For 1 hour", ""], ["today", "For the rest of today", ""]];
  const pick = await openSheet((el, done) => {
    el.innerHTML = `<h2>Got it</h2><p class="muted">${esc(issue.title)}. Hide it, and its notifications, for how long?</p>
      <div class="rows">${opts.map(([k, t, s]) => `<button class="r" data-k="${k}"><div class="main"><div class="t">${t}</div>${s ? `<div class="s">${s}</div>` : ""}</div>${icon("chev", "chev")}</button>`).join("")}</div>
      <div class="actions"><button class="btn" data-x>Cancel</button></div>`;
    el.querySelectorAll("[data-k]").forEach((b) => (b.onclick = () => { buzz(10); done(b.dataset.k); }));
    el.querySelector("[data-x]").onclick = () => done(null);
  });
  if (!pick) return;
  const row = { device_id: S.device.id, issue_key: issue.key, label: issue.title, baseline: issue.cur || {},
    mode: pick === "worse" ? "worse" : pick === "forever" ? "forever" : "until",
    until: pick === "hour" ? new Date(Date.now() + 3600e3).toISOString() : pick === "today" ? endOfDay.toISOString()
      : pick === "week" ? new Date(Date.now() + 7 * 86400e3).toISOString() : null };
  const { error } = await sb.from("issue_acks").upsert(row, { onConflict: "device_id,issue_key" });
  if (error) return toast(error.message, "bad");
  S.acks.set(issue.key, row);
  toast("Hidden");
  renderHome();
}

async function unhide(key) {
  const { error } = await sb.from("issue_acks").delete().eq("device_id", S.device.id).eq("issue_key", key);
  if (error) return toast(error.message, "bad");
  S.acks.delete(key);
  toast("It'll show again");
  renderHome();
  if (S.tab === "settings") renderKnown();
}

function knownSheet(hidden) {
  return openSheet((el, done) => {
    el.innerHTML = `<h2>Known issues</h2><p class="muted">You've hidden these. They come back on their own if they get worse.</p>
      <div class="rows">${hidden.map((i) => `<div class="r"><div class="main"><div class="t">${esc(i.title)}</div><div class="s">${esc(ackText(S.acks.get(i.key)))}</div></div>
        <button class="btn small" data-u="${esc(i.key)}">Show again</button></div>`).join("")}</div>
      <div class="actions"><button class="btn" data-x>Close</button></div>`;
    el.querySelectorAll("[data-u]").forEach((b) => (b.onclick = () => { done(null); unhide(b.dataset.u); }));
    el.querySelector("[data-x]").onclick = () => done(null);
  });
}
function ackText(a) {
  if (!a) return "";
  if (a.mode === "forever") return "Hidden for good";
  if (a.mode === "until") return `Hidden until ${new Date(a.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
  return "Hidden until it gets worse";
}
function topName(s, by) {
  const list = by === "cpu" ? (s.top_cpu || s.apps || []).slice().sort((a, b) => b.cpu - a.cpu) : (s.apps || []);
  const a = list[0];
  if (!a) return "";
  return by === "cpu" ? `${a.name} is using the most (${fmtPct(a.cpu)})` : `${a.name} is using the most (${fmtBytes(a.mem)})`;
}

function renderVerdict(s) {
  const h = $("verdict-title"), sub = $("verdict-sub"), list = $("issues");
  const all = findIssues(s);
  const issues = all.filter((i) => !isHidden(i));
  const hidden = all.filter((i) => isHidden(i));
  const known = $("known");
  known.classList.toggle("hidden", !hidden.length || S.mode === "offline");
  known.innerHTML = hidden.length ? `${hidden.length} known issue${hidden.length > 1 ? "s" : ""}: ${esc(hidden.map((i) => i.title).join(", "))}` : "";
  known.onclick = () => knownSheet(hidden);
  // the glow follows what the verdict shows, so "Got it" issues don't count
  h.closest(".verdict").dataset.state = S.mode === "offline" ? "" : issues[0]?.level || "good";
  if (S.mode === "offline") {
    h.textContent = "Laptop is offline";
    h.className = "";
    sub.textContent = S.liveAt ? `Off, asleep or disconnected. Last report ${ago(S.liveAt)}, at ${new Date(S.liveAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.` : "It hasn't reported yet.";
    list.innerHTML = "";
    return;
  }
  if (!issues.length) {
    h.textContent = "All good";
    h.className = "";
    const bits = [`Up ${fmtDur(s.uptime_s)}`];
    if (s.battery) bits.push(s.battery.plugged ? `plugged in at ${s.battery.percent}%` : `${s.battery.percent}% battery`);
    if (s.downloads?.active?.length) bits.push(`${s.downloads.active.length} download${s.downloads.active.length > 1 ? "s" : ""} running`);
    sub.textContent = bits.join(", ") + ".";
  } else {
    const worst = issues[0].level;
    h.textContent = issues.length === 1 ? "1 thing needs you" : `${issues.length} things need you`;
    h.className = worst;
    sub.textContent = "Tap one to deal with it.";
  }
  list.innerHTML = issues.map((i, n) => `<div class="issue ${i.level}">
      <button class="issue-main" data-issue="${n}">${icon("warn")}<div class="grow"><div class="t">${esc(i.title)}</div>${i.sub ? `<div class="s">${esc(i.sub)}</div>` : ""}</div></button>
      <button class="got" data-got="${n}">Got it</button></div>`).join("");
  list.querySelectorAll("[data-issue]").forEach((b) => (b.onclick = () => {
    const i = issues[Number(b.dataset.issue)];
    if (i.extra?.sort) setAppsSort(i.extra.sort);
    go(i.goto);
  }));
  list.querySelectorAll("[data-got]").forEach((b) => (b.onclick = () => gotItSheet(issues[Number(b.dataset.got)])));
}

// 270° gauge ring, built once and updated in place so changes animate.
const RING_R = 42, RING_C = 2 * Math.PI * RING_R, RING_L = RING_C * 0.75;
function buildRing(el, label) {
  el.innerHTML = `<svg viewBox="0 0 100 100" role="img" aria-label="${label}">
      <circle class="trk" cx="50" cy="50" r="${RING_R}" fill="none" stroke-width="7" stroke-linecap="round"
        stroke-dasharray="${RING_L} ${RING_C}" transform="rotate(135 50 50)"/>
      <circle class="val" cx="50" cy="50" r="${RING_R}" fill="none" stroke-width="7" stroke-linecap="round"
        stroke-dasharray="${RING_L} ${RING_C}" stroke-dashoffset="${RING_L}" transform="rotate(135 50 50)"/>
      <text x="50" y="55" text-anchor="middle" font-size="22" class="rv">–</text>
      <text x="50" y="84" text-anchor="middle" font-size="10" class="ru" style="fill:var(--ink-2)"></text>
    </svg><div class="lbl"><b>${label}</b> <span class="rs"></span></div>`;
}
function setRing(el, pct, level, sub, under = "") {
  const v = el.querySelector(".val");
  const p = Math.max(0, Math.min(100, pct ?? 0)) / 100;
  v.setAttribute("stroke-dashoffset", String(RING_L * (1 - p)));
  v.style.opacity = pct == null || p < 0.005 ? 0 : 1;
  el.className = `ring ${level || ""}`;
  easeText(el.querySelector(".rv"), pct == null ? "–" : String(Math.round(pct)));
  el.querySelector(".ru").textContent = under;
  easeText(el.querySelector(".rs"), sub || "");
}

function renderHome() {
  const s = S.live;
  if (!s) return;
  renderVerdict(s);
  renderGame(s);
  const cpu = s.cpu || {}, ram = s.ram || {};
  setRing($("ring-cpu"), cpu.percent, lvl(cpu.percent, 75, 90), cpu.freq_mhz ? `${(cpu.freq_mhz / 1000).toFixed(1)} GHz` : "", "%");
  setRing($("ring-ram"), ram.percent, lvl(ram.percent, 80, 92), ram.total ? `${fmtBytes(ram.used, 1)}` : "", "%");
  const drives = (s.drives || []).slice().sort((a, b) => (a.mount.startsWith("C") ? -1 : b.mount.startsWith("C") ? 1 : 0));
  const sys = drives[0];
  setRing($("ring-disk"), sys?.percent, lvl(sys?.percent, 85, 92), sys ? `${fmtBytes(sys.free, 0)} free` : "", "%");
  $("ring-disk").querySelector(".lbl b").textContent = sys ? driveName(sys.mount) : "Disk";

  // secondary readings
  const specs = [];
  const add = (k, v, l = "", trend = "") => specs.push(`<div><dt>${esc(k)}</dt>${trend ? sparkline(trend) : ""}<dd class="${l}">${esc(v)}</dd></div>`);
  if (s.gpu) add("GPU", `${fmtPct(s.gpu.util)}${s.gpu.temp != null ? ` · ${s.gpu.temp}°C` : ""}`, lvl(s.gpu.temp, 80, 87), s.gpu.temp != null ? "gpu_temp" : "");
  if (s.temps?.cpu != null) add("CPU temp", `${Math.round(s.temps.cpu)}°C`, lvl(s.temps.cpu, 85, 95), "cpu_temp");
  if (s.battery) add("Battery", `${s.battery.percent}%${s.battery.plugged ? " · plugged" : s.battery.secs_left ? ` · ${fmtDur(s.battery.secs_left)}` : ""}`,
    s.battery.plugged ? "" : s.battery.percent <= 15 ? "crit" : s.battery.percent <= 30 ? "warn" : "");
  for (const d of drives.slice(1)) add(driveName(d.mount), `${fmtBytes(d.free, 0)} free`, lvl(d.percent, 85, 92));
  add("Down", fmtRate(s.net?.rx), "", "rx");
  add("Up", fmtRate(s.net?.tx), "", "tx");
  if (s.disk_io) {
    add("Disk read", fmtRate(s.disk_io.read), "", "rd");
    add("Disk write", fmtRate(s.disk_io.write), "", "wr");
  }
  if (s.wifi?.ssid) add("Wi-Fi", `${s.wifi.ssid}${s.wifi.signal != null ? ` · ${s.wifi.signal}%` : ""}`);
  add("Up for", fmtDur(s.uptime_s));
  const before = new Map([...$("specs").children].map((d) => [d.firstChild.textContent, d.lastChild.textContent]));
  $("specs").innerHTML = specs.join("");
  for (const d of $("specs").children) {
    const was = before.get(d.firstChild.textContent);
    if (was != null) easeText(d.lastChild, d.lastChild.textContent, was);
  }

  renderHomeChart();

  const apps = (s.apps || []).slice(0, 5);
  $("home-apps").innerHTML = apps.map((a) => appRow(a, "mem")).join("") || `<div class="empty">No data yet</div>`;
  bindAppRows($("home-apps"));

  const dl = s.downloads || {};
  $("home-dl-block").classList.toggle("hidden", !(dl.active || []).length);
  $("dl-dir").textContent = dl.dir ? dl.dir.split("\\").pop() : "";
  $("home-downloads").innerHTML = (dl.active || []).map((f) => `
    <div class="r"><div class="main"><div class="t">${esc(f.name)}</div><div class="s">${fmtBytes(f.size)} so far</div></div>
    <div class="v">${f.rate ? fmtRate(f.rate) : ""}</div></div>`).join("");

  renderPlanCard($("plan-card"));
  renderQuick();
}

function renderHomeChart() {
  const k = S.homeChart;
  $("home-chart").dataset.k = k;
  $("home-chart-span").textContent = S.mode === "direct" ? "last 20 min" : "last hour";
  lineChart($("home-chart"), S.history.map((h) => ({ t: h.ts * 1000, v: h[k] })), { max: 100, fmt: fmtPct, name: k.toUpperCase() });
}

function appRow(a, by = "mem") {
  const v = by === "cpu" ? fmtPct(a.cpu) : fmtBytes(a.mem);
  const sub = by === "cpu" ? fmtBytes(a.mem) : `${a.cpu ?? 0}% CPU`;
  return `<button class="r" data-app="${esc(a.name)}">${appIcon(a.name)}<div class="main"><div class="t">${esc(a.name)}${a.count > 1 ? `<span class="tag">×${a.count}</span>` : ""}</div></div>
    <div class="v">${v}<small>${sub}</small></div>${icon("chev", "chev")}</button>`;
}

function findApp(name) {
  return (appsData.apps || []).find((a) => a.name === name) || (S.live?.apps || []).find((a) => a.name === name)
    || (S.live?.top_cpu || []).find((a) => a.name === name);
}

function bindAppRows(root) {
  root.querySelectorAll("[data-app]").forEach((b) => (b.onclick = () => appSheet(findApp(b.dataset.app) || { name: b.dataset.app })));
  root.querySelectorAll("[data-pid]").forEach((b) => (b.onclick = () => procSheet((appsData.processes || []).find((p) => p.pid === Number(b.dataset.pid)))));
}

async function appSheet(a) {
  const rows = [["Memory", fmtBytes(a.mem)], ["CPU", fmtPct(a.cpu)], ["Processes", String(a.count ?? 1)]];
  const choice = await openSheet((el, done) => {
    el.innerHTML = `<h2>${esc(a.name)}</h2>
      <dl class="kv">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd class="mono">${esc(v)}</dd></div>`).join("")}</dl>
      ${a.protected
        ? `<p class="muted small" style="margin-top:14px">This is part of Windows, so HeMo won't end it.</p><div class="actions"><button class="btn" data-x>Close</button></div>`
        : `<div class="actions"><button class="btn" data-x>Close</button><button class="btn danger" data-end>End app</button></div>`}`;
    el.querySelector("[data-x]").onclick = () => done(null);
    el.querySelector("[data-end]")?.addEventListener("click", () => done("end"));
  });
  if (choice === "end") act("kill_app", { name: a.name }, { title: `End ${a.name}?`, body: "Unsaved work in it will be lost.", confirm: "End app" });
}

async function procSheet(p) {
  if (!p) return;
  const choice = await openSheet((el, done) => {
    el.innerHTML = `<h2>${esc(p.name)}</h2>
      <dl class="kv"><div><dt>PID</dt><dd class="mono">${p.pid}</dd></div><div><dt>Memory</dt><dd class="mono">${fmtBytes(p.mem)}</dd></div>
      <div><dt>CPU</dt><dd class="mono">${fmtPct(p.cpu)}</dd></div><div><dt>Runs as</dt><dd>${esc(p.user || "–")}</dd></div>
      <div><dt>Started</dt><dd>${p.started ? ago(p.started * 1000) : "–"}</dd></div><div><dt>Threads</dt><dd class="mono">${p.threads ?? "–"}</dd></div></dl>
      ${p.protected ? `<p class="muted small" style="margin-top:14px">This is part of Windows, so HeMo won't end it.</p><div class="actions"><button class="btn" data-x>Close</button></div>`
        : `<div class="actions"><button class="btn" data-x>Close</button><button class="btn danger" data-end>End process</button></div>`}`;
    el.querySelector("[data-x]").onclick = () => done(null);
    el.querySelector("[data-end]")?.addEventListener("click", () => done("end"));
  });
  if (choice === "end") act("kill", { pid: p.pid }, { title: `End ${p.name}?`, body: `Process ${p.pid}. Unsaved work in it will be lost.`, confirm: "End process" });
}

function renderPlanCard(el) {
  const c = S.live?.control;
  let t = "", sub = "", ic = "clock";
  if (c?.pending) {
    t = `${cap(c.pending.action)} at ${timeStr(c.pending.at * 1000)}`;
    sub = "Counting down";
    ic = "power";
  } else if (c?.plan) {
    if (c.plan.mode === "timer") { t = `${cap(c.plan.then)} at ${timeStr(c.plan.at * 1000)}`; sub = "Timer set"; }
    else {
      t = `${cap(c.plan.then)} when downloads finish`;
      sub = c.plan.idle_since ? `Quiet for ${fmtDur(Date.now() / 1000 - c.plan.idle_since)}` : "Still downloading";
      ic = "down";
    }
  }
  if (!t) { el.classList.add("hidden"); return; }
  el.classList.remove("hidden");
  el.innerHTML = `${icon(ic)}<div class="grow"><div class="t">${esc(t)}</div><div class="muted small">${esc(sub)}</div></div><button class="btn small" data-cancel>Cancel</button>`;
  el.querySelector("[data-cancel]").onclick = () => act("cancel", {});
}
const cap = (s) => String(s || "").charAt(0).toUpperCase() + String(s || "").slice(1);

// ------------------------------------------------------------------ apps
function setAppsSort(sort) {
  S.appsSort = sort;
  document.querySelectorAll("#apps-sort button").forEach((x) => x.classList.toggle("on", x.dataset.s === sort));
  if (S.appsView !== "apps" && S.appsView !== "procs") {
    S.appsView = "apps";
    document.querySelectorAll("#apps-seg button").forEach((x) => x.classList.toggle("on", x.dataset.v === "apps"));
  }
}

function wireApps() {
  document.querySelectorAll("#apps-seg button").forEach((b) => (b.onclick = () => {
    document.querySelectorAll("#apps-seg button").forEach((x) => x.classList.toggle("on", x === b));
    S.appsView = b.dataset.v; renderApps(true);
  }));
  document.querySelectorAll("#apps-sort button").forEach((b) => (b.onclick = () => { setAppsSort(b.dataset.s); renderApps(); }));
  $("apps-search").oninput = () => renderApps();
  setInterval(() => { if (S.tab === "apps" && S.mode === "direct" && !document.hidden && (S.appsView === "apps" || S.appsView === "procs")) renderApps(true); }, 5000);
}

let appsData = { apps: null, processes: null, startup: null, services: null };
let appsSeq = 0;
async function renderApps(refetch = false) {
  const seq = ++appsSeq; // a slow earlier request must not overwrite the view you switched to
  const view = S.appsView, q = $("apps-search").value.toLowerCase(), sort = S.appsSort;
  const list = $("apps-list"), note = $("apps-note");
  note.textContent = "";
  $("apps-sort").classList.toggle("hidden", view === "startup" || view === "services");
  if (S.mode !== "direct") {
    if (view === "apps") {
      note.textContent = "Showing the top apps from the last report. Full lists need a direct connection.";
      appsData.apps = S.live?.apps || [];
    } else {
      list.innerHTML = `<div class="empty">This list needs a direct connection: Tailscale on this phone, laptop on.</div>`;
      return;
    }
  } else if (refetch || !appsData[view === "procs" ? "processes" : view]) {
    if (!appsData[view === "procs" ? "processes" : view]) list.innerHTML = skeletonRows(6);
    try {
      if (view === "apps" || view === "procs") Object.assign(appsData, await agent("/api/processes"));
      if (view === "startup") appsData.startup = await agent("/api/startup");
      if (view === "services") appsData.services = await agent("/api/services", { timeout: 30000 });
    } catch (e) { if (seq === appsSeq) list.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  }
  if (seq !== appsSeq) return;
  const sorter = (a, b) => sort === "name" ? a.name.localeCompare(b.name) : (b[sort] || 0) - (a[sort] || 0);
  if (view === "apps") {
    const rows = (appsData.apps || []).filter((a) => a.name.toLowerCase().includes(q)).sort(sorter);
    list.innerHTML = wide() && rows.length ? appTable(rows.slice(0, 300), "apps", sort)
      : rows.slice(0, 150).map((a) => appRow(a, sort === "cpu" ? "cpu" : "mem")).join("") || `<div class="empty">Nothing matches</div>`;
    note.textContent ||= `${rows.length} apps. Processes with the same name are grouped.`;
  } else if (view === "procs") {
    const rows = (appsData.processes || []).filter((p) => p.name.toLowerCase().includes(q) || String(p.pid) === q).sort(sorter);
    list.innerHTML = wide() && rows.length ? appTable(rows.slice(0, 500), "procs", sort) : rows.slice(0, 300).map((p) => `
      <button class="r" data-pid="${p.pid}">${appIcon(p.name)}<div class="main"><div class="t">${esc(p.name)}</div>
      <div class="s">PID ${p.pid}${p.user ? " · " + esc(p.user) : ""}</div></div>
      <div class="v">${sort === "cpu" ? fmtPct(p.cpu) : fmtBytes(p.mem)}<small>${sort === "cpu" ? fmtBytes(p.mem) : `${p.cpu}% CPU`}</small></div>${icon("chev", "chev")}</button>`).join("") || `<div class="empty">Nothing matches</div>`;
    note.textContent = `${rows.length} processes`;
  } else if (view === "startup") {
    const rows = (appsData.startup || []).filter((s) => s.name.toLowerCase().includes(q))
      .sort((a, b) => Number(!!b.kind) - Number(!!a.kind) || a.name.localeCompare(b.name));
    list.innerHTML = rows.map((s, i) => `
      <div class="r"><div class="main"><div class="t">${esc(s.name)}</div><div class="s">${esc(s.scope)} · ${esc(s.command)}</div></div>
      ${s.kind ? `<label class="switch" aria-label="Start ${esc(s.name)} with Windows"><input type="checkbox" data-su="${i}" ${s.enabled ? "checked" : ""}><span></span></label>`
        : `<span class="tag">${s.enabled ? "On" : "Off"} · admin</span>`}</div>`).join("") || `<div class="empty">None</div>`;
    note.textContent = "Apps that open when you sign in. Changes apply from the next sign-in. Ones marked admin are set for all users and need Task Manager.";
    list.querySelectorAll("[data-su]").forEach((inp) => (inp.onchange = async () => {
      const s = rows[Number(inp.dataset.su)];
      const want = inp.checked;
      inp.checked = !want; // only flip once it worked
      const ok = await act("startup", { kind: s.kind, name: s.key, enabled: want },
        { title: `${want ? "Start" : "Stop starting"} ${s.name} with Windows?`, body: "Takes effect the next time you sign in.", confirm: want ? "Turn on" : "Turn off", danger: false });
      if (ok) { s.enabled = want; inp.checked = want; }
    }));
  } else {
    const rows = (appsData.services || []).filter((s) => (s.display_name || s.name).toLowerCase().includes(q));
    const running = rows.filter((s) => s.status === "running").length;
    list.innerHTML = rows.slice(0, 400).map((s) => `
      <div class="r"><div class="main"><div class="t">${esc(s.display_name || s.name)}</div><div class="s">${esc(s.name)} · ${esc(s.start_type)}</div></div>
      <span class="tag ${s.status === "running" ? "" : ""}" style="${s.status === "running" ? "color:var(--good)" : ""}">${esc(s.status)}</span></div>`).join("");
    note.textContent = `${running} running of ${rows.length} background services`;
  }
  list.querySelectorAll("th[data-s]").forEach((th) => (th.onclick = () => { setAppsSort(th.dataset.s); renderApps(); }));
  bindAppRows(list);
}

// Desktop: apps and processes as a table. Rows keep data-app / data-pid so the same detail dialogs open.
const wide = () => matchMedia("(min-width: 1024px)").matches;
function appTable(rows, kind, sort) {
  const maxMem = Math.max(1, ...rows.map((r) => r.mem || 0));
  const th = (k, label, cls = "") => `<th class="${cls}${sort === k ? " on" : ""}" ${k ? `data-s="${k}"` : ""}>${label}${sort === k ? (k === "name" ? " ↑" : " ↓") : ""}</th>`;
  const head = kind === "apps"
    ? `${th("name", "Name")}${th("", "Processes", "num")}${th("mem", "Memory", "num")}${th("cpu", "CPU", "num")}`
    : `${th("name", "Name")}${th("", "PID", "num")}${th("", "User")}${th("mem", "Memory", "num")}${th("cpu", "CPU", "num")}`;
  const body = rows.map((r) => {
    const mem = `<td class="num"><span class="mbar"><i style="width:${Math.max(1, ((r.mem || 0) / maxMem) * 100)}%"></i></span>${fmtBytes(r.mem)}</td>`;
    const cpu = `<td class="num">${fmtPct(r.cpu || 0)}</td>`;
    return kind === "apps"
      ? `<tr data-app="${esc(r.name)}"><td class="name">${appIcon(r.name)}${esc(r.name)}</td><td class="num">${r.count ?? 1}</td>${mem}${cpu}</tr>`
      : `<tr data-pid="${r.pid}"><td class="name">${appIcon(r.name)}${esc(r.name)}</td><td class="num">${r.pid}</td><td class="muted">${esc(r.user || "")}</td>${mem}${cpu}</tr>`;
  }).join("");
  return `<table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

const skeletonRows = (n) => Array.from({ length: n }, () => `<div class="r"><div class="main"><span class="skel" style="width:${40 + Math.random() * 40}%">&nbsp;</span></div><span class="skel" style="width:56px">&nbsp;</span></div>`).join("");

// --------------------------------------------------------------- storage
function wireStorage() {
  $("rescan").onclick = () => act("rescan", {});
}

async function loadStorage() {
  const s = S.live;
  if (S.mode === "direct") {
    if (!S.storage) $("tree").innerHTML = skeletonRows(5);
    try { S.storage = await agent("/api/storage", { timeout: 10000 }); } catch { /* keep last */ }
  }
  const drives = S.storage?.drives?.length ? S.storage.drives : s?.drives || [];
  $("drives").innerHTML = drives.map((d) => {
    const l = lvl(d.percent, 85, 92);
    return `<div class="r"><div class="main"><div class="t">${esc(driveName(d.mount))}${l ? `<span class="tag ${l}">${l === "crit" ? "Almost full" : "Getting full"}</span>` : ""}</div>
      <div class="bar ${l}"><i style="width:${d.percent}%"></i></div></div>
      <div class="v">${fmtBytes(d.free)} free<small>${Math.round(d.percent)}% of ${fmtBytes(d.total, 0)}</small></div></div>`;
  }).join("");
  const scan = S.storage || {};
  $("scan-info").textContent = scan.scanning ? `Scanning: ${scan.progress || ""}. Takes a while; it goes easy on the laptop.`
    : scan.finished ? `Folder sizes from a scan ${ago(scan.finished * 1000)}, took ${Math.round(scan.duration_s / 60)} min.`
    : S.mode === "direct" ? "The first scan starts a minute after the agent starts." : "";

  const c = scan.cleanup || s?.cleanup;
  if (c) {
    const rows = [
      ["recycle_bin", "Recycle Bin", c.recycle_bin?.bytes, `${c.recycle_bin?.items ?? 0} items`],
      ["temp", "Temp files older than a day", c.temp?.bytes, `${c.temp?.files ?? 0} files`],
    ];
    $("cleanup").innerHTML = rows.map(([k, label, bytes, meta]) => `
      <div class="r"><div class="main"><div class="t">${label}</div><div class="s">${meta}</div></div>
      <div class="v">${fmtBytes(bytes)}</div><button class="btn small" data-clean="${k}" ${bytes ? "" : "disabled"}>Clean</button></div>`).join("")
      + (c.old_downloads?.bytes ? `<div class="r"><div class="main"><div class="t">Old installers and archives in Downloads</div>
        <div class="s">${c.old_downloads.items.slice(0, 3).map((i) => esc(i.name)).join(", ")}${c.old_downloads.items.length > 3 ? "…" : ""} · delete by hand</div></div>
        <div class="v">${fmtBytes(c.old_downloads.bytes)}</div></div>` : "");
    document.querySelectorAll("[data-clean]").forEach((b) => (b.onclick = () => act("cleanup", { what: b.dataset.clean },
      b.dataset.clean === "recycle_bin"
        ? { title: "Empty the Recycle Bin?", body: "Files in it are deleted for good.", confirm: "Empty it" }
        : { title: "Delete old temp files?", body: "Only files older than a day. Files in use are skipped.", confirm: "Delete" })));
  } else $("cleanup").innerHTML = `<div class="empty">Shows up after the first scan.</div>`;

  renderTree();
  $("bigfiles").innerHTML = (scan.big_files || []).slice(0, 20).map((f) => `
    <div class="r"><div class="main"><div class="t">${esc(f.path.split("\\").pop())}</div><div class="s">${esc(f.path)}</div></div>
    <div class="v">${fmtBytes(f.bytes)}</div></div>`).join("") || `<div class="empty">${S.mode === "direct" ? "Shows up after the first scan." : "Needs a direct connection."}</div>`;

  loadGrowth();
}

function renderTree() {
  const trees = S.storage?.trees || [];
  if (!trees.length) { $("tree").innerHTML = `<div class="empty">${S.mode === "direct" ? "Shows up after the first scan." : "Needs a direct connection."}</div>`; $("crumbs").innerHTML = ""; return; }
  let node = { name: "This PC", children: trees, bytes: trees.reduce((a, t) => a + t.bytes, 0) };
  const chain = [node];
  for (const name of S.treePath) {
    const next = (node.children || []).find((c) => c.path === name);
    if (!next) break;
    node = next; chain.push(node);
  }
  $("crumbs").innerHTML = chain.map((n, i) => `<button data-depth="${i}">${esc(n.name)}</button>`).join(`<span class="muted">/</span>`);
  $("crumbs").querySelectorAll("button").forEach((b) => (b.onclick = () => { S.treePath = S.treePath.slice(0, Number(b.dataset.depth)); renderTree(); }));
  const kids = node.children || [];
  const max = Math.max(1, ...kids.map((k) => k.bytes));
  $("tree").innerHTML = kids.map((k) => `
    <${k.children ? "button" : "div"} class="r" ${k.children ? `data-path="${esc(k.path)}"` : ""}><div class="main"><div class="t">${esc(k.name)}</div>
    <div class="bar"><i style="width:${Math.max(1, (k.bytes / max) * 100)}%"></i></div></div>
    <div class="v">${fmtBytes(k.bytes)}<small>${k.files.toLocaleString()} files</small></div>${k.children ? icon("chev", "chev") : ""}</${k.children ? "button" : "div"}>`).join("") || `<div class="empty">No sub-folders</div>`;
  $("tree").querySelectorAll("[data-path]").forEach((el) => (el.onclick = () => { S.treePath.push(el.dataset.path); renderTree(); }));
}

async function loadGrowth() {
  const { data: latest } = await sb.from("disk_snapshots").select("ts, folders").eq("device_id", S.device.id).order("ts", { ascending: false }).limit(1);
  if (!latest?.length) { $("growth").innerHTML = `<div class="empty">Needs two storage scans. They run every 6 hours.</div>`; return; }
  const weekAgo = new Date(Date.now() - 7 * 86400e3).toISOString();
  let { data: old } = await sb.from("disk_snapshots").select("ts, folders").eq("device_id", S.device.id).lte("ts", weekAgo).order("ts", { ascending: false }).limit(1);
  if (!old?.length) ({ data: old } = await sb.from("disk_snapshots").select("ts, folders").eq("device_id", S.device.id).order("ts").limit(1));
  const a = old[0], b = latest[0];
  if (a.ts === b.ts) { $("growth").innerHTML = `<div class="empty">One scan so far. Check back after the next one.</div>`; return; }
  $("growth-range").textContent = `since ${dayStr(a.ts)}`;
  const before = new Map(a.folders.map((f) => [f.path, f.bytes]));
  const diffs = b.folders.map((f) => ({ path: f.path, delta: f.bytes - (before.get(f.path) || 0), now: f.bytes }))
    .filter((d) => Math.abs(d.delta) > 100 * 1048576);
  diffs.sort((x, y) => y.delta - x.delta);
  const shown = [];
  for (const d of diffs) {
    if (shown.length >= 10) break;
    if (shown.some((s) => s.path.startsWith(d.path + "\\") && Math.abs(s.delta - d.delta) < d.delta * 0.2)) continue;
    shown.push(d);
  }
  $("growth").innerHTML = shown.map((d) => `
    <div class="r"><div class="main"><div class="t">${esc(d.path.split("\\").slice(-2).join("\\"))}</div><div class="s">${esc(d.path)}</div></div>
    <div class="v">${d.delta >= 0 ? "+" : "−"}${fmtBytes(Math.abs(d.delta))}<small>now ${fmtBytes(d.now)}</small></div></div>`).join("")
    || `<div class="empty">Nothing changed by more than 100 MB.</div>`;
}

// ----------------------------------------------------------------- power
function chipGroup(id, key, attr, parse = (v) => v) {
  document.querySelectorAll(`#${id} button`).forEach((b) => (b.onclick = () => {
    document.querySelectorAll(`#${id} button`).forEach((x) => x.classList.toggle("on", x === b));
    S[key] = parse(b.dataset[attr]); buzz(6);
  }));
}

const POWER_TEXT = {
  shutdown: { title: "Shut down the laptop?", confirm: "Shut down" },
  restart: { title: "Restart the laptop?", confirm: "Restart" },
  sleep: { title: "Put the laptop to sleep?", body: "It can't be reached until someone wakes it.", confirm: "Sleep" },
  hibernate: { title: "Hibernate the laptop?", body: "It can't be reached until it's powered on again.", confirm: "Hibernate" },
};

function powerAction(a) {
  if (a === "lock") return act("lock", {}, { title: "Lock the laptop?", confirm: "Lock", danger: false });
  if (a === "cancel") return act("cancel", {});
  const delayed = a === "shutdown" || a === "restart";
  const t = { ...POWER_TEXT[a] };
  if (delayed) t.body = `Starts in ${S.powerDelay < 60 ? `${S.powerDelay} s` : `${S.powerDelay / 60} min`}. You can cancel until then.`;
  if (delayed && S.live?.updates?.reboot) t.body += " Windows has updates waiting, so it may install them first and take longer.";
  return act(a, delayed ? { delay: S.powerDelay } : {}, t);
}

function armDownloads() {
  return act("plan", { mode: "downloads", then: S.dlThen },
    { title: `${cap(S.dlThen)} when downloads finish?`, body: "You'll get a notification with 60 s to cancel.", confirm: "Arm" });
}

function wirePower() {
  document.querySelectorAll("[data-power]").forEach((b) => (b.onclick = () => powerAction(b.dataset.power)));
  chipGroup("power-delay", "powerDelay", "d", Number);
  chipGroup("dl-then", "dlThen", "t");
  chipGroup("timer-min", "timerMin", "m", Number);
  chipGroup("timer-then", "timerThen", "t");
  $("dl-arm").onclick = armDownloads;
  $("timer-arm").onclick = () => {
    const at = new Date(Date.now() + S.timerMin * 60e3);
    act("plan", { mode: "timer", then: S.timerThen, minutes: S.timerMin },
      { title: `${cap(S.timerThen)} at ${timeStr(at)}?`, body: "You'll get a notification with 60 s to cancel.", confirm: "Set timer" });
  };
  $("keep-awake").onchange = (e) => act("keep_awake", { on: e.target.checked });
  wireMedia();
}

function renderPower() {
  renderPlanCard($("power-plan"));
  const c = S.live?.control;
  if (c && document.activeElement !== $("keep-awake")) $("keep-awake").checked = !!c.keep_awake_manual;
  renderMedia();
  renderUpdates();
}

// ------------------------------------------------------------- actions
const PIN_ACTIONS = new Set(["shutdown", "restart", "sleep", "hibernate", "kill", "kill_app", "plan", "cleanup", "startup",
  "passkey_add", "passkey_remove"]);

// ---------------------------------------------------- fingerprint unlock
// The laptop checks a fresh, single-use challenge naming the action, signed by this phone's passkey.
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const passkeySupported = () => !!window.PublicKeyCredential && !!navigator.credentials;
const myPasskeys = () => (S.live?.control?.passkeys || []).filter((p) => p.rp_id === location.hostname);

function credJSON(c) {
  if (typeof c.toJSON === "function") { try { return c.toJSON(); } catch { /* fall through */ } }
  const r = c.response, out = { id: c.id, rawId: bytesToB64(c.rawId), type: c.type,
    authenticatorAttachment: c.authenticatorAttachment || undefined, clientExtensionResults: c.getClientExtensionResults?.() || {} };
  out.response = r.attestationObject
    ? { clientDataJSON: bytesToB64(r.clientDataJSON), attestationObject: bytesToB64(r.attestationObject), transports: r.getTransports?.() || [] }
    : { clientDataJSON: bytesToB64(r.clientDataJSON), authenticatorData: bytesToB64(r.authenticatorData), signature: bytesToB64(r.signature),
        userHandle: r.userHandle ? bytesToB64(r.userHandle) : null };
  return out;
}

async function getAssertion(action) {
  const cred = await navigator.credentials.get({ publicKey: {
    challenge: enc({ p: "hemo-act", a: action, t: Date.now(), n: nonce() }),
    rpId: location.hostname,
    allowCredentials: myPasskeys().map((p) => ({ type: "public-key", id: b64ToBytes(p.id) })),
    userVerification: "required", timeout: 60000 } });
  return credJSON(cred);
}

// Fingerprint when this phone has one set up, otherwise the PIN pad. Resolves {pin} / {assertion} / null.
async function authorize(action, ask) {
  if (!passkeySupported() || !myPasskeys().length || action === "passkey_add") {
    const pin = await pinSheet(ask);
    return pin == null ? null : { pin };
  }
  const r = await openSheet((el, done) => {
    el.innerHTML = `<h2>${esc(ask.title)}</h2>${ask.body ? `<p class="muted">${esc(ask.body)}</p>` : ""}
      <button class="btn ${ask.danger === false ? "primary" : "danger"} block" data-fp>${icon("finger")}${esc(ask.confirm || "Confirm")} with fingerprint</button>
      <p class="error" id="fp-err"></p>
      <div class="actions"><button class="btn" data-x>Cancel</button><button class="btn" data-pin>Use PIN</button></div>`;
    el.querySelector("[data-fp]").onclick = async () => {
      try { done({ assertion: await getAssertion(action) }); }
      catch (e) { el.querySelector("#fp-err").textContent = e?.name === "NotAllowedError" ? "Cancelled. Try again or use your PIN." : e.message; }
    };
    el.querySelector("[data-pin]").onclick = () => done("pin");
    el.querySelector("[data-x]").onclick = () => done(null);
  });
  if (r === "pin") { const pin = await pinSheet(ask); return pin == null ? null : { pin }; }
  return r;
}

async function setupPasskey() {
  if (!passkeySupported()) return toast("This browser can't do fingerprint unlock", "bad");
  const pin = await pinSheet({ title: "Set up fingerprint unlock", body: "Enter your PIN once to confirm it's you.", confirm: "Continue", danger: false });
  if (pin == null) return;
  try {
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: enc({ p: "hemo-reg", t: Date.now(), n: nonce() }),
      rp: { id: location.hostname, name: "HeMo" },
      user: { id: new TextEncoder().encode(S.session.user.id), name: S.session.user.email || "HeMo", displayName: "HeMo" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
      excludeCredentials: myPasskeys().map((p) => ({ type: "public-key", id: b64ToBytes(p.id) })),
      attestation: "none", timeout: 60000 } });
    const name = /android/i.test(navigator.userAgent) ? "Android phone" : /iphone|ipad/i.test(navigator.userAgent) ? "iPhone" : "This device";
    if (await act("passkey_add", { credential: credJSON(cred), name }, null, { pin })) { S.pinCache = null; renderSettings(); }
  } catch (e) {
    toast(e?.name === "NotAllowedError" ? "Fingerprint setup was cancelled" : e?.name === "InvalidStateError" ? "This phone is already set up" : e.message, "bad");
  }
}

// ----------------------------------------------------------- quick actions
const QUICK = {
  lock: { label: "Lock", icon: "lock", run: () => act("lock", {}) },
  sleep: { label: "Sleep", icon: "moon", run: () => powerAction("sleep") },
  off30: { label: "Off in 30 min", icon: "clock", run: () => act("plan", { mode: "timer", then: "shutdown", minutes: 30 },
    { title: `Shut down at ${timeStr(Date.now() + 30 * 60e3)}?`, body: "You'll get a notification with 60 s to cancel.", confirm: "Set timer" }) },
  off60: { label: "Off in 1 h", icon: "clock", run: () => act("plan", { mode: "timer", then: "shutdown", minutes: 60 },
    { title: `Shut down at ${timeStr(Date.now() + 60 * 60e3)}?`, body: "You'll get a notification with 60 s to cancel.", confirm: "Set timer" }) },
  dloff: { label: "Off after downloads", icon: "down", run: () => act("plan", { mode: "downloads", then: "shutdown" },
    { title: "Shut down when downloads finish?", body: "You'll get a notification with 60 s to cancel.", confirm: "Arm" }) },
  dlhib: { label: "Hibernate after downloads", icon: "down", run: () => act("plan", { mode: "downloads", then: "hibernate" },
    { title: "Hibernate when downloads finish?", body: "You'll get a notification with 60 s to cancel.", confirm: "Arm" }) },
  awake: { label: "Keep awake", icon: "sun", on: () => !!S.live?.control?.keep_awake_manual,
    run: () => act("keep_awake", { on: !S.live?.control?.keep_awake_manual }) },
  play: { label: "Play/pause", icon: "play", run: () => act("media", { key: "play_pause" }) },
  mute: { label: "Mute", icon: "mute", on: () => !!S.live?.media?.volume?.muted,
    run: () => act("volume", { muted: !S.live?.media?.volume?.muted }) },
};
const quickList = () => { try { return JSON.parse(localStorage.getItem("hemo-quick")) || ["lock", "off30", "dloff", "play"]; } catch { return ["lock", "off30", "dloff", "play"]; } };

function renderQuick() {
  const el = $("quick");
  const keys = quickList().filter((k) => QUICK[k]);
  el.classList.toggle("hidden", !keys.length || S.mode === "offline");
  el.innerHTML = keys.map((k) => `<button class="qa ${QUICK[k].on?.() ? "on" : ""}" data-q="${k}">${icon(QUICK[k].icon)}${esc(QUICK[k].label)}</button>`).join("");
  el.querySelectorAll("[data-q]").forEach((b) => (b.onclick = () => { buzz(8); QUICK[b.dataset.q].run(); }));
}

// ------------------------------------------------------------------ media
let volDragging = false;
function wireMedia() {
  document.querySelectorAll("[data-mk]").forEach((b) => (b.onclick = () => { buzz(8); act("media", { key: b.dataset.mk }, null, { quiet: true }); }));
  $("vol-mute").onclick = () => act("volume", { muted: !S.live?.media?.volume?.muted }, null, { quiet: true });
  const v = $("vol");
  v.oninput = () => { volDragging = true; $("vol-v").textContent = `${v.value}%`; };
  v.onchange = async () => {
    const r = await act("volume", { level: Number(v.value) }, null, { quiet: true });
    if (r?.volume && S.live) S.live.media = { ...(S.live.media || {}), volume: r.volume };
    setTimeout(() => { volDragging = false; }, 1500);
  };
}

function renderMedia() {
  const m = S.live?.media || {}, np = m.now_playing, vol = m.volume;
  $("np-title").textContent = np?.title || "Nothing playing";
  $("np-artist").textContent = np ? [np.artist, np.app].filter(Boolean).join(" · ") : "Play something on the laptop to see it here";
  $("np-play").innerHTML = icon(np?.playing ? "pause" : "play");
  if (vol && !volDragging) {
    $("vol").value = vol.level;
    $("vol-v").textContent = vol.muted ? "Muted" : `${vol.level}%`;
  }
  $("vol-mute").innerHTML = icon(vol?.muted ? "mute" : "vol");
  $("vol-mute").classList.toggle("on", !!vol?.muted);
}

// ----------------------------------------------------------- windows update
function renderUpdates() {
  const u = S.live?.updates;
  const state = $("upd-state"), list = $("upd"), note = $("upd-note");
  if (!u) { state.textContent = ""; list.innerHTML = `<div class="empty">Checking…</div>`; note.textContent = ""; return; }
  state.textContent = u.reboot ? "Restart needed" : u.count ? `${u.count} available` : u.checked ? "Up to date" : "Checking";
  state.className = `pill ${!u.reboot && !u.count && u.checked ? "on" : ""}`;
  state.style.color = u.reboot ? "var(--warn)" : "";
  list.innerHTML = (u.titles || []).map((t) => `<div class="r"><div class="main"><div class="t">${esc(t)}</div></div></div>`).join("")
    || (u.reboot ? `<div class="empty">Updates are installed and waiting for a restart.</div>` : "");
  note.textContent = (u.reboot ? "The next shutdown or restart may install them and take longer. " : "")
    + (u.error ? u.error + ". " : "") + (u.checked ? `Checked ${ago(u.checked * 1000)}.` : "Checks every 6 hours.");
}

// Returns the laptop's answer when it did it, false otherwise.
// opts.pin: already have the PIN (fingerprint setup). opts.quiet: no toast (volume slider).
async function act(action, args, ask, opts = {}) {
  let pin = opts.pin ?? null, assertion = null;
  if (PIN_ACTIONS.has(action) && pin == null) {
    const auth = await authorize(action, ask || { title: "Confirm it's you" });
    if (!auth) return false;
    pin = auth.pin ?? null; assertion = auth.assertion ?? null;
  } else if (ask && opts.pin == null && !(await confirmSheet(ask))) return false;

  try {
    let res;
    if (S.mode === "direct") {
      res = await agent("/api/action", { method: "POST", body: { action, args, pin, assertion }, timeout: 15000 });
    } else {
      if (S.mode === "offline") throw new Error("The laptop is offline, so it can't get commands.");
      res = await cloudCommand(action, { ...args, ...(pin ? { pin } : {}), ...(assertion ? { assertion } : {}) });
    }
    if (!opts.quiet) toast(res.message || "Done");
    buzz(15);
    if (pin) S.pinCache = { pin, until: Date.now() + 5 * 60e3 };
    setTimeout(() => poll(true), 500);
    if (action === "cleanup" || action === "rescan") setTimeout(loadStorage, 1500);
    if (action === "kill" || action === "kill_app") setTimeout(() => renderApps(true), 800);
    return res || true;
  } catch (e) {
    if (/PIN/i.test(e.message)) S.pinCache = null;
    buzz([30, 60, 30]);
    toast(e.message, "bad");
    return false;
  }
}

async function cloudCommand(action, args) {
  const { data, error } = await sb.from("commands").insert({ device_id: S.device.id, action, args }).select("id").single();
  if (error) throw error;
  toast("Sent through the cloud. Waiting for the laptop…");
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const { data: row } = await sb.from("commands").select("status, result").eq("id", data.id).single();
    if (row?.status === "done") return { message: row.result };
    if (row?.status === "failed") throw new Error(row.result || "Failed");
    if (row?.status === "expired") throw new Error("The laptop didn't pick it up in time");
  }
  throw new Error("No answer from the laptop yet. It'll still run it if it checks in within a minute.");
}

// ------------------------------------------------------------- insights
function wireInsights() {
  document.querySelectorAll("#range-seg button").forEach((b) => (b.onclick = () => {
    document.querySelectorAll("#range-seg button").forEach((x) => x.classList.toggle("on", x === b));
    S.rangeH = Number(b.dataset.h); loadInsights();
  }));
}

async function loadInsights() {
  const { data: rows, error } = await sb.rpc("metrics_series", { p_device: S.device.id, p_hours: S.rangeH });
  if (error) toast(error.message, "bad");
  const pts = (k) => (rows || []).map((r) => ({ t: new Date(r.t).getTime(), v: r[k] }));
  const long = S.rangeH > 24;
  const stat = (id, list, fmt) => {
    const v = list.map((p) => p.v).filter((x) => x != null);
    easeText($(id), v.length ? `avg ${fmt(v.reduce((a, b) => a + b, 0) / v.length)} · peak ${fmt(Math.max(...v))}` : "");
  };
  const series = [["cpu", "ch-cpu", "st-cpu", fmtPct, 100, "CPU"], ["ram", "ch-ram", "st-ram", fmtPct, 100, "RAM"],
    ["gpu", "ch-gpu", "st-gpu", fmtPct, 100, "GPU"], ["net_rx", "ch-net", "st-net", fmtRate, undefined, "Download"],
    ["battery", "ch-bat", "st-bat", fmtPct, 100, "Battery"]];
  for (const [k, el, st, fmt, max, name] of series) {
    const p = pts(k);
    lineChart($(el), p, { long, max, fmt, name });
    stat(st, p, fmt);
  }
  loadAppHistory();
  loadBatteryHealth();
  loadTimeline();
  loadAlerts();
}

const rangeLabel = () => ({ 1: "last hour", 24: "last 24 hours", 168: "last 7 days", 720: "last 30 days" }[S.rangeH] || "");

async function loadAppHistory() {
  $("apps-range").textContent = rangeLabel();
  const { data, error } = await sb.rpc("app_history", { p_device: S.device.id, p_hours: S.rangeH });
  const el = $("app-hist");
  if (error) { el.innerHTML = `<div class="empty">${esc(error.message)}</div>`; return; }
  if (!data?.length) { el.innerHTML = `<div class="empty">Collecting. App history starts filling in from now, a sample every minute.</div>`; return; }
  const max = Math.max(1, ...data.map((a) => a.mem_avg));
  el.innerHTML = data.slice(0, 12).map((a) => `<button class="r" data-ah="${esc(a.name)}">${appIcon(a.name)}<div class="main"><div class="t">${esc(a.name)}</div>
      <div class="bar"><i style="width:${Math.max(1, (a.mem_avg / max) * 100)}%"></i></div></div>
      <div class="v">${fmtBytes(a.mem_avg)}<small>peak ${fmtBytes(a.mem_max)} · ${Math.round(a.cpu_avg)}% CPU</small></div>${icon("chev", "chev")}</button>`).join("");
  el.querySelectorAll("[data-ah]").forEach((b) => (b.onclick = () => appHistorySheet(data.find((a) => a.name === b.dataset.ah))));
}

async function appHistorySheet(a) {
  openSheet((el, done) => {
    el.innerHTML = `<h2>${esc(a.name)}</h2><p class="muted">${esc(rangeLabel())} · running ${Math.round(a.seen_pct)}% of the time</p>
      <dl class="kv"><div><dt>Memory, average</dt><dd class="mono">${fmtBytes(a.mem_avg)}</dd></div><div><dt>Memory, peak</dt><dd class="mono">${fmtBytes(a.mem_max)}</dd></div>
      <div><dt>CPU, average</dt><dd class="mono">${fmtPct(a.cpu_avg)}</dd></div><div><dt>CPU, peak</dt><dd class="mono">${fmtPct(a.cpu_max)}</dd></div></dl>
      <div class="block-head" style="margin-top:16px"><h2>Memory</h2></div><div class="chart" id="ah-chart"><div class="empty">Loading…</div></div>
      <div class="actions"><button class="btn" data-x>Close</button></div>`;
    el.querySelector("[data-x]").onclick = () => done(null);
  });
  const { data } = await sb.rpc("app_series", { p_device: S.device.id, p_hours: S.rangeH, p_name: a.name });
  const c = $("ah-chart");
  if (c) lineChart(c, (data || []).map((r) => ({ t: new Date(r.t).getTime(), v: r.mem })), { fmt: (v) => fmtBytes(v, 1), name: "Memory", long: S.rangeH > 24 });
}

async function loadBatteryHealth() {
  const bh = S.live?.battery_health;
  $("bh-now").textContent = bh ? `${Math.round(bh.health)}% now` : "";
  $("bh-note").textContent = bh
    ? `Holds ${(bh.full / 1000).toFixed(1)} Wh of the ${(bh.design / 1000).toFixed(1)} Wh it had when new.${bh.health < 70 ? " That's well worn; a replacement would bring back full battery life." : ""}`
    : "Read once a day from Windows' battery report.";
  const { data } = await sb.from("battery_health").select("day, design_mwh, full_mwh").eq("device_id", S.device.id).order("day").limit(1000);
  lineChart($("ch-bh"), (data || []).map((r) => ({ t: new Date(r.day).getTime(), v: (r.full_mwh / r.design_mwh) * 100 })),
    { long: true, fmt: fmtPct, name: "Health", max: Math.max(100, ...(data || []).map((r) => (r.full_mwh / r.design_mwh) * 100)) });
}

async function loadTimeline() {
  const since = new Date(Date.now() - 7 * 86400e3).toISOString();
  const { data } = await sb.from("power_events").select("ts, kind, detail").eq("device_id", S.device.id).gte("ts", since).order("ts", { ascending: false }).limit(200);
  const label = { boot: ["power", "Turned on"], shutdown: ["power", "Shut down"], crash: ["warn", "Shut down unexpectedly"], sleep: ["moon", "Went to sleep"], wake: ["sun", "Woke up"] };
  let lastDay = "";
  $("timeline").innerHTML = (data || []).map((e) => {
    const day = dayStr(e.ts);
    const head = day !== lastDay ? `<div class="s" style="padding:14px 2px 4px;color:var(--ink-2);font-size:12px">${day}</div>` : "";
    lastDay = day;
    const [ic, text] = label[e.kind] || ["clock", e.kind];
    const detail = e.kind === "sleep" && e.detail === "hibernate" ? "Hibernate" : e.kind === "wake" && e.detail ? e.detail : "";
    return `${head}<div class="r" style="${e.kind === "crash" ? "color:var(--crit)" : ""}">${icon(ic)}<div class="main"><div class="t">${esc(text)}</div>${detail ? `<div class="s">${esc(detail)}</div>` : ""}</div><div class="v muted">${timeStr(e.ts)}</div></div>`;
  }).join("") || `<div class="empty">No events yet.</div>`;
}

async function loadAlerts() {
  const { data } = await sb.from("alerts").select("ts, kind, message").eq("device_id", S.device.id).order("ts", { ascending: false }).limit(20);
  $("alerts").innerHTML = (data || []).map((a) => `<div class="r"><div class="main"><div class="t">${esc(a.message)}</div></div><div class="v muted"><small>${dayStr(a.ts)}</small>${timeStr(a.ts)}</div></div>`).join("")
    || `<div class="empty">No alerts yet.</div>`;
}

// ------------------------------------------------------------- settings
function wireSettings() {
  $("game-on").onchange = (e) => { localStorage.setItem("hemo-game", e.target.checked ? "1" : "0"); };
  $("ntfy-copy").onclick = () => navigator.clipboard?.writeText($("ntfy-topic").textContent).then(() => toast("Copied"));
  $("push-enable").onclick = togglePush;
  $("push-test").onclick = () => act("test_alert", {});
  $("install-settings").onclick = install;
  $("install-go").onclick = install;
  $("install-dismiss").onclick = () => { localStorage.setItem("hemo-install-dismissed", "1"); renderInstall(); };
  $("pin-change").onclick = async () => {
    try {
      await agent("/api/setup/pin", { method: "POST", body: { pin: $("pin-new").value, old_pin: $("pin-old").value } });
      S.pinCache = null; $("pin-old").value = $("pin-new").value = "";
      toast("PIN changed");
    } catch (e) { toast(e.message, "bad"); }
  };
  $("fp-setup").onclick = setupPasskey;
  $("summary-on").onchange = (e) => saveSummary({ summary_enabled: e.target.checked });
  $("summary-hour").onchange = (e) => saveSummary({ summary_hour: Number(e.target.value) });
  $("summary-hour").innerHTML = Array.from({ length: 24 }, (_, h) =>
    `<option value="${h}">${new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" })}</option>`).join("");
  $("sign-out").onclick = async () => {
    if (!(await confirmSheet({ title: "Sign out?", body: "Notifications to this phone stop until you sign in again.", confirm: "Sign out" }))) return;
    await disablePush(true);
    await sb.auth.signOut(); location.reload();
  };
}

function renderSettings() {
  $("game-on").checked = gameCardOn();
  const a = S.live?.agent || {};
  $("ntfy-topic").textContent = a.ntfy_topic || (S.mode === "direct" ? "…" : "Open HeMo over Tailscale to see the topic");
  $("pin-change").disabled = S.mode !== "direct";
  $("pin-note").textContent = S.mode === "direct"
    ? "Needed for shutdown, restart, sleep, ending apps, startup changes and cleanup."
    : "Changing the PIN needs a direct connection.";
  const rows = [
    ["Account", S.session?.user?.email],
    ["Laptop", S.device?.name],
    ["Agent", a.version ? `v${a.version}` : "–"],
    ["Cloud sync", a.cloud_error ? `Error: ${a.cloud_error}` : a.cloud_ok ? `OK · ${ago(a.cloud_ok * 1000)}` : S.mode === "direct" ? "Waiting" : "–"],
    ["Direct address", S.agentBase === "" ? location.origin : S.agentBase || "–"],
  ];
  $("about").innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v || "–")}</dd></div>`).join("");
  renderPush();
  renderInstall();
  renderQuickSettings();
  renderPasskeys();
  renderKnown();
  $("summary-on").checked = S.device?.summary_enabled !== false;
  $("summary-hour").value = String(S.device?.summary_hour ?? 21);
  $("summary-hour").disabled = !$("summary-on").checked;
}

async function saveSummary(patch) {
  const { error } = await sb.from("devices").update(patch).eq("id", S.device.id);
  if (error) return toast(error.message, "bad");
  Object.assign(S.device, patch);
  $("summary-hour").disabled = S.device.summary_enabled === false;
  toast(S.device.summary_enabled === false ? "Daily summary off" : `Daily summary at ${$("summary-hour").selectedOptions[0]?.text}`);
}

function renderQuickSettings() {
  const on = quickList();
  $("quick-pick").innerHTML = Object.entries(QUICK).map(([k, q]) => `<button data-qk="${k}" class="${on.includes(k) ? "on" : ""}">${esc(q.label)}</button>`).join("");
  $("quick-pick").querySelectorAll("[data-qk]").forEach((b) => (b.onclick = () => {
    const cur = quickList();
    const next = cur.includes(b.dataset.qk) ? cur.filter((k) => k !== b.dataset.qk) : [...cur, b.dataset.qk];
    localStorage.setItem("hemo-quick", JSON.stringify(next));
    buzz(6); renderQuickSettings(); renderQuick();
  }));
}

function renderPasskeys() {
  const mine = myPasskeys(), all = S.live?.control?.passkeys || [];
  $("fp-state").textContent = mine.length ? "On" : "Off";
  $("fp-state").className = `pill ${mine.length ? "on" : ""}`;
  $("fp-note").textContent = !passkeySupported() ? "This browser can't do fingerprint unlock."
    : mine.length ? "Shutdown, restart, ending apps and other protected actions ask for your fingerprint. Your PIN still works as a backup."
    : "Use your fingerprint instead of typing the PIN. Your PIN stays as a backup.";
  $("fp-setup").classList.toggle("hidden", !passkeySupported());
  $("fp-setup").innerHTML = `${icon("finger")}${mine.length ? "Add another" : "Set up"}`;
  $("fp-list").innerHTML = all.map((p) => `<div class="r"><div class="main"><div class="t">${esc(p.name || "Passkey")}</div><div class="s">${esc(p.rp_id)}</div></div>
    <button class="btn small" data-fpdel="${esc(p.id)}">Remove</button></div>`).join("");
  $("fp-list").querySelectorAll("[data-fpdel]").forEach((b) => (b.onclick = async () => {
    if (await act("passkey_remove", { id: b.dataset.fpdel }, { title: "Remove fingerprint unlock?", body: "You'll use your PIN on that device.", confirm: "Remove" })) setTimeout(renderSettings, 800);
  }));
}

function renderKnown() {
  const el = $("known-list");
  const rows = [...S.acks.values()];
  el.innerHTML = rows.map((a) => `<div class="r"><div class="main"><div class="t">${esc(a.label || a.issue_key)}</div><div class="s">${esc(ackText(a))}</div></div>
    <button class="btn small" data-u="${esc(a.issue_key)}">Show again</button></div>`).join("") || `<div class="empty">Nothing hidden. Tap Got it on an issue on Home to hide it.</div>`;
  el.querySelectorAll("[data-u]").forEach((b) => (b.onclick = () => unhide(b.dataset.u)));
}

// ---------------------------------------------------------- install (PWA)
function renderInstall() {
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const done = standalone();
  const canPrompt = !!S.installEvt;
  $("install-banner").classList.toggle("hidden", done || !canPrompt || localStorage.getItem("hemo-install-dismissed") === "1");
  $("install-state").textContent = done ? "Installed" : "";
  $("install-state").className = `pill ${done ? "on" : ""}`;
  $("install-settings").classList.toggle("hidden", done || !canPrompt);
  $("install-note").textContent = done
    ? "You're using the installed app. Long-press its icon for quick shutdown shortcuts."
    : canPrompt ? "Install HeMo so it opens full screen with its own icon. Long-press the icon for quick shutdown shortcuts."
    : isIOS ? "In Safari, tap Share, then Add to Home Screen."
    : "Open the browser menu and choose Install app or Add to Home screen.";
}

async function install() {
  if (!S.installEvt) return renderInstall();
  S.installEvt.prompt();
  await S.installEvt.userChoice.catch(() => null);
  S.installEvt = null;
  renderInstall();
}

// ------------------------------------------------------------ web push
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const b64ToBytes = (s) => {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};
const bytesToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function currentSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration("/");
  return reg ? reg.pushManager.getSubscription() : null;
}

async function renderPush() {
  const state = $("push-state"), btn = $("push-enable"), note = $("push-note"), test = $("push-test");
  if (!pushSupported()) {
    state.textContent = "Not available";
    btn.classList.add("hidden"); test.classList.add("hidden");
    note.textContent = /iphone|ipad/i.test(navigator.userAgent)
      ? "On iPhone, install HeMo to your home screen first, then turn notifications on from the installed app."
      : "This browser can't receive notifications. Use the ntfy app below instead.";
    return;
  }
  const sub = await currentSub().catch(() => null);
  const denied = Notification.permission === "denied";
  state.textContent = sub ? "On" : denied ? "Blocked" : "Off";
  state.className = `pill ${sub ? "on" : ""}`;
  btn.innerHTML = `${icon("bell")}${sub ? "Turn off" : denied ? "How to unblock" : "Turn on"}`;
  btn.className = `btn ${sub ? "" : "primary"}`;
  btn.classList.remove("hidden");
  test.classList.toggle("hidden", !sub);
  note.textContent = denied && !sub
    ? "Notifications are blocked for HeMo on this phone, so it can't ask again. Tap How to unblock."
    : "Alerts on this phone: downloads finished, laptop offline, RAM or CPU maxed, drive nearly full, battery low, and a daily summary."
      + (isBrave() && !sub ? " On Brave, first turn on Use Google services for push messaging in Settings → Privacy and security." : "");
  if (pushError) note.innerHTML = `<span style="color:var(--crit)">${esc(pushError)}</span>`;
  pushDetails(sub, denied);
}

// Always-visible diagnostics, so a failure can be read out and fixed.
function pushDetails(sub, denied) {
  let el = $("push-details");
  if (!el) { el = document.createElement("p"); el.id = "push-details"; el.className = "muted mono small"; $("push-note").after(el); }
  const app = standalone() ? "installed app" : "browser tab";
  el.textContent = `Permission: ${Notification.permission} · Subscribed: ${sub ? "yes" : "no"} · Running as: ${app} · ${navigator.userAgent}`;
}

const isBrave = () => !!navigator.brave;

// Brave on Android ships with Google's push service switched off, so subscribing fails.
function braveSheet() {
  return openSheet((el, done) => {
    el.innerHTML = `<h2>One Brave setting first</h2>
      <p class="muted">Brave keeps web notifications off until you allow its push service.</p>
      <ol class="muted" style="padding-left:20px;line-height:1.7">
        <li>Open Brave's menu (⋮), then Settings.</li>
        <li>Tap Privacy and security.</li>
        <li>Turn on Use Google services for push messaging.</li>
        <li>Close Brave completely (swipe it away from recent apps) and open HeMo again.</li>
        <li>Come back here and tap Turn on.</li></ol>
      <div class="actions"><button class="btn primary" data-x>OK</button></div>`;
    el.querySelector("[data-x]").onclick = () => done(null);
  });
}

function unblockSheet() {
  const isSamsung = /SamsungBrowser/i.test(navigator.userAgent);
  const steps = isBrave() && !standalone()
    ? ["Tap the icon left of the address bar, then Site settings.", "Set Notifications to Allow.", "Reload HeMo and tap Turn on."]
    : standalone()
    ? ["Long-press the HeMo icon on your home screen and tap App info (the ⓘ).", "Tap Notifications and turn them on.", "Come back here and tap Turn on."]
    : isSamsung
      ? ["Open the Samsung Internet menu, then Settings → Sites and downloads → Notifications.", `Find ${location.host} and allow it.`, "Come back here and tap Turn on."]
      : ["Tap the icon left of the address bar (a lock or sliders).", "Tap Permissions or Notifications and choose Allow.", "Reload HeMo and tap Turn on."];
  return openSheet((el, done) => {
    el.innerHTML = `<h2>Unblock notifications</h2><ol class="muted" style="padding-left:20px;line-height:1.7">${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>
      <div class="actions"><button class="btn primary" data-x>OK</button></div>`;
    el.querySelector("[data-x]").onclick = () => done(null);
  });
}

let pushError = "";
async function togglePush() {
  if (pushError && isBrave() && pushError.startsWith("Brave")) { pushError = ""; renderPush(); return braveSheet(); }
  pushError = "";
  if (await currentSub().catch(() => null)) { await disablePush(); return renderPush(); }
  if (Notification.permission === "denied") return unblockSheet();
  let step = "asking permission";
  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error(`Permission is "${perm}"`);
    step = "starting the service worker";
    const reg = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    step = "registering with the browser's push service";
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(CONFIG.vapidPublicKey) });
    step = "saving to your account";
    const { error } = await sb.from("push_subscriptions").upsert({
      endpoint: sub.endpoint,
      p256dh: bytesToB64(sub.getKey("p256dh")),
      auth: bytesToB64(sub.getKey("auth")),
      user_agent: navigator.userAgent.slice(0, 200),
    }, { onConflict: "endpoint" });
    if (error) { await sub.unsubscribe(); throw error; }
    buzz(15);
    toast("Notifications on");
  } catch (e) {
    pushError = `Failed while ${step}: ${e?.name && e.name !== "Error" ? e.name + ": " : ""}${e?.message || e}`;
    if (isBrave() && step.startsWith("registering")) {
      pushError = "Brave's push service is off. Tap Turn on again to see how to fix it.";
      braveSheet();
    } else toast("Couldn't turn on notifications", "bad");
  }
  renderPush();
}

async function disablePush(quiet = false) {
  const sub = await currentSub().catch(() => null);
  if (!sub) return;
  await sb.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
  await sub.unsubscribe().catch(() => {});
  if (!quiet) toast("Notifications off");
}

// ---------------------------------------------------------------- charts
// One series per chart, one colour; crosshair and tooltip on hover or touch.
function lineChart(el, points, { max, fmt = (v) => v, name = "", long = false }) {
  const W = el.clientWidth || 320, H = el.clientHeight || 140;
  const pad = { l: 36, r: 6, t: 8, b: 20 };
  const pts = points.filter((p) => p.v != null && !isNaN(p.v));
  if (pts.length < 2) { el.innerHTML = `<div class="empty">Not enough data yet.</div>`; return; }
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  const ymax = max ?? niceMax(Math.max(...pts.map((p) => p.v)));
  const x = (t) => pad.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - Math.min(v, ymax) / ymax) * (H - pad.t - pad.b);

  // break the line where data has gaps (laptop off)
  const steps = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
  const gap = (steps[Math.floor(steps.length / 2)] || 0) * 3 || Infinity;
  let d = "", area = "", segStart = null;
  pts.forEach((p, i) => {
    const brk = i === 0 || p.t - pts[i - 1].t > gap;
    if (brk && segStart != null) area += `L${x(pts[i - 1].t)},${y(0)}L${segStart},${y(0)}Z`;
    if (brk) { segStart = x(p.t); area += `M${x(p.t)},${y(p.v)}`; } else area += `L${x(p.t)},${y(p.v)}`;
    d += `${brk ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
  });
  area += `L${x(pts[pts.length - 1].t)},${y(0)}L${segStart},${y(0)}Z`;

  const ticks = [0, ymax / 2, ymax];
  const tl = (t) => (long ? dayStr(t) : timeStr(t));
  const fade = `fade-${el.id}`;
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(name)} chart">
    ${ticks.map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${pad.l - 6}" y="${y(v) + 3.5}" text-anchor="end">${esc(fmt(v))}</text>`).join("")}
    <text class="axis" x="${pad.l}" y="${H - 4}">${tl(t0)}</text>
    <text class="axis" x="${W - pad.r}" y="${H - 4}" text-anchor="end">${tl(t1)}</text>
    <defs><linearGradient id="${fade}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-opacity=".34"/><stop offset="1" stop-opacity=".02"/></linearGradient></defs>
    <path class="area" fill="url(#${fade})" d="${area}"/>
    <path class="line" d="${d}"/>
    <line class="cross" style="display:none" y1="${pad.t}" y2="${H - pad.b}"/>
    <circle class="marker" style="display:none" r="4.5"/>
  </svg>`;
  const svg = el.querySelector("svg"), cross = svg.querySelector(".cross"), mk = svg.querySelector(".marker"), tip = $("tooltip");
  const onMove = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    let best = pts[0];
    for (const p of pts) if (Math.abs(x(p.t) - px) < Math.abs(x(best.t) - px)) best = p;
    cross.setAttribute("x1", x(best.t)); cross.setAttribute("x2", x(best.t));
    mk.setAttribute("cx", x(best.t)); mk.setAttribute("cy", y(best.v));
    cross.style.display = mk.style.display = "";
    tip.innerHTML = `${long ? dayStr(best.t) + " " : ""}${timeStr(best.t)} · ${esc(name)} <b>${esc(fmt(best.v))}</b>`;
    tip.classList.remove("hidden");
    const tx = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, ev.clientX - tip.offsetWidth / 2));
    tip.style.left = `${tx}px`; tip.style.top = `${r.top + y(best.v) * (r.height / H) - 42}px`;
  };
  const onLeave = () => { cross.style.display = mk.style.display = "none"; tip.classList.add("hidden"); };
  svg.addEventListener("pointermove", onMove);
  svg.addEventListener("pointerdown", onMove);
  svg.addEventListener("pointerleave", onLeave);
}

function niceMax(v) {
  if (!v || v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

async function loadHistory() {
  try {
    const h = await agent("/api/history?minutes=20", { timeout: 4000 });
    S.history = h.map((r) => ({ ts: r.ts, cpu: r.cpu, ram: r.ram }));
    addSpark(h);
  } catch { /* cloud mode fills it */ }
}

boot();
