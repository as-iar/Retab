// Retab background: tracks most-recently-used tab order per window, keeps
// thumbnails, and runs the Control-Tab switching session. Key events arrive
// from the native Retab app over the native messaging port.
// The same file runs in Safari (MV2 page) and Chromium/Helium (MV3 worker).

// Newer Chromium has a browser namespace too, so tell them apart by manifest.
if (typeof browser === "undefined") globalThis.browser = chrome;
const CHROMIUM = browser.runtime.getManifest().manifest_version === 3;
const APP_ID = CHROMIUM ? "com.aswin.retab" : "com.aswin.Retab";
// Each Safari profile runs its own copy of this page; the native side tells
// them apart by this id.
const POLLER_ID = Math.random().toString(36).slice(2, 10);
const CAPTURE_DELAY_MS = 600;    // let the tab paint, and skip tabs only passed through
const THUMB_WIDTH = 520;
const MAX_ITEMS = 20;

// User settings, edited on the options page (Safari > Settings > Extensions).
const DEFAULTS = { enabled: true, accent: "#F2711C", showDelay: 60 };
let settings = { ...DEFAULTS };

async function loadSettings() {
  const stored = await browser.storage.local.get(Object.keys(DEFAULTS)).catch(() => ({}));
  settings = { ...DEFAULTS, ...stored };
  sendEnabled();
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  for (const key of Object.keys(DEFAULTS)) {
    if (changes[key]) settings[key] = changes[key].newValue ?? DEFAULTS[key];
  }
  if (changes.enabled) sendEnabled();
});

const mru = new Map();       // windowId -> [tabId, ...] most recent first
const thumbs = new Map();    // tabId -> jpeg data URL
const icons = new Map();     // tabId -> png data URL
const iconCache = new Map(); // icon URL -> Promise<data URL | null>
let session = null;
let queue = Promise.resolve();

// Reports to the native handler, which writes it to the unified log. Only the
// event name is sent, never tab details or error text, which can carry URLs.
// "got" doubles as the acknowledgement the app waits for before trusting us.
function nativeLog(event) {
  nativeSend({ event, id: POLLER_ID });
}

// Tells the app whether to intercept Control-Tab (a command, not a log line).
function sendEnabled() {
  nativeSend({ event: "set-enabled", enabled: settings.enabled });
}

// Chromium starts a new host process per sendNativeMessage, so messages go
// over the open port there instead.
let port = null;
function nativeSend(msg) {
  if (!CHROMIUM) return void browser.runtime.sendNativeMessage(APP_ID, msg).catch(() => {});
  try { port && port.postMessage(msg); } catch {}
}

const serial = (fn) => (...args) => (queue = queue.then(() => fn(...args)).catch(() => nativeLog("error")));

// ---------------------------------------------------------------- MRU order

function touch(windowId, tabId) {
  const list = mru.get(windowId) || [];
  const i = list.indexOf(tabId);
  if (i !== -1) list.splice(i, 1);
  list.unshift(tabId);
  mru.set(windowId, list);
  persist();
}

function forget(tabId) {
  for (const list of mru.values()) {
    const i = list.indexOf(tabId);
    if (i !== -1) list.splice(i, 1);
  }
  thumbs.delete(tabId);
  icons.delete(tabId);
  persist();
}

let persistTimer = null;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    browser.storage.local.set({ mru: [...mru.entries()] }).catch(() => {});
  }, 500);
}

async function init() {
  await loadSettings();
  const saved = (await browser.storage.local.get("mru").catch(() => ({}))).mru || [];
  const savedOrder = new Map(saved);
  const tabs = await browser.tabs.query({});
  const byWindow = new Map();
  for (const t of tabs) {
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
    byWindow.get(t.windowId).push(t);
  }
  for (const [windowId, wtabs] of byWindow) {
    const known = new Set(wtabs.map((t) => t.id));
    const prior = (savedOrder.get(windowId) || []).filter((id) => known.has(id));
    const rest = wtabs
      .filter((t) => !prior.includes(t.id))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.index - b.index)
      .map((t) => t.id);
    const list = [...prior, ...rest];
    const active = wtabs.find((t) => t.active);
    if (active) {
      list.splice(list.indexOf(active.id), 1);
      list.unshift(active.id);
      scheduleCapture(windowId, active.id);
    }
    mru.set(windowId, list);
  }
  persist();
}

// ------------------------------------------------------------- thumbnails

const captureTimers = new Map();
function scheduleCapture(windowId, tabId, delay = CAPTURE_DELAY_MS) {
  clearTimeout(captureTimers.get(windowId));
  captureTimers.set(windowId, setTimeout(() => capture(windowId, tabId), delay));
}

// A switching session always wins over thumbnails: no capture starts while one
// is open, and a capture already in flight is set aside and only processed
// once the session ends, so the overlay never waits behind it.
let deferredShot = null; // { tabId, raw } captured while a session was open

