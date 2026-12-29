import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist, host, tui } from './hosts/host.mjs';
import { cwd, plugin, rowRenderers, withSession } from './hosts/session.mjs';

const { ToolExecutionComponent } = await import(dist + 'index.js');
const { theme } = await import(dist + 'modes/interactive/theme/theme.js');
const { Container, Text, getCapabilities, setCapabilityOverrides } = await import(tui + 'index.js');
const plain = lines => lines.join('\n').replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, '');

// Another extension's tools: who runs them must not change, whoever draws them.
const runs = [], seen = [];
const parameters = { type: 'object', properties: { path: { type: 'string' } } };
const look = { renderCall: (args, _, ctx) => { seen.push(ctx.state); return new Text(`their call ${args.path}`, 0, 0); }, renderResult: () => new Text('their result', 0, 0) };
const theirs = {
  'their-panel': { ...look, renderShell: 'self' }, // draws everything itself
  codemode: { ...look, renderShell: 'self' }, // the same, in place of the one we know
  'their-half': { renderCall: look.renderCall, renderShell: 'self' },
  'their-tool': look,
  todo: { ...look, renderShell: 'self' }, // a package's tool we have a row for
  mcp__srv__self: { ...look, renderShell: 'self' }, // a kind we have a dedicated row for
};
const third = pi => {
  for (const [name, shown] of Object.entries(theirs)) pi.registerTool({ name, label: name, description: 'Tool from an MCP server', parameters, ...shown,
    async execute(id, params) { runs.push([name, id, params]); return { content: [{ type: 'text', text: '§7§ raw ' + name }], details: { kept: true } }; } });
};

const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
let factory = () => ({ render: () => [] });
const uiContext = { theme, notify() {}, getEditorComponent: () => factory, setEditorComponent(next) { factory = next; next(ui, {}, {}); },
  setWidget(_, content) { if (typeof content === 'function') content(ui, theme); } };

await withSession({ paths: [plugin], factories: [third], mode: 'tui', uiContext }, async (session, context) => {
  const add = (name, args = { path: 'x' }) => {
    const row = new ToolExecutionComponent(name, `${name}-${ui.children.length}`, args, {}, rowRenderers(session, name), ui, cwd);
    ui.addChild(row);
    return row;
  };
  for (const name of Object.keys(theirs)) {
    const definition = session.getToolDefinition(name);
    const { result } = await context.executeTool(name, { path: name });
    assert.equal(definition.renderCall, theirs[name].renderCall, name + ' must not be registered again');
    assert.deepEqual(result.details, { kept: true });
    assert.equal(result.content[0].text, '§7§ raw ' + name);
    assert.equal(runs.filter(([ran]) => ran === name).length, 1);
  }

  for (const name of Object.keys(theirs)) {
    ui.clear();
    seen.length = 0;
    const rows = [add(name), add(name)];
    for (const row of rows) { row.setArgsComplete(); row.markExecutionStarted(); row.updateResult({ content: [{ type: 'text', text: '§7§ raw' }], isError: false }, false); }
    if (['their-panel', 'codemode'].includes(name)) {
      assert.deepEqual(ui.children, rows, 'a delegated row is never grouped');
      const native = new ToolExecutionComponent(name, 'n', { path: 'x' }, {}, theirs[name], { requestRender() {} }, cwd);
      native.updateResult({ content: [{ type: 'text', text: '§7§ raw' }], isError: false }, false);
      assert.deepEqual(rows[0].render(60), native.render(60), 'delegated rows look exactly as without the plugin');
      assert.ok(seen.every(state => Reflect.ownKeys(state).length === 0), 'our state must not leak into their renderer');
      assert.equal(rows[0].handleMouse({ type: 'move', x: 1, y: 1, width: 60, height: 3 }), undefined, 'no hover highlight');
    } else {
      assert.equal(ui.children.length, 1, name + ' is grouped');
      const [group] = ui.children;
      group.setExpanded(true);
      const text = plain(group.render(80));
      assert.doesNotMatch(text, /their (call|result)|§7§/, name);
      assert.match(text, /raw|1 match/, name);
    }
  }

  // Not installed any more, or not connected yet: history still gets a full row.
  ui.clear();
  const offline = add('mcp__gone__search', { query: 'needle' });
  offline.updateResult({ content: [{ type: 'text', text: '§315§ found' }], isError: false }, false);
  offline.setExpanded(true);
  assert.match(plain(offline.render(80)), /● MCP gone:search needle[\s\S]*found/);
  assert.doesNotMatch(plain(offline.render(80)), /§/);

  // Arguments arrive in any order while they stream.
  for (const [name, args] of [['read', {}], ['grep', { path: 'src' }], ['find', { path: 'src' }], ['ls', {}], ['write', {}], ['edit', {}], ['bash', {}], ['mcp', {}], ['Agent', {}], ['apply_patch', {}]]) {
    const row = new ToolExecutionComponent(name, 'partial-' + name, args, {}, rowRenderers(session, name), ui, cwd);
    assert.ok(row.callRendererComponent, `${name}: the renderer failed on partial arguments`);
    assert.doesNotMatch(plain(row.render(80)), /undefined/, name);
  }
});

