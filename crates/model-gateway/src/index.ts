export interface ProxyEnv {
	OPENROUTER_MODELS: string;
	OPENROUTER_TRANSCRIPTION_MODELS: string;
	/** Tried once when the transcription model is unavailable. */
	OPENROUTER_TRANSCRIPTION_FALLBACK_MODEL?: string;
	OPENROUTER_SPEECH_MODEL: string;
	/** Voice used when a speech request does not name one. */
	OPENROUTER_SPEECH_VOICE?: string;
	OPENROUTER_API_KEY: string;
}

const inferencePaths = new Set(['/chat/completions', '/completions', '/responses', '/embeddings', '/audio/transcriptions', '/audio/speech']);
const catalogPaths = new Set(['/models', '/embeddings/models', '/providers']);
const responseHeaders = ['content-type', 'retry-after', 'x-request-id', 'x-generation-id', 'openrouter-processing-ms', 'x-transcription-route'];
const corsHeaders = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, HTTP-Referer, X-Title',
	'Access-Control-Expose-Headers': responseHeaders.join(', '),
};

/** Upstream failures another model may not share: overload, outages, timeouts. */
function shouldFallBack(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

/** Copy a request body with a different model; the original stays reusable. */
function withModel(body: string | FormData, model: string): string | FormData {
	if (typeof body === 'string') return JSON.stringify({ ...JSON.parse(body), model });
	const copy = new FormData();
	for (const [name, value] of body) copy.append(name, value);
	copy.set('model', model);
	return copy;
}

function listedModel(models: string | undefined, requested: unknown): string | undefined {
	const allowed = (models ?? '').split(',').map((model) => model.trim()).filter(Boolean);
	return typeof requested === 'string' && allowed.includes(requested.trim()) ? requested.trim() : allowed[0];
}

function error(status: number, message: string, type: string): Response {
	return Response.json({ error: { message, type, code: status } }, {
		status, headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
	});
}

export async function handleRequest(request: Request, env: ProxyEnv, upstreamFetch: typeof fetch = fetch): Promise<Response> {
	const url = new URL(request.url);
	const path = url.pathname.replace(/^\/(?:api\/)?v1(?=\/|$)/, '');
	const hasPrefix = path !== url.pathname;
	const inference = hasPrefix && inferencePaths.has(path);
	const catalog = hasPrefix && (catalogPaths.has(path) || /^\/models\/[^/]+\/[^/]+\/endpoints$/.test(path));
	if (request.method === 'OPTIONS') {
		return inference || catalog
			? new Response(null, { status: 204, headers: corsHeaders })
			: error(404, 'Route not found.', 'invalid_request_error');
	}
	if (typeof env.OPENROUTER_API_KEY !== 'string' || !env.OPENROUTER_API_KEY.trim()) {
		return error(503, 'Proxy configuration is incomplete.', 'configuration_error');
	}

	if (!inference && !catalog) return error(404, 'Route not found.', 'invalid_request_error');
	if (request.method !== (inference ? 'POST' : 'GET')) {
		return error(405, 'Method not allowed.', 'invalid_request_error');
	}

	let body: string | FormData | undefined;
	if (inference) {
		const models = path === '/audio/transcriptions' ? env.OPENROUTER_TRANSCRIPTION_MODELS : env.OPENROUTER_MODELS;
		let model = path === '/audio/speech' ? env.OPENROUTER_SPEECH_MODEL : listedModel(models, undefined);
		if (typeof model !== 'string' || !model.trim()) {
			return error(503, 'Model configuration is incomplete for this route.', 'configuration_error');
		}
		const contentType = request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
		if (path === '/audio/transcriptions' && contentType === 'multipart/form-data') {
			try { body = await request.formData(); }
			catch { return error(400, 'Invalid multipart body.', 'invalid_request_error'); }
			model = listedModel(models, body.get('model')) ?? model;
			body.set('model', model);
			body.delete('models');
		} else {
			if (contentType !== 'application/json') {
				return error(415, path === '/audio/transcriptions'
					? 'Expected application/json or multipart/form-data.'
					: 'Expected application/json.', 'invalid_request_error');
			}
			let payload: unknown;
			try { payload = await request.json(); }
			catch { return error(400, 'Invalid JSON body.', 'invalid_request_error'); }
			if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
				return error(400, 'Expected a JSON object.', 'invalid_request_error');
			}
			const data = payload as Record<string, unknown>;
			if (path !== '/audio/speech') model = listedModel(models, data.model) ?? model;
			data.model = model;
			delete data.models;
			// Without a reasoning setting, models reason at their own (often
			// high) default and burn tokens; clients can still override it.
			if (path === '/chat/completions' && data.reasoning === undefined && data.reasoning_effort === undefined) {
				data.reasoning = { effort: 'low' };
			}
			if (path === '/audio/speech') {
				if (typeof data.input !== 'string' || !data.input.trim()) {
					return error(400, 'Speech input must be non-empty text.', 'invalid_request_error');
				}
				// Stream raw audio bytes; signed-URL delivery is not proxied.
				delete data.output_delivery;
				if (typeof data.voice !== 'string' || !data.voice.trim()) {
					const voice = env.OPENROUTER_SPEECH_VOICE?.trim();
					if (voice) data.voice = voice;
					else delete data.voice;
				}
			}
			body = JSON.stringify(data);
		}
	}
	const headers = new Headers({ Authorization: `Bearer ${env.OPENROUTER_API_KEY}` });
	for (const name of ['Accept', 'HTTP-Referer', 'X-Title']) {
		const value = request.headers.get(name);
		if (value) headers.set(name, value);
	}
	// Fetch generates the multipart boundary when sending FormData.
	if (typeof body === 'string') headers.set('Content-Type', 'application/json');
	const fallbackModel = path === '/audio/transcriptions' ? env.OPENROUTER_TRANSCRIPTION_FALLBACK_MODEL?.trim() : undefined;
	const send = (payload: typeof body, signal = request.signal) => upstreamFetch(`https://openrouter.ai/api/v1${path}${url.search}`, {
		method: request.method, headers, body: payload, signal, redirect: 'manual',
	});
	try {
		const format = path === '/audio/transcriptions' && body
			? (typeof body === 'string' ? JSON.parse(body).response_format : body.get('response_format')) : undefined;
		const upstream = fallbackModel && body && (!format || format === 'json' || format === 'verbose_json')
			? await transcribeWithFallback(request.signal, signal => send(body, signal),
				signal => send(withModel(body!, fallbackModel), signal))
			: await send(body);
		if (upstream.status >= 300 && upstream.status < 400) {
			await upstream.body?.cancel();
			return error(502, 'Unexpected upstream redirect.', 'upstream_error');
		}
		const outgoing = new Headers({ ...corsHeaders, 'Cache-Control': 'no-store' });
		for (const [name, value] of upstream.headers) {
			if (responseHeaders.includes(name.toLowerCase()) || name.toLowerCase().startsWith('x-ratelimit-')) outgoing.set(name, value);
		}
		// Other routes, including speech and chat, stream unchanged.
		return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outgoing });
	} catch {
		return error(502, 'Unable to connect to OpenRouter.', 'upstream_error');
	}
}

