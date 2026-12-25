#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::ffi::OsStr;
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
#[cfg(unix)]
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};
use tauri::Manager;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct ServerChild(Mutex<Option<Child>>);

impl ServerChild {
    fn stop(&self) {
        // Concurrent shutdown paths must wait until the group has been reaped.
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = slot.take() {
            stop_server_child(&mut child);
        }
    }
}

impl Drop for ServerChild {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(unix)]
static SHUTDOWN_SIGNAL: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
fn install_shutdown_handlers() -> std::io::Result<()> {
    unsafe extern "C" {
        fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    }

    extern "C" fn record_signal(sig: i32) {
        SHUTDOWN_SIGNAL.store(sig, Ordering::Relaxed);
    }

    for sig in [2, 15, 1] {
        // SIGINT, SIGTERM, SIGHUP
        // SAFETY: the handler has static lifetime and only performs an atomic store.
        // Use a raw return value because SIG_ERR and SIG_DFL are not functions.
        if unsafe { signal(sig, record_signal) } == usize::MAX {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(unix)]
fn exit_if_signaled(server: &ServerChild) {
    let sig = SHUTDOWN_SIGNAL.load(Ordering::Relaxed);
    if sig != 0 {
        server.stop();
        std::process::exit(128 + sig);
    }
}

#[cfg(unix)]
fn watch_shutdown_signals(server: &Arc<ServerChild>) {
    // Keep Drop effective if Tauri setup fails or the app returns normally.
    let server = Arc::downgrade(server);
    std::thread::spawn(move || {
        while server.strong_count() != 0 {
            if SHUTDOWN_SIGNAL.load(Ordering::Relaxed) != 0 {
                if let Some(server) = server.upgrade() {
                    exit_if_signaled(&server);
                }
                return;
            }
            sleep(Duration::from_millis(50));
        }
    });
}

#[cfg(unix)]
fn signal_server_group(pid: u32, signal: &str) -> bool {
    let mut kill = Command::new("kill");
    kill.arg(signal);
    #[cfg(not(target_os = "macos"))]
    kill.arg("--");
    kill.arg(format!("-{pid}"))
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn stop_server_child(child: &mut Child) {
    #[cfg(not(unix))]
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    {
        let pid = child.id();
        signal_server_group(pid, "-TERM");
        // Allow the server's 6-second hard shutdown timer to finish cleanup.
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            // A launcher can exit before the server it spawned.
            if matches!(child.try_wait(), Ok(Some(_))) && !signal_server_group(pid, "-0") {
                return;
            }
            sleep(
                Duration::from_millis(50).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
        signal_server_group(pid, "-KILL");
    }
    #[cfg(windows)]
    let _ = Command::new("taskkill")
        .creation_flags(CREATE_NO_WINDOW)
        .arg("/PID")
        .arg(child.id().to_string())
        .args(["/T", "/F"])
        .status();

    let _ = child.kill();
    let _ = child.wait();
}

fn find_free_loopback_port() -> u16 {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .and_then(|l| l.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(5174)
}

fn check_running(server: &ServerChild) -> Result<(), String> {
    #[cfg(unix)]
    exit_if_signaled(server);
    let mut slot = server.0.lock().unwrap_or_else(|e| e.into_inner());
    let Some(child) = slot.as_mut() else {
        return Err("サーバは停止しました。".into());
    };
    match child.try_wait() {
        Ok(None) => Ok(()),
        Ok(Some(status)) => Err(format!("サーバが起動中に終了しました ({status})。")),
        Err(err) => Err(format!("サーバの状態を確認できませんでした ({err})。")),
    }
}

fn wait_for_health(server: &ServerChild, port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let req =
        format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    let addr = (Ipv4Addr::LOCALHOST, port).into();
    let probe_timeout = Duration::from_millis(300);
    while Instant::now() < deadline {
        check_running(server)?;
        if let Ok(mut stream) = TcpStream::connect_timeout(&addr, probe_timeout) {
            let mut status = [0; 13];
            if stream.set_read_timeout(Some(probe_timeout)).is_ok()
                && stream.write_all(req.as_bytes()).is_ok()
                && stream.read_exact(&mut status).is_ok()
                && matches!(&status, b"HTTP/1.1 200 " | b"HTTP/1.0 200 ")
            {
                return check_running(server);
            }
        }
        sleep(Duration::from_millis(120));
    }
    check_running(server)?;
    Err(format!(
        "{} 秒以内に /health が HTTP 200 を返しませんでした。",
        timeout.as_secs()
    ))
}

fn resolve_server_launch(root: &Path) -> Command {
    let bundle = root.join("dist-server/index.mjs");
    let tsx = root.join("node_modules/tsx/dist/cli.mjs");
    let source = root.join("server/index.ts");
    if bundle.is_file() {
        let mut cmd = Command::new("node");
        cmd.arg(bundle).arg("--production");
        cmd
    } else if tsx.is_file() && source.is_file() {
        let mut cmd = Command::new("node");
        cmd.arg(tsx).arg(source).arg("--production");
        cmd
    } else {
        let mut cmd = Command::new(if cfg!(windows) { "npm.cmd" } else { "npm" });
        cmd.args(["run", "start", "--", "--production"]);
        cmd
    }
}

fn check_frontend_dist(root: &Path) -> Result<(), String> {
    if root.join("dist").join("index.html").is_file() {
        Ok(())
    } else {
        Err("UI が未ビルドです（npm run build を実行してください）".into())
    }
}

fn resolve_app_root(
    env_root: Option<&OsStr>,
    resource_dir: Option<&Path>,
    cwd: &Path,
    use_resource_dir: bool,
) -> (PathBuf, bool) {
    if let Some(root) = env_root.filter(|root| !root.is_empty()) {
        return (PathBuf::from(root), false);
    }
    if let Some(root) = resource_dir.filter(|root| {
        use_resource_dir
            && root.join("dist/index.html").is_file()
            && root.join("dist-server/index.mjs").is_file()
    }) {
        return (root.to_path_buf(), true);
    }
    (cwd.to_path_buf(), false)
}

fn strip_windows_verbatim_str(raw: &str) -> String {
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    if let Some(drive) = raw.strip_prefix(r"\\?\") {
        if matches!(drive.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic()) {
            return drive.to_owned();
        }
    }
    raw.to_owned()
}

fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    path.to_str()
        .map(strip_windows_verbatim_str)
        .map(PathBuf::from)
        .unwrap_or(path)
}

fn resolve_workspaces_dir(
    env_val: Option<&OsStr>,
    using_packaged_resources: bool,
    app_data_dir: Option<&Path>,
) -> Option<PathBuf> {
    if env_val.is_some_and(|value| !value.is_empty()) || !using_packaged_resources {
        return None;
    }
    app_data_dir.map(|dir| strip_windows_verbatim_prefix(dir.join("workspaces")))
}

fn start_server(root: &Path, port: u16, workspaces_dir: Option<&Path>) -> Result<Child, String> {
    let root = std::path::absolute(root)
        .map(strip_windows_verbatim_prefix)
        .map_err(|err| format!("プロジェクトルートを開けません ({err})。"))?;
    check_frontend_dist(&root)?;
    // Do not accept a health response from a server already using the port.
    TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .map_err(|err| format!("ポートを使用できません ({err})。"))?;
    let mut cmd = resolve_server_launch(&root);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    if let Some(workspaces_dir) = workspaces_dir {
        cmd.env("UIM_WORKSPACES_DIR", workspaces_dir);
    }
    let child = cmd
        .current_dir(root)
        .env("UIM_HOST", "127.0.0.1")
        .env("UIM_SERVER_PORT", port.to_string())
        .spawn()
        .map_err(|err| {
            format!(
                "{} を起動できません ({err})。",
                cmd.get_program().to_string_lossy()
            )
        })?;
    Ok(child)
}

fn startup_error_data_url(port: u16, reason: &str) -> String {
    let reason = reason
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;");
    let html = format!(
        r#"<!doctype html><html lang="ja"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<title>UImaneger 起動エラー</title>
<h1>ローカルサーバを起動できません</h1>
<p>127.0.0.1:{port} — {reason}</p>
<p>ポートの使用状況、Node.js の PATH、UIM_DESKTOP_ROOT と .env を確認してください。</p>
<p>プロジェクトルートで npm run build と npm run build:server を実行後、再起動してください。</p></html>"#
    );
    let mut url = String::from("data:text/html;charset=utf-8,");
    for byte in html.bytes() {
        write!(url, "%{byte:02X}").unwrap();
    }
    url
}

fn main() -> tauri::Result<()> {
    let port = std::env::var("UIM_SERVER_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|&v| v != 0)
        .unwrap_or_else(find_free_loopback_port);

    #[cfg(unix)]
    install_shutdown_handlers()?;

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(ServerChild(Mutex::new(None))))
        .setup(move |app| {
            let resource_dir = app.path().resource_dir().ok();
            let app_data_dir = app.path().app_data_dir().ok();
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            let (root, using_packaged_resources) = resolve_app_root(
                std::env::var_os("UIM_DESKTOP_ROOT").as_deref(),
                resource_dir.as_deref(),
                &cwd,
                !tauri::is_dev(),
            );
            let workspaces_dir = resolve_workspaces_dir(
                std::env::var_os("UIM_WORKSPACES_DIR").as_deref(),
                using_packaged_resources,
                app_data_dir.as_deref(),
            );
            let server = app.state::<Arc<ServerChild>>();
            // Publish the child before the watcher can act on a pending signal.
            let launch = start_server(&root, port, workspaces_dir.as_deref()).map(|child| {
                *server.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
            });
            #[cfg(unix)]
            watch_shutdown_signals(&server);
            let health =
                launch.and_then(|()| wait_for_health(&server, port, Duration::from_secs(15)));
            let target_url = match health {
                Ok(()) => format!("http://127.0.0.1:{port}/"),
                Err(reason) => {
                    server.stop();
                    startup_error_data_url(port, &reason)
                }
            };

            if let Some(window) = app.get_webview_window("main") {
                window.navigate(target_url.parse()?)?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<Arc<ServerChild>>().stop();
            }
        })
        .build(tauri::generate_context!())?
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                app_handle.state::<Arc<ServerChild>>().stop();
            }
        });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn frontend_dist_requires_index_file() {
        let root = std::env::temp_dir().join(format!("uim-dist-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let index = root.join("dist/index.html");
        let missing = check_frontend_dist(&root);
        fs::create_dir_all(index.parent().unwrap()).unwrap();
        fs::write(index, "").unwrap();
        let built = check_frontend_dist(&root);
        fs::remove_dir_all(root).unwrap();
        assert!(missing.unwrap_err().contains("npm run build"));
        assert_eq!(built, Ok(()));
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_signal_reaps_server_before_exit() {
        use std::process::Stdio;

        // Isolate process-wide handlers and process::exit from the test runner.
        const MODE: &str = "UIM_TEST_SHUTDOWN_SIGNAL";
        if let Ok(signal) = std::env::var(MODE) {
            install_shutdown_handlers().unwrap();
            let child = Command::new("sleep")
                .arg("30")
                .process_group(0)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            println!("server-pid={}", child.id());
            let server = Arc::new(ServerChild(Mutex::new(Some(child))));
            assert!(Command::new("kill")
                .args([&signal, &std::process::id().to_string()])
                .status()
                .unwrap()
                .success());
            if signal == "-TERM" {
                watch_shutdown_signals(&server);
                sleep(Duration::from_secs(3));
            } else {
                // Exercise startup independently of the polling thread.
                let _ = wait_for_health(&server, 0, Duration::from_secs(3));
            }
            panic!("shutdown signal was missed");
        }

        for (signal, code) in [("-TERM", 143), ("-INT", 130), ("-HUP", 129)] {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "tests::shutdown_signal_reaps_server_before_exit",
                    "--nocapture",
                ])
                .env(MODE, signal)
                .output()
                .unwrap();
            assert_eq!(output.status.code(), Some(code), "{output:?}");
            let stdout = String::from_utf8(output.stdout).unwrap();
            let pid = stdout
                .split_once("server-pid=")
                .unwrap()
                .1
                .lines()
                .next()
                .unwrap()
                .parse()
                .unwrap();
            assert!(
                !signal_server_group(pid, "-0"),
                "{signal} left group {pid} alive"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn stops_server_and_sleep_in_same_process_group() {
        use std::io::{BufRead, BufReader};
        use std::process::Stdio;

        // Report readiness after installing the handler and starting sleep.
        // The shell must reap sleep before it can exit successfully.
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(
                r#"
                trap 'wait "$pid"; exit 0' TERM
                sleep 30 &
                pid=$!
                echo "$pid"
                wait "$pid"
                exit 1
            "#,
            )
            .process_group(0)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let pid = line.trim().parse::<u32>().unwrap();
        stop_server_child(&mut child);
        assert!(child.try_wait().unwrap().unwrap().success());
        assert!(!Command::new("kill")
            .arg("-0")
            .arg(pid.to_string())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success());
    }

    fn fixture_dir(files: &[&str]) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "uim fixture {}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        fs::create_dir(&root).unwrap();
        for file in files {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
        }
        root
    }

    fn assert_launch(files: &[&str], program: &str, args: &[&str]) {
        let root = fixture_dir(files);
        let cmd = resolve_server_launch(&root);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(cmd.get_program(), program);
        let expected: Vec<_> = args
            .iter()
            .map(|arg| {
                if arg.contains('/') {
                    root.join(arg).into_os_string()
                } else {
                    (*arg).into()
                }
            })
            .collect();
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), expected);
    }

    const FRONTEND: &str = "dist/index.html";
    const BUNDLE: &str = "dist-server/index.mjs";
    const TSX: &str = "node_modules/tsx/dist/cli.mjs";
    const SOURCE: &str = "server/index.ts";

    #[test]
    fn explicit_app_root_wins_over_complete_resources() {
        let resources = fixture_dir(&[FRONTEND, BUNDLE]);
        let override_root = OsStr::new("override");
        let resolved = resolve_app_root(
            Some(override_root),
            Some(&resources),
            Path::new("cwd"),
            true,
        );
        fs::remove_dir_all(resources).unwrap();
        assert_eq!(resolved, (PathBuf::from(override_root), false));
    }

    #[test]
    fn empty_app_root_falls_through() {
        let resources = fixture_dir(&[FRONTEND, BUNDLE]);
        let resolved = resolve_app_root(
            Some(OsStr::new("")),
            Some(&resources),
            Path::new("cwd"),
            true,
        );
        fs::remove_dir_all(&resources).unwrap();
        assert_eq!(resolved, (resources, true));
    }

    #[test]
    fn complete_resources_win_over_cwd() {
        let resources = fixture_dir(&[FRONTEND, BUNDLE]);
        let resolved = resolve_app_root(None, Some(&resources), Path::new("cwd"), true);
        fs::remove_dir_all(&resources).unwrap();
        assert_eq!(resolved, (resources, true));
    }

    #[test]
    fn dev_mode_ignores_complete_resources() {
        let resources = fixture_dir(&[FRONTEND, BUNDLE]);
        let cwd = Path::new("cwd");
        let resolved = resolve_app_root(None, Some(&resources), cwd, false);
        fs::remove_dir_all(resources).unwrap();
        assert_eq!(resolved, (cwd.to_path_buf(), false));
    }

    #[test]
    fn incomplete_resources_fall_back_to_cwd() {
        let cwd = Path::new("cwd");
        for files in [[FRONTEND], [BUNDLE]] {
            let resources = fixture_dir(&files);
            let resolved = resolve_app_root(None, Some(&resources), cwd, true);
            fs::remove_dir_all(resources).unwrap();
            assert_eq!(resolved, (cwd.to_path_buf(), false));
        }
    }

    #[test]
    fn packaged_workspaces_default_to_app_data_without_an_override() {
        let app_data = Path::new("app-data");
        for env_val in [None, Some(OsStr::new(""))] {
            assert_eq!(
                resolve_workspaces_dir(env_val, true, Some(app_data)),
                Some(app_data.join("workspaces"))
            );
        }
    }

    #[test]
    fn workspaces_default_preserves_override_and_requires_packaged_app_data() {
        let app_data = Path::new("app-data");
        assert_eq!(
            resolve_workspaces_dir(Some(OsStr::new("override")), true, Some(app_data)),
            None
        );
        assert_eq!(resolve_workspaces_dir(None, false, Some(app_data)), None);
        assert_eq!(resolve_workspaces_dir(None, true, None), None);
    }

    #[test]
    fn strips_windows_verbatim_prefixes_from_drive_and_unc_paths() {
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\C:\Program Files\UImaneger"),
            r"C:\Program Files\UImaneger"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\UNC\srv\share\app"),
            r"\\srv\share\app"
        );
    }

    #[test]
    fn preserves_other_paths_when_stripping_windows_verbatim_prefixes() {
        for path in [
            "/usr/lib/UImaneger",
            r"C:\Program Files\UImaneger",
            r"\\srv\share\app",
            r"\\?\Volume{guid}\app",
        ] {
            assert_eq!(strip_windows_verbatim_str(path), path);
        }
    }

    #[test]
    fn prefers_bundle_over_tsx() {
        assert_launch(&[BUNDLE, TSX, SOURCE], "node", &[BUNDLE, "--production"]);
    }

    #[test]
    fn runs_tsx_directly() {
        assert_launch(&[TSX, SOURCE], "node", &[TSX, SOURCE, "--production"]);
    }

    #[test]
    fn falls_back_to_npm_without_both_files() {
        for files in [&[][..], &[TSX], &[SOURCE]] {
            assert_launch(
                files,
                if cfg!(windows) { "npm.cmd" } else { "npm" },
                &["run", "start", "--", "--production"],
            );
        }
    }

    #[test]
    fn escapes_startup_reason_before_url_encoding() {
        let url = startup_error_data_url(54321, "<script>\"&'#%");
        let parsed = tauri::Url::parse(&url).unwrap();
        let encoded = parsed
            .as_str()
            .strip_prefix("data:text/html;charset=utf-8,")
            .unwrap();
        let bytes = encoded
            .split('%')
            .skip(1)
            .map(|s| u8::from_str_radix(s, 16).unwrap())
            .collect();
        let html = String::from_utf8(bytes).unwrap();
        assert!(html.contains("127.0.0.1:54321"));
        assert!(html.contains("&lt;script&gt;&quot;&amp;&#39;#%"));
        assert!(!html.contains("<script>"));
    }

    #[test]
    fn free_port_can_be_bound_on_loopback() {
        let port = find_free_loopback_port();
        assert_ne!(port, 0);
        let _listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
    }
}
