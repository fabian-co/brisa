//! Procesos que siguen en marcha dentro de una pestaña: lo que cuelga de su
//! shell (un `npm run dev`, un servidor, Claude Code…). Cerrar la pestaña los
//! termina, así que el frontend pide confirmación si hay alguno.
//!
//! Cada shell va en un Job Object de Windows, y todo lo que lance queda dentro
//! aunque se rompa la cadena de padres (en Git Bash/MSYS, `fork` + `exec` deja
//! a `sleep.exe` con un padre que ya no existe). Además se recorre el árbol de
//! procesos, por si algo salió del job.
//!
//! Solo cuentan los programas de consola: una app gráfica abierta desde la
//! terminal (Notepad, VS Code…) sobrevive a la pestaña, y lo que ella lance
//! también. Dentro de WSL los procesos de Linux no se ven desde Windows.

#[cfg(windows)]
pub use imp::*;

#[cfg(not(windows))]
pub struct Job;

#[cfg(not(windows))]
impl Job {
    pub fn for_process(_pid: u32) -> Option<Job> {
        None
    }
}

#[cfg(not(windows))]
pub fn running_children(_shell_pid: u32, _job: Option<&Job>) -> Vec<String> {
    Vec::new()
}

#[cfg(windows)]
mod imp {
    use std::collections::{HashMap, HashSet};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
            },
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList, QueryInformationJobObject,
            },
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SET_QUOTA, PROCESS_TERMINATE,
            },
        },
    };

    /// Ayudantes de la propia consola que no son trabajo del usuario.
    const IGNORED: &[&str] = &["conhost.exe", "openconsole.exe", "wslhost.exe"];

    /// Job Object con la shell de una pestaña y todo lo que esta lance. Solo
    /// sirve para listarlos: no cambia cómo ni cuándo terminan.
    pub struct Job(HANDLE);

    // El handle de un job se puede usar desde cualquier hilo.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    impl Job {
        pub fn for_process(pid: u32) -> Option<Job> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let job = Job(job);
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return None;
                }
                let ok = AssignProcessToJobObject(job.0, process) != 0;
                CloseHandle(process);
                ok.then_some(job)
            }
        }

        fn pids(&self) -> Vec<u32> {
            // JOBOBJECT_BASIC_PROCESS_ID_LIST: dos u32 y luego un array de usize.
            const MAX: usize = 4096;
            let mut buf = vec![0usize; 1 + MAX];
            let ok = unsafe {
                QueryInformationJobObject(
                    self.0,
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr().cast(),
                    (buf.len() * std::mem::size_of::<usize>()) as u32,
                    std::ptr::null_mut(),
                ) != 0
            };
            if !ok {
                return Vec::new();
            }
            let in_list = unsafe { *(buf.as_ptr() as *const u32).add(1) } as usize;
            buf[1..=in_list.min(MAX)].iter().map(|&p| p as u32).collect()
        }
    }

    /// Nombres (sin repetir) de los programas de consola que siguen en marcha
    /// dentro de la shell con PID `shell_pid`.
    pub fn running_children(shell_pid: u32, job: Option<&Job>) -> Vec<String> {
        let procs: HashMap<u32, (u32, String)> =
            snapshot().into_iter().map(|(pid, parent, name)| (pid, (parent, name))).collect();
        let Some((_, shell_name)) = procs.get(&shell_pid) else { return Vec::new() };
        let shell_name = shell_name.to_ascii_lowercase();

        // Candidatos: los del job más los descendientes por el árbol de padres.
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (&pid, &(parent, _)) in &procs {
            if pid != parent {
                children.entry(parent).or_default().push(pid);
            }
        }
        let mut inside: HashSet<u32> = job.map(Job::pids).unwrap_or_default().into_iter().collect();
        let mut stack = vec![shell_pid];
        while let Some(pid) = stack.pop() {
            for &c in children.get(&pid).into_iter().flatten() {
                if inside.insert(c) {
                    stack.push(c);
                }
            }
        }
        inside.remove(&shell_pid);

        let mut gui_cache = HashMap::new();
        let mut gui = |pid: u32| *gui_cache.entry(pid).or_insert_with(|| is_gui(pid));
        let mut found = Vec::<String>::new();
        let mut ids: Vec<u32> = inside.iter().copied().collect();
        ids.sort_unstable();
        for pid in ids {
            let Some((parent, name)) = procs.get(&pid) else { continue };
            let lower = name.to_ascii_lowercase();
            if IGNORED.contains(&lower.as_str()) {
                continue;
            }
            // Git Bash: `bin\bash.exe` es un lanzador y la shell de verdad es
            // su hijo `usr\bin\bash.exe`. Forma parte de la shell, no es trabajo.
            if *parent == shell_pid && lower == shell_name {
                continue;
            }
            if gui(pid) {
                continue;
            }
            // Lo que lanza una app gráfica (las terminales y servidores de VS
            // Code…) es de esa app, no de la pestaña.
            let mut up = *parent;
            let mut under_gui = false;
            for _ in 0..64 {
                if up == shell_pid || !inside.contains(&up) {
                    break;
                }
                if gui(up) {
                    under_gui = true;
                    break;
                }
                up = procs.get(&up).map_or(shell_pid, |(p, _)| *p);
            }
            if under_gui {
                continue;
            }
            if !found.iter().any(|f| f.eq_ignore_ascii_case(name)) {
                found.push(name.clone());
            }
        }
        // MSYS deja copias de bash esperando a los programas nativos que lanza:
        // si hay algo más, solo estorban en la lista.
        if found.iter().any(|f| !f.eq_ignore_ascii_case(&shell_name)) {
            found.retain(|f| !f.eq_ignore_ascii_case(&shell_name));
        }
        found
    }

    /// (pid, pid del padre, nombre del ejecutable) de todos los procesos.
    fn snapshot() -> Vec<(u32, u32, String)> {
        let mut out = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return out;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut entry) != 0;
            while ok {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                out.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                ok = Process32NextW(snap, &mut entry) != 0;
            }
            CloseHandle(snap);
        }
        out
    }

    /// ¿Es un programa gráfico (subsistema Windows GUI)? Se lee de la cabecera
    /// PE del ejecutable. Si no se puede saber, se trata como de consola: mejor
    /// preguntar de más que cerrar algo sin avisar.
    fn is_gui(pid: u32) -> bool {
        use std::io::{Read, Seek, SeekFrom};

        let path = unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) != 0;
            CloseHandle(h);
            if !ok {
                return false;
            }
            String::from_utf16_lossy(&buf[..len as usize])
        };

        const IMAGE_SUBSYSTEM_WINDOWS_GUI: u16 = 2;
        let subsystem = (|| -> std::io::Result<u16> {
            let mut f = std::fs::File::open(&path)?;
            let mut b4 = [0u8; 4];
            f.seek(SeekFrom::Start(0x3C))?;
            f.read_exact(&mut b4)?;
            let pe = u32::from_le_bytes(b4) as u64;
            // Firma "PE\0\0" (4) + cabecera COFF (20) + 68 bytes de la opcional
            // (el campo está en el mismo sitio en PE32 y PE32+).
            let mut b2 = [0u8; 2];
            f.seek(SeekFrom::Start(pe + 4 + 20 + 68))?;
            f.read_exact(&mut b2)?;
            Ok(u16::from_le_bytes(b2))
        })();
        subsystem.is_ok_and(|s| s == IMAGE_SUBSYSTEM_WINDOWS_GUI)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::{
        io::{Read, Write},
        thread::sleep,
        time::Duration,
    };

    /// Lanza la shell en un ConPTY (como una pestaña), comprueba que en reposo
    /// no hay nada y que, tras escribir `command`, aparece `expect`.
    fn check(program: &str, args: &[&str], command: &str, expect: &str) {
        if !std::path::Path::new(program).exists() {
            return;
        }
        let pair = native_pty_system()
            .openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = CommandBuilder::new(program);
        cmd.args(args);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        let pid = child.process_id().unwrap();
        let job = Job::for_process(pid);
        assert!(job.is_some());
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut b = [0u8; 4096];
            while matches!(reader.read(&mut b), Ok(n) if n > 0) {}
        });
        let mut writer = pair.master.take_writer().unwrap();
        sleep(Duration::from_secs(3));
        let idle = running_children(pid, job.as_ref());
        writer.write_all(command.as_bytes()).unwrap();
        sleep(Duration::from_millis(1500));
        let busy = running_children(pid, job.as_ref());
        let _ = child.kill();
        assert!(idle.is_empty(), "{program} en reposo: {idle:?}");
        assert!(busy.iter().any(|n| n.eq_ignore_ascii_case(expect)), "{program} ocupada: {busy:?}");
    }

    #[test]
    fn powershell() {
        check(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", &["-NoLogo"], "ping -n 6 127.0.0.1\r", "PING.EXE");
    }

    #[test]
    fn cmd() {
        check(r"C:\Windows\System32\cmd.exe", &[], "ping -n 6 127.0.0.1\r", "PING.EXE");
    }

    #[test]
    fn git_bash() {
        check(r"C:\Program Files\Git\bin\bash.exe", &["--login", "-i"], "sleep 6\r", "sleep.exe");
    }
}
