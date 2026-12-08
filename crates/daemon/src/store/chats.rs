//! Persistence for the `chats` table.

use rusqlite::{params, OptionalExtension};

use super::{map_chat, to_error, Chat, Store};
use crate::Result;

impl Store {
    pub fn create_chat(&self, chat: &Chat) -> Result<()> {
        self.connection()?
            .execute(
                "INSERT INTO chats (id,workspace_path,title,created_at,updated_at,archived_at)
                 VALUES (?1,?2,?3,?4,?5,?6)",
                params![
                    chat.id,
                    chat.workspace_path,
                    chat.title,
                    chat.created_at,
                    chat.updated_at,
                    chat.archived_at,
                ],
            )
            .map_err(to_error)?;
        Ok(())
    }

    pub fn chats(&self, workspace_path: Option<&str>) -> Result<Vec<Chat>> {
        let connection = self.connection()?;
        let mut statement = connection
            .prepare(
                "SELECT id,workspace_path,title,created_at,updated_at,archived_at FROM chats
                 WHERE (?1 IS NULL OR workspace_path = ?1) ORDER BY updated_at DESC",
            )
            .map_err(to_error)?;
        let rows = statement
            .query_map(params![workspace_path], map_chat)
            .map_err(to_error)?;
        rows.collect::<std::result::Result<_, _>>()
            .map_err(to_error)
    }

