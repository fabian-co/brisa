# ConPTY moderno

`conpty.dll` y `OpenConsole.exe` (x64) del paquete NuGet
[Microsoft.Windows.Console.ConPTY](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY)
1.25.261109001 — el mismo ConPTY que usa Windows Terminal. Licencia MIT
(https://github.com/microsoft/terminal). Firmados por Microsoft.

`portable-pty` carga `conpty.dll` si está junto a `brisa.exe` y, si no, usa el
de Windows. El de Windows 10 es antiguo: no reenvía el modo ratón ni la
pantalla alternativa, así que apps como Claude Code (renderer fullscreen) no
reciben la rueda ni los clics.

- `build.rs` los copia a `target/<perfil>/` para `tauri dev`.
- `tauri.conf.json` (`bundle.resources`) los instala junto a `brisa.exe`.

Para actualizar: descarga el `.nupkg`, ábrelo como zip y copia
`runtimes/win-x64/native/conpty.dll` y `build/native/runtimes/x64/OpenConsole.exe`.
