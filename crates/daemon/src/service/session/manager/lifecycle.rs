//! Live run and turn shutdown lifecycle.

use super::*;

impl SessionManager {
    /// Cancel the live run for a chat.
    pub fn cancel(&self, chat_id: &str) -> Result<()> {
        self.cancel_inner(chat_id, false, None).map(|_| ())
    }

    /// A queue cancellation also covers startup before a live run exists.
    pub fn cancel_if_running(&self, chat_id: &str) -> Result<()> {
        self.cancel_inner(chat_id, true, None).map(|_| ())
    }

    /// Cancel only if the run is still handling the expected user message.
    pub fn cancel_turn(&self, chat_id: &str, run_id: &str, user_message_id: &str) -> Result<bool> {
        self.cancel_inner(chat_id, true, Some((run_id, user_message_id)))
    }

    fn cancel_inner(
        &self,
        chat_id: &str,
        allow_missing: bool,
        expected: Option<(&str, &str)>,
    ) -> Result<bool> {
        let live = {
            let mut guard = self
                .inner
                .state
                .lock()
                .map_err(|_| Error::msg("session lock poisoned"))?;
            if let Some((run_id, user_message_id)) = expected {
                let matches = guard.get(chat_id).is_some_and(|live| {
                    live.run_id == run_id
                        && live.active_user_message_id.as_deref() == Some(user_message_id)
                });
                if !matches {
                    return Ok(false);
                }
            }
            guard.remove(chat_id)
        };

        let Some(mut live) = live else {
            if allow_missing {
                return Ok(false);
            }
            return Err(Error::msg(format!("no live run for chat: {chat_id}")));
        };

        let active_user_message_id = live.active_user_message_id.clone();
        let run_id = live.run_id.clone();
        remove_pending_requests_for_run(&self.inner, &run_id);
        self.inner.terminals.release_run(&run_id);

        let shutting_down = self.agents.shutdown.requested();
        if !shutting_down {
            let _ = self.acp_notify(
                &run_id,
                &live.client,
                AgentRpcMethod::Cancel,
                json!({ "sessionId": live.acp_session_id }),
            );
        }
        // Prefer session/close when the agent advertised it; cancel is enough for now.
        let _ = live.client.kill();

        for message_id in take_streaming_messages_from_live(&mut live) {
            finalize_message(&self.inner, &message_id, MessageStatus::Interrupted)?;
            self.emit(EditorEvent::MessageUpdated {
                message_id,
                status: MessageStatus::Interrupted,
            });
        }

        if let Some(user_message_id) = active_user_message_id {
            self.emit(EditorEvent::TurnUpdated {
                chat_id: chat_id.to_owned(),
                run_id: run_id.clone(),
                user_message_id,
                request_id: None,
                status: TurnStatus::Cancelled,
                stop_reason: Some(
                    if shutting_down {
                        "shutdown"
                    } else {
                        "cancelled"
                    }
                    .into(),
                ),
                error_message: None,
                error_kind: None,
            });
        }

        self.inner
            .store
            .update_run(&run_id, RunStatus::Stopped, None, None)?;
        self.emit(EditorEvent::RunUpdated {
            run_id,
            status: RunStatus::Stopped,
            error_message: None,
            error_kind: None,
        });
        self.emit(EditorEvent::AgentConnectionChanged {
            agent_id: live.agent_id,
            connected: false,
            error_message: None,
            error_kind: None,
        });
        Ok(true)
    }

