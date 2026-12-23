import assert from 'node:assert/strict';
import { dist, tui } from './hosts/host.mjs';
import { plugin, withSession, rowRenderers } from './hosts/session.mjs';
import { settled } from './settled.mjs';

const { AssistantMessageComponent, CustomMessageComponent, ToolExecutionComponent, UserMessageComponent } = await import(dist + 'index.js');
const { Container, ProcessTerminal } = await import(tui + 'index.js');
const { theme } = await import(dist + 'modes/interactive/theme/theme.js');
const prompts = UserMessageComponent.prototype;
const nativeRender = prompts.render;
const nativeRebuild = prompts.rebuild;
const promptText = 'a [link](https://example.org) and a long line that wraps onto the next row';
const nativeLines = () => new UserMessageComponent(promptText).render(38);
const expected = nativeLines();
const proto = ProcessTerminal.prototype;
const writes = [];
const original = proto.write = function (data) { writes.push([this, data]); };
const owner = terminal => proto[Symbol.for('pi-claude-code-ui:terminal-forwarder')].owners.get(terminal).deref();
globalThis[Symbol.for('pi-claude-code-ui:mark-key')] = 'key';
const raw = 'a§123§\x1b]8686;keys\x07b';
function check(terminal, owned) {
  terminal.write(raw);
  assert.equal(writes.length, 1);
  const [receiver, value] = writes.pop();
  assert.equal(receiver, terminal);
  assert.equal(value, owned ? 'a§123§b' : raw);
}
function fixture() {
  const terminal = new ProcessTerminal();
  let renders = 0;
  const ui = Object.assign(new Container(), { terminal, requestRender() { renders++; } });
  const cachedLines = Object.freeze(['line', '   prompt']);
  const editor = { render: () => cachedLines };
  let calls = 0;
  const previous = () => { calls++; return editor; };
  let factory = previous;
  return {
    rewrap() {
      const inner = factory;
      this.options.uiContext.setEditorComponent((...args) => inner(...args));
    },
    lateResize(session) {
      const args = { path: 'late.ts', edits: [{ oldText: 'before', newText: 'after' }] };
      const row = new ToolExecutionComponent('edit', 'late', args, {}, rowRenderers(session, 'edit'), ui, process.cwd());
      row.setArgsComplete();
      const component = row.callRendererComponent;
      return async () => {
        const before = renders;
        component.render(80);
        // The observer queues one microtask. A later timer may legitimately
        // redraw the new session's chrome on the same terminal.
        await Promise.resolve();
        assert.equal(renders, before, 'a retired row cannot redraw the shared terminal');
      };
    },
    ui, terminal, editor, reset() { factory = previous; }, calls: () => calls,
    options: { paths: [plugin], mode: 'tui', uiContext: {
      theme, notify() {}, getEditorComponent: () => factory,
      setEditorComponent(next) { factory = next; assert.equal(next(ui, {}, {}), editor); },
      setWidget(_, content) { if (typeof content === 'function') content(ui, theme); },
    } },
  };
}
const a = fixture(), b = fixture(), foreign = new ProcessTerminal();
const early = new UserMessageComponent(promptText);
a.ui.addChild(early);
const containers = Container.prototype;
const nativeContainer = containers.render, nativeAdd = containers.addChild;
const rows = ToolExecutionComponent.prototype;
const nativeUpdate = rows.updateDisplay;
const nativeMouse = rows.handleMouse;
const assistants = AssistantMessageComponent.prototype;
const update = assistants.updateContent;
const assistantRender = assistants.render;
const history = { role: 'assistant', content: [{ type: 'thinking', thinking: 'plan' }, { type: 'text', text: '§21§ answer' }], stopReason: 'stop' };
const reply = new AssistantMessageComponent(history, true);
const nativeReply = reply.render(38);
a.ui.addChild(reply);
const custom = CustomMessageComponent.prototype;
const notice = new CustomMessageComponent({ customType: 'sample', content: '§42§ hello' });
const nativeNotice = notice.render(38);
assert.match(nativeNotice.join(''), /§42§/);
a.ui.addChild(notice);
const shutdown = session => session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
await withSession({ paths: [plugin], uiContext: a.options.uiContext }, async () => {
  assert.equal(a.calls(), 0, 'RPC with UI methods is not a TUI');
  assert.equal(proto.write, original, 'no terminal hook for RPC');
  assert.equal(containers.render, nativeContainer);
  assert.equal(containers.addChild, nativeAdd);
  assert.equal(rows.updateDisplay, nativeUpdate, 'RPC must not wrap tool display');
  assert.equal(rows.handleMouse, nativeMouse);
  assert.equal(assistants.updateContent, update);
  assert.equal(assistants.render, assistantRender);
  assert.equal(Object.hasOwn(custom, 'render'), false, 'RPC must not shadow inherited custom rendering');
  assert.equal(prompts.render, nativeRender, 'RPC must not patch prompt rendering');
  assert.equal(prompts.rebuild, nativeRebuild);
});
await withSession(a.options, async first => {
  const forward = proto.write;
  const toolForward = rows.updateDisplay;
  assert.notEqual(toolForward, nativeUpdate);
  assert.match(reply.render(38).join(''), /Thought for/);
  assert.doesNotMatch(reply.render(38).join(''), /§21§/);
  a.ui.removeChild(reply);
  assert.deepEqual(reply.render(38), nativeReply);
  const stream = { ...history, content: [{ type: 'thinking', thinking: 'live phase' }], stopReason: 'pending' };
  a.ui.addChild(reply);
  reply.updateContent(stream, true);
  assert.match(reply.render(38).join(''), /live phase/);
  a.ui.removeChild(reply);
  assert.deepEqual(reply.render(38), new AssistantMessageComponent(stream, true).render(38));
  reply.updateContent(history, false);
  a.ui.addChild(reply);
  assert.doesNotMatch(notice.render(38).join(''), /§42§/);
  a.ui.removeChild(notice);
  assert.deepEqual(notice.render(38), nativeNotice);
  a.ui.addChild(notice);
  notice.invalidate();
  const body = notice.box.children.at(-1);
  const draw = body.render;
  body.render = () => { throw new Error('notice failed'); };
  try {
    assert.throws(() => notice.render(38), /notice failed/);
  } finally {
    body.render = draw;
  }
  assert.equal(body.text, '§42§ hello');
  assert.match(early.render(38).join(''), /❯/, 'prompts mounted before extension startup must be bound');
  const prompt = new UserMessageComponent(promptText);
  assert.deepEqual(prompt.render(38), expected, 'unmounted prompts belong to the host');
  a.ui.addChild(prompt);
  const markdown = prompt.children[0];
  const renderMarkdown = markdown.render;
  markdown.render = () => { throw new Error('host render failed'); };
  try {
    assert.throws(() => prompt.render(38), /host render failed/);
  } finally {
    markdown.render = renderMarkdown;
  }
  a.ui.removeChild(prompt);
  assert.deepEqual(prompt.render(38), expected, 'a throwing renderer must not leave the child restyled');
  a.ui.addChild(prompt);
  assert.match(prompt.render(38).join(''), /❯/);
  assert.equal(prompts.rebuild, nativeRebuild);
  a.ui.removeChild(prompt);
  assert.deepEqual(prompt.render(38), expected, 'a detached prompt must recover native padding, colors and links');
  a.ui.addChild(prompt);
  assert.notEqual(forward, original);
  check(a.terminal, true);
  check(foreign, false);
  await withSession(b.options, async second => {
    for (let i = 1; i <= 5; i++) {
      const old = owner(a.terminal);
      const oldRender = a.editor.render;
      assert.match(oldRender(80)[1], /❯/);
      const lateResize = a.lateResize(first);
      if (i % 2) a.reset(); // InteractiveMode resets the factory; a bare SDK host need not.
      await first.reload({ beforeSessionStart() {
        check(a.terminal, false);
        assert.deepEqual(notice.render(38), nativeNotice);
        assert.deepEqual(reply.render(38), nativeReply);
        assert.deepEqual(prompt.render(38), expected, 'no prompt decoration between sessions');
        check(b.terminal, true);
      } });
      await lateResize();
      assert.match(reply.render(38).join(""), /Thought for/);
      assert.doesNotMatch(notice.render(38).join(''), /§42§/);
      assert.match(prompt.render(38).join(''), /❯/);
      assert.equal(oldRender(80)[1], '   prompt', 'retired editor must not borrow the next binding');
      assert.match(a.editor.render(80)[1], /❯/);
      assert.equal(a.calls(), i + 1);
      assert.notEqual(owner(a.terminal), old);
      assert.equal(old(raw), raw, 'retired callback must not clean frames');
      assert.equal(proto.write, forward);
      assert.equal(rows.updateDisplay, toolForward);
      check(a.terminal, true);
      check(b.terminal, true);
      check(foreign, false);
    }
    await shutdown(second);
    check(b.terminal, false);
    check(a.terminal, true);
  });
  await shutdown(first);
  assert.equal(containers.render, nativeContainer);
  assert.equal(containers.addChild, nativeAdd);
  assert.equal(rows.updateDisplay, nativeUpdate);
  assert.equal(rows.handleMouse, nativeMouse);
  assert.equal(assistants.render, assistantRender);
  assert.equal(assistants.updateContent, update);
  assert.deepEqual(reply.render(38), nativeReply);
  assert.equal(Object.hasOwn(custom, 'render'), false);
  assert.deepEqual(notice.render(38), nativeNotice);
  assert.equal(prompts.render, nativeRender);
  assert.deepEqual(prompt.render(38), expected);
  assert.equal(proto.write, original);
  check(a.terminal, false);
});
// The loader keeps its explicit path list; remove the extension for one real reload.
const removal = fixture();
await withSession(removal.options, async session => {
  const prompt = new UserMessageComponent(promptText);
  removal.ui.addChild(prompt);
  const offline = new ToolExecutionComponent('mcp__offline__search', 'x', { query: 'needle' }, {}, rowRenderers(session, 'mcp__offline__search'), removal.ui, process.cwd());
  offline.updateResult({ content: [{ type: 'text', text: '§315§ result' }] }, false);
  removal.ui.addChild(offline);
  const removed = new UserMessageComponent(promptText);
  removal.ui.addChild(removed);
  assert.match(removed.render(38).join(''), /❯/);
  const inner = prompts.render;
  let calls = 0;
  const outer = prompts.render = function (...args) { calls++; return inner.apply(this, args); };
  assert.match(prompt.render(38).join(''), /❯/);
  removal.options.paths.length = 0;
  removal.reset();
  await session.reload();
  assert.equal(proto.write, original);
  check(removal.terminal, false);
  assert.equal(prompts.render, outer);
  assert.deepEqual(prompt.render(38), expected);
  // Pi rebuilds the chat on reload. A row someone kept has its old renderers, without a session.
  assert.match(offline.render(80).join(''), /needle/);
  removal.ui.removeChild(removed);
  removal.options.paths.push(plugin);
  await session.reload();
  assert.deepEqual(removed.render(38), expected, 'a prompt removed during unload cannot rejoin via stale parent');
  assert.doesNotMatch(offline.render(80).join(''), /§315§/);
  check(removal.terminal, true);
  assert.equal(prompts.render, outer);
  assert.match(prompt.render(38).join(''), /❯/);
  assert.equal(calls, 4);
  prompts.render = nativeRender;
  removal.reset();
  await session.reload();
  assert.match(prompt.render(38).join(''), /❯/);
  await shutdown(session);
  assert.equal(prompts.render, nativeRender);
});

