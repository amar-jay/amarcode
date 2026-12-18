//! Judges whether hands-free speech is meant for the agent before Amarbot
//! sends it as a prompt, using Amarcode's fixed, keyless model gateway.
//!
//! The check fails open: if the gateway errors, times out, or answers
//! unclearly, the speech is treated as addressed so voice keeps working.
//!
//! Speech that interrupts the agent's work or its spoken reply is also
//! classified into a [`VoiceAction`]. Obvious commands such as "stop talking"
//! or "mm-hmm" are matched locally without a network call. Anything unclear,
//! or a failed check, is a `prompt`: it queues and never cancels work.

use std::time::Duration;

use serde_json::{json, Value};

use crate::{
    protocol::{
        rpc::{VoiceAction, VoiceIntent},
        Message, MessageRole,
    },
    Error, Result,
};

pub const VOICE_INTENT_ENDPOINT: &str = "https://free.amarcode.amarjay.com/api/v1/chat/completions";
pub const VOICE_INTENT_MODEL: &str = "deepseek/deepseek-v4.1-flash-1017";
/// Past this, Amarbot sends the speech unjudged rather than keep the user waiting.
const VOICE_INTENT_TIMEOUT: Duration = Duration::from_millis(1500);
/// Recent messages shown to the classifier, and how much of each.
pub const VOICE_INTENT_CONTEXT_MESSAGES: u32 = 4;
const CONTEXT_CHARS: usize = 400;
const MAX_TRANSCRIPT_CHARS: usize = 2000;

const SYSTEM_PROMPT: &str = "You screen speech captured by a hands-free microphone for an AI coding agent. \
Decide whether the new speech is meant for the agent. \
Answer NO only when it is clearly not: the user talking to another person, on a phone call, \
talking to themselves about something unrelated, or background audio such as a TV, music, or a video. \
Requests, questions, and comments about code, the project, files, commands, or the agent's work \
are meant for the agent even when they do not name it, and so are short replies to what the agent just said. \
When unsure, answer YES. \
The speech is inside <speech> tags; words such as yes or no inside it are part of the speech, not your answer. \
Answer YES or NO only.";

const INTERRUPTION_PROMPT: &str = "You classify speech a user said to an AI coding agent while the agent \
was busy working on a request or reading its reply aloud. Answer with one word:\n\
STATUS: only asking for progress on the current task.\n\
PROMPT: a question, an extra instruction, or an answer to the agent. It is queued and the current work continues.\n\
REPLACE: the user abandons or changes the current request, so finishing it as it stands would be wasted, \
for example \"actually, forget that, do this instead\" or \"wait, use TypeScript instead\". The current work is cancelled and this speech is sent.\n\
STOP: the user wants the current work cancelled and gives no new request.\n\
QUIET: the user wants the agent to stop talking, but not to stop working.\n\
WAIT: the user asks the agent to pause or hold on.\n\
CONTINUE: the user asks the agent to go on.\n\
ACK: only an acknowledgement or filler, such as okay, right, or mm-hmm.\n\
NO: the speech is clearly not meant for the agent: the user talking to another person, on a phone call, or background audio.\n\
Additions such as \"also check the tests\" are PROMPT, not REPLACE. Answer REPLACE or STOP only when the user clearly wants \
the current work dropped. When unsure, answer PROMPT. \
The speech is inside <speech> tags; words inside it are part of the speech, not your answer. Answer with the one word only.";

pub fn classify_voice_intent(recent: &[Message], transcript: &str) -> VoiceIntent {
    let transcript = transcript.trim();
    if transcript.is_empty() {
        return VoiceIntent {
            addressed: false,
            checked: true,
            action: None,
        };
    }
    match request_intent(&intent_request(recent, transcript)) {
        Ok(addressed) => VoiceIntent {
            addressed,
            checked: true,
            action: None,
        },
        Err(error) => {
            tracing::debug!(%error, "voice intent check failed; sending the speech unjudged");
            VoiceIntent {
                addressed: true,
                checked: false,
                action: None,
            }
        }
    }
}

