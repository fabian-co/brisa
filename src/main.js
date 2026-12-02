import "@xterm/xterm/css/xterm.css";
import "./style.css";

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { invoke, Channel } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  settings,
  saveSettings,
  terminalOptions,
  ensureFontLoaded,
  initSettings,
  isSettingsOpen,
  closeSettings,
  toggleSettings,
} from "./settings.js";

const appWindow = getCurrentWindow();
const tabsEl = document.getElementById("tabs");
const panesEl = document.getElementById("panes");
const toastEl = document.getElementById("toast");

const THEME = {
  background: "#101116",
  foreground: "#d4d7e0",
  cursor: "#e8e9ee",
  cursorAccent: "#101116",
  selectionBackground: "rgba(134, 168, 240, 0.30)",
  selectionInactiveBackground: "rgba(134, 168, 240, 0.16)",
  scrollbarSliderBackground: "rgba(255, 255, 255, 0.07)",
  scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.14)",
  scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.20)",
  black: "#23252e",
  red: "#ec7a8a",
  green: "#9fd49a",
  yellow: "#e9cf94",
  blue: "#86a8f0",
  magenta: "#c3a2f0",
  cyan: "#86d2cc",
  white: "#c4c8d4",
  brightBlack: "#4f5363",
  brightRed: "#f597a4",
  brightGreen: "#b6e3b1",
  brightYellow: "#f2dcab",
  brightBlue: "#a2bdf6",
  brightMagenta: "#d4baf6",
  brightCyan: "#a3e0da",
  brightWhite: "#eef0f6",
};

/** @type {Array<{id:number|null, term:Terminal, fit:FitAddon, pane:HTMLElement, title:string, alive:boolean}>} */
const sessions = [];
let active = null;

// ───────────────────────── sesiones ─────────────────────────

async function newSession() {
  const pane = document.createElement("div");
  pane.className = "pane";
  panesEl.appendChild(pane);

  const term = new Terminal({
    ...terminalOptions(),
    cursorWidth: 2,
    scrollback: 20000,
    smoothScrollDuration: 0,
    allowProposedApi: true,
    rescaleOverlappingGlyphs: true,
    windowsPty: { backend: "conpty" },
    theme: THEME,
  });

  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(
    new WebLinksAddon((ev, uri) => {
      if (ev.ctrlKey) openUrl(uri).catch(() => {});
    }),
  );

  const s = { id: null, term, fit, pane, title: "PowerShell", alive: true };
  sessions.push(s);
  activate(s);

  term.open(pane);
  try {
    const gl = new WebglAddon();
    gl.onContextLoss(() => gl.dispose());
    term.loadAddon(gl);
  } catch {
    /* sin WebGL: xterm usa el renderer DOM */
  }
  fit.fit();

  term.onData((data) => send(s, data));
  term.onResize(({ cols, rows }) => {
    if (s.id) invoke("pty_resize", { id: s.id, cols, rows }).catch(() => {});
  });
  term.onTitleChange((t) => {
    s.title = cleanTitle(t);
    renderTabs();
  });

  // Copiar al seleccionar: al soltar el ratón tras arrastrar / doble clic.
  pane.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    window.addEventListener(
      "mouseup",
      () => setTimeout(() => settings.copyOnSelect && s.alive && term.hasSelection() && copy(s, { keep: true }), 0),
      { once: true },
    );
  });

  // Clic derecho: copia si hay selección, si no pega (como Windows Terminal).
  pane.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (term.hasSelection()) copy(s);
    else paste(s);
  });

  const channel = new Channel();
  channel.onmessage = (msg) => {
    if (msg.event === "output") term.write(msg.data);
    else if (msg.event === "exit") removeSession(s);
  };

  const { cols, rows } = term;
  try {
    s.id = await invoke("pty_spawn", { cols, rows, onEvent: channel });
    if (s.queue) {
      send(s, s.queue);
      s.queue = "";
    }
    if (term.cols !== cols || term.rows !== rows) {
      invoke("pty_resize", { id: s.id, cols: term.cols, rows: term.rows }).catch(() => {});
    }
  } catch (err) {
    term.write(`\r\n\x1b[31mNo se pudo iniciar la shell: ${err}\x1b[0m\r\n`);
  }
  renderTabs();
  term.focus();
}

