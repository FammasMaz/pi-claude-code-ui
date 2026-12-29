import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { dist, tui } from './hosts/host.mjs';
import { cwd, plugin } from './hosts/session.mjs';

// The settings panel in Pi's own interactive mode, driven through the terminal.
const { InteractiveMode, SessionManager, SettingsManager, createAgentSessionRuntime, createAgentSessionServices,
  createAgentSessionFromServices } = await import(dist + 'index.js');
const { ProcessTerminal } = await import(tui + 'index.js');
const agentDir = process.env.PI_CODING_AGENT_DIR, file = join(agentDir, 'settings.json');
const saved = () => JSON.parse(readFileSync(file, 'utf8'));
writeFileSync(file, JSON.stringify({ terminalTheme: false, quietStartup: true, thinkingFoldPreviewLines: 7, bashIntent: 'off' }));
mkdirSync(join(cwd, '.pi'), { recursive: true });
writeFileSync(join(cwd, '.pi/settings.json'), JSON.stringify({ groupToolCalls: false }));
const create = async ({ sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }), resourceLoaderOptions: {
      noExtensions: true, additionalExtensionPaths: [plugin], noThemes: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    } });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: [] };
};
ProcessTerminal.prototype.write = () => {};
let type;
const terminal = Object.assign(new ProcessTerminal(), {
  start(onInput) { type = onInput; }, stop() {}, hideCursor() {}, showCursor() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
});
Object.defineProperties(terminal, { columns: { value: 100 }, rows: { value: 40 } });
const failures = [];
process.on('unhandledRejection', error => failures.push(error));
const runtime = await createAgentSessionRuntime(create, { cwd, agentDir, sessionManager: SessionManager.create(cwd) });
const mode = new InteractiveMode(runtime, { terminal, tuiMode: process.argv[2] || 'regular' });
const plain = lines => lines.map(line => line.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, '').trimEnd());
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const chat = () => plain(mode.chatContainer.render(100)).join('\n');
const panel = () => plain(mode.editorContainer.render(100));
const value = label => new RegExp(`${label}\\s{2,}(\\S+)`).exec(panel().join('\n'))?.[1];
// Saving takes as long as it takes on a busy machine.
const eventually = async check => {
  for (const end = Date.now() + 5000; ; await settle(10)) {
    try { return check(); } catch (error) { if (Date.now() > end) throw error; }
  }
};
const DOWN = '\x1b[B', ENTER = '\r', ESC = '\x1b';
const open = async () => {
  const closed = mode.session.prompt('/cc-tools');
  await eventually(() => assert.match(panel().join('\n'), /Tool display/));
  return { closed };
};
const press = async (...keys) => { for (const key of keys) type(key); await settle(80); };
const select = async label => {
  for (let i = 0; !panel().some(line => line.startsWith(`→ ${label}`)); i++) {
    assert.ok(i < 20, label);
    await press(DOWN);
  }
};
try {
  await mode.init();
  const pasted = Array.from({ length: 60 }, (_, i) => `pasted line ${i}`).join('\n');
  type(`\x1b[200~${pasted}\x1b[201~`);
  await settle();
  assert.match(mode.editor.getText(), /\[paste #1/);

  const { closed } = await open();
  assert.equal(value('Tool style'), 'transparent');
  assert.equal(value('Thinking preview'), '7', 'a number set by hand stays on offer');
  assert.equal(value('Group tool calls'), 'off', "the project's");
  assert.equal(value('Bash labels'), 'off');
  const before = chat();
  await press(ENTER);
  await eventually(() => assert.equal(value('Tool style'), 'default'));
  await eventually(() => assert.equal(saved().toolBackground, 'default'));
  await press(ENTER, ENTER, ENTER, ENTER);
  await eventually(() => assert.equal(value('Tool style'), 'outlines', 'keys pressed faster than it is saved'));
  await eventually(() => assert.equal(saved().toolBackground, 'outlines'));
  await select('Thinking preview');
  await press(ENTER);
  await eventually(() => assert.equal(value('Thinking preview'), 'off'));
  await eventually(() => assert.equal(saved().thinkingFoldPreviewLines, 0));
  await select('Bash labels');
  await press(ENTER);
  await eventually(() => assert.equal(value('Bash labels'), saved().bashIntent, 'what is saved, though it applies later'));
  await eventually(() => assert.notEqual(saved().bashIntent, 'off'));
  assert.equal(chat(), before, 'the panel itself tells what changed');
  await select('Group tool calls');
  await press(ENTER);
  await eventually(() => assert.equal(value('Group tool calls'), 'on'));
  await eventually(() => assert.match(chat(), /Project settings override/));

  // The mouse, at the row where Pi drew it.
  const y = panel().findIndex(line => line.includes('Live output'));
  for (const kind of ['press', 'click']) {
    mode.editorContainer.handleMouse({ type: kind, button: 'left', clickCount: 1, x: 5, y, width: 100, height: panel().length });
  }
  await settle(80);
  await eventually(() => assert.equal(value('Live output'), 'on'));
  await eventually(() => assert.equal(saved().liveToolPreview, true));

  await select('Extra detail');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, '{ broken');
  await press(ENTER);
  await eventually(() => assert.equal(value('Extra detail'), 'off', 'back to what is really set'));
  await eventually(() => assert.match(chat(), /Could not save settings/));
  writeFileSync(file, text);

  await select('Follow pi theme');
  await press(ENTER);
  await eventually(() => assert.equal(saved().themeAdaptive, false));
  const cursor = () => mode.editorContainer.render(100).find(line => line.includes('→ '));
  const dark = cursor();
  mode.session.extensionRunner.createContext().ui.setTheme('light');
  await settle();
  await eventually(() => assert.notEqual(cursor(), dark, 'the panel takes the colors of a new theme'));

  await press(ESC);
  assert.doesNotMatch(panel().join('\n'), /Tool display/);
  await closed;
  assert.equal(mode.editor.getExpandedText(), pasted, 'the prompt is as it was');
  mode.editor.setText('draft');
  const reopened = await open();
  type(ESC);
  type('x');
  await reopened.closed;
  assert.equal(mode.editor.getText(), 'draftx', 'a key right after the one that closes the panel');
  mode.editor.setText('');
  await mode.session.prompt('/cc-tools status');
  await settle();
  assert.match(chat(), /Live output: on/);
  assert.doesNotMatch(panel().join('\n'), /Tool display/);

  // A session that ends with the panel open and a change on its way.
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc');
  for (const replace of [() => mode.handleReloadCommand(), () => mode.handleClearCommand()]) {
    const old = new WeakRef(globalThis[Symbol.for('pi-claude-code-ui:config:v3')].managers.get(mode.session.sessionManager));
    await open();
    await select('Extra detail');
    for (const key of [ENTER, ENTER, ENTER]) type(key);
    await replace();
    await settle(200);
    assert.doesNotMatch(panel().join('\n'), /Tool display/);
    const after = readFileSync(file, 'utf8');
    type('hello');
    await settle();
    assert.equal(mode.editor.getText(), 'hello');
    assert.equal(readFileSync(file, 'utf8'), after);
    mode.editor.setText('');
    for (let i = 0; i < 20 && old.deref(); i++) { await settle(20); collect(); }
    assert.equal(old.deref(), undefined, 'the panel does not keep the old session');
  }
  assert.deepEqual(failures, []);
} finally {
  mode.stop();
  await runtime.dispose();
}
console.log(process.argv[2] || 'regular', 'settings panel: keys, mouse, order, failure, project, theme, pasted prompt and replaced session OK');
