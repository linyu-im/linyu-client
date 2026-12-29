use super::*;
use tauri::test::{mock_builder, mock_context, noop_assets};
use tokio::{
    io::AsyncReadExt,
    net::TcpListener,
    time::{sleep, timeout, Duration, Instant},
};

fn with_server<F: std::future::Future<Output = ()>>(
    run: impl FnOnce(Window<tauri::test::MockRuntime>, TcpListener, String) -> F,
) {
    let app = mock_builder()
        .plugin(init())
        .build(mock_context(noop_assets()))
        .unwrap();
    let window = tauri::window::WindowBuilder::new(&app, "probe")
        .build()
        .unwrap();
    tauri::async_runtime::block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/test", listener.local_addr().unwrap());
        run(window, listener, url).await;
    });
}

async fn pair<R: Runtime>(
    window: &Window<R>,
    listener: &TcpListener,
    url: &str,
) -> (Id, WebSocketStream<TcpStream>) {
    let (remote, id) = tokio::join!(
        async {
            let (tcp, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(tcp).await.unwrap()
        },
        connect(
            window.clone(),
            url.to_owned(),
            Channel::new(|_| Ok(())),
            None
        )
    );
    (id.unwrap(), remote)
}

#[test]
fn abrupt_disconnects_release_writers() {
    with_server(|window, listener, url| async move {
        for _ in 0..24 {
            let (_, remote) = pair(&window, &listener, &url).await;
            drop(remote);
        }
        sleep(Duration::from_millis(300)).await;
        assert_eq!(window.state::<ConnectionManager>().0.lock().await.len(), 0);
    });
}

#[test]
fn closed_ipc_channel_releases_socket() {
    with_server(|window, listener, url| async move {
        let channel = Channel::new(|_| Err(std::io::Error::other("webview closed").into()));
        let (remote, id) = tokio::join!(
            async {
                let (tcp, _) = listener.accept().await.unwrap();
                tokio_tungstenite::accept_async(tcp).await.unwrap()
            },
            connect(window.clone(), url, channel, None)
        );
        id.unwrap();
        let mut remote = remote;
        remote.send(Message::text("check")).await.unwrap();
        let mut buf = [0u8; 1];
        let read = timeout(Duration::from_secs(3), remote.get_mut().read(&mut buf)).await;
        assert_eq!(read.expect("unreleased socket").unwrap(), 0);
        assert!(window
            .state::<ConnectionManager>()
            .0
            .lock()
            .await
            .is_empty());
    });
}

#[test]
fn local_close_releases_socket_even_if_server_never_replies() {
    with_server(|window, listener, url| async move {
        let (id, mut remote) = pair(&window, &listener, &url).await;
        send(window.state(), id, WebSocketMessage::Close(None))
            .await
            .unwrap();
        assert!(matches!(remote.next().await, Some(Ok(Message::Close(_)))));
        let mut buf = [0u8; 1];
        let read = timeout(Duration::from_secs(3), remote.get_mut().read(&mut buf)).await;
        assert_eq!(read.expect("unreleased socket").unwrap(), 0);
        assert!(window
            .state::<ConnectionManager>()
            .0
            .lock()
            .await
            .is_empty());
    });
}

#[test]
fn stalled_write_does_not_block_another_socket() {
    with_server(|window, listener, url| async move {
        let (slow, _stalled) = pair(&window, &listener, &url).await;
        let (fast, mut remote) = pair(&window, &listener, &url).await;
        sleep(Duration::from_millis(30)).await;
        let blocked = async {
            for _ in 0..64 {
                send(
                    window.state(),
                    slow,
                    WebSocketMessage::Binary(vec![0; 1 << 20]),
                )
                .await?;
            }
            Ok::<(), Error>(())
        };
        tokio::pin!(blocked);
        assert!(timeout(Duration::from_secs(1), &mut blocked).await.is_err());
        timeout(Duration::from_secs(1), async {
            send(window.state(), fast, WebSocketMessage::Text("ok".into()))
                .await
                .unwrap();
            assert_eq!(remote.next().await.unwrap().unwrap(), Message::text("ok"));
            send(window.state(), fast, WebSocketMessage::Close(None))
                .await
                .unwrap();
        })
        .await
        .expect("slow peer blocked unrelated send or close");
        let result = timeout(Duration::from_secs(11), blocked).await.unwrap();
        assert!(matches!(result, Err(Error::WriteTimeout)));
        assert!(window
            .state::<ConnectionManager>()
            .0
            .lock()
            .await
            .is_empty());
    });
}

#[test]
fn handshake_expires_before_webview_retry() {
    with_server(|window, listener, url| async move {
        let start = Instant::now();
        let stalled = async {
            let (mut tcp, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            tcp.read_to_end(&mut request).await.unwrap();
            assert!(request.starts_with(b"GET "));
        };
        let (_, result) = timeout(Duration::from_secs(15), async {
            tokio::join!(
                stalled,
                connect(window.clone(), url, Channel::new(|_| Ok(())), None)
            )
        })
        .await
        .expect("native handshake still running at webview timeout");
        assert!(matches!(result, Err(Error::HandshakeTimeout)));
        println!("stalled handshake cancelled in {:?}", start.elapsed());
        assert!(window
            .state::<ConnectionManager>()
            .0
            .lock()
            .await
            .is_empty());
    });
}
