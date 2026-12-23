import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mock } from 'node:test';
import { dist, host, tui } from './hosts/host.mjs';
import { cwd, plugin, withSession } from './hosts/session.mjs';

const { DefaultResourceLoader, SessionManager, SettingsManager, createAgentSession } = await import(dist + 'index.js');
const { theme } = await import(dist + 'modes/interactive/theme/theme.js');
const { WorkingStatusIndicator, CompactionStatusIndicator } = await import(dist + 'modes/interactive/components/status-indicator.js');
const { ToolExecutionComponent } = await import(dist + 'index.js');
const { Container, Loader } = await import(tui + 'index.js');
const spinner = join(plugin, '..', 'spinner.ts');
const proto = Loader.prototype;
const snapshot = () => Object.getOwnPropertyDescriptors(proto);
const native = snapshot();
const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');
const draw = loader => plain(loader.render(60)[1]).trim();
const id = text => text;
const NATIVE = [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'];
const GLYPHS = process.platform === 'darwin' ? [...'·✢✳✶✻✽'] : [...'·✢*✶✻✽'];
const FRAMES = [...GLYPHS, ...GLYPHS.toReversed()];
const tick = ms => mock.timers.tick(ms);

function screen() {
  let renders = 0;
  const ui = Object.assign(new Container(), { terminal: {}, stopped: false, requestRender() { renders++; } });
  const working = [];
  let factory = () => ({ render: () => [] });
  return { ui, working, renders: () => renders, uiContext: {
    theme, notify() {}, getEditorComponent: () => factory,
    setEditorComponent(next) { factory = next; next(ui, {}, {}); },
    setWidget(key, content) { if (typeof content === 'function') content(ui, theme); },
    setWorkingMessage: message => working.push(message && plain(message)),
  } };
}
const options = (view, paths = [plugin, spinner]) => ({ paths, mode: 'tui', uiContext: view.uiContext });
const shutdown = session => session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
const loaders = [];
function loader(ui, indicator, message = 'test') {
  const instance = new Loader(ui, id, id, message, indicator);
  loaders.push(instance);
  return instance;
}

// An RPC host has UI methods but no terminal rows to animate.
await withSession({ paths: [plugin, spinner], uiContext: screen().uiContext }, () => {
  assert.deepEqual(snapshot(), native, 'RPC must leave Loader alone');
});

// RPC ignores widget factories but passes every other call on to its client, also for a child
// bound to that UI without a mode.
for (const mode of ['rpc', 'print']) {
  const sent = [];
  const uiContext = { ...screen().uiContext, setWidget(key, content) { if (typeof content !== 'function') sent.push(key); } };
  await withSession({ paths: [plugin, spinner], mode, uiContext }, () => assert.deepEqual(sent, [], mode));
}

// A host may ignore widgets; the main entry point has then still found the TUI through the editor.
{
  const view = screen();
  view.uiContext.setWidget = () => {};
  await withSession(options(view), async session => {
    const instance = loader(view.ui);
    assert.equal(draw(instance), `${FRAMES[0]} test`);
    instance.stop();
    await shutdown(session);
  });
}

mock.timers.enable({ apis: ['setInterval'] });
try {
  const a = screen(), b = screen(), foreign = screen();
  await withSession(options(a), async first => {
    await withSession(options(b), async second => {
      const mine = loader(a.ui), theirs = loader(b.ui), other = loader(foreign.ui);
      assert.equal(draw(mine), `${FRAMES[0]} test`, 'the constructor already draws our first frame');
      const frames = [];
      for (let i = 0; i < 13; i++) { frames.push(draw(mine)[0]); tick(170); }
      assert.deepEqual(frames, [...FRAMES, FRAMES[0]]);
      assert.ok(NATIVE.includes(draw(other)[0]), 'an unbound UI keeps the native animation');
      const before = a.renders();
      tick(169);
      assert.equal(a.renders(), before);
      tick(1);
      assert.equal(a.renders(), before + 1, 'one clock and one redraw per 170 ms');

      // Every multi-frame loader of this session moves alike; the host still owns the rest.
      const custom = loader(a.ui, { frames: ['x', 'y'], intervalMs: 40 });
      assert.equal(draw(custom), `${FRAMES[0]} test`);
      tick(170);
      custom.setMessage('changed');
      assert.equal(draw(custom), `${FRAMES[1]} changed`, 'a message must not reset the frame');
      custom.setIndicator({ frames: ['s'] });
      assert.equal(draw(custom), 's changed');
      assert.equal(custom.intervalId, null);
      custom.setIndicator({ frames: [] });
      assert.equal(draw(custom), 'changed');
      custom.setIndicator({ frames: ['p', 'q'] });
      assert.equal(draw(custom), `${FRAMES[0]} changed`, 'new frames start over');
      tick(170);
      assert.equal(draw(custom), `${FRAMES[1]} changed`);
      custom.stop();
      tick(510);
      assert.equal(draw(custom), `${FRAMES[1]} changed`, 'a stopped loader stays stopped');
      assert.equal(custom.intervalId, null);
      for (const create of [() => new WorkingStatusIndicator(a.ui, 'Working', undefined, id), () => new CompactionStatusIndicator(a.ui, 'manual')]) {
        const status = create();
        assert.equal(plain(status.renderSpinnerInBorder(1)), FRAMES[0]);
        tick(170);
        assert.equal(plain(status.renderSpinnerInBorder(1)), FRAMES[1]);
        status.dispose();
        assert.equal(status.intervalId, null);
      }

      // Pi stops the TUI only for a while around Ctrl+Z and the external editor.
      const resumed = loader(a.ui);
      a.ui.stopped = true;
      const paused = a.renders();
      tick(510);
      assert.equal(a.renders(), paused, 'nothing is drawn while another program owns the terminal');
      a.ui.stopped = false;
      tick(170);
      assert.equal(draw(resumed), `${FRAMES[1]} test`, 'the spinner must continue after an external editor closes');

      // A third party that only wraps Pi's drawing keeps working with our clock.
      const update = proto.updateDisplay;
      const drawn = [];
      proto.updateDisplay = function () { drawn.push(this.currentFrame); update.call(this); };
      const wrapped = loader(a.ui);
      tick(170);
      assert.deepEqual(drawn.filter((_, i) => i === 0 || i === drawn.length - 1), [0, 1]);
      wrapped.stop();
      proto.updateDisplay = update;

      // One that stops the clock and advances the frames itself must not freeze.
      const driven = loader(a.ui);
      driven.stop();
      assert.equal(draw(driven), `${FRAMES[0]} test`);
      for (let i = 1; i <= 2 * NATIVE.length; i++) {
        driven.currentFrame = i % NATIVE.length;
        driven.updateDisplay();
        assert.equal(draw(driven), `${NATIVE[i % NATIVE.length]} test`);
      }
      driven.start();
      tick(170);
      assert.equal(draw(driven), `${FRAMES[1]} test`, 'our own clock takes over again');
      driven.stop();

      const { getRenderedIndicator: glyph, restartAnimation: restart } = proto;
      for (let i = 0; i < 5; i++) {
        await first.reload();
        assert.equal(proto.getRenderedIndicator, glyph);
        assert.equal(proto.restartAnimation, restart, 'reload must not stack wrappers');
        tick(170); // The retired clock hands its live instance to the new binding.
        tick(170);
        assert.equal(draw(resumed), `${FRAMES[1]} test`);
        resumed.stop(); mine.stop();
        const count = a.renders();
        tick(340);
        assert.equal(a.renders(), count, 'no retired clock keeps ticking');
        resumed.start();
        tick(170);
        assert.equal(draw(resumed), `${FRAMES[2]} test`);
        assert.equal(a.renders(), count + 2);
      }
      await shutdown(second);
      tick(170);
      tick(80);
      assert.ok(NATIVE.includes(draw(theirs)[0]), 'closing a session returns its loader to Pi');
      assert.equal(draw(loader(a.ui)), `${FRAMES[0]} test`, 'closing B must not touch A');
      theirs.stop();
    });
    for (const instance of loaders) instance.stop();
    const outer = proto.restartAnimation;
    let calls = 0;
    const wrapper = proto.restartAnimation = function () { calls++; return outer.call(this); };
    const last = loader(a.ui);
    assert.equal(calls, 1);
    await shutdown(first);
    assert.equal(proto.restartAnimation, wrapper, 'never remove a foreign wrapper');
    tick(170);
    assert.equal(calls, 2, 'the handoff goes through the current prototype chain');
    tick(80);
    assert.equal(draw(last), `${NATIVE[1]} test`);
    last.stop();
    proto.restartAnimation = native.restartAnimation.value;
  });
  // bare: the runner is invalidated without session_shutdown.
  const bare = screen();
  let survivor, late;
  await withSession(options(bare), () => { survivor = loader(bare.ui); late = loader(bare.ui); });
  bare.ui.stopped = true;
  const count = bare.renders();
  late.stop();
  tick(170);
  assert.equal(survivor.intervalId, null, 'no clock may outlive both the session and its UI');
  assert.equal(bare.renders(), count);
} finally {
  for (const instance of loaders) instance.stop();
  mock.timers.reset();
}

// The package lets users enable only the spinner entry.
for (const paths of [[spinner], [spinner, plugin]]) {
  const alone = screen();
  Object.defineProperties(proto, native);
  await withSession(options(alone, paths), async session => {
    const instance = loader(alone.ui);
    assert.equal(draw(instance), `${FRAMES[0]} test`, paths.length + ' entries');
    assert.equal(instance.intervalId.hasRef(), false);
    instance.stop();
    await shutdown(session);
    assert.equal(proto.getRenderedIndicator, native.getRenderedIndicator.value);
    assert.equal(proto.restartAnimation, native.restartAnimation.value);
  });
}

// An extension may run a child session on its parent's UI: the parent keeps the view.
for (const paths of [[plugin, spinner], [spinner, plugin], [spinner]]) {
  const view = screen();
  const label = paths.length + ' entries';
  const look = () => {
    const row = new ToolExecutionComponent('mcp__x__y', 'call', { q: 1 }, {}, undefined, view.ui, cwd);
    view.ui.addChild(row);
    row.updateResult({ content: [{ type: 'text', text: 'hello' }], isError: false });
    const instance = loader(view.ui);
    const shown = [draw(instance), plain(row.render(60).join('\n'))];
    instance.stop();
    view.ui.removeChild(row);
    return shown;
  };
  await withSession(options(view, paths), async () => {
    const before = look();
    assert.equal(before[0], `${FRAMES[0]} test`);
    await withSession(options(view, paths), async child => {
      assert.deepEqual(look(), before, `${label}: a child must not take the view`);
      await shutdown(child);
      assert.deepEqual(look(), before, `${label}: nor leave it without an owner`);
    });
    assert.deepEqual(look(), before);
  });
  // The parent ended without session_shutdown; the next session gets the view.
  await withSession(options(view, paths), async next => {
    const instance = loader(view.ui);
    assert.equal(draw(instance), `${FRAMES[0]} test`, `${label}: a disposed session must not block the next`);
    instance.stop();
    await shutdown(next);
  });
}

// One loaded copy of the extension serves both sessions here.
const agentDir = process.env.PI_CODING_AGENT_DIR;
const shared = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.inMemory(),
  noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
  additionalExtensionPaths: [plugin, spinner] });
