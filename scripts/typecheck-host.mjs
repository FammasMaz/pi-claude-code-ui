import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Resolve both entry points against the fixture's own node_modules, not the root SDK.
const version = process.argv[2];
assert.ok(['1.0.1', '1.11.0'].includes(version), 'Specify Pi 1.0.1 or 1.11.0');
const fixture = join('scripts', 'hosts', version);
for (const name of ['pi-coding-agent', 'pi-tui']) {
  const path = join(fixture, 'node_modules', '@earendil-works', name, 'package.json');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, version, name);
}
const dir = mkdtempSync(join(fixture, 'typecheck-'));
try {
  cpSync('extensions', join(dir, 'extensions'), { recursive: true });
  cpSync('tsconfig.json', join(dir, 'tsconfig.json'));
  execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-p', 'tsconfig.json'], {
    cwd: dir, stdio: 'inherit',
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
