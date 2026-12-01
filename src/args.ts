export interface ParsedArgs {
  cmd: string | undefined;
  positional: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS: Record<string, true> = {
  agent: true, skill: true, home: true, type: true, cwd: true, role: true,
  'brief-file': true, project: true, model: true, effort: true, name: true, after: true, port: true,
  host: true, lines: true,
};

/** Minimal parser: `intec <cmd> [pos] [--flag | --flag=v | --flag v]`. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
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
      } else {
        const key = a.slice(2);
        if (VALUE_FLAGS[key] === true) {
          const value = argv[i + 1];
          if (!value || value.startsWith('--')) throw new Error(`--${key} requires a value`);
          flags[key] = value;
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
  return { cmd, positional, flags };
}

export function csvFlag(v: string | boolean | undefined): string[] | undefined {
  return typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
}
