// Parse output của bước review thành review_findings.
// Output là văn bản tự do của model nên đây là trust boundary: chỉ nhận item hợp lệ,
// và nếu không parse được thì ghi lại một finding 'warn' giữ nguyên output thay vì im lặng bỏ qua.

export type FindingKind = "gap" | "dependency" | "risk";
export type FindingSeverity = "info" | "warn" | "blocker";

export interface Finding {
  kind: FindingKind;
  severity: FindingSeverity;
  detail: string;
}

export const FINDING_KINDS: readonly FindingKind[] = ["gap", "dependency", "risk"];
export const FINDING_SEVERITIES: readonly FindingSeverity[] = ["info", "warn", "blocker"];

const MAX_FINDINGS = 50;
const MAX_DETAIL = 2_000;

/** ANSI escape chứa ký tự `[` (ví dụ `\u001b[33m`), nên phải strip trước khi đi tìm JSON. */
const ANSI_PATTERN = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceFinding(value: unknown): Finding | undefined {
  if (!isRecord(value)) return undefined;
  const kind = value["kind"];
  const severity = value["severity"];
  const detail = value["detail"] ?? value["message"] ?? value["description"];
  if (typeof kind !== "string" || !(FINDING_KINDS as readonly string[]).includes(kind)) return undefined;
  if (typeof severity !== "string" || !(FINDING_SEVERITIES as readonly string[]).includes(severity)) return undefined;
  if (typeof detail !== "string" || detail.trim() === "") return undefined;
  return { kind: kind as FindingKind, severity: severity as FindingSeverity, detail: detail.slice(0, MAX_DETAIL) };
}

/**
 * Tìm JSON array đầu tiên *parse được* trong text và lọc lấy item hợp lệ.
 * Quét lần lượt từng vị trí `[` thay vì lấy `[` đầu và `]` cuối: output thật có thể chứa
 * escape ANSI, tiêu đề markdown hoặc dấu `[` trong văn xuối trước khối JSON.
 */
export function parseFindings(text: string): Finding[] {
  const clean = stripAnsi(text);
  const end = clean.lastIndexOf("]");
  if (end === -1) return [];

  for (let start = clean.indexOf("["); start !== -1 && start < end; start = clean.indexOf("[", start + 1)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(clean.slice(start, end + 1));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;

    const findings: Finding[] = [];
    for (const item of parsed.slice(0, MAX_FINDINGS)) {
      const finding = coerceFinding(item);
      if (finding) findings.push(finding);
    }
    if (findings.length > 0) return findings;
  }
  return [];
}

export interface ReviewOutcome {
  findings: Finding[];
  unparsed: boolean;
}

export function reviewOutcome(rawOutput: string): ReviewOutcome {
  const findings = parseFindings(rawOutput);
  if (findings.length > 0) return { findings, unparsed: false };
  const tail = stripAnsi(rawOutput).trim().slice(-MAX_DETAIL);
  return {
    unparsed: true,
    findings: [
      {
        kind: "risk",
        severity: "warn",
        detail:
          tail === ""
            ? "Bước review không sinh output đọc được; cần người xem lại thủ công."
            : `Bước review không sinh JSON findings đọc được. Output thô:\n${tail}`,
      },
    ],
  };
}
