import type { ChatDetail } from "@amarcode/protocol";
import { amarbotDaemon } from "./host";

/**
 * Recognition hints for a chat: technical terms the transcription model
 * would otherwise mishear. Built on the client from the chat's recent
 * messages and its workspace (file and folder names, package names from
 * manifests), all read through ordinary daemon calls.
 */

const MAX_TERMS = 80;
const MAX_CHARS = 1000;
/** Folders below this depth are too specific to help. */
const MAX_DEPTH = 4;
const MAX_ENTRIES = 500;
const MAX_MANIFESTS = 20;
const MAX_MANIFEST_CHARS = 64 * 1024;
const RECENT_MESSAGES = 6;
const CACHE_MS = 60_000;

const excludedNames = new Set([
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  "coverage",
  "credentials",
  "secrets",
  "__pycache__",
  "package-lock.json",
  "bun.lock",
  "cargo.lock",
  "go.sum",
]);
const commonTerms = new Set([
  "src",
  "lib",
  "test",
  "tests",
  "index",
  "main",
  "package",
  "readme",
]);

/** Private or generated: never offered as vocabulary. */
function excluded(name: string): boolean {
  return (
    name.startsWith(".") ||
    excludedNames.has(name.toLowerCase()) ||
    name.endsWith(".pem") ||
    name.endsWith(".key")
  );
}

const stem = (name: string) => name.replace(/\.[^.]*$/, "") || name;

const cache = new Map<string, { at: number; terms: Promise<string[]> }>();

/** Terms from the workspace, cached for a minute per folder. */
function workspaceTerms(root: string): Promise<string[]> {
  const cached = cache.get(root);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.terms;
  const terms = scan(root).catch(() => [] as string[]);
  if (cache.size >= 16) cache.clear();
  cache.set(root, { at: Date.now(), terms });
  return terms;
}

async function scan(root: string): Promise<string[]> {
  const daemon = amarbotDaemon();
  const terms = ["AmarBot", "Amarcode"];
  const name = root.split(/[\\/]/).filter(Boolean).at(-1);
  if (name) terms.push(name);
  const seen = new Set<string>();
  const manifests: string[] = [];
  for (const path of await daemon.listWorkspaceFiles(root)) {
    const parts = path.split("/");
    if (parts.length > MAX_DEPTH || parts.some(excluded)) continue;
    // Each folder along the way, then the file itself.
    for (let depth = 1; depth <= parts.length; depth++) {
      const entry = parts.slice(0, depth).join("/");
      if (seen.has(entry)) continue;
      if (seen.size === MAX_ENTRIES) break;
      seen.add(entry);
      const part = stem(parts[depth - 1]!);
      terms.push(part, ...part.split(/[-_]/));
    }
    const file = parts.at(-1)!;
    if (
      ["package.json", "Cargo.toml", "go.mod"].includes(file) &&
      manifests.length < MAX_MANIFESTS
    )
      manifests.push(path);
    if (seen.size === MAX_ENTRIES) break;
  }
  for (const path of manifests) {
    const text = await daemon
      .readWorkspaceFile(root, path)
      .catch(() => undefined);
    if (text && text.length <= MAX_MANIFEST_CHARS)
      terms.push(...manifestTerms(path, text));
  }
  return terms;
}

/** Package and module names from a manifest. */
export function manifestTerms(path: string, text: string): string[] {
  if (path.endsWith("package.json")) {
    try {
      const value = JSON.parse(text) as {
        name?: unknown;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      return [
        ...(typeof value.name === "string" ? [value.name] : []),
        ...Object.keys(value.dependencies ?? {}),
        ...Object.keys(value.devDependencies ?? {}),
      ];
    } catch {
      return [];
    }
  }
  const terms: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("module ")) terms.push(...line.slice(7).split("/"));
    else {
      const [key, value] = line.split("=", 2);
      if (value !== undefined && key!.trim() === "name")
        terms.push(value.trim().replace(/^"|"$/g, ""));
    }
  }
  return terms;
}

/** CamelCase, snake_case, and kebab-case words from recent messages. */
export function messageTerms(messages: readonly string[]): string[] {
  return messages
    .slice(-RECENT_MESSAGES)
    .reverse()
    .flatMap((text) => text.split(/\s+/).slice(0, 2000))
    .map((word) => word.replace(/^[^\p{L}\p{N}_-]+|[^\p{L}\p{N}_-]+$/gu, ""))
    .filter(
      (word) =>
        /^.+\p{Lu}/u.test(word) || word.includes("_") || word.includes("-"),
    );
}

/** Deduplicated, bounded, comma-separated terms. */
export function compactTerms(terms: Iterable<string>): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  let chars = 0;
  for (const term of terms) {
    const length = [...term].length;
    if (length < 3 || length > 64 || !/^[\p{L}\p{N}\-_@/.]+$/u.test(term))
      continue;
    const key = term.toLowerCase();
    if (commonTerms.has(key) || seen.has(key)) continue;
    seen.add(key);
    if (kept.length === MAX_TERMS || chars + length + 2 > MAX_CHARS) break;
    kept.push(term);
    chars += length + (kept.length > 1 ? 2 : 0);
  }
  return kept.join(", ");
}

/** The transcription `prompt` for a chat, or nothing if it has no terms. */
export async function vocabularyPrompt(
  chatId: string,
): Promise<string | undefined> {
  const detail = (await amarbotDaemon().getChat(chatId, true, false, {
    messageLimit: RECENT_MESSAGES,
  })) as ChatDetail;
  const recent = detail.messages.map(({ message }) => message.content);
  const vocabulary = compactTerms([
    ...messageTerms(recent),
    ...(await workspaceTerms(detail.chat.workspace_path)),
  ]);
  return vocabulary ? `Technical vocabulary: ${vocabulary}` : undefined;
}

/** Test hook: forget cached workspace terms. */
export function resetVocabularyCache() {
  cache.clear();
}
