import {
  classifyTask, buildHandoffPrompt, buildReviewPrompt, planPipeline,
  buildGitHubIssueBrief, checkBudget, canDeltaRound, TIERS, AGENTS, LIMITS,
} from "./lib/router.js";

const LS_KEY = "ai_office_v2_tasks";
const $ = (id) => document.getElementById(id);
let tasks = load();
let activeId = tasks[0]?.id ?? null;

function load() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) ?? []; } catch { return []; }
}
function save() { localStorage.setItem(LS_KEY, JSON.stringify(tasks)); }
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2800);
}
async function copy(text, label) {
  try { await navigator.clipboard.writeText(text); toast(`${label} 복사 완료`); }
  catch { toast("복사 실패 — 직접 선택해 복사하세요"); }
}

function formInput() {
  return {
    goal: $("goal").value,
    criteria: $("criteria").value,
    context: $("context").value,
    files: $("files").value,
    flags: {
      deep: $("flagDeep").checked, highRisk: $("flagHighRisk").checked, reviewOnly: $("flagReview").checked,
      // Only pass when checked, so keyword detection still works otherwise.
      ...($("flagResearch").checked ? { research: true } : {}),
      ...($("flagPractical").checked ? { practical: true } : {}),
    },
  };
}

function previewRoute() {
  const input = formInput();
  if (!input.goal.trim()) {
    $("routePreview").textContent = "목표를 입력하면 라우팅 판정을 미리 보여줍니다. (AI 호출 없음)";
    return;
  }
  const r = classifyTask(input);
  const plan = planPipeline(input);
  $("routePreview").textContent =
    `티어: ${TIERS[r.tier].label}${r.model ? ` (${r.model})` : ""}\n` +
    `실행자: ${AGENTS[r.agent].label}${r.reviewer ? ` · 최종 검수: ${AGENTS[r.reviewer].label}` : ""}\n` +
    `위험도: ${r.risk} · 토큰 예산: ${plan.totalTokenBudget || "0 (AI 없음)"} · 브리프 추정 입력: ~${r.estimatedInputTokens} 토큰\n` +
    `파이프라인 (${plan.stages.length}단계): ${plan.stages.map((s) => `${s.label} [${s.tokenShare}%]`).join(" → ")}\n` +
    `판정 근거: ${plan.reasons.join(" / ")}`;
}
["goal", "criteria", "context", "files", "flagDeep", "flagHighRisk", "flagReview", "flagResearch", "flagPractical"]
  .forEach((id) => $(id).addEventListener("input", previewRoute));

$("createBtn").addEventListener("click", () => {
  const input = formInput();
  if (!input.goal.trim()) return toast("목표를 입력하세요");
  const r = classifyTask(input);
  const plan = planPipeline(input);
  const task = {
    id: "t_" + Date.now(),
    goal: r.brief.goal,
    criteria: r.brief.criteria,
    tier: r.tier, agent: r.agent, reviewer: r.reviewer, risk: r.risk,
    pipeline: { stages: plan.stages, totalTokenBudget: plan.totalTokenBudget, collapsed: plan.collapsed },
    grounding: plan.needsResearch,
    status: "queued", rounds: 0,
    tokenBudget: plan.totalTokenBudget, tokensUsed: 0,
    brief: r.brief, result: "", diffSummary: "", testResult: "",
    checks: r.brief.criteria.map(() => false),
    coordPrompt: "", createdAt: Date.now(),
  };
  tasks.unshift(task);
  activeId = task.id;
  save(); render();
  // Clear the form so context/flags from this task cannot silently
  // escalate the NEXT task (e.g. a leftover "심화 추론" check on mobile).
  ["goal", "criteria", "context", "files"].forEach((id) => { $(id).value = ""; });
  ["flagDeep", "flagHighRisk", "flagReview", "flagResearch", "flagPractical"]
    .forEach((id) => { $(id).checked = false; });
  previewRoute();
  toast("작업 생성 — 라우팅 판정 완료 (AI 토큰 0)");
});

