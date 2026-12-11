#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

struct ServerChild(Mutex<Option<Child>>);

impl Drop for ServerChild {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn find_free_loopback_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(5174)
}

fn wait_for_health(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    while Instant::now() < deadline {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut buf = [0u8; 64];
                if let Ok(n) = stream.read(&mut buf) {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    if text.contains("200") {
                        return true;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    false
}

fn resolve_repo_root() -> PathBuf {
    if let Ok(custom) = std::env::var("UIM_DESKTOP_ROOT") {
        return PathBuf::from(custom);
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn spawn_local_server(port: u16) -> Option<Child> {
    let root = resolve_repo_root();
    let npm_bin = if cfg!(windows) { "npm.cmd" } else { "npm" };
    Command::new(npm_bin)
        .args(["run", "start", "--", "--production"])
        .current_dir(root)
        .env("UIM_HOST", "127.0.0.1")
        .env("UIM_SERVER_PORT", port.to_string())
        .spawn()
        .ok()
}

fn main() {
    let port = std::env::var("UIM_SERVER_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or_else(find_free_loopback_port);

    let child = spawn_local_server(port);
    let _ = wait_for_health(port, Duration::from_secs(15));
    let target_url = format!("http://127.0.0.1:{port}/");

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ServerChild(Mutex::new(child)))
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(url) = target_url.parse() {
                    let _ = window.navigate(url);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<ServerChild>();
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running UImaneger desktop shell");
}
