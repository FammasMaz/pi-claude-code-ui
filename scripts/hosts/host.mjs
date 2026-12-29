import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const host = process.env.PI_TEST_HOST;
assert.ok(['1.0.1', '1.11.0'].includes(host), 'Set PI_TEST_HOST to 1.0.1 or 1.11.0');
// Since 1.11, write takes a path as given; before, it left out a leading @ and turned Unicode spaces into plain ones.
export const plainPaths = host === '1.0.1';
const home = realpathSync(process.env.HOME);
assert.match(basename(home), /^pi-cc-test-[\w-]+$/, 'Use the isolated hosts/run.mjs launcher');
assert.equal(process.cwd(), join(home, 'project'));
assert.equal(realpathSync(process.env.PI_CODING_AGENT_DIR), join(home, 'agent'));
const root = fileURLToPath(new URL(`./${host}/node_modules/@earendil-works/`, import.meta.url));
export const dist = root + 'pi-coding-agent/dist/';
export const tui = root + 'pi-tui/dist/';
// The daily check puts the newest Pi in the place of 1.11.0.
const version = process.env.PI_TEST_VERSION || host;
const lock = JSON.parse(readFileSync(new URL(`./${host}/package-lock.json`, import.meta.url), 'utf8'));
for (const path of Object.keys(lock.packages)) {
  if (!path.includes('node_modules/@earendil-works/')) continue;
  const installed = new URL(`./${host}/${path}/package.json`, import.meta.url);
  assert.equal(JSON.parse(readFileSync(installed, 'utf8')).version, version, path);
}
