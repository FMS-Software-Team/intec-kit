export interface ParsedArgs {
  cmd: string | undefined;
  positional: string[];
  flags: Record<string, string | boolean>;
  /** Value flags in order, so a repeatable flag (`--project a --project b`) survives. */
  repeated: Record<string, string[]>;
}

const VALUE_FLAGS: Record<string, true> = {
  agent: true, skill: true, home: true, type: true, cwd: true, role: true,
  'brief-file': true, project: true, model: true, effort: true, name: true, after: true, port: true,
  host: true, 'public-host': true, lines: true, timeout: true, interval: true, 'text-file': true, 'notify-thread': true,
  'review-rounds': true, 'review-agent': true, 'review-model': true, 'review-effort': true, 'review-timeout': true, thread: true,
  window: true, attempt: true, label: true, unset: true, url: true, reason: true,
};

function pushRepeated(into: Record<string, string[]>, key: string, value: string): void {
  const list = into[key] ?? [];
  list.push(value);
  into[key] = list;
}

/** Minimal parser: `intec <cmd> [pos] [--flag | --flag=v | --flag v]`. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};
  let i = 0;
  let cmd: string | undefined;
  while (i < argv.length) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        const key = a.slice(2, eq);
        const value = a.slice(eq + 1);
        if (VALUE_FLAGS[key] === true && !value) throw new Error(`--${key} requires a value`);
        flags[key] = value;
        pushRepeated(repeated, key, value);
      } else {
        const key = a.slice(2);
        if (VALUE_FLAGS[key] === true) {
          const value = argv[i + 1];
          if (!value || value.startsWith('--')) throw new Error(`--${key} requires a value`);
          flags[key] = value;
          pushRepeated(repeated, key, value);
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (cmd === undefined) {
      cmd = a;
    } else {
      positional.push(a);
    }
    i++;
  }
  return { cmd, positional, flags, repeated };
}

export function csvFlag(v: string | boolean | undefined): string[] | undefined {
  return typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
}