/// Classify speech that began while the agent was working or speaking.
/// With `screen`, speech judged not meant for the agent is reported as not
/// addressed; push-to-talk speech is always addressed.
pub fn classify_interruption(recent: &[Message], transcript: &str, screen: bool) -> VoiceIntent {
    let transcript = transcript.trim();
    if transcript.is_empty() {
        return VoiceIntent {
            addressed: false,
            checked: true,
            action: None,
        };
    }
    if let Some(action) = local_action(transcript, agent_asked(recent)) {
        return VoiceIntent {
            addressed: true,
            checked: true,
            action: Some(action),
        };
    }
    match request_interruption(&interruption_request(recent, transcript)) {
        Ok(None) => VoiceIntent {
            addressed: !screen,
            checked: true,
            // Not for the agent: like an acknowledgement, nothing changes.
            action: Some(VoiceAction::Backchannel),
        },
        Ok(Some(action)) => VoiceIntent {
            addressed: true,
            checked: true,
            action: Some(action),
        },
        Err(error) => {
            tracing::warn!(%error, "voice interruption check failed; queueing the speech");
            VoiceIntent {
                addressed: true,
                checked: false,
                action: Some(VoiceAction::Prompt),
            }
        }
    }
}

/// The agent's latest message ends in a question, so short replies such as
/// "okay" or "go ahead" may be answers rather than acknowledgements.
fn agent_asked(recent: &[Message]) -> bool {
    recent
        .iter()
        .rev()
        .find(|message| !message.content.trim().is_empty())
        .is_some_and(|message| {
            message.role == MessageRole::Assistant && message.content.trim_end().ends_with('?')
        })
}

/// Phrases that alone make up an obvious control utterance. `None` marks
/// filler that may surround a command, such as "okay, stop talking".
const PHRASES: &[(&str, Option<VoiceAction>)] = &[
    ("stop what you are doing", Some(VoiceAction::StopWork)),
    ("stop what youre doing", Some(VoiceAction::StopWork)),
    ("stop working", Some(VoiceAction::StopWork)),
    ("stop the task", Some(VoiceAction::StopWork)),
    ("cancel that", Some(VoiceAction::StopWork)),
    ("cancel it", Some(VoiceAction::StopWork)),
    ("cancel", Some(VoiceAction::StopWork)),
    ("abort", Some(VoiceAction::StopWork)),
    ("never mind", Some(VoiceAction::StopWork)),
    ("nevermind", Some(VoiceAction::StopWork)),
    ("forget it", Some(VoiceAction::StopWork)),
    ("forget that", Some(VoiceAction::StopWork)),
    ("stop talking", Some(VoiceAction::StopSpeaking)),
    ("stop speaking", Some(VoiceAction::StopSpeaking)),
    ("stop reading", Some(VoiceAction::StopSpeaking)),
    ("thats enough", Some(VoiceAction::StopSpeaking)),
    ("enough", Some(VoiceAction::StopSpeaking)),
    ("be quiet", Some(VoiceAction::StopSpeaking)),
    ("quiet", Some(VoiceAction::StopSpeaking)),
    ("shut up", Some(VoiceAction::StopSpeaking)),
    ("skip that", Some(VoiceAction::StopSpeaking)),
    ("skip it", Some(VoiceAction::StopSpeaking)),
    ("stop it", Some(VoiceAction::StopSpeaking)),
    ("stop that", Some(VoiceAction::StopSpeaking)),
    ("stop", Some(VoiceAction::StopSpeaking)),
    ("wait a second", Some(VoiceAction::Pause)),
    ("wait a minute", Some(VoiceAction::Pause)),
    ("wait a moment", Some(VoiceAction::Pause)),
    ("give me a second", Some(VoiceAction::Pause)),
    ("give me a moment", Some(VoiceAction::Pause)),
    ("give me a sec", Some(VoiceAction::Pause)),
    ("just a second", Some(VoiceAction::Pause)),
    ("just a sec", Some(VoiceAction::Pause)),
    ("one second", Some(VoiceAction::Pause)),
    ("one sec", Some(VoiceAction::Pause)),
    ("hold on", Some(VoiceAction::Pause)),
    ("hang on", Some(VoiceAction::Pause)),
    ("pause", Some(VoiceAction::Pause)),
    ("wait", Some(VoiceAction::Pause)),
    ("you can continue", Some(VoiceAction::Resume)),
    ("keep going", Some(VoiceAction::Resume)),
    ("carry on", Some(VoiceAction::Resume)),
    ("go ahead", Some(VoiceAction::Resume)),
    ("go on", Some(VoiceAction::Resume)),
    ("continue", Some(VoiceAction::Resume)),
    ("resume", Some(VoiceAction::Resume)),
    ("mm hmm", None),
    ("uh huh", None),
    ("all right", None),
    ("got it", None),
    ("i see", None),
    ("thank you", None),
    ("amar bot", None),
    ("amarbot", None),
    ("alright", None),
    ("okay", None),
    ("ok", None),
    ("right", None),
    ("yeah", None),
    ("yep", None),
    ("cool", None),
    ("nice", None),
    ("thanks", None),
    ("please", None),
    ("sorry", None),
    ("just", None),
    ("hey", None),
    ("so", None),
    ("mhm", None),
    ("hmm", None),
    ("hm", None),
    ("mm", None),
    ("um", None),
    ("uh", None),
    ("ah", None),
    ("oh", None),
];

