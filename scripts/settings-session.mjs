import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist } from './hosts/host.mjs';
import { cwd, plugin, withSession, rowRenderers } from './hosts/session.mjs';

const { AgentSession, ExtensionRunner, DefaultResourceLoader, SettingsManager, SessionManager, createAgentSession } = await import(dist + 'index.js');
const agentDir = process.env.PI_CODING_AGENT_DIR;
function write(dir, previewLines, bashIntent) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ previewLines, bashIntent }));
}
write(agentDir, 3, 'off');
write(join(cwd, '.pi'), 17, 'model');
write(join(process.cwd(), '.pi'), 99, 'local');

const builds = new WeakMap(), starts = new WeakMap(), readers = new WeakMap();
function observe(pi) {
  const resolver = (_, next) => next();
  pi.registerToolRenderer(resolver);
  readers.set(resolver, () => pi.getSettings());
  pi.on('session_start', (_, ctx) => {
    starts.set(ctx.sessionManager, { trusted: ctx.isProjectTrusted(), settings: pi.getSettings() });
  });
}
// Alternative boundary: use the runner's public context after its own bindCore.
const bound = new WeakMap();
const bind = ExtensionRunner.prototype.bindCore;
ExtensionRunner.prototype.bindCore = function (actions, ...rest) {
  const result = bind.call(this, actions, ...rest);
  bound.set(this.createContext().sessionManager, actions.getSettings());
  return result;
};
// Observation only: don't replace the base table or refresh it a second time.
const proto = AgentSession.prototype;
const original = proto._refreshToolRegistry;
proto._refreshToolRegistry = function (...args) {
  if (args[0]?.includeAllExtensionTools && Array.isArray(args[0].activeToolNames)) {
    for (const ext of this.resourceLoader.getExtensions().extensions) {
      const read = readers.get(ext.toolRenderers?.find(fn => readers.has(fn)));
      if (read) builds.set(this.sessionManager, read());
    }
  }
  return original.apply(this, args);
};
const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.inMemory(),
  noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
  extensionFactories: [observe] });
const sessions = [];
async function create(settingsManager) {
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, sessionManager, settingsManager, resourceLoader: loader });
  sessions.push(session);
  return sessionManager;
}
try {
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const untrusted = await create(SettingsManager.create(cwd, agentDir, { projectTrusted: false }));
  const memory = await create(SettingsManager.inMemory({ previewLines: 8, bashIntent: 'local' }));
  const trusted = await create(SettingsManager.create(cwd, agentDir, { projectTrusted: true }));
  for (const session of sessions) await session.bindExtensions({ mode: 'rpc' });
  for (const [manager, lines, mode] of [[untrusted, 3, 'off'], [memory, 8, 'local'], [trusted, 17, 'model']]) {
    assert.deepEqual(bound.get(manager), builds.get(manager));
    assert.equal(builds.get(manager).previewLines, lines);
    assert.equal(builds.get(manager).bashIntent, mode);
  }
  assert.equal(starts.get(untrusted).trusted, false);
  assert.equal(starts.get(trusted).trusted, true);
  // Host counterexample: even when ctx is correct the shared API reads the last bound session.
  assert.deepEqual([untrusted, memory, trusted].map(m => starts.get(m).settings.previewLines), [17, 17, 17]);
  console.log('Shared loader: build snapshots 3/8/17; late API reads 17/17/17');
} finally {
  ExtensionRunner.prototype.bindCore = bind;
  proto._refreshToolRegistry = original;
  for (const session of sessions) await session.dispose();
}

// Both real entry points must share the same build and never consult the last bound API.
const spinner = join(plugin, '..', 'spinner.ts');
const { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent } = await import(dist + 'index.js');
const { Container, TuiMainScreen } = await import(dist + '../../pi-tui/dist/index.js');
const { getThemeByName, theme } = await import(dist + 'modes/interactive/theme/theme.js');
const backgrounds = () => ['userMessageBg', 'toolPendingBg', 'toolSuccessBg', 'toolErrorBg'].map(key => theme.getBgAnsi(key));
const originalColors = backgrounds();
// The host mounts these before the extension patches Container.addChild.
const earlyUi = Object.assign(new Container(), { terminal: {}, requestRender() {} });
const earlyDocument = new Container(), earlyChat = new Container();
earlyUi.addChild(earlyDocument);
earlyDocument.addChild(earlyChat);
const shared = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.inMemory(),
  noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
  additionalExtensionPaths: [spinner, plugin] });
