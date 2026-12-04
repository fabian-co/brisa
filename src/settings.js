// Configuración de Brisa: estado persistente, catálogo de fuentes y panel lateral.

import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/700.css";
import "@fontsource/fira-code/400.css";
import "@fontsource/fira-code/700.css";
import "@fontsource/cascadia-code/400.css";
import "@fontsource/cascadia-code/700.css";
import "@fontsource/geist-mono/400.css";
import "@fontsource/geist-mono/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/700.css";
import "@fontsource/source-code-pro/400.css";
import "@fontsource/source-code-pro/700.css";
import "@fontsource/iosevka/400.css";
import "@fontsource/iosevka/700.css";
import "@fontsource/commit-mono/400.css";
import "@fontsource/commit-mono/700.css";
import "@fontsource/victor-mono/400.css";
import "@fontsource/victor-mono/700.css";

import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getShells, shellBadge } from "./shells.js";

/** Fuentes de programación incluidas dentro de la app (funcionan sin instalar nada). */
export const BUNDLED_FONTS = [
  { name: "JetBrains Mono", note: "Predeterminada · muy legible" },
  { name: "Fira Code", note: "Clásica de programadores" },
  { name: "Cascadia Code", note: "La de Windows Terminal" },
  { name: "Geist Mono", note: "Moderna y limpia" },
  { name: "IBM Plex Mono", note: "Elegante, con carácter" },
  { name: "Source Code Pro", note: "Equilibrada, de Adobe" },
  { name: "Iosevka", note: "Estrecha · cabe más texto" },
  { name: "Commit Mono", note: "Neutral y tranquila" },
  { name: "Victor Mono", note: "Fina y ligera" },
];

/** Iconos de Nerd Fonts: se usan como respaldo con cualquier fuente elegida. */
export const SYMBOLS_FONT = "Symbols Nerd Font Mono";

export const DEFAULTS = {
  fontFamily: "JetBrains Mono",
  fontSize: 14,
  lineHeight: 1.2,
  letterSpacing: 0,
  cursorStyle: "bar",
  cursorBlink: true,
  copyOnSelect: true,
  defaultShell: "powershell",
  mcpEnabled: true,
  // "restore": reabrir las pestañas y carpetas de la última sesión · "fresh": una pestaña nueva
  startup: "restore",
  // Preguntar antes de cerrar una pestaña (o Brisa) con programas en marcha.
  confirmClose: true,
};

const KEY = "brisa.settings";

function load() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) || "{}");
  } catch {
    /* ignorar configuración corrupta */
  }
  // Migración desde la versión que solo guardaba el tamaño.
  const oldSize = Number(localStorage.getItem("brisa.fontSize"));
  if (oldSize && !saved.fontSize) saved.fontSize = oldSize;
  return { ...DEFAULTS, ...saved };
}

export const settings = load();

