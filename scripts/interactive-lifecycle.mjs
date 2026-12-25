import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { queryObjects } from 'node:v8';
import { dist, host, tui } from './hosts/host.mjs';
import { cwd, plugin } from './hosts/session.mjs';

// The whole plugin inside Pi's own interactive mode: real sessions, tools, editor
// extension and lifecycle commands. Only the terminal, model, Herdr and label helper are stand-ins.
const variant = process.argv[2] || 'regular';
const pi = await import(dist + 'index.js');
const { AgentSession, AssistantMessageComponent, CustomMessageComponent, DefaultResourceLoader, ExtensionRunner, InteractiveMode, SessionManager,
  SettingsManager, ToolExecutionComponent, UserMessageComponent, createAgentSession, createAgentSessionRuntime,
  createAgentSessionServices, createAgentSessionFromServices } = pi;
const { Container, Loader, ProcessTerminal, ScrollView, TuiAltScreen } = await import(tui + 'index.js');
const { createFauxCore, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } = await import(dist + '../../pi-ai/dist/providers/faux.js');
const agentDir = process.env.PI_CODING_AGENT_DIR, home = process.env.HOME;
const spinner = join(plugin, '..', 'spinner.ts');
const editor = join(dist, '..', 'examples/extensions/modal-editor.ts');
const labels = process.platform !== 'win32'; // The stand-in helper is a shebang script.
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ theme: 'dark', terminalTheme: true, quietStartup: true, bashIntent: labels ? 'local' : 'off' }));

