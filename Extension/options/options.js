// Retab settings page. Values live in browser.storage.local; the background
// script picks up changes immediately.

if (typeof browser === "undefined") globalThis.browser = chrome;

const DEFAULTS = { enabled: true, accent: "#F2711C", showDelay: 60 };
const COLOURS = [
  ["Orange", "#F2711C"],
  ["Red", "#E5484D"],
  ["Pink", "#E54696"],
  ["Purple", "#8E4EC6"],
  ["Blue", "#0A84FF"],
  ["Teal", "#12A594"],
  ["Green", "#30A46C"],
  ["Graphite", "#6F6F78"],
];

const $ = (id) => document.getElementById(id);
const save = (values) => browser.storage.local.set(values);

function renderAccent(accent) {
  document.documentElement.style.setProperty("--accent", accent);
  for (const b of $("swatches").children) {
    b.setAttribute("aria-checked", String(b.dataset.colour.toLowerCase() === accent.toLowerCase()));
  }
}

function renderDelay(ms) {
  $("showDelay").value = ms;
  $("showDelayValue").textContent = ms === 0 ? "Immediately" : `${ms} ms`;
}

async function init() {
  const s = { ...DEFAULTS, ...(await browser.storage.local.get(Object.keys(DEFAULTS))) };

  $("enabled").checked = s.enabled;
  $("enabled").addEventListener("change", (e) => save({ enabled: e.target.checked }));

  for (const [name, colour] of COLOURS) {
    const b = document.createElement("button");
    b.type = "button";
    b.role = "radio";
    b.title = name;
    b.setAttribute("aria-label", name);
    b.dataset.colour = colour;
    b.style.setProperty("--c", colour);
    b.addEventListener("click", () => { renderAccent(colour); save({ accent: colour }); });
    $("swatches").appendChild(b);
  }
  renderAccent(s.accent);

  renderDelay(s.showDelay);
  $("showDelay").addEventListener("input", (e) => {
    const ms = Number(e.target.value);
    renderDelay(ms);
    save({ showDelay: ms });
  });
}

init();
