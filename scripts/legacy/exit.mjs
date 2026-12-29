import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const sdk = import.meta.resolve('@earendil-works/pi-coding-agent');
const require = createRequire(sdk);
assert.equal(require('../package.json').version, '0.79.10');
const { loadExtensions } = await import(new URL('./core/extensions/loader.js', sdk));
const { ToolExecutionComponent } = await import(sdk);
const { Loader, Container } = await import(require.resolve('@earendil-works/pi-tui'));
const entries = ['index', 'spinner'].map(name => fileURLToPath(new URL(`../../extensions/${name}.ts`, import.meta.url)));
const snapshot = () => [Loader, Container, ToolExecutionComponent].map(type => Object.getOwnPropertyDescriptors(type.prototype));
const before = snapshot();
const exits = process.listeners('exit');
const messages = [];
const original = console.error;
console.error = (...args) => messages.push(args.join(' '));
try {
  const { extensions, errors } = await loadExtensions(entries, process.env.HOME);
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 2);
  for (const ext of extensions) {
    for (const key of ['tools', 'handlers', 'commands', 'shortcuts', 'messageRenderers', 'flags']) {
      assert.equal(ext[key].size, 0, `${ext.path}: ${key}`);
    }
  }
} finally {
  console.error = original;
}
assert.equal(messages.length, 1, JSON.stringify(messages));
assert.match(messages[0], /Pi 1\.0\.1/);
assert.deepEqual(snapshot(), before);
assert.deepEqual(process.listeners('exit'), exits);