function activate(s) {
  active = s;
  for (const x of sessions) x.pane.classList.toggle("active", x === s);
  renderTabs();
  requestAnimationFrame(() => {
    if (!s.alive) return;
    safeFit(s);
    s.term.focus();
  });
}

function closeSession(s) {
  if (s.id) invoke("pty_kill", { id: s.id }).catch(() => {});
  removeSession(s);
}

function removeSession(s) {
  if (!s.alive) return;
  s.alive = false;
  const idx = sessions.indexOf(s);
  sessions.splice(idx, 1);
  s.term.dispose();
  s.pane.remove();

  if (sessions.length === 0) {
    appWindow.close();
    return;
  }
  if (active === s) activate(sessions[Math.min(idx, sessions.length - 1)]);
  else renderTabs();
}

function cycle(dir) {
  if (sessions.length < 2) return;
  const i = sessions.indexOf(active);
  activate(sessions[(i + dir + sessions.length) % sessions.length]);
}

function send(s, data) {
  // Antes de que exista el PTY (p. ej. la respuesta a ESC[6n de ConPTY) se encola.
  if (!s.id) {
    s.queue = (s.queue || "") + data;
    return;
  }
  invoke("pty_write", { id: s.id, data }).catch(() => {});
}

function safeFit(s) {
  try {
    s.fit.fit();
  } catch {
    /* panel sin tamaño todavía */
  }
}

function cleanTitle(t) {
  t = (t || "").trim();
  if (/[\\/]/.test(t) && /\.exe$/i.test(t)) t = t.split(/[\\/]/).pop().replace(/\.exe$/i, "");
  if (/^powershell$/i.test(t)) t = "PowerShell";
  return t || "PowerShell";
}

// ───────────────────────── portapapeles ─────────────────────────

/**
 * Copia la selección. Con `keep` la selección sigue visible (copiar al
 * seleccionar); sin él se limpia, así un segundo Ctrl+C llega a la shell.
 */
async function copy(s, { keep = false } = {}) {
  const text = s.term.getSelection();
  if (!text) return;
  try {
    await writeText(text);
    if (!keep) s.term.clearSelection();
    toast("Texto copiado");
  } catch {
    toast("No se pudo copiar");
  }
}

async function paste(s) {
  let text = "";
  try {
    text = await readText();
  } catch {
    /* el portapapeles no tiene texto (p. ej. una imagen) */
  }
  if (text) s.term.paste(text);
  else send(s, "\x16"); // Ctrl+V real: deja que la app (p. ej. Claude Code) lo maneje
  s.term.focus();
}

let toastTimer;
function toast(msg) {
  toastEl.innerHTML = '<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg>';
  toastEl.append(msg);
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1100);
}

// ───────────────────────── tamaño de fuente ─────────────────────────

function zoom(delta) {
  settings.fontSize = delta === 0 ? 14 : Math.min(28, Math.max(9, settings.fontSize + delta));
  saveSettings();
  applySettings();
}

/** Aplica la configuración actual a todas las sesiones abiertas. */
function applySettings() {
  const opts = terminalOptions();
  for (const s of sessions) {
    for (const [k, v] of Object.entries(opts)) if (s.term.options[k] !== v) s.term.options[k] = v;
  }
  if (active) safeFit(active);
}

// ───────────────────────── pestañas ─────────────────────────

