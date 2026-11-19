import { defaultExec, type Exec } from './orca.js';
import type { ChatPort } from './types.js';

export class Chat implements ChatPort {
  constructor(
    private readonly command = 'openmausbot',
    private readonly exec: Exec = defaultExec,
  ) {}

  async send(thread: string, text: string, sendId: string): Promise<void> {
    const result = await this.exec(
      this.command,
      ['send', '--thread', thread, '--text', text, '--send-id', sendId],
      { timeoutMs: 60_000 },
    );
    if (result.code !== 0) {
      throw new Error(`openmausbot send failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
  }
}
