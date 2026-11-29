#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn get(port: u16, path: &str) -> std::io::Result<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))?;
    stream.set_read_timeout(Some(Duration::from_secs(20)))?;
    write!(stream, "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    let mut response = String::new();
    stream.take(64 * 1024).read_to_string(&mut response)?;
    Ok(response)
}

/// COM Studio (or a terminal) that started the server can go away before it: logging a request must
/// not take the server down with it.
#[test]
fn the_dev_server_survives_its_output_being_closed() {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let root = std::env::temp_dir().join(format!("nata_dev_output_{nanos}"));
    std::fs::create_dir_all(root.join("app")).unwrap();
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();

    let mut child = Command::new(env!("CARGO_BIN_EXE_com-compiler"))
        .args(["dev", "--dir"])
        .arg(&root)
        .args(["--port", &port.to_string()])
        .env("COM_WORKER", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let mut server = Server(child);

    let mut lines = BufReader::new(stdout);
    let mut line = String::new();
    while !line.contains("Ready") {
        line.clear();
        assert!(lines.read_line(&mut line).unwrap() > 0, "the server stopped before it was ready");
    }
    let started = Instant::now();
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(started.elapsed() < Duration::from_secs(10), "the server is not listening");
        std::thread::sleep(Duration::from_millis(50));
    }

    // Both readers go away, as when the program that started the server quits
    drop(lines);
    drop(stderr);
    for _ in 0..2 {
        let response = get(port, "/missing-page");
        assert!(response.as_ref().is_ok_and(|r| r.starts_with("HTTP/1.1 ")), "no response: {response:?}");
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.0.try_wait().unwrap().is_none(), "the server exited");
    drop(server);
    let _ = std::fs::remove_dir_all(&root);
}
