# Brisa

A minimalist terminal for Windows built with Rust + Tauri 2 + xterm.js (WebGL).

## Why I built it

I made my own terminal by taking what I use most from other terminals and leaving out the rest.

The other terminals I tried used a lot of RAM, and when you are building in Rust, RAM is what you
need most. So I decided to create my own, and tried to keep it as minimalist and simple as possible.

## Main features

- Sessions in tabs with any installed shell: PowerShell, PowerShell 7, CMD, Git Bash, MSYS2, Nushell and WSL distributions.
- Activity indicator per tab: an animated ring while a process (e.g. Claude Code) is working, and a green dot when it finishes.
- **Restores the last session**: reopens the same tabs, each in the folder it was in (tracked through OSC 9;9 / OSC 7, injected automatically into PowerShell, CMD and Bash). Can be switched to "new tab" in settings.
- Settings (`Ctrl+,`): startup behavior, default shell, 9 bundled programming fonts plus installed ones, Nerd Font icons, text size, cursor, copy on select and MCP.
- **"Abrir en Brisa"** in the Explorer context menu (folders, folder background and drives). If Brisa is already open, it opens a new tab.
- **Files and images**: dragging files onto the window, or pasting files copied in Explorer, writes their full paths (quoted and adapted to the shell). A copied image is saved as a temporary PNG (`%TEMP%\Brisa`, removed after 7 days) and its path is pasted, so Claude Code attaches it as `[Image #1]`.
- **MCP server** so agents (Claude Code, etc.) can manage the terminal.

## Shortcuts

| Action | Shortcut |
|---|---|
| Copy | Select text (copies automatically) · `Ctrl+C` with a selection |
| Interrupt / quit Claude Code | `Ctrl+C` with **no** selection |
| Paste | `Ctrl+V` · `Ctrl+Shift+V` · right-click |
| New line in Claude Code | `Shift+Enter` |
| New session (default shell) | `Ctrl+Shift+T` · `+` button |
| New session with another shell | arrow next to `+` |
| Close session | `Ctrl+Shift+W` · `×` on the tab · middle-click on the tab |
| Switch session | `Ctrl+Tab` / `Ctrl+Shift+Tab` · `Ctrl+1..9` |
| Settings | `Ctrl+,` |
| Font size | `Ctrl` + wheel · `Ctrl +` / `Ctrl -` · `Ctrl+0` |
| Open link | `Ctrl` + click |

## MCP

Brisa listens on `http://127.0.0.1:7823/mcp` (Streamable HTTP transport). It only accepts local
connections that carry the token (`%APPDATA%\dev.brisa.terminal\mcp-token.txt`) and rejects requests
coming from browsers. In Settings → MCP there is a button that copies the command to add it to Claude Code:

```bash
claude mcp add --transport http brisa http://127.0.0.1:7823/mcp --header "Authorization: Bearer <token>"
```

Tools: `list_sessions`, `list_shells`, `create_session`, `send_text`, `send_keys`, `read_screen`,
`wait_for_idle`, `focus_session`, `close_session`.

## Startup time

Every launch writes a breakdown of where the time went to
`%APPDATA%\dev.brisa.terminal\startup.log` (from the moment Windows creates the process until
the active tab shows its prompt), and appends a one-line summary to `startup-history.log` to
compare runs. It is also printed to the WebView console.

To start fast, Brisa launches the active tab's shell from Rust while WebView2 is still creating
the window. The page remembers which tab will be active next time in `boot.json` (same folder) and
adopts that shell if the shell and folder match; otherwise it is discarded and a new one is started.

## Development

```bash
npm install
npm run tauri dev                        # development with hot reload
npm run tauri build                      # NSIS installer (includes the context menu)
```
