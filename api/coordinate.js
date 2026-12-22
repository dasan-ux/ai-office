// Vercel Function: the only place GEMINI_API_KEY exists.
// Key comes from server env, sent via x-goog-api-key header, never in URL/browser.
import { buildHandoffPrompt, planPipeline, TIERS } from "../lib/router.js";

const SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    nextAgent: { type: "STRING", enum: ["muse", "gemini", "pickle"] },
    prompt: { type: "STRING" },
    acceptanceCriteria: { type: "ARRAY", items: { type: "STRING" } },
    risks: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["summary", "nextAgent", "prompt", "acceptanceCriteria", "risks"],
};

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

async function callGemini(model, apiKey, brief, maxOutputTokens, { grounded = false } = {}) {
  const prompt = [
    grounded
      ? "너는 AI 오피스 리서치 담당이다. Google 검색 근거로 최신 사실을 확인하고, summary에 핵심 사실과 출처 URL을 짧게 넣어라. 추측 금지. 한국어로 간결하게."
      : "너는 AI 오피스 코디네이터다. 아래 압축 브리프만 보고, 실행자 한 명에게 줄 짧은 지시만 만들어라.",
    "전체 히스토리는 없다. 추측으로 맥락을 지어내지 마라. 한국어로 간결하게.",
    JSON.stringify(brief),
  ].join("\n");
  const requestBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens,
      responseMimeType: "application/json",
      responseSchema: SCHEMA,
    },
  };
  // Search Grounding costs extra per query: research stage only, opt-in only.
  if (grounded) requestBody.tools = [{ google_search: {} }];
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(requestBody),
    },
  );
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

function parseResult(data, fallbackAgent) {
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  const parsed = JSON.parse(text); // throws on malformed -> caller handles
  const str = (v, max) => String(v ?? "").slice(0, max);
  const arr = (v) => (Array.isArray(v) ? v.slice(0, 8).map((x) => str(x, 200)) : []);
  return {
    summary: str(parsed.summary, 600),
    nextAgent: ["muse", "gemini", "pickle"].includes(parsed.nextAgent) ? parsed.nextAgent : fallbackAgent,
    prompt: str(parsed.prompt, 3000),
    acceptanceCriteria: arr(parsed.acceptanceCriteria),
    risks: arr(parsed.risks),
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });

  let body = req.body;
  if (typeof body === "string") {
    if (body.length > 20000) return send(res, 413, { error: "요청이 너무 큽니다" });
    try { body = JSON.parse(body); } catch { return send(res, 400, { error: "JSON 형식이 아닙니다" }); }
  }
  if (!body || typeof body !== "object") return send(res, 400, { error: "본문이 없습니다" });

  const goal = String(body.goal ?? "").trim();
  if (!goal) return send(res, 400, { error: "goal이 필요합니다" });
  if (goal.length > 2000 || String(body.context ?? "").length > 5000) {
    return send(res, 413, { error: "입력이 너무 깁니다. 맥락은 요약해서 보내세요" });
  }

  const stage = body.stage === undefined ? null : String(body.stage);
  if (stage !== null && !["research", "practical", "execute", "integration", "review"].includes(stage)) {
    return send(res, 400, { error: "stage 값이 올바르지 않습니다" });
  }
  // Grounding is opt-in AND research-stage only. Any other stage ignores it.
  const grounded = stage === "research" && (body.grounding === true || body.flags?.grounding === true);

  const pipeline = planPipeline(body);
  let route = pipeline.route;
  if (grounded) {
    // Research runs on the research stage's tier, never rule-only/pro by accident.
    const researchStage = pipeline.stages.find((s) => s.id === "research");
    const tier = researchStage?.tier ?? "flash-lite";
    route = { ...route, tier, model: TIERS[tier].model, maxOutputTokens: TIERS[tier].maxOutputTokens, agent: "gemini" };
  }

  // Rule-only tier: zero AI tokens, local template.
  if (route.tier === "rule-only") {
    return send(res, 200, {
      route, pipeline, grounded: false,
      result: {
        summary: "규칙 기반 처리: AI 호출 없이 로컬 템플릿으로 지시를 만들었습니다.",
        nextAgent: route.agent,
        prompt: buildHandoffPrompt({ brief: route.brief }),
        acceptanceCriteria: route.brief.criteria,
        risks: [],
      },
      usage: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return send(res, 500, { error: "서버에 GEMINI_API_KEY 환경변수가 설정되지 않았습니다" });

  try {
    let { status, data } = await callGemini(route.model, apiKey, route.brief, route.maxOutputTokens, { grounded });
    let modelUsed = route.model;

    // At most ONE fallback, only when the model itself is gone (404).
    if (status === 404 && route.model !== TIERS["flash-lite"].model) {
      modelUsed = TIERS["flash-lite"].model;
      ({ status, data } = await callGemini(modelUsed, apiKey, route.brief, TIERS["flash-lite"].maxOutputTokens, { grounded }));
    }
    if (status < 200 || status >= 300) {
      return send(res, 502, { error: `Gemini 호출 실패 (HTTP ${status})`, detail: data?.error?.message ?? "" });
    }

    let result;
    try {
      result = parseResult(data, route.agent);
    } catch {
      return send(res, 502, { error: "Gemini 응답이 구조화 JSON이 아닙니다" });
    }

    const u = data.usageMetadata ?? {};
    return send(res, 200, {
      route: { ...route, model: modelUsed },
      pipeline, grounded,
      result,
      usage: {
        promptTokenCount: u.promptTokenCount ?? 0,
        candidatesTokenCount: u.candidatesTokenCount ?? 0,
        totalTokenCount: u.totalTokenCount ?? 0,
      },
    });
  } catch (err) {
    return send(res, 502, { error: "Gemini 호출 중 오류", detail: String(err?.message ?? err).slice(0, 300) });
  }
}
