# Brisa

A minimalist terminal for Windows built with Rust + Tauri 2 + xterm.js (WebGL).

## Shortcuts

| Action | Shortcut |
|---|---|
| Copy | Select text (copies automatically) · `Ctrl+C` with a selection |
| Interrupt / quit Claude Code | `Ctrl+C` with **no** selection |
| Paste | `Ctrl+V` · `Ctrl+Shift+V` · right-click |
| New line in Claude Code | `Shift+Enter` |
| New session | `Ctrl+Shift+T` · `+` button |
| Close session | `Ctrl+Shift+W` · middle-click on the tab |
| Switch session | `Ctrl+Tab` / `Ctrl+Shift+Tab` · `Ctrl+1..9` |
| Font size | `Ctrl` + wheel · `Ctrl +` / `Ctrl -` · `Ctrl+0` |
| Open link | `Ctrl` + click |

## Development

```bash
npm install
npm run tauri dev                        # development with hot reload
npm run tauri build -- --no-bundle       # src-tauri/target/release/brisa.exe
npm run tauri build                      # NSIS installer
```
