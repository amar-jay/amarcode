# Amarbot

Amarbot is a UI-independent voice client for Amarcode Desktop and the web app. It captures microphone audio locally with an `AudioWorklet` and TEN VAD WebAssembly speech detection, trims silence, encodes turns (WAV, or Ogg/Opus via WebCodecs when transcribing directly to the gateway), and plays streamed spoken replies.

## Voice in Amarcode

With an Amarcode daemon running, start the desktop development app from the repository root:

```sh
bun run app:dev
```

Every client—local desktop, remote desktop, and web—uses the same recording and daemon RPC voice path:

- Microphone capture runs in an `AudioWorklet` downsampled to 16 kHz mono PCM, gated locally by the vendored TEN VAD WebAssembly model (`vendor/ten-vad`) so turns without detected speech are never uploaded.
- Capture and all Web Audio playback (streamed speech, the flite fallback, and recovery cues and ambience) share one `AudioContext` from `createVoiceAudio`. Playback passes through its output node, which capture also receives as a second worklet input, so each 16 kHz microphone frame comes with the playback from the same render quanta: the reference echo cancellation needs. Browser `SpeechSynthesis` cannot be routed this way.
- Recorded turns trim leading and trailing silence to the detected speech plus a 300 ms margin before encoding.
- On local connections, audio is sent to the daemon's `transcribe_audio` RPC. On remote connections, the client fetches `transcription_hints` ahead of time, sends Ogg/Opus (or WAV fallback) directly to Amarcode's transcription gateway, and sends only the transcript to the daemon, falling back to daemon audio upload if the gateway is unreachable.
- Spoken replies stream from Amarcode's gateway (`/v1/audio/speech`, `qwen/qwen-audio-3.1-tts-flash`) as 24 kHz PCM through `createStreamingSpeechPlayback`, falling back to browser `SpeechSynthesis` or, on Linux desktop webviews without speech synthesis, local `ffmpeg` (`flite` `slt` voice) via `amarbot_synthesize`.

Open **Amarbot** from the sidebar, choose a workspace and an available agent, and select **Start voice**. Use **Talk** and **Send recording** for manual turns, or enable **Hands-free** after connecting. While a reply plays, and for 400 ms after it, hands-free speech can interrupt it only once Amarbot's echo canceller has measured the reply's echo as under control (see below); until then, and for engines it cannot see such as browser speech synthesis, speech is ignored and **Silence reply**, **Stop voice turn**, or push to talk interrupts. **Mute microphone** discards an unfinished recording and blocks new speech input while replies can continue. **Silence reply** clears voice playback while the agent continues in the chat. **End voice** releases the microphone.

## Echo cancellation

The browser's reported echo cancellation is not trusted: WebKitGTK 2.52 reports it on while removing none of Amarbot's playback. Amarbot cancels its own echo in capture, using the playback reference from the shared audio context (`src/echo-canceller.ts`):

1. GCC-PHAT measures the echo delay (`src/echo-delay.ts`): output plus input latency and the speaker-to-microphone path, tens of ms wired and a few hundred over Bluetooth.
2. A TypeScript port of speexdsp's MDF echo canceller (`src/speex-mdf.ts`, BSD, Jean-Marc Valin) removes the linear echo behind that delay.
3. A spectral post-filter removes what is left, including echo a linear filter cannot model, such as a clipping microphone. It scales with the echo it measures, so headphones pass through untouched, and adds comfort noise so the background stays steady.
4. The canceller reports echo as under control once, over two seconds of playback, its output stays within a few dB of the noise floor. Hands-free barge-in (`bargeIn: "auto"`) requires that longer-term measurement and also checks whether the latest audio follows the playback. A changed echo delay resets the longer-term measurement while the filter adapts. Frames of an open turn do not count unless their band energies follow the playback's, so a user talking over a reply does not switch it off but a turn opened by echo does.

Speech detection and uploaded recordings both use the cancelled signal. The desktop and web app remember the measured delay per microphone and speaker pair in local storage (`amarbot.echo.v1`) and start from it next time; control is always measured live.

Known limits: echo that appears abruptly, as when headphones are unplugged mid-reply, can open one turn before it is measured; that barge-in pauses the reply. Heavily clipped echo is not removed well enough, so on such a device barge-in stays off.

## Echo check

In development builds (`bun run app:dev`), **Settings → AmarBot → Echo check** measures whether Amarbot's own speech reaches the microphone on this device. It plays a phrase through streamed gateway speech (and browser speech synthesis where available) while recording through Amarbot's capture path, once with `echoCancellation` requested on and once off. For each pass it reports what the track says it applied, how far playback rose above the quiet lead-in, how much playback TEN VAD scored as speech, and how many hands-free turns the echo would have started, using both the playback and the normal thresholds. **Copy results** copies the full report as JSON. Measurement only, for deciding echo cancellation work; it changes no voice behaviour and is not shown in release builds (`src/echo-check.ts`).

## Voice regression checks

```sh
bun test crates/amarbot/tests  # includes synthetic-room echo cancellation tests
bun run --cwd crates/application test src/lib/amarbot-browser-turn.test.ts src/lib/amarbot-direct-transcription.test.ts src/lib/amarbot-echo-check.test.ts src/lib/amarbot-echo-memory.test.ts
cargo test -p amarcode-daemon --lib service::voice_intent::tests
```

With Playwright Chromium installed, `bun run --cwd crates/amarbot test:browser` exercises the actual browser `AudioWorklet`, TEN VAD WebAssembly model, WAV recording, and WebCodecs Ogg/Opus encoding paths using synthesized speech audio.