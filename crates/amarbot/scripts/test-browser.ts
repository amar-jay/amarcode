import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:8788";
// Playwright cannot intercept AudioWorklet module loads, so plain JavaScript
// modules (the capture worklet) come from a real same-origin server.
const modules = Bun.serve({
  hostname: "127.0.0.1",
  port: 8788,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = /^\/src\/[a-z-]+\.js$/u.test(path)
      ? Bun.file(new URL(`..${path}`, import.meta.url))
      : undefined;
    return file && (await file.exists())
      ? new Response(file, { headers: { "content-type": "text/javascript" } })
      : new Response(null, { status: 404 });
  },
});
const browser = await chromium.launch({
  args: ["--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = await browser.newPage();
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  await page.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") {
      await route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Amarbot test</title>",
      });
      return;
    }
    if (path === "/vendor/ten-vad/ten_vad.js") {
      const file = Bun.file(
        new URL("../vendor/ten-vad/ten_vad.js", import.meta.url),
      );
      await route.fulfill({
        contentType: "text/javascript",
        body: await file.text(),
      });
      return;
    }
    if (path === "/vendor/ten-vad/ten_vad.wasm") {
      const file = Bun.file(
        new URL("../vendor/ten-vad/ten_vad.wasm", import.meta.url),
      );
      await route.fulfill({
        contentType: "application/wasm",
        body: Buffer.from(await file.arrayBuffer()),
      });
      return;
    }
    if (path === "/tests/fixtures/speech.s16le") {
      const file = Bun.file(
        new URL("../tests/fixtures/speech.s16le", import.meta.url),
      );
      await route.fulfill({
        contentType: "application/octet-stream",
        body: Buffer.from(await file.arrayBuffer()),
      });
      return;
    }
    if (!/^\/src\/[a-z-]+(?:\.ts)?$/u.test(path)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const name = path.endsWith(".ts") ? path : `${path}.ts`;
    const file = Bun.file(new URL(`..${name}`, import.meta.url));
    if (!(await file.exists())) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({
      contentType: "text/javascript",
      body: transpiler.transformSync(await file.text()),
    });
  });
  await page.goto(origin);

  const recorded = await page.evaluate(async () => {
    const { connectRecordingConversation } = await import("/src/index.ts");
    const audio = new AudioContext();
    const raw = await (
      await fetch("/tests/fixtures/speech.s16le")
    ).arrayBuffer();
    const pcm = new Int16Array(raw);
    const speechBuffer = audio.createBuffer(1, pcm.length, 16_000);
    const channel = speechBuffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i]! / 32768;

    const microphone = audio.createMediaStreamDestination();
    const speech = audio.createBufferSource();
    speech.buffer = speechBuffer;
    speech.loop = true;
    const gain = audio.createGain();
    speech.connect(gain).connect(microphone);
    gain.gain.value = 0;
    speech.start();
    const source = microphone.stream.getAudioTracks()[0];
    if (!source) throw new Error("Missing synthetic microphone");
    const events: { phase: string; turnId: string }[] = [];
    const uploads: { type: string; bytes: number }[] = [];
    const spoken: string[] = [];
    let playing = false;
    let cancelled = 0;
    const nap = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    async function until(check: () => boolean) {
      for (let i = 0; i < 250; i++) {
        if (check()) return;
        await nap(20);
      }
      throw new Error(
        `Recording transport timed out: ${JSON.stringify(events)}`,
      );
    }
    const firstAudioMs: number[] = [];
    const conversation = await connectRecordingConversation({
      microphone: source,
      voiceActivity: { bargeIn: true },
      onTurn: (event) => events.push(event),
      onTurnTiming(timing) {
        if (timing.phase === "playback_started")
          firstAudioMs.push(timing.elapsedMs);
      },
      playback: {
        play(text, _id, started) {
          playing = true;
          spoken.push(text);
          started?.();
        },
        stop() {
          playing = false;
        },
        isPlaying: () => playing,
      },
      async submit(turnId, blob, signal, emit) {
        uploads.push({ type: blob.type, bytes: blob.size });
        emit({
          type: "turn",
          turnId,
          phase: "reply_delta",
          elapsedMs: 1,
          text: "Here is the reply.",
        });
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              cancelled++;
              emit({
                type: "turn",
                turnId,
                phase: "reply_delta",
                elapsedMs: 2,
                text: "Ignore this stale reply.",
              });
              resolve();
            },
            { once: true },
          ),
        );
      },
    });
    try {
      await audio.resume();
      gain.gain.value = 1;
      const mutedTurn = conversation.startSpeaking();
      await nap(300);
      conversation.setMicrophoneMuted(true);
      gain.gain.value = 0;
      await nap(250);
      if (
        uploads.length ||
        !events.some(
          (event) =>
            event.turnId === mutedTurn && event.phase === "interrupted",
        )
      )
        throw new Error("Muting did not discard the in-progress recording");
      conversation.setMicrophoneMuted(false);
      events.length = 0;
      await conversation.setHandsFreeEnabled(true);
      await nap(250);
      gain.gain.value = 1;
      await until(() => events.some(({ phase }) => phase === "listening"));
      await nap(400);
      gain.gain.value = 0;
      await until(() => playing);
      gain.gain.value = 1;
      await until(
        () =>
          !playing &&
          events.filter(({ phase }) => phase === "listening").length === 2,
      );
      const cancelledDuringBargeIn = cancelled;
      conversation.close();
      return {
        uploads,
        cancelledDuringBargeIn,
        cancelled,
        spoken,
        playing,
        firstAudioMs,
      };
    } finally {
      conversation.close();
      source.stop();
      speech.stop();
      await audio.close();
    }
  });
  assert.equal(recorded.uploads.length, 1);
  assert.equal(recorded.uploads[0]!.type, "audio/wav");
  assert(recorded.uploads[0]!.bytes > 44);
  assert.equal(recorded.cancelledDuringBargeIn, 0);
  assert.equal(recorded.cancelled, 1);
  assert.equal(recorded.firstAudioMs.length, 1);
  assert(recorded.firstAudioMs[0]! >= 0);
  assert.deepEqual(recorded.spoken, ["Here is the reply."]);
  assert.equal(recorded.playing, false);
  console.log("Amarbot recording transport and barge-in test passed");

  // Total echo: "playback" routes the speech fixture into the microphone.
  const echo = await page.evaluate(async () => {
    const { runEchoPass } = await import("/src/index.ts");
    const audio = new AudioContext();
    const raw = await (
      await fetch("/tests/fixtures/speech.s16le")
    ).arrayBuffer();
    const pcm = new Int16Array(raw);
    const buffer = audio.createBuffer(1, pcm.length, 16_000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i]! / 32768;
    const microphone = audio.createMediaStreamDestination();
    const source = microphone.stream.getAudioTracks()[0];
    if (!source) throw new Error("Missing synthetic microphone");
    let node: AudioBufferSourceNode | undefined;
    const playback = {
      play(_text: string, _id: string, started?: () => void, ended?: () => void) {
        node = audio.createBufferSource();
        node.buffer = buffer;
        node.connect(microphone);
        node.onended = () => {
          node = undefined;
          ended?.();
        };
        node.start();
        started?.();
      },
      stop() {
        if (!node) return;
        node.onended = null;
        node.stop();
        node = undefined;
      },
      isPlaying: () => node !== undefined,
    };
    try {
      await audio.resume();
      return await runEchoPass({
        microphone: source,
        playback,
        text: "Echo check.",
        requestedEchoCancellation: false,
        quietMs: 500,
        tailMs: 500,
      });
    } finally {
      source.stop();
      await audio.close();
    }
  });
  assert(echo.playbackMs > 1_000, `playback ${echo.playbackMs} ms`);
  assert(echo.echoAboveNoiseDb > 20, `echo ${echo.echoAboveNoiseDb} dB`);
  assert(echo.voicedPlaybackMs > 300, `heard ${echo.voicedPlaybackMs} ms`);
  assert(echo.falseTurns.normal >= 1, JSON.stringify(echo.falseTurns));
  console.log(
    `Amarbot echo check test passed (${echo.echoAboveNoiseDb.toFixed(1)} dB above noise, ${Math.round(echo.voicedPlaybackMs)} ms heard, false turns ${echo.falseTurns.bargeInOff}/${echo.falseTurns.playback}/${echo.falseTurns.normal})`,
  );

  // Shared audio: playback goes through the voice output node, capture taps
  // it as a reference. With and without a simulated acoustic echo, the
  // reference must arrive while the microphone hears only the echo.
  const shared = await page.evaluate(async () => {
    const { createVoiceAudio, runEchoPass } = await import("/src/index.ts");
    const raw = await (
      await fetch("/tests/fixtures/speech.s16le")
    ).arrayBuffer();
    const pcm = new Int16Array(raw);
    const run = async (echoGain: number) => {
      const audio = createVoiceAudio();
      const buffer = audio.context.createBuffer(1, pcm.length, 16_000);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i]! / 32768;
      const microphone = audio.context.createMediaStreamDestination();
      const echo = audio.context.createGain();
      echo.gain.value = echoGain;
      echo.connect(microphone);
      const source = microphone.stream.getAudioTracks()[0];
      if (!source) throw new Error("Missing synthetic microphone");
      let node: AudioBufferSourceNode | undefined;
      const playback = {
        play(_t: string, _id: string, started?: () => void, ended?: () => void) {
          node = audio.context.createBufferSource();
          node.buffer = buffer;
          node.connect(audio.output);
          node.connect(echo);
          node.onended = () => {
            node = undefined;
            ended?.();
          };
          node.start();
          started?.();
        },
        stop() {
          if (!node) return;
          node.onended = null;
          node.stop();
          node = undefined;
        },
        isPlaying: () => node !== undefined,
      };
      try {
        await audio.resume();
        return await runEchoPass({
          microphone: source,
          playback,
          text: "Echo check.",
          requestedEchoCancellation: false,
          audio: audio.capture,
          quietMs: 500,
          tailMs: 300,
        });
      } finally {
        source.stop();
        audio.close();
      }
    };
    return { echo: await run(0.5), silent: await run(0) };
  });
  for (const [name, result] of Object.entries(shared))
    assert(
      result.referenceDb !== undefined && result.referenceDb > -40,
      `${name}: reference ${result.referenceDb} dBFS`,
    );
  // The simulated echo is the reference at half gain, 6 dB below it before
  // cancellation; capture's echo canceller removes most of it.
  assert(
    shared.echo.playbackDb < shared.echo.referenceDb! - 25,
    `echo ${shared.echo.playbackDb} dBFS vs reference ${shared.echo.referenceDb} dBFS`,
  );
  assert.equal(shared.silent.voicedPlaybackMs, 0, JSON.stringify(shared.silent));
  assert(shared.silent.playbackDb < -60, JSON.stringify(shared.silent));
  console.log(
    `Amarbot shared audio and echo cancellation test passed (reference ${shared.echo.referenceDb!.toFixed(1)} dBFS, echo after cancellation ${shared.echo.playbackDb.toFixed(1)} dBFS, silent mic ${shared.silent.playbackDb.toFixed(1)} dBFS)`,
  );

  const opus = await page.evaluate(async () => {
    const { encodeOggOpus } = await import("/src/ogg-opus.ts");
    const raw = await (
      await fetch("/tests/fixtures/speech.s16le")
    ).arrayBuffer();
    const pcm = new Int16Array(raw);
    const started = performance.now();
    const file = await encodeOggOpus(pcm, 16_000);
    const encodeMs = performance.now() - started;
    const bytes = new Uint8Array(await file.arrayBuffer());
    // Chromium's own Ogg demuxer is the round-trip check.
    const decoded = await new AudioContext().decodeAudioData(
      bytes.slice().buffer,
    );
    // The last page's granule (minus pre-skip) is the stream's duration.
    let last = bytes.length - 4;
    while (
      last > 0 &&
      String.fromCharCode(...bytes.subarray(last, last + 4)) !== "OggS"
    )
      last--;
    const pages = new DataView(bytes.buffer);
    const granuleSeconds =
      (Number(pages.getBigUint64(last + 6, true)) -
        pages.getUint16(28 + 10, true)) /
      48_000;
    return {
      granuleSeconds,
      type: file.type,
      magic: String.fromCharCode(...bytes.subarray(0, 4)),
      head: String.fromCharCode(...bytes.subarray(28, 36)),
      bytes: bytes.length,
      wavBytes: 44 + pcm.length * 2,
      seconds: pcm.length / 16_000,
      decodedSeconds: decoded.duration,
      encodeMs,
    };
  });
  assert.equal(opus.type, "audio/ogg");
  assert.equal(opus.magic, "OggS");
  assert.equal(opus.head, "OpusHead");
  assert(
    opus.bytes * 5 < opus.wavBytes,
    `Opus ${opus.bytes} B vs WAV ${opus.wavBytes} B`,
  );
  assert(
    Math.abs(opus.granuleSeconds - opus.seconds) < 0.05,
    `Ogg duration ${opus.granuleSeconds}s of ${opus.seconds}s`,
  );
  assert(
    Math.abs(opus.decodedSeconds - opus.seconds) < 0.05,
    `decoded ${opus.decodedSeconds}s of ${opus.seconds}s`,
  );
  console.log(
    `Amarbot Opus encoding test passed (${opus.bytes} B vs ${opus.wavBytes} B WAV, ${opus.seconds.toFixed(2)} s, encoded in ${opus.encodeMs.toFixed(0)} ms)`,
  );
} finally {
  await browser.close();
  modules.stop(true);
}
