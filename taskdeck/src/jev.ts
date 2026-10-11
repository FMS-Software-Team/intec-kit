// Jev: lớp quyết định route. Chọn nhánh skill; KHÔNG chấm advice và KHÔNG có quyền approve.
// Guardrail được compose trong code, không để một câu trả lời của model quyết định cả route.
import { sha256Hex, stableJson } from "./approval.ts";
import { newId, withTransaction } from "./db.ts";
import type { Pool } from "pg";
import { transitionTask } from "./state.ts";
import type { Thresholds } from "./config.ts";

export const QUESTION_SET_VERSION = 1;

export const ROUTES = ["research-spike", "bug-fix", "direct-cook", "advise-then-cook", "plan-first"] as const;
export type Route = (typeof ROUTES)[number];
export type RiskLevel = "low" | "medium" | "high";

/** Thang độ sâu. Nhánh ngang (research-spike, bug-fix) KHÔNG nằm trên thang này. */
const DEPTH: Record<Route, number> = {
  "research-spike": 0,
  "bug-fix": 0,
  "direct-cook": 1,
  "advise-then-cook": 2,
  "plan-first": 3,
};

export const HORIZONTAL_ROUTES: readonly Route[] = ["research-spike", "bug-fix"];

export interface RouteAnswers {
  route: Route;
  routeConfidence: number;
  complexity: number;
  isBugOrFailure: number;
  isResearchOnly: number;
  touchesSchemaOrContract: number;
  hasUnresolvedDesignQuestion: number;
  riskLevel: RiskLevel;
}

export type RouteOutcome =
  | { kind: "route"; route: Route; floor: Route; guardrailFired: string | null; note?: string }
  | { kind: "human"; floor: Route; guardrailFired: string; reason: string };

export const HUMAN_CHOOSES = "human-chooses" as const;

function deeper(left: Route, right: Route): Route {
  return DEPTH[left] >= DEPTH[right] ? left : right;
}

/**
 * Compose guardrail từ nhiều câu trả lời atomic.
 *
 * Ghi chú diễn giải: rule toàn cục "conflict(choice, floor) -> người chọn" được thoả bởi nhánh NGANG
 * (nhánh ngang không leo được nên nếu floor khác direct-cook thì trả cho người). Với nhánh DỌC, floor
 * được áp tự động bằng deeper() và ghi lại vào guardrailFired để audit — nếu áp conflict cho cả nhánh
 * dọc thì deeper() trở nên vô nghĩa.
 */
export function composeRoute(answers: RouteAnswers, thresholds: Thresholds): RouteOutcome {
  let floor: Route = "direct-cook";
  let floorReason = "";

  if (answers.touchesSchemaOrContract >= thresholds.signal) {
    floor = "plan-first";
    floorReason = "signal:touches_schema_or_contract";
  } else if (answers.riskLevel === "high") {
    floor = "plan-first";
    floorReason = "risk:high";
  } else if (answers.hasUnresolvedDesignQuestion >= thresholds.signal) {
    floor = "advise-then-cook";
    floorReason = "signal:has_unresolved_design_question";
  }

  let candidate: Route;
  let candidateReason: string;
  if (answers.isResearchOnly >= thresholds.signal) {
    candidate = "research-spike";
    candidateReason = "signal:is_research_only";
  } else if (answers.isBugOrFailure >= thresholds.signal) {
    candidate = "bug-fix";
    candidateReason = "signal:is_bug_or_failure";
  } else {
    candidate = answers.route;
    candidateReason = "choice:route";
  }

  if (HORIZONTAL_ROUTES.includes(candidate)) {
    if (floor !== "direct-cook") {
      return {
        kind: "human",
        floor,
        guardrailFired: `floor:${floorReason}`,
        reason: `horizontal route ${candidate} (${candidateReason}) conflicts with floor ${floor}`,
      };
    }
    if (answers.routeConfidence < thresholds.human) {
      return {
        kind: "human",
        floor,
        guardrailFired: "confidence:low",
        reason: `route confidence ${answers.routeConfidence} is below ${thresholds.human}`,
      };
    }
    return { kind: "route", route: candidate, floor, guardrailFired: null };
  }

  if (answers.routeConfidence < thresholds.human) {
    return {
      kind: "human",
      floor,
      guardrailFired: "confidence:low",
      reason: `route confidence ${answers.routeConfidence} is below ${thresholds.human}`,
    };
  }

  const chosen = deeper(candidate, floor);
  const escalated = chosen !== candidate;
  return {
    kind: "route",
    route: chosen,
    floor,
    guardrailFired: escalated ? `floor:${floorReason}` : null,
    ...(answers.routeConfidence < thresholds.confident ? { note: "Jev đề xuất, độ tin cậy thấp" } : {}),
  };
}

