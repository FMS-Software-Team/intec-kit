import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Durable local mailbox state for ONE actor (one namespaced directory). Two
 * files:
 *   state.json    — small atomic snapshot (fencing, pending question pointer,
 *                   current unacknowledged delivery). Pointer fields only:
 *                   never message bodies, specs, answers, tokens, or args.
 *   journal.jsonl — append-only op journal, fsync'd before any native
 *                   mutation runs. Local op IDs are distinct from native
 *                   mutation request IDs; the journal is what makes a lost
 *                   response recoverable via orchestration request-show.
 *
 * Serialization: an in-process FIFO queue keyed by store directory orders
 * calls within this process (parallel calls queue; they are never mistaken
 * for reentrant owners), then an atomic mkdir lock serializes across
 * processes. Reclamation is serialized by a private gate directory owned by
 * a unique per-claim owner file and rechecks the current owner before
 * moving a stale directory; claimants verify directory identity. Fencing
 * remains the final authority; the lock only keeps local durable state
 * consistent.
 *
 * Durability/privacy: directories are created 0700, files 0600. State and
 * journal writes fsync before they are considered durable. A corrupt or
 * schema-foreign state file THROWS — it is never silently reset, because
 * dropping unknown intent would reopen mutation admission without proof.
 */

export type OpKind = 'ask' | 'resume' | 'reply' | 'check' | 'ack';
export type OpOutcome = 'ok' | 'answered' | 'pending' | 'fenced' | 'blocked' | 'unknown';
export interface JournalEntry {
  /** Local operation ID, unique per attempted command. */
  opId: string;
  /**
   * Native mutation request ID — only ever copied from an actual Orca
   * receipt (result.mutation.requestId or error data). Never generated
   * locally; absent when no receipt was observed.
   */
  requestId?: string;
  kind: OpKind;
  /** 'unresolved' until a receipt proves an outcome. Unknown values fold to 'unresolved'. */
  state: 'unresolved' | 'resolved';
  outcome?: OpOutcome;
  /** For reply/resume: the target message ID, recorded before the call. */
  messageId?: string;
  /** For ack: the delivery the intent was recorded against, before the call. */
  deliveryId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryMessagePointer {
  id: string;
  type: string;
  taskId?: string;
  dispatchId?: string;
}

export interface DeliveryPointer {
  deliveryId: string;
  messages: DeliveryMessagePointer[];
  /** Message IDs proven handled (reply receipt, or processed evidence). */
  handled: string[];
  receivedAt: string;
}

export interface MailboxState {
  schemaVersion: 1;
  /** Set once a consumer_fenced receipt is observed; stops old authority. */
  fenced?: { code: string; since: string };
  /** Durable native question awaiting an answer; resumable by messageId. */
  pendingQuestion?: { messageId: string; since: string };
  /** The current unacknowledged FIFO delivery, replayed by native check. */
  delivery?: DeliveryPointer;
}

const STATE_FILE = 'state.json';
const JOURNAL_FILE = 'journal.jsonl';
const LOCK_DIR = '.lock';
const LOCK_PID_FILE = 'pid';
const RECLAIM_GATE = '.lock-reclaim';
const LOCK_ACQUIRE_MS = 15_000;
const LOCK_POLL_MS = 40;
/** Grace period for a lock dir whose pid file is not yet written; also the
 *  empty-gate grace between a reclaimer's mkdir and its owner-file write. */
const LOCK_PID_GRACE_MS = 1_000;
/** Exact gate owner-file shape: owner-<pid>-<uuid>. Never reused across claims. */
const RECLAIM_OWNER = /^owner-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const EMPTY_STATE: MailboxState = { schemaVersion: 1 };
/** Canonical record guard for this package; import it instead of re-guarding. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function hasFsCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasFsCode(error, 'EPERM');
  }
}

/**
 * Stricter than isPidAlive: true only on a positive ESRCH ("no such
 * process"). This is the only signal that authorizes unlinking a named
 * gate owner file — EPERM, other errors, and unknown PIDs never do.
 */
function isPidProvablyDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasFsCode(error, 'ESRCH');
  }
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}