async function capture(windowId, tabId) {
  if (session) return;
  try {
    const [active] = await browser.tabs.query({ windowId, active: true });
    if (!active || active.id !== tabId || session) return;
    // Capturing a playing video stalls the whole screen for ~half a second;
    // the tab is captured instead once it goes quiet (see tabs.onUpdated).
    if (active.audible) return;
    const raw = await browser.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 70 });
    if (session) {
      // Taken before the overlay went up is still a clean shot; after, it may show it.
      if (!session.shown) deferredShot = { tabId, raw };
      return;
    }
    await storeShot(tabId, raw);
    nativeLog("captured");
  } catch (e) {
    // Restricted pages (start page, settings) cannot be captured.
  }
}

async function storeShot(tabId, raw) {
  thumbs.set(tabId, await downscale(raw, THUMB_WIDTH, "image/jpeg", 0.8));
}

function cancelCaptures() {
  for (const timer of captureTimers.values()) clearTimeout(timer);
  captureTimers.clear();
}

// Decodes straight to the target width where supported, so a full Retina
// screenshot is never held or redrawn at full size.
async function downscale(src, width, type, quality) {
  const blob = await (await fetch(src)).blob();
  let bmp = await createImageBitmap(blob, { resizeWidth: width, resizeQuality: "medium" }).catch(() => null);
  if (!bmp) bmp = await createImageBitmap(blob);
  const scale = Math.min(1, width / bmp.width);
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  // OffscreenCanvas encodes asynchronously; a DOM canvas's toDataURL blocks.
  const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  if (!canvas.convertToBlob) return canvas.toDataURL(type, quality);
  const out = await canvas.convertToBlob({ type, quality });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(out);
  });
}

// Favicons are fetched here (cross-origin allowed for the extension) and handed
// to the overlay as data, so host-page CSP can never block them.
function loadIcon(url) {
  if (!url || url.startsWith("data:")) return Promise.resolve(url || null);
  if (!iconCache.has(url)) {
    iconCache.set(url, (async () => {
      try {
        const res = await fetch(url, { credentials: "omit" });
        if (!res.ok) return null;
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        try { return await downscale(objectUrl, 64, "image/png"); }
        finally { URL.revokeObjectURL(objectUrl); }
      } catch { return null; }
    })());
  }
  return iconCache.get(url);
}

async function rememberIcon(tabId, url) {
  const data = await loadIcon(url);
  if (data) icons.set(tabId, data);
}

// ---------------------------------------------------------------- session

async function focusedWindowTabs() {
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active) return null;
  const windowId = active.windowId;
  const tabs = await browser.tabs.query({ windowId });
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const order = (mru.get(windowId) || []).filter((id) => byId.has(id));
  for (const t of tabs) if (!order.includes(t.id)) order.push(t.id);
  // Ensure the visible tab is first even if an activation event was missed.
  order.splice(order.indexOf(active.id), 1);
  order.unshift(active.id);
  mru.set(windowId, order);
  return { windowId, active, tabs: order.slice(0, MAX_ITEMS).map((id) => byId.get(id)) };
}

function itemFor(tab) {
  let host = "";
  try { host = new URL(tab.url).hostname.replace(/^www\./, ""); } catch {}
  return {
    id: tab.id,
    title: tab.title || host || "Untitled",
    host,
    thumb: thumbs.get(tab.id) || null,
    icon: icons.get(tab.id) || null,
  };
}

function send(tabId, msg) {
  return browser.tabs.sendMessage(tabId, msg).then(() => true, () => false);
}

const start = serial(async (dir) => {
  if (session) return step(dir);
  // Every profile's copy hears the command; only the one owning the focused
  // window takes it (and acknowledges, so the app keeps intercepting).
  const win = await browser.windows.getLastFocused().catch(() => null);
  if (!win || !win.focused) return;
  nativeLog("got");
  const ctx = await focusedWindowTabs();
  if (!ctx || ctx.tabs.length < 2) return nativeLog("start-skipped");
  const n = ctx.tabs.length;
  session = {
    windowId: ctx.windowId,
    hostTab: ctx.active.id,
    tabs: ctx.tabs,
    index: dir < 0 ? n - 1 : 1,
    shown: false,
    timer: null,
  };
  const s = session;
  cancelCaptures();
  // No fresh screenshot here: capturing is slow and competes with showing the
  // overlay. The shot taken when the tab was activated or loaded is used.
  if (ctx.active.favIconUrl) rememberIcon(ctx.active.id, ctx.active.favIconUrl);
  s.timer = setTimeout(async () => {
    if (session !== s) return;
    const shownIndex = s.index;
    s.shown = await send(s.hostTab, { type: "retab:show", items: s.tabs.map(itemFor), index: shownIndex, accent: settings.accent });
    // The session may have ended, or moved on, while the overlay was on its way.
    if (session !== s) { if (s.shown) send(s.hostTab, { type: "retab:hide" }); return; }
    if (s.shown && s.index !== shownIndex) send(s.hostTab, { type: "retab:select", index: s.index });
    nativeLog(s.shown ? "overlay" : "overlay-failed");
  }, settings.showDelay);
});

function step(dir) {
  const s = session;
  if (!s) return;
  const n = s.tabs.length;
  s.index = (s.index + dir + n) % n;
  if (s.shown) send(s.hostTab, { type: "retab:select", index: s.index });
}

