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

  const result = await page.evaluate(async () => {
    const { connectVoiceConversation } = await import("/src/index.ts");
    const audio = new AudioContext();
    const raw = await (await fetch("/tests/fixtures/speech.s16le")).arrayBuffer();
    const pcm = new Int16Array(raw);
    const speechBuffer = audio.createBuffer(1, pcm.length, 16_000);
    const channel = speechBuffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i]! / 32768;

    const microphone = audio.createMediaStreamDestination();
    const speech = audio.createBufferSource();
    speech.buffer = speechBuffer;
    speech.loop = true;
    const level = audio.createGain();
    speech.connect(level).connect(microphone);
    level.gain.value = 0;
    speech.start();

    const server = new RTCPeerConnection();
    const incoming = audio.createAnalyser();
    const silentMonitor = audio.createGain();
    silentMonitor.gain.value = 0;
    incoming.connect(silentMonitor).connect(audio.destination);
    const events: {
      type: string;
      phase?: string;
      turnId?: string;
      targetId?: string;
    }[] = [];
    const audioSink = new Audio();
    audioSink.muted = true;
    let playbackError: unknown;
    server.ontrack = ({ track }) => {
      const stream = new MediaStream([track]);
      audioSink.srcObject = stream;
      void audioSink.play().catch((error: unknown) => {
        playbackError = error;
      });
      audio.createMediaStreamSource(stream).connect(incoming);
    };
    let control: RTCDataChannel | undefined;
    server.ondatachannel = ({ channel: dc }) => {
      control = dc;
      dc.onmessage = ({ data }) => events.push(JSON.parse(data));
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (input !== "/offer") return originalFetch(input, init);
      await server.setRemoteDescription(JSON.parse(String(init?.body)));
      const answer = await server.createAnswer();
      await server.setLocalDescription(answer);
      if (server.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
          function changed() {
            if (server.iceGatheringState !== "complete") return;
            server.removeEventListener("icegatheringstatechange", changed);
            resolve();
          }
          server.addEventListener("icegatheringstatechange", changed);
          changed();
        });
      }
      return Response.json(server.localDescription);
    };

    const samples = new Float32Array(incoming.fftSize);
    function signalLevel() {
      incoming.getFloatTimeDomainData(samples);
      return Math.sqrt(
        samples.reduce((sum, sample) => sum + sample * sample, 0) /
          samples.length,
      );
    }
    function setLevel(value: number) {
      level.gain.setValueAtTime(value, audio.currentTime);
    }
    const nap = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    async function until(predicate: () => boolean, label: string) {
      const deadline = performance.now() + 5000;
      while (!predicate() && performance.now() < deadline) await nap(20);
      if (!predicate()) throw new Error(`Timed out waiting for ${label}`);
    }

    const source = microphone.stream.getAudioTracks()[0];
    if (!source) throw new Error("Failed to create a synthetic microphone");
    const abort = new AbortController();
    let playing = false;
    const spoken: string[] = [];
    function play(text: string) {
      playing = true;
      spoken.push(text);
    }
    try {
      await audio.resume();
      const conversation = await connectVoiceConversation({
        offerUrl: "/offer",
        microphone: source,
        handsFree: { bargeIn: true },
        signal: abort.signal,
        playback: {
          play,
          enqueue: play,
          stop: () => {
            playing = false;
          },
          isPlaying: () => playing,
        },
      });
      await conversation.setHandsFreeEnabled(true);
      await nap(200);
      const idleEvents = events.length;

      setLevel(1);
      await until(
        () => events.some((event) => event.phase === "started"),
        "hands-free speech start",
      );
      try {
        await until(
          () => signalLevel() > 0.01,
          "audio RTP at the receiving peer",
        );
      } catch (error) {
        const stats = [...(await server.getStats()).values()].filter(
          (report) => report.type === "inbound-rtp",
        );
        throw new Error(
          `${error}. Audio sink: ${String(playbackError)}. Receiver stats: ${JSON.stringify(stats)}`,
        );
      }
      const first = events.find((event) => event.phase === "started")?.turnId;

      conversation.setMicrophoneMuted(true);
      await until(
        () =>
          events.some(
            (event) => event.type === "interrupt" && event.targetId === first,
          ),
        "mute interrupt",
      );
      await until(() => signalLevel() < 0.002, "silence at the receiving peer");
      await nap(300);
      const startsWhileMuted = events.filter(
        (event) => event.phase === "started",
      ).length;
      const mutedLevel = signalLevel();

      conversation.setMicrophoneMuted(false);
      await until(
        () => events.filter((event) => event.phase === "started").length === 2,
        "a new turn after unmuting",
      );
      const second = events
        .filter((event) => event.phase === "started")
        .at(-1)?.turnId;
      await nap(300);
      setLevel(0);
      await until(
        () =>
          events.some(
            (event) => event.phase === "ended" && event.turnId === second,
          ),
        "silence ending the second turn",
      );
      if (!control || !second)
        throw new Error("Reply channel or turn is missing");
      function sendReply(text: string) {
        control?.send(
          JSON.stringify({
            type: "turn",
            turnId: second,
            phase: "reply_delta",
            elapsedMs: 1,
            text,
          }),
        );
      }
      sendReply("I am still working on your request.");
      await until(() => playing, "reply entering playback");
      const beforeBargeIn = events.length;
      setLevel(1);
      await until(
        () =>
          !playing &&
          events.filter((event) => event.phase === "started").length === 3,
        "speech interrupting playback and opening a third turn",
      );
      sendReply("This superseded reply must stay silent.");
      await nap(300);
      const bargeIn = events.slice(beforeBargeIn);

      setLevel(0);
      await conversation.setHandsFreeEnabled(false);
      await until(() => signalLevel() < 0.002, "silence before push-to-talk");
      const starts = () =>
        events.filter((event) => event.phase === "started").length;
      const beforeManual = starts();
      setLevel(1);
      await nap(250);
      if (starts() !== beforeManual || signalLevel() > 0.002) {
        throw new Error("Microphone audio escaped before push-to-talk started");
      }
      const manual = conversation.startSpeaking();
      await until(
        () =>
          events.some(
            (event) => event.phase === "started" && event.turnId === manual,
          ) && signalLevel() > 0.01,
        "push-to-talk start and audio at the receiving peer",
      );
      await nap(350);
      conversation.finishSpeaking();
      await until(
        () =>
          events.some(
            (event) => event.phase === "ended" && event.turnId === manual,
          ) && signalLevel() < 0.002,
        "push-to-talk end and silence at the receiving peer",
      );
      return {
        idleEvents,
        startsWhileMuted,
        mutedLevel,
        first,
        second,
        bargeIn,
        spoken,
      };
    } finally {
      abort.abort();
      source.stop();
      server.close();
      audioSink.pause();
      audioSink.srcObject = null;
      speech.stop();
      await audio.close();
      globalThis.fetch = originalFetch;
    }
  });

  assert.equal(result.idleEvents, 0);
  assert.equal(result.startsWhileMuted, 1);
  assert(result.mutedLevel < 0.002);
  assert(result.first && result.second && result.first !== result.second);
  assert.equal(result.bargeIn[0]?.phase, "started");
  assert.notEqual(result.bargeIn[0]?.turnId, result.second);
  assert(!result.bargeIn.some((event) => event.type === "interrupt"));
  assert.deepEqual(result.spoken, ["I am still working on your request."]);
  console.log("Amarbot browser audio, barge-in, and push-to-talk test passed");

  const recorded = await page.evaluate(async () => {
    const { connectRecordingConversation } = await import("/src/index.ts");
    const audio = new AudioContext();
    const raw = await (await fetch("/tests/fixtures/speech.s16le")).arrayBuffer();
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
    const conversation = await connectRecordingConversation({
      microphone: source,
      voiceActivity: { bargeIn: true },
      onTurn: (event) => events.push(event),
      playback: {
        play(text) {
          playing = true;
          spoken.push(text);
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
          cancelled === 1 &&
          events.filter(({ phase }) => phase === "listening").length === 2,
      );
      conversation.close();
      return { uploads, cancelled, spoken, playing };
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
  assert.equal(recorded.cancelled, 1);
  assert.deepEqual(recorded.spoken, ["Here is the reply."]);
  assert.equal(recorded.playing, false);
  console.log("Amarbot recording transport and barge-in test passed");
} finally {
  await browser.close();
  modules.stop(true);
}
