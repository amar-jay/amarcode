/**
 * Echo delays Amarbot has measured, per microphone and speaker pair, so the
 * echo canceller can start aligned instead of spending its first second
 * measuring. Only the delay is kept: it is a property of the devices. Echo
 * level depends on volume and placement, and whether speech may interrupt a
 * reply is always measured live, so neither is stored.
 */

import { maxDefaultEchoDelayMs } from "../engine";

const storageKey = "amarbot.echo.v1";
/** Keep the most recently used device pairs. */
const maxEntries = 8;

type Entry = { delayMs: number; at: number };

function read(): Record<string, Entry> {
  try {
    const value = JSON.parse(
      localStorage.getItem(storageKey) ?? "{}",
    ) as unknown;
    return value && typeof value === "object"
      ? (value as Record<string, Entry>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Identify the microphone and the default speaker. Browsers that do not
 * list outputs (WebKitGTK) key by microphone alone. Labels are only
 * available once microphone access is granted.
 */
export async function echoDeviceKey(
  microphone: MediaStreamTrack,
): Promise<string> {
  let output = "";
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const speaker =
      devices.find(
        (device) =>
          device.kind === "audiooutput" && device.deviceId === "default",
      ) ?? devices.find((device) => device.kind === "audiooutput");
    output = speaker?.label ?? "";
  } catch {
    // Key by microphone alone.
  }
  const settings = microphone.getSettings?.() ?? {};
  return JSON.stringify([settings.deviceId ?? "", microphone.label, output]);
}

export function loadEchoDelay(key: string): number | undefined {
  const entry = read()[key];
  const delay = entry?.delayMs;
  return typeof delay === "number" &&
    Number.isFinite(delay) &&
    delay >= 0 &&
    delay <= maxDefaultEchoDelayMs
    ? delay
    : undefined;
}

/** Remember a delay measured this session. */
export function saveEchoDelay(key: string, delayMs: number): void {
  if (
    !Number.isFinite(delayMs) ||
    delayMs < 0 ||
    delayMs > maxDefaultEchoDelayMs
  )
    return;
  const entries = read();
  entries[key] = { delayMs: Math.round(delayMs * 10) / 10, at: Date.now() };
  const kept = Object.entries(entries)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, maxEntries);
  try {
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or unavailable: the canceller measures again next time.
  }
}