export default { fetch: (request: Request, env: ProxyEnv) => handleRequest(request, env) } satisfies ExportedHandler<ProxyEnv>;

// Only a complete transcript wins. Slow headers and stalled response bodies
// share the same deadline. A turn can use at most one secondary request.
export async function transcribeWithFallback(
	signal: AbortSignal, primary: (signal: AbortSignal) => Promise<Response>,
	fallback: (signal: AbortSignal) => Promise<Response>, delay = 2000, deadline = 15000,
): Promise<Response> {
	const controller = new AbortController();
	const started = Date.now();
	let second = false;
	let failures = 0;
	let timer: ReturnType<typeof setTimeout>;
	let limit: ReturnType<typeof setTimeout>;
	let abort: () => void;
	try {
		return await new Promise<Response>(resolve => {
			abort = () => resolve(error(499, 'Transcription cancelled.', 'cancelled'));
			if (signal.aborted) return abort();
			signal.addEventListener('abort', abort, { once: true });
			function launch() {
				if (second || controller.signal.aborted) return;
				second = true;
				void run('fallback', fallback);
			}
			async function run(route: string, fetchAudio: typeof primary) {
				let response: Response;
				let reason = 'network';
				try {
					const raw = await fetchAudio(controller.signal);
					const body = await raw.text();
					response = new Response(body, { status: raw.status, headers: raw.headers });
					response.headers.set('x-transcription-route', route);
					if (raw.ok) {
						reason = 'invalid JSON';
						const data = JSON.parse(body);
						if (typeof data?.text === 'string' && data.text.trim()) return resolve(response);
						reason = 'empty transcript';
					} else {
						reason = 'HTTP';
						if (!second && !shouldFallBack(raw.status)) {
							console.warn('Transcription rejected', { route, status: raw.status });
							return resolve(response);
						}
					}
				} catch {
					response = error(502, 'Transcription provider unavailable.', 'upstream_error');
				}
				if (controller.signal.aborted) return;
				console.warn('Transcription attempt failed', { route, reason, status: response.status, elapsedMs: Date.now()-started });
				if (++failures === 2) return resolve(response);
				launch();
			}
			timer = setTimeout(launch, delay);
			limit = setTimeout(() => resolve(error(504, 'Transcription timed out.', 'timeout')), deadline);
			void run('primary', primary);
		});
	} finally {
		clearTimeout(timer!);
		clearTimeout(limit!);
		signal.removeEventListener('abort', abort!);
		controller.abort();
	}
}
