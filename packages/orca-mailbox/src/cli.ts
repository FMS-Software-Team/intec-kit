#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { OrcaMailbox, resolveMailboxStateRoot, validateBinding, verifyBinding } from './core.js';
import { preflight, RUNTIME_NAMES } from './preflight.js';
import type { Binding, MailboxResult, RuntimeKind } from './types.js';
/**
 * orca-mailbox CLI — headless runner for the shared mailbox core.
 *
 * argv grammar:
 *   orca-mailbox <command> [command args] [flags]
 *
 *   commands:
 *     help                                      this usage, as JSON
 *     bind --input <binding.json> [--context f] validate + natively verify a
 *                                               binding, then persist it to
 *                                               --context (default: --input)
 *     preflight --plan <plan.md> --runtime <runtime>
 *               [--requirements f] [--orca exe] [--home dir]
 *               (runtimes: pi | omp | codex | claude)
 *     ask <question> [--options a,b,c] [--timeout-ms n]
 *     resume [--message-id id] [--timeout-ms n]
 *     receive [--wait-ms n]
 *     reply <message-id> --answer <text>
 *     processed <message-id> --evidence <path>
 *     ack [--delivery-id id]
 *     recover
 *     status
 *
 *   global flags (all commands except help/preflight require a binding):
 *     --context <abs path>   binding JSON file (must be absolute)
 *     --state <dir>          shared state root (default: $INTEC_ORCA_MAILBOX_STATE or ~/.orca-mailbox)
 *
 * Output is always a single JSON object on stdout.
 * Exit codes: 0 ready/ok/answered, 1 pending/blocked, 2 invalid/unknown/fenced.
 */

const MAILBOX_COMMANDS: Record<string, true> = {
  ask: true, resume: true, receive: true, reply: true,
  processed: true, ack: true, recover: true, status: true,
};

const RESULT_EXIT: Record<MailboxResult['status'], number> = {
  ok: 0,
  answered: 0,
  pending: 1,
  blocked: 1,
  unknown: 2,
  fenced: 2,
};

interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: { [k: string]: string | true };
}

class UsageError extends Error {}

function parseArgv(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: { [k: string]: string | true } = {};
  let command = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[arg.slice(2)] = next;
          i++;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    } else if (!command) {
      command = arg;
    } else {
      positional.push(arg);
    }
  }
  return { command, positional, flags };
}

function stringFlag(flags: { [k: string]: string | true }, name: string): string | undefined {
  const v = flags[name];
  if (v === true) throw new UsageError(`--${name} requires a value`);
  return v;
}

function requiredStringFlag(flags: { [k: string]: string | true }, name: string): string {
  const v = stringFlag(flags, name);
  if (v === undefined || v.length === 0) throw new UsageError(`--${name} is required`);
  return v;
}

