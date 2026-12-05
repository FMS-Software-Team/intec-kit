import { describe, it, expect } from 'vitest';
import { SSE_MAX_COALESCED, SSE_MAX_PENDING_BYTES, SseClient, type SseDropReason, type SseSink } from '../src/dashboard/sse.js';

/**
 * A sink with a switch for backpressure: `accepting = false` makes every `write` return `false`,
 * exactly what Node's `res.write` does once the socket is above its high-water mark.
 */
function fakeSink(options: { accepting?: boolean } = {}): {
  sink: SseSink;
  writes: string[];
  drops: SseDropReason[];
  ended: () => boolean;
  drain: () => void;
  setAccepting: (value: boolean) => void;
} {
  const writes: string[] = [];
  const drops: SseDropReason[] = [];
  let ended = false;
  let accepting = options.accepting ?? true;
  let drainHandler: (() => void) | null = null;
  const sink: SseSink = {
    write: (chunk) => {
      writes.push(chunk);
      return accepting;
    },
    end: () => {
      ended = true;
      accepting = false;
    },
    onDrain: (listener) => {
      drainHandler = listener;
    },
  };
  return {
    sink,
    writes,
    drops,
    ended: () => ended,
    drain: () => {
      accepting = true;
      drainHandler?.();
    },
    setAccepting: (value) => {
      accepting = value;
    },
  };
}

function client(fake: ReturnType<typeof fakeSink>, options: { maxPendingBytes?: number; maxCoalesced?: number } = {}): SseClient {
  return new SseClient(fake.sink, { session: 'session-token', onDrop: (reason) => fake.drops.push(reason), ...options });
}

describe('SseClient backpressure', () => {
  it('writes straight through while the socket accepts data', () => {
    const fake = fakeSink();
    const sse = client(fake);
    sse.send('data: one\n\n');
    sse.send('data: two\n\n');
    expect(fake.writes).toEqual(['data: one\n\n', 'data: two\n\n']);
    expect(sse.isBlocked).toBe(false);
    expect(sse.pendingBytes).toBe(0);
    expect(fake.drops).toEqual([]);
  });

  it('holds one frame, replaces it with the newest, and flushes it on drain', () => {
    const fake = fakeSink();
    const sse = client(fake);
    sse.send('data: held\n\n');
    expect(fake.writes).toEqual(['data: held\n\n']);

    // The first write dropped the socket below zero, so the following frames only replace each other.
    fake.setAccepting(false);
    sse.send('data: first\n\n');
    expect(sse.isBlocked).toBe(true);
    sse.send('data: second\n\n');
    sse.send('data: third\n\n');
    expect(fake.writes).toEqual(['data: held\n\n', 'data: first\n\n']);
    expect(sse.pendingBytes).toBe(Buffer.byteLength('data: third\n\n'));

    fake.drain();
    expect(fake.writes).toEqual(['data: held\n\n', 'data: first\n\n', 'data: third\n\n']);
    expect(sse.pendingBytes).toBe(0);
    expect(fake.drops).toEqual([]);
  });

  it('does not count a blocked stretch after a clean drain as a third coalesced frame', () => {
    const fake = fakeSink({ accepting: false });
    const sse = client(fake);
    sse.send('data: 1\n\n');
    sse.send('data: 2\n\n');
    fake.drain();
    expect(fake.writes).toEqual(['data: 1\n\n', 'data: 2\n\n']);
    expect(sse.isBlocked).toBe(false);

    // The same amount of coalescing again: only the blocked stretch that just ended should count.
    fake.setAccepting(false);
    sse.send('data: 3\n\n');
    expect(sse.isBlocked).toBe(true);
    sse.send('data: 4\n\n');
    sse.send('data: 5\n\n');
    expect(sse.isClosed).toBe(false);
    fake.drain();
    expect(fake.writes).toEqual(['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n', 'data: 5\n\n']);
    expect(fake.drops).toEqual([]);
  });

  it('drops a client that stays blocked for more than two coalesced frames', () => {    const fake = fakeSink({ accepting: false });
    const sse = client(fake);
    for (let tick = 1; tick <= 100; tick += 1) sse.send(`data: tick-${tick}\n\n`);
    // One write handed to the socket, then the client was cut off instead of queueing 100 frames.
    expect(fake.writes).toEqual(['data: tick-1\n\n']);
    expect(fake.drops).toEqual(['slow']);
    expect(fake.ended()).toBe(true);
    expect(sse.pendingBytes).toBe(0);
    expect(SSE_MAX_COALESCED).toBe(2);
  });

  it('never holds a frame bigger than the byte cap', () => {
    const fake = fakeSink({ accepting: true });
    const sse = client(fake, { maxPendingBytes: 8 });
    sse.send('small');
    fake.setAccepting(false);
    // This write is handed to the socket and reports backpressure; the next one would be held.
    sse.send('data: one\n\n');
    expect(sse.isBlocked).toBe(true);
    sse.send('data: 0123456789\n\n');
    expect(fake.drops).toEqual(['slow']);
    expect(sse.pendingBytes).toBe(0);
    expect(SSE_MAX_PENDING_BYTES).toBe(4 * 1024 * 1024);
  });

  it('skips the keepalive while the socket is blocked', () => {
    const fake = fakeSink({ accepting: false });
    const sse = client(fake);
    sse.send('data: one\n\n');
    sse.keepalive(': keepalive\n\n');
    sse.keepalive(': keepalive\n\n');
    expect(fake.writes).toEqual(['data: one\n\n']);
    fake.drain();
    sse.keepalive(': keepalive\n\n');
    expect(fake.writes).toEqual(['data: one\n\n', ': keepalive\n\n']);
  });

  it('closes once, reporting an error sink, and ignores later frames', () => {
    const writes: string[] = [];
    const drops: SseDropReason[] = [];
    let ends = 0;
    const sse = new SseClient({
      write: (chunk) => {
        writes.push(chunk);
        throw new Error('socket closed');
      },
      end: () => {
        ends += 1;
      },
      onDrain: () => {},
    }, { onDrop: (reason) => drops.push(reason) });
    sse.send('data: one\n\n');
    sse.send('data: two\n\n');
    sse.close('slow');
    expect(writes).toHaveLength(1);
    expect(ends).toBe(1);
    expect(drops).toEqual(['error']);
    expect(sse.isClosed).toBe(true);
  });
});
