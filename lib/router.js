// Deterministic routing + token-saving helpers.
// Pure functions, no AI calls, no I/O. Usable from browser and Vercel Functions.

export const TIERS = {
  "rule-only": { model: null, maxOutputTokens: 0, tokenBudget: 0, label: "규칙 기반 (AI 호출 없음)" },
  "flash-lite": { model: "gemini-2.5-flash-lite", maxOutputTokens: 512, tokenBudget: 2000, label: "Flash-Lite (저가)" },
  flash: { model: "gemini-2.5-flash", maxOutputTokens: 1024, tokenBudget: 5000, label: "Flash (일반)" },
  pro: { model: "gemini-2.5-pro", maxOutputTokens: 2048, tokenBudget: 12000, label: "Pro (심화)" },
};

export const AGENTS = {
  muse: { label: "뮤즈 (오퍼레이터/실행)", url: "https://muse.ai" },
  gemini: { label: "Gemini (심화 추론)", url: "https://gemini.google.com" },
  pickle: { label: "피클 (고위험 최종 검수)", url: "https://pickle.ai" },
  automation: { label: "자동화 Webhook (Make/n8n)", url: null },
};

export const LIMITS = {
  goal: 500,
  contextSummary: 600,
  criterion: 160,
  maxCriteria: 8,
  maxFiles: 10,
  fileName: 200,
  resultSummary: 800,
  maxDeltaRounds: 2,
};

const HIGH_RISK = ["결제", "보안", "인증", "삭제", "마이그레이션", "프로덕션", "운영 배포", "개인정보", "payment", "security", "auth", "delete", "migration", "production", "credential", "secret"];
const DEEP = ["아키텍처", "설계", "디버깅", "원인 분석", "대규모 리팩토링", "성능 병목", "architecture", "debug", "root cause", "refactor"];
const CODE = ["코드", "구현", "버그", "기능", "api", "테스트", "배포", "code", "implement", "bug", "feature", "test", "deploy"];
const RULE_ONLY = ["체크리스트", "템플릿", "상태 확인", "목록 정리", "checklist", "template", "status check"];
const REVIEW = ["검수", "리뷰", "검증해", "review", "verify", "audit"];
const RESEARCH = ["최신", "조사", "리서치", "검색해", "뉴스", "시세", "가격 비교", "트렌드", "정책 변경", "법령", "규정 확인", "경쟁사", "시장 동향", "research", "latest", "news", "trend", "market price"];
const PRACTICAL = ["메일 보내", "이메일 발송", "메일 발송", "일정 등록", "캘린더 등록", "예약해", "주문해", "슬랙 전송", "슬랙에 보내", "알림 보내", "시트에 기록", "스프레드시트에 기록", "노션에 기록", "기록해줘", "폼 제출", "webhook", "웹훅", "make로", "zapier", "n8n", "외부 전송", "발송해"];
const DELIVERABLE = [...CODE, "보고서", "문서 작성", "기획서", "제안서", "만들어줘", "작성해줘", "개발", "앱", "웹사이트", "report", "document", "build", "create"];

const hasAny = (text, words) => words.some((w) => text.includes(w));

export function truncate(text, max) {
  const s = String(text ?? "").trim();
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
}

/** Compact brief: the ONLY thing ever sent to a model. Never full history. */
export function buildBrief({ goal = "", criteria = [], context = "", files = [] } = {}) {
  const cleanCriteria = (Array.isArray(criteria) ? criteria : String(criteria).split("\n"))
    .map((c) => truncate(c, LIMITS.criterion))
    .filter(Boolean)
    .slice(0, LIMITS.maxCriteria);
  const cleanFiles = (Array.isArray(files) ? files : String(files).split(/[\n,]/))
    .map((f) => truncate(f, LIMITS.fileName))
    .filter(Boolean)
    .slice(0, LIMITS.maxFiles);
  return {
    goal: truncate(goal, LIMITS.goal),
    criteria: cleanCriteria,
    contextSummary: truncate(context, LIMITS.contextSummary),
    files: cleanFiles,
  };
}