// Read, Grep, Find and Ls stay Pi's own: the plugin changes neither which tools are on nor who runs them.
const lent = ['read', 'grep', 'find', 'ls'];
const inventory = session => ({ active: session.getActiveToolNames().sort(),
  tools: session.getAllTools().filter(tool => lent.includes(tool.name)).map(({ name, description, parameters, promptGuidelines, sourceInfo }) =>
    ({ name, description, parameters, promptGuidelines, source: sourceInfo.source })) });
const more = { defaultTools: ['+grep', '+find', '+ls'] };
for (const options of [{}, { settings: more }, { tools: ['read'] }, { tools: [] }]) {
  let native;
  await withSession(options, session => { native = inventory(session); });
  await withSession({ ...options, paths: [plugin] }, session => assert.deepEqual(inventory(session), native, JSON.stringify(options)));
}
writeFileSync(join(cwd, 'sample.txt'), 'one\ntwo\nthree\n');
await withSession({ paths: [plugin], settings: more }, async (session, context) => {
  assert.deepEqual(session.getActiveToolNames().sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
  for (const [name, args, text] of [['read', { path: 'sample.txt' }, /two/], ['ls', {}, /sample\.txt/]]) {
    const { result } = await context.executeTool(name, args);
    assert.match(result.content[0].text, text, name + ' works in the session directory');
  }
});
// A second extension with its own Grep used to fail to load next to ours.
await withSession({ paths: [plugin], factories: [pi => pi.registerTool({ name: 'grep', label: 'grep', description: 'fast grep', parameters,
  async execute() { return { content: [{ type: 'text', text: 'theirs' }], details: {} }; } })] }, async (session, context) => {
  assert.equal((await context.executeTool('grep', {})).result.content[0].text, 'theirs');
  assert.notEqual(rowRenderers(session, 'grep').renderCall, undefined);
});

// Only `preview` opens to the output, also in an export, which has no session: it reads the user's file.
const { createToolHtmlRenderer } = await import(dist + 'core/export-html/tool-renderer.js');
const long = Array.from({ length: 12 }, (_, i) => `a.ts:${i + 1}: hit ${i + 1}`).join('\n');
for (const mode of ['preview', 'summary', 'hidden']) {
  const settings = { readOutputMode: mode, searchOutputMode: mode === 'summary' ? 'count' : mode, mcpOutputMode: mode };
  ui.clear();
  await withSession({ paths: [plugin], mode: 'tui', uiContext, settings }, session => {
    for (const name of ['read', 'grep', 'ls', 'mcp__s__t']) {
      const row = new ToolExecutionComponent(name, 'mode-' + name, { path: 'a.ts', pattern: 'hit' }, {}, rowRenderers(session, name), ui, cwd);
      row.updateResult({ content: [{ type: 'text', text: long }], isError: false }, false);
      const move = { type: 'move', x: 1, y: 1, width: 80, height: 3 }, click = { type: 'click', button: 'left', x: 6, y: 1, width: 80, height: 3 };
      const closed = plain(row.render(80));
      assert.equal(/12 (lines|matches|entries)/.test(closed), mode !== 'hidden', `${name} ${mode}\n${closed}`);
      assert.doesNotMatch(closed, /hit 1/);
      assert.equal(!!row.handleMouse(move), mode === 'preview', 'only a row that opens lights up');
      assert.equal(!!row.handleMouse(click), mode === 'preview');
      assert.equal(row.expanded, mode === 'preview');
      row.setExpanded(true);
      if (mode === 'preview') assert.match(plain(row.render(80)), /hit 12/, `${name} opens`);
      else assert.equal(plain(row.render(80)), closed, `${name} ${mode} stays as it was`);
      // Pointed at while it ran: with nothing to open, it goes dark when it finishes.
      const [pointed, other] = ['pointed', 'other'].map(id => {
        const running = new ToolExecutionComponent(name, id + name, { path: 'a.ts', pattern: 'hit' }, {}, rowRenderers(session, name), ui, cwd);
        running.updateResult({ content: [], isError: false }, true);
        if (id === 'pointed') assert.ok(running.handleMouse(move));
        running.updateResult({ content: [{ type: 'text', text: long }], isError: false }, false);
        return running.render(80).join('\n');
      });
      assert.equal(pointed === other, mode !== 'preview', `${name} ${mode}`);
    }
    const mcpFailed = new ToolExecutionComponent('mcp__s__t', 'failed-mcp-' + mode, {}, {}, rowRenderers(session, 'mcp__s__t'), ui, cwd);
    mcpFailed.updateResult({ content: [{ type: 'text', text: 'no such id\nsecond' }], isError: true }, false);
    const move = { type: 'move', x: 1, y: 1, width: 80, height: 3 }, click = { type: 'click', button: 'left', x: 6, y: 1, width: 80, height: 3 };
    assert.match(plain(mcpFailed.render(80)), /no such id \(ctrl\+o to toggle\)/, `mcp error ${mode}`);
    assert.ok(mcpFailed.handleMouse(move), `mcp error hover ${mode}`);
    assert.ok(mcpFailed.handleMouse(click), `mcp error click ${mode}`);
    assert.equal(mcpFailed.expanded, true);
    assert.match(plain(mcpFailed.render(80)), /no such id[\s\S]*second/, `mcp error open ${mode}`);
  });
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify(settings));
  await withSession({ paths: [plugin], settings }, session => {
    const html = createToolHtmlRenderer({ cwd, theme, getToolRenderers: name => rowRenderers(session, name) });
    for (const name of ['grep', 'mcp__s__t']) {
      html.renderCall('x' + name, name, {});
      const { collapsed, expanded } = html.renderResult('x' + name, name, [{ type: 'text', text: long }], undefined, false);
      // With nothing at all Pi would show the whole output.
      assert.match(collapsed ?? expanded, /12 (lines|matches)/, `${name} ${mode}`);
      assert.doesNotMatch(collapsed ?? expanded, /hit 1/);
      assert.equal(/hit 12/.test(expanded), mode === 'preview');
      const empty = html.renderResult('y' + name, name, [{ type: 'text', text: name === 'grep' ? 'No matches found' : '' }], undefined, false);
      assert.equal(empty.collapsed, undefined, `${name}: nothing to open`);
    }
    const failed = html.renderResult('failed', 'mcp__s__t', [{ type: 'text', text: 'no such id\nsecond' }], undefined, true);
    assert.match(failed.collapsed ?? '', /no such id/, `mcp error export ${mode}`);
    assert.doesNotMatch(failed.collapsed ?? '', /second/, `mcp error export collapsed ${mode}`);
    assert.match(failed.expanded, /no such id[\s\S]*second/, `mcp error export open ${mode}`);
    const patch = html.renderCall('patch', 'apply_patch', { patchText: '*** Begin Patch\n*** Update File: a.ts\n@@\n-before\n+after\n*** End Patch' });
    assert.match(patch, /before[\s\S]*after/, 'an export has the patch at once');
  });
}
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), '{}');