function numberFlag(flags: { [k: string]: string | true }, name: string): number | undefined {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a nonnegative number`);
  return n;
}

function helpText(): Record<string, unknown> {
  return {
    status: 'ok',
    tool: 'orca-mailbox',
    usage: 'orca-mailbox <command> [args] [--context <abs binding.json>] [--state <dir>]',
    commands: {
      help: 'print this usage',
      bind: 'bind --input <binding.json> [--context <abs path>] — validate + verify, then persist',
      preflight: `preflight --plan <plan.md> --runtime <${RUNTIME_NAMES.join('|')}> [--requirements f] [--orca exe] [--home dir]`,
      ask: 'ask <question> [--options a,b,c] [--timeout-ms n]',
      resume: 'resume [--message-id id] [--timeout-ms n]',
      receive: 'receive [--wait-ms n]',
      reply: 'reply <message-id> --answer <text>',
      processed: 'processed <message-id> --evidence <path>',
      ack: 'ack [--delivery-id id]',
      recover: 'recover',
      status: 'status',
    },
    exits: { 0: 'ready/ok/answered', 1: 'pending/blocked', 2: 'invalid/unknown/fenced' },
  };
}

function errorResult(code: string, message: string): { status: 'unknown'; error: { code: string; message: string } } {
  return { status: 'unknown', error: { code, message } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read + parse + validate a binding JSON file. Errors are reported with the
 * caller's file noun so codes/messages stay stable per command.
 */
function loadBindingFile(file: string, noun: string): Binding | { code: string; message: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { code: `${noun}-unreadable`, message: `${file}: ${errorMessage(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { code: `${noun}-invalid`, message: `${file} is not JSON` };
  }
  try {
    return validateBinding(parsed);
  } catch (err) {
    return { code: 'binding-invalid', message: errorMessage(err) };
  }
}

/** Load a schema-valid binding; core operations verify native authority before effects. */
function bootstrap(contextPath: string, stateDir: string): { mailbox: OrcaMailbox } | { result: MailboxResult } {
  const loaded = loadBindingFile(contextPath, 'context');
  if ('code' in loaded) {
    return { result: { status: 'unknown', error: { code: loaded.code, message: loaded.message } } };
  }
  return { mailbox: new OrcaMailbox({ binding: loaded, stateDir }) };
}

async function cmdBind(flags: { [k: string]: string | true }, context: string | undefined): Promise<{ output: Record<string, unknown>; code: number }> {
  const input = requiredStringFlag(flags, 'input');
  const inputPath = path.resolve(input);
  const loaded = loadBindingFile(inputPath, 'input');
  if ('code' in loaded) {
    return { output: { status: 'unknown', command: 'bind', error: { code: loaded.code, message: loaded.message } }, code: 2 };
  }
  const binding = loaded;
  const verified = await verifyBinding(binding);
  if (verified.status !== 'ok') {
    return { output: { command: 'bind', ...verified }, code: RESULT_EXIT[verified.status] };
  }
  const contextPath = path.resolve(context ?? inputPath);
  const tmp = `${contextPath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(binding, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, contextPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    return { output: { status: 'unknown', command: 'bind', error: { code: 'context-write-failed', message: `${contextPath}: ${errorMessage(err)}` } }, code: 2 };
  }
  return {
    output: {
      status: 'ok', command: 'bind', context: contextPath,
      binding: {
        role: binding.role, runId: binding.runId, terminal: binding.terminal,
        taskId: binding.taskId, dispatchId: binding.dispatchId, runtime: binding.runtime,
      },
      receipt: verified.receipt,
    },
    code: 0,
  };
}

export async function main(argv: string[], io?: CliIo): Promise<number> {
  const emit = io ?? { out: (t: string) => process.stdout.write(t + '\n'), err: (t: string) => process.stderr.write(t + '\n') };
  let parsed: ParsedArgs;
  try {
    parsed = parseArgv(argv);
  } catch (err) {
    emit.out(JSON.stringify(errorResult('usage', errorMessage(err))));
    return 2;
  }
  const { command, positional, flags } = parsed;

  try {
    if (!command || command === 'help' || command === '--help' || command === '-h') {
      emit.out(JSON.stringify(helpText()));
      return 0;
    }

    if (command === 'preflight') {
      const plan = requiredStringFlag(flags, 'plan');
      const runtime = requiredStringFlag(flags, 'runtime');
      if (!RUNTIME_NAMES.includes(runtime)) {
        throw new UsageError(`--runtime must be one of ${RUNTIME_NAMES.join('|')}, got '${runtime}'`);
      }
      const report = await preflight({
        plan,
        runtime: runtime as RuntimeKind, // RUNTIME_NAMES stays in lockstep with RuntimeKind
        requirements: stringFlag(flags, 'requirements'),
        orca: stringFlag(flags, 'orca'),
        home: stringFlag(flags, 'home'),
      });
      emit.out(JSON.stringify(report));
      return report.status === 'ready' ? 0 : 1;
    }

    if (command === 'bind') {
      const { output, code } = await cmdBind(flags, stringFlag(flags, 'context'));
      emit.out(JSON.stringify(output));
      return code;
    }

    if (MAILBOX_COMMANDS[command] !== true) {
      emit.out(JSON.stringify(errorResult('usage', `unknown command '${command}'`)));
      emit.err(`orca-mailbox: unknown command '${command}' (try 'orca-mailbox help')`);
      return 2;
    }

    // Validate command args before touching any context/storage.
    const needsMessageId = command === 'reply' || command === 'processed';
    if (command === 'ask' && !positional[0]) throw new UsageError('ask requires a <question> argument');
    if (needsMessageId && !positional[0]) throw new UsageError(`${command} requires a <message-id> argument`);
    if (command === 'processed' && flags.evidence === undefined) throw new UsageError('--evidence is required');
    if (command === 'reply' && flags.answer === undefined) throw new UsageError('--answer is required');

    // Native effect authority is checked inside the core; status reads local pointers only.
    const context = requiredStringFlag(flags, 'context');
    if (!path.isAbsolute(context)) {
      throw new UsageError('--context must be an absolute path');
    }
    const stateDir = resolveMailboxStateRoot(stringFlag(flags, 'state'));
    const boot = bootstrap(context, stateDir);
    if ('result' in boot) {
      emit.out(JSON.stringify({ command, ...boot.result }));
      return RESULT_EXIT[boot.result.status];
    }
    const mailbox = boot.mailbox;

    let result: MailboxResult;
    switch (command) {
      case 'ask': {
        const optionsRaw = stringFlag(flags, 'options');
        const options = optionsRaw?.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
        result = await mailbox.ask(positional[0], options, numberFlag(flags, 'timeout-ms'));
        break;
      }
      case 'resume':
        result = await mailbox.resume(stringFlag(flags, 'message-id'), numberFlag(flags, 'timeout-ms'));
        break;
      case 'receive':
        result = await mailbox.receive(numberFlag(flags, 'wait-ms'));
        break;
      case 'reply': {
        result = await mailbox.reply(positional[0], requiredStringFlag(flags, 'answer'));
        break;
      }
      case 'processed': {
        result = await mailbox.processed(positional[0], requiredStringFlag(flags, 'evidence'));
        break;
      }
      case 'ack':
        result = await mailbox.ack(stringFlag(flags, 'delivery-id'));
        break;
      case 'recover':
        result = await mailbox.recover();
        break;
      case 'status': {
        const pointers = mailbox.status();
        result = typeof pointers.storeError === 'string'
          ? { status: 'unknown', receipt: pointers, error: { code: 'state_corrupt', message: pointers.storeError } }
          : { status: 'ok', receipt: pointers };
        break;
      }
      default:
        throw new UsageError(`unhandled command '${command}'`);
    }

    emit.out(JSON.stringify({ command, ...result }));
    return RESULT_EXIT[result.status];
  } catch (err) {
    if (err instanceof UsageError) {
      emit.out(JSON.stringify(errorResult('usage', err.message)));
      emit.err(`orca-mailbox: ${err.message}`);
      return 2;
    }
    emit.out(JSON.stringify(errorResult('internal', errorMessage(err))));
    return 2;
  }
}

const invokedAs = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invokedAs) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stdout.write(JSON.stringify(errorResult('internal', String(err))) + '\n');
      process.exit(2);
    },
  );
}
