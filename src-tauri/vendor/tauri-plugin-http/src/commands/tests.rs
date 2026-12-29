use super::*;
use tauri::{
    ipc::{InvokeResponseBody, IpcResponse},
    test::{mock_app, MockRuntime},
    WebviewWindowBuilder,
};

fn with_webview<F: Future<Output = ()>>(test: impl FnOnce(Webview<MockRuntime>) -> F) {
    let app = mock_app();
    let window = WebviewWindowBuilder::new(&app, "probe", Default::default())
        .build()
        .unwrap();
    let view = window.as_ref();
    let before = view.resources_table().names().count();
    tauri::async_runtime::block_on(test(view.clone()));
    assert_eq!(view.resources_table().names().count(), before);
}

fn buffered(view: &Webview<MockRuntime>) -> ResourceId {
    view.resources_table().add_request(Box::pin(async {
        Ok(reqwest::Response::from(http::Response::new("payload")))
    }))
}

async fn chunk(view: &Webview<MockRuntime>, rid: ResourceId) -> Vec<u8> {
    let response = fetch_read_body(view.clone(), rid).await.unwrap();
    match response.body().unwrap() {
        InvokeResponseBody::Raw(bytes) => bytes,
        _ => panic!("unexpected response type"),
    }
}

#[test]
fn success_keeps_response_readable_until_eof() {
    with_webview(|view| async move {
        let response = fetch_send(view.clone(), buffered(&view)).await.unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(chunk(&view, response.rid).await, b"payload\0");
        assert_eq!(chunk(&view, response.rid).await, [1]);
    });
}

#[test]
fn cancellation_after_headers_only_drops_the_response_body_on_request() {
    with_webview(|view| async move {
        let rid = buffered(&view);
        let response = fetch_send(view.clone(), rid).await.unwrap();
        fetch_cancel(view.clone(), rid).unwrap();
        assert!(view.resources_table().has(response.rid));
        fetch_cancel_body(view.clone(), response.rid).await.unwrap();
    });
}

#[test]
fn failed_requests_do_not_accumulate_handles() {
    with_webview(|view| async move {
        for _ in 0..100 {
            let rid = view
                .resources_table()
                .add_request(Box::pin(async { Err(Error::MessageNotDispatched) }));
            let result = fetch_send(view.clone(), rid).await;
            assert!(matches!(result, Err(Error::MessageNotDispatched)));
        }
    });
}

#[test]
fn canceled_before_send_drops_the_unpolled_request() {
    with_webview(|view| async move {
        let rid = view.resources_table().add_request(Box::pin(async {
            panic!("a canceled request must not be sent")
        }));
        fetch_cancel(view.clone(), rid).unwrap();
        assert!(fetch_send(view, rid).await.is_err());
    });
}

#[test]
fn canceled_while_waiting_is_not_reported_as_an_unsent_message() {
    with_webview(|view| async move {
        let (tx, rx) = channel::<()>();
        let rid = view.resources_table().add_request(Box::pin(async move {
            tx.send(()).unwrap();
            std::future::pending().await
        }));
        let cancel = async {
            rx.await.unwrap();
            let other = buffered(&view);
            fetch_cancel(view.clone(), rid).unwrap();
            let response = fetch_send(view.clone(), other).await.unwrap();
            assert_eq!(chunk(&view, response.rid).await, b"payload\0");
            assert_eq!(chunk(&view, response.rid).await, [1]);
        };
        let (response, _) = tokio::join!(fetch_send(view.clone(), rid), cancel);
        assert!(matches!(response, Err(Error::RequestCanceled)));
    });
}