    pub fn get_chat(&self, id: &str) -> Result<Option<Chat>> {
        let connection = self.connection()?;
        let mut statement = connection
            .prepare(
                "SELECT id,workspace_path,title,created_at,updated_at,archived_at
                 FROM chats WHERE id=?1",
            )
            .map_err(to_error)?;
        let mut rows = statement
            .query_map(params![id], map_chat)
            .map_err(to_error)?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(to_error)?)),
            None => Ok(None),
        }
    }

    pub fn set_session_config(
        &self,
        id: &str,
        options: &[crate::protocol::SessionConfigOption],
    ) -> Result<()> {
        self.connection()?
            .execute(
                "UPDATE chats SET session_config_json=?2, updated_at=?3 WHERE id=?1",
                params![
                    id,
                    serde_json::to_string(options).map_err(to_error)?,
                    super::now()
                ],
            )
            .map_err(to_error)?;
        Ok(())
    }

    pub fn session_config(&self, id: &str) -> Result<Vec<crate::protocol::SessionConfigOption>> {
        let connection = self.connection()?;
        let json: Option<String> = connection
            .query_row(
                "SELECT session_config_json FROM chats WHERE id=?1",
                params![id],
                |row| row.get(0),
            )
            .optional()
            .map_err(to_error)?;
        match json {
            Some(value) if !value.is_empty() => super::parse_json(&value).map_err(to_error),
            _ => Ok(Vec::new()),
        }
    }

    pub fn update_chat(&self, id: &str, title: &str) -> Result<()> {
        let changed = self
            .connection()?
            .execute(
                "UPDATE chats SET title=?2, agent_title_set=1 WHERE id=?1",
                params![id, title],
            )
            .map_err(to_error)?;
        if changed == 0 {
            return Err(crate::Error::msg(format!("chat not found: {id}")));
        }
        Ok(())
    }

    /// Replace the default title with a prompt-derived fallback. Chats that
    /// already have a title, or whose agent claimed one, are left untouched.
    pub fn adopt_prompt_title(&self, id: &str, title: &str) -> Result<bool> {
        let changed = self
            .connection()?
            .execute(
                "UPDATE chats SET title=?2 WHERE id=?1 AND title=?3 AND agent_title_set=0",
                params![id, title, crate::service::chat_manager::DEFAULT_CHAT_TITLE],
            )
            .map_err(to_error)?;
        Ok(changed > 0)
    }

    pub fn update_title(&self, id: &str, title: &str) -> Result<()> {
        self.connection()?
            .execute(
                "UPDATE chats SET title=?2, updated_at=?3 WHERE id=?1",
                params![id, title, super::now()],
            )
            .map_err(to_error)?;
        Ok(())
    }

    /// Set the first title supplied by the chat's original ACP session. This is
    /// an atomic claim: prompt echoes do not count, and sessions created while
    /// switching agents or hydrating history cannot rename the chat. A later
    /// run may claim the title only when it resumes the original agent's exact
    /// ACP session. Returns whether this call claimed the title.
    pub fn claim_agent_title(&self, id: &str, run_id: &str, title: &str) -> Result<bool> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction().map_err(to_error)?;
        let current: Option<(String, bool, bool)> = transaction
            .query_row(
                "SELECT c.title, c.agent_title_set,
                        EXISTS (
                            SELECT 1
                            FROM agent_runs candidate
                            JOIN agent_runs original
                              ON original.id = (
                                  SELECT first_run.id
                                  FROM agent_runs first_run
                                  WHERE first_run.chat_id=c.id
                                  ORDER BY first_run.started_at ASC, first_run.rowid ASC
                                  LIMIT 1
                              )
                            WHERE candidate.id=?2
                              AND candidate.chat_id=c.id
                              AND (
                                  candidate.id=original.id
                                  OR (
                                      candidate.agent_id=original.agent_id
                                      AND candidate.acp_session_id IS NOT NULL
                                      AND candidate.acp_session_id=original.acp_session_id
                                  )
                              )
                        )
                 FROM chats c WHERE c.id=?1",
                params![id, run_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(to_error)?;
        let Some((fallback, already_claimed, session_owns_title)) = current else {
            return Ok(false);
        };
        if already_claimed || !session_owns_title || is_prompt_title_echo(&fallback, title) {
            return Ok(false);
        }

        let updated = transaction
            .execute(
                "UPDATE chats SET title=?2, agent_title_set=1, updated_at=?3
                 WHERE id=?1 AND agent_title_set=0",
                params![id, title, super::now()],
            )
            .map_err(to_error)?;
        transaction.commit().map_err(to_error)?;
        Ok(updated > 0)
    }

    pub fn archive_chat(&self, id: &str) -> Result<()> {
        let now = super::now();
        self.connection()?
            .execute(
                "UPDATE chats SET archived_at=?2, updated_at=?2 WHERE id=?1",
                params![id, now],
            )
            .map_err(to_error)?;
        Ok(())
    }

    /// Permanently delete a chat and all dependent rows via foreign-key
    /// cascades. Returns whether a chat row existed.
    pub fn delete_chat(&self, id: &str) -> Result<bool> {
        let deleted = self
            .connection()?
            .execute("DELETE FROM chats WHERE id=?1", params![id])
            .map_err(to_error)?;
        Ok(deleted > 0)
    }

    /// Delete one chat only when it still has no persisted messages.
    ///
    /// The condition lives in the DELETE statement so a concurrent message
    /// insert can never be erased by a stale message-count check.
    pub fn delete_chat_if_empty(&self, id: &str) -> Result<bool> {
        let deleted = self
            .connection()?
            .execute(
                "DELETE FROM chats
                 WHERE id=?1
                   AND NOT EXISTS (SELECT 1 FROM messages WHERE chat_id=?1)
                   AND NOT EXISTS (SELECT 1 FROM prompt_jobs WHERE chat_id=?1 AND status NOT IN ('done','removed'))",
                params![id],
            )
            .map_err(to_error)?;
        Ok(deleted > 0)
    }

    /// Remove chats left without messages by an interrupted application
    /// startup or a process exit between chat creation and the first prompt.
    pub fn delete_empty_chats(&self) -> Result<usize> {
        self.connection()?
            .execute(
                "DELETE FROM chats
                 WHERE NOT EXISTS (SELECT 1 FROM messages WHERE chat_id=chats.id)
                 AND NOT EXISTS (SELECT 1 FROM prompt_jobs WHERE chat_id=chats.id AND status NOT IN ('done','removed'))",
                [],
            )
            .map_err(to_error)
    }
}