await shared.reload();
assert.deepEqual(shared.getExtensions().errors, []);
const active = [];
async function open(settingsManager, viewTheme = theme) {
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: shared, settingsManager,
    sessionManager: SessionManager.inMemory(cwd) });
  active.push(session);
  let renders = 0, invalidations = 0;
  const ui = Object.assign(new TuiMainScreen({}), {
    requestRender() { renders++; },
    invalidate() { invalidations++; TuiMainScreen.prototype.invalidate.call(this); },
  }), notices = [], working = [];
  const document = new Container(), chat = new Container();
  ui.addChild(document);
  document.addChild(chat);
  const runner = session.extensionRunner;
  const command = (name, args) => runner.getCommand(name).handler(args, runner.createCommandContext());
  return {
    notices, command, chat, document, invalidate: () => ui.invalidate(), renders: () => renders, invalidations: () => invalidations,
    async start() {
      const errors = [];
      await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e), uiContext: {
        theme: viewTheme, getEditorComponent: () => () => ({ render: () => [] }), setEditorComponent: factory => factory(ui, {}, {}),
        notify: (message, type) => notices.push({ message, type }), setWorkingMessage: value => working.push(value),
        setWidget(_, content) { if (typeof content === 'function') content(ui, viewTheme); },
        getToolsExpanded: () => false, setToolsExpanded() {},
      } });
      assert.deepEqual(errors, []);
    },
    toolRow() {
      return new ToolExecutionComponent('read', 'same', { path: 'x' }, {}, rowRenderers(session, 'read'), ui, cwd);
    },
    bash(command) {
      const row = new ToolExecutionComponent('bash', 'same-bash', { command }, {}, rowRenderers(session, 'bash'), ui, cwd);
      row.setArgsComplete();
      row.updateResult({ content: [{ type: 'text', text: 'output' }] }, false);
      row.setExpanded(true);
      return row.render(120).join('\n');
    },
    editRow() {
      const args = { path: 'preview.ts', edits: [{ oldText: 'const before = 1;', newText: 'const after = 2;' }] };
      const row = new ToolExecutionComponent('edit', 'same-edit', args, {}, rowRenderers(session, 'edit'), ui, cwd);
      row.setArgsComplete();
      return row;
    },
    async editPreview() {
      const row = this.editRow();
      const deadline = Date.now() + 5000;
      do {
        const lines = row.render(120).join('\n');
        if (lines.includes('after')) return lines;
        await new Promise(resolve => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
      assert.fail('edit preview did not finish');
    },
    preview() {
      const row = new ToolExecutionComponent('subagent', 'list', {}, {}, rowRenderers(session, 'subagent'), ui, cwd);
      row.setArgsComplete();
      row.updateResult({ content: [], details: { mode: 'parallel', results: Array.from({ length: 30 }, (_, i) => ({ agent: `VALUE${i}`, exitCode: 0 })) } }, false);
      return row.render(120).join('\n').match(/VALUE\d+/g)?.length;
    },
    notifications: () => runner.createContext().ui,
    emit: event => runner.emit(event),
    history: (count, timestamp) => runner.emitContext(Array.from({ length: count }, () => ({ role: 'user', content: 'test', timestamp }))),
    assistant() {
      const row = new AssistantMessageComponent(undefined, true);
      document.addChild(row);
      return (message, streaming) => {
        if (message) row.updateContent(message, streaming);
        return row.render(120).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
      };
    },
    begin: () => runner.emit({ type: 'agent_start' }),
    end: () => runner.emit({ type: 'agent_end', messages: [] }),
    pending() {
      const row = this.toolRow();
      row.setArgsComplete();
      row.markExecutionStarted();
      row.render(120);
      return row;
    },
    async color() {
      await this.begin();
      await runner.emit({ type: 'turn_start', turnIndex: 0, timestamp: Date.now() });
      const text = working.at(-1);
      await this.end();
      return text;
    },
  };
}
try {
  const a = await open(SettingsManager.create(cwd, agentDir, { projectTrusted: false }));
  const b = await open(SettingsManager.inMemory({
    previewLines: 8, spinnerVerbColor: 'warning', toolBackground: 'default', diffColors: { bgAdd: '#123456' },
  }));
  let current = getThemeByName('dark');
  const switchable = new Proxy({}, { get: (_, key) => Reflect.get(current, key, current) });
  const c = await open(SettingsManager.create(cwd, agentDir, { projectTrusted: true }), switchable);
  for (const client of [a, b, c]) await client.start();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual([a, b, c].map(client => client.invalidations()), [1, 1, 1], 'the whole history is drawn anew only once');
  assert.deepEqual([a.preview(), b.preview(), c.preview(), a.preview()], [3, 8, 17, 3]);
  assert.ok((await b.color()).startsWith('\x1b[0m' + theme.getFgAnsi('warning')));
  assert.deepEqual(backgrounds(), originalColors, 'startup must not mutate shared theme tokens');
  const transparent = a.toolRow(), native = b.toolRow();
  for (const [index, isError] of [[1, undefined], [2, false], [3, true]]) {
    if (isError !== undefined) {
      for (const row of [transparent, native]) row.updateResult({ content: [{ type: 'text', text: 'row' }], isError }, false);
    }
    assert.notEqual(originalColors[index], '\x1b[49m');
    assert.ok(native.render(120).join('').includes(originalColors[index]));
    assert.ok(!transparent.render(120).join('').includes(originalColors[index]));
    assert.deepEqual(backgrounds(), originalColors);
  }
  for (const mode of ['outlines', 'default', 'transparent', 'default']) {
    await a.command('cc-tools', mode);
    assert.equal(transparent.render(120).join('').includes(originalColors[3]), mode === 'default', mode);
    assert.ok(native.render(120).join('').includes(originalColors[3]));
    assert.deepEqual(backgrounds(), originalColors);
  }
  for (const client of [a, b]) {
    client.chat.addChild(client.toolRow());
    client.chat.addChild(client.toolRow());
    assert.equal(client.chat.children.length, 1);
  }
  a.document.removeChild(a.chat);
  await a.command('cc-tools', 'group off');
  assert.equal(a.chat.children.length, 1, 'a detached transcript must not receive commands');
  assert.equal(b.chat.children.length, 1, 'another session must not receive commands');
  a.document.addChild(a.chat);
  await a.command('cc-tools', 'group off');
  assert.equal(a.chat.children.length, 2, 'the mounted group is reachable again');
  assert.equal(b.chat.children.length, 1);
  await a.command('cc-spinner', 'verb success');
  assert.ok((await a.color()).startsWith('\x1b[0m' + theme.getFgAnsi('success')));
  assert.ok((await b.color()).startsWith('\x1b[0m' + theme.getFgAnsi('warning')));
  const beforeDetail = a.renders();
  await a.command('cc-tools', 'detail on');
  assert.ok(a.renders() > beforeDetail, 'detail must request the actual TUI');
  await b.command('cc-tools', 'detail status');
  assert.match(b.notices.at(-1).message, /detail: off/);
  await a.command('cc-tools', 'detail status');
  assert.match(a.notices.at(-1).message, /detail: on/);
  const running = a.toolRow();
  a.chat.addChild(running);
  running.setArgsComplete();
  running.markExecutionStarted();
  running.updateResult({ content: [{ type: 'text', text: 'LATEST' }] }, true);
  assert.doesNotMatch(running.render(120).join('\n'), /LATEST/);
  await a.command('cc-tools', 'live on');
  assert.match(running.render(120).join('\n'), /LATEST/, 'rows already on screen follow');
  await a.command('cc-tools', 'live off');
  assert.doesNotMatch(running.render(120).join('\n'), /LATEST/);
  a.chat.removeChild(running);
  for (const [value, saved] of [['5', 5], ['off', 0], ['20', 20]]) {
    await a.command('cc-tools', `thinking preview ${value}`);
    assert.equal(JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')).thinkingFoldPreviewLines, saved);
  }
  for (const value of ['0', '21', '2.5', 'x']) {
    await a.command('cc-tools', `thinking preview ${value}`);
    assert.equal(a.notices.at(-1).type, 'error', value);
  }
  await a.command('cc-tools', 'thinking preview');
  assert.match(a.notices.at(-1).message, /preview: 20/);
  await a.command('cc-tools', 'thinking preview off');
  for (const mode of ['off', 'on']) {
    const before = a.invalidations();
    await a.command('cc-theme', mode);
    assert.ok(a.invalidations() > before, 'rows already on screen take the other colors');
  }
  await c.command('cc-tools', 'intent status');
  assert.match(c.notices.at(-1).message, /Bash labels: model .*Set by this project/);
  await a.command('cc-tools', 'intent status');
  assert.doesNotMatch(a.notices.at(-1).message, /Set by this project/);
  c.notices.length = 0;
  await c.command('cc-tools', 'intent local');
  assert.deepEqual(c.notices.map(n => n.type), ['warning'], 'the project overrides what was saved');
  await c.command('cc-tools', 'intent status');
  assert.match(c.notices.at(-1).message, /Bash labels: model /, 'the tool keeps the mode it was built with');
  await a.begin();
  const left = a.pending();
  assert.equal(left.rendererState._blinkActive, true);
  assert.notEqual(b.pending().rendererState._blinkActive, true, 'idle sessions must not borrow a live run');
  await b.begin();
  const right = Array.from({ length: 6 }, () => b.pending());
  assert.equal(right.filter(row => row.rendererState._blinkActive).length, 5);
  assert.equal(left.rendererState._blinkActive, true, 'the five-row animation limit is per session');
  await b.end();
  assert.ok(right.every(row => !row.rendererState._blinkActive));
  assert.equal(left.rendererState._blinkActive, true, 'agent_end must only stop its own animation');
  await a.end();
  assert.equal(left.rendererState._blinkActive, false);
  await a.begin();
  left.invalidate();
  assert.notEqual(left.rendererState._blinkActive, true, 'old partial must not rejoin a later run');
  await a.end();
  // Pi sends shallow copies of the partial; even a shared message must not carry another view's timing.
  const renderA = a.assistant(), renderB = b.assistant();
  const partial = { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'still working' }] };
  const now = Date.now;
  let clock = now();
  try {
    Date.now = () => clock;
    await a.begin();
    await a.history(2, clock - 60000);
    await a.emit({ type: 'message_start', message: { ...partial } });
    await a.emit({ type: 'message_update', message: { ...partial }, assistantMessageEvent: { type: 'thinking_start' } });
    clock += 3000;
    await b.begin();
    await b.history(5, clock - 120000);
    await b.emit({ type: 'message_start', message: { ...partial } });
    await b.emit({ type: 'message_update', message: { ...partial }, assistantMessageEvent: { type: 'thinking_start' } });
    clock += 2000;
    assert.match(renderB(partial, true), /still working/);
    const beforeEnd = b.renders();
    await b.emit({ type: 'message_update', message: { ...partial }, assistantMessageEvent: { type: 'thinking_end' } });
    assert.ok(b.renders() > beforeEnd, 'thinking end must request the actual TUI');
    assert.match(renderB(), /Thought for 2s/);
    assert.match(renderA(partial, true), /still working/, 'B finishing must not collapse A');
    const final = { ...partial, content: [...partial.content, { type: 'text', text: 'answer' }] };
    await b.emit({ type: 'message_end', message: final });
    await b.end();
    assert.match(renderB(final, false), /Turn took 2s .*Total time 2m 2s · 5 turns/);
    assert.doesNotMatch(renderA(final, true), /Turn took/);
    clock += 2000;
    await a.emit({ type: 'message_update', message: { ...partial }, assistantMessageEvent: { type: 'text_start' } });
    assert.match(renderA(partial, true), /Thought for 7s/);
    await a.emit({ type: 'message_end', message: final });
    await a.end();
    assert.match(renderA(final, false), /Turn took 7s .*Total time 1m 7s · 2 turns/);
    assert.match(renderB(final, false), /Turn took 2s .*Total time 2m 2s · 5 turns/);
  } finally {
    Date.now = now;
  }
  const [plain, custom] = await Promise.all([a.editPreview(), b.editPreview()]);
  assert.ok(custom.includes('\x1b[48;2;18;52;86m'), 'configured background survives asynchronous highlighting');
  assert.ok(!plain.includes('\x1b[48;2;18;52;86m'), 'concurrent preview must not borrow that background');
  await c.command('cc-tools', 'default');
  const prompt = new UserMessageComponent('same prompt');
  b.document.addChild(prompt);
  const darkLines = prompt.render(80);
  assert.equal(prompt.render(80), darkLines);
  const other = new UserMessageComponent('same prompt');
  c.document.addChild(other);
  const otherLines = other.render(80);
  current = getThemeByName('light');
  c.invalidate();
  assert.notDeepEqual(other.render(80), otherLines, 'the session whose theme changed draws anew');
  c.document.removeChild(other);
  assert.equal(prompt.render(80), darkLines, 'another session changing palette must not evict warm rows');
  b.document.removeChild(prompt);
  c.document.addChild(prompt);
  assert.notDeepEqual(prompt.render(80), darkLines, 'a reparented prompt must use its new outline color');
  c.document.removeChild(prompt);
  b.document.addChild(prompt);
  const restored = prompt.render(80);
  assert.deepEqual(restored, darkLines);
  const late = c.editRow().callRendererComponent;
  const retiredUi = c.notifications();
  const closing = active.pop();
  await closing.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  await closing.dispose();
  const beforeLate = c.renders();
  late.render(83);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.renders(), beforeLate, 'retired width observer must not redraw');
  retiredUi.notify('RTK rewrite: echo stale -> echo later');
  assert.equal(c.notices.at(-1).message, 'RTK rewrite: echo stale -> echo later', 'retired notification hook must delegate');
  const bashStart = command => ({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'same-bash', args: { command } });
  await a.emit(bashStart('echo A'));
  const output = a.bash('echo A');
  const beforeB = a.renders();
  await b.emit(bashStart('echo B'));
  assert.equal(a.renders(), beforeB, 'unrelated tool must not redraw a completed Bash row');
  assert.doesNotMatch(a.bash('echo A'), /RTK rewrite|echo B/);
  assert.equal(a.bash('echo A'), output);
  b.notifications().notify('RTK rewrite: echo B -> echo rewritten');
  assert.match(b.bash('echo B'), /echo rewritten/);
  assert.equal(a.bash('echo A'), output, 'RTK notifications belong to the originating UI');
  assert.equal(prompt.render(80), restored, 'shutdown must not evict surviving rows');
  console.log('Production: shared loader, same-ID rows, commands, tool animations, palette and row caches isolated');
} finally {
  for (const session of active.reverse()) {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await session.dispose();
  }
}
write(agentDir, 3, 'off');