/** Rough token estimate for budgeting only (Korean/English mix). */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 2.5);
}

export function classifyTask(input = {}) {
  const brief = buildBrief(input);
  const flags = input.flags ?? {};
  // Route on the GOAL, not the context. Context often merely mentions a
  // topic ("설계 회의 결과를 시트에 기록") and must not escalate a simple
  // recording task to Pro. Explicit flags still win.
  const goalText = brief.goal.toLowerCase();
  const reasons = [];

  const highRisk = Boolean(flags.highRisk) || hasAny(goalText, HIGH_RISK);
  const deep = Boolean(flags.deep) || hasAny(goalText, DEEP);
  const isCode = hasAny(goalText, CODE);
  const isReview = Boolean(flags.reviewOnly) || hasAny(goalText, REVIEW);
  const needsResearch = flags.research !== undefined ? Boolean(flags.research) : hasAny(goalText, RESEARCH);
  const needsPractical = flags.practical !== undefined ? Boolean(flags.practical) : hasAny(goalText, PRACTICAL);
  // A pure external action (record/send/register) with no deliverable,
  // research, code or review is deterministic: Webhook only, AI tokens 0.
  const practicalOnly = needsPractical && !needsResearch && !isCode && !isReview
    && !hasAny(goalText, DELIVERABLE) && !Boolean(flags.deep);
  const ruleOnly = Boolean(flags.ruleOnly) || practicalOnly
    || (hasAny(goalText, RULE_ONLY) && !isCode && !deep);
  const long = brief.goal.length + brief.contextSummary.length > 900;

  let tier;
  if (ruleOnly) { tier = "rule-only"; reasons.push(practicalOnly ? "단순 외부 실행(Webhook)만 필요, AI 호출 없음" : "규칙/템플릿으로 처리 가능"); }
  else if (deep) { tier = "pro"; reasons.push("심화 추론 키워드"); }
  // Long context alone is a compression problem, not a Pro problem.
  else if (isCode || long || brief.goal.length > 200) { tier = "flash"; reasons.push(isCode ? "코드 작업" : "긴 맥락은 Flash로 압축 처리"); }
  else { tier = "flash-lite"; reasons.push("단순 작업, 저가 모델로 충분"); }

  // Exactly ONE executing agent. Pickle is never a default executor.
  let agent = "muse";
  if (practicalOnly) { agent = "automation"; reasons.push("Webhook 자동화 → AI 토큰 0"); }
  else if (isReview && highRisk) { agent = "pickle"; reasons.push("고위험 검수 → 피클"); }
  else if (deep) { agent = "gemini"; reasons.push("심화 설계/디버깅 → Gemini"); }
  else reasons.push("기본 실행자 → 뮤즈");

  const reviewer = highRisk && agent !== "pickle" ? "pickle" : null;
  if (reviewer) reasons.push("고위험 → 피클 최종 검수 예약");

  const cfg = TIERS[tier];
  return {
    tier,
    model: cfg.model,
    maxOutputTokens: cfg.maxOutputTokens,
    tokenBudget: cfg.tokenBudget,
    agent,
    reviewer,
    risk: highRisk ? "high" : isCode ? "medium" : "low",
    difficulty: tier === "pro" ? "deep" : tier === "flash" ? "medium" : "simple",
    reasons,
    brief,
    estimatedInputTokens: estimateTokens(JSON.stringify(brief)),
  };
}

export function checkBudget(task, additionalTokens = 0) {
  const budget = Number(task?.tokenBudget ?? 0);
  const used = Number(task?.tokensUsed ?? 0) + additionalTokens;
  if (budget <= 0) return { ok: true, remaining: Infinity, ratio: 0, warning: false, exceeded: false };
  const ratio = used / budget;
  return { ok: used <= budget, remaining: Math.max(0, budget - used), ratio, warning: ratio >= 0.8 && ratio < 1, exceeded: used > budget };
}

export function canDeltaRound(task) {
  return Number(task?.rounds ?? 0) < LIMITS.maxDeltaRounds;
}