export function saveSettings() {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

export function fontStack(family = settings.fontFamily) {
  return `"${family}", "${SYMBOLS_FONT}", "JetBrains Mono", Consolas, monospace`;
}

/** Opciones de xterm que dependen de la configuración. */
export function terminalOptions() {
  return {
    fontFamily: fontStack(),
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    letterSpacing: settings.letterSpacing,
    cursorStyle: settings.cursorStyle,
    cursorBlink: settings.cursorBlink,
  };
}

/** Espera a que la fuente esté lista: xterm mide el ancho de celda al aplicarla. */
export async function ensureFontLoaded(family = settings.fontFamily) {
  const size = `${settings.fontSize}px`;
  await Promise.all([
    document.fonts.load(`400 ${size} "${family}"`),
    document.fonts.load(`700 ${size} "${family}"`),
    document.fonts.load(`400 ${size} "${SYMBOLS_FONT}"`, ""),
  ]).catch(() => {});
}

// ───────────────────── fuentes instaladas en el sistema ─────────────────────

let systemFontsCache = null;

/** Monoespaciadas que no sirven para una terminal: iconos, códigos de barras, OCR y CJK. */
const NOT_FOR_TERMINAL =
  /symbol|webdings|wingdings|marlett|mdl2|fluent icons|barcode|\bocr|mincho|gothic|ming|simsun|simhei|kai|fangsong|song|hei\b|batang|gulim|dotum|gungsuh|meiryo|^yu |^hg|^df|^ud |biz ud|^ms p|^ms ui|malgun|nirmala|^jhenghei|yahei/i;

/** Monoespaciadas instaladas: misma anchura para "i" y "W" (comparando contra serif). */
async function systemMonospaceFonts() {
  if (systemFontsCache) return systemFontsCache;
  let names = [];
  try {
    names = await invoke("list_system_fonts");
  } catch {
    /* sin acceso al registro */
  }
  const bundled = new Set(BUNDLED_FONTS.map((f) => f.name.toLowerCase()));
  const ctx = document.createElement("canvas").getContext("2d");
  const widths = (family) => {
    ctx.font = `40px "${family}", serif`;
    return [ctx.measureText("iiiiiiiiii").width, ctx.measureText("WWWWWWWWWW").width, ctx.measureText("mmmmmmmmmm").width];
  };
  const [si, sw] = widths("__brisa_no_font__");
  systemFontsCache = names.filter((n) => {
    if (bundled.has(n.toLowerCase()) || NOT_FOR_TERMINAL.test(n)) return false;
    const [i, w, m] = widths(n);
    const isFallback = Math.abs(i - si) < 0.01 && Math.abs(w - sw) < 0.01;
    return !isFallback && Math.abs(i - w) < 0.5 && Math.abs(i - m) < 0.5;
  });
  return systemFontsCache;
}

// ───────────────────────── panel ─────────────────────────

const panel = document.getElementById("settings");
let onChange = () => {};

export function isSettingsOpen() {
  return panel.classList.contains("open");
}

/** Abre el panel; con `sectionId` se desplaza a esa sección (p. ej. "shell"). */
export function openSettings(sectionId) {
  render();
  panel.classList.add("open");
  panel.setAttribute("aria-hidden", "false");
  const body = panel.querySelector(".settings-body");
  const target = sectionId && panel.querySelector(`[data-section="${sectionId}"]`);
  if (target) {
    body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    target.classList.remove("flash");
    void target.offsetWidth; // reiniciar la animación
    target.classList.add("flash");
  } else {
    body.scrollTop = 0;
  }
}

export function closeSettings() {
  panel.classList.remove("open");
  panel.setAttribute("aria-hidden", "true");
}

export function toggleSettings() {
  isSettingsOpen() ? closeSettings() : openSettings();
}

/** `handler` se llama tras cada cambio para aplicarlo a las terminales abiertas. */
export function initSettings(handler) {
  onChange = handler;
  panel.querySelector(".settings-close").addEventListener("click", closeSettings);
  panel.querySelector(".settings-reset").addEventListener("click", () => {
    Object.assign(settings, DEFAULTS);
    commit();
    render();
  });
}

function commit() {
  saveSettings();
  onChange();
  updatePreview();
}

function updatePreview() {
  const pre = panel.querySelector(".font-preview");
  if (!pre) return;
  pre.style.fontFamily = fontStack();
  pre.style.fontSize = `${settings.fontSize}px`;
  pre.style.lineHeight = String(settings.lineHeight);
  pre.style.letterSpacing = `${settings.letterSpacing}px`;
}

function fontItem(name, note, tag) {
  const item = document.createElement("button");
  item.className = "font-item" + (settings.fontFamily === name ? " selected" : "");
  item.innerHTML = `<span class="font-name"></span><span class="font-note"></span>`;
  item.querySelector(".font-name").textContent = name;
  item.querySelector(".font-name").style.fontFamily = `"${name}", monospace`;
  item.querySelector(".font-note").textContent = note;
  if (tag) {
    const t = document.createElement("span");
    t.className = "font-tag";
    t.textContent = tag;
    item.appendChild(t);
  }
  item.addEventListener("click", async () => {
    settings.fontFamily = name;
    panel.querySelectorAll(".font-item.selected").forEach((el) => el.classList.remove("selected"));
    item.classList.add("selected");
    await ensureFontLoaded(name);
    commit();
  });
  return item;
}

function slider({ label, key, min, max, step, format }) {
  const row = document.createElement("label");
  row.className = "setting-row";
  row.innerHTML = `<span class="setting-label"></span><input type="range" /><span class="setting-value"></span>`;
  row.querySelector(".setting-label").textContent = label;
  const input = row.querySelector("input");
  const value = row.querySelector(".setting-value");
  Object.assign(input, { min, max, step, value: settings[key] });
  value.textContent = format(settings[key]);
  input.addEventListener("input", () => {
    settings[key] = Number(input.value);
    value.textContent = format(settings[key]);
    commit();
  });
  return row;
}

function segmented({ label, key, options }) {
  const row = document.createElement("div");
  row.className = "setting-row";
  row.innerHTML = `<span class="setting-label"></span><div class="segmented"></div>`;
  row.querySelector(".setting-label").textContent = label;
  const group = row.querySelector(".segmented");
  for (const [val, text] of options) {
    const b = document.createElement("button");
    b.textContent = text;
    b.classList.toggle("on", settings[key] === val);
    b.addEventListener("click", () => {
      settings[key] = val;
      group.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      commit();
    });
    group.appendChild(b);
  }
  return row;
}

function toggle({ label, hint, key }) {
  const row = document.createElement("label");
  row.className = "setting-row toggle-row";
  row.innerHTML = `<span class="setting-text"><span class="setting-label"></span><span class="setting-hint"></span></span><input type="checkbox" class="switch" />`;
  row.querySelector(".setting-label").textContent = label;
  row.querySelector(".setting-hint").textContent = hint;
  const input = row.querySelector("input");
  input.checked = settings[key];
  input.addEventListener("change", () => {
    settings[key] = input.checked;
    commit();
  });
  return row;
}

function section(title, ...children) {
  const s = document.createElement("section");
  if (typeof children[0] === "string") s.dataset.section = children.shift();
  const h = document.createElement("h3");
  h.textContent = title;
  s.append(h, ...children);
  return s;
}

function shellList() {
  const list = document.createElement("div");
  list.className = "font-list";
  getShells().then((shells) => {
    list.replaceChildren(
      ...shells.map((sh) => {
        const item = document.createElement("button");
        item.className = "font-item shell-item" + (settings.defaultShell === sh.id ? " selected" : "");
        const text = document.createElement("span");
        text.className = "shell-text";
        text.innerHTML = `<span class="font-name"></span><span class="font-note"></span>`;
        text.querySelector(".font-name").textContent = sh.name;
        text.querySelector(".font-note").textContent = sh.program;
        item.append(shellBadge(sh), text);
        item.addEventListener("click", () => {
          settings.defaultShell = sh.id;
          list.querySelectorAll(".selected").forEach((el) => el.classList.remove("selected"));
          item.classList.add("selected");
          commit();
        });
        return item;
      }),
    );
  });
  return list;
}

const STARTUP_OPTIONS = [
  ["restore", "Como en la última sesión", "Reabre las mismas pestañas, cada una en su carpeta"],
  ["fresh", "Pestaña nueva", "Solo una pestaña con la terminal predeterminada"],
];

function startupList() {
  const list = document.createElement("div");
  list.className = "font-list";
  for (const [value, name, note] of STARTUP_OPTIONS) {
    const item = document.createElement("button");
    item.className = "font-item" + (settings.startup === value ? " selected" : "");
    item.innerHTML = `<span class="font-name"></span><span class="font-note"></span>`;
    item.querySelector(".font-name").textContent = name;
    item.querySelector(".font-note").textContent = note;
    item.addEventListener("click", () => {
      settings.startup = value;
      list.querySelectorAll(".selected").forEach((el) => el.classList.remove("selected"));
      item.classList.add("selected");
      commit();
    });
    list.appendChild(item);
  }
  return list;
}

function mcpBlock() {
  const box = document.createElement("div");
  box.className = "mcp-box";
  invoke("mcp_info")
    .then((info) => {
      const cmd = `claude mcp add --transport http brisa ${info.url} --header "Authorization: Bearer ${info.token}"`;
      const status = info.error
        ? `<span class="mcp-dot off"></span>${info.error}`
        : settings.mcpEnabled
          ? `<span class="mcp-dot on"></span>Escuchando en <code>${info.url}</code>`
          : `<span class="mcp-dot off"></span>Desactivado`;
      box.innerHTML = `
        <p class="setting-hint mcp-status">${status}</p>
        <p class="setting-hint">Permite que Claude Code u otro agente vea tus pestañas, escriba en ellas y lea su pantalla. Solo acepta conexiones de este equipo con el token.</p>
        <div class="mcp-actions">
          <button class="mcp-btn" data-copy="cmd">Copiar comando para Claude Code</button>
          <button class="mcp-btn ghost" data-copy="token">Copiar token</button>
        </div>`;
      box.querySelector('[data-copy="cmd"]').addEventListener("click", () => copyToast(cmd, "Comando copiado"));
      box.querySelector('[data-copy="token"]').addEventListener("click", () => copyToast(info.token, "Token copiado"));
    })
    .catch(() => {
      box.innerHTML = `<p class="setting-hint">No se pudo consultar el servidor MCP.</p>`;
    });
  return box;
}

async function copyToast(text, msg) {
  await writeText(text).catch(() => {});
  document.dispatchEvent(new CustomEvent("brisa:toast", { detail: msg }));
}

/** Pie del panel con la versión instalada (la de tauri.conf.json). */
function versionInfo() {
  const p = document.createElement("p");
  p.className = "setting-hint app-version";
  p.textContent = "Brisa";
  getVersion()
    .then((v) => (p.textContent = `Brisa v${v}`))
    .catch(() => {});
  return p;
}

function render() {
  const body = panel.querySelector(".settings-body");

  const preview = document.createElement("pre");
  preview.className = "font-preview";
  preview.textContent =
    "fn main() => 0O 1lI != {}\n" +
    "\uf07c ~/code  \ue725 main  \uf00c  \ue73c \ue718 \ue7a8";

  const bundledList = document.createElement("div");
  bundledList.className = "font-list";
  for (const f of BUNDLED_FONTS) bundledList.appendChild(fontItem(f.name, f.note));

  const systemList = document.createElement("div");
  systemList.className = "font-list";
  systemList.innerHTML = `<p class="setting-hint">Buscando fuentes instaladas…</p>`;
  systemMonospaceFonts().then((fonts) => {
    systemList.replaceChildren();
    if (!fonts.length) {
      systemList.innerHTML = `<p class="setting-hint">No hay otras fuentes monoespaciadas instaladas.</p>`;
      return;
    }
    for (const name of fonts) {
      const nerd = /nerd font|\bNF\b|\bNFM\b/i.test(name);
      systemList.appendChild(fontItem(name, "Instalada en Windows", nerd ? "Nerd Font" : ""));
    }
  });

  const nerdInfo = document.createElement("p");
  nerdInfo.className = "setting-hint info";
  nerdInfo.innerHTML =
    "Los iconos de <b>Nerd Fonts</b> (carpetas, git, lenguajes…) ya vienen incluidos y " +
    "funcionan con cualquier fuente, así que temas de prompt como Oh My Posh o Starship se ven bien.";

  const mcpToggle = toggle({
    label: "Servidor MCP",
    hint: "Controlar Brisa desde agentes por MCP",
    key: "mcpEnabled",
  });
  let mcpInfo = mcpBlock();
  mcpToggle.querySelector("input").addEventListener("change", () =>
    setTimeout(() => {
      const fresh = mcpBlock();
      mcpInfo.replaceWith(fresh);
      mcpInfo = fresh;
    }, 50),
  );

  body.replaceChildren(
    section("Al abrir Brisa", "startup", startupList()),
    section(
      "Al cerrar",
      toggle({
        label: "Avisar si hay procesos en marcha",
        hint: "Pregunta antes de cerrar una pestaña o Brisa mientras algo se ejecuta en ella",
        key: "confirmClose",
      }),
    ),
    section("Terminal predeterminada", "shell", shellList()),
    section("Fuente", preview, bundledList),
    section("En tu sistema", systemList),
    section(
      "Texto",
      slider({ label: "Tamaño", key: "fontSize", min: 9, max: 28, step: 1, format: (v) => `${v}px` }),
      slider({ label: "Interlineado", key: "lineHeight", min: 1, max: 1.8, step: 0.05, format: (v) => v.toFixed(2) }),
      slider({ label: "Espaciado", key: "letterSpacing", min: -1, max: 3, step: 0.5, format: (v) => `${v}px` }),
    ),
    section(
      "Cursor",
      segmented({ label: "Forma", key: "cursorStyle", options: [["bar", "Barra"], ["block", "Bloque"], ["underline", "Subrayado"]] }),
      toggle({ label: "Parpadeo", hint: "El cursor parpadea mientras escribes", key: "cursorBlink" }),
    ),
    section(
      "Portapapeles",
      toggle({ label: "Copiar al seleccionar", hint: "Copia el texto en cuanto lo seleccionas con el ratón", key: "copyOnSelect" }),
    ),
    section("MCP", "mcp", mcpToggle, mcpInfo),
    nerdInfo,
    versionInfo(),
  );
  updatePreview();
}
