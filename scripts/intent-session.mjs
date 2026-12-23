import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist, host, tui } from './hosts/host.mjs';
import { cwd, plugin, withSession, rowRenderers } from './hosts/session.mjs';

if (process.platform === 'win32') process.exit(0); // The stand-in helper is a shebang script.
const { ToolExecutionComponent } = await import(dist + 'index.js');
const { Container } = await import(tui + 'index.js');
const { theme } = await import(dist + 'modes/interactive/theme/theme.js');
const home = process.env.HOME;
const log = join(home, 'helper.log'), helper = join(home, 'helper.mjs');
writeFileSync(helper, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');
process.stdout.write('{"ready":true}\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, command } = JSON.parse(line);
  setTimeout(() => process.stdout.write(JSON.stringify({ id, summary: 'Label for ' + command.slice(5) }) + '\\n'), 200);
});
`);
chmodSync(helper, 0o755);
Object.assign(process.env, { PI_CC_UI_INTENT_HELPER: helper, PI_CC_UI_CACHE_DIR: join(home, 'cache') });
// Only this session's settings say so; the user file has none.
const settings = { bashIntent: 'local', terminalTheme: false };

const pids = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(Number) : [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, message) {
  for (const end = Date.now() + 10000; Date.now() < end;) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}
const plain = text => text.replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, '');
function screen() {
  const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
  let factory = () => ({ render: () => [] });
  // The spinner is listed first, so it also handles session_shutdown first.
  return { ui, options: { paths: [join(plugin, '..', 'spinner.ts'), plugin], settings, mode: 'tui', uiContext: {
    theme, notify: message => assert.fail(message), getEditorComponent: () => factory,
    setEditorComponent(next) { factory = next; next(ui, {}, {}); },
    setWidget(_, content) { if (typeof content === 'function') content(ui, theme); }, setWorkingMessage() {},
  } } };
}
let calls = 0;
function start(session, ui, command) {
  const definition = session.getToolDefinition('bash');
  const id = 'call-' + calls++;
  const row = new ToolExecutionComponent('bash', id, { command }, {}, rowRenderers(session, 'bash'), ui, cwd);
  ui.addChild(row);
  row.setArgsComplete();
  row.markExecutionStarted();
  let redraws = 0;
  const invalidate = row.invalidate;
  row.invalidate = function () { redraws++; return invalidate.call(this); };
  const text = () => plain(row.render(100).join('\n'));
  assert.doesNotMatch(text(), /Label/);
  const done = definition.execute(id, { command }, undefined, undefined, session.extensionRunner.createToolContext(id, undefined));
  return { text, done, redraws: () => redraws };
}

await withSession({ paths: [plugin], settings, mode: 'print' }, async (session, context) => {
  await session.getToolDefinition('bash').execute('x', { command: 'echo headless' }, undefined, undefined, context);
});
assert.deepEqual(pids(), [], 'no helper without a UI');

const a = screen(), b = screen();
await withSession(a.options, async first => {
  const mine = start(first, a.ui, 'echo one');
  await until(() => pids().length === 1);
  // Loading the extension for another session must leave the first helper running.
  await withSession(b.options, async second => {
    const theirs = start(second, b.ui, 'echo two');
    await until(() => /Label for two/.test(theirs.text()), 'second session label');
    await until(() => /Label for one/.test(mine.text()), 'first session label');
    assert.equal(pids().length, 2);
    await second.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await until(() => !alive(pids()[1]), 'shutdown stops its helper');
    assert.ok(alive(pids()[0]));
  });
  const late = start(first, a.ui, 'echo three');
  await late.done;
  await first.reload();
  const count = late.redraws();
  await until(() => !alive(pids()[0]), 'reload stops the old helper');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(late.redraws(), count, 'a retired request must not redraw');
  await start(first, a.ui, 'echo four').done;
  await until(() => pids().length === 3, 'the reloaded session starts its own helper');
  assert.match(readFileSync(join(home, 'cache', 'bash-intents.json'), 'utf8'), /Label for one/, 'pending labels survive a reload');
  await first.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
});
await until(() => !pids().some(alive), 'no helper outlives its session');
console.log(`${host} local labels: concurrent helpers, reload, shutdown and headless sessions OK`);
