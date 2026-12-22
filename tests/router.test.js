import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyTask, buildBrief, buildReviewPrompt, buildHandoffPrompt,
  checkBudget, canDeltaRound, planPipeline, buildGitHubIssueBrief, TIERS, LIMITS,
} from "../lib/router.js";

test("simple task -> flash-lite, muse executes", () => {
  const r = classifyTask({ goal: "회의 메모 한 줄 요약해줘" });
  assert.equal(r.tier, "flash-lite");
  assert.equal(r.agent, "muse");
  assert.equal(r.reviewer, null);
});

test("code task -> flash tier", () => {
  const r = classifyTask({ goal: "로그인 기능 구현하고 테스트 추가해줘" });
  assert.equal(r.tier, "flash");
  assert.equal(r.agent, "muse");
});

test("deep architecture -> pro tier, gemini executes", () => {
  const r = classifyTask({ goal: "전체 아키텍처 설계와 성능 병목 원인 분석" });
  assert.equal(r.tier, "pro");
  assert.equal(r.agent, "gemini");
  assert.equal(r.maxOutputTokens, TIERS.pro.maxOutputTokens);
});

test("explicit deep flag -> pro", () => {
  assert.equal(classifyTask({ goal: "이거 봐줘", flags: { deep: true } }).tier, "pro");
});

test("rule-only task costs zero tokens", () => {
  const r = classifyTask({ goal: "배포 전 체크리스트 템플릿 만들어줘" });
  // 배포 is a code keyword, so rule-only must not win over code work
  assert.notEqual(r.tier, "rule-only");
  const r2 = classifyTask({ goal: "상태 확인 체크리스트" });
  assert.equal(r2.tier, "rule-only");
  assert.equal(r2.model, null);
  assert.equal(r2.tokenBudget, 0);
  assert.equal(r2.maxOutputTokens, 0);
});

test("high-risk review -> pickle, high-risk execution -> pickle reviewer only", () => {
  const review = classifyTask({ goal: "결제 보안 검수해줘", flags: { reviewOnly: true } });
  assert.equal(review.agent, "pickle");
  assert.equal(review.risk, "high");

  const exec = classifyTask({ goal: "결제 기능 구현해줘" });
  assert.equal(exec.agent, "muse");
  assert.equal(exec.reviewer, "pickle");
});

test("pickle is never the default executor", () => {
  for (const goal of ["요약해줘", "코드 고쳐줘", "설계해줘", "삭제 기능 구현"]) {
    assert.notEqual(classifyTask({ goal }).agent, "pickle", goal);
  }
});

test("brief truncates context, goal, criteria, files", () => {
  const b = buildBrief({
    goal: "가".repeat(1000),
    context: "나".repeat(2000),
    criteria: Array.from({ length: 20 }, () => "다".repeat(300)),
    files: Array.from({ length: 20 }, (_, i) => `f${i}.js`),
  });
  assert.ok(b.goal.length <= LIMITS.goal);
  assert.ok(b.contextSummary.length <= LIMITS.contextSummary);
  assert.equal(b.criteria.length, LIMITS.maxCriteria);
  assert.ok(b.criteria.every((c) => c.length <= LIMITS.criterion));
  assert.equal(b.files.length, LIMITS.maxFiles);
});

test("budget caps: warning at 80%, exceeded over 100%", () => {
  const task = { tokenBudget: 1000, tokensUsed: 500 };
  assert.equal(checkBudget(task).warning, false);
  assert.equal(checkBudget(task, 300).warning, true);
  assert.equal(checkBudget(task, 600).exceeded, true);
  assert.equal(checkBudget({ tokenBudget: 0, tokensUsed: 999 }).ok, true);
});

test("delta rounds hard-stop at 2", () => {
  assert.equal(canDeltaRound({ rounds: 0 }), true);
  assert.equal(canDeltaRound({ rounds: 1 }), true);
  assert.equal(canDeltaRound({ rounds: 2 }), false);
  assert.equal(canDeltaRound({ rounds: 5 }), false);
});

test("review prompt contains only criteria + summary, capped", () => {
  const task = {
    brief: buildBrief({ goal: "목표", criteria: ["테스트 통과"], context: "긴 맥락 ".repeat(100) }),
    diffSummary: "변경 ".repeat(500),
    rounds: 1,
  };
  const p = buildReviewPrompt(task);
  assert.ok(p.includes("테스트 통과"));
  assert.ok(!p.includes("긴 맥락"));
  assert.ok(p.length < 1400);
});

test("handoff prompt is compact and includes criteria", () => {
  const task = { brief: buildBrief({ goal: "버그 수정", criteria: ["재현 안 됨"], files: ["a.js"] }) };
  const p = buildHandoffPrompt(task);
  assert.ok(p.includes("버그 수정") && p.includes("재현 안 됨") && p.includes("a.js"));
});

test("tier budgets increase with tier and output caps are set", () => {
  assert.ok(TIERS["flash-lite"].tokenBudget < TIERS.flash.tokenBudget);
  assert.ok(TIERS.flash.tokenBudget < TIERS.pro.tokenBudget);
  assert.ok(TIERS["flash-lite"].maxOutputTokens <= 512);
});

/* ---------- v2.1 pipeline planner ---------- */

