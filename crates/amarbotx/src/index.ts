/**
 * Amarbot's history and memory service. Only the health route exists for
 * now; history and memory routes and their storage come next.
 */
/** Bindings; storage is added with the first history and memory routes. */
export type Env = Record<string, never>;

function json(
  value: unknown,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("x-content-type-options", "nosniff");
  return Response.json(value, { status, headers });
}

export async function handleRequest(
  request: Request,
  _env: Env,
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "method not allowed" }, 405, { allow: "GET, HEAD" });
    }
    return request.method === "HEAD"
      ? new Response(null, { status: 200 })
      : json({ status: "ok", service: "amarbotx" });
  }

  return json({ error: "not found" }, 404);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