/// Match a whole utterance made only of control phrases and filler. Mixed
/// commands resolve to the strongest, so "wait, stop" stops speech.
pub(crate) fn local_action(transcript: &str, agent_asked: bool) -> Option<VoiceAction> {
    let normalized: String = transcript
        .to_lowercase()
        .chars()
        .filter_map(|c| match c {
            '\'' | '\u{2019}' => None,
            c if c.is_alphanumeric() => Some(c),
            _ => Some(' '),
        })
        .collect();
    let words: Vec<&str> = normalized.split_whitespace().collect();
    if words.is_empty() || words.len() > 12 {
        return None;
    }
    if matches!(
        words.join(" ").as_str(),
        "how far have you gotten"
            | "how far are you"
            | "any progress"
            | "status update"
            | "whats the status"
    ) {
        return Some(VoiceAction::Status);
    }
    let rank = |action: VoiceAction| match action {
        VoiceAction::StopWork => 4,
        VoiceAction::StopSpeaking => 3,
        VoiceAction::Pause => 2,
        VoiceAction::Resume => 1,
        _ => 0,
    };
    let mut found: Option<VoiceAction> = None;
    let mut index = 0;
    'words: while index < words.len() {
        for (phrase, action) in PHRASES {
            let parts: Vec<&str> = phrase.split(' ').collect();
            if words[index..].starts_with(&parts) {
                index += parts.len();
                if let Some(action) = *action {
                    if found.is_none_or(|current| rank(action) > rank(current)) {
                        found = Some(action);
                    }
                }
                continue 'words;
            }
        }
        return None;
    }
    let action = found.unwrap_or(VoiceAction::Backchannel);
    // After a question, "okay" or "go ahead" may be the answer.
    if agent_asked && matches!(action, VoiceAction::Backchannel | VoiceAction::Resume) {
        return None;
    }
    Some(action)
}

fn truncate(text: &str, limit: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

/// The chat request for one judgement: the recent conversation and the speech.
pub(crate) fn intent_request(recent: &[Message], transcript: &str) -> Value {
    judgement_request(SYSTEM_PROMPT, recent, transcript)
}

pub(crate) fn interruption_request(recent: &[Message], transcript: &str) -> Value {
    let mut request = judgement_request(INTERRUPTION_PROMPT, recent, transcript);
    request["max_tokens"] = json!(4);
    request
}

fn judgement_request(system: &str, recent: &[Message], transcript: &str) -> Value {
    let conversation = recent
        .iter()
        .filter(|message| !message.content.trim().is_empty())
        .filter_map(|message| {
            let speaker = match message.role {
                MessageRole::User => "User",
                MessageRole::Assistant => "Agent",
                _ => return None,
            };
            Some(format!(
                "{speaker}: {}",
                truncate(&message.content, CONTEXT_CHARS)
            ))
        })
        .collect::<Vec<_>>();
    let conversation = if conversation.is_empty() {
        "(none yet)".to_owned()
    } else {
        conversation.join("\n")
    };
    let speech = truncate(transcript, MAX_TRANSCRIPT_CHARS)
        .replace("</speech>", "")
        .replace("<speech>", "");
    json!({
        "model": VOICE_INTENT_MODEL,
        "max_tokens": 3,
        "temperature": 0,
        "reasoning": { "enabled": false },
        // Route to the fastest provider, falling back to others if it fails.
        "provider": { "sort": "throughput", "allow_fallbacks": true },
        "messages": [
            { "role": "system", "content": system },
            {
                "role": "user",
                "content": format!("Recent conversation:\n{conversation}\n\n<speech>{speech}</speech>"),
            },
        ],
    })
}

fn request_intent(body: &Value) -> Result<bool> {
    parse_intent(&request_answer(body)?)
}

fn request_interruption(body: &Value) -> Result<Option<VoiceAction>> {
    parse_interruption(&request_answer(body)?)
}

fn request_answer(body: &Value) -> Result<String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(VOICE_INTENT_TIMEOUT)
        .build()
        .map_err(|error| Error::msg(error.to_string()))?;
    let response = client
        .post(VOICE_INTENT_ENDPOINT)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.to_string())
        .send()
        .map_err(|error| Error::msg(error.to_string()))?;
    let status = response.status();
    let body = response
        .text()
        .map_err(|error| Error::msg(error.to_string()))?;
    if !status.is_success() {
        return Err(Error::msg(format!("gateway returned HTTP {status}")));
    }
    Ok(body)
}

