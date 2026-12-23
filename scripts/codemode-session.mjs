import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist, host, tui } from './hosts/host.mjs';
import { cwd, plugin, rowRenderers, withSession } from './hosts/session.mjs';

// Codemode rows drawn from what Pi's own codemode tool returns.
const { createCodemodeExtension, ToolExecutionComponent } = await import(dist + 'index.js');
const { theme } = await import(dist + 'modes/interactive/theme/theme.js');
const { createToolHtmlRenderer } = await import(dist + 'core/export-html/tool-renderer.js');
const { Container } = await import(tui + 'index.js');
const plain = text => text.replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, '').replace(/ +$/gm, '');
const path = join(cwd, 'sample.txt');
writeFileSync(path, Array.from({ length: 5 }, (_, i) => `needle ${i}`).join('\n'));

const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
let factory = () => ({ render: () => [] });
const uiContext = { theme, notify() {}, setWidget() {}, getEditorComponent: () => factory, setEditorComponent(made) { factory = made; made(ui, {}, {}); } };
await withSession({ paths: [plugin], factories: [createCodemodeExtension()], mode: 'tui', uiContext }, async (session, ctx) => {
  const html = createToolHtmlRenderer({ cwd, theme, getToolRenderers: name => rowRenderers(session, name) });
  let next = 0;
  const { execute } = session.getToolDefinition('codemode');
  const run = async code => {
    const row = new ToolExecutionComponent('codemode', `script-${next++}`, { code }, {}, rowRenderers(session, 'codemode'), ui, cwd);
    ui.clear();
    ui.addChild(row);
    row.setArgsComplete();
    row.markExecutionStarted();
    const partial = [];
    const { isError = false, ...result } = await execute('parent', { code }, undefined, update => {
      row.updateResult({ ...update, isError: false }, true);
      partial.push(plain(row.render(120).join('\n')));
    }, ctx);
    const finished = { ...result, isError };
    row.updateResult(finished, false);
    const closed = plain(row.render(120).join('\n'));
    row.setExpanded(true);
    const open = plain(row.render(120).join('\n'));
    html.renderCall(row.toolCallId, 'codemode', { code });
    const exported = html.renderResult(row.toolCallId, 'codemode', finished.content, finished.details, isError);
    const saved = new ToolExecutionComponent('codemode', `saved-${next}`, { code }, {}, rowRenderers(session, 'codemode'), ui, cwd);
    ui.clear();
    ui.addChild(saved);
    saved.setArgsComplete();
    saved.updateResult(finished, false);
    return { result: finished, partial, closed, open, exported, saved: plain(saved.render(120).join('\n')) };
  };

  const mixed = await run(`// @options: {}
const a = await tools.read({ path: 'sample.txt' });
const b = await tools.bash({ command: 'grep -c needle sample.txt' });
try { await tools.read({ path: 'gone.txt' }); } catch {}
text(a.split('\\n').length + ' lines');
console.log('logged');
return typeof b;`);
  assert.equal(mixed.result.isError, false, JSON.stringify(mixed.result));
  assert.ok(mixed.partial.some(frame => /└ ● Read sample\.txt$/.test(frame)), mixed.partial.join('\n'));
  assert.ok(mixed.partial.some(frame => /└ ● Read sample\.txt · [\d.]+m?s$/.test(frame)), 'a call stays until the next one begins');
  assert.match(mixed.closed, /● Codemode const a = await tools\.read\(.*(?:<1s|\ds)\n\s+└ Read 2 files, ran 1 shell command · 1 failed \(ctrl\+o to toggle\)\s*$/);
  assert.match(mixed.open, /● Codemode 7 lines.*(?:<1s|\ds)\n\s+├ \/\/ @options:/);
  assert.doesNotMatch(mixed.open, /Read 2 files/);
  assert.match(mixed.open, /│ return typeof b;\n\s+├ ● Read sample\.txt · \d+ms\n\s+├ ● Bash grep -c needle sample\.txt · \d+m?s\n\s+├ ● Read gone\.txt · \d+ms\n\s+│ ENOENT/);
  assert.match(mixed.open, /return typeof b;[\s\S]*5 lines[\s\S]*logged/);
  assert.equal(mixed.open.split('@options').length, 2);
  assert.match(mixed.saved, /<1s|\ds/, 'a restored row tells the time');
  assert.notEqual(mixed.exported.collapsed, undefined);
  assert.match(mixed.exported.expanded, /@options[\s\S]*sample\.txt/, 'an opened export shows the script first');
  assert.doesNotMatch(mixed.exported.expanded, /Read 2 files/);

  const failed = await run(`text('before'); await tools.read({ path: 'sample.txt' }); throw new TypeError('broken');`);
  assert.equal(failed.result.isError, true);
  assert.match(failed.closed, /├ Read 1 file\n\s+└ TypeError: broken \+\d+ lines \(/);

  const quiet = await run('const x = 1;');
  assert.match(quiet.closed, /└ Done\s*$/);
  assert.match((await run('const x = 1;\nconst y = 2;')).closed, /└ Done \(ctrl\+o to toggle\)\s*$/);
  assert.match(quiet.exported.expanded, /const/);

  const long = await run(`return Array.from({ length: 9000 }, (_, i) => 'row ' + i).join('\\n');`);
  assert.ok(long.result.details.fullOutputPath);
  assert.match(long.closed, /├ row 0 \+8999 lines \(/);
  assert.match(long.closed, /Full output:/);
  assert.equal(long.open.split('Full output:').length, 2);
  // Whether the path wraps depends on the machine's temporary folder.
  assert.ok(long.open.replace(/\s+/g, '').includes(`Fulloutput:${long.result.details.fullOutputPath}`));

  ui.clear();
  const twins = ['tools.a(1)', 'tools.a(1)'].map(code => new ToolExecutionComponent('codemode', `twin-${next++}`, { code }, {}, rowRenderers(session, 'codemode'), ui, cwd));
  for (const row of twins) {
    ui.addChild(row);
    row.updateResult({ content: [{ type: 'text', text: 'x' }], details: { calls: [] }, isError: false }, false);
  }
  assert.match(plain(ui.render(120).join('\n')), /Ran 2 scripts/);

  // While the script runs the closed row keeps its height, however narrow it is.
  ui.clear();
  const steady = new ToolExecutionComponent('codemode', `steady-${next++}`, { code: 'x' }, {}, rowRenderers(session, 'codemode'), ui, cwd);
  ui.addChild(steady);
  const frame = statuses => {
    const calls = statuses.map((status, i) => ({ id: `c${i}`, name: 'bash', args: JSON.stringify({ command: `echo ${i} ${'x'.repeat(60)}` }), status, ...(status !== 'running' && { durationMs: 1234 }) }));
    steady.updateResult({ content: [], details: { calls }, isError: false }, true);
    return plain(ui.render(40).join('\n'));
  };
  const frames = [frame(['running']), frame(['ok']), frame(['ok', 'running']), frame(['ok', 'running', 'ok']), frame(['ok', 'error', 'ok'])];
  assert.deepEqual(frames.map(text => text.split('\n').length), frames.map(() => 3), frames.join('\n'));
  assert.match(frames[3], /● Bash echo 1/, 'a call that still runs comes before one that ended');

  // One call can stand for several agents, or for none.
  ui.clear();
  const asking = new ToolExecutionComponent('codemode', `asking-${next++}`, { code: 'x' }, {}, rowRenderers(session, 'codemode'), ui, cwd);
  ui.addChild(asking);
  const nested = [{ tasks: [{ agent: 'a' }, { agent: 'b' }] }, { action: 'status', id: '1' }].map((args, i) => ({ id: `n${i}`, name: 'subagent', args: JSON.stringify(args), status: 'ok' }));
  asking.updateResult({ content: [], details: { calls: nested }, isError: false }, false);
  assert.match(plain(ui.render(120).join('\n')), /Launched 2 agents/);

  // Pi cuts long arguments, which leaves nothing to parse.
  const cut = await run(`await tools.bash({ command: 'true # ${'x'.repeat(300)}' });`);
  assert.match(cut.open, /● Bash \{"command":"true #[\s│]+x+/);
});
console.log(`${host} codemode: live calls, sentence, first line, failure, cut output and arguments, saved time and export OK`);