fn is_prompt_title_echo(fallback: &str, candidate: &str) -> bool {
    if fallback == candidate {
        return true;
    }
    fallback
        .strip_suffix('…')
        .is_some_and(|prefix| candidate.starts_with(prefix))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{MessageRole, MessageStatus};

    #[test]
    fn chat_edits_persist_and_preserve_activity_time() {
        let directory =
            std::env::temp_dir().join(format!("amarcode-chat-edits-{}", uuid::Uuid::new_v4()));
        let path = directory.join("store.sqlite3");
        let store = Store::open(&path).expect("open store");
        let chat = Chat {
            id: "editable-chat".into(),
            workspace_path: "/tmp/workspace".into(),
            title: "Original".into(),
            created_at: "2026-01-01".into(),
            updated_at: "2026-01-01".into(),
            archived_at: None,
        };
        store.create_chat(&chat).expect("create chat");
        store.update_chat(&chat.id, "My title").expect("rename");
        drop(store);
        let store = Store::open(&path).expect("reopen store");
        let edited = store.chats(None).expect("list chats").pop().expect("chat");
        assert_eq!(edited.title, "My title");
        assert_eq!(edited.updated_at, chat.updated_at);
        let title_claimed: bool = store
            .connection()
            .expect("connection")
            .query_row(
                "SELECT agent_title_set FROM chats WHERE id=?1",
                params![chat.id],
                |row| row.get(0),
            )
            .expect("manual title is protected");
        assert!(title_claimed);
        assert!(store.update_chat("missing", "Title").is_err());
        drop(store);
        std::fs::remove_dir_all(directory).expect("cleanup");
    }

    #[test]
    fn prompt_title_replaces_only_the_default_title() {
        let directory =
            std::env::temp_dir().join(format!("amarcode-prompt-title-{}", uuid::Uuid::new_v4()));
        let store = Store::open(&directory.join("store.sqlite3")).expect("open store");
        let chat = |id: &str, title: &str| Chat {
            id: id.into(),
            workspace_path: "/tmp/workspace".into(),
            title: title.into(),
            created_at: "2026-01-01".into(),
            updated_at: "2026-01-01".into(),
            archived_at: None,
        };
        let default_title = crate::service::chat_manager::DEFAULT_CHAT_TITLE;
        store.create_chat(&chat("voice", default_title)).unwrap();
        store.create_chat(&chat("named", "Composer title")).unwrap();
        store.create_chat(&chat("claimed", default_title)).unwrap();
        store.update_chat("claimed", default_title).unwrap();

        assert!(store
            .adopt_prompt_title("voice", "Describe the change")
            .unwrap());
        assert!(!store.adopt_prompt_title("voice", "Second prompt").unwrap());
        assert!(!store.adopt_prompt_title("named", "Prompt").unwrap());
        assert!(!store.adopt_prompt_title("claimed", "Prompt").unwrap());
        let title = |id: &str| store.get_chat(id).unwrap().unwrap().title;
        assert_eq!(title("voice"), "Describe the change");
        assert_eq!(title("named"), "Composer title");
        assert_eq!(title("claimed"), default_title);
        drop(store);
        std::fs::remove_dir_all(directory).expect("cleanup");
    }

    #[test]
    fn prompt_title_echo_matches_exact_and_truncated_fallbacks() {
        assert!(is_prompt_title_echo("short prompt", "short prompt"));
        assert!(is_prompt_title_echo(
            "A long prompt that was truncated at the boundary…",
            "A long prompt that was truncated at the boundary and keeps going",
        ));
        assert!(!is_prompt_title_echo(
            "A long prompt that was truncated at the boundary…",
            "A concise generated title",
        ));
    }

    #[test]
    fn delete_chat_removes_the_row_and_reports_missing_chats() {
        let directory =
            std::env::temp_dir().join(format!("amarcode-delete-chat-{}", uuid::Uuid::new_v4()));
        let store = Store::open(&directory.join("store.sqlite3")).expect("open store");
        let chat = Chat {
            id: "chat-to-delete".into(),
            workspace_path: "/tmp/workspace".into(),
            title: "Delete me".into(),
            created_at: super::super::now(),
            updated_at: super::super::now(),
            archived_at: None,
        };
        store.create_chat(&chat).expect("create chat");

        assert!(store.delete_chat(&chat.id).expect("delete chat"));
        assert!(store
            .get_chat(&chat.id)
            .expect("get deleted chat")
            .is_none());
        assert!(!store.delete_chat(&chat.id).expect("delete missing chat"));

        drop(store);
        std::fs::remove_dir_all(directory).expect("remove test directory");
    }

    #[test]
    fn empty_chat_cleanup_preserves_chats_with_messages() {
        let store = Store::open(std::path::Path::new(":memory:")).expect("open store");
        let make_chat = |id: &str| Chat {
            id: id.into(),
            workspace_path: "/tmp/workspace".into(),
            title: id.into(),
            created_at: super::super::now(),
            updated_at: super::super::now(),
            archived_at: None,
        };
        store
            .create_chat(&make_chat("empty-chat"))
            .expect("create empty chat");
        store
            .create_chat(&make_chat("chat-with-message"))
            .expect("create populated chat");
        store
            .create_message(&crate::store::Message {
                id: "message-1".into(),
                chat_id: "chat-with-message".into(),
                agent_run_id: None,
                role: MessageRole::User,
                content: "hello".into(),
                status: MessageStatus::Complete,
                created_at: super::super::now(),
                updated_at: super::super::now(),
            })
            .expect("create message");

        assert!(!store
            .delete_chat_if_empty("chat-with-message")
            .expect("conditionally preserve populated chat"));
        assert_eq!(store.delete_empty_chats().expect("delete empty chats"), 1);
        assert!(store
            .get_chat("empty-chat")
            .expect("read empty chat")
            .is_none());
        assert!(store
            .get_chat("chat-with-message")
            .expect("read populated chat")
            .is_some());
    }
}
