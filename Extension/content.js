// Retab content script: renders the switcher overlay inside the active tab and
// reports the page favicon. Everything is drawn in a closed shadow root with a
// constructed stylesheet and canvas-painted images so page CSS and CSP can't
// interfere.

if (typeof browser === "undefined") globalThis.browser = chrome;

(() => {
  if (window.top !== window || window.__retabLoaded) return;
  window.__retabLoaded = true;

  // ------------------------------------------------------------- favicon

  function reportFavicon() {
    if (!/^https?:$/.test(location.protocol)) return;
    const links = [...document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]')];
    const size = (l) => parseInt((l.getAttribute("sizes") || "").split("x")[0], 10) || (l.rel.includes("apple") ? 180 : 16);
    // Prefer something close to 32-64px, then larger, then anything.
    links.sort((a, b) => Math.abs(size(a) - 48) - Math.abs(size(b) - 48));
    const url = links[0] ? links[0].href : new URL("/favicon.ico", location.origin).href;
    browser.runtime.sendMessage({ type: "retab:favicon", url }).catch(() => {});
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", reportFavicon, { once: true });
  else reportFavicon();

  // ------------------------------------------------------------- overlay

  const CSS = `
    :host { all: initial; }
    .backdrop {
      position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
      pointer-events: none; z-index: 2147483647;
    }
    .panel {
      pointer-events: auto;
      max-width: calc(100vw - 48px);
      box-sizing: border-box;
      padding: 18px;
      border-radius: 26px;
      background: rgba(28, 28, 30, 0.72);
      -webkit-backdrop-filter: blur(28px) saturate(170%);
      backdrop-filter: blur(28px) saturate(170%);
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 24px 70px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      font: 600 14px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
      color: #fff;
      animation: pop 140ms cubic-bezier(.2, .9, .3, 1.2);
    }
    @keyframes pop { from { opacity: 0; transform: scale(.96); } to { opacity: 1; transform: none; } }
    .row {
      position: relative; display: grid; grid-template-columns: repeat(var(--cols), var(--w));
      gap: 8px; overflow: hidden; scroll-behavior: smooth;
    }
    .card {
      flex: 0 0 auto; box-sizing: border-box; width: var(--w); padding: 10px 10px 12px;
      border-radius: 16px; cursor: default; transition: background-color 90ms ease;
    }
    .card.sel { background: var(--accent); box-shadow: 0 6px 20px color-mix(in srgb, var(--accent) 35%, transparent); }
    .card:not(.sel):hover { background: rgba(255, 255, 255, 0.07); }
    .thumb {
      position: relative; width: 100%; aspect-ratio: var(--ar); border-radius: 9px; overflow: hidden;
      background: rgba(255, 255, 255, 0.06); box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.08);
    }
    .thumb canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
    .thumb .ph {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      font-size: 34px; font-weight: 700; color: rgba(255, 255, 255, 0.55);
    }
    .label { display: flex; align-items: center; gap: 8px; margin-top: 11px; padding: 0 2px; min-width: 0; }
    .label canvas, .label .dot { flex: 0 0 auto; width: 18px; height: 18px; border-radius: 4px; }
    .label .dot { display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; }
    .title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (prefers-color-scheme: light) {
      .panel { background: rgba(40, 40, 44, 0.66); }
    }
  `;

  const MIN_CARD = 120;
  let host = null, root = null, cards = [], row = null, items = [], index = 0;

  function el(tag, cls, parent) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }

  function hue(str) {
    let h = 0;
    for (const c of str) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 360;
  }

  // data URL -> bitmap without touching the network or img-src CSP.
  async function bitmap(dataUrl) {
    const [head, b64] = dataUrl.split(",");
    const mime = (head.match(/data:([^;]+)/) || [])[1] || "image/png";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return createImageBitmap(new Blob([bytes], { type: mime }));
  }

  async function paint(canvas, dataUrl, cover) {
    try {
      const bmp = await bitmap(dataUrl);
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth || 18, h = canvas.clientHeight || 18;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      if (cover) {
        // object-fit: cover, anchored to the top of the page
        const s = Math.max(canvas.width / bmp.width, canvas.height / bmp.height);
        const dw = bmp.width * s, dh = bmp.height * s;
        ctx.drawImage(bmp, (canvas.width - dw) / 2, 0, dw, dh);
      } else {
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      }
      bmp.close && bmp.close();
      return true;
    } catch {
      return false;
    }
  }

  function initial(item) {
    return (item.host || item.title || "?").trim().charAt(0).toUpperCase();
  }

  function show(list, sel, accent) {
    hide();
    items = list;
    index = sel;
    host = document.createElement("retab-overlay");
    host.style.setProperty("all", "initial", "important");
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("z-index", "2147483647", "important");
    root = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];

    const vw = window.innerWidth, vh = window.innerHeight;
    // Up to 5 tabs sit in one row; more split into two rows, with the cards
    // shrinking to fit. Past what two rows can hold, the grid scrolls by row.
    const fit = Math.max(1, Math.floor((vw - 120) / (MIN_CARD + 8)));
    const cols = Math.min(list.length <= 5 ? list.length : Math.ceil(list.length / 2), fit);
    const cardW = Math.max(MIN_CARD, Math.min(230, Math.floor((vw - 120) / cols) - 8));
    const ar = Math.min(1.9, Math.max(1.2, vw / Math.max(vh, 1)));

    const backdrop = el("div", "backdrop", root);
    const panel = el("div", "panel", backdrop);
    panel.style.setProperty("--w", cardW + "px");
    panel.style.setProperty("--cols", String(cols));
    panel.style.setProperty("--accent", accent || "#F2711C");
    panel.style.setProperty("--ar", String(ar));
    row = el("div", "row", panel);
    const jobs = []; // canvases need layout size, so paint after attaching

    cards = list.map((item, i) => {
      const card = el("div", "card", row);
      const thumb = el("div", "thumb", card);
      const label = el("div", "label", card);
      const h = hue(item.host || item.title);

      const ph = el("div", "ph", thumb);
      ph.textContent = initial(item);
      thumb.style.background = `linear-gradient(135deg, hsl(${h} 45% 30%), hsl(${(h + 40) % 360} 45% 18%))`;
      if (item.thumb) {
        const c = el("canvas", "", thumb);
        jobs.push(() => paint(c, item.thumb, true).then((ok) => { if (ok) ph.remove(); else c.remove(); }));
      }

      const dot = el("div", "dot", label);
      dot.textContent = initial(item);
      dot.style.background = `hsl(${h} 55% 45%)`;
      if (item.icon) {
        const c = el("canvas", "", label);
        label.insertBefore(c, dot);
        c.style.visibility = "hidden";
        jobs.push(() => paint(c, item.icon, false).then((ok) => {
          if (ok) { c.style.visibility = ""; dot.remove(); } else c.remove();
        }));
      }
      const title = el("div", "title", label);
      title.textContent = item.title;

      card.addEventListener("mousemove", () => {
        if (index !== i) { select(i); browser.runtime.sendMessage({ type: "retab:hover", index: i }).catch(() => {}); }
      });
      card.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        browser.runtime.sendMessage({ type: "retab:pick", index: i }).catch(() => {});
      });
      return card;
    });

    (document.documentElement || document.body).appendChild(host);
    if (cards.length > cols * 2) row.style.maxHeight = cards[cols * 2].offsetTop - 8 + "px";
    select(index);
    jobs.forEach((job) => job());
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("keydown", onKeyDown, true);
  }

  function select(i) {
    if (!cards.length) return;
    cards[index] && cards[index].classList.remove("sel");
    index = i;
    const card = cards[index];
    card.classList.add("sel");
    // Scroll whole rows, only as far as needed to bring the selection in.
    if (card.offsetTop < row.scrollTop) row.scrollTop = card.offsetTop;
    else if (card.offsetTop + card.offsetHeight > row.scrollTop + row.clientHeight) {
      row.scrollTop = card.offsetTop + card.offsetHeight - row.clientHeight;
    }
  }

  function hide() {
    if (host) host.remove();
    host = root = row = null;
    cards = [];
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("keydown", onKeyDown, true);
  }

  // Backup path: if the page itself has focus we also see Control go up.
  function onKeyUp(e) {
    if (e.key === "Control") browser.runtime.sendMessage({ type: "retab:release" }).catch(() => {});
  }
  function onKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      browser.runtime.sendMessage({ type: "retab:escape" }).catch(() => {});
    }
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== "string") return;
    if (msg.type === "retab:show") { show(msg.items, msg.index, msg.accent); return Promise.resolve(true); }
    if (msg.type === "retab:select") { select(msg.index); return Promise.resolve(true); }
    if (msg.type === "retab:hide") { hide(); return Promise.resolve(true); }
  });

  document.addEventListener("visibilitychange", () => { if (document.hidden) hide(); });
})();