/** Local template handoff prompt. Zero AI tokens. */
export function buildHandoffPrompt(task) {
  const b = task.brief ?? buildBrief(task);
  const lines = [
    `[작업] ${b.goal}`,
    b.criteria.length ? `[완료기준]\n${b.criteria.map((c) => `- ${c}`).join("\n")}` : "",
    b.contextSummary ? `[맥락 요약] ${b.contextSummary}` : "",
    b.files.length ? `[관련 파일] ${b.files.join(", ")}` : "",
    "[규칙] 완료기준 범위만 작업하고, 결과는 변경 요약 + 검증 결과만 짧게 보고해줘. 전체 코드/대화 재전송 금지.",
  ];
  return lines.filter(Boolean).join("\n\n");
}

/** Review prompt: ONLY criteria + result/diff summary. Zero AI tokens to build. */
export function buildReviewPrompt(task) {
  const b = task.brief ?? buildBrief(task);
  const summary = truncate(task.diffSummary || task.result || "", LIMITS.resultSummary);
  return [
    "[검수 요청] 아래 완료기준 대비 결과만 검수해줘. 부족한 부분만 Delta로 지적하고, 잘된 부분은 다시 쓰지 마.",
    b.criteria.length ? `[완료기준]\n${b.criteria.map((c) => `- ${c}`).join("\n")}` : "[완료기준] (없음)",
    `[결과/변경 요약]\n${summary || "(요약 없음)"}`,
    `[Delta 라운드] ${task.rounds ?? 0}/${LIMITS.maxDeltaRounds}`,
  ].join("\n\n");
}

export const TASK_STATUSES = ["queued", "running", "verifying", "review", "done", "failed"];

/* ---------- v2.1 pipeline planner ----------
   Hybrid B+C: only stages the task actually needs. A simple task collapses
   to ONE stage. Research (Gemini + Search Grounding) runs only when fresh /
   external info is needed, practical (Make/n8n webhook) only when an external
   action is needed, coding/integration only when a deliverable is needed.
   Never "one Gemini playing three roles" by default. */

const TIER_ORDER = ["rule-only", "flash-lite", "flash", "pro"];