const chain = fixture();
await withSession(chain.options, async session => {
  await session.extensionRunner.emit({ type: 'agent_start' });
  const args = { path: 'rewrap.ts', edits: [{ oldText: 'before', newText: 'after' }] };
  const row = new ToolExecutionComponent('edit', 'inflight', args, {}, rowRenderers(session, 'edit'), chain.ui, process.cwd());
  chain.ui.addChild(row);
  row.setArgsComplete();
  chain.rewrap();
  const frame = await settled(row, 80);
  assert.match(frame.join(''), /after/, 'chaining the editor must not retire an in-flight diff');
  await shutdown(session);
});

// Bare SDK disposal invalidates ctx but does not emit session_shutdown.
const bare = fixture();
let lateResize;
const barePrompt = new UserMessageComponent(promptText);
bare.ui.addChild(barePrompt);
await withSession(bare.options, async session => {
  check(bare.terminal, true);
  lateResize = bare.lateResize(session);
  assert.match(barePrompt.render(38).join(''), /❯/);
});
assert.deepEqual(barePrompt.render(38), expected);
assert.equal(prompts.render, nativeRender);
await lateResize();
check(bare.terminal, false);
assert.equal(proto.write, original);

// Pi ends a session before it starts the next one on a UI. Two live ones mean a child
// that borrows its parent's UI, also when an editor extension has replaced our factory.
const reuse = fixture();
await withSession(reuse.options, async parent => {
  const filter = owner(reuse.terminal);
  reuse.reset();
  await withSession(reuse.options, async child => {
    assert.equal(owner(reuse.terminal), filter, 'the parent keeps its terminal');
    assert.equal(reuse.calls(), 1, 'a child must not rebuild the editor');
    await shutdown(child);
    check(reuse.terminal, true);
  });
  await withSession(reuse.options, async orphan => {
    await shutdown(parent);
    check(reuse.terminal, false);
    // The parent's successor gets the UI even while the child is still running.
    await withSession(reuse.options, async next => {
      check(reuse.terminal, true);
      await shutdown(orphan);
      check(reuse.terminal, true);
      await shutdown(next);
      check(reuse.terminal, false);
    });
  });
});
assert.equal(proto.write, original);
console.log('Terminal ownership, editor chain, reload, reuse and reverse shutdown OK');

