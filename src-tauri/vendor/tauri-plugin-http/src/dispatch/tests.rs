use super::*;
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener},
    thread,
    time::{Duration, Instant},
};

const SEND: &str = "/api/basic/v1/message/send";
const MARKER: &str = "LINYU_MESSAGE_NOT_DISPATCHED";

fn localhost() -> TcpListener {
    TcpListener::bind("127.0.0.1:0").unwrap()
}

fn closed_port() -> SocketAddr {
    localhost().local_addr().unwrap()
}

fn request(addr: SocketAddr, method: Method, path: &str, timeout: Duration) -> Error {
    let url = Url::parse(&format!("http://{addr}{path}?_t=123")).unwrap();
    let builder = ClientBuilder::new().no_proxy().timeout(timeout);
    let (builder, guard) = Dispatch::observe(builder, &method, &url);
    let request = builder.build().unwrap().request(method, url).body("hello");
    let err = tauri::async_runtime::block_on(async { request.send().await }).unwrap_err();
    guard.error(err)
}

fn after_post(
    reply: impl FnOnce(&mut std::net::TcpStream) + Send + 'static,
    timeout: Duration,
) -> Error {
    let listener = localhost();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut stream = loop {
            if let Ok((socket, _)) = listener.accept() {
                break socket;
            }
            assert!(Instant::now() < deadline, "request never arrived");
            thread::sleep(Duration::from_millis(5));
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut seen = Vec::new();
        let mut buf = [0; 2048];
        while !seen.ends_with(b"\r\n\r\nhello") {
            let len = stream.read(&mut buf).unwrap();
            assert_ne!(len, 0);
            seen.extend_from_slice(&buf[..len]);
        }
        assert!(seen.starts_with(b"POST /api/basic/v1/message/send?"));
        reply(&mut stream)
    });
    let err = request(addr, Method::POST, SEND, timeout);
    server.join().unwrap();
    err
}

#[test]
fn only_an_unsent_message_post_gets_the_exact_ipc_marker() {
    let error = request(closed_port(), Method::POST, SEND, Duration::from_secs(10));
    assert_eq!(serde_json::to_value(&error).unwrap(), MARKER);
}

#[test]
fn non_send_routes_and_get_keep_the_network_error() {
    for (method, path) in [
        (Method::POST, "/api/basic/v1/message/list"),
        (Method::GET, SEND),
    ] {
        assert!(
            matches!(request(closed_port(), method, path, Duration::from_secs(10)), Error::Network(e) if e.is_connect())
        );
    }
}

#[test]
fn dropped_reply_after_body_is_ambiguous() {
    let error = after_post(|_| {}, Duration::from_secs(10));
    assert!(matches!(error, Error::Network(_)));
}

#[test]
fn failed_redirect_after_body_is_ambiguous() {
    let target = closed_port();
    let error = after_post(
        move |stream| {
            write!(stream, "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{target}{SEND}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        },
        Duration::from_secs(10),
    );
    assert!(matches!(error, Error::Network(e) if e.is_connect()));
}

#[test]
fn timeout_after_body_is_ambiguous() {
    let error = after_post(
        |_| thread::sleep(Duration::from_secs(2)),
        Duration::from_secs(1),
    );
    assert!(matches!(error, Error::Network(e) if e.is_timeout()));
}

#[test]
fn stalled_tls_handshake_keeps_the_timeout_error() {
    // The TCP backlog accepts the connection, but there is no TLS peer to reply.
    let listener = localhost();
    let url = Url::parse(&format!("https://{}{SEND}", listener.local_addr().unwrap())).unwrap();
    let builder = ClientBuilder::new()
        .no_proxy()
        .connect_timeout(Duration::from_millis(400))
        .timeout(Duration::from_secs(4));
    let (builder, guard) = Dispatch::observe(builder, &Method::POST, &url);
    let request = builder.build().unwrap().post(url).body("hello");
    let error = tauri::async_runtime::block_on(async { request.send().await }).unwrap_err();
    assert!(matches!(guard.error(error), Error::Network(e) if e.is_timeout()));
}

#[test]
fn local_builder_failure_never_attempts_a_connection() {
    let url = Url::parse(&format!("http://{}{SEND}", closed_port())).unwrap();
    let (builder, guard) = Dispatch::observe(ClientBuilder::new().no_proxy(), &Method::POST, &url);
    let request = builder.build().unwrap().post(url).header("x-local", "\n");
    let error = tauri::async_runtime::block_on(async { request.send().await }).unwrap_err();
    assert!(error.is_builder());
    assert_eq!(serde_json::to_value(guard.error(error)).unwrap(), MARKER);
}
