import { beforeEach, describe, expect, it, vi } from "vitest";
import { echoDeviceKey, loadEchoDelay, saveEchoDelay } from "./echo-memory";

function microphone(deviceId: string, label: string) {
  return {
    label,
    getSettings: () => ({ deviceId }),
  } as unknown as MediaStreamTrack;
}

describe("echo delay memory", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: async () => [
          {
            kind: "audiooutput",
            deviceId: "default",
            label: "Laptop speakers",
          },
        ],
      },
    });
  });

  it("remembers a measured delay per microphone and speaker", async () => {
    const laptop = await echoDeviceKey(microphone("mic-1", "Built-in mic"));
    const headset = await echoDeviceKey(microphone("mic-2", "Headset mic"));
    expect(laptop).not.toBe(headset);
    saveEchoDelay(laptop, 118.27);
    expect(loadEchoDelay(laptop)).toBe(118.3);
    expect(loadEchoDelay(headset)).toBeUndefined();
    saveEchoDelay(laptop, 1_110);
    expect(loadEchoDelay(laptop)).toBe(1_110);
  });

  it("ignores values outside what the canceller can use", async () => {
    const key = await echoDeviceKey(microphone("mic-1", "Built-in mic"));
    saveEchoDelay(key, -5);
    saveEchoDelay(key, 2_001);
    saveEchoDelay(key, Number.NaN);
    expect(loadEchoDelay(key)).toBeUndefined();
    localStorage.setItem("amarbot.echo.v1", "not json");
    expect(loadEchoDelay(key)).toBeUndefined();
  });

  it("keeps only the most recent device pairs", () => {
    vi.useFakeTimers();
    for (let index = 0; index < 10; index++) {
      vi.setSystemTime(1_000 + index);
      saveEchoDelay(`pair-${index}`, 50 + index);
    }
    vi.useRealTimers();
    expect(loadEchoDelay("pair-0")).toBeUndefined();
    expect(loadEchoDelay("pair-1")).toBeUndefined();
    expect(loadEchoDelay("pair-9")).toBe(59);
    expect(loadEchoDelay("pair-2")).toBe(52);
  });

  it("keys by microphone alone where outputs are not listed", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: { enumerateDevices: async () => [] },
    });
    const key = await echoDeviceKey(microphone("mic-1", "Built-in mic"));
    saveEchoDelay(key, 40);
    expect(loadEchoDelay(key)).toBe(40);
  });
});
