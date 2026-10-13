export type RuntimeKind = 'pi' | 'omp' | 'codex' | 'claude';

/** Runtime-issued authority, never inferred from a pane title. */
export interface Binding {
  schemaVersion: 1;
  role: 'coordinator' | 'worker';
  orca: string;
  cwd: string;
  runId: string;
  terminal: string;
  taskId?: string;
  dispatchId?: string;
  runtime?: RuntimeKind;
  /** Exact routing/capability flags supplied by the live Orca preamble. Never log values. */
  extraArgs?: string[];
}

export interface CommandResult {
  exitCode: number;
  timedOut: boolean;
  /** True when the caller's AbortSignal terminated the subprocess. */
  aborted?: boolean;
  stdout: string;
  stderr: string;
  receipt?: Record<string, unknown>;
}

export interface MailMessage {
  id: string;
  type: string;
  taskId?: string;
  dispatchId?: string;
  payload: Record<string, unknown>;
}

export interface MailDelivery {
  id: string;
  messages: MailMessage[];
}

export interface MailboxResult {
  status: 'ok' | 'answered' | 'pending' | 'unknown' | 'fenced' | 'blocked';
  messageId?: string;
  answer?: unknown;
  delivery?: MailDelivery;
  receipt?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface CoreOptions {
  binding: Binding;
  /**
   * State ROOT. The mailbox namespaces durable state per actor inside it;
   * callers pass the same root for every session and never see the per-actor
   * directory.
   */
  stateDir: string;
  /** Cancellation stops the owned CLI process; an uncertain native effect still needs recovery. */
  signal?: AbortSignal;
}

export interface PreflightOptions {
  plan: string;
  runtime: RuntimeKind;
  orca?: string;
  requirements?: string;
  home?: string;
  cwd?: string;
  /** Present only when the caller really observed tool registration in this harness. */
  registeredTools?: string[];
}

export interface DependencyCheck {
  id: string;
  required: boolean;
  source: string;
  status: 'ready' | 'missing' | 'unknown';
  level: 'installed' | 'capability-verified' | 'context-verified' | 'smoke-passed';
  evidence: string;
  remedy?: string;
}

export interface PreflightReport {
  schemaVersion: 1;
  status: 'ready' | 'blocked';
  plan: string;
  runtime: RuntimeKind;
  checks: DependencyCheck[];
}
