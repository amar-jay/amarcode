import { describe, expect, test } from "bun:test";

import { handleRequest, type Env } from "./index";

const env: Env = {};
const request = (path: string, method = "GET") =>
  new Request(`https://amarbotx.test${path}`, { method });

describe("amarbotx worker", () => {
  test("reports health", async () => {
    const response = await handleRequest(request("/health"), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const body: unknown = await response.json();
    expect(body).toEqual({
      status: "ok",
      service: "amarbotx",
    });
  });

  test("answers HEAD on health without a body", async () => {
    const response = await handleRequest(request("/health", "HEAD"), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  test("rejects other methods on health", async () => {
    const response = await handleRequest(request("/health", "POST"), env);
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });

  test("has no other routes yet", async () => {
    const response = await handleRequest(request("/v1/history"), env);
    expect(response.status).toBe(404);
  });
});
