//! Interactive terminal UI shared by the CLI commands: prompts (dialoguer)
//! and progress (indicatif), drawn on stderr so stdout stays clean for output.
use crate::{Error, Result};
use dialoguer::{theme::ColorfulTheme, Confirm, Input, Password};
use indicatif::{ProgressBar, ProgressDrawTarget, ProgressStyle};
use std::{io::IsTerminal, time::Duration};

/// Amarcode's ember palette in 256-color codes, which nearly every terminal
/// supports: 215 ≈ the app's amber accent (#f3ba63), 208 a deeper orange.
const EMBER: u8 = 215;
const EMBER_DEEP: u8 = 208;

fn theme() -> ColorfulTheme {
    use dialoguer::console::{style, Style};
    let ember = Style::new().for_stderr().color256(EMBER);
    ColorfulTheme {
        prompt_prefix: style("?".to_owned()).for_stderr().color256(EMBER),
        success_prefix: style("●".to_owned()).for_stderr().color256(EMBER),
        error_prefix: style("✘".to_owned()).for_stderr().red(),
        values_style: ember.clone(),
        active_item_style: ember.clone().bold(),
        active_item_prefix: style("❯".to_owned()).for_stderr().color256(EMBER),
        checked_item_prefix: style("●".to_owned()).for_stderr().color256(EMBER),
        picked_item_prefix: style("❯".to_owned()).for_stderr().color256(EMBER),
        ..ColorfulTheme::default()
    }
}

/// Whether stderr can show animated output; otherwise progress prints plain lines.
pub fn interactive() -> bool {
    std::io::stderr().is_terminal() && std::env::var("TERM").as_deref() != Ok("dumb")
}

fn prompt_error(error: dialoguer::Error) -> Error {
    Error::msg(format!("Prompt failed: {error}"))
}

/// Prompts need a terminal; scripts get a clear error instead of an IO one.
fn can_ask(prompt: &str) -> Result<()> {
    if std::io::stdin().is_terminal() && std::io::stderr().is_terminal() {
        Ok(())
    } else {
        Err(Error::msg(format!(
            "{prompt} is needed, but there is no terminal to ask in; pass it as an option"
        )))
    }
}

pub fn input(prompt: &str) -> Result<String> {
    can_ask(prompt)?;
    Input::<String>::with_theme(&theme())
        .with_prompt(prompt)
        .interact_text()
        .map_err(prompt_error)
}

pub fn confirm(prompt: &str, default: bool) -> Result<bool> {
    can_ask(prompt)?;
    Confirm::with_theme(&theme())
        .with_prompt(prompt)
        .default(default)
        .interact()
        .map_err(prompt_error)
}

pub fn password(prompt: &str) -> Result<String> {
    can_ask(prompt)?;
    Password::with_theme(&theme())
        .with_prompt(prompt)
        .interact()
        .map(|value| value.trim().to_owned())
        .map_err(prompt_error)
}

/// A status line with a spinner and elapsed time; plain lines when not a terminal.
pub struct Spinner(Option<ProgressBar>);

impl Spinner {
    pub fn new() -> Self {
        if !interactive() {
            return Self(None);
        }
        let bar = ProgressBar::with_draw_target(None, ProgressDrawTarget::stderr());
        bar.set_style(
            ProgressStyle::with_template(&format!("{{spinner:.{EMBER}}} {{msg}} {{elapsed:.dim}}"))
                .expect("valid template")
                .tick_strings(&["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏", "●"]),
        );
        bar.enable_steady_tick(Duration::from_millis(90));
        Self(Some(bar))
    }

    pub fn set(&self, text: &str) {
        match &self.0 {
            Some(bar) => bar.set_message(text.to_owned()),
            None => eprintln!("{text}"),
        }
    }

    /// Removes the line, so the next output starts on a clean row.
    pub fn finish(&self) {
        if let Some(bar) = &self.0 {
            bar.finish_and_clear();
        }
    }
}

impl Default for Spinner {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for Spinner {
    fn drop(&mut self) {
        self.finish();
    }
}

/// A byte progress bar for a copy of `total` bytes, or hidden when not a terminal.
pub fn transfer_bar(total: u64, label: &str) -> ProgressBar {
    if !interactive() {
        return ProgressBar::hidden();
    }
    let bar = ProgressBar::with_draw_target(Some(total), ProgressDrawTarget::stderr());
    bar.set_style(
        ProgressStyle::with_template(
            &format!(
                "{{prefix:.bold.{EMBER}}} {{wide_msg:.dim}} [{{bar:30.{EMBER}/{EMBER_DEEP}}}] {{binary_bytes}}/{{binary_total_bytes}} {{binary_bytes_per_sec:.{EMBER}}} {{eta:.dim}}"
            ),
        )
        .expect("valid template")
        .progress_chars("=> "),
    );
    bar.set_prefix(label.to_owned());
    bar.enable_steady_tick(Duration::from_millis(200));
    bar
}