// Shell rows: the mode decides only the closed row, and PowerShell shares the look but not the reading of commands.
const shellText = Array.from({ length: 30 }, (_, i) => `out ${i + 1}`).join('\n');
for (const [settings, first] of [[{}, false], [{ bashOutputMode: 'summary' }, false], [{ bashOutputMode: 'preview' }, true]]) {
  ui.clear();
  await withSession({ paths: [plugin], mode: 'tui', uiContext, settings }, session => {
    const rows = [['bash', 'cd src\nnpm test', /● Bash npm test · 2 lines/], ['powershell', 'cd src; echo x > y', /● PS> cd src; echo x > y/]].map(([name, command, header]) => {
      const row = new ToolExecutionComponent(name, 'shell-' + name, { command, displaySummary: name === 'powershell' ? 'Not a label' : undefined }, {}, rowRenderers(session, name), ui, cwd);
      row.updateResult({ content: [{ type: 'text', text: shellText }], isError: false }, false);
      const closed = plain(row.render(80));
      assert.match(closed, header);
      assert.match(closed, /Done \(30 lines\)/);
      assert.equal(/out 10\b/.test(closed), first, `${name} ${JSON.stringify(settings)}\n${closed}`);
      assert.doesNotMatch(closed, /out 11/);
      row.setExpanded(true);
      const open = plain(row.render(80));
      assert.match(open, /cd src/);
      assert.match(open, /out 30/, `${name} opens`);
      return row;
    });
    for (const row of rows) { row.setExpanded(false); ui.addChild(row); }
    assert.match(plain(ui.render(80)), /● Ran 2 shell commands/);
  });
}