export function planPipeline(input = {}) {
  const route = classifyTask(input);
  const flags = input.flags ?? {};
  const text = route.brief.goal.toLowerCase();
  const reasons = [];

  const needsResearch = flags.research !== undefined ? Boolean(flags.research) : hasAny(text, RESEARCH);
  const needsPractical = flags.practical !== undefined ? Boolean(flags.practical) : hasAny(text, PRACTICAL);
  let needsExecute;
  if (flags.execute !== undefined || flags.coding !== undefined) {
    needsExecute = Boolean(flags.execute ?? flags.coding);
  } else if (!needsResearch && !needsPractical) {
    needsExecute = true; // plain task: exactly one execute stage
  } else {
    // Research/practical alone can be the whole task. Add execute only when
    // a code/deliverable outcome is also asked for, or deep/review work.
    needsExecute = hasAny(text, DELIVERABLE) || route.difficulty === "deep" || route.agent === "pickle";
  }
  if (needsResearch) reasons.push("최신/외부 정보 필요 → 리서치 단계");
  if (needsPractical) reasons.push("외부 실행 필요 → Webhook 단계");
  if (needsExecute) reasons.push("산출물/코드 필요 → 실행 단계");
  if (!needsResearch && !needsPractical) reasons.push("단순 작업 → 1단계로 축소");

  const stages = [];
  if (needsResearch) {
    stages.push({
      id: "research", label: "리서치 (Google Search Grounding)",
      agent: "gemini", tier: route.tier === "pro" ? "flash" : "flash-lite",
      grounding: true, weight: 30,
      reason: "최신 정보는 검색 근거와 함께, 저가 모델로",
    });
  }
  if (needsPractical) {
    stages.push({
      id: "practical", label: "실무 실행 (Make/n8n Webhook)",
      agent: "automation", tier: "rule-only", grounding: false, weight: 0,
      reason: "결정적 외부 실행이라 AI 토큰 0",
    });
  }
  if (needsExecute) {
    stages.push({
      id: route.difficulty === "deep" ? "integration" : "execute",
      label: route.difficulty === "deep" ? "심화 코딩/통합" : "실행",
      agent: route.agent, tier: route.tier, grounding: false, weight: 70,
      reason: route.reasons.join(" / "),
    });
  }
  if (route.reviewer && needsExecute && route.agent !== "pickle") {
    stages.push({
      id: "review", label: "고위험 최종 검수", agent: "pickle",
      tier: "flash-lite", grounding: false, weight: 20,
      reason: "고위험 작업만 피클 독립 검수",
    });
  }
  if (!stages.length) {
    stages.push({
      id: "execute", label: "실행", agent: route.agent, tier: route.tier,
      grounding: false, weight: 70, reason: "기본 실행 단계",
    });
  }

  // Total budget follows the highest AI tier actually used (0 if none).
  const aiStages = stages.filter((s) => s.tier !== "rule-only");
  const topTier = aiStages.length
    ? aiStages.map((s) => s.tier).sort((a, b) => TIER_ORDER.indexOf(b) - TIER_ORDER.indexOf(a))[0]
    : "rule-only";
  const totalTokenBudget = TIERS[topTier].tokenBudget;

  // Token shares: normalized weights, sum exactly 100 when budget > 0.
  const weightSum = stages.reduce((a, s) => a + s.weight, 0);
  let assigned = 0;
  stages.forEach((s, i) => {
    if (!totalTokenBudget || !weightSum) s.tokenShare = 0;
    else if (i === stages.length - 1) s.tokenShare = 100 - assigned;
    else { s.tokenShare = Math.round((s.weight / weightSum) * 100); assigned += s.tokenShare; }
    s.tokenBudget = Math.round((totalTokenBudget * s.tokenShare) / 100);
    delete s.weight;
  });

  return {
    stages,
    totalTokenBudget,
    collapsed: stages.length === 1,
    needsResearch, needsPractical, needsExecute,
    route, reasons,
  };
}

/** GitHub Issue brief: the real Muse handoff channel (shared task queue).
    Copy-ready Markdown. Zero AI tokens to build. */
export function buildGitHubIssueBrief(task = {}) {
  const b = task.brief ?? buildBrief(task);
  const plan = task.pipeline ?? null;
  const agent = task.agent ?? plan?.route?.agent ?? "muse";
  const budget = task.tokenBudget ?? plan?.totalTokenBudget ?? 0;
  const lines = [
    `## 목표`,
    b.goal || "(목표 없음)",
    "",
    `## 완료기준`,
    ...(b.criteria.length ? b.criteria.map((c) => `- [ ] ${c}`) : ["- [ ] (기준을 적어주세요)"]),
    "",
    `## 담당/예산`,
    `- 담당: ${AGENTS[agent]?.label ?? agent}`,
    `- 토큰 예산: ${budget || "0 (AI 호출 없음)"}`,
    `- Delta 라운드 상한: ${LIMITS.maxDeltaRounds}회`,
  ];
  if (plan?.stages?.length) {
    lines.push("", "## 파이프라인 (필요한 단계만)");
    for (const s of plan.stages) {
      lines.push(`- ${s.label} — ${AGENTS[s.agent]?.label ?? s.agent} · ${TIERS[s.tier].label} · 예산 ${s.tokenShare}% (${s.tokenBudget} 토큰)${s.grounding ? " · 검색 그라운딩" : ""}`);
    }
  }
  if (b.contextSummary) lines.push("", "## 맥락 요약", b.contextSummary);
  if (b.files.length) lines.push("", "## 관련 파일", ...b.files.map((f) => `- \`${f}\``));
  lines.push(
    "",
    "## 보고 규칙",
    "완료기준 범위만 작업하고, 결과는 변경 요약 + 검증(테스트) 결과만 짧게 보고해주세요. 전체 대화/코드 재전송 금지.",
  );
  return lines.join("\n");
}
