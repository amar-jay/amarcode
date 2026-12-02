//! Live session / agent-run coordination.
//!
//! The **only** place that joins ACP I/O, SQLite, and the `EditorEvent` bus.
//! `store` and `acp` stay segmented; this module owns ordering.
//!
//! ## Store-first rule
//!
//! For every meaningful ACP outcome (request result or durable inbound notification):
//!
//! 1. **Persist** product state and selected raw milestones to `store`
//! 2. **Then** publish `EditorEvent` / complete the client RPC result
//!
//! Never fan out or return durable claims that SQLite does not yet contain.
//! Token-level session updates are deliberately not duplicated in `acp_events`;
//! their accumulated message/part state remains durable.
//!
//! ## Layout
//!
//! - [`manager`] public `SessionManager` API (start/prompt/cancel/respond)
//! - [`inbound`] ACP inbound worker + notification routing
//! - [`messages`] streaming assistant messages, parts, run completion
//! - [`subagents`] ACP subagent (child) sessions
//! - [`types`] shared live-run state and public result types
//! - [`util`] pure helpers (timestamps, payload extraction, emit)

mod failures;
mod inbound;
mod manager;
mod messages;
mod runtime;
pub(crate) mod session_config;
mod subagents;
mod terminal;
mod types;
mod usage;
mod util;

pub use failures::ClassifiedFailure;
pub(crate) use failures::{classify_acp_failure, classify_message, with_stderr_detail};

pub use manager::SessionManager;
pub use types::{PendingAgentRequest, PromptResult};
