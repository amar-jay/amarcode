import { expect, test } from 'bun:test';
import { handleRequest, type ProxyEnv } from '../src/index';

const env: ProxyEnv = {
	OPENROUTER_API_KEY: 'key',
	OPENROUTER_MODELS: 'chat/model',
	OPENROUTER_TRANSCRIPTION_MODELS: 'openai/whisper-large-v3-turbo',
	OPENROUTER_TRANSCRIPTION_FALLBACK_MODEL: 'assemblyai/universal-3-6-pro',
	OPENROUTER_SPEECH_MODEL: 'qwen/qwen-audio-3.1-tts-flash',
};

function upload() {
	const form = new FormData();
	form.set('file', new File([new Uint8Array([1, 2, 3])], 'dictation.webm', { type: 'audio/webm' }));
	form.set('model', 'client-choice');
	form.set('language', 'en');
	return new Request('https://gateway.test/api/v1/audio/transcriptions', { method: 'POST', body: form });
}

function recorder(...outcomes: (Response | Error)[]) {
	const calls: { model: string; file: string; language: string }[] = [];
	const fetcher = (async (_url: string, init: RequestInit) => {
		const form = init.body as FormData;
		const file = form.get('file') as File;
		calls.push({ model: String(form.get('model')), file: `${file.name}:${(await file.arrayBuffer()).byteLength}`, language: String(form.get('language')) });
		const outcome = outcomes.shift()!;
		if (outcome instanceof Error) throw outcome;
		return outcome;
	}) as typeof fetch;
	return { calls, fetcher };
}

test('retries the same audio on AssemblyAI when Whisper is unavailable', async () => {
	const { calls, fetcher } = recorder(
		Response.json({ error: { message: 'No endpoints found' } }, { status: 503 }),
		Response.json({ text: 'hello' }),
	);
	const response = await handleRequest(upload(), env, fetcher);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ text: 'hello' });
	expect(calls).toEqual([
		{ model: 'openai/whisper-large-v3-turbo', file: 'dictation.webm:3', language: 'en' },
		{ model: 'assemblyai/universal-3-6-pro', file: 'dictation.webm:3', language: 'en' },
	]);
});

test('falls back after a network failure', async () => {
	const { calls, fetcher } = recorder(new TypeError('network down'), Response.json({ text: 'hi' }));
	const response = await handleRequest(upload(), env, fetcher);
	expect(response.status).toBe(200);
	expect(calls.map((call) => call.model)).toEqual(['openai/whisper-large-v3-turbo', 'assemblyai/universal-3-6-pro']);
});

test('returns client errors without spending a fallback request', async () => {
	const { calls, fetcher } = recorder(Response.json({ error: { message: 'Invalid audio' } }, { status: 400 }));
	const response = await handleRequest(upload(), env, fetcher);
	expect(response.status).toBe(400);
	expect(calls).toHaveLength(1);
});

test('does not retry other routes', async () => {
	let calls = 0;
	const fetcher = (async () => (calls++, new Response('busy', { status: 503 }))) as unknown as typeof fetch;
	const request = new Request('https://gateway.test/v1/audio/speech', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: 'Hi' }),
	});
	expect((await handleRequest(request, env, fetcher)).status).toBe(503);
	expect(calls).toBe(1);
});

import { transcribeWithFallback } from '../src/index';

test('a stalled body loses to a complete fallback transcript', async () => {
	let aborted = false;
	const response = await transcribeWithFallback(new AbortController().signal, async signal => {
		signal.addEventListener('abort', () => { aborted = true; });
		return new Response(new ReadableStream());
	}, async () => Response.json({ text: 'recovered' }), 5, 500);
	expect(await response.json()).toEqual({ text: 'recovered' });
	expect(aborted).toBe(true);
});

test('a failed secondary cannot beat a later valid primary', async () => {
	const result = await transcribeWithFallback(new AbortController().signal, async () => {
		await Bun.sleep(20);
		return Response.json({ text: 'primary' });
	}, async () => Response.json({text: ''}), 1, 500);
	expect(await result.json()).toEqual({ text: 'primary' });
});

test('limits stalled transcription to two requests and one deadline', async () => {
	let calls = 0;
	const stall = () => { calls++; return new Promise<Response>(() => {}); };
	expect((await transcribeWithFallback(new AbortController().signal, stall, stall, 1, 25)).status).toBe(504);
	expect(calls).toBe(2);
});