test("pipeline: simple task collapses to 1 stage", () => {
  const p = planPipeline({ goal: "회의 메모 한 줄 요약해줘" });
  assert.equal(p.stages.length, 1);
  assert.equal(p.collapsed, true);
  assert.equal(p.stages[0].id, "execute");
  assert.equal(p.stages[0].tokenShare, 100);
});

test("pipeline: research task includes grounding stage, no forced execute", () => {
  const p = planPipeline({ goal: "최신 AI 정책 변경 조사해줘" });
  const research = p.stages.find((s) => s.id === "research");
  assert.ok(research, "research stage exists");
  assert.equal(research.grounding, true);
  assert.equal(research.agent, "gemini");
  assert.equal(p.stages.length, 1);
});

test("pipeline: research + deliverable = research then execute", () => {
  const p = planPipeline({ goal: "최신 시장 트렌드 조사해서 보고서 작성해줘" });
  assert.deepEqual(p.stages.map((s) => s.id), ["research", "execute"]);
});

test("pipeline: practical task includes webhook stage with zero token share", () => {
  const p = planPipeline({ goal: "완료되면 슬랙 전송해줘" });
  const practical = p.stages.find((s) => s.id === "practical");
  assert.ok(practical, "practical stage exists");
  assert.equal(practical.agent, "automation");
  assert.equal(practical.tier, "rule-only");
  assert.equal(practical.tokenShare, 0);
  assert.equal(p.totalTokenBudget, 0);
});

test("pipeline: practical + code keeps both, webhook still free", () => {
  const p = planPipeline({ goal: "배포 기능 구현하고 끝나면 메일 보내줘" });
  assert.deepEqual(p.stages.map((s) => s.id), ["practical", "execute"]);
  assert.equal(p.stages[0].tokenBudget, 0);
  assert.ok(p.totalTokenBudget > 0);
});

test("pipeline: budget shares sum to <=100% across shapes", () => {
  const goals = [
    "요약해줘",
    "최신 뉴스 조사해서 보고서 작성하고 슬랙 전송해줘",
    "결제 보안 기능 구현해줘",
    "전체 아키텍처 설계",
    "상태 확인 체크리스트",
    "메일 보내줘",
  ];
  for (const goal of goals) {
    const p = planPipeline({ goal });
    const sum = p.stages.reduce((a, s) => a + s.tokenShare, 0);
    assert.ok(sum <= 100, `${goal}: share sum ${sum}`);
    if (p.totalTokenBudget > 0) assert.equal(sum, 100, goal);
    const budgetSum = p.stages.reduce((a, s) => a + s.tokenBudget, 0);
    assert.ok(budgetSum <= p.totalTokenBudget + p.stages.length, `${goal}: budget sum`);
  }
});

test("pipeline: high-risk code adds pickle review stage only", () => {
  const p = planPipeline({ goal: "결제 기능 구현해줘" });
  assert.deepEqual(p.stages.map((s) => s.id), ["execute", "review"]);
  assert.equal(p.stages[1].agent, "pickle");
});

test("pipeline: explicit flags can force/suppress stages", () => {
  const forced = planPipeline({ goal: "요약해줘", flags: { research: true } });
  assert.ok(forced.stages.some((s) => s.id === "research"));
  const suppressed = planPipeline({ goal: "최신 뉴스 조사해줘", flags: { research: false } });
  assert.ok(!suppressed.stages.some((s) => s.id === "research"));
});

test("github issue brief carries goal, criteria, budget, agent, pipeline", () => {
  const plan = planPipeline({ goal: "최신 트렌드 조사해서 보고서 작성해줘", criteria: ["출처 포함"] });
  const md = buildGitHubIssueBrief({
    brief: plan.route.brief, agent: "muse",
    tokenBudget: plan.totalTokenBudget,
    pipeline: { stages: plan.stages, totalTokenBudget: plan.totalTokenBudget },
  });
  assert.ok(md.includes("## 목표") && md.includes("최신 트렌드"));
  assert.ok(md.includes("- [ ] 출처 포함"));
  assert.ok(md.includes("토큰 예산") && md.includes("뮤즈"));
  assert.ok(md.includes("파이프라인") && md.includes("그라운딩"));
});

test("simple sheet recording is rule-only automation, never Pro", () => {
  const r = classifyTask({ goal: "회의 결과를 구글 시트에 기록해줘" });
  assert.equal(r.tier, "rule-only");
  assert.equal(r.agent, "automation");
  assert.equal(r.tokenBudget, 0);
  const p = planPipeline({ goal: "회의 결과를 구글 시트에 기록해줘" });
  assert.deepEqual(p.stages.map((s) => s.id), ["practical"]);
  assert.equal(p.totalTokenBudget, 0);
});

test("context keywords do not escalate a simple goal", () => {
  const r = classifyTask({
    goal: "회의 결과를 구글 시트에 기록해줘",
    context: "아키텍처 설계와 결제 보안 디버깅 논의 결과",
  });
  assert.equal(r.tier, "rule-only");
  assert.equal(r.agent, "automation");
  assert.equal(r.reviewer, null);
});

test("long context alone does not force Pro", () => {
  const r = classifyTask({ goal: "이 메모 요약해줘", context: "가".repeat(600) });
  assert.notEqual(r.tier, "pro");
});