    /// Stop one ACP subagent's foreground work with `session/cancel`. The
    /// child stays open and the chat's own turn continues; the agent confirms
    /// with an `idle` state whose stop reason is `cancelled`.
    pub fn cancel_subagent(&self, chat_id: &str, session_id: &str) -> Result<()> {
        let (run_id, client, pending) = {
            let state = self
                .inner
                .state
                .lock()
                .map_err(|_| Error::msg("session lock poisoned"))?;
            let live = state
                .get(chat_id)
                .ok_or_else(|| Error::msg(format!("no live run for chat: {chat_id}")))?;
            if live.acp_session_id.is_none() {
                return Err(Error::msg("ACP session setup has not succeeded"));
            }
            let subagent = live
                .subagents
                .get(session_id)
                .ok_or_else(|| Error::msg(format!("unknown subagent session: {session_id}")))?;
            if !subagent.can_cancel {
                return Err(Error::msg("this subagent cannot be cancelled"));
            }
            let run_id = live.run_id.clone();
            // Its open requests must be answered as cancelled.
            let pending: Vec<(String, String)> = state
                .pending
                .values()
                .filter(|request| {
                    request.run_id == run_id
                        && request.params.get("sessionId").and_then(Value::as_str)
                            == Some(session_id)
                })
                .map(|request| (request.request_id.clone(), request.method.clone()))
                .collect();
            (run_id, Arc::clone(&live.client), pending)
        };
        self.acp_notify(
            &run_id,
            &client,
            AgentRpcMethod::Cancel,
            json!({ "sessionId": session_id }),
        )?;
        for (request_id, method) in pending {
            let cancelled =
                if AgentEventMethod::from(method.as_str()) == AgentEventMethod::InputRequested {
                    json!({ "action": "cancel" })
                } else {
                    json!({ "outcome": { "outcome": "cancelled" } })
                };
            let _ = self.respond_to_agent(&request_id, cancelled);
        }
        Ok(())
    }

    /// Permanently delete a chat after its current turn has settled and its
    /// live ACP process, if any, has been stopped.
    pub fn delete_chat(&self, chat_id: &str) -> Result<()> {
        self.inner
            .store
            .get_chat(chat_id)?
            .ok_or_else(|| Error::msg(format!("chat not found: {chat_id}")))?;

        // Interrupt an active turn first, then wait for its prompt guard so all
        // cleanup writes finish before the cascading database deletion.
        if self.has_live_run(chat_id)? {
            self.cancel(chat_id)?;
        }
        let prompt_lock = self.prompt_lock(chat_id)?;
        let _prompt_guard = prompt_lock
            .lock()
            .map_err(|_| Error::msg("prompt lock poisoned"))?;

        // A prompt could have won the lock race immediately before deletion.
        if self.has_live_run(chat_id)? {
            self.cancel(chat_id)?;
        }

        if !self.inner.store.delete_chat(chat_id)? {
            return Err(Error::msg(format!("chat not found: {chat_id}")));
        }
        if let Err(error) = self.attachments.delete_chat(chat_id) {
            warn!(%chat_id, %error, "chat deleted but its attachment files could not be removed");
        }
        if let Ok(mut locks) = self.inner.prompt_locks.lock() {
            locks.remove(chat_id);
        }
        if let Ok(mut state) = self.inner.state.lock() {
            state.forget_chat(chat_id);
        }
        self.emit(EditorEvent::ChatUpdated {
            chat_id: chat_id.to_owned(),
        });
        Ok(())
    }

    /// Delete a chat abandoned before its first message was persisted.
    /// Returns false when the chat is missing or already contains a message.
    pub fn delete_chat_if_empty(&self, chat_id: &str) -> Result<bool> {
        let prompt_lock = self.prompt_lock(chat_id)?;
        let _prompt_guard = prompt_lock
            .lock()
            .map_err(|_| Error::msg("prompt lock poisoned"))?;

        if self.has_live_run(chat_id)? {
            self.cancel(chat_id)?;
        }
        if !self.inner.store.delete_chat_if_empty(chat_id)? {
            return Ok(false);
        }
        if let Err(error) = self.attachments.delete_chat(chat_id) {
            warn!(%chat_id, %error, "empty chat deleted but its attachment files could not be removed");
        }
        drop(_prompt_guard);
        if let Ok(mut locks) = self.inner.prompt_locks.lock() {
            locks.remove(chat_id);
        }
        if let Ok(mut state) = self.inner.state.lock() {
            state.forget_chat(chat_id);
        }
        self.emit(EditorEvent::ChatUpdated {
            chat_id: chat_id.to_owned(),
        });
        Ok(true)
    }