async function end(commit, index) {
  const s = session;
  if (!s) return;
  session = null;
  clearTimeout(s.timer);
  if (s.shown) send(s.hostTab, { type: "retab:hide" });
  if (deferredShot) {
    const { tabId, raw } = deferredShot;
    deferredShot = null;
    setTimeout(() => storeShot(tabId, raw).catch(() => {}), 0);
  }
  if (!commit) return;
  const target = s.tabs[index ?? s.index];
  if (target && target.id !== s.hostTab) {
    const ok = await browser.tabs.update(target.id, { active: true }).then(() => true, () => false);
    nativeLog(ok ? "switched" : "switch-failed");
  }
}

const stepQ = serial(step);
const commit = serial((index) => end(true, index));
const cancel = serial(() => end(false));

// ------------------------------------------------------------ native link
// Safari doesn't deliver app-initiated messages to web extensions, so we
// long-poll the native handler, which relays the Retab app's key commands.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCommand(cmd) {
  const dir = cmd.endsWith(".prev") ? -1 : 1;
  if (cmd.startsWith("start")) start(dir);
  else if (cmd.startsWith("step")) stepQ(dir);
  else if (cmd === "commit") commit();
  else if (cmd === "cancel") cancel();
}

// Two polls stay open so one is always waiting while Safari issues the next;
// both can receive the same command, so each is run once by its seq.
let cursor = null; // seq of the last command run; null = only new ones

function handleReply(res) {
  if (!res) return;
  for (const [seq, cmd] of res.events || []) {
    if (cursor !== null && seq <= cursor) continue;
    cursor = seq;
    runCommand(cmd);
  }
  if (typeof res.seq === "number" && (cursor === null || res.seq > cursor)) cursor = res.seq;
}

// A healthy poll returns within a few seconds (the handler times idle slots
// out). One that hangs, e.g. Safari never settling it after replacing the
// native process, is abandoned so the page can't go deaf; a late reply is
// harmless since commands are deduplicated by seq.
const POLL_STALL_MS = 20000;

async function pollNative(slot) {
  for (;;) {
    let stall;
    try {
      const reply = browser.runtime.sendNativeMessage(APP_ID, { event: "poll", id: POLLER_ID, slot, after: cursor });
      reply.then(handleReply, () => {});
      await Promise.race([reply, new Promise((_, reject) => {
        stall = setTimeout(() => reject(new Error("poll stalled")), POLL_STALL_MS);
      })]);
    } catch {
      nativeLog("poll-error");
      await sleep(1000);
    } finally {
      clearTimeout(stall);
    }
  }
}

// Chromium lets the host push messages, so one long-lived port replaces the
// polling. The open port also keeps the MV3 service worker alive.
function connectNative() {
  port = browser.runtime.connectNative(APP_ID);
  port.onMessage.addListener((msg) => msg && msg.cmd && runCommand(msg.cmd));
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connectNative, 1000);
  });
}

// ----------------------------------------------------------------- events

browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  touch(windowId, tabId);
  scheduleCapture(windowId, tabId);
  if (session && session.windowId === windowId && tabId !== session.hostTab) cancel();
});

browser.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.favIconUrl) rememberIcon(tabId, change.favIconUrl);
  if (change.status === "complete" && tab.active) scheduleCapture(tab.windowId, tabId, 250);
  if (change.audible === false && tab.active) scheduleCapture(tab.windowId, tabId);
});

browser.tabs.onCreated.addListener((tab) => {
  const list = mru.get(tab.windowId) || [];
  if (!list.includes(tab.id)) list.push(tab.id);
  mru.set(tab.windowId, list);
});

browser.tabs.onRemoved.addListener((tabId) => {
  forget(tabId);
  if (session && session.tabs.some((t) => t.id === tabId)) cancel();
});

browser.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  forget(tabId);
  const list = mru.get(newWindowId) || [];
  list.push(tabId);
  mru.set(newWindowId, list);
});

browser.windows.onRemoved.addListener((windowId) => {
  mru.delete(windowId);
  persist();
});

browser.windows.onFocusChanged.addListener(async (windowId) => {
  if (session && windowId !== session.windowId) cancel();
  if (windowId === browser.windows.WINDOW_ID_NONE) return;
  const [active] = await browser.tabs.query({ windowId, active: true }).catch(() => []);
  if (active) scheduleCapture(windowId, active.id);
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || !sender.tab) return;
  if (msg.type === "retab:favicon") rememberIcon(sender.tab.id, msg.url);
  else if (msg.type === "retab:pick") commit(msg.index);
  else if (msg.type === "retab:hover" && session) session.index = msg.index;
  else if (msg.type === "retab:release") commit();
  else if (msg.type === "retab:escape") cancel();
});

// Poll right away: key commands must reach this page even if init stalls.
// Until init finishes, the MRU order is rebuilt from the tabs on first use.
if (CHROMIUM) connectNative();
else { pollNative(0); pollNative(1); }
nativeLog("boot");
init().catch(() => nativeLog("init-error"));
