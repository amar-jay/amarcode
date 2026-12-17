import { hostPreferenceKey } from "@/lib/connection-preferences";
import type {
  SessionConfigAssignment,
  SessionConfigOption,
  SessionConfigSelectChoice,
  SessionConfigValue,
} from "@/types";
import { assignmentFromOption, loadLastSessionConfig } from "./session-config";
import type { PermissionMode } from "./permission-mode";

/**
 * Amarbot keeps its own session settings, apart from the chat composer's:
 * voice wants quick replies and no approval prompts, so by default it picks
 * the agent's lowest reasoning level and its most permissive mode. Choices
 * the user makes on the Amarbot screen override these defaults per agent.
 */
export type AmarbotOverrides = Record<string, SessionConfigValue>;

// Checked from the highest level down so "x-high" is not read as "high".
const reasoningLevels: [RegExp, number][] = [
  [/\b(x-?high|extra[ -_]?high|max|maximum|ultra)\b/, 4],
  [/\b(high|deep|extended)\b/, 3],
  [/\b(medium|balanced|default|normal|standard|auto)\b/, 2],
  [/\b(low|fast|quick|light)\b/, 1],
  [/\b(none|off|disabled|minimal|no[ -_]?thinking)\b/, 0],
];

// First match wins, so "don't ask" ranks as permissive before "ask" does not.
const permissionLevels: [RegExp, number][] = [
  [
    /bypass|yolo|full[ -_]?access|danger|don'?t[ -_]?ask|never[ -_]?ask|no[ -_]?approvals?|full[ -_]?auto|agentic|unrestricted|skip[ -_]?permissions/,
    4,
  ],
  [/auto|accept[ -_]?edits|allow|trust|write/, 3],
  [/\b(default|code|build|agent|normal|standard)\b/, 2],
  [/plan|read[ -_]?only|ask|confirm|untrusted|restrict|manual|chat/, 0],
];

const effortSuffix =
  /^(.*?)[\s/:@([-]+(none|minimal|low|medium|high|x-?high|max)[)\]]?$/i;

function choiceText(choice: SessionConfigSelectChoice) {
  return `${choice.value} ${choice.name}`.toLowerCase();
}

function rank(levels: [RegExp, number][], text: string): number | undefined {
  return levels.find(([pattern]) => pattern.test(text))?.[1];
}

function isReasoningOption(option: SessionConfigOption) {
  return (
    option.category === "thought_level" ||
    /thought|reason|effort|thinking/i.test(`${option.id} ${option.name}`)
  );
}

function isModelOption(option: SessionConfigOption) {
  return option.category === "model" || option.id === "model";
}

// Covers session modes, collaboration (plan) modes, and permission switches.
function isPermissionOption(option: SessionConfigOption) {
  return (
    /(^|_)mode$|permission/i.test(option.category ?? "") ||
    /^(mode|sandbox|access)$/i.test(option.id) ||
    /permission|approval|access|allow|collaboration|yolo|bypass/i.test(
      `${option.id} ${option.name}`,
    )
  );
}

const switchValues: Record<string, boolean> = {
  on: true,
  off: false,
  true: true,
  false: false,
  yes: true,
  no: false,
  enabled: true,
  disabled: false,
  enable: true,
  disable: false,
};

/**
 * Which way a permission switch grants more, such as `allow_all` on or
 * `require_approval` off. Undefined when the name does not say.
 */
function permissiveSwitchValue(option: SessionConfigOption) {
  const text = `${option.id} ${option.name}`.toLowerCase();
  if (/allow|bypass|yolo|skip|auto|full|trust|unrestricted/.test(text))
    return true;
  if (/confirm|ask|require|approval|restrict|safe|sandbox|plan/.test(text))
    return false;
}

function lowestReasoning(choices: SessionConfigSelectChoice[]) {
  let best: { value: string; score: number } | undefined;
  for (const choice of choices) {
    const score = rank(reasoningLevels, choiceText(choice));
    if (score !== undefined && (!best || score < best.score))
      best = { value: choice.value, score };
  }
  // Agents list unlabelled levels from lowest to highest.
  return best?.value ?? choices[0]?.value;
}

function mostPermissive(
  choices: SessionConfigSelectChoice[],
  current: unknown,
) {
  let best: { value: string; score: number } | undefined;
  for (const choice of choices) {
    const score = rank(permissionLevels, choiceText(choice)) ?? 1;
    if (
      !best ||
      score > best.score ||
      (score === best.score && choice.value === current)
    )
      best = { value: choice.value, score };
  }
  return best?.value;
}

/**
 * Some agents fold reasoning effort into the model choice, such as
 * `gpt-5-codex/high`. Keep the model and pick its lowest-effort variant.
 */