// Exercise actual session lifecycle callbacks without changing the invoking terminal.
const { EventEmitter } = await import('node:events');
const input = Object.assign(new EventEmitter(), { isTTY: true });
const output = [];
const originalInput = Object.getOwnPropertyDescriptor(process, 'stdin');
const originalTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const write = process.stdout.write;
const exitCount = process.listenerCount('exit');
const focusFixture = () => {
  const { options, reset, ui, editor } = fixture();
  const listeners = new Set();
  Object.assign(options.uiContext, {
    theme: new Proxy(theme, { get: (target, key) => key === 'name' ? 'system' : Reflect.get(target, key) }),
    onTerminalInput(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  });
  return { options, listeners, reset, ui, editor };
};
try {
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  process.stdout.write = data => { output.push(data); return true; };
  const x = focusFixture(), y = focusFixture();
  await withSession(x.options, async first => {
    await withSession(y.options, async second => {
      assert.equal(input.listenerCount('data'), 1);
      assert.equal(process.listenerCount('exit'), exitCount + 1);
      assert.equal(x.listeners.size, 1);
      assert.equal(y.listeners.size, 1);
      x.reset();
      await first.reload();
      assert.equal(x.listeners.size, 1);
      assert.equal(input.listenerCount('data'), 1);
      await shutdown(second);
      assert.equal(y.listeners.size, 0);
      input.emit('data', '\x1b[I');
      assert.ok(output.includes('\x1b[?996n'));
      assert.ok(!output.includes('\x1b[?1004l'));
    });
    await shutdown(first);
    assert.equal(x.listeners.size, 0);
  });
  assert.equal(input.listenerCount('data'), 0);
  assert.equal(process.listenerCount('exit'), exitCount);
  assert.equal(output.filter(line => line === '\x1b[?1004l').length, 1);
  const switcher = focusFixture();
  await withSession(switcher.options, async session => {
    const { ui, editor } = switcher;
    ui.mode = 'fullscreen';
    editor.render(80);
    output.length = 0;
    switcher.reset();
    await session.reload();
    assert.ok(!output.includes('\x1b[?1004l'), 'a fullscreen reload must not disable Pi focus reporting');
    ui.mode = 'regular';
    editor.render(80);
    assert.ok(output.includes('\x1b[?1004h'), 'resume focus reporting on return to the main screen');
    await shutdown(session);
  });
} finally {
  Object.defineProperty(process, 'stdin', originalInput);
  if (originalTTY) Object.defineProperty(process.stdout, 'isTTY', originalTTY);
  else delete process.stdout.isTTY;
  process.stdout.write = write;
}
console.log('Shared focus input, reload and final release OK');
