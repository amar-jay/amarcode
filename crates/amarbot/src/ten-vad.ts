/**
 * Speech probability for 16 kHz mono audio frames, from the vendored TEN VAD
 * WebAssembly build (vendor/ten-vad). The detector keeps state between
 * frames, so feed one stream's frames in order.
 */
export interface SpeechModel {
  readonly sampleRate: number;
  /** Samples per frame passed to `probability`. */
  readonly frameSamples: number;
  /** Speech probability in [0, 1] for exactly `frameSamples` samples. */
  probability(frame: Int16Array): number;
  close(): void;
}

export const speechSampleRate = 16_000;
/** 16 ms frames: TEN VAD's recommended hop size at 16 kHz. */
export const speechFrameSamples = 256;

type TenVadModule = {
  _ten_vad_create(
    handlePtr: number,
    hopSize: number,
    threshold: number,
  ): number;
  _ten_vad_process(
    handle: number,
    audioPtr: number,
    length: number,
    probabilityPtr: number,
    flagPtr: number,
  ): number;
  _ten_vad_destroy(handlePtr: number): number;
  _malloc(size: number): number;
  _free(ptr: number): void;
  // Emscripten replaces these views when memory grows; read them per call.
  HEAP16: Int16Array;
  HEAP32: Int32Array;
  HEAPF32: Float32Array;
};

const wasmUrl = new URL("../vendor/ten-vad/ten_vad.wasm", import.meta.url);

let wasmBinary: Promise<ArrayBuffer> | undefined;

async function loadWasm() {
  const response = await fetch(wasmUrl);
  if (!response.ok)
    throw new Error(`Could not load the speech detector (${response.status})`);
  return response.arrayBuffer();
}

/** Load a TEN VAD instance. The WebAssembly binary is fetched once per page. */
export async function loadTenVad(
  options: {
    wasmBinary?: ArrayBuffer;
  } = {},
): Promise<SpeechModel> {
  const binary =
    options.wasmBinary ??
    (await (wasmBinary ??= loadWasm().catch((error: unknown) => {
      wasmBinary = undefined;
      throw error;
    })));
  const { default: createModule } =
    (await import("../vendor/ten-vad/ten_vad.js")) as {
      default: (module: object) => Promise<TenVadModule>;
    };
  // The module keeps its own copy, so a cached binary can be reused.
  const module = await createModule({ wasmBinary: binary.slice(0) });

  const handlePtr = module._malloc(4);
  const audioPtr = module._malloc(speechFrameSamples * 2);
  const probabilityPtr = module._malloc(4);
  const flagPtr = module._malloc(4);
  if (module._ten_vad_create(handlePtr, speechFrameSamples, 0.5) !== 0) {
    for (const ptr of [handlePtr, audioPtr, probabilityPtr, flagPtr])
      module._free(ptr);
    throw new Error("Could not start the speech detector");
  }
  const handle = module.HEAP32[handlePtr >> 2]!;
  let closed = false;

  return {
    sampleRate: speechSampleRate,
    frameSamples: speechFrameSamples,
    probability(frame) {
      if (closed) return 0;
      if (frame.length !== speechFrameSamples)
        throw new RangeError("Speech frames must hold 256 samples");
      module.HEAP16.set(frame, audioPtr >> 1);
      if (
        module._ten_vad_process(
          handle,
          audioPtr,
          speechFrameSamples,
          probabilityPtr,
          flagPtr,
        ) !== 0
      )
        return 0;
      return module.HEAPF32[probabilityPtr >> 2]!;
    },
    close() {
      if (closed) return;
      closed = true;
      module._ten_vad_destroy(handlePtr);
      for (const ptr of [handlePtr, audioPtr, probabilityPtr, flagPtr])
        module._free(ptr);
    },
  };
}