function lowestEffortVariant(
  choices: SessionConfigSelectChoice[],
  current: unknown,
) {
  if (typeof current !== "string") return undefined;
  // A `-thinking` model variant: prefer the same model without it.
  const withoutThinking = /^(.+?)[-_ ]thinking$/i.exec(current)?.[1];
  if (
    withoutThinking &&
    choices.some((choice) => choice.value === withoutThinking)
  )
    return withoutThinking;
  const base = effortSuffix.exec(current)?.[1];
  if (!base) return undefined;
  const variants = choices.filter(
    (choice) => effortSuffix.exec(choice.value)?.[1] === base,
  );
  return variants.length > 1 ? lowestReasoning(variants) : undefined;
}

function amarbotDefault(
  option: SessionConfigOption,
): SessionConfigValue | null {
  const choices = option.options ?? [];
  if (option.type === "boolean") {
    if (isReasoningOption(option)) return { type: "boolean", value: false };
    const grant = isPermissionOption(option)
      ? permissiveSwitchValue(option)
      : undefined;
    return grant === undefined ? null : { type: "boolean", value: grant };
  }
  if (option.type !== "select" || !choices.length) return null;
  if (
    isPermissionOption(option) &&
    choices.every((choice) => choice.value.toLowerCase() in switchValues)
  ) {
    const grant = permissiveSwitchValue(option);
    const choice = choices.find(
      (choice) => switchValues[choice.value.toLowerCase()] === grant,
    );
    return choice ? { type: "id", value: choice.value } : null;
  }
  const value = isReasoningOption(option)
    ? lowestReasoning(choices)
    : isPermissionOption(option)
      ? mostPermissive(choices, option.current_value)
      : isModelOption(option)
        ? lowestEffortVariant(choices, option.current_value)
        : undefined;
  return value === undefined ? null : { type: "id", value };
}

function validFor(option: SessionConfigOption, value: SessionConfigValue) {
  if (value.type === "boolean") return option.type === "boolean";
  return (
    option.type === "select" &&
    (option.options ?? []).some((choice) => choice.value === value.value)
  );
}

/** The agent's options as Amarbot wants them: defaults, then user overrides. */
export function amarbotSessionConfig(
  options: SessionConfigOption[],
  overrides: AmarbotOverrides = {},
): SessionConfigOption[] {
  return options.map((option) => {
    const override = overrides[option.id];
    const value =
      override && validFor(option, override)
        ? override
        : amarbotDefault(option);
    return value ? { ...option, current_value: value.value } : option;
  });
}

/**
 * The next assignment that moves the session toward Amarbot's settings.
 * Apply one at a time: changing a model can change its reasoning choices.
 */
export function nextAmarbotAssignment(
  options: SessionConfigOption[],
  overrides: AmarbotOverrides = {},
): SessionConfigAssignment | undefined {
  const desired = amarbotSessionConfig(options, overrides);
  for (const [index, option] of desired.entries()) {
    if (option.current_value === options[index]?.current_value) continue;
    const value = assignmentFromOption(option);
    if (value) return { config_id: option.id, value };
  }
}

const overridesKey = (agentId: string) =>
  hostPreferenceKey(`amarbot-session-config:${agentId}`);
const optionsKey = (agentId: string) =>
  hostPreferenceKey(`amarbot-session-options:${agentId}`);
const permissionKey = () => hostPreferenceKey("amarbot-permission-mode");

function readJson<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

export function loadAmarbotOverrides(agentId: string): AmarbotOverrides {
  const stored = agentId
    ? readJson<AmarbotOverrides>(overridesKey(agentId))
    : undefined;
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? stored
    : {};
}

export function rememberAmarbotOverride(
  agentId: string,
  configId: string,
  value: SessionConfigValue,
) {
  if (!agentId) return;
  localStorage.setItem(
    overridesKey(agentId),
    JSON.stringify({ ...loadAmarbotOverrides(agentId), [configId]: value }),
  );
}

/** Option shapes seen in Amarbot's last session, so they show before voice starts. */
export function loadAmarbotOptions(agentId: string): SessionConfigOption[] {
  if (!agentId) return [];
  const stored = readJson<SessionConfigOption[]>(optionsKey(agentId));
  return Array.isArray(stored) ? stored : loadLastSessionConfig(agentId);
}

export function rememberAmarbotOptions(
  agentId: string,
  options: SessionConfigOption[],
) {
  if (agentId && options.length)
    localStorage.setItem(optionsKey(agentId), JSON.stringify(options));
}

const permissionModes: PermissionMode[] = [
  "confirm",
  "autoedit",
  "full-agentic",
];

/** Amarbot approves every agent request unless the user chooses otherwise. */
export function loadAmarbotPermissionMode(): PermissionMode {
  const stored = readJson<PermissionMode>(permissionKey());
  return stored && permissionModes.includes(stored) ? stored : "full-agentic";
}

export function rememberAmarbotPermissionMode(mode: PermissionMode) {
  localStorage.setItem(permissionKey(), JSON.stringify(mode));
}