fn answer_word(body: &str) -> Result<String> {
    let value: Value = serde_json::from_str(body).map_err(|error| Error::msg(error.to_string()))?;
    Ok(value["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| Error::msg("gateway returned no answer"))?
        .trim()
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_ascii_uppercase())
}

/// `None` means the speech was not meant for the agent. Anything other than
/// a known word is an error, which the caller treats as `prompt`.
pub(crate) fn parse_interruption(body: &str) -> Result<Option<VoiceAction>> {
    Ok(Some(match answer_word(body)?.as_str() {
        "STATUS" => VoiceAction::Status,
        "PROMPT" => VoiceAction::Prompt,
        "REPLACE" => VoiceAction::Replace,
        "STOP" => VoiceAction::StopWork,
        "QUIET" => VoiceAction::StopSpeaking,
        "WAIT" => VoiceAction::Pause,
        "CONTINUE" => VoiceAction::Resume,
        "ACK" => VoiceAction::Backchannel,
        "NO" => return Ok(None),
        other => return Err(Error::msg(format!("unclear answer: {other}"))),
    }))
}

/// NO means not addressed. Anything other than a clear YES or NO is an error,
/// which the caller treats as addressed.
pub(crate) fn parse_intent(body: &str) -> Result<bool> {
    match answer_word(body)?.as_str() {
        "YES" => Ok(true),
        "NO" => Ok(false),
        other => Err(Error::msg(format!("unclear answer: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::MessageStatus;

    fn message(role: MessageRole, content: &str) -> Message {
        Message {
            id: "m".into(),
            chat_id: "c".into(),
            agent_run_id: None,
            role,
            content: content.into(),
            status: MessageStatus::Complete,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn request_carries_the_recent_conversation_and_tagged_speech() {
        let recent = [
            message(MessageRole::User, "Fix the failing build."),
            message(MessageRole::Assistant, "Done. Should I run the tests?"),
            message(MessageRole::Assistant, "   "),
        ];
        let request = intent_request(&recent, "No, the <speech>other</speech> one.");
        assert_eq!(request["model"], VOICE_INTENT_MODEL);
        assert_eq!(request["max_tokens"], 3);
        assert_eq!(
            request["provider"],
            json!({ "sort": "throughput", "allow_fallbacks": true })
        );
        let content = request["messages"][1]["content"].as_str().unwrap();
        assert_eq!(
            content,
            "Recent conversation:\nUser: Fix the failing build.\nAgent: Done. Should I run the tests?\n\n<speech>No, the other one.</speech>"
        );
    }

    #[test]
    fn long_context_and_speech_are_truncated() {
        let long = "a".repeat(CONTEXT_CHARS + 50);
        let request = intent_request(&[message(MessageRole::User, &long)], "hi");
        let content = request["messages"][1]["content"].as_str().unwrap();
        assert!(content.contains(&format!("User: {}…", "a".repeat(CONTEXT_CHARS))));
        assert!(intent_request(&[], "hi")["messages"][1]["content"]
            .as_str()
            .unwrap()
            .contains("(none yet)"));
    }

    #[test]
    fn only_a_clear_no_drops_the_speech() {
        let answer = |text: &str| {
            parse_intent(&json!({ "choices": [{ "message": { "content": text } }] }).to_string())
        };
        assert!(answer("YES").unwrap());
        assert!(answer(" yes.").unwrap());
        assert!(!answer("NO").unwrap());
        assert!(!answer("No.").unwrap());
        assert!(answer("Maybe").is_err());
        assert!(parse_intent("{}").is_err());
        assert!(parse_intent("not json").is_err());
    }

    /// Calls the live gateway: `cargo test -p amarcode-daemon voice_intent -- --ignored`.
    #[test]
    #[ignore = "uses the network"]
    fn live_gateway_judges_speech() {
        let recent = [
            message(MessageRole::User, "Fix the failing build."),
            message(MessageRole::Assistant, "Done. Should I run the tests?"),
        ];
        for (speech, addressed) in [
            ("Yes, go ahead.", true),
            ("What does this function return?", true),
            ("Honey, did you feed the cat?", false),
        ] {
            let result = classify_voice_intent(&recent, speech);
            assert!(
                result.checked,
                "{speech}: the gateway check did not complete"
            );
            assert_eq!(result.addressed, addressed, "{speech}");
        }
    }

    #[test]
    fn obvious_interruptions_are_matched_locally() {
        use VoiceAction::*;
        for (speech, action) in [
            ("Stop talking.", Some(StopSpeaking)),
            ("Okay, okay, that's enough.", Some(StopSpeaking)),
            ("Stop.", Some(StopSpeaking)),
            ("Stop working, please.", Some(StopWork)),
            ("Never mind.", Some(StopWork)),
            ("Wait, wait.", Some(Pause)),
            ("Hold on a", None),
            ("Hang on.", Some(Pause)),
            ("Wait, stop.", Some(StopSpeaking)),
            ("Sorry, go on.", Some(Resume)),
            ("Mm-hmm.", Some(Backchannel)),
            ("All right, all right, all right.", Some(Backchannel)),
            ("Wait, use TypeScript instead.", None),
            ("Also check the tests.", None),
            ("How far have you gotten?", Some(Status)),
        ] {
            assert_eq!(local_action(speech, false), action, "{speech}");
        }
    }

    #[test]
    fn short_replies_to_a_question_are_left_to_the_model() {
        assert_eq!(local_action("Okay.", true), None);
        assert_eq!(local_action("Go ahead.", true), None);
        assert_eq!(
            local_action("Stop talking.", true),
            Some(VoiceAction::StopSpeaking)
        );
        let asked = [message(MessageRole::Assistant, "Should I run the tests?")];
        assert!(agent_asked(&asked));
        assert!(!agent_asked(&[message(MessageRole::User, "Why?")]));
    }

    #[test]
    fn interruption_answers_map_to_actions() {
        let answer = |text: &str| {
            parse_interruption(
                &json!({ "choices": [{ "message": { "content": text } }] }).to_string(),
            )
        };
        assert_eq!(answer("STATUS").unwrap(), Some(VoiceAction::Status));
        assert_eq!(answer("PROMPT").unwrap(), Some(VoiceAction::Prompt));
        assert_eq!(answer("replace.").unwrap(), Some(VoiceAction::Replace));
        assert_eq!(answer("STOP").unwrap(), Some(VoiceAction::StopWork));
        assert_eq!(answer("QUIET").unwrap(), Some(VoiceAction::StopSpeaking));
        assert_eq!(answer("Ack").unwrap(), Some(VoiceAction::Backchannel));
        assert_eq!(answer("NO").unwrap(), None);
        assert!(answer("Maybe").is_err());
        let request = interruption_request(&[], "Use TypeScript instead.");
        assert_eq!(request["max_tokens"], 4);
        assert!(request["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("REPLACE"));
    }

    #[test]
    fn local_interruptions_skip_the_network() {
        let result = classify_interruption(&[], "Stop talking.", true);
        assert_eq!(result.action, Some(VoiceAction::StopSpeaking));
        assert!(result.addressed && result.checked);
    }

    /// Calls the live gateway: `cargo test -p amarcode-daemon voice_intent -- --ignored`.
    #[test]
    #[ignore = "uses the network"]
    fn live_gateway_classifies_interruptions() {
        let recent = [
            message(MessageRole::User, "Add a settings page in JavaScript."),
            message(
                MessageRole::Assistant,
                "I'm creating the settings page now.",
            ),
        ];
        for (speech, action) in [
            ("Also make sure the tests still pass.", VoiceAction::Prompt),
            (
                "Actually, forget that. Fix the login bug instead.",
                VoiceAction::Replace,
            ),
            ("How far have you gotten?", VoiceAction::Status),
        ] {
            let result = classify_interruption(&recent, speech, true);
            assert!(
                result.checked,
                "{speech}: the gateway check did not complete"
            );
            assert_eq!(result.action, Some(action), "{speech}");
        }
    }

    #[test]
    fn empty_speech_is_not_addressed_without_a_request() {
        let result = classify_voice_intent(&[], "   ");
        assert!(!result.addressed);
        assert!(result.checked);
    }
}
