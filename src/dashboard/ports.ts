import { execFileSync } from 'node:child_process';

/** Who holds a TCP port, so `intec web` can name it instead of a bare EADDRINUSE. */
export function portOwner(port: number): string | null {
  const attempts: { cmd: string; args: string[] }[] = [
    { cmd: 'lsof', args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pcn'] },
    { cmd: 'ss', args: ['-lptnH', `sport = :${port}`] },
  ];
  for (const attempt of attempts) {
    try {
      const out = execFileSync(attempt.cmd, attempt.args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (!out) continue;
      const pid = /(?:^|\n)p(\d+)/.exec(out)?.[1] ?? /\bpid=(\d+)/.exec(out)?.[1] ?? /\(\(\"([^"]+)\"/.exec(out)?.[1] ?? null;
      const command = /(?:^|\n)c([^\n]+)/.exec(out)?.[1] ?? /\(\("([^"]+)"/.exec(out)?.[1] ?? null;
      if (pid) return command ? `PID ${pid} (${command})` : `PID ${pid}`;
    } catch {
      // try the next tool
    }
  }
  return null;
}

export function describePortInUse(port: number): string {
  const owner = portOwner(port);
  return `port ${port} is already in use${owner ? ` by ${owner}` : ''}; stop that process or pass --port <n>`;
}