function renderTabs() {
  tabsEl.replaceChildren(
    ...sessions.map((s, i) => {
      const tab = document.createElement("div");
      tab.className = "tab" + (s === active ? " active" : "");
      tab.title = s.title;

      const label = document.createElement("span");
      label.className = "tab-title";
      label.textContent = s.title;

      const close = document.createElement("button");
      close.className = "tab-close";
      close.setAttribute("aria-label", "Cerrar sesión");
      close.innerHTML = '<svg viewBox="0 0 16 16"><path d="M5 5l6 6M11 5l-6 6"/></svg>';
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        closeSession(s);
      });

      tab.append(label, close);
      tab.addEventListener("mousedown", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeSession(s);
        } else if (e.button === 0) activate(s);
      });
      tab.dataset.index = String(i + 1);
      return tab;
    }),
  );
}

// ───────────────────────── atajos ─────────────────────────

window.addEventListener(
  "keydown",
  (e) => {
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;

    if (ctrl && k === ",") {
      e.preventDefault();
      e.stopPropagation();
      toggleSettings();
      if (!isSettingsOpen()) active?.term.focus();
      return;
    }
    if (isSettingsOpen()) {
      if (k === "escape") {
        e.preventDefault();
        closeSettings();
        active?.term.focus();
      }
      return; // el panel recibe el teclado con normalidad
    }

    const s = active;
    if (!s) return;
    let handled = true;

    if (ctrl && k === "c" && s.term.hasSelection()) copy(s); // sin selección, Ctrl+C llega a la shell
    else if (ctrl && k === "v") paste(s);
    else if (ctrl && e.shiftKey && k === "t") newSession();
    else if (ctrl && e.shiftKey && k === "w") closeSession(s);
    else if (ctrl && k === "tab") cycle(e.shiftKey ? -1 : 1);
    else if (ctrl && !e.shiftKey && /^[1-9]$/.test(e.key)) {
      const target = sessions[Number(e.key) - 1];
      if (target) activate(target);
    } else if (ctrl && (k === "=" || k === "+")) zoom(1);
    else if (ctrl && k === "-") zoom(-1);
    else if (ctrl && k === "0") zoom(0);
    // Shift+Enter → Alt+Enter: salto de línea en Claude Code sin enviar el mensaje.
    else if (e.shiftKey && !e.ctrlKey && !e.altKey && k === "enter") send(s, "\x1b\r");
    else handled = false;

    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true,
);

panesEl.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    zoom(e.deltaY < 0 ? 1 : -1);
  },
  { capture: true, passive: false },
);

document.addEventListener("contextmenu", (e) => e.preventDefault());

// ───────────────────────── ventana ─────────────────────────

document.getElementById("new-tab").addEventListener("click", () => newSession());
document.getElementById("open-settings").addEventListener("click", () => {
  toggleSettings();
  if (!isSettingsOpen()) active?.term.focus();
});
initSettings(applySettings);
panesEl.addEventListener("mousedown", () => isSettingsOpen() && closeSettings(), true);
document.getElementById("win-min").addEventListener("click", () => appWindow.minimize());
document.getElementById("win-max").addEventListener("click", () => appWindow.toggleMaximize());
document.getElementById("win-close").addEventListener("click", () => appWindow.close());

const maxBtn = document.getElementById("win-max");
const ICON_MAX = '<svg viewBox="0 0 16 16"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/></svg>';
const ICON_RESTORE =
  '<svg viewBox="0 0 16 16"><rect x="4" y="6" width="6" height="6" rx="1"/><path d="M6.5 4h4.5a1 1 0 0 1 1 1v4.5"/></svg>';
async function syncMaxIcon() {
  const max = await appWindow.isMaximized().catch(() => false);
  maxBtn.innerHTML = max ? ICON_RESTORE : ICON_MAX;
  document.body.classList.toggle("maximized", max);
}
appWindow.onResized(syncMaxIcon);

let fitQueued = false;
new ResizeObserver(() => {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(() => {
    fitQueued = false;
    if (active) safeFit(active);
  });
}).observe(panesEl);

window.addEventListener("focus", () => {
  if (!isSettingsOpen()) active?.term.focus();
});

// ───────────────────────── inicio ─────────────────────────

(async () => {
  await ensureFontLoaded();
  syncMaxIcon();
  newSession();
})();
