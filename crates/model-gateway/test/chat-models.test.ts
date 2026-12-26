import { expect, test } from 'bun:test';
import { handleRequest, type ProxyEnv } from '../src/index';

const env: ProxyEnv = {
	OPENROUTER_API_KEY: 'key',
	OPENROUTER_MODELS: 'deepseek/deepseek-v4.1-flash-1214, upstage/solar-mini-4-5',
	OPENROUTER_TRANSCRIPTION_MODELS: 'openai/whisper-large-v3-turbo',
	OPENROUTER_SPEECH_MODEL: 'qwen/qwen-audio-3.1-tts-flash',
};

async function sentModel(body: Record<string, unknown>, config: ProxyEnv = env) {
	let sent: Record<string, unknown> | undefined;
	const fetcher = (async (_url: string, init: RequestInit) => {
		sent = JSON.parse(String(init.body));
		return Response.json({ ok: true });
	}) as typeof fetch;
	const response = await handleRequest(new Request('https://gateway.test/api/v1/chat/completions', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
	}), config, fetcher);
	return { status: response.status, sent };
}

test('a listed model is used as requested', async () => {
	const { sent } = await sentModel({ model: 'upstage/solar-mini-4-5', models: ['other/model'] });
	expect(sent?.model).toBe('upstage/solar-mini-4-5');
	expect(sent?.models).toBeUndefined();
});

test('an omitted or unlisted model falls back to the first listed', async () => {
	expect((await sentModel({})).sent?.model).toBe('deepseek/deepseek-v4.1-flash-1214');
	expect((await sentModel({ model: 'openai/gpt-6-sol' })).sent?.model).toBe('deepseek/deepseek-v4.1-flash-1214');
});

test('an empty model list is a configuration error', async () => {
	const { status, sent } = await sentModel({}, { ...env, OPENROUTER_MODELS: ' , ' });
	expect(status).toBe(503);
	expect(sent).toBeUndefined();
});

test('transcription uses a listed model and falls back to the first', async () => {
	const config = { ...env, OPENROUTER_TRANSCRIPTION_MODELS: 'openai/whisper-large-v3-turbo,openai/whisper-1' };
	const models: string[] = [];
	const fetcher = (async (_url: string, init: RequestInit) => {
		models.push(String((init.body as FormData).get('model')));
		return Response.json({ text: 'ok' });
	}) as typeof fetch;
	for (const model of ['openai/whisper-1', 'client-choice']) {
		const form = new FormData();
		form.set('file', new File([new Uint8Array([1])], 'speech.wav', { type: 'audio/wav' }));
		form.set('model', model);
		await handleRequest(new Request('https://gateway.test/api/v1/audio/transcriptions', { method: 'POST', body: form }), config, fetcher);
	}
	expect(models).toEqual(['openai/whisper-1', 'openai/whisper-large-v3-turbo']);
});

test('chat requests default to low reasoning unless the client sets it', async () => {
	expect((await sentModel({})).sent?.reasoning).toEqual({ effort: 'low' });
	expect((await sentModel({ reasoning: { enabled: false } })).sent?.reasoning).toEqual({ enabled: false });
	const effort = (await sentModel({ reasoning_effort: 'high' })).sent;
	expect(effort?.reasoning).toBeUndefined();
	expect(effort?.reasoning_effort).toBe('high');
});