// Load the actual extension through Pi, including its deferred file-lock import.
const path = join(agentDir, 'settings.json');
const project = join(cwd, '.pi', 'settings.json');
const before = readFileSync(project, 'utf8');
await withSession({ paths: [plugin], mode: 'tui', settings: { groupToolCalls: true }, uiContext: {
  theme, notify() {}, getEditorComponent: () => () => ({ render: () => [] }),
  setEditorComponent: factory => factory(earlyUi, {}, {}),
  getToolsExpanded: () => false, setToolsExpanded() {},
} }, async session => {
  for (let cycle = 0; cycle < 3; cycle++) {
    if (cycle) await session.reload();
    earlyChat.clear();
    for (const id of ['x', 'y']) {
      earlyChat.addChild(new ToolExecutionComponent('read', id, { path: id }, {}, rowRenderers(session, 'read'), earlyUi, cwd));
    }
    assert.equal(earlyChat.children.length, 1);
    const runner = session.extensionRunner;
    await runner.getCommand('cc-tools').handler('group off', runner.createCommandContext());
    assert.equal(earlyChat.children.length, 2, 'commands recognize groups built by an earlier prototype wrapper');
  }
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
});
write(agentDir, 3, 'off');
const notices = [];
writeFileSync(project, JSON.stringify({ previewLines: 17, spinnerVerbColor: 'warning' }));
await withSession({ paths: [plugin, spinner], settingsManager: SettingsManager.create(cwd, agentDir),
  uiContext: { theme, notify: (message, type) => notices.push({ message, type }) } }, async session => {
  const command = args => {
    const runner = session.extensionRunner;
    return runner.getCommand('cc-spinner').handler(args, runner.createCommandContext());
  };
  const active = session.getActiveToolNames().sort();
  const check = async color => {
    await command('preview');
    assert.ok(notices.at(-1).message.startsWith(`Current: verb=${color},`));
  };
  await check('warning');
  await command('verb accent');
  assert.ok(notices.some(n => n.type === 'warning' && n.message.includes('Project settings')));
  await check('accent');
  assert.equal(JSON.parse(readFileSync(project, 'utf8')).spinnerVerbColor, 'warning');
  await session.reload();
  await check('warning');
  assert.deepEqual(session.getActiveToolNames().sort(), active);
});
writeFileSync(project, before);
write(agentDir, 3, 'off');
notices.length = 0;
await withSession({ paths: [plugin], settingsManager: SettingsManager.create(cwd, agentDir),
  uiContext: { notify: (message, type) => notices.push({ message, type }) } }, async session => {
  const runner = session.extensionRunner;
  const run = (name, args) => runner.getCommand(name).handler(args, runner.createCommandContext());
  await run('cc-spinner', 'verb accent');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { previewLines: 3, bashIntent: 'off', spinnerVerbColor: 'accent' });
  assert.equal(notices.at(-1)?.type, 'info', JSON.stringify(notices));
  assert.equal(readFileSync(project, 'utf8'), before);
  writeFileSync(path, '{bad');
  notices.length = 0;
  await run('cc-tools', 'intent model');
  assert.deepEqual(notices.map(n => n.type), ['error']);
  assert.equal(readFileSync(path, 'utf8'), '{bad');
});
console.log('Host-loaded commands: user-only save and malformed JSON refusal OK');