// ---------------------------------------------------------------------------
// Redaction — state gửi sang Jev có thể tự chứa secret do người gõ vào.
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "openai-key", pattern: /sk-[A-Za-z0-9_-]{16,}/g },
  { name: "github-token", pattern: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { name: "github-pat", pattern: /github_pat_[A-Za-z0-9_]{20,}/g },
  { name: "aws-key-id", pattern: /AKIA[0-9A-Z]{16}/g },
  { name: "bearer", pattern: /Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi },
  { name: "pem", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: "dsn", pattern: /postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/gi },
  { name: "assignment", pattern: /(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi },
];

export function redactSecrets(text: string): { text: string; redactions: string[] } {
  let redacted = text;
  const redactions: string[] = [];
  for (const { name, pattern } of SECRET_PATTERNS) {
    const next = redacted.replace(pattern, () => {
      redactions.push(name);
      return `[REDACTED:${name}]`;
    });
    redacted = next;
  }
  return { text: redacted, redactions };
}

// ---------------------------------------------------------------------------
// Question set
// ---------------------------------------------------------------------------

export const QUESTIONS = [
  {
    id: "route",
    kind: "choice",
    options: ROUTES,
    criteria:
      "research-spike: chỉ điều tra, không code | bug-fix: bug/CI đỏ/lỗi đã biết | direct-cook: rõ, nhỏ, 1-2 file | advise-then-cook: còn câu hỏi thiết kế | plan-first: nhiều phase/schema/contract",
  },
  { id: "complexity", kind: "score", min: 0, max: 3 },
  { id: "is_bug_or_failure", kind: "noul", min: 0, max: 1 },
  { id: "is_research_only", kind: "noul", min: 0, max: 1 },
  { id: "touches_schema_or_contract", kind: "noul", min: 0, max: 1 },
  { id: "has_unresolved_design_question", kind: "noul", min: 0, max: 1 },
  { id: "risk_level", kind: "choice", options: ["low", "medium", "high"] },
] as const;

// ---------------------------------------------------------------------------
// Parsing (trust boundary: input từ API ngoài)
// ---------------------------------------------------------------------------

function pickNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`Jev answer ${key} must be a finite number`);
  }
  return value;
}

function pickRoute(source: Record<string, unknown>, key: string): Route {
  const value = source[key];
  if (typeof value !== "string" || !(ROUTES as readonly string[]).includes(value)) {
    throw new TypeError(`Jev answer ${key} must be one of ${ROUTES.join("|")}`);
  }
  return value as Route;
}

function pickRisk(source: Record<string, unknown>, key: string): RiskLevel {
  const value = source[key];
  if (value !== "low" && value !== "medium" && value !== "high") {
    throw new TypeError(`Jev answer ${key} must be low|medium|high`);
  }
  return value;
}

export function parseAnswers(payload: unknown): RouteAnswers {
  if (!payload || typeof payload !== "object") throw new TypeError("Jev response must be an object");
  const record = payload as Record<string, unknown>;
  const answers = (record["answers"] ?? record) as Record<string, unknown>;
  if (!answers || typeof answers !== "object") throw new TypeError("Jev response.answers must be an object");
  const scope = (record["answers"] ? (answers as Record<string, unknown>) : record) as Record<string, unknown>;
  return {
    route: pickRoute(scope, "route"),
    routeConfidence: pickNumber(scope, "route_confidence"),
    complexity: pickNumber(scope, "complexity"),
    isBugOrFailure: pickNumber(scope, "is_bug_or_failure"),
    isResearchOnly: pickNumber(scope, "is_research_only"),
    touchesSchemaOrContract: pickNumber(scope, "touches_schema_or_contract"),
    hasUnresolvedDesignQuestion: pickNumber(scope, "has_unresolved_design_question"),
    riskLevel: pickRisk(scope, "risk_level"),
  };
}

// ---------------------------------------------------------------------------
// Call
// ---------------------------------------------------------------------------

export interface JevState {
  title: string;
  description: string;
  targetFiles: string[];
  repoName: string;
}