/**
 * Strictly validate a parsed state snapshot. Anything that does not match
 * the schemaVersion-1 shape throws: corrupt durable intent must block, not
 * reset to a clean slate.
 */
function parseState(parsed: unknown, file: string): MailboxState {
  if (!isRecord(parsed)) {
    throw new Error(`mailbox state file is not an object: ${file}`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`mailbox state has unsupported schemaVersion: ${file}`);
  }
  const state: MailboxState = { schemaVersion: 1 };
  if (parsed.fenced !== undefined) {
    const f = parsed.fenced;
    if (!isRecord(f) || !nonEmptyString(f.code) || !nonEmptyString(f.since)) {
      throw new Error(`mailbox state has a malformed fenced pointer: ${file}`);
    }
    state.fenced = { code: f.code, since: f.since };
  }
  if (parsed.pendingQuestion !== undefined) {
    const q = parsed.pendingQuestion;
    if (!isRecord(q) || !nonEmptyString(q.messageId) || !nonEmptyString(q.since)) {
      throw new Error(`mailbox state has a malformed pendingQuestion pointer: ${file}`);
    }
    state.pendingQuestion = { messageId: q.messageId, since: q.since };
  }
  if (parsed.delivery !== undefined) {
    const d = parsed.delivery;
    if (
      !isRecord(d) ||
      !nonEmptyString(d.deliveryId) ||
      !Array.isArray(d.messages) ||
      !Array.isArray(d.handled) ||
      !nonEmptyString(d.receivedAt)
    ) {
      throw new Error(`mailbox state has a malformed delivery pointer: ${file}`);
    }
    const messages: DeliveryMessagePointer[] = [];
    for (const m of d.messages) {
      if (!isRecord(m) || !nonEmptyString(m.id) || !nonEmptyString(m.type)
        || (m.taskId !== undefined && !nonEmptyString(m.taskId))
        || (m.dispatchId !== undefined && !nonEmptyString(m.dispatchId))) {
        throw new Error(`mailbox state has a malformed delivery message pointer: ${file}`);
      }
      messages.push({
        id: m.id,
        type: m.type,
        ...(nonEmptyString(m.taskId) ? { taskId: m.taskId } : {}),
        ...(nonEmptyString(m.dispatchId) ? { dispatchId: m.dispatchId } : {}),
      });
    }
    const handled: string[] = [];
    for (const h of d.handled) {
      if (!nonEmptyString(h)) {
        throw new Error(`mailbox state has a malformed handled marker: ${file}`);
      }
      handled.push(h);
    }
    state.delivery = { deliveryId: d.deliveryId, messages, handled, receivedAt: d.receivedAt };
  }
  return state;
}

/** Write `content` to `file` and fsync before returning. */
function writeFileSyncDurable(file: string, content: string, mode: number): void {
  const fd = fs.openSync(file, 'w', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Best-effort directory fsync so a rename is durable. Never throws. */
function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* some filesystems cannot fsync directories; the rename itself is atomic */
  }
}

export class MailboxStore {
  readonly dir: string;
  /**
   * In-process FIFO per store directory. Same-actor instances in this
   * process share one queue; different actor dirs serialize independently.
   */
  private static readonly chains = new Map<string, Promise<void>>();

