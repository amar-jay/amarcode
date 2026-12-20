# Amarbot

Amarbot is a UI-independent voice client for Amarcode Desktop and the web app. It captures microphone audio locally with an `AudioWorklet` and TEN VAD WebAssembly speech detection, trims silence, encodes turns (WAV, or Ogg/Opus via WebCodecs when transcribing directly to the gateway), and plays streamed spoken replies.

## Voice in Amarcode

With an Amarcode daemon running, start the desktop development app from the repository root:

```sh
bun run app:dev
```

Every client—local desktop, remote desktop, and web—uses the same recording and daemon RPC voice path:

- Microphone capture runs in an `AudioWorklet` downsampled to 16 kHz mono PCM, gated locally by the vendored TEN VAD WebAssembly model (`vendor/ten-vad`) so turns without detected speech are never uploaded.
- Recorded turns trim leading and trailing silence to the detected speech plus a 300 ms margin before encoding.
- On local connections, audio is sent to the daemon's `transcribe_audio` RPC. On remote connections, the client fetches `transcription_hints` ahead of time, sends Ogg/Opus (or WAV fallback) directly to Amarcode's transcription gateway, and sends only the transcript to the daemon, falling back to daemon audio upload if the gateway is unreachable.
- Spoken replies stream from Amarcode's gateway (`/v1/audio/speech`, `qwen/qwen-audio-3.1-tts-flash`) as 24 kHz PCM through `createStreamingSpeechPlayback`, falling back to browser `SpeechSynthesis` or, on Linux desktop webviews without speech synthesis, local `ffmpeg` (`flite` `slt` voice) via `amarbot_synthesize`.

Open **Amarbot** from the sidebar, choose a workspace and an available agent, and select **Start voice**. Use **Talk** and **Send recording** for manual turns, or enable **Hands-free** after connecting. **Mute microphone** discards an unfinished recording and blocks new speech input while replies can continue. **Silence reply** clears voice playback while the agent continues in the chat. **End voice** releases the microphone.

## Voice regression checks

```sh
bun test crates/amarbot/tests
bun run --cwd crates/application test src/lib/amarbot-browser-turn.test.ts src/lib/amarbot-direct-transcription.test.ts
cargo test -p amarcode-daemon --lib service::voice_intent::tests
```

With Playwright Chromium installed, `bun run --cwd crates/amarbot test:browser` exercises the actual browser `AudioWorklet`, TEN VAD WebAssembly model, WAV recording, and WebCodecs Ogg/Opus encoding paths using synthesized speech audio.