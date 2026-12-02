// Shells instaladas en el equipo (las detecta el backend).

import { invoke } from "@tauri-apps/api/core";

const FALLBACK = [
  { id: "powershell", name: "Windows PowerShell", program: "powershell.exe", args: ["-NoLogo"], env: [], kind: "powershell" },
];

let cache = null;

export function getShells() {
  if (!cache) {
    cache = invoke("list_shells")
      .then((list) => (list?.length ? list : FALLBACK))
      .catch(() => FALLBACK);
  }
  return cache;
}

/** La shell con ese id, o la primera disponible si ya no existe. */
export async function resolveShell(id) {
  const shells = await getShells();
  return shells.find((s) => s.id === id) || shells[0];
}

const BADGES = {
  powershell: "PS",
  pwsh: "PS7",
  cmd: "CMD",
  git: "GIT",
  msys2: "MSYS",
  wsl: "WSL",
  nu: "NU",
  sh: "SH",
};

/** Pequeña insignia de color que identifica cada tipo de shell. */
export function shellBadge(shell) {
  const b = document.createElement("span");
  b.className = `shell-badge kind-${shell.kind}`;
  b.textContent = BADGES[shell.kind] || "SH";
  return b;
}
