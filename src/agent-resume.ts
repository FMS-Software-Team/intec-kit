/**
 * The shell command that brings one recorded agent session back, per runner.
 *
 * `orca agent launch` has no session flag, so a stopped worker is resumed by opening a terminal
 * with the agent's own resume command. Model and effort travel with it, because a resumed session
 * must run what a fresh launch would have run.
 */

export interface AgentSessionRef {
  agent: string;
  /** pi's transcript file; the only stable handle a pi session has. */
  sessionFile?: string | null;
  /** Resume id of an agent that stores its own sessions (codex, claude). */
  sessionId?: string | null;
}

export interface ResumeCommandInput extends AgentSessionRef {
  model?: string | null;
  effort?: string | null;
}

/** Single-quote one argument for `sh`; a quote inside is closed, escaped and reopened. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function withModel(parts: string[], model: string | null | undefined): string[] {
  return model ? [...parts, '--model', shellQuote(model)] : parts;
}

/**
 * The command for one agent, or null when that agent gives no reliable way to resume the exact
 * session. Null means the caller falls back to the documented `via: 'launch'` path.
 */
export function resumeCommand(input: ResumeCommandInput): string | null {
  const model = input.model ? input.model : null;
  const effort = input.effort ? input.effort : null;
  if (input.agent === 'pi') {
    if (!input.sessionFile) return null;
    const parts = ['pi', '--session', shellQuote(input.sessionFile)];
    if (model) parts.push('--model', shellQuote(model));
    // pi calls the effort level `--thinking`; the same levels Orca's launch passes as --effort.
    if (effort) parts.push('--thinking', shellQuote(effort));
    return parts.join(' ');
  }
  if (input.agent === 'codex') {
    if (!input.sessionId) return null;
    return withModel(['codex', 'resume', shellQuote(input.sessionId)], model).join(' ');
  }
  if (input.agent === 'claude') {
    if (!input.sessionId) return null;
    return withModel(['claude', '--resume', shellQuote(input.sessionId)], model).join(' ');
  }
  return null;
}
