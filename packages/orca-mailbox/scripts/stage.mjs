import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const kitRoot = path.dirname(path.dirname(packageRoot));
const dist = path.join(packageRoot, 'dist');
const metadata = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));

for (const runtime of ['pi', 'omp']) {
  const target = path.join(kitRoot, 'build', 'orca-mailbox', runtime);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(dist, path.join(target, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({
    name: `@intec/orca-mailbox-${runtime}`,
    version: metadata.version,
    type: 'module',
    main: 'index.js',
    bin: { 'orca-mailbox': 'dist/cli.js' },
    pi: { extensions: ['./index.js'] },
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(target, 'index.js'),
    `// intec-managed Orca mailbox ${runtime} adapter\nexport { default } from './dist/adapters/${runtime}.js';\n`);
}

// Skill-only harnesses use the same compiled CLI; no source-checkout dependency.
const skillRuntime = path.join(kitRoot, 'skills', 'orca-plan-coordinator', 'runtime');
fs.rmSync(skillRuntime, { recursive: true, force: true });
fs.mkdirSync(skillRuntime, { recursive: true });
fs.cpSync(dist, path.join(skillRuntime, 'dist'), { recursive: true });
fs.writeFileSync(path.join(skillRuntime, 'package.json'), JSON.stringify({
  name: metadata.name, version: metadata.version, type: 'module',
  main: 'dist/index.js', bin: { 'orca-mailbox': 'dist/cli.js' },
}, null, 2) + '\n');
