//! Tauri IPC adapters for chats operations.
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::daemon::DaemonClient;
use amarcode_protocol::rpc::{
    CreateChatParams, DeleteChatParams, DeleteChatResult, GetAttachmentParams, GetAttachmentResult,
    GetChatParams, GetMessagePartsParams, ListAcpEventsForChatParams, ListAgentRunsForChatParams,
    ListChatsParams, UpdateChatParams,
};
use amarcode_protocol::{AcpEvent, AgentRun, Chat, GetChatResult, MessagePart};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

const MAX_OPENED_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

#[tauri::command]
pub async fn create_chat(
    client: State<'_, DaemonClient>,
    workspace_path: String,
    title: Option<String>,
) -> Result<Chat, String> {
    client
        .create_chat(CreateChatParams {
            workspace_path,
            title,
        })
        .await
}

#[tauri::command]
pub async fn list_chats(
    client: State<'_, DaemonClient>,
    workspace_path: Option<String>,
) -> Result<Vec<Chat>, String> {
    client.list_chats(ListChatsParams { workspace_path }).await
}

#[tauri::command]
pub async fn get_chat(
    client: State<'_, DaemonClient>,
    chat_id: String,
    include_messages: bool,
    include_tool_content: bool,
    message_limit: Option<u32>,
    before_message_id: Option<String>,
) -> Result<GetChatResult, String> {
    client
        .get_chat(GetChatParams {
            chat_id,
            include_messages,
            include_tool_content,
            message_limit,
            before_message_id,
        })
        .await
}

#[tauri::command]
pub async fn get_message_parts(
    client: State<'_, DaemonClient>,
    message_ids: Vec<String>,
) -> Result<Vec<MessagePart>, String> {
    client
        .get_message_parts(GetMessagePartsParams { message_ids })
        .await
}

#[tauri::command]
pub async fn list_acp_events_for_chat(
    client: State<'_, DaemonClient>,
    chat_id: String,
) -> Result<Vec<AcpEvent>, String> {
    client
        .list_acp_events_for_chat(ListAcpEventsForChatParams { chat_id })
        .await
}

#[tauri::command]
pub async fn list_agent_runs_for_chat(
    client: State<'_, DaemonClient>,
    chat_id: String,
) -> Result<Vec<AgentRun>, String> {
    client
        .list_agent_runs_for_chat(ListAgentRunsForChatParams { chat_id })
        .await
}

#[tauri::command]
pub async fn update_chat(
    client: State<'_, DaemonClient>,
    params: UpdateChatParams,
) -> Result<Chat, String> {
    client.update_chat(params).await
}

#[tauri::command]
pub async fn delete_chat(
    client: State<'_, DaemonClient>,
    chat_id: String,
) -> Result<DeleteChatResult, String> {
    client.delete_chat(DeleteChatParams { chat_id }).await
}

#[tauri::command]
pub async fn get_attachment(
    client: State<'_, DaemonClient>,
    chat_id: String,
    attachment_id: String,
) -> Result<GetAttachmentResult, String> {
    client
        .get_attachment(GetAttachmentParams {
            chat_id,
            attachment_id,
        })
        .await
}

#[tauri::command]
pub async fn open_attachment(
    app: AppHandle,
    client: State<'_, DaemonClient>,
    chat_id: String,
    attachment_id: String,
    filename: Option<String>,
) -> Result<(), String> {
    let attachment = client
        .get_attachment(GetAttachmentParams {
            chat_id,
            attachment_id,
        })
        .await?;
    let bytes = STANDARD
        .decode(&attachment.data)
        .map_err(|error| format!("Could not decode attachment: {error}"))?;
    if bytes.len() > MAX_OPENED_ATTACHMENT_BYTES {
        return Err("Attachment exceeds the 10 MB open limit.".to_owned());
    }

    let extension = attachment_extension(&attachment.media_type);
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("opened-attachments");
    fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&cache_dir, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }

    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let filename = safe_attachment_filename(filename.as_deref(), &extension);
    let path = cache_dir.join(format!("{timestamp}-{filename}"));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    file.write_all(&bytes).map_err(|error| error.to_string())?;

    if let Err(error) = app.opener().open_path(path.to_string_lossy(), None::<&str>) {
        let _ = fs::remove_file(&path);
        return Err(error.to_string());
    }
    Ok(())
}

fn attachment_extension(media_type: &str) -> String {
    match media_type {
        "image/png" => "png".to_owned(),
        "image/jpeg" => "jpg".to_owned(),
        "image/webp" => "webp".to_owned(),
        "image/gif" => "gif".to_owned(),
        "text/plain" => "txt".to_owned(),
        _ => Path::new(media_type)
            .extension()
            .and_then(|extension| extension.to_str())
            .filter(|extension| {
                !extension.is_empty()
                    && extension.len() <= 10
                    && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
            .unwrap_or("bin")
            .to_owned(),
    }
}

fn safe_attachment_filename(filename: Option<&str>, extension: &str) -> String {
    let basename = filename
        .unwrap_or("attachment")
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let mut safe = basename
        .chars()
        .map(|character| {
            if character.is_alphanumeric() || matches!(character, '.' | '-' | '_' | ' ') {
                character
            } else {
                '_'
            }
        })
        .take(100)
        .collect::<String>();
    safe = safe.trim_matches(['.', ' ']).to_owned();
    if safe.is_empty() {
        safe = "attachment".to_owned();
    }
    if Path::new(&safe).extension().is_none() {
        safe.push('.');
        safe.push_str(extension);
    }
    safe
}

#[cfg(test)]
mod tests {
    use super::{attachment_extension, safe_attachment_filename};

    #[test]
    fn attachment_filename_cannot_escape_the_cache_directory() {
        assert_eq!(
            safe_attachment_filename(Some("../report.pdf"), "txt"),
            "report.pdf"
        );
        assert_eq!(
            safe_attachment_filename(Some("C:\\Users\\me\\image.png"), "png"),
            "image.png"
        );
    }

    #[test]
    fn attachment_filename_gets_an_extension_when_missing() {
        assert_eq!(safe_attachment_filename(Some("notes"), "txt"), "notes.txt");
        assert_eq!(attachment_extension("image/jpeg"), "jpg");
        assert_eq!(attachment_extension("application/octet-stream"), "bin");
    }
}