  constructor(stateDir: string) {
    this.dir = stateDir;
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.dir, 0o700);
    } catch {
      /* platform without POSIX modes */
    }
  }

  readState(): MailboxState {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(this.dir, STATE_FILE), 'utf8');
    } catch (error) {
      if (hasFsCode(error, 'ENOENT')) return { ...EMPTY_STATE };
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`mailbox state file is not valid JSON: ${path.join(this.dir, STATE_FILE)}`);
    }
    return parseState(parsed, path.join(this.dir, STATE_FILE));
  }

  /** Atomic + durable write: fsync'd tmp file in the same dir, then rename. */
  writeState(state: MailboxState): void {
    this.ensureDir();
    const target = path.join(this.dir, STATE_FILE);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSyncDurable(tmp, `${JSON.stringify(state, null, 2)}\n`, 0o600);
    fs.renameSync(tmp, target);
    fsyncDir(this.dir);
  }

  /**
   * Read-folded journal: later lines with the same opId supersede earlier
   * ones, so appending an updated entry is the update mechanism. Strict: a
   * malformed non-final line THROWS (unknown intent must never be dropped);
   * only a torn final line — a crash mid-append — is skipped.
   */
  readJournal(): JournalEntry[] {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(this.dir, JOURNAL_FILE), 'utf8');
    } catch (error) {
      if (hasFsCode(error, 'ENOENT')) return [];
      throw error;
    }
    const file = path.join(this.dir, JOURNAL_FILE);
    const lines = raw.split('\n');
    const last = lines.length - 1;
    const byId = new Map<string, JournalEntry>();
    for (let i = 0; i <= last; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        if (i === last && !raw.endsWith('\n')) continue; // torn tail after a crash
        throw new Error(`mailbox journal has a corrupt line ${i + 1}: ${file}`);
      }
      if (!isRecord(entry) || !nonEmptyString(entry.opId) || !nonEmptyString(entry.kind)) {
        throw new Error(`mailbox journal entry ${i + 1} is missing opId/kind: ${file}`);
      }
      const e = entry as Record<string, unknown>;
      const folded: JournalEntry = {
        opId: e.opId as string,
        kind: e.kind as OpKind,
        // An unrecognized state fails closed as unresolved: an op whose
        // outcome cannot be read must never reopen mutation admission.
        state: e.state === 'resolved' ? 'resolved' : 'unresolved',
        ...(nonEmptyString(e.requestId) ? { requestId: e.requestId } : {}),
        ...(nonEmptyString(e.outcome) ? { outcome: e.outcome as OpOutcome } : {}),
        ...(nonEmptyString(e.messageId) ? { messageId: e.messageId } : {}),
        ...(nonEmptyString(e.deliveryId) ? { deliveryId: e.deliveryId } : {}),
        createdAt: nonEmptyString(e.createdAt) ? e.createdAt : '',
        updatedAt: nonEmptyString(e.updatedAt) ? e.updatedAt : '',
      };
      byId.set(folded.opId, folded);
    }
    return [...byId.values()];
  }

  /** Append + fsync. Callers journal intent BEFORE any native mutation. */
  appendJournal(entry: JournalEntry): void {
    this.ensureDir();
    const file = path.join(this.dir, JOURNAL_FILE);
    const fd = fs.openSync(file, 'a', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  updateJournal(opId: string, patch: Partial<JournalEntry>): void {
    const entries = this.readJournal();
    const current = entries.find((e) => e.opId === opId);
    if (!current) return;
    this.appendJournal({ ...current, ...patch, opId, updatedAt: new Date().toISOString() });
  }

  unresolvedOps(): JournalEntry[] {
    return this.readJournal().filter((e) => e.state === 'unresolved');
  }

  /**
   * Serialize a block of work: FIFO per store dir within this process, then
   * the cross-process mkdir lock. There is deliberately no reentrancy
   * shortcut — a call that truly nests another withLock on the same dir
   * would wait on itself, so callers never nest.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.dir);
    const prev = MailboxStore.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    MailboxStore.chains.set(key, tail);
    await prev.catch(() => {});
    try {
      await this.acquireLock();
      try {
        return await fn();
      } finally {
        this.releaseLock();
      }
    } finally {
      release();
      if (MailboxStore.chains.get(key) === tail) {
        MailboxStore.chains.delete(key);
      }
    }
  }

  /**
   * Atomic mkdir spin-lock. Polls asynchronously: a synchronous spin would
   * starve the event loop and deadlock the lock holder's in-flight command.
   * A stale lock (dead owner PID, or a lock dir with no pid file older than
   * the startup grace window) is reclaimed ONLY by atomically renaming it
   * out of the way — a losing reclaimer's rename fails and it simply waits,
   * so ownership can never be silently seized from a live holder.
   */
  private async acquireLock(): Promise<void> {
    this.ensureDir();
    const lockDir = path.join(this.dir, LOCK_DIR);
    const deadline = Date.now() + LOCK_ACQUIRE_MS;
    const gate = path.join(this.dir, RECLAIM_GATE);
    for (;;) {
      try {
        if (this.reclaimGateHeld(gate)) {
          if (Date.now() >= deadline) throw new Error('mailbox lock acquire timed out');
          await delay(LOCK_POLL_MS);
          continue;
        }
        fs.mkdirSync(lockDir, { mode: 0o700 });
        const created = fs.statSync(lockDir);
        fs.writeFileSync(path.join(lockDir, LOCK_PID_FILE), String(process.pid), { mode: 0o600, flag: 'wx' });
        const current = fs.statSync(lockDir);
        if (current.ino !== created.ino || current.dev !== created.dev) continue;
        if (this.reclaimGateHeld(gate)) {
          this.releaseLock();
          continue;
        }
        return;
      } catch (error) {
        if (!hasFsCode(error, 'EEXIST')) throw error;
      }
      let holder = 0;
      let holderKnown = false;
      try {
        holder = Number.parseInt(fs.readFileSync(path.join(lockDir, LOCK_PID_FILE), 'utf8').trim(), 10);
        holderKnown = Number.isFinite(holder) && holder > 0;
      } catch {
        holderKnown = false;
      }
      if (holderKnown && !isPidAlive(holder)) {
        this.reclaimStaleLock(lockDir);
        continue;
      }
      if (!holderKnown) {
        // No readable pid: either the holder just created the dir and has not
        // written its pid yet, or it crashed in between. Reclaim only when the
        // lock dir provably predates the startup grace window.
        try {
          const age = Date.now() - fs.statSync(lockDir).mtimeMs;
          if (age > LOCK_PID_GRACE_MS) {
            this.reclaimStaleLock(lockDir);
            continue;
          }
        } catch {
          continue; // lock dir vanished; retry mkdir
        }
      }
      if (Date.now() >= deadline) {
        throw new Error('mailbox lock acquire timed out');
      }
      await delay(LOCK_POLL_MS);
    }
  }

  /**
   * Serialize stale reapers; recheck ownership while new claimants are gated.
   * The gate is a directory held by a unique owner-<pid>-<uuid> file: a
   * reaper that dies mid-gate leaves recoverable residue instead of
   * permanently wedging the lock.
   */
  private reclaimStaleLock(lockDir: string): boolean {
    const gate = path.join(this.dir, RECLAIM_GATE);
    const ownerName = `owner-${process.pid}-${randomUUID()}`;
    if (!this.claimGate(gate, ownerName)) return false;
    try {
      let holder = 0;
      try {
        holder = Number(fs.readFileSync(path.join(lockDir, LOCK_PID_FILE), 'utf8').trim());
      } catch {
        if (Date.now() - fs.statSync(lockDir).mtimeMs <= LOCK_PID_GRACE_MS) return false;
      }
      if (Number.isInteger(holder) && holder > 0 && isPidAlive(holder)) return false;
      const salvage = `${lockDir}.stale-${process.pid}-${Date.now()}`;
      fs.renameSync(lockDir, salvage);
      fs.rmSync(salvage, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (hasFsCode(error, 'ENOENT')) return false;
      throw error;
    } finally {
      this.releaseGate(gate, ownerName);
    }
  }

  /**
   * Claim the reclaim gate by atomically creating a private directory and
   * proving ownership: verify the directory is still the inode we created
   * before and after writing our uniquely-named owner file, and that our
   * file is its sole entry — never join or mutate an existing gate. An
   * existing gate is only ever tidied by reclaimGateHeld (proven-dead owner
   * files removed, empty directories removed by rmdir arbitration), never
   * claimed in place. Returns false when another reaper holds the gate.
   */
  private claimGate(gate: string, ownerName: string): boolean {
    for (let attempts = 0; attempts < 16; attempts += 1) {
      try {
        fs.mkdirSync(gate, { mode: 0o700 });
      } catch (error) {
        if (!hasFsCode(error, 'EEXIST')) throw error;
        if (this.reclaimGateHeld(gate)) return false;
        continue;
      }
      let created: fs.Stats;
      try {
        created = fs.statSync(gate);
      } catch (error) {
        if (hasFsCode(error, 'ENOENT')) continue;
        throw error;
      }
      try {
        fs.writeFileSync(path.join(gate, ownerName), '', { mode: 0o600, flag: 'wx' });
      } catch (error) {
        if (hasFsCode(error, 'ENOENT') || hasFsCode(error, 'ENOTDIR')) continue; // gate vanished mid-claim
        throw error;
      }
      try {
        const current = fs.statSync(gate);
        const sole = fs.readdirSync(gate);
        if (current.ino !== created.ino || current.dev !== created.dev
          || sole.length !== 1 || sole[0] !== ownerName) {
          // Lost the identity race: remove only our own marker, try to
          // free the directory by rmdir arbitration, and retry fresh.
          try { fs.unlinkSync(path.join(gate, ownerName)); } catch { /* already gone */ }
          this.tryRemoveEmptyGate(gate);
          continue;
        }
      } catch (error) {
        if (hasFsCode(error, 'ENOENT')) continue;
        throw error;
      }
      return true;
    }
    return false;
  }

  /**
   * True when a reaper currently holds the gate (a live or unverifiable
   * owner file, or an empty directory still inside its mkdir→owner-file
   * grace window). False when the gate is absent, was fully reclaimed here,
   * or is empty past the grace window (rmdir is the arbiter — only whoever
   * actually removes it may proceed to mkdir). Regular files, symlinks,
   * non-file entries and unknown names fail closed with the offending
   * path; they are never erased automatically.
   */
  private reclaimGateHeld(gate: string): boolean {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(gate);
    } catch (error) {
      if (hasFsCode(error, 'ENOENT')) return false;
      throw error;
    }
    if (!st.isDirectory()) {
      throw new Error(
        `mailbox reclaim gate is not a directory (leftover or foreign file): ${gate} — inspect and remove it manually`,
      );
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(gate, { withFileTypes: true });
    } catch (error) {
      if (hasFsCode(error, 'ENOENT')) return false;
      throw error;
    }
    for (const entry of entries) {
      const match = RECLAIM_OWNER.exec(entry.name);
      if (match === null || !entry.isFile()) {
        throw new Error(
          `mailbox reclaim gate contains an unrecognized entry: ${path.join(gate, entry.name)} — inspect and remove it manually`,
        );
      }
      const ownerPid = Number.parseInt(match[1], 10);
      if (ownerPid <= 0) {
        throw new Error(
          `mailbox reclaim gate contains an unrecognized entry: ${path.join(gate, entry.name)} — inspect and remove it manually`,
        );
      }
      if (!isPidProvablyDead(ownerPid)) return true;
      try {
        fs.unlinkSync(path.join(gate, entry.name));
      } catch (error) {
        if (!hasFsCode(error, 'ENOENT')) throw error;
      }
    }
    if (entries.length === 0 && Date.now() - st.mtimeMs <= LOCK_PID_GRACE_MS) return true;
    return !this.tryRemoveEmptyGate(gate);
  }

  /**
   * Remove the gate directory only while it is empty; rmdir is the arbiter,
   * so ENOTEMPTY means another claim landed and the directory stays.
   */
  private tryRemoveEmptyGate(gate: string): boolean {
    try {
      fs.rmdirSync(gate);
      return true;
    } catch (error) {
      if (
        hasFsCode(error, 'ENOENT')
        || hasFsCode(error, 'ENOTEMPTY')
        || hasFsCode(error, 'EEXIST')
      ) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Release the gate by unlinking only our own owner file, then rmdir the
   * directory — never recursively: if an unexpected entry remains, the
   * directory is left for the next claimant's bounded tidy.
   */
  private releaseGate(gate: string, ownerName: string): void {
    try {
      fs.unlinkSync(path.join(gate, ownerName));
    } catch {
      /* our marker already gone: nothing of ours to release */
    }
    this.tryRemoveEmptyGate(gate);
  }

  /**
   * Remove our lock only while its pid file still names this process — if a
   * reclaimer already took the dir, deleting it would release a lock owned
   * by somebody else.
   */
  private releaseLock(): void {
    const lockDir = path.join(this.dir, LOCK_DIR);
    try {
      const holder = Number.parseInt(
        fs.readFileSync(path.join(lockDir, LOCK_PID_FILE), 'utf8').trim(),
        10,
      );
      if (holder !== process.pid) return;
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* pid file already gone: nothing of ours to release */
    }
  }
}
