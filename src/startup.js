// Medición del arranque (ver src-tauri/src/startup.rs). Anota cada fase y,
// cuando todas las pestañas abiertas al inicio muestran su prompt (o pasan
// 15 s), envía el informe al backend, que lo guarda en startup.log.

import { invoke } from "@tauri-apps/api/core";

const origin = performance.timeOrigin;
const marks = [["WebView: navegación iniciada", origin]];
const pending = new Set();
let finished = false;
let launched = false;
let activeTab = () => null;

/** Anota una fase en este instante. */
export function mark(name) {
  if (!finished) marks.push([name, origin + performance.now()]);
}

/**
 * Sigue una pestaña abierta durante el arranque hasta que su shell muestra el
 * primer prompt (las integraciones de Brisa envían OSC 9;9 / OSC 7 en cada uno).
 */
export function trackTab(label) {
  if (finished || launched) return null;
  const tab = { promptAt: 0 };
  pending.add(tab);
  let gotOutput = false;
  return {
    step: (what) => mark(`${label}: ${what}`),
    output() {
      if (gotOutput) return;
      gotOutput = true;
      mark(`${label}: primera salida de la shell`);
    },
    prompt() {
      if (tab.promptAt) return;
      tab.promptAt = origin + performance.now();
      mark(`${label}: prompt listo`);
      pending.delete(tab);
      maybeFinish();
    },
    tab,
  };
}

/** Fin de la secuencia de inicio; `getActive` devuelve el seguimiento de la pestaña activa. */
export function startupLaunched(getActive) {
  launched = true;
  activeTab = getActive;
  mark("pestañas creadas");
  maybeFinish();
  setTimeout(finish, 15000); // shells sin integración (Nushell…) o que no arrancan
}

function maybeFinish() {
  if (launched && pending.size === 0) finish();
}

async function finish() {
  if (finished) return;
  finished = true;
  const ready = activeTab()?.tab.promptAt || null;
  if (ready) marks.push(["✔ LISTA: prompt de la pestaña activa", ready]);
  try {
    const text = await invoke("startup_report", { marks, ready });
    console.info(text);
  } catch {
    /* sin backend: nada que guardar */
  }
}