// An image shows in an opened row, alone or in a group, and leaves the terminal when that closes.
// Pi clears it with the row; writing to the terminal here would take the images of other rows along.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5XcAAAAASUVORK5CYII=';
const { images } = getCapabilities();
setCapabilityOverrides({ images: 'kitty' });
const written = [];
const { write } = process.stdout;
const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
process.stdout.write = data => written.push(data);
for (const [settings, count] of [[{}, 1], [{ readOutputMode: 'summary' }, 0], [{ readOutputMode: 'hidden' }, 0]]) {
  ui.clear();
  await withSession({ paths: [plugin], mode: 'tui', uiContext, settings }, session => {
    const add = content => {
      const row = new ToolExecutionComponent('read', 'image-' + ui.children.length, { path: 'a' }, { showImages: true }, rowRenderers(session, 'read'), ui, cwd);
      row.updateResult({ content, isError: false }, false);
      ui.addChild(row);
      return row;
    };
    const row = add([{ type: 'image', mimeType: 'image/png', data: png }]);
    row.render(80);
    assert.equal(row.imageComponents.length, 0, 'closed');
    row.setExpanded(true);
    assert.equal(row.imageComponents.length, count, JSON.stringify(settings));
    row.setExpanded(false);
    add([{ type: 'text', text: 'x' }]);
    const [group] = ui.children;
    assert.equal(group.tools?.length, 2);
    assert.equal(row.imageComponents.length, 0);
    group.setExpanded(true);
    assert.equal(row.imageComponents.length, count, JSON.stringify(settings));
    if (count === 0) return;
    const lines = group.render(80), at = lines.findIndex(line => line.includes('\x1b_G')), rows = Number(/[,;]r=(\d+)/.exec(lines[at])[1]);
    assert.ok(rows > 1 && plain(lines.slice(at + 1, at + rows)).trim() === '', 'nothing is drawn under it');
    assert.match(plain([lines[at + rows]]), /└ ● /);
    group.setExpanded(false);
    group.releaseTools();
    ui.clear();
    ui.addChild(row);
    row.render(80);
    assert.equal(row.imageComponents.length, 0, 'on its own again');
    // Pi opens every new row while Ctrl+O is on, also one that joins a group closed by a click.
    add([{ type: 'text', text: 'x' }]);
    const late = new ToolExecutionComponent('read', 'late', { path: 'a' }, { showImages: true }, rowRenderers(session, 'read'), ui, cwd);
    late.updateResult({ content: [{ type: 'image', mimeType: 'image/png', data: png }], isError: false }, false);
    late.setExpanded(true);
    assert.equal(late.imageComponents.length, 1);
    ui.addChild(late);
    const [closed] = ui.children;
    assert.deepEqual([closed.tools.length, closed.expanded, late.expanded, late.imageComponents.length], [3, false, false, 0]);
  });
}
process.stdout.write = write;
if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete process.stdout.isTTY;
setCapabilityOverrides({ images });
assert.deepEqual(written, []);

// Extensions listed first may decide; later ones are asked only where we delegate.
const early = join(cwd, 'early.mjs');
writeFileSync(early, `export default pi => pi.registerToolRenderer((name, next) => name === 'read' ? globalThis.earlyLook : next());`);
globalThis.earlyLook = look;
const late = pi => { third(pi); pi.registerToolRenderer((name, next) => ['write', 'their-panel'].includes(name) ? { ...look, renderShell: 'self' } : next()); };
await withSession({ paths: [early, plugin], factories: [late] }, session => {
  assert.equal(rowRenderers(session, 'read'), look);
  assert.notEqual(rowRenderers(session, 'write').renderCall, look.renderCall);
  assert.equal(rowRenderers(session, 'their-panel').renderCall, look.renderCall);
  assert.equal(rowRenderers(session, ''), undefined);
});
console.log(`${host} presentation: delegated, mixed, offline and partial rows OK`);