function active() { return tasks.find((t) => t.id === activeId); }

function render() {
  $("taskList").innerHTML = tasks.length ? tasks.map((t) => `
    <button class="task-item ${t.id === activeId ? "active" : ""}" data-id="${t.id}">
      <span class="goal">${esc(t.goal)}</span>
      <span class="pill ${t.status}">${t.status}</span>
      <span class="meta">${esc(TIERS[t.tier].label)} · ${esc(AGENTS[t.agent].label)} · 토큰 ${t.tokensUsed}/${t.tokenBudget || 0}</span>
    </button>`).join("") : `<p class="muted">아직 작업이 없습니다.</p>`;
  document.querySelectorAll(".task-item").forEach((el) =>
    el.addEventListener("click", () => { activeId = el.dataset.id; render(); }));
  renderDetail();
}

function renderDetail() {
  const t = active();
  const box = $("taskDetail");
  if (!t) { box.innerHTML = `<p class="muted">작업을 선택하세요.</p>`; return; }
  const budget = checkBudget(t);
  const pct = t.tokenBudget ? Math.min(100, Math.round(budget.ratio * 100)) : 0;
  const handoff = t.coordPrompt || buildHandoffPrompt(t);
  const reviewPrompt = buildReviewPrompt(t);
  // Older saved tasks have no pipeline: plan one on the fly (AI 호출 없음).
  if (!t.pipeline) {
    const plan = planPipeline({ goal: t.goal, criteria: t.criteria, context: t.brief?.contextSummary ?? "", files: t.brief?.files ?? [] });
    t.pipeline = { stages: plan.stages, totalTokenBudget: plan.totalTokenBudget, collapsed: plan.collapsed };
    t.grounding = plan.needsResearch;
  }
  const stages = t.pipeline.stages;
  const hasResearch = stages.some((s) => s.id === "research");
  const hasPractical = stages.some((s) => s.id === "practical");
  const issueBrief = buildGitHubIssueBrief(t);
  const pipelineHtml = `
    <h2>파이프라인 (${stages.length}단계${t.pipeline.collapsed ? " · 단순 작업이라 축소됨" : ""})</h2>
    <div class="pipeline">
      ${stages.map((s, i) => `
        <div class="stage">
          <span class="stage-no">${i + 1}</span>
          <span class="stage-body">
            <strong>${esc(s.label)}</strong>
            <span class="meta">${esc(AGENTS[s.agent]?.label ?? s.agent)} · ${esc(TIERS[s.tier].label)}${s.grounding ? " · 검색 그라운딩" : ""}</span>
            <span class="meta">${esc(s.reason ?? "")}</span>
          </span>
          <span class="stage-budget">${s.tokenShare}%<br /><span class="meta">${s.tokenBudget} 토큰</span></span>
        </div>`).join("")}
    </div>`;

  box.innerHTML = `
    <h3>${esc(t.goal)}</h3>
    <div class="kv">상태: ${t.status} · 티어: ${esc(TIERS[t.tier].label)} · 실행자: ${esc(AGENTS[t.agent].label)}${t.reviewer ? ` · 최종 검수: ${esc(AGENTS[t.reviewer].label)}` : ""}
위험도: ${t.risk} · Delta 라운드: ${t.rounds}/${LIMITS.maxDeltaRounds}</div>
    <div class="meta">토큰 사용 ${t.tokensUsed} / 예산 ${t.tokenBudget || 0}${budget.warning ? " ⚠️ 예산 80% 초과" : ""}${budget.exceeded ? " 🛑 예산 초과 — 추가 호출 중단 권장" : ""}</div>
    <div class="meter"><div class="${budget.exceeded ? "over" : budget.warning ? "warn" : ""}" style="width:${pct}%"></div></div>
    ${pipelineHtml}
    ${hasResearch ? `<label class="check"><input type="checkbox" id="groundingToggle" ${t.grounding ? "checked" : ""} /> 🔎 리서치 단계에서 Google Search Grounding 사용 (검색 쿼리당 추가 비용)</label>` : ""}

    <div class="actions">
      <button id="coordBtn" ${t.tier === "rule-only" || !t.pipeline.totalTokenBudget || budget.exceeded ? "disabled" : ""}>⚡ 코디네이터 호출 (브리프만 전송)</button>
      ${hasResearch ? `<button id="researchBtn" ${budget.exceeded ? "disabled" : ""}>🔎 리서치 호출${t.grounding ? " (그라운딩)" : ""}</button>` : ""}
      ${hasPractical ? `<button id="webhookBtn">🚀 Webhook 전송 (Make/n8n)</button>` : ""}
      <button id="copyHandoff">📋 핸드오프 프롬프트 복사</button>
      <button id="copyIssue">🐙 GitHub Issue 브리프 복사 (뮤즈 핸드오프)</button>
      ${AGENTS[t.agent].url ? `<a href="${AGENTS[t.agent].url}" target="_blank" rel="noopener">${esc(AGENTS[t.agent].label)} 열기 ↗</a>` : ""}
    </div>
    <pre class="prompt">${esc(handoff)}</pre>
    <details>
      <summary>🐙 GitHub Issue 브리프 미리보기 (공유 작업 큐 = 진짜 루프)</summary>
      <pre class="prompt">${esc(issueBrief)}</pre>
    </details>

    <label>실행 결과 붙여넣기 (요약 권장)
      <textarea id="resultInput" rows="4" placeholder="결과 전체가 아니라 변경 요약 + 검증 결과만">${esc(t.result)}</textarea>
    </label>
    <label>변경(diff) 요약
      <textarea id="diffInput" rows="2" placeholder="예: auth.js 세션 만료 처리 수정, 테스트 3개 추가">${esc(t.diffSummary)}</textarea>
    </label>
    <div class="actions"><button id="saveResult">결과 저장 → 검증 단계로</button></div>

    <h2>결정적 검증 체크리스트</h2>
    ${t.criteria.length ? t.criteria.map((c, i) => `
      <label class="check"><input type="checkbox" class="critCheck" data-i="${i}" ${t.checks[i] ? "checked" : ""} /> ${esc(c)}</label>`).join("")
      : `<p class="muted">완료기준이 없습니다. 다음 작업부터 기준을 적으면 검증이 쉬워져요.</p>`}
    <label>테스트 명령 결과 붙여넣기 (선택)
      <textarea id="testInput" rows="2" placeholder="예: node --test → 12 pass, 0 fail">${esc(t.testResult)}</textarea>
    </label>

    <div class="actions">
      <button id="copyReview">🔍 검수 프롬프트 복사 (기준+요약만, 토큰 0)</button>
      ${t.reviewer ? `<a href="${AGENTS[t.reviewer].url}" target="_blank" rel="noopener">${esc(AGENTS[t.reviewer].label)} 열기 ↗</a>` : ""}
      <button id="deltaBtn" ${canDeltaRound(t) ? "" : "disabled"}>↩️ Delta 수정 라운드 (${t.rounds}/${LIMITS.maxDeltaRounds})</button>
      <button id="doneBtn">✅ 완료 처리</button>
      <button id="failBtn">실패 처리</button>
      <button id="delBtn">삭제</button>
    </div>
    ${canDeltaRound(t) ? "" : `<p class="muted">Delta 라운드 상한(${LIMITS.maxDeltaRounds}회)에 도달했습니다. 더 돌리지 말고 목표/기준을 다시 정의하세요. 이게 토큰 폭주를 막는 장치예요.</p>`}
    <pre class="prompt">${esc(reviewPrompt)}</pre>`;

  $("coordBtn")?.addEventListener("click", () => coordinate());
  $("researchBtn")?.addEventListener("click", () => coordinate("research"));
  $("webhookBtn")?.addEventListener("click", sendWebhook);
  $("groundingToggle")?.addEventListener("change", (e) => { t.grounding = e.target.checked; save(); render(); });
  $("copyHandoff").addEventListener("click", () => copy(handoff, "핸드오프 프롬프트"));
  $("copyIssue").addEventListener("click", () => copy(issueBrief, "GitHub Issue 브리프"));
  $("copyReview").addEventListener("click", () => { syncInputs(t); copy(buildReviewPrompt(t), "검수 프롬프트"); });
  $("saveResult").addEventListener("click", () => {
    syncInputs(t);
    t.status = "verifying"; save(); render(); toast("결과 저장 — 체크리스트로 검증하세요");
  });
  document.querySelectorAll(".critCheck").forEach((el) => el.addEventListener("change", () => {
    t.checks[Number(el.dataset.i)] = el.checked; save();
  }));
  $("deltaBtn").addEventListener("click", () => {
    if (!canDeltaRound(t)) return toast("Delta 상한 도달");
    syncInputs(t); t.rounds += 1; t.status = "running"; save(); render();
    toast(`Delta 라운드 ${t.rounds}/${LIMITS.maxDeltaRounds} 시작`);
  });
  $("doneBtn").addEventListener("click", () => {
    syncInputs(t);
    if (t.criteria.length && !t.checks.every(Boolean)) return toast("완료기준 체크가 끝나지 않았습니다");
    t.status = "done"; save(); render(); toast("완료 🎉");
  });
  $("failBtn").addEventListener("click", () => { t.status = "failed"; save(); render(); });
  $("delBtn").addEventListener("click", () => {
    tasks = tasks.filter((x) => x.id !== t.id);
    activeId = tasks[0]?.id ?? null; save(); render();
  });
}

