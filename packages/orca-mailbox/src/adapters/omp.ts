// OMP harness adapter for the Orca mailbox package.
// Verified against the installed OMP (v18.10.3): the extension factory receives
// an API object with on/registerTool/registerFlag/getFlag (zod/typebox helpers
// exist but plain JSON-schema parameters are accepted), the extra lifecycle
// events session_switch, session_branch and retry_fallback_applied fire in
// addition to Pi's set, tools take an `approval` tier, and session identity
// comes from ctx.sessionManager.getSessionId()/getSessionFile().
//
// Launch:
//   omp -e <this file> --orca-mailbox-context /abs/binding.json [--orca-mailbox-state /abs/dir]
//   or: INTEC_ORCA_MAILBOX_CONTEXT=/abs/binding.json INTEC_ORCA_MAILBOX_STATE=/abs/dir omp -e <this file>
//   or: bind later inside the session with the orca_mailbox_bind tool.

import type { ExtensionApiLike, MailboxToolId } from './shared.js';
import { registerOrcaMailboxAdapter } from './shared.js';

// OMP approval tiers observed in the installed runtime: "read" (no local or
// native side effects), "write" (mutates orchestration state), "exec" (spawns a
// child process; status only reads private local pointers). The native fence stays
// the real authority — the tier only steers OMP's own approval surface.
const APPROVAL: Record<MailboxToolId, string> = {
  orca_mailbox_bind: 'exec',
  orca_mailbox_ask: 'exec',
  orca_mailbox_resume: 'exec',
  orca_mailbox_receive: 'exec',
  orca_mailbox_reply: 'exec',
  orca_mailbox_processed: 'exec',
  orca_mailbox_ack: 'exec',
  orca_mailbox_recover: 'exec',
  orca_mailbox_status: 'read',
  orca_plan_preflight: 'exec',
};

export default function orcaMailboxOmpExtension(pi: ExtensionApiLike): void {
  registerOrcaMailboxAdapter(pi, {
    runtime: 'omp',
    // OMP switches sessions in-process and reports it with session_switch (and
    // session_branch for in-session navigation) rather than re-firing a fresh
    // session_start reason; register every boundary that exists.
    sessionBoundary: ['session_start', 'session_switch', 'session_branch'],
    // A provider retry/fallback leaves the same session but changes the model
    // mid-turn; treat it as a compacted-context style reminder so the next
    // request re-reads the mailbox anchor instead of assuming prior narration.
    compaction: ['session_compact', 'retry_fallback_applied'],
    toolExtra: (tool) => ({ approval: APPROVAL[tool] }),
  });
}