    fn has_live_run(&self, chat_id: &str) -> Result<bool> {
        Ok(self
            .inner
            .state
            .lock()
            .map_err(|_| Error::msg("session lock poisoned"))?
            .contains_key(chat_id))
    }

    pub(super) fn fail_run(&self, run_id: &str, failure: &ClassifiedFailure) -> Result<()> {
        if self.agents.shutdown.requested() {
            self.inner
                .store
                .update_run(run_id, RunStatus::Stopped, None, None)?;
            self.emit(EditorEvent::RunUpdated {
                run_id: run_id.to_owned(),
                status: RunStatus::Stopped,
                error_message: None,
                error_kind: None,
            });
            return Ok(());
        }
        // If a prompt turn is open on this run, close it as failed first.
        if let Ok(mut guard) = self.inner.state.lock() {
            let hit = guard.iter_mut().find_map(|(chat_id, live)| {
                if live.run_id == run_id {
                    live.active_user_message_id.take().map(|user_message_id| {
                        (chat_id.clone(), user_message_id, live.agent_id.clone())
                    })
                } else {
                    None
                }
            });
            if let Some((chat_id, user_message_id, agent_id)) = hit {
                drop(guard);
                self.maybe_emit_auth_required(&agent_id, Some(run_id), failure);
                self.emit(EditorEvent::TurnUpdated {
                    chat_id,
                    run_id: run_id.to_owned(),
                    user_message_id,
                    request_id: None,
                    status: TurnStatus::Failed,
                    stop_reason: None,
                    error_message: Some(failure.message.clone()),
                    error_kind: Some(failure.kind),
                });
            }
        }
        self.inner.store.update_run(
            run_id,
            RunStatus::Failed,
            None,
            Some(failure.message.as_str()),
        )?;
        self.emit(EditorEvent::RunUpdated {
            run_id: run_id.to_owned(),
            status: RunStatus::Failed,
            error_message: Some(failure.message.clone()),
            error_kind: Some(failure.kind),
        });
        Ok(())
    }

    /// Complete the open turn on the live chat (if it matches) and notify clients.
    pub(super) fn finish_turn(
        &self,
        chat_id: &str,
        run_id: &str,
        user_message_id: &str,
        stop_reason: Option<String>,
    ) {
        if let Ok(mut guard) = self.inner.state.lock() {
            if let Some(live) = guard.get_mut(chat_id) {
                if live.run_id == run_id
                    && live.active_user_message_id.as_deref() == Some(user_message_id)
                {
                    live.active_user_message_id = None;
                }
            }
        }
        self.emit(EditorEvent::TurnUpdated {
            chat_id: chat_id.to_owned(),
            run_id: run_id.to_owned(),
            user_message_id: user_message_id.to_owned(),
            request_id: None,
            status: TurnStatus::Completed,
            stop_reason,
            error_message: None,
            error_kind: None,
        });
    }

    pub(super) fn maybe_emit_auth_required(
        &self,
        agent_id: &str,
        run_id: Option<&str>,
        failure: &ClassifiedFailure,
    ) {
        if failure.kind != crate::protocol::AgentFailureKind::AuthRequired {
            return;
        }
        self.emit(EditorEvent::AgentAuthRequired {
            agent_id: agent_id.to_owned(),
            run_id: run_id.map(str::to_owned),
            methods: failure
                .auth_methods
                .clone()
                .unwrap_or(serde_json::json!([])),
        });
    }

    pub(super) fn classify_client_failure(
        &self,
        client: &AcpClient,
        error: &crate::acp::AcpError,
    ) -> ClassifiedFailure {
        with_stderr_detail(classify_acp_failure(error), &client.stderr_tail())
    }

