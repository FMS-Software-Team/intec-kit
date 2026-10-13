// Pi harness adapter for the Orca mailbox package.
// Verified against the installed Pi (@earendil-works/pi-coding-agent): the
// extension factory receives an ExtensionAPI with on/registerTool/registerFlag/
// getFlag, tool `parameters` accept plain JSON-schema objects, and session
// identity comes from ctx.sessionManager.getSessionId()/getSessionFile().
// Pi has no session_switch event: session_start fires on startup/reload/new/
// resume/fork, and session_tree fires after in-session tree navigation.
//
// Launch:
//   pi -e <this file> --orca-mailbox-context /abs/binding.json [--orca-mailbox-state /abs/dir]
//   or: INTEC_ORCA_MAILBOX_CONTEXT=/abs/binding.json INTEC_ORCA_MAILBOX_STATE=/abs/dir pi -e <this file>
//   or: bind later inside the session with the orca_mailbox_bind tool.

import type { ExtensionApiLike, MailboxToolId } from './shared.js';
import { registerOrcaMailboxAdapter } from './shared.js';

// Shared annotation shapes: every tool either mutates orchestration state or
// (status only) reads private local pointers; all reach beyond the workspace.
const MUTATING = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const annotated = (annotations: Record<string, unknown>): Record<string, unknown> => ({
  annotations,
  executionMode: 'sequential',
});

const ANNOTATIONS: Record<MailboxToolId, Record<string, unknown>> = {
  orca_mailbox_bind: annotated({ destructiveHint: false, openWorldHint: true }),
  orca_mailbox_ask: annotated(MUTATING),
  orca_mailbox_resume: annotated(MUTATING),
  orca_mailbox_receive: annotated(MUTATING),
  orca_mailbox_reply: annotated(MUTATING),
  orca_mailbox_processed: annotated(MUTATING),
  orca_mailbox_ack: annotated(MUTATING),
  orca_mailbox_recover: annotated(MUTATING),
  orca_mailbox_status: annotated({ readOnlyHint: true, destructiveHint: false, openWorldHint: true }),
  orca_plan_preflight: annotated(MUTATING),
};

const NAMESPACE = {
  name: 'orca-mailbox',
  description: 'Orca orchestration mailbox (native question/reply/FIFO Delivery authority)',
  instructions:
    'Mailbox operations need a verified binding: launch with --orca-mailbox-context or call orca_mailbox_bind with an absolute binding JSON path from the coordinator. A pending or timed-out question is durable and unanswered, never approved; resume it with orca_mailbox_resume after orca_mailbox_recover.',
};

export default function orcaMailboxPiExtension(pi: ExtensionApiLike): void {
  registerOrcaMailboxAdapter(pi, {
    runtime: 'pi',
    // Pi fires session_start on startup/reload/new/resume/fork (there is no
    // session_switch); session_tree covers in-session branch navigation.
    sessionBoundary: ['session_start', 'session_tree'],
    compaction: ['session_compact'],
    toolExtra: (tool) => ({ ...ANNOTATIONS[tool], namespace: NAMESPACE }),
  });
}
