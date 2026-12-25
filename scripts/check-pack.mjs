import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const [manifest] = JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }));
const files = new Set(manifest.files.map(file => file.path));
for (const path of readdirSync('extensions', { recursive: true })) {
  if (path.endsWith('.ts')) assert.ok(files.has(`extensions/${path.replaceAll('\\', '/')}`), `Missing module: ${path}`);
}
