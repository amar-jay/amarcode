# OpenRouter Worker proxy

Cloudflare Worker with separate configured models for general inference and dictation, and a private OpenRouter token. The proxy enforces the configured model while preserving OpenRouter-compatible endpoints and payloads. JSON request options, transcription uploads, and response streams pass through without SDK-specific translation.

## Configure

Use Bun to install dependencies:

```sh
bun install
cp .dev.vars.example .dev.vars
```

Set your model IDs and OpenRouter token in `.dev.vars` (ignored by Git). Start locally with `bun run dev`.

For production, set `OPENROUTER_MODELS`, `OPENROUTER_TRANSCRIPTION_MODELS`, and `OPENROUTER_SPEECH_MODEL` in `wrangler.jsonc`, then configure secrets and deploy:

```sh
bunx wrangler secret put OPENROUTER_API_KEY
bun run deploy
```

`OPENROUTER_MODELS` is a comma-separated list of the chat models clients may request; the first is the default, used when a request names no model or one not on the list. `OPENROUTER_TRANSCRIPTION_MODELS` does the same for `/audio/transcriptions` and defaults to `openai/whisper-large-v3-turbo`. The proxy removes fallback `models` fields. Chat completions that set neither `reasoning` nor `reasoning_effort` get `reasoning: { "effort": "low" }`, so models do not reason at their own, often high, default. Each inference route requires its corresponding model variable. Never put real secrets in `wrangler.jsonc` or commit `.dev.vars`.

## Clients

Set your client's OpenAI-compatible base URL to `https://<worker-host>/v1` with no proxy authentication. If your SDK requires an API key, use any placeholder such as `unused`. `/api/v1` is also supported for clients expecting an OpenRouter-style base URL.

```sh
curl http://localhost:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

OpenAI-compatible JavaScript client configuration (in your client project):

```js
const client = new OpenAI({
  baseURL: 'https://<worker-host>/v1',
  apiKey: 'unused', // SDK placeholder; the proxy does not require authentication.
});
const result = await client.chat.completions.create({
  model: 'worker-configured-model', // Replaced by the first OPENROUTER_MODELS entry unless listed there.
  messages: [{ role: 'user', content: 'Hello' }],
});
```

## Dictation

Send audio to `/v1/audio/transcriptions` (or `/api/v1/audio/transcriptions`) to use the configured Whisper Turbo model:

```sh
curl http://localhost:8787/v1/audio/transcriptions \
  -F 'model=openai/whisper-large-v3-turbo' \
  -F 'file=@dictation.wav' \
  -F 'language=en'
```

The response contains `text` and upstream usage data. Omit `language` for automatic detection. JSON requests can instead provide `input_audio: { "data": "<base64>", "format": "wav" }` alongside `model`. The proxy forwards transcription parameters and upstream errors unchanged. The proxy uses the requested model if `OPENROUTER_TRANSCRIPTION_MODELS` lists it, or else the first listed model. If that model fails with a network error, 408, 429, or 5xx, the proxy retries the same audio once with `OPENROUTER_TRANSCRIPTION_FALLBACK_MODEL` (`assemblyai/universal-3-6-pro`). The first complete nonempty transcript wins. Both attempts share a 15-second deadline. Immediate client errors such as invalid audio do not trigger a fallback.

## Speech

Send text to `/v1/audio/speech` (or `/api/v1/audio/speech`) to stream speech from `OPENROUTER_SPEECH_MODEL` (`qwen/qwen-audio-3.1-tts-flash`):

```sh
curl http://localhost:8787/v1/audio/speech \
  -H 'Content-Type: application/json' \
  -d '{"input":"Hello from Amarbot.","response_format":"pcm"}' --output speech.pcm
```

The response is a raw audio byte stream as it is generated. Qwen supports `pcm` and `mp3`. `voice` defaults to `OPENROUTER_SPEECH_VOICE` (`longanhuan_v3.1`). Other voices are listed at `GET https://openrouter.ai/api/v1/audio/speech/models/qwen/qwen-audio-3.1-tts-flash`. `output_delivery` is removed, so the proxy always streams bytes.

## Routes and behavior

Both `/v1` and `/api/v1` support:

| Method | Path after prefix |
| --- | --- |
| POST | `/chat/completions` |
| POST | `/completions` |
| POST | `/responses` |
| POST | `/embeddings` |
| POST | `/audio/transcriptions` |
| POST | `/audio/speech` |
| GET | `/models` |
| GET | `/embeddings/models` |
| GET | `/providers` |
| GET | `/models/{author}/{slug}/endpoints` |

The proxy does not require client authentication. Upstream requests use the server’s `OPENROUTER_API_KEY`. Browser OPTIONS preflights are unauthenticated, and CORS permits any origin.

Inference requests accept JSON objects with `Content-Type: application/json`. Transcriptions also accept `multipart/form-data`. For chat and transcription routes, the Worker uses the requested `model` if `OPENROUTER_MODELS` or `OPENROUTER_TRANSCRIPTION_MODELS` lists it, or else the first listed model, and removes `models`. Other fields, including tools, multimodal content, provider options, and streaming options, pass through. The chosen model must support the requested capability. Catalog responses describe OpenRouter’s catalog.

Account, credits, key administration, and unlisted routes are blocked. Only Accept, HTTP-Referer, and X-Title client headers pass upstream, alongside the Worker’s authorization and the appropriate request content type. Upstream JSON errors and SSE bodies pass through unchanged. Network failures and redirects return generic 502 errors. Only transcription is retried, once, on its fallback model. Requests are not cached. No per-user quotas or rate limiting are implemented; any caller who can reach this handler can consume upstream credits.

## Checks

```sh
bun run check
bun run build
bun run cf-typegen
```

`build` performs a Wrangler deployment dry run without publishing.