const helperLog = join(home, 'helper.log'), helper = join(home, 'helper.mjs');
writeFileSync(helper, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(helperLog)}, process.pid + '\\n');
process.stdout.write('{"ready":true}\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, command } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id, summary: 'Label for ' + command.slice(5) }) + '\\n');
});
`);
chmodSync(helper, 0o755);
const socketPath = process.platform === 'win32' ? `pi-cc-life-${process.pid}` : join(process.env.TMPDIR, 'h.sock');
Object.assign(process.env, { PI_CC_UI_INTENT_HELPER: helper, PI_CC_UI_CACHE_DIR: join(home, 'cache'),
  HERDR_ENV: '1', HERDR_SOCKET_PATH: socketPath, HERDR_PANE_ID: 'pane' });
const reports = [];
const server = net.createServer(socket => socket.once('data', data => { reports.push(JSON.parse(data)); socket.end('{}\n'); }));
await new Promise(resolve => server.listen(process.platform === 'win32' ? `\\\\.\\pipe\\${socketPath}` : socketPath, resolve));

const plain = text => text.replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, '');
const sleep = ms => new Promise(resolve => later(resolve, ms));
async function until(check, message, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (check()) return;
  assert.fail(message);
}
const helpers = () => existsSync(helperLog) ? readFileSync(helperLog, 'utf8').trim().split('\n').map(Number) : [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Node lists no unref'd timers as active, and all of the plugin's are.
const started = new Set(), later = setTimeout;
for (const name of ['setTimeout', 'setInterval']) {
  globalThis[name] = new Proxy(globalThis[name], { apply(...call) { const timer = Reflect.apply(...call); started.add(timer); return timer; } });
}
const timers = () => { for (const timer of started) if (timer._destroyed) started.delete(timer); return started.size; };

const input = Object.assign(new EventEmitter(), { isTTY: true });
const descriptors = { stdin: Object.getOwnPropertyDescriptor(process, 'stdin'), tty: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY') };
const write = process.stdout.write;
const frames = [];
const nativeWrite = ProcessTerminal.prototype.write;
ProcessTerminal.prototype.write = data => frames.push(data);
const prototypes = { Container, Loader, ProcessTerminal, ScrollView, TuiAltScreen, ToolExecutionComponent,
  UserMessageComponent, AssistantMessageComponent, CustomMessageComponent };
const snapshot = () => Object.fromEntries(Object.entries(prototypes).map(([name, type]) => [name, Object.getOwnPropertyDescriptors(type.prototype)]));
const native = snapshot();
/** Wrapped methods. Each must sit directly on Pi's own method, with this session as its only user. */
function wrapped() {
  let count = 0;
  for (const [name, { prototype }] of Object.entries(prototypes)) {
    for (const key of Object.getOwnPropertySymbols(prototype)) {
      const method = /^pi-claude-code-ui:(?:view-method:(\w+)|(terminal)-forwarder)$/.exec(Symbol.keyFor(key) ?? '');
      if (!method) continue;
      const state = prototype[key], label = `${name}.${method[1] ?? 'write'}`;
      if (!state.inherited) assert.equal(state.original, native[name][method[1] ?? 'write'].value, label + ' wraps a wrapper');
      assert.equal(state.count, 1, label);
      count++;
    }
  }
  return count;
}
const exits = process.listenerCount('exit');

const model = createFauxCore({ provider: 'sample', api: 'sample-api', tokensPerSecond: 400, models: [{ id: 'sample', reasoning: true }] });
const provide = pi => {
  pi.on('session_shutdown', ({ reason }, ctx) => { if (reason !== 'quit') ctx.ui.notify('told at the end'); });
  pi.registerProvider('sample', { baseUrl: 'http://localhost', apiKey: 'offline', api: 'sample-api',
  streamSimple: model.streamSimple, models: model.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) =>
    ({ id, name, reasoning, input, cost, contextWindow, maxTokens })) });
};
const loaderOptions = { noExtensions: true, additionalExtensionPaths: [spinner, plugin, editor], extensionFactories: [provide],
  noThemes: true, noContextFiles: true, noSkills: true, noPromptTemplates: true };
let betweenSessions;
const create = async ({ sessionManager, sessionStartEvent }) => {
  await betweenSessions?.();
  const services = await createAgentSessionServices({ cwd, agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }), resourceLoaderOptions: loaderOptions });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
    model: services.modelRuntime.getModel('sample', 'sample'), thinkingLevel: 'high' });
  return { ...created, services, diagnostics: [] };
};
const terminal = Object.assign(new ProcessTerminal(), {
  start() {}, stop() {}, hideCursor() {}, showCursor() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
});
Object.defineProperties(terminal, { columns: { value: 90 }, rows: { value: 30 } });

let round = 0;
async function run(mode, during = async () => {}) {
  const n = ++round, file = `file-${n}.ts`;
  writeFileSync(join(cwd, file), `const before = ${n};\n`);
  model.setResponses([
    fauxAssistantMessage([fauxThinking('planning '.repeat(20)), fauxText(`§${n}§ reading`), fauxToolCall('read', { path: file })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('now run'), fauxToolCall('bash', { command: `echo round-${n}` }), fauxToolCall('edit', { path: file, edits: [{ oldText: 'before', newText: 'after' }] })], { stopReason: 'toolUse' }),
    async () => { await during().catch(error => { failure = error; }); return fauxAssistantMessage([fauxText(`answer ${n}`)]); },
  ]);
  let failure;
  const own = mode.session.sessionManager.getSessionFile();
  // Only sequence numbers order reports: two may share a millisecond, and the last one may still be on its way.
  const since = globalThis[Symbol.for('pi-claude-code-ui:herdr-pane:v1')].seq;
  await until(() => reports.some(r => r.params.seq === since), 'the session never announced itself to Herdr');
  const states = () => reports.filter(r => r.params.state && r.params.seq > since).sort((a, b) => a.params.seq - b.params.seq).map(r => r.params.state);
  const status = [];
  const watcher = setInterval(() => status.push(plain(mode.statusContainer.render(90).join('\n'))), 20);
  try { await mode.session.prompt(`question ${n}`); } finally { clearInterval(watcher); }
  if (failure) throw failure;
  assert.equal(readFileSync(join(cwd, file), 'utf8'), `const after = ${n};\n`);
  const text = () => plain(mode.chatContainer.render(90).join('\n'));
  if (labels) await until(() => text().includes(`Label for round-${n}`), `round ${n}: no label\n${text()}`);
  await until(() => /after/.test(text()), 'the diff did not appear');
  assert.match(text(), new RegExp(`❯ question ${n}[\\s\\S]*Read[\\s\\S]*answer ${n}`));
  assert.doesNotMatch(text(), /§/);
  assert.ok(status.some(line => /[·✢✳✶✻✽*] \S+…/.test(line)), 'no working line: ' + JSON.stringify(status.slice(0, 5)));
  assert.ok(status.some(line => /with high effort/.test(line)));
  await until(() => states().includes('idle'), 'Herdr never became idle');
  assert.deepEqual(states(), ['working', 'idle']);
  assert.ok(reports.every(r => r.params.seq <= since || r.params.agent_session_path === own), 'another session spoke for the pane');
  return status;
}

const runtime = await createAgentSessionRuntime(create, { cwd, agentDir, sessionManager: SessionManager.create(cwd) });
const mode = new InteractiveMode(runtime, { terminal, tuiMode: variant });
const warnings = [];
for (const name of ['showError', 'showWarning']) { const original = mode[name]; mode[name] = function (message) { warnings.push(message); return original.apply(this, arguments); }; }
try {
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  process.stdout.write = data => { frames.push(data); return true; };
  await mode.init();

  // An extension may run a child session on the parent's UI while the parent is working. Omitting
  // mode is common: Pi then says "print", although the child has a UI.
  const openChild = async bindings => {
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.inMemory({}), ...loaderOptions });
    await resourceLoader.reload();
    const { session: child } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager: SettingsManager.inMemory({}),
      sessionManager: SessionManager.inMemory(cwd) });
    const errors = [];
    const { ui } = mode.session.extensionRunner.createContext();
    await child.bindExtensions({ uiContext: ui, ...bindings, onError: e => errors.push(e) });
    const emit = event => child.extensionRunner.emit(event);
    return {
      ui: child.extensionRunner.createContext().ui,
      async work() {
        await emit({ type: 'agent_start' });
        await emit({ type: 'turn_start', turnIndex: 0, timestamp: Date.now() });
        await emit({ type: 'turn_end', turnIndex: 0, message: {}, toolResults: [] });
        await emit({ type: 'agent_end', messages: [] });
        await sleep(200);
      },
      async close() {
        await emit({ type: 'session_shutdown', reason: 'quit' });
        child.dispose();
        await sleep(200);
        assert.deepEqual(errors, []);
      },
    };
  };
  const borrow = async () => {
    const { ui } = mode.session.extensionRunner.createContext();
    const saved = () => readFileSync(join(agentDir, 'settings.json'), 'utf8');
    // The user picked another theme after startup.
    assert.equal(ui.theme.name, 'system');
    assert.ok(ui.setTheme('light').success);
    await mode.settingsManager.flush();
    const before = saved();
    for (const bindings of [{ mode: 'tui' }, {}]) {
      const child = await openChild(bindings);
      await child.work();
      child.ui.notify(`RTK rewrite: echo round-${round} -> child-command`);
      let widget;
      ui.setWidget('agents', () => { const shown = { render: () => ['agents'], invalidate() {} }; widget = new WeakRef(shown); return shown; });
      child.ui.setWidget('agents', undefined);
      await child.close();
      queryObjects(AgentSession); // Collects garbage.
      assert.equal(widget.deref(), undefined, 'the parent holds a widget its child removed');
      assert.equal(ui.theme.name, 'light', JSON.stringify(bindings) + ': a child must not change the theme');
      assert.equal(saved(), before, 'nor the user settings');
    }
    assert.ok(ui.setTheme('system').success);
  };
  const usage = async (name, running = 0, ms = 1000) => {
    // A running helper has one timer, to stop it when idle.
    await until(() => timers() === running && helpers().filter(alive).length === running, name + ': timers or helpers left running', ms);
    // queryObjects collects garbage first, so it counts only what something still holds. That takes long, and a session
    // that is held holds its runner.
    return { exit: process.listenerCount('exit'), input: input.listenerCount('data'), hooks: wrapped(), runners: queryObjects(ExtensionRunner) };
  };
  const before = await usage('start', 0, 10000);
  assert.equal(before.runners, 1);
  assert.ok(before.hooks > 10);
  const steps = [];
  let cleanup;
  for (let i = 1; i <= 5; i++) steps.push(['reload ' + i, () => mode.handleReloadCommand()]);
  const first = mode.session.sessionManager.getSessionFile();
  steps.push(['new', () => mode.handleClearCommand()], ['resume', () => mode.handleResumeSession(first)],
    ['fork', () => runtime.fork(mode.session.sessionManager.getEntries().findLast(e => e.message?.role === 'user').id)],
    ['new with a child still running', async () => {
      const child = await openChild({});
      betweenSessions = child.work;
      await mode.handleClearCommand();
      betweenSessions = undefined;
      cleanup = child.close;
    }], ['new while working', async () => {
      model.setResponses([fauxAssistantMessage([fauxThinking('late '.repeat(4000))])]);
      const interrupted = mode.session.prompt('interrupted');
      await until(() => /late late/.test(plain(mode.chatContainer.render(90).join('\n'))), 'the interrupted run never streamed');
      await mode.handleClearCommand();
      await interrupted;
    }]);
  // Pi goes on showing the old transcript until the extensions are loaded again.
  const watchOldTranscript = name => {
    const drawn = () => mode.chatContainer.render(90).join('\n').replace(/\x1b\]8686;\w+\x07/g, ''), shown = drawn();
    let checks = 0;
    const check = async () => {
      checks++;
      assert.ok(drawn().startsWith(shown), name + ': the old transcript changed');
      assert.match(drawn().slice(shown.length), /told at the end/);
    };
    if (name.startsWith('reload')) {
      const loader = mode.session.resourceLoader;
      loader.reload = async function () { delete loader.reload; await check(); return loader.reload(...arguments); };
    } else if (!/working|running/.test(name)) betweenSessions = async () => { betweenSessions = undefined; await check(); };
    return () => checks;
  };
  const settings = () => new WeakRef(globalThis[Symbol.for('pi-claude-code-ui:config:v3')].managers.get(mode.session.sessionManager));
  for (const [name, step] of steps) {
    await run(mode);
    // The run left lines on screen that take seconds to go. Ending the session must not wait for them.
    const retired = settings();
    const checked = watchOldTranscript(name);
    await step();
    if (!/working|running/.test(name)) assert.equal(checked(), 1, name + ': not checked');
    if (cleanup) {
      await until(() => timers() === 0, name + ': timers left running', 1000);
      queryObjects(AgentSession); // Collects garbage.
      assert.equal(retired.deref(), undefined, name + ': the child holds its parent\'s settings and caches');
      await cleanup();
      cleanup = undefined; // It holds the child session.
    }
    assert.deepEqual(await usage(name), before, name);
    assert.equal(retired.deref(), undefined, name + ': the ended session\'s settings and caches are still held');
  }
  const status = await run(mode, borrow);
  assert.ok(!status.some(line => /Turn took/.test(line)), 'the child wrote the parent\'s working line');
  assert.doesNotMatch(plain(mode.chatContainer.render(90).join('\n')), /\(RTK\)/, 'the child\'s RTK notice marked the parent\'s row');
  await run(mode);

  assert.deepEqual(await usage('borrow', Number(labels), 10000), before, 'borrow');
  assert.deepEqual(warnings, []);
} finally {
  mode.stop();
  await runtime.dispose();
  server.close();
  Object.defineProperty(process, 'stdin', descriptors.stdin);
  if (descriptors.tty) Object.defineProperty(process.stdout, 'isTTY', descriptors.tty); else delete process.stdout.isTTY;
  process.stdout.write = write;
}
// Everything is handed back, and nothing keeps the process alive after this line.
assert.equal(process.listenerCount('exit'), exits);
assert.equal(input.listenerCount('data'), 0);
await until(() => timers() === 0 && !helpers().some(alive), 'a timer or label helper outlived its session', 1000);
for (const type of Object.keys(prototypes)) assert.deepEqual(snapshot()[type], native[type], type);
console.log(`${host} ${variant} lifecycle: five reloads, new, resume, fork, live child, interrupted run, borrowed UI and exit OK`);