export interface DecideOptions {
  apiKey: string;
  endpoint: string;
  thresholds: Thresholds;
  disabled?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface DecideResult {
  outcome: RouteOutcome;
  answers?: RouteAnswers;
  decidedBy: "jev" | "human";
  redactions: string[];
  usage: unknown;
}

function humanFallback(reason: string): DecideResult {
  return {
    decidedBy: "human",
    redactions: [],
    usage: null,
    outcome: {
      kind: "human",
      floor: "direct-cook",
      guardrailFired: `fallback:${reason}`,
      reason: `cần người chọn route: ${reason}`,
    },
  };
}

/**
 * Thiếu key / lỗi API / timeout => escalate cho NGƯỜI chọn route.
 * Không tự chọn nhánh rẻ nhất hay đắt nhất.
 */
export async function decideRoute(state: JevState, options: DecideOptions): Promise<DecideResult> {
  if (options.disabled) return humanFallback("jev-disabled");
  if (!options.apiKey) return humanFallback("missing-api-key");

  const title = redactSecrets(state.title);
  const description = redactSecrets(state.description);
  const redactions = [...title.redactions, ...description.redactions];
  const doFetch = options.fetchImpl ?? fetch;

  let payload: unknown;
  try {
    const response = await doFetch(options.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({
        question_set_version: QUESTION_SET_VERSION,
        questions: QUESTIONS,
        state: {
          title: title.text,
          description: description.text,
          target_files: state.targetFiles,
          repo: state.repoName,
          redacted: redactions.length > 0,
        },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
    if (!response.ok) return humanFallback(`http-${response.status}`);
    payload = await response.json();
  } catch (error) {
    return humanFallback(`request-failed:${(error as Error).name || "error"}`);
  }

  let answers: RouteAnswers;
  try {
    answers = parseAnswers(payload);
  } catch (error) {
    return humanFallback(`unparseable-response:${(error as Error).message}`);
  }

  const usage = (payload as Record<string, unknown>)["usage"] ?? null;
  const outcome = composeRoute(answers, options.thresholds);
  if (outcome.kind === "human") {
    return { outcome, answers, decidedBy: "human", redactions, usage };
  }
  return { outcome, answers, decidedBy: "jev", redactions, usage };
}

// ---------------------------------------------------------------------------
// Persist
// ---------------------------------------------------------------------------

export interface PersistRouteInput {
  taskId: string;
  /** null = chỉ ghi nhận việc escalate cho người; chưa chốt route nên task vẫn ở routing. */
  route: Route | null;
  decidedBy: "jev" | "human" | "llm-fallback";
  guardrailFired: string | null;
  confidence: number | null;
  answers: unknown;
  usage: unknown;
}

export type PersistRouteResult = { ok: true; route: Route | null } | { ok: false; reason: string };

/**
 * Ghi route + decision row, rồi chuyển routing -> preparing.
 * state_digest được tính từ revision hiện hành nên luôn khớp dữ liệu thật.
 */
export async function routeTask(pool: Pool, input: PersistRouteInput): Promise<PersistRouteResult> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<{ status: string; current_revision: number }>(
      "SELECT status, current_revision FROM tasks WHERE id = $1 FOR UPDATE",
      [input.taskId],
    );
    const task = locked.rows[0];
    if (!task) return { ok: false, reason: "task not found" };
    if (task.status !== "routing") return { ok: false, reason: `task is ${task.status}, not routing` };

    const revision = await client.query<{
      id: string;
      revision: number;
      title: string;
      description: string;
      target_files: string[];
    }>("SELECT id, revision, title, description, target_files FROM task_revisions WHERE task_id = $1 AND revision = $2", [
      input.taskId,
      task.current_revision,
    ]);
    const rev = revision.rows[0];
    if (!rev) return { ok: false, reason: "task has no current revision" };

    const stateDigest = sha256Hex(
      stableJson({
        revision: { id: rev.id, revision: rev.revision },
        task: { title: rev.title, description: rev.description, target_files: rev.target_files },
      }),
    );

    if (input.route !== null) {
      await client.query("UPDATE tasks SET route = $2, updated_at = now() WHERE id = $1", [input.taskId, input.route]);
    }
    await client.query(
      `INSERT INTO decisions
         (id, task_id, task_revision_id, kind, question_set_version, state_digest, answer_json, confidence, decided_by, guardrail_fired, usage)
       VALUES ($1, $2, $3, 'route', $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb)`,
      [
        newId(),
        input.taskId,
        rev.id,
        QUESTION_SET_VERSION,
        stateDigest,
        JSON.stringify(input.answers ?? {}),
        input.confidence,
        input.decidedBy,
        input.guardrailFired,
        input.usage ? JSON.stringify(input.usage) : null,
      ],
    );
    if (input.route !== null) await transitionTask(client, input.taskId, "preparing");
    return { ok: true, route: input.route };
  });
}
