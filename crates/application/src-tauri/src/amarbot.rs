//! Desktop-only voice speech synthesis fallback for Linux webviews without
//! browser SpeechSynthesis.

#[cfg(target_os = "linux")]
use std::{process::Stdio, time::Duration};
#[cfg(target_os = "linux")]
use tokio::{process::Command, time::timeout};

/// Produce a short WAV for Linux webviews without browser speech synthesis.
#[tauri::command]
pub async fn amarbot_synthesize(text: String) -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        if text.trim().is_empty() || text.chars().count() > 360 {
            return Err("Invalid speech segment.".into());
        }
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        std::fs::write(dir.path().join("speech.txt"), text).map_err(|e| e.to_string())?;
        let output = timeout(
            Duration::from_secs(10),
            Command::new("ffmpeg")
                .current_dir(dir.path())
                .args([
                    "-nostdin",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "flite=textfile=speech.txt:voice=slt",
                    "-t",
                    "60",
                    "speech.wav",
                ])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| "Desktop speech synthesis timed out.")?
        .map_err(|_| "Desktop speech requires FFmpeg with the flite filter.")?;
        if !output.status.success() {
            return Err(
                "Desktop speech synthesis failed. Check that FFmpeg includes flite.".into(),
            );
        }
        let audio = std::fs::read(dir.path().join("speech.wav")).map_err(|e| e.to_string())?;
        Ok(STANDARD.encode(audio))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = text;
        Err("Desktop speech synthesis is unavailable on this platform.".into())
    }
}
