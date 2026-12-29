# Linyu HTTP plugin

This directory contains the Rust side of [tauri-plugin-http 2.5.7](https://crates.io/crates/tauri-plugin-http/2.5.7), its plugin build script, JavaScript registration script and permissions. The original crate SHA-256 in Cargo.lock was `d8f069451c4e87e7e2636b7f065a4c52866c4ce5e60e2d53fa1038edb6d184dc`. The original MIT and Apache 2.0 licenses are included. Linyu uses the upstream JavaScript package.

## Local changes

- For a POST to a path ending in `/api/basic/v1/message/send`, a Tower layer records successful connections. A reqwest builder or connection error before any successful connection produces the exact IPC string `LINYU_MESSAGE_NOT_DISPATCHED`. Timeouts and errors after a connection succeeded retain the original error, including failures following redirects or automatic retries. This relies on creating a new client for each request. Recheck that invariant when updating reqwest or the plugin.
- A single Webview resource owns the pending request and then its cancellation sender. Release it on completion, failure or cancellation. Response body resources keep their original read and cancellation lifecycle.
- The optional `linyu-ipc-tests` feature enables Tauri mock webviews. On Windows MSVC the test binary requests Common Controls 6 for those tests.

Run the loopback and resource tests from `src-tauri`.

```sh
cargo test -p linyu -p tauri-plugin-http --locked --offline --lib --features tauri-plugin-http/linyu-ipc-tests
```
