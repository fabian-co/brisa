import "@xterm/xterm/css/xterm.css";
import "./style.css";

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { invoke, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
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
  openSettings,
} from "./settings.js";
import { getShells, resolveShell, shellBadge } from "./shells.js";
import { mark, trackTab, startupLaunched } from "./startup.js";
import { warmGpu } from "./gpu.js";

mark("main.js: módulos cargados");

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

/**
 * Abre una pestaña. `shellId` elige la shell (por defecto la de configuración),
 * `cwd` el directorio inicial y `focus` si se muestra al crearla. Con `shell`
 * ya resuelta, la pestaña se añade sin esperar (al restaurar, en orden). Con
 * `adopt` (la pestaña activa del arranque) usa la shell que Rust ya lanzó, si
 * coincide (ver boot.rs).
 */
async function newSession({ shellId, shell, cwd, focus = true, adopt = false } = {}) {
  shell ??= await resolveShell(shellId || settings.defaultShell);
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

  const s = {
    id: null,
    term,
    fit,
    pane,
    shell,
    title: shell.name,
    cwd: cwd || null, // se actualiza con cada `cd` (ver trackCwd)
    alive: true,
    // actividad: "idle" | "busy" (trabajando) | "done" (terminó, sin ver)
    state: "idle",
    lastOut: 0,
    burstStart: 0,
    lastInput: 0,
    ignoreUntil: performance.now() + 2000, // arranque de la shell
    quietTimer: 0,
  };
  sessions.push(s);
  s.boot = trackTab(`tab ${sessions.length} (${shell.name})`);
  if (focus || !active) activate(s);
  else renderTabs();
  saveWorkspace();

  trackCwd(s);
  term.open(pane);
  fit.fit();
  s.boot?.step("xterm abierto");

  term.onData((data) => {
    s.lastInput = performance.now();
    if (s.state === "done") setState(s, "idle");
    send(s, data);
  });
  term.onResize(({ cols, rows }) => {
    s.ignoreUntil = performance.now() + 800; // el redibujado tras redimensionar no es "trabajo"
    if (s.id) invoke("pty_resize", { id: s.id, cols, rows }).catch(() => {});
  });
  term.onCursorMove(() => s.pendingPaste && positionPasteChip(s));
  term.onRender(() => s.pendingPaste && positionPasteChip(s));
  term.onTitleChange((t) => {
    const title = cleanTitle(t, s.shell.name);
    if (title === s.title) return; // Claude Code anima el título: no redibujar por eso
    s.title = title;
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
    if (msg.event === "output") {
      term.write(msg.data);
      noteOutput(s);
      s.boot?.output();
    }
    else if (msg.event === "exit") removeSession(s);
  };

  // La shell arranca con el renderer DOM; WebGL se activa cuando ya se ve el
  // primer prompt (ver gpu.js): despertar la GPU puede congelar la página y la
  // comunicación con Rust hasta 1,5 s, y así no retrasa la terminal.
  const { cols, rows } = term;
  if (adopt) bootSize = { cols, rows };
  try {
    s.id = await invoke("pty_spawn", { cols, rows, shell, cwd: cwd || null, adopt, onEvent: channel });
    s.boot?.step("shell lanzada (pty_spawn)");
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
  firstPromptShown.then(warmGpu).then(() => enableWebgl(s));
  renderTabs();
  if (s === active) term.focus();
  return s;
}

function enableWebgl(s) {
  if (!s.alive) return;
  try {
    const gl = new WebglAddon();
    gl.onContextLoss(() => gl.dispose());
    s.term.loadAddon(gl);
  } catch {
    return; /* sin WebGL: se queda el renderer DOM */
  }
  safeFit(s); // las celdas de WebGL pueden medir distinto que las del DOM
  s.boot?.step("WebGL activado");
}

function activate(s) {
  active = s;
  if (s.state === "done") s.state = "idle"; // ya lo está viendo
  for (const x of sessions) x.pane.classList.toggle("active", x === s);
  renderTabs();
  saveWorkspace();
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

/** Cierra la pestaña, preguntando antes si su shell tiene programas en marcha. */
async function requestClose(s) {
  if (!s.alive || s.closing) return;
  s.closing = true;
  try {
    const [busy] = await busyTabs([s]);
    if (busy) {
      const ok = await confirmClose({
        title: "¿Cerrar la pestaña?",
        text: "Hay un proceso en ejecución en esta pestaña. Si la cierras, se detendrá.",
        tabs: [{ tab: s.title, processes: busy.processes }],
        action: "Cerrar pestaña",
      });
      if (!ok) return;
    }
    if (s.alive) closeSession(s);
  } finally {
    s.closing = false;
  }
}

/** Pestañas de `list` con programas en marcha: `[{ s, processes }]`. */
async function busyTabs(list) {
  if (!settings.confirmClose) return [];
  const ids = list.filter((s) => s.alive && s.id).map((s) => s.id);
  if (!ids.length) return [];
  try {
    const busy = await invoke("pty_busy", { ids });
    return busy.map((b) => ({ s: sessions.find((s) => s.id === b.id), processes: b.processes })).filter((b) => b.s);
  } catch {
    return [];
  }
}

// ───────────────────────── diálogo de confirmación ─────────────────────────

const confirmEl = document.getElementById("confirm");
const confirmOk = confirmEl.querySelector(".confirm-ok");
const confirmCancel = confirmEl.querySelector(".confirm-cancel");
let confirmResolve = null;

function isConfirmOpen() {
  return confirmResolve !== null;
}

function answerConfirm(ok) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  confirmEl.classList.remove("open");
  active?.term.focus();
  resolve(ok);
}

/** Muestra el aviso y se resuelve con `true` si el usuario confirma. */
function confirmClose({ title, text, tabs, action }) {
  answerConfirm(false);
  closeMenu();
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-text").textContent = text;
  const exe = (n) => n.replace(/\.exe$/i, "");
  document.getElementById("confirm-list").replaceChildren(
    ...tabs.map(({ tab, processes }) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "confirm-tab";
      name.textContent = tab;
      const procs = document.createElement("span");
      procs.className = "confirm-procs";
      const shown = processes.slice(0, 3).map(exe).join(", ");
      procs.textContent = processes.length > 3 ? `${shown} y ${processes.length - 3} más` : shown;
      li.append(name, procs);
      return li;
    }),
  );
  confirmOk.textContent = action;
  confirmEl.classList.add("open");
  confirmOk.focus();
  return new Promise((resolve) => (confirmResolve = resolve));
}

confirmOk.addEventListener("click", () => answerConfirm(true));
confirmCancel.addEventListener("click", () => answerConfirm(false));
confirmEl.addEventListener("mousedown", (e) => e.target === confirmEl && answerConfirm(false));

function removeSession(s) {
  if (!s.alive) return;
  s.alive = false;
  clearTimeout(s.quietTimer);
  const idx = sessions.indexOf(s);
  sessions.splice(idx, 1);
  s.term.dispose();
  s.pane.remove();

  if (sessions.length === 0) {
    // Se conserva lo último guardado (esta pestaña): la próxima vez se reabre ahí.
    appWindow.close();
    return;
  }
  if (active === s) activate(sessions[Math.min(idx, sessions.length - 1)]);
  else renderTabs();
  saveWorkspace();
}

// ───────────────────────── última sesión ─────────────────────────
//
// Se guardan las pestañas abiertas (shell + carpeta actual) y cuál estaba
// activa. Al arrancar, si así está configurado, se vuelven a abrir igual.

const WORKSPACE_KEY = "brisa.workspace";
let restoring = false;
let lastSaved = "";

function saveWorkspace() {
  if (restoring || !sessions.length) return;
  saveBootHint();
  const data = JSON.stringify({
    tabs: sessions.map((s) => ({ shell: s.shell.id, cwd: s.cwd })),
    active: Math.max(0, sessions.indexOf(active)),
  });
  if (data === lastSaved) return;
  lastSaved = data;
  localStorage.setItem(WORKSPACE_KEY, data);
}

// Pista para el próximo arranque: Rust lanza la shell de la pestaña que quedará
// activa mientras se crea la ventana (ver boot.rs). El tamaño es el que tuvo la
// pestaña al arrancar, porque la ventana siempre se abre igual.
let bootSize = null;
let lastHint = "";

function saveBootHint() {
  if (!active || !bootSize) return;
  const restore = settings.startup === "restore";
  const hint = {
    shell: restore ? active.shell.id : null,
    cwd: restore ? active.cwd : null,
    defaultShell: settings.defaultShell,
    ...bootSize,
  };
  const data = JSON.stringify(hint);
  if (data === lastHint) return;
  lastHint = data;
  invoke("save_boot_hint", { hint }).catch(() => {});
}

function loadWorkspace() {
  try {
    const w = JSON.parse(localStorage.getItem(WORKSPACE_KEY) || "null");
    if (w && Array.isArray(w.tabs) && w.tabs.length) return w;
  } catch {
    /* guardado corrupto: empezar de cero */
  }
  return null;
}

let promptShown;
/** Se resuelve con el primer prompt de cualquier pestaña (o a los 3 s, por si la shell no lo informa). */
const firstPromptShown = new Promise((r) => (promptShown = r));
setTimeout(() => promptShown(), 3000);

/**
 * Escucha el directorio actual que informa la shell: OSC 9;9 (Windows Terminal,
 * la integración que inyecta Brisa, Oh My Posh) u OSC 7 (Nushell, Starship…).
 */
function trackCwd(s) {
  const update = (raw) => {
    s.boot?.prompt(); // cada prompt informa del directorio: el primero marca "lista"
    promptShown();
    const cwd = normalizeCwd(raw, s.shell.kind);
    if (cwd && cwd !== s.cwd) {
      s.cwd = cwd;
      saveWorkspace();
    }
  };
  s.term.parser.registerOscHandler(9, (data) => {
    if (!data.startsWith("9;")) return false; // otros OSC 9 (progreso, avisos…)
    update(data.slice(2));
    return true;
  });
  s.term.parser.registerOscHandler(7, (data) => {
    const m = data.match(/^file:\/\/[^/]*(\/.*)$/);
    if (m) {
      try {
        update(decodeURIComponent(m[1]));
      } catch {
        update(m[1]);
      }
    }
    return true;
  });
}

/** Ruta de Windows (C:\…) a partir de lo que informa la shell; en WSL se deja la de Linux. */
function normalizeCwd(raw, kind) {
  let p = String(raw || "").trim().replace(/^"(.*)"$/, "$1");
  if (!p) return null;
  if (kind === "wsl") return p;
  const msys = p.match(/^\/([a-z])(\/.*)?$/i); // Git Bash / MSYS2: /c/Users/…
  if ((kind === "git" || kind === "msys2") && msys) p = `${msys[1].toUpperCase()}:${msys[2] || "/"}`;
  else if (/^\/[a-z]:/i.test(p)) p = p.slice(1); // file:///C:/…
  if (/^[a-z]:/i.test(p)) p = p.replace(/\//g, "\\");
  return p;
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

function cleanTitle(t, fallback = "PowerShell") {
  // Quitar el spinner/estrella con que Claude Code prefija el título (ya mostramos el nuestro).
  t = (t || "").replace(/^[⠀-⣿✢-✽·*•\s]+/u, "").trim();
  if (/[\\/]/.test(t) && /\.exe$/i.test(t)) t = t.split(/[\\/]/).pop().replace(/\.exe$/i, "");
  if (/^powershell$/i.test(t)) t = "PowerShell";
  return t || fallback;
}

// ───────────────────────── actividad de las pestañas ─────────────────────────

const BUSY_AFTER = 1200; // ms de salida continua para considerar que está trabajando
const BURST_GAP = 1000; // un silencio mayor corta la ráfaga
const DONE_AFTER = 2500; // silencio tras trabajar => terminado
const ECHO_WINDOW = 250; // salida justo después de teclear = eco, no trabajo

function noteOutput(s) {
  const now = performance.now();
  const gap = now - s.lastOut;
  s.lastOut = now;
  if (now < s.ignoreUntil || now - s.lastInput < ECHO_WINDOW) return;
  if (gap > BURST_GAP) s.burstStart = now;

  if (s.state !== "busy" && now - s.burstStart >= BUSY_AFTER) setState(s, "busy");
  if (s.state === "busy") {
    clearTimeout(s.quietTimer);
    s.quietTimer = setTimeout(() => s.alive && setState(s, "done"), DONE_AFTER);
  }
}

function setState(s, state) {
  if (s.state === state) return;
  s.state = state;
  renderTabs();
  if (state === "done" && !document.hasFocus()) {
    appWindow.requestUserAttention(UserAttentionType.Informational).catch(() => {});
  }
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

/**
 * Pega lo que haya en el portapapeles: archivos copiados (sus rutas), texto o
 * una imagen (guardada como PNG temporal; se pega su ruta).
 */
async function paste(s) {
  let clip = null;
  try {
    clip = await invoke("clipboard_read");
  } catch {
    /* portapapeles ocupado por otra app */
  }
  if (clip?.kind === "files") insertPaths(s, clip.paths);
  else if (clip?.kind === "text") pasteText(s, clip.text);
  else if (clip?.kind === "image") insertPaths(s, [clip.path]);
  else send(s, "\x16"); // Ctrl+V real: deja que la app lo maneje
  s.term.focus();
}

// ───────────────────────── rutas de archivos ─────────────────────────
//
// Archivos arrastrados a la ventana o copiados en el Explorador se escriben
// como rutas completas, adaptadas a la shell (WSL: /mnt/c/…, Git Bash: C:/…)
// y entre comillas si hace falta. Dentro de una app con "bracketed paste"
// (Claude Code, Codex…) se pegan como pegado: así una imagen se adjunta y se
// muestra como [Image #1] en lugar de la ruta.

function shellPath(p, kind) {
  const drive = p.match(/^([a-z]):[\\/](.*)$/i);
  if (kind === "wsl" && drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
  if (kind === "git" || kind === "msys2" || kind === "sh") return p.replace(/\\/g, "/");
  return p;
}

function quotePath(p, kind, app) {
  if (!/[\s'"`$&()[\]{}^=;!+,~#@%|<>]/.test(p)) return p;
  if (app || kind === "cmd") return `"${p}"`; // convención de Windows Terminal
  if (kind === "powershell" || kind === "pwsh") return `'${p.replace(/'/g, "''")}'`;
  if (kind === "nu") return `"${p.replace(/["\\]/g, "\\$&")}"`;
  return `'${p.replace(/'/g, "'\\''")}'`; // bash, WSL
}

function insertPaths(s, paths) {
  if (!s?.alive || !paths?.length) return;
  const app = s.term.modes.bracketedPasteMode;
  const text = paths.map((p) => quotePath(shellPath(p, s.shell.kind), s.shell.kind, app)).join(" ");
  if (s.pendingPaste) pasteText(s, text);
  else s.term.paste(app ? text : `${text} `); // en la shell, un espacio para seguir escribiendo
  s.term.focus();
}

getCurrentWebview()
  .onDragDropEvent(({ payload }) => {
    const over = payload.type === "enter" || payload.type === "over";
    panesEl.classList.toggle("drop-target", over && !!active);
    if (payload.type === "drop") insertPaths(active, payload.paths);
  })
  .catch(() => {});

// ───────────────────────── pegado de varias líneas ─────────────────────────
//
// En shells sin "bracketed paste" (PowerShell, CMD…) cada salto de línea se
// ejecutaría al pegar. En su lugar se muestra una ficha "[Pasted · N líneas]"
// y el texto solo se envía (y se ve) al pulsar Enter. Las apps que gestionan
// el pegado (bash, Claude Code…) lo reciben tal cual.

function pasteText(s, text) {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (s.term.modes.bracketedPasteMode) {
    s.term.paste(normalized);
    return;
  }
  const body = normalized.replace(/\n+$/, ""); // un salto final no debe ejecutar nada
  if (!body.includes("\n") && !s.pendingPaste) {
    s.term.paste(body);
    return;
  }
  s.pendingPaste = s.pendingPaste ? `${s.pendingPaste}\n${body}` : body;
  showPasteChip(s);
}

function showPasteChip(s) {
  if (!s.pasteChip) {
    s.pasteChip = document.createElement("div");
    s.pasteChip.className = "paste-chip";
    s.pasteChip.innerHTML = `<span class="paste-token"></span><span class="paste-hint">Enter para pegar · Esc para cancelar</span>`;
    s.pane.appendChild(s.pasteChip);
  }
  const lines = s.pendingPaste.split("\n").length;
  s.pasteChip.querySelector(".paste-token").textContent = `[Pasted · ${lines} líneas]`;
  positionPasteChip(s);
}

function positionPasteChip(s) {
  const chip = s.pasteChip;
  const screen = s.pane.querySelector(".xterm-screen");
  if (!chip || !screen) return;
  const sr = screen.getBoundingClientRect();
  const pr = s.pane.getBoundingClientRect();
  const cellW = sr.width / s.term.cols;
  const cellH = sr.height / s.term.rows;
  const buf = s.term.buffer.active;
  chip.style.fontFamily = s.term.options.fontFamily;
  chip.style.fontSize = `${s.term.options.fontSize}px`;
  chip.style.height = `${cellH}px`;
  const maxLeft = pr.width - chip.offsetWidth - 8;
  chip.style.left = `${Math.max(0, Math.min(sr.left - pr.left + buf.cursorX * cellW, maxLeft))}px`;
  chip.style.top = `${sr.top - pr.top + buf.cursorY * cellH}px`;
}

function clearPaste(s) {
  s.pendingPaste = "";
  s.pasteChip?.remove();
  s.pasteChip = null;
}

function commitPaste(s) {
  const text = s.pendingPaste;
  clearPaste(s);
  s.lastInput = performance.now();
  send(s, text.replace(/\n/g, "\r") + "\r");
}

function nudgePasteHint(s) {
  const hint = s.pasteChip?.querySelector(".paste-hint");
  if (!hint) return;
  hint.classList.remove("nudge");
  void hint.offsetWidth;
  hint.classList.add("nudge");
}

let toastTimer;
document.addEventListener("brisa:toast", (e) => toast(e.detail));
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
  invoke("mcp_set_enabled", { enabled: settings.mcpEnabled }).catch(() => {});
  saveBootHint(); // la shell predeterminada o el modo de inicio pueden haber cambiado
}

// ───────────────────────── pestañas ─────────────────────────

function renderTabs() {
  tabsEl.replaceChildren(
    ...sessions.map((s, i) => {
      const tab = document.createElement("div");
      tab.className = "tab" + (s === active ? " active" : "") + (s.state !== "idle" ? ` ${s.state}` : "");
      tab.title = s.state === "busy" ? `${s.title} — trabajando…` : s.state === "done" ? `${s.title} — terminó` : s.title;

      const status = document.createElement("span");
      status.className = "tab-status";

      const label = document.createElement("span");
      label.className = "tab-title";
      label.textContent = s.title;

      const close = document.createElement("button");
      close.className = "tab-close";
      close.setAttribute("aria-label", "Cerrar sesión");
      close.innerHTML = '<svg viewBox="0 0 16 16"><path d="M5 5l6 6M11 5l-6 6"/></svg>';
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        requestClose(s);
      });

      tab.append(status, label, close);
      tab.addEventListener("mousedown", (e) => {
        // Sin esto, activar la pestaña redibuja la barra y el botón ✕ desaparece
        // antes de que llegue el clic.
        if (close.contains(e.target)) return;
        if (e.button === 1) {
          e.preventDefault();
          requestClose(s);
        } else if (e.button === 0) activate(s);
      });
      tab.dataset.index = String(i + 1);
      return tab;
    }),
  );
}

// ───────────────────────── menú de shells ─────────────────────────

const menuBtn = document.getElementById("shell-menu-btn");
const menuEl = document.getElementById("shell-menu");

function isMenuOpen() {
  return menuEl.classList.contains("open");
}

function closeMenu() {
  menuEl.classList.remove("open");
  menuBtn.classList.remove("on");
}

async function openMenu() {
  const shells = await getShells();
  const items = shells.map((sh) => {
    const b = document.createElement("button");
    b.className = "menu-item";
    const name = document.createElement("span");
    name.className = "menu-name";
    name.textContent = sh.name;
    b.append(shellBadge(sh), name);
    if (sh.id === settings.defaultShell) {
      const tag = document.createElement("span");
      tag.className = "menu-tag";
      tag.textContent = "Predeterminada";
      b.appendChild(tag);
    }
    b.addEventListener("click", () => {
      closeMenu();
      newSession({ shellId: sh.id });
    });
    return b;
  });

  const sep = document.createElement("div");
  sep.className = "menu-sep";
  const cfg = document.createElement("button");
  cfg.className = "menu-item menu-config";
  cfg.innerHTML =
    '<svg viewBox="0 0 16 16"><path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/></svg><span class="menu-name">Elegir terminal predeterminada…</span>';
  cfg.addEventListener("click", () => {
    closeMenu();
    openSettings("shell");
  });

  menuEl.replaceChildren(...items, sep, cfg);
  const r = menuBtn.getBoundingClientRect();
  menuEl.style.left = `${Math.max(8, r.left - 4)}px`;
  menuEl.style.top = `${r.bottom + 6}px`;
  menuEl.classList.add("open");
  menuBtn.classList.add("on");
}

menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  isMenuOpen() ? closeMenu() : openMenu();
});
window.addEventListener("mousedown", (e) => {
  if (isMenuOpen() && !menuEl.contains(e.target) && !menuBtn.contains(e.target)) closeMenu();
});
window.addEventListener("blur", closeMenu);

// ───────────────────────── atajos ─────────────────────────

window.addEventListener(
  "keydown",
  (e) => {
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;

    if (isConfirmOpen()) {
      // El diálogo se queda el teclado: Esc cancela, Enter/Tab van a sus botones.
      if (k === "escape") {
        e.preventDefault();
        e.stopPropagation();
        answerConfirm(false);
      }
      return;
    }

    if (isMenuOpen() && k === "escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      return;
    }

    if (ctrl && k === ",") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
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

    if (s.pendingPaste) {
      const modifierOnly = ["shift", "control", "alt", "meta", "capslock"].includes(k);
      if (modifierOnly) return;
      e.preventDefault();
      e.stopPropagation();
      if (k === "enter" && !e.shiftKey) commitPaste(s);
      else if (k === "escape" || k === "backspace" || (ctrl && k === "c")) clearPaste(s);
      else if (ctrl && k === "v") paste(s); // añadir más texto a la ficha
      else nudgePasteHint(s);
      return;
    }

    let handled = true;

    if (ctrl && k === "c" && s.term.hasSelection()) copy(s); // sin selección, Ctrl+C llega a la shell
    else if (ctrl && k === "v") paste(s);
    else if (ctrl && e.shiftKey && k === "t") newSession();
    else if (ctrl && e.shiftKey && k === "w") requestClose(s);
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

// Alt+F4, el botón ✕, la barra de tareas o cerrar la última pestaña: si alguna
// pestaña tiene algo en marcha, preguntar antes.
let quitting = false;
appWindow.onCloseRequested(async (e) => {
  e.preventDefault();
  if (quitting) return;
  const busy = await busyTabs(sessions);
  if (busy.length) {
    const tabs = busy.map(({ s, processes }) => ({ tab: s.title, processes }));
    const ok = await confirmClose({
      title: "¿Cerrar Brisa?",
      text:
        busy.length === 1
          ? "Hay un proceso en ejecución. Si cierras Brisa, se detendrá."
          : `Hay procesos en ejecución en ${busy.length} pestañas. Si cierras Brisa, se detendrán.`,
      tabs,
      action: "Cerrar Brisa",
    });
    if (!ok) return;
  }
  quitting = true;
  appWindow.destroy();
});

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

// ───────────────────────── MCP ─────────────────────────

const KEYS = {
  enter: "\r",
  return: "\r",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  esc: "\x1b",
  escape: "\x1b",
  backspace: "\x7f",
  delete: "\x1b[3~",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  space: " ",
};

function keySequence(name) {
  const k = String(name).trim().toLowerCase();
  if (KEYS[k]) return KEYS[k];
  let m = k.match(/^ctrl\+([a-z])$/);
  if (m) return String.fromCharCode(m[1].charCodeAt(0) - 96);
  m = k.match(/^alt\+(.+)$/);
  if (m) return "\x1b" + (KEYS[m[1]] || m[1]);
  throw new Error(`Tecla desconocida: ${name}`);
}

function findSession(id) {
  const s = sessions.find((x) => x.id === Number(id));
  if (!s) throw new Error(`No existe la sesión ${id}. Usa list_sessions para ver las abiertas.`);
  return s;
}

function sessionInfo(s) {
  return {
    session_id: s.id,
    title: s.title,
    shell: s.shell.name,
    state: s.state,
    active: s === active,
    cols: s.term.cols,
    rows: s.term.rows,
  };
}

function screenText(s, scrollback = 0) {
  const buf = s.term.buffer.active;
  const end = buf.baseY + s.term.rows;
  const start = Math.max(0, buf.baseY - Math.min(Number(scrollback) || 0, 5000));
  const lines = [];
  for (let i = start; i < end; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? "");
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const header = `[sesión ${s.id} · ${s.title} · ${s.shell.name} · estado ${s.state} · cursor fila ${buf.cursorY + 1}, col ${buf.cursorX + 1}]`;
  return `${header}\n${lines.join("\n")}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mcpTools = {
  list_sessions: () => sessions.filter((s) => s.id).map(sessionInfo),

  list_shells: async () => ({
    default: settings.defaultShell,
    shells: (await getShells()).map(({ id, name, program }) => ({ id, name, program })),
  }),

  create_session: async ({ shell, cwd, focus = true }) => {
    if (shell && !(await getShells()).some((sh) => sh.id === shell)) {
      throw new Error(`Shell desconocida: ${shell}. Usa list_shells.`);
    }
    const s = await newSession({ shellId: shell, cwd, focus });
    if (!s.id) throw new Error("No se pudo iniciar la shell");
    return sessionInfo(s);
  },

  send_text: async ({ session_id, text, enter = true }) => {
    const s = findSession(session_id);
    if (typeof text !== "string") throw new Error("text debe ser texto");
    if (text.includes("\n")) s.term.paste(text); // pegado entre corchetes: no se ejecuta línea a línea
    else if (text) send(s, text);
    if (enter) {
      await sleep(60);
      send(s, "\r");
    }
    return `Enviado a la sesión ${s.id}.`;
  },

  send_keys: async ({ session_id, keys }) => {
    const s = findSession(session_id);
    if (!Array.isArray(keys) || !keys.length) throw new Error("keys debe ser una lista de teclas");
    const seqs = keys.map(keySequence); // valida todas antes de enviar
    for (const seq of seqs) {
      send(s, seq);
      await sleep(30);
    }
    return `Teclas enviadas a la sesión ${s.id}: ${keys.join(", ")}`;
  },

  read_screen: ({ session_id, scrollback = 0 }) => screenText(findSession(session_id), scrollback),

  wait_for_idle: async ({ session_id, quiet_ms = 1500, timeout_ms = 60000 }) => {
    const s = findSession(session_id);
    const quiet = Math.min(Math.max(Number(quiet_ms) || 1500, 200), 60000);
    const limit = Math.min(Math.max(Number(timeout_ms) || 60000, 1000), 300000);
    const t0 = performance.now();
    await sleep(Math.min(quiet, 300)); // dar tiempo a que empiece a responder
    while (s.alive && performance.now() - s.lastOut < quiet) {
      if (performance.now() - t0 > limit) {
        return `Sigue ocupada tras ${Math.round(limit / 1000)} s.\n${screenText(s)}`;
      }
      await sleep(100);
    }
    if (!s.alive) return `La sesión ${session_id} se cerró.`;
    return `Inactiva tras ${((performance.now() - t0) / 1000).toFixed(1)} s.\n${screenText(s)}`;
  },

  focus_session: ({ session_id }) => {
    activate(findSession(session_id));
    return `Sesión ${session_id} activa.`;
  },

  close_session: ({ session_id }) => {
    const s = findSession(session_id);
    if (sessions.length === 1) throw new Error("No se puede cerrar la última pestaña.");
    closeSession(s);
    return `Sesión ${session_id} cerrada.`;
  },
};

listen("mcp://call", async ({ payload }) => {
  const { reqId, name, args } = payload;
  let result;
  let isError = false;
  try {
    const out = await mcpTools[name](args || {});
    result = typeof out === "string" ? out : JSON.stringify(out, null, 2);
  } catch (err) {
    result = err?.message || String(err);
    isError = true;
  }
  invoke("mcp_reply", { reqId, result, isError }).catch(() => {});
});

// Menú contextual "Abrir en Brisa" con Brisa ya abierta: pestaña nueva en esa carpeta.
listen("brisa://open-dir", ({ payload }) => newSession({ cwd: payload }));

// ───────────────────────── inicio ─────────────────────────

(async () => {
  const [, shells, cwd] = await Promise.all([
    ensureFontLoaded(),
    getShells(),
    invoke("take_initial_cwd").catch(() => null),
  ]);
  mark("fuentes y shells listas");
  syncMaxIcon();
  invoke("mcp_set_enabled", { enabled: settings.mcpEnabled }).catch(() => {});

  const saved = settings.startup === "restore" ? loadWorkspace() : null;
  if (saved) {
    // Todas las pestañas se crean ya, en orden, y sus shells arrancan a la vez
    // (sin guardar a medias). Se activa la que estaba activa, salvo que Brisa
    // se haya abierto en una carpeta concreta.
    restoring = true;
    const activeIndex = saved.tabs[saved.active] ? saved.active : 0;
    const opening = saved.tabs.map((t, i) =>
      newSession({
        shell: shells.find((sh) => sh.id === t.shell) || shells[0],
        cwd: t.cwd,
        focus: false,
        adopt: !cwd && i === activeIndex,
      }),
    );
    if (!cwd && sessions.length) activate(sessions[activeIndex] || sessions[0]);
    await Promise.all(opening);
    restoring = false;
  }
  if (cwd || !saved) await newSession({ cwd, adopt: true });
  else saveWorkspace();
  startupLaunched(() => active?.boot);
})();