function syncInputs(t) {
  t.result = $("resultInput")?.value ?? t.result;
  t.diffSummary = $("diffInput")?.value ?? t.diffSummary;
  t.testResult = $("testInput")?.value ?? t.testResult;
  save();
}

async function coordinate(stage = null) {
  const t = active();
  if (!t) return;
  const btn = stage === "research" ? $("researchBtn") : $("coordBtn");
  if (btn) { btn.disabled = true; btn.textContent = "호출 중…"; }
  try {
    // Send ONLY the compact brief. Never history, never results.
    // Grounding flag is sent only for the research stage (server enforces too).
    const r = await fetch("/api/coordinate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        goal: t.brief.goal, criteria: t.brief.criteria,
        context: t.brief.contextSummary, files: t.brief.files,
        flags: { deep: t.tier === "pro", highRisk: t.risk === "high" },
        ...(stage ? { stage, grounding: stage === "research" && Boolean(t.grounding) } : {}),
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    t.coordPrompt = data.result.prompt;
    if (data.result.acceptanceCriteria?.length && !t.criteria.length) {
      t.criteria = data.result.acceptanceCriteria;
      t.checks = t.criteria.map(() => false);
      t.brief.criteria = t.criteria;
    }
    t.tokensUsed += data.usage?.totalTokenCount ?? 0;
    t.status = "running";
    save(); render();
    toast(`${stage === "research" ? "리서치" : "코디네이터"} 완료${data.grounded ? " (검색 근거 포함)" : ""} — 사용 토큰 ${data.usage?.totalTokenCount ?? 0}`);
  } catch (err) {
    toast(`코디네이터 오류: ${err.message} (로컬 템플릿 프롬프트를 쓰세요)`);
    render();
  }
}

async function sendWebhook() {
  const t = active();
  if (!t) return;
  const btn = $("webhookBtn");
  if (btn) { btn.disabled = true; btn.textContent = "전송 중…"; }
  try {
    // Destination URL is server-env only; client sends compact payload only.
    const r = await fetch("/api/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: t.id,
        goal: t.brief.goal,
        criteria: t.brief.criteria,
        agent: "automation",
        stage: "practical",
        prompt: t.coordPrompt || buildHandoffPrompt(t),
        tokenBudget: t.tokenBudget,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    toast(`Webhook 전송 완료 (상위 HTTP ${data.upstreamStatus}) — AI 토큰 0`);
  } catch (err) {
    toast(`Webhook 오류: ${err.message}`);
  } finally {
    render();
  }
}

previewRoute();
render();
