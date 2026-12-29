import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dist, tui } from './hosts/host.mjs';
import { cwd, plugin } from './hosts/session.mjs';

const { InteractiveMode, SessionManager, SettingsManager, createAgentSessionRuntime, createAgentSessionServices,
  createAgentSessionFromServices } = await import(dist + 'index.js');
const { ProcessTerminal, setCapabilityOverrides } = await import(tui + 'index.js');
const agentDir = process.env.PI_CODING_AGENT_DIR;
// Listed first, the spinner has to obtain the real TUI before the main entry binds it.
const spinner = join(plugin, '..', 'spinner.ts');
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ terminalTheme: false, quietStartup: true }));
mkdirSync(join(cwd, '.pi'), { recursive: true });
writeFileSync(join(cwd, '.pi/settings.json'), JSON.stringify({ expandedPreviewMaxLines: 17 }));
const blocker = join(agentDir, 'delay.mjs');
writeFileSync(blocker, 'export default pi => pi.on("session_start", event => globalThis.waitForFrame(event.reason))');
const history = SessionManager.create(cwd);
const append = message => history.appendMessage({ timestamp: Date.now(), ...message });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (content, stopReason = 'stop') => append({
  role: 'assistant', content, stopReason, usage, api: 'openai-completions', provider: 'sample', model: 'sample',
});
append({ role: 'user', content: 'HISTORY_START' });
assistant([{ type: 'text', text: Array.from({ length: 38 }, (_, i) => 'row-' + i).join('\n') }]);
for (const id of ['one', 'two']) {
  assistant([{ type: 'toolCall', id, name: 'read', arguments: { path: id + '.ts' } }], 'toolUse');
  append({ role: 'toolResult', toolName: 'read', toolCallId: id, content: [{ type: 'text', text: '§314§ read result' }], isError: true });
}
const offline = 'mcp__offline__search';
for (const id of ['offline', 'three', 'four']) {
  if (id !== 'four') assistant([{ type: 'text', text: 'separator-' + id }]);
  const name = id === 'offline' ? offline : 'read';
  const args = name === offline ? { query: 'needle' } : { path: id + '.ts' };
  assistant([{ type: 'toolCall', id, name, arguments: args }], 'toolUse');
  const text = name === offline ? '§315§ offline result' + '\nmore'.repeat(10) :
    Array.from({ length: 20 }, (_, i) => 'sample-' + id + '-' + i).join('\n');
  append({ role: 'toolResult', toolName: name, toolCallId: id, content: [{ type: 'text', text }], isError: false });
}
assistant([{ type: 'thinking', thinking: 'previous thought' }, { type: 'text', text: 'HISTORY_END' }]);
const forkId = append({ role: 'user', content: 'FORK_HERE' });
assistant([{ type: 'text', text: 'AFTER_FORK' }]);
const path = history.getSessionFile();
const create = async ({ sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }), resourceLoaderOptions: {
    noExtensions: true, additionalExtensionPaths: [blocker, spinner, plugin], noThemes: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true,
  } });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
  return { ...created, services, diagnostics: [] };
};
const frames = [];
ProcessTerminal.prototype.write = data => frames.push(data);
const terminal = Object.assign(new ProcessTerminal(), {
  start() {}, stop() {}, hideCursor() {}, showCursor() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
});
Object.defineProperties(terminal, { columns: { value: 90 }, rows: { value: 18 } });
const runtime = await createAgentSessionRuntime(create, { cwd, agentDir, sessionManager: history });
const tuiMode = process.argv[2] || 'regular';
const mode = new InteractiveMode(runtime, { terminal, tuiMode });
const settle = () => new Promise(resolve => setTimeout(resolve, 65));
const phases = [];
globalThis.waitForFrame = async reason => {
  const start = frames.length;
  mode.ui.requestRender(true);
  await settle();
  if (tuiMode === 'fullscreen') {
    mode.transcriptScrollView.scrollTo(0, { disableFollow: true });
    mode.ui.requestRender(true);
    await settle();
    mode.transcriptScrollView.scrollToEnd();
    mode.ui.requestRender(true);
    await settle();
  }
  const output = frames.slice(start).join('');
  phases.push({ reason, output });
};
let restoreIO;
try {
  for (const [name, run] of [
    ['startup', () => mode.init()],
    ['reload', () => mode.handleReloadCommand()],
    ['new', () => mode.handleClearCommand()],
    ['resume', () => mode.handleResumeSession(path)],
    ['fork', () => runtime.fork(forkId)],
  ]) {
    const before = phases.length;
    mode.toolOutputExpanded = true;
    await run();
    await settle();
    assert.equal(phases.length, before + 1, name);
    const { reason, output } = phases.at(-1);
    const lines = mode.chatContainer.render(90).join('\n');
    assert.equal(reason, name);
    mode.showWorkingStatusIndicator();
    assert.match(mode.statusContainer.render(90).join('\n'), /·/, name + ': native spinner');
    mode.clearStatusIndicator();
    if (['reload', 'resume', 'fork'].includes(name)) {
      assert.ok(output.includes('HISTORY_START') && output.includes('HISTORY_END'), name + ': history not drawn before binding');
      assert.ok(!output.includes('❯'), name + ': prompt unexpectedly decorated before binding');
      if (tuiMode === 'regular') {
        assert.ok(output.includes('read result'), name + ': missing pre-bind tool output');
        assert.ok(output.includes('offline result'), name + ': missing offline tool output');
      }
    } else assert.ok(!output.includes('HISTORY_START'));
    assert.ok(!/§31[45]§|\x1b\]8686;/.test(frames.join('')), name + ': private marker reached terminal');
    if (name === 'new') assert.doesNotMatch(lines, /HISTORY/);
    else {
      assert.match(lines, /HISTORY_END/);
      assert.match(lines, /❯/);
      const row = mode.chatContainer.children.find(child => child.toolName === offline);
      assert.ok(row);
      assert.deepEqual([lines.includes('§315§'), (lines.match(/sample-/g) ?? []).length], [false, 34], name);
      const expanded = row.render(90);
      row.setExpanded(false);
      assert.notDeepEqual(row.render(90), expanded);
      row.setExpanded(true);
      mode.setToolsExpanded(false);
      assert.match(mode.chatContainer.render(90).join('\n'), /Read 2 files/);
      assert.ok(mode.session.messages.some(message => message.role === 'toolResult' && message.content[0].text === '§314§ read result'));
      if (name === 'fork') assert.doesNotMatch(lines, /AFTER_FORK/);
    }
  }
  // Another theme, in the way an extension or /settings sets it: every row must look as if drawn for the first time,
  // also where there are only messages.
  const { ui } = mode.session.extensionRunner.createContext(), chat = mode.chatContainer;
  const drawn = () => chat.render(90).join('\n').replaceAll('\x1b[39m', '');
  for (const [name, withTools] of [['light', true], ['dark', false], ['light', false], ['dark', true]]) {
    const rebuild = () => {
      mode.rebuildChatFromMessages();
      if (!withTools) for (const row of [...chat.children]) if (row.tools || row.toolName) chat.removeChild(row);
    };
    rebuild();
    const before = drawn();
    assert.ok(ui.setTheme(name).success);
    const kept = drawn();
    rebuild();
    assert.notEqual(kept, before, name);
    assert.equal(kept, drawn(), name);
  }
  mode.rebuildChatFromMessages();
  if (tuiMode === 'regular') {
    restoreIO = captureFocusIO();
    const start = frames.length;
    async function checkFocus(label) {
      await settle();
      const sequences = [...frames.slice(start).join('').matchAll(/\x1b\[\?1004([hl])/g)];
      assert.equal(sequences.at(-1)?.[1], 'h', label);
    }
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ theme: 'system', terminalTheme: true, quietStartup: true }));
    await mode.handleReloadCommand();
    await checkFocus('regular focus enabled');
    // In fullscreen mode Pi would open the file on a click that is to open the row.
    setCapabilityOverrides({ hyperlinks: true });
    mode.setToolsExpanded(true);
    const link = `\x1b]8;;${pathToFileURL(join(cwd, 'three.ts')).href}\x1b\\three.ts\x1b]8;;\x1b\\`;
    const isLinked = () => {
      const lines = mode.chatContainer.render(90).join('\n');
      assert.match(lines, /three\.ts/);
      return lines.includes(link);
    };
    // Left to filter, they would make Pi draw all again when the filter goes.
    const isMarked = () => mode.chatContainer.render(90).join('\n').includes('\x1b]8686;');
    assert.ok(isLinked(), 'regular mode links the path');
    assert.ok(!isMarked(), 'and marks nothing for copies');
    assert.ok(mode.switchTuiMode('fullscreen'));
    await checkFocus('fullscreen focus enabled');
    assert.ok(!isLinked(), 'fullscreen mode does not');
    assert.ok(isMarked(), 'but marks its decoration');
    await mode.handleReloadCommand();
    await checkFocus('fullscreen reload preserves focus');
    setCapabilityOverrides({ hyperlinks: true }); // A reload takes them from the settings again.
    assert.ok(mode.switchTuiMode('regular'));
    await checkFocus('regular focus restored');
    assert.ok(isLinked(), 'and regular mode does again');
    assert.ok(!isMarked(), 'without marks');
  }
} finally {
  try {
    mode.stop();
    await runtime.dispose();
  } finally {
    restoreIO?.();
  }
}
console.log(tuiMode, 'interactive startup, reload, new, resume and fork: pre-bind frames and mounted history OK');

// Focus resync writes to stdout; Pi writes through the terminal. Record both
// in order through shutdown, without listening on the invoking terminal.
function captureFocusIO() {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const write = process.stdout.write;
  Object.defineProperty(process, 'stdin', { configurable: true, value: Object.assign(new EventEmitter(), { isTTY: true }) });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  process.stdout.write = data => { frames.push(data); return true; };
  return () => {
    Object.defineProperty(process, 'stdin', stdin);
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
    else delete process.stdout.isTTY;
    process.stdout.write = write;
  };
}
