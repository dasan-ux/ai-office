// Vercel Function: forward a compact practical-stage payload to Make/n8n.
// SSRF-safe by design: destination comes ONLY from server env
// MAKE_WEBHOOK_URL. A client-supplied URL is rejected, never followed.

const TIMEOUT_MS = 8000;
const AGENTS = ["muse", "gemini", "pickle", "automation"];
const STAGES = ["research", "practical", "execute", "integration", "review"];

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

const str = (v, max) => String(v ?? "").trim().slice(0, max);

export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });

  let body = req.body;
  if (typeof body === "string") {
    if (body.length > 20000) return send(res, 413, { error: "요청이 너무 큽니다" });
    try { body = JSON.parse(body); } catch { return send(res, 400, { error: "JSON 형식이 아닙니다" }); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return send(res, 400, { error: "본문이 없습니다" });
  }
  // Never let the client choose the destination.
  if ("url" in body || "webhookUrl" in body || "webhook_url" in body) {
    return send(res, 400, { error: "목적지 URL은 클라이언트에서 지정할 수 없습니다. 서버 환경변수 MAKE_WEBHOOK_URL만 사용합니다" });
  }

  const goal = str(body.goal, 500);
  if (!goal) return send(res, 400, { error: "goal이 필요합니다" });
  const agent = body.agent === undefined ? "automation" : String(body.agent);
  if (!AGENTS.includes(agent)) return send(res, 400, { error: "agent 값이 올바르지 않습니다" });
  const stage = body.stage === undefined ? "practical" : String(body.stage);
  if (!STAGES.includes(stage)) return send(res, 400, { error: "stage 값이 올바르지 않습니다" });
  const criteria = (Array.isArray(body.criteria) ? body.criteria : [])
    .slice(0, 8).map((c) => str(c, 160)).filter(Boolean);
  const tokenBudget = Number.isFinite(Number(body.tokenBudget))
    ? Math.max(0, Math.min(100000, Math.round(Number(body.tokenBudget)))) : 0;

  const target = process.env.MAKE_WEBHOOK_URL;
  if (!target) {
    return send(res, 501, {
      error: "서버에 MAKE_WEBHOOK_URL 환경변수가 설정되지 않았습니다. Vercel 프로젝트 설정에서 Make/n8n Webhook URL을 등록하세요",
    });
  }
  let parsed;
  try { parsed = new URL(target); } catch {
    return send(res, 500, { error: "MAKE_WEBHOOK_URL 형식이 올바르지 않습니다" });
  }
  if (parsed.protocol !== "https:") {
    return send(res, 500, { error: "MAKE_WEBHOOK_URL은 https 주소여야 합니다" });
  }

  // Compact payload only: brief-sized fields, no history, no secrets.
  const payload = {
    source: "ai-office-v2",
    taskId: str(body.taskId, 80) || null,
    goal,
    criteria,
    agent,
    stage,
    prompt: str(body.prompt, 3000),
    tokenBudget,
    timestamp: new Date().toISOString(),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const upstream = await fetch(parsed.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "manual", // do not chase redirects to unknown hosts
    });
    if (upstream.status < 200 || upstream.status >= 300) {
      return send(res, 502, { error: `Webhook 전송 실패 (상위 HTTP ${upstream.status})`, upstreamStatus: upstream.status });
    }
    return send(res, 200, { ok: true, upstreamStatus: upstream.status });
  } catch (err) {
    if (err?.name === "AbortError") {
      return send(res, 504, { error: `Webhook 응답 시간 초과 (${TIMEOUT_MS / 1000}초)` });
    }
    return send(res, 502, { error: "Webhook 전송 중 오류", detail: String(err?.message ?? err).slice(0, 200) });
  } finally {
    clearTimeout(timer);
  }
}
