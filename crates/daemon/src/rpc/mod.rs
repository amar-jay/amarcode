//! Selectable TCP JSON-line and WS/WSS transports for clients.
//!
//! Intentionally thin: accept connections, parse one JSON object per line,
//! dispatch methods, write results/errors, stream subscription events.
//!
//! Submodules:
//! - [`server`] bind/accept loop
//! - [`connection`] per-socket read/write and subscribe mode
//! - [`handler`] method dispatch into `service` / `store`
//!
//! No SQL and no ACP stdio in this module tree.

mod client_log;
pub mod connection;
pub mod handler;
pub mod server;

pub mod websocket;

mod workspace;

mod terminal;

pub(crate) mod web_auth;
