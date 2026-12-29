use crate::Error;
use http::Method;
use reqwest::ClientBuilder;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tower::util::MapResponseLayer;
use url::Url;

/// Only for the original send, never for status checks or other HTTP operations.
pub(crate) struct Dispatch(Option<Arc<AtomicBool>>);

impl Dispatch {
    pub(crate) fn observe(
        builder: ClientBuilder,
        method: &Method,
        url: &Url,
    ) -> (ClientBuilder, Self) {
        if method != Method::POST || !url.path().ends_with("/api/basic/v1/message/send") {
            return (builder, Self(None));
        }

        // fetch builds a fresh Client per request. Observe every successful connection,
        // including attempts before a redirect or an internal protocol retry. Never reset
        // this evidence just because a subsequent connection failed.
        let connected = Arc::new(AtomicBool::new(false));
        let flag = connected.clone();
        let builder = builder.connector_layer(MapResponseLayer::new(move |connection| {
            flag.store(true, Ordering::Release);
            connection
        }));
        (builder, Self(Some(connected)))
    }

    pub(crate) fn error(&self, error: reqwest::Error) -> Error {
        if let Some(connected) = &self.0 {
            if !connected.load(Ordering::Acquire)
                && !error.is_timeout()
                && (error.is_connect() || error.is_builder())
            {
                return Error::MessageNotDispatched;
            }
        }
        error.into()
    }
}

#[cfg(test)]
mod tests;
