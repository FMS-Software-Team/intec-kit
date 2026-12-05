import type http from 'node:http';

/**
 * One SSE client with a bounded buffer.
 *
 * A dashboard snapshot can be over a megabyte, and a slow proxy or a suspended tab can leave a
 * socket above its high-water mark for minutes. Queueing a frame per tick then grows the process
 * heap until V8 and systemd give up, so a blocked client keeps at most one frame: the newest
 * frame replaces the held one, and a client still stuck after a couple of ticks is dropped —
 * the browser reconnects and gets a fresh snapshot instead of an ever-growing backlog.
 */

/** The smallest surface a client needs; `res` implements it, a test fake can too. */
export interface SseSink {
  /** Node's `write` contract: `false` means "buffer full, wait for drain". */
  write(chunk: string): boolean;
  end(): void;
  onDrain(listener: () => void): void;
}

export type SseDropReason = 'slow' | 'error' | 'closed';

export interface SseClientOptions {
  /** Session token this stream was opened with; re-checked before every broadcast. */
  session?: string;
  /** A held frame bigger than this is worse than asking the browser to reconnect. */
  maxPendingBytes?: number;
  /** Coalesced frames one drain may pass before the client counts as dead. */
  maxCoalesced?: number;
  /** Called once, after the sink was ended, so the server can forget the client. */
  onDrop?: (reason: SseDropReason) => void;
}

export const SSE_MAX_PENDING_BYTES = 4 * 1024 * 1024;
export const SSE_MAX_COALESCED = 2;

export class SseClient {
  readonly session: string;
  private readonly sink: SseSink;
  private readonly maxPendingBytes: number;
  private readonly maxCoalesced: number;
  private readonly onDrop: ((reason: SseDropReason) => void) | undefined;
  private pending: string | null = null;
  private coalesced = 0;
  private blocked = false;
  private closed = false;

  constructor(sink: SseSink, options: SseClientOptions = {}) {
    this.sink = sink;
    this.session = options.session ?? '';
    this.maxPendingBytes = options.maxPendingBytes ?? SSE_MAX_PENDING_BYTES;
    this.maxCoalesced = options.maxCoalesced ?? SSE_MAX_COALESCED;
    this.onDrop = options.onDrop;
    sink.onDrain(() => this.flush());
  }

  /** True once the sink was ended for any reason; the server removes such a client. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** True while the socket is above its high-water mark and waiting for `drain`. */
  get isBlocked(): boolean {
    return this.blocked;
  }

  /** Bytes held for this client right now: `0` or exactly one frame. */
  get pendingBytes(): number {
    return this.pending === null ? 0 : Buffer.byteLength(this.pending);
  }

  /** Queue a frame, or replace the held one when the socket is still blocked. */
  send(frame: string): void {
    if (this.closed) return;
    if (!this.blocked) {
      this.write(frame);
      return;
    }
    this.coalesced += 1;
    if (this.coalesced > this.maxCoalesced || Buffer.byteLength(frame) > this.maxPendingBytes) {
      this.close('slow');
      return;
    }
    this.pending = frame;
  }

  /** A keepalive is only useful while the socket accepts data; a blocked one is not idle. */
  keepalive(frame: string): void {
    if (this.closed || this.blocked) return;
    this.write(frame);
  }

  /** Idempotent, and the only place the sink is ended or `onDrop` runs. */
  close(reason: SseDropReason = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = null;
    this.coalesced = 0;
    try {
      this.sink.end();
    } catch {
      // The socket may already be gone; there is nothing left to close.
    }
    this.onDrop?.(reason);
  }

  private write(frame: string): void {
    try {
      this.blocked = this.sink.write(frame) === false;
    } catch {
      this.close('error');
    }
  }

  private flush(): void {
    if (this.closed) return;
    this.blocked = false;
    this.coalesced = 0;
    const held = this.pending;
    this.pending = null;
    if (held !== null) this.write(held);
  }
}

/** Adapt a Node response to the client's sink; the client owns every write and the close. */
export function responseSink(res: http.ServerResponse): SseSink {
  return {
    write: (chunk) => res.write(chunk),
    end: () => res.end(),
    onDrain: (listener) => {
      res.on('drain', listener);
    },
  };
}
