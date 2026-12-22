import { test } from "node:test";
import assert from "node:assert/strict";
import coordinate from "../api/coordinate.js";
import webhook from "../api/webhook.js";

function mockRes() {
  return {
    statusCode: null, headers: {}, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    end(s) { this.body = JSON.parse(s); },
  };
}
const req = (body) => ({ method: "POST", body });

function mockGeminiFetch(capture) {
  return async (url, opts) => {
    capture.url = url;
    capture.body = JSON.parse(opts.body);
    capture.headers = opts.headers;
    return {
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          summary: "요약", nextAgent: "muse", prompt: "지시",
          acceptanceCriteria: ["기준"], risks: [],
        }) }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
      }),
    };
  };
}

test("coordinate: grounding only on research stage with flag", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  const originalFetch = globalThis.fetch;
  try {
    let capture = {};
    globalThis.fetch = mockGeminiFetch(capture);
    let res = mockRes();
    await coordinate(req({ goal: "최신 뉴스 조사해줘", stage: "research", grounding: true }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.grounded, true);
    assert.deepEqual(capture.body.tools, [{ google_search: {} }]);
    assert.ok(capture.body.generationConfig.maxOutputTokens > 0);
    assert.equal(capture.body.generationConfig.responseMimeType, "application/json");
    assert.equal(capture.headers["x-goog-api-key"], "test-key");
    assert.ok(!capture.url.includes("test-key"));

    // Same flag on a non-research stage must NOT enable grounding.
    capture = {};
    globalThis.fetch = mockGeminiFetch(capture);
    res = mockRes();
    await coordinate(req({ goal: "코드 구현해줘", stage: "execute", grounding: true }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.grounded, false);
    assert.equal(capture.body.tools, undefined);

    // Research stage without opt-in flag: no grounding either.
    capture = {};
    globalThis.fetch = mockGeminiFetch(capture);
    res = mockRes();
    await coordinate(req({ goal: "최신 뉴스 조사해줘", stage: "research" }), res);
    assert.equal(res.body.grounded, false);
    assert.equal(capture.body.tools, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.GEMINI_API_KEY;
  }
});

test("coordinate: invalid stage rejected", async () => {
  const res = mockRes();
  await coordinate(req({ goal: "뭔가", stage: "bogus" }), res);
  assert.equal(res.statusCode, 400);
});

test("webhook: missing env -> 501 with setup guidance", async () => {
  delete process.env.MAKE_WEBHOOK_URL;
  const res = mockRes();
  await webhook(req({ goal: "슬랙 전송" }), res);
  assert.equal(res.statusCode, 501);
  assert.ok(res.body.error.includes("MAKE_WEBHOOK_URL"));
});

test("webhook: client-supplied URL rejected (SSRF-safe)", async () => {
  process.env.MAKE_WEBHOOK_URL = "https://hook.example.com/abc";
  try {
    const res = mockRes();
    await webhook(req({ goal: "전송", url: "https://evil.example.com/" }), res);
    assert.equal(res.statusCode, 400);
  } finally { delete process.env.MAKE_WEBHOOK_URL; }
});

test("webhook: forwards compact payload to env URL only", async () => {
  process.env.MAKE_WEBHOOK_URL = "https://hook.example.com/abc";
  const originalFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, opts) => {
    seen = { url, body: JSON.parse(opts.body), redirect: opts.redirect };
    return { status: 200 };
  };
  try {
    const res = mockRes();
    await webhook(req({
      taskId: "t_1", goal: "완료 알림", criteria: ["전송됨"],
      prompt: "x".repeat(5000), tokenBudget: 2000,
    }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(seen.url, "https://hook.example.com/abc");
    assert.equal(seen.body.source, "ai-office-v2");
    assert.equal(seen.body.stage, "practical");
    assert.ok(seen.body.prompt.length <= 3000);
    assert.equal(seen.redirect, "manual");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.MAKE_WEBHOOK_URL;
  }
});

test("webhook: validation and method checks", async () => {
  let res = mockRes();
  await webhook({ method: "GET", body: {} }, res);
  assert.equal(res.statusCode, 405);
  res = mockRes();
  await webhook(req({}), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await webhook(req({ goal: "x", agent: "bogus" }), res);
  assert.equal(res.statusCode, 400);
});
