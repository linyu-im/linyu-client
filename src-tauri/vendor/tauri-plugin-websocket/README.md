# tauri-plugin-websocket 2.4.2

Rust plugin and global API script from the [crates.io release](https://crates.io/crates/tauri-plugin-websocket/2.4.2).
Original archive SHA-256 `fe037be7e1c30be639fe12dc3077e8ec4709e6f30ca4a6016b7edc76232ae9ee`.
Distributed under MIT or Apache-2.0. The original license files are included.

Linyu limits handshake time to 13 seconds (the webview deadline is 15 seconds),
registers connections before returning their IDs, serializes writes per socket,
and releases both halves on transport failure or disconnect. The IPC commands,
TLS settings, JavaScript API and permissions are unchanged.

Run `cargo test --manifest-path vendor/tauri-plugin-websocket/Cargo.toml` from
`src-tauri`. The regression tests use the Tauri mock runtime and loopback TCP.
Recheck them against upstream before removing this path dependency on upgrade.