    /// A prompt transport failure leaves the ACP process's state ambiguous.
    /// Detach it before killing the process so late notifications cannot touch
    /// this chat, then make every durable row terminal before publishing the
    /// corresponding editor events.
    pub(super) fn terminate_failed_prompt(
        &self,
        chat_id: &str,
        run_id: &str,
        user_message_id: &str,
        failure: &ClassifiedFailure,
    ) -> Result<()> {
        let mut live = {
            let mut live_runs = self
                .inner
                .state
                .lock()
                .map_err(|_| Error::msg("session lock poisoned"))?;
            if live_runs
                .get(chat_id)
                .is_none_or(|live| live.run_id != run_id)
            {
                return Ok(());
            }
            live_runs.remove(chat_id).expect("live run checked above")
        };

        remove_pending_requests_for_run(&self.inner, run_id);
        self.inner.terminals.release_run(run_id);
        let _ = live.client.notify(
            AgentRpcMethod::Cancel,
            json!({ "sessionId": live.acp_session_id }),
        );
        let _ = live.client.kill();

        let mut first_message_error = None;
        for message_id in take_streaming_messages_from_live(&mut live) {
            match finalize_message(&self.inner, &message_id, MessageStatus::Interrupted) {
                Ok(()) => self.emit(EditorEvent::MessageUpdated {
                    message_id,
                    status: MessageStatus::Interrupted,
                }),
                Err(message_error) => {
                    first_message_error.get_or_insert(message_error);
                }
            }
        }

        self.maybe_emit_auth_required(&live.agent_id, Some(run_id), failure);
        self.inner.store.update_run(
            run_id,
            RunStatus::Failed,
            None,
            Some(failure.message.as_str()),
        )?;
        self.emit(EditorEvent::RunUpdated {
            run_id: run_id.to_owned(),
            status: RunStatus::Failed,
            error_message: Some(failure.message.clone()),
            error_kind: Some(failure.kind),
        });
        self.emit(EditorEvent::TurnUpdated {
            chat_id: chat_id.to_owned(),
            run_id: run_id.to_owned(),
            user_message_id: user_message_id.to_owned(),
            request_id: None,
            status: TurnStatus::Failed,
            stop_reason: None,
            error_message: Some(failure.message.clone()),
            error_kind: Some(failure.kind),
        });
        self.emit(EditorEvent::AgentConnectionChanged {
            agent_id: live.agent_id,
            connected: false,
            error_message: Some(failure.message.clone()),
            error_kind: Some(failure.kind),
        });

        if let Some(message_error) = first_message_error {
            return Err(message_error);
        }
        Ok(())
    }

    pub(super) fn detach_chat(&self, chat_id: &str) {
        let removed = self
            .inner
            .state
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(chat_id));
        if let Some(live) = removed {
            remove_pending_requests_for_run(&self.inner, &live.run_id);
            self.inner.terminals.release_run(&live.run_id);
            let _ = live.client.kill();
            if let Some(user_message_id) = live.active_user_message_id {
                self.emit(EditorEvent::TurnUpdated {
                    chat_id: chat_id.to_owned(),
                    run_id: live.run_id.clone(),
                    user_message_id,
                    request_id: None,
                    status: TurnStatus::Cancelled,
                    stop_reason: Some("replaced".into()),
                    error_message: Some("replaced by new run".into()),
                    error_kind: None,
                });
            }
            let _ = self.inner.store.update_run(
                &live.run_id,
                RunStatus::Stopped,
                None,
                Some("replaced by new run"),
            );
            self.emit(EditorEvent::RunUpdated {
                run_id: live.run_id,
                status: RunStatus::Stopped,
                error_message: Some("replaced by new run".into()),
                error_kind: None,
            });
        }
    }

    pub(super) fn remove_live_run(&self, chat_id: &str, run_id: &str) {
        if let Ok(mut live_runs) = self.inner.state.lock() {
            if live_runs
                .get(chat_id)
                .is_some_and(|live| live.run_id == run_id)
            {
                live_runs.remove(chat_id);
            }
        }
        remove_pending_requests_for_run(&self.inner, run_id);
    }
}
