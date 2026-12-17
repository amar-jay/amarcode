//! Bounded, best-effort recognition hints. Never reads source or credential contents.
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const MAX_TERMS: usize = 80;
const MAX_CHARS: usize = 1000;
type Cache = HashMap<PathBuf, (Instant, Vec<String>)>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn excluded(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "node_modules"
                | "vendor"
                | "target"
                | "dist"
                | "build"
                | "coverage"
                | "credentials"
                | "secrets"
                | "__pycache__"
                | "package-lock.json"
                | "bun.lock"
                | "cargo.lock"
                | "go.sum"
        )
        || name.ends_with(".pem")
        || name.ends_with(".key")
}

fn scan(root: &Path) -> Vec<String> {
    let mut terms = vec!["AmarBot".into(), "Amarcode".into()];
    if let Some(name) = root.file_name().and_then(|n| n.to_str()) {
        terms.push(name.into());
    }
    let mut walker = ignore::WalkBuilder::new(root);
    walker
        .max_depth(Some(4))
        .follow_links(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            entry.depth() == 0 || !excluded(&entry.file_name().to_string_lossy())
        });
    for entry in walker.build().take(501).flatten() {
        if entry.depth() == 0 || entry.file_type().is_some_and(|t| t.is_symlink()) {
            continue;
        }
        let path = entry.path();
        if let Some(stem) = path.file_stem().and_then(|n| n.to_str()) {
            terms.push(stem.to_owned());
            terms.extend(stem.split(['-', '_']).map(str::to_owned));
        }
        // Cargo names and Go module paths are useful without reading source code.
        if matches!(entry.file_name().to_str(), Some("Cargo.toml" | "go.mod"))
            && entry.metadata().is_ok_and(|m| m.len() <= 64 * 1024)
        {
            if let Ok(text) = std::fs::read_to_string(path) {
                for line in text.lines() {
                    let line = line.trim();
                    if let Some(module) = line.strip_prefix("module ") {
                        terms.extend(module.split('/').map(str::to_owned));
                    } else if let Some((key, value)) = line.split_once('=') {
                        if key.trim() == "name" {
                            terms.push(value.trim().trim_matches('"').to_owned());
                        }
                    }
                }
            }
        }
        // Only inspect small package manifests; no source files or arbitrary JSON.
        if entry.file_name() == "package.json"
            && entry.metadata().is_ok_and(|m| m.len() <= 64 * 1024)
        {
            if let Ok(bytes) = std::fs::read(path) {
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    if let Some(name) = value["name"].as_str() {
                        terms.push(name.into());
                    }
                    for field in ["dependencies", "devDependencies"] {
                        if let Some(deps) = value[field].as_object() {
                            terms.extend(deps.keys().cloned());
                        }
                    }
                }
            }
        }
    }
    terms
}

pub(crate) fn vocabulary(root: &Path, recent: &[String]) -> String {
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = cache.lock().ok().and_then(|c| {
        c.get(root)
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(60))
            .map(|(_, v)| v.clone())
    });
    let workspace = cached.unwrap_or_else(|| {
        let terms = scan(root);
        if let Ok(mut cache) = cache.lock() {
            if cache.len() >= 16 {
                cache.clear();
            }
            cache.insert(root.to_owned(), (Instant::now(), terms.clone()));
        }
        terms
    });
    // Recent technical tokens outrank the broader workspace. Do not send prose.
    let recent = recent
        .iter()
        .rev()
        .take(6)
        .flat_map(|text| text.split_whitespace().take(2000))
        .map(|word| word.trim_matches(|c: char| !c.is_alphanumeric() && c != '_' && c != '-'))
        .filter(|word| {
            word.chars().skip(1).any(char::is_uppercase) || word.contains('_') || word.contains('-')
        })
        .map(str::to_owned);
    compact(recent.chain(workspace))
}

fn compact(terms: impl IntoIterator<Item = String>) -> String {
    let mut seen = HashSet::new();
    let mut result = String::new();
    let mut count = 0;
    for term in terms {
        let length = term.chars().count();
        if !(3..=64).contains(&length)
            || !term
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '@' | '/' | '.'))
        {
            continue;
        }
        if matches!(
            term.to_ascii_lowercase().as_str(),
            "src" | "lib" | "test" | "tests" | "index" | "main" | "package" | "readme"
        ) || !seen.insert(term.to_lowercase())
        {
            continue;
        }
        if count == MAX_TERMS || result.chars().count() + length + 2 > MAX_CHARS {
            break;
        }
        if !result.is_empty() {
            result.push_str(", ");
        }
        result.push_str(&term);
        count += 1;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_workspace_hints_exclude_private_and_deep_entries() {
        let root = tempfile::tempdir().unwrap();
        for dir in [
            "src/AmarBot",
            "credentials/PrivateThing",
            "node_modules/Unwanted",
            "a/b/c/d/TooDeep",
        ] {
            std::fs::create_dir_all(root.path().join(dir)).unwrap();
        }
        std::fs::write(
            root.path().join("package.json"),
            r#"{"name":"VoiceProject","dependencies":{"WebRTC":"1"}}"#,
        )
        .unwrap();
        let result = vocabulary(root.path(), &["Discuss AudioWorklet".into()]);
        assert!(result.starts_with("AudioWorklet"));
        for term in ["AmarBot", "VoiceProject", "WebRTC"] {
            assert!(result.contains(term), "{result}");
        }
        for term in ["PrivateThing", "Unwanted", "TooDeep"] {
            assert!(!result.contains(term));
        }
        assert!(result.chars().count() <= MAX_CHARS);
    }
    #[test]
    fn deduplicates_and_limits_unicode_terms() {
        let result = compact(
            ["AmarBot".into(), "amarbot".into()]
                .into_iter()
                .chain((0..500).map(|i| format!("术语{i}"))),
        );
        assert_eq!(result.matches("AmarBot").count(), 1);
        assert!(result.chars().count() <= MAX_CHARS);
        assert!(result.split(", ").count() <= MAX_TERMS);
    }
}