await shared.reload();
assert.deepEqual(shared.getExtensions().errors, []);
const open = async (thinkingLevel, bound = true) => {
  const view = screen();
  const model = { id: 'sample', name: 'sample', api: 'openai-completions', provider: 'sample', baseUrl: '', reasoning: true,
    input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 };
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: shared, model, thinkingLevel,
    settingsManager: SettingsManager.inMemory(), sessionManager: SessionManager.inMemory(cwd) });
  const errors = [];
  const bind = () => session.bindExtensions({ mode: 'tui', uiContext: view.uiContext, onError: e => errors.push(e) });
  if (bound) await bind();
  return { ...view, session, errors, bind, emit: event => session.extensionRunner.emit(event) };
};
const now = Date.now;
let clock = now();
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
try {
  Date.now = () => clock;
  const advance = ms => { for (let i = 0; i < ms; i += 50) { clock += 50; tick(50); } };
  const a = await open('high', false), b = await open('low', false);
  await a.bind();
  await b.bind();
  const update = assistantMessageEvent => ({ type: 'message_update', message: {}, assistantMessageEvent });
  for (const client of [a, b]) {
    await client.emit({ type: 'agent_start' });
    await client.emit({ type: 'turn_start', turnIndex: 0, timestamp: clock });
  }
  await a.emit({ type: 'tool_execution_start', toolCallId: 'same', toolName: 'read', args: { path: 'A.ts' } });
  await b.emit({ type: 'tool_execution_start', toolCallId: 'same', toolName: 'read', args: { path: 'B.ts' } });
  await a.emit(update({ type: 'text_start', contentIndex: 0 }));
  await a.emit(update({ type: 'text_delta', contentIndex: 0, delta: 'x'.repeat(400) }));
  advance(3000);
  assert.match(a.working.at(-1), /^Reading A\.ts….*↓ 100 tokens/);
  assert.match(b.working.at(-1), /^Reading B\.ts…/);
  assert.doesNotMatch(b.working.at(-1), /tokens/, 'B must not count what A streams');
  await a.emit(update({ type: 'thinking_start', contentIndex: 1 }));
  await b.emit(update({ type: 'thinking_start', contentIndex: 1 }));
  assert.match(a.working.at(-1), /thinking with high effort/);
  assert.match(b.working.at(-1), /thinking with low effort/);
  a.session.setThinkingLevel('medium');
  await b.emit({ type: 'tool_execution_end', toolCallId: 'same' });
  advance(1000);
  assert.match(a.working.at(-1), /^Reading A\.ts….*medium effort/);
  assert.match(b.working.at(-1), /low effort/);
  await b.emit({ type: 'turn_end', turnIndex: 0, message: {}, toolResults: [] });
  await b.emit({ type: 'agent_end', messages: [] });
  assert.match(b.working.at(-1), /Turn took 4s/);
  const seen = a.working.length;
  advance(3000);
  assert.equal(b.working.at(-1), undefined, 'the completion line expires');
  assert.ok(a.working.length > seen, 'B ending must not stop A');
  // A status change schedules one last same-frame draw; the completion line and shutdown must win over it.
  await b.emit({ type: 'turn_start', turnIndex: 1, timestamp: clock });
  await b.emit(update({ type: 'thinking_start', contentIndex: 0 }));
  await b.emit({ type: 'turn_end', turnIndex: 1, message: {}, toolResults: [] });
  tick(0);
  assert.match(b.working.at(-1), /Turn took/);
  await a.emit(update({ type: 'thinking_end', contentIndex: 1, content: '' }));
  await shutdown(a.session);
  const count = a.working.length;
  assert.equal(a.working.at(-1), undefined);
  advance(5000);
  await a.emit({ type: 'turn_start', turnIndex: 1, timestamp: clock });
  advance(2000);
  assert.equal(a.working.length, count, 'a closed session must not write its working line');
  // A bare dispose in mid-run leaves no ticking refresh loop behind.
  await b.emit({ type: 'turn_start', turnIndex: 1, timestamp: clock });
  b.session.dispose();
  const timers = [];
  const { setTimeout } = globalThis;
  globalThis.setTimeout = (...args) => { timers.push(args); return setTimeout(...args); };
  try { advance(3000); } finally { globalThis.setTimeout = setTimeout; }
  assert.equal(timers.length, 0, 'no timer is rescheduled after dispose');
  assert.deepEqual([...a.errors, ...b.errors], []);
  a.session.dispose();
} finally {
  Date.now = now;
  mock.timers.reset();
}
console.log(`${host} spinner: loader ownership, pause, reload, handoff and per-session working line OK`);
