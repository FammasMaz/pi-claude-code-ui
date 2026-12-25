// The real plugin on real sessions: Pi runs its own tools, and the rows still tell what they did.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dist, host, plainPaths, tui } from './hosts/host.mjs';
import { cwd, plugin, rowRenderers, withSession } from './hosts/session.mjs';
import { settled as drawn } from './settled.mjs';
import { offlineStream } from './hosts/stream.mjs';

const { AgentSession, ModelRuntime, SessionManager, ToolExecutionComponent, createBashToolDefinition, createWriteToolDefinition } = await import(dist + 'index.js');
const { theme } = await import(dist + 'modes/interactive/theme/theme.js');
const { Container } = await import(tui + 'index.js');
const spinner = fileURLToPath(new URL('../extensions/spinner.ts', import.meta.url));
const file = name => join(cwd, name);
const text = path => readFileSync(path, 'utf8');
const plain = lines => lines.join('\n').replace(/\x1b(?:\[[0-9;]*m|\][^\x07]*\x07)/g, '');

// Rows are drawn 110 wide, and cut at the width of a real terminal.
process.stdout.columns = 120;

// Before the plugin is loaded, whose snapshots are the only reads that open a handle.
const opened = [], disk = createRequire(import.meta.url)('node:fs').promises, { open } = disk;
disk.open = (path, ...rest) => { opened.push(path); return open(path, ...rest); };
syncBuiltinESMExports();

const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModels('anthropic')[0];
await modelRuntime.setRuntimeApiKey(model.provider, 'offline-fixture');

const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
let editor = () => ({ render: () => [] });
const notices = [];
const uiContext = { theme, notify: message => notices.push(message), getEditorComponent: () => editor,
  setEditorComponent(next) { editor = next; next(ui, {}, {}); },
  setWidget(_, content) { if (typeof content === 'function') content(ui, theme); } };

/** One model turn whose tool calls run as in a real session; returns what was saved. */
async function turn(calls, { paths = [plugin], factories = [], setup, finish, ...options } = {}, inspect) {
  const sessionManager = SessionManager.create(cwd);
  let saved;
  await withSession({ paths, factories, model, modelRuntime, sessionManager, ...options }, async session => {
    session.agent.state.messages = [];
    setup?.(session);
    session.agent.streamFunction = offlineStream(model, calls.map(([id, name, args]) => ({ type: 'toolCall', id, name, arguments: args })), { inspect });
    await session.prompt('fixture');
    await finish?.();
    const messages = SessionManager.open(session.sessionFile).getBranch().map(entry => entry.message).filter(Boolean);
    const asked = messages.find(message => message.role === 'assistant').content;
    saved = messages.filter(message => message.role === 'toolResult').map(result =>
      ({ id: result.toolCallId, name: result.toolName, args: asked.find(call => call.id === result.toolCallId).arguments, result }));
  });
  for (const { id, result } of saved) assert.doesNotMatch(JSON.stringify(result.details ?? null), /\\u001b/, `${id}: colours are chosen when drawing, not saved`);
  return id => saved.find(entry => entry.id === id);
}

/** A row restored from the saved session, long after the files changed. */
async function restored(session, { id, name, args, result }, expanded = false) {
  const row = new ToolExecutionComponent(name, id, args, {}, rowRenderers(session, name), ui, cwd);
  row.setExpanded(expanded);
  row.updateResult(result);
  return settled(row, id);
}
const settled = async row => plain(await drawn(row, 110));

// Pi makes these functions anew for every bash definition.
const facts = definition => ({ ...definition, execute: 0, renderCall: 0, renderResult: 0 });

// The definition is Pi's in everything but how it runs, whichever entry point loads first.
await withSession({}, async native => {
  for (const paths of [[plugin], [spinner, plugin], [plugin, spinner]]) {
    await withSession({ paths }, async session => {
      const compare = () => {
        for (const name of ['write', 'edit']) {
          const ours = session.getToolDefinition(name), theirs = native.getToolDefinition(name);
          assert.notEqual(ours.execute, theirs.execute);
          assert.deepEqual({ ...ours, execute: 0 }, { ...theirs, execute: 0 });
          assert.equal(session.getAllTools().find(tool => tool.name === name).sourceInfo.source, 'builtin');
        }
        const { displaySummary, ...properties } = session.getToolDefinition('bash').parameters.properties;
        const bash = native.getToolDefinition('bash');
        assert.ok(displaySummary.description);
        assert.deepEqual(properties, bash.parameters.properties);
        assert.deepEqual({ ...facts(session.getToolDefinition('bash')), parameters: 0, promptGuidelines: 0 }, { ...facts(bash), parameters: 0, promptGuidelines: 0 });
        assert.equal(session.getToolDefinition('bash').promptGuidelines.length, bash.promptGuidelines.length + 1);
        assert.equal(session.getAllTools().find(tool => tool.name === 'bash').sourceInfo.source, 'builtin');
      };
      compare();
      await session.reload();
      compare();
    });
  }
});

// The label mode belongs to the session, a trusted project's included, and stays until a reload.
await withSession({}, async native => {
  await withSession({ paths: [plugin], settings: { bashIntent: 'off' } }, async off => {
    await withSession({ paths: [plugin], settings: { bashIntent: true } }, async on => {
      const theirs = native.getToolDefinition('bash');
      assert.deepEqual(facts(off.getToolDefinition('bash')), facts(theirs));
      assert.ok('displaySummary' in on.getToolDefinition('bash').parameters.properties);
      assert.ok(!('displaySummary' in theirs.parameters.properties), 'the shared schema is untouched');
    });
  });
});

// However much a call changes, the session file grows by a few megabytes at most.
{
  const lines = value => Array.from({ length: 25_000 }, (_, i) => `${value} ${i}\n`).join('');
  for (const name of ['big-write.txt', 'big-bash.txt']) writeFileSync(file(name), lines('old'));
  const saved = await turn([['big-write', 'write', { path: 'big-write.txt', content: lines('new') }], ['big-bash', 'bash', { command: "sed -i.bak 's/old/new/' big-bash.txt" }]]);
  for (const diff of [saved('big-write').result.details.diff, saved('big-bash').result.details.fileEdits[0].diff]) {
    assert.deepEqual([diff.lines.length, diff.added, diff.removed, diff.omitted], [20_000, 25_000, 25_000, 30_000]);
  }
}

// Whoever else provides Write runs it alone, and our row does not pretend to know the file.
const ran = [];
const foreign = { ...createWriteToolDefinition(cwd), async execute(_, { path }) { ran.push(path); return { content: [{ type: 'text', text: 'remote' }], details: { theirs: true } }; } };
for (const [path, options] of [
  ['extension', { factories: [pi => pi.registerTool(foreign)] }], ['sdk', { customTools: [foreign] }], ['override', { baseToolsOverride: { write: foreign } }],
]) {
  await withSession({ paths: [plugin], ...options }, async (_, context) => {
    const { result } = await context.executeTool('write', { path, content: 'x' });
    assert.deepEqual(result.details, { theirs: true });
  });
  assert.throws(() => text(file(path)), { code: 'ENOENT' });
}
assert.deepEqual(ran, ['extension', 'sdk', 'override']);

// Each write sees what it replaced, even in parallel; changed arguments are shown as written, not as asked.
writeFileSync(file('old.txt'), 'one\ntwo\n');
writeFileSync(file('same.txt'), 'same\n');
writeFileSync(file('binary.txt'), Buffer.from([0xff, 0, 1]));
writeFileSync(file('hidden.txt'), 'secret', { mode: 0o200 });
mkdirSync(file('folder'));
const rewrites = { path: { path: '@moved file.txt' }, body: { content: 'rewritten' }, both: { path: '~/both.txt', content: 'actual' } };
const read = await turn([
  ['new', 'write', { path: 'sub/new.ts', content: 'const a = 1;\n' }],
  ['diff', 'write', { path: 'old.txt', content: 'one\n2\n' }],
  ['same', 'write', { path: 'same.txt', content: 'same\n' }],
  ['A', 'write', { path: 'race.txt', content: 'A\n' }], ['B', 'write', { path: './race.txt', content: 'B\n' }], ['C', 'write', { path: file('race.txt'), content: 'C\n' }],
  ['binary', 'write', { path: 'binary.txt', content: 'plain' }], ['hidden', 'write', { path: 'hidden.txt', content: 'plain' }],
  ['path', 'write', { path: 'asked.txt', content: 'original' }], ['body', 'write', { path: 'body.txt', content: 'original' }], ['both', 'write', { path: 'asked.txt', content: 'original' }],
  ['fail', 'write', { path: 'folder', content: 'x' }],
], { factories: [pi => pi.on('tool_call', event => { Object.assign(event.input, rewrites[event.toolCallId]); })] });

const kinds = { new: 'new', diff: 'diff', same: 'noChange', A: 'new', B: 'diff', C: 'diff', binary: undefined, path: 'new', body: 'new', both: 'new', fail: undefined };
for (const [id, kind] of Object.entries(kinds)) assert.equal(read(id).result.details?._type, kind, id);
const canRead = (() => { try { return !!text(file('hidden.txt')); } catch { return false; } })();
if (canRead) console.warn('SKIP unreadable file: these privileges can read it');
else {
  assert.equal(read('hidden').result.details, undefined, 'unreadable is not new');
  chmodSync(file('hidden.txt'), 0o600);
}
assert.equal(text(file('hidden.txt')), 'plain');
assert.equal(text(file('race.txt')), 'C\n');
assert.deepEqual(read('B').result.details.diff.lines.map(line => [line.type, line.content]), [['del', 'A'], ['add', 'B']]);
assert.deepEqual(read('new').result.details, { _type: 'new', lines: 1, filePath: 'sub/new.ts' }, 'nothing the call already says is saved twice');
assert.equal(read('path').result.details.writtenPath, file(plainPaths ? 'moved file.txt' : '@moved file.txt'));
assert.ok(!('content' in read('path').result.details));
assert.equal(read('body').result.details.content, 'rewritten');
assert.ok(read('fail').result.isError);
assert.equal(text(join(process.env.HOME, 'both.txt')), 'actual');

rmSync(cwd, { recursive: true });
mkdirSync(cwd);
await withSession({ paths: [plugin], mode: 'tui', uiContext }, async session => {
  for (const [id, header, body] of [
    ['new', /● Create sub\/new\.ts/, /const a = 1/], ['diff', /● Write old\.txt/, /two[\s\S]*2/], ['same', /● Write same\.txt/, /no changes/],
    ['path', plainPaths ? /● Create moved file\.txt/ : /● Create @moved file\.txt/, /original/], ['body', /● Create body\.txt \(1 line\)/, /rewritten/], ['both', /● Create ~\/both\.txt/, /actual/],
    ['binary', /● Write binary\.txt/, /Written/], ['fail', /● Write folder/, /EISDIR|directory/],
  ]) {
    const frame = await restored(session, read(id));
    assert.match(frame, header, id);
    assert.match(frame, body, id);
  }
  assert.doesNotMatch(await restored(session, read('body')), /original/);
  assert.match(await restored(session, read('binary'), true), /plain/, 'the text itself can still be opened');
  assert.deepEqual(readdirSync(cwd), []);
});

// Bash: the row of a command that only changes files is rebuilt from what was found on disk around it.
rmSync(cwd, { recursive: true });
mkdirSync(join(cwd, 'sub'), { recursive: true });
const seeds = { 'old.txt': 'one\ntwo\n', 'fail.txt': 'one\n', 'same.txt': 'same\n', 'still.txt': 'same\n', 'asked.txt': 'one\n', 'other.txt': 'one\n', 'a.txt': 'one\n', 'b.txt': 'one\n', 'partial.txt': 'one\n' };
for (const [name, content] of Object.entries(seeds)) writeFileSync(file(name), content);
for (const name of ['binary.txt', 'blob.bin', 'blob2.bin']) writeFileSync(file(name), Buffer.from([0xff, 0, 1]));
const sed = (from, to, name) => `perl -pi -e 's/${from}/${to}/' ${name}`;
const swaps = { swapped: sed('one', 'ONE', 'other.txt'), plainer: 'echo hooked' };
const shell = await turn([
  ['create', { command: 'cd sub && echo hello > made.txt', displaySummary: 'Make a file' }], ['over', { command: "cat > old.txt <<'EOF'\none\n2\nEOF" }],
  ['edit', { command: sed('one', 'uno', 'a.txt') }], ['none', { command: sed('absent', 'x', 'same.txt') }],
  ['blind', { command: 'echo text > binary.txt' }], ['blindEdit', { command: 'echo more >> binary.txt' }],
  ['mixed', { command: `${sed('one', 'uno', 'partial.txt')} && ${sed('x', 'y', 'nowhere.txt')}` }],
  ['fail', { command: "sed -i.bak 's/one/uno/' fail.txt missing.txt" }],
  ['swapped', { command: sed('one', 'uno', 'asked.txt') }], ['plainer', { command: 'echo asked > asked.txt' }], ['ordinary', { command: 'printf "%s\\n" a b; exit 7' }],
  ['denied', { command: sed('one', 'uno', 'b.txt') }], ['printed', { command: 'tee blob.bin <<EOF\n$((1000 + 234))\nEOF' }],
  ['shown', { command: "tee shown.txt <<'EOF'\nred\n\nblue\nEOF" }], ['again', { command: "tee still.txt <<'EOF'\nsame\nEOF" }],
  ['long', { command: `tee long.txt <<'EOF'\n${'line\n'.repeat(2500)}EOF` }],
  ['parens', { command: "tee blob2.bin <<EOF\n$(printf '(no %s)' output)\nEOF" }],
].map(([id, args]) => [id, 'bash', args]), {
  factories: [pi => pi.on('tool_call', async event => {
    if (event.toolCallId in swaps) event.input.command = swaps[event.toolCallId];
    if (event.toolCallId === 'denied') return { block: true, reason: 'not allowed' };
  })],
});
const race = await turn(['A', 'B'].map(id => [id, 'bash', { command: `echo ${id} > ${id === 'A' ? '' : './'}race.txt` }]));
// The command goes where the prefix says, which its text does not tell.
const prefixed = await turn([['prefix', 'bash', { command: 'echo x > here.txt' }]], { settings: { shellCommandPrefix: 'cd sub' } });
assert.equal(text(join(cwd, 'sub', 'here.txt')), 'x\n', 'the prefix is honored');
// From a linked folder `..` leaves the folder it links to, not the one the link is in.
mkdirSync(join(cwd, 'real', 'leaf'), { recursive: true });
symlinkSync(join('real', 'leaf'), file('link'));
writeFileSync(file('target'), 'decoy\n');
const linked = await turn([['link', 'bash', { command: 'cd link && echo test > ../target' }], ['dots', 'bash', { command: 'echo test > sub/../dots.txt' }]]);
assert.deepEqual([text(join(cwd, 'real', 'target')), text(file('target'))], ['test\n', 'decoy\n']);
assert.deepEqual(['link', 'dots'].map(id => linked(id).result.details.fileEdits.length ?? linked(id).result.details.fileEdits), [false, 1]);
// Started from a link, bash takes `..` from the path in $PWD, not from the folder it is in.
mkdirSync(join(cwd, 'far', 'home'), { recursive: true });
symlinkSync(cwd, file('far/home/here'));
const { PWD } = process.env;
process.env.PWD = file('far/home/here');
const above = await turn([['up', 'bash', { command: 'cd .. && echo test > up.txt' }], ['down', 'bash', { command: 'cd sub && echo test > down.txt' }]]);
if (PWD === undefined) delete process.env.PWD; else process.env.PWD = PWD;
assert.equal(text(file('far/home/up.txt')), 'test\n');
assert.equal(above('up').result.details.fileEdits, false);
assert.equal(above('down').result.details.fileEdits.length, 1);
const edits = Object.fromEntries([...['create', 'over', 'edit', 'none', 'blind', 'blindEdit', 'mixed', 'fail', 'swapped', 'plainer', 'ordinary'].map(id => [id, shell(id)]),
  ['A', race('A')], ['B', race('B')], ['prefix', prefixed('prefix')]].map(([id, { result: { details } }]) => [id,
    details && [Array.isArray(details.fileEdits) ? details.fileEdits.map(edit => `${edit.path} +${edit.diff.added}-${edit.diff.removed}${edit.created ? ' new' : ''}`) : details.fileEdits, details.fileEditsUnknown]]));
assert.deepEqual(edits, {
  create: [['made.txt +1-0 new'], undefined], over: [['old.txt +1-1'], undefined], edit: [['a.txt +1-1'], undefined], none: [[], undefined],
  blind: [[], ['binary.txt']], blindEdit: [[], ['binary.txt']], mixed: [['partial.txt +1-1'], ['nowhere.txt']], fail: [['fail.txt +1-1'], ['missing.txt']],
  A: [[], ['race.txt']], B: [[], ['./race.txt']], swapped: [false, undefined], plainer: [false, undefined], prefix: [false, undefined], ordinary: undefined,
});
assert.equal(shell('fail').result.isError, true);
assert.equal(text(file('other.txt')), 'ONE\n');
assert.equal(text(file('asked.txt')), 'one\n');

rmSync(cwd, { recursive: true });
mkdirSync(cwd);
// Before its result a row goes by the session it runs in.
const started = session => {
  const row = new ToolExecutionComponent('bash', 'live', { command: 'echo x > here.txt' }, {}, rowRenderers(session, 'bash'), ui, cwd);
  row.setArgsComplete();
  row.markExecutionStarted();
  return row;
};
await withSession({ paths: [plugin], mode: 'tui', uiContext }, async session => {
  for (const [id, header, body, entry = shell(id)] of [
    ['create', /● Create \(echo\) sub\/made\.txt — Make a file/, /new file[\s\S]*hello/], ['over', /● Write \(heredoc\) old\.txt/, /two[\s\S]*2/],
    ['edit', /● Edit \(perl\) a\.txt/, /one[\s\S]*uno/], ['none', /● Edit \(perl\) same\.txt/, /no changes/],
    ['blind', /● Write \(echo\) binary\.txt/, /binary\.txt \(diff not available\)/], ['blindEdit', /● Edit \(append\) binary\.txt/, /diff not available/],
    ['mixed', /● Edit \(perl\) partial\.txt \(\+1 files\)/, /uno[\s\S]*nowhere\.txt \(diff not available\)/], ['fail', /● Edit \(sed\) fail\.txt/, /Exit \d+[\s\S]*uno/],
    ['denied', /● Edit \(perl\) b\.txt/, /Failed/],
    ['A', /● Write \(echo\) race\.txt/, /diff not available/, race('A')], ['link', /● Bash cd link/, /Done/, linked('link')], ['ordinary', /● Bash printf/, /Exit 7 \(2 lines\)/],
    ['swapped', /● Bash perl/, /Done/], ['plainer', /● Bash echo asked/, /Done/], ['prefix', /● Bash echo x/, /Done/, prefixed('prefix')],
  ]) {
    const frame = await restored(session, entry);
    assert.match(frame, header, id);
    assert.match(frame, body, id);
  }
  // Pi 1.10 saves how long a call took.
  if (host !== '1.0.1') assert.match(await restored(session, shell('ordinary')), /<1s|\ds/);
  assert.match(await restored(session, shell('ordinary'), true), /printf "%s[\s\S]*Exit 7[\s\S]* a +\n +b /, 'an opened row shows the command and its output');
  const printed = await restored(session, shell('printed'), true);
  assert.match(printed, /1234[\s\S]*blob\.bin \(diff not available\)/, 'an opened row shows what the command really printed');
  assert.match(await restored(session, shell('parens'), true), /Done \(1 line\)/, 'even if it looks like the note of an empty output');
  assert.doesNotMatch(await restored(session, shell('create'), true), /Done|no output/);
  // A closed row says that there is output behind the diff.
  for (const [id, body] of [['shown', /new file[\s\S]*blue[\s\S]*└ 2 lines of output \(ctrl\+o to toggle\)\s*$/], ['again', /├ ● no changes\s+└ 1 line of output \(ctrl\+o/],
    ['printed', /diff not available\)\s+└ 1 line of output \(ctrl\+o/], ['long', /└ \d+ lines of output \[truncated\] \(ctrl\+o/]]) {
    assert.match(await restored(session, shell(id)), body, id);
    assert.doesNotMatch(await restored(session, shell(id), true), /of output/, `${id}, opened`);
  }
  for (const id of ['create', 'over', 'none', 'blind', 'fail', 'ordinary']) assert.doesNotMatch(await restored(session, shell(id)), /of output/, id);
  assert.match(plain(started(session).render(110)), /● Write \(echo\) here\.txt/);
  process.env['BASH_FUNC_echo%%'] = '() { :; }';
  try { assert.match(plain(started(session).render(110)), /● Bash echo x/); } finally { delete process.env['BASH_FUNC_echo%%']; }
});
for (const paths of [[plugin], [plugin, spinner], [spinner, plugin]]) {
  await withSession({ paths, settings: { shellCommandPrefix: 'cd sub' }, mode: 'tui', uiContext }, async session => {
    for (let i = 0; i < 2; i++) {
      const row = started(session);
      assert.match(plain(row.render(110)), /● Bash echo x/);
      row.updateResult({ content: [{ type: 'text', text: 'blocked' }], isError: true }, false);
      assert.match(plain(row.render(110)), /● Bash echo x/, 'nor once it is blocked');
      await session.reload();
    }
  });
}
// Without a record of ours nothing is known about the file, and the output is whoever ran the command's.
await withSession({ paths: [plugin], mode: 'tui', uiContext }, async session => {
  const result = { content: [{ type: 'text', text: 'REMOTE OUTPUT' }], isError: false };
  const frame = await restored(session, { id: 'remote', name: 'bash', args: { command: 'echo hello > fake' }, result }, true);
  assert.match(frame, /● Bash[\s\S]*REMOTE OUTPUT/);
  assert.doesNotMatch(frame, /Written/);
});

// Edit: a row on screen shows the lines of the file the model wrote its edits against, and keeps them once Pi has run them.
rmSync(cwd, { recursive: true });
mkdirSync(join(cwd, 'folder'), { recursive: true });
const rows = Array.from({ length: 120 }, (_, i) => `row-${i + 1}!`);
const change = (n, newText = `new-${n}`) => ({ oldText: `row-${n}!`, newText });
const at = plainPaths ? 'at.txt' : '@at.txt';
const reset = () => {
  for (const name of ['pair.txt', at, 'wide name.txt', 'near name.txt', 'hooked.txt', 'moved.txt', 'blocked.txt', 'odd.txt', 'same.txt', 'dup.txt', 'nested.txt']) writeFileSync(file(name), rows.join('\n'));
  writeFileSync(join(process.env.HOME, 'home.txt'), rows.join('\n'));
  writeFileSync(file('big.txt'), [...rows, 'x'.repeat(1_100_000)].join('\n'));
};
if (process.platform !== 'win32') execFileSync('mkfifo', [file('pipe')]);
const edit = (id, path, ...edits) => [id, 'edit', { path, edits }];
const calls = [
  edit('a', 'pair.txt', change(1, 'new-1\nx\ny')), edit('b', './pair.txt', change(81)),
  ['made', 'write', { path: 'made.txt', content: rows.join('\n') }], edit('after', 'made.txt', change(41)),
  // The model may type another space than the name has; a name that has it is found first.
  edit('wide', 'wide\u3000name.txt', change(41)), ['nearby', 'write', { path: 'near\u3000name.txt', content: rows.slice(5).join('\n') }], edit('near', 'near\u3000name.txt', change(41)),
  edit('at', '@at.txt', change(41)), edit('home', '~/home.txt', change(41)), edit('big', 'big.txt', change(41)),
  edit('path', 'asked.txt', change(41)), edit('edits', 'hooked.txt', change(41)), edit('block', 'blocked.txt', change(41)), edit('pipe', 'pipe', change(41)),
  edit('miss', 'pair.txt', change(500)), edit('folder', 'folder', change(41)),
  ['string', 'edit', { path: 'odd.txt', edits: JSON.stringify([change(41)]) }], edit('idle', 'same.txt', change(7, 'row-7!'), change(41)),
];
const hooks = pi => pi.on('tool_call', ({ toolCallId: id, input }) => {
  if (id === 'path') input.path = 'moved.txt';
  if (id === 'edits') input.edits = [change(42)];
  if (id === 'block' || id === 'pipe') return { block: true, reason: 'denied' };
});
const live = {}, first = {};
const onScreen = session => session.subscribe(event => {
  // As InteractiveMode: the call is complete once its message is, and extensions have seen that first.
  if (event.type === 'message_end' && event.message.role === 'assistant') {
    for (const call of event.message.content) if (call.type === 'toolCall') {
      const row = live[call.id] = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, rowRenderers(session, call.name), ui, cwd);
      row.setArgsComplete();
      row.render(110);
      first[call.id] = settled(row, call.id);
    }
  }
  if (event.type === 'tool_execution_end') first[event.toolCallId] = first[event.toolCallId]?.then(frame => {
    live[event.toolCallId].updateResult({ ...event.result, isError: event.isError });
    return frame;
  });
});
const saved = [{ oldLine: 41, newLine: 41 }];
for (const toolExecution of ['parallel', 'sequential']) {
  reset();
  for (const name of ['made.txt', 'near\u3000name.txt']) rmSync(file(name), { force: true });
  opened.length = 0;
  const frames = {};
  const found = await turn(calls, { mode: 'tui', uiContext, factories: [hooks],
    setup(session) { session.agent.toolExecution = toolExecution; onScreen(session); },
    async finish() {
      for (const [id, name] of calls) if (name === 'edit') {
        assert.equal(/at line/.test(await first[id]), ['a', 'b', 'wide', 'at', 'home', 'edits', 'block', 'string', 'idle'].includes(id), `${id} before it ran: ${await first[id]}`);
        frames[id] = await settled(live[id], id);
      }
    } });
  const details = id => found(id).result.details ?? {};
  // One look per file, before anything runs, and none at what a write of the same message is about to make.
  assert.deepEqual(opened.filter(path => !/made|near/.test(path)), ['pair.txt', 'wide name.txt', at, join(process.env.HOME, 'home.txt'), 'big.txt', 'hooked.txt', 'blocked.txt', 'pipe', 'folder', 'odd.txt', 'same.txt']
    .map(name => name.startsWith('/') ? name : file(name)));
  assert.deepEqual([details('a').preview, details('b').preview, details('b').firstChangedLine], [[{ oldLine: 1, newLine: 1 }], [{ oldLine: 81, newLine: 81 }], 83]);
  for (const id of ['wide', 'at', 'home', 'string', 'idle']) assert.deepEqual(details(id).preview, saved, id);
  for (const id of ['after', 'near', 'big', 'path', 'edits', 'block', 'miss', 'folder']) assert.ok(!('preview' in details(id)), id);
  assert.deepEqual(details('path').executed, { path: 'moved.txt', edits: [change(41)] });
  assert.deepEqual(details('edits').executed, { path: 'hooked.txt', edits: [change(42)] });
  for (const id of ['a', 'after', 'at', 'string', 'big']) assert.ok(!('executed' in details(id)), id);
  for (const id of ['block', 'pipe', 'miss', 'folder']) assert.ok(found(id).result.isError, id);
  rmSync(cwd, { recursive: true });
  mkdirSync(join(cwd, 'folder'), { recursive: true });
  opened.length = 0;
  await withSession({ paths: [plugin], mode: 'tui', uiContext }, async session => {
    for (const [id, body] of [['a', /at line 1\b/], ['b', /at line 81/], ['after', /at line 41/], ['wide', /at line 41/], ['near', /at line 36/], ['at', /at line 41/], ['home', /at line 41/], ['big', /at line 41/], ['string', /at line 41/], ['idle', /at line 41/],
      ['path', /● Edit moved\.txt[\s\S]*at line 41/], ['edits', /row-42![\s\S]*at line 42/], ['block', /row-41![\s\S]*denied/], ['miss', /row-500![\s\S]*Could not find/]]) {
      const frame = await restored(session, found(id));
      assert.match(frame, body, id);
      if (['block', 'miss'].includes(id)) assert.doesNotMatch(frame, /at line/, 'nothing changed there');
      if (['edits'].includes(id)) assert.doesNotMatch(frame, /row-41!/);
      assert.equal(frame, frames[id], id);
    }
  });
  assert.deepEqual(opened, [], 'a restored row reads nothing');
  if (process.platform !== 'win32') execFileSync('mkfifo', [file('pipe')]);
}

// Nobody is shown lines before an edit that has no row of its own, or that somebody else runs.
const parent = { name: 'parent', label: 'parent', description: 'fixture', parameters: { type: 'object', properties: {} },
  execute: async (_id, _args, _signal, _update, ctx) => (await ctx.executeTool('edit', { path: 'nested.txt', edits: [change(81)] })).result };
const provider = { ...createWriteToolDefinition(cwd), name: 'edit', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: { theirs: true } }) };
for (const [call, options, expected] of [
  [edit('rpc', 'nested.txt', change(81)), { mode: 'rpc' }, 81],
  [['nested', 'parent', {}], { mode: 'tui', uiContext, factories: [pi => pi.registerTool(parent)] }, 81],
  [edit('theirs', 'nested.txt', change(81)), { mode: 'tui', uiContext, factories: [pi => pi.registerTool(provider)] }],
]) {
  reset();
  opened.length = 0;
  const { result } = (await turn([call], options))(call[0]);
  assert.equal(result.isError, false, call[0]);
  assert.deepEqual(opened, [], call[0]);
  if (expected) assert.deepEqual([result.details.firstChangedLine, 'preview' in result.details, 'executed' in result.details], [expected, false, false], call[0]);
  else assert.deepEqual(result.details, { theirs: true });
}
// Nor in a UI nothing is drawn in, or when the session does not let the model edit.
reset();
opened.length = 0;
const undrawn = await turn([edit('undrawn', 'nested.txt', change(81))], { mode: 'tui', uiContext: { theme, notify() {} } });
assert.ok(!('preview' in undrawn('undrawn').result.details));
const inactive = await turn([edit('inactive', 'nested.txt', change(81))], { mode: 'tui', uiContext, settings: { defaultTools: ['read'] } });
assert.match(inactive('inactive').result.content[0].text, /not found/);
const disabled = await turn([edit('disabled', 'nested.txt', change(81))], { mode: 'tui', uiContext, setup: session => session.setActiveToolsByName(['read']) });
assert.ok(disabled('disabled').result.isError);
assert.deepEqual(opened, []);
// A URL names a file as it does for Pi, and a second copy of the plugin does not take the lines away.
const copy = join(process.env.HOME, 'copy');
cpSync(join(plugin, '..'), join(copy, 'extensions'), { recursive: true });
symlinkSync(join(plugin, '..', '..', 'node_modules'), join(copy, 'node_modules'));
for (const paths of [[plugin], [plugin, join(copy, 'extensions', 'index.ts')], [join(copy, 'extensions', 'index.ts'), plugin]]) {
  reset();
  opened.length = 0;
  const found = await turn([edit('url', pathToFileURL(file('pair.txt')).href, change(1, 'new-1\nx')), edit('path', 'pair.txt', change(81))], { paths, mode: 'tui', uiContext });
  assert.deepEqual(['url', 'path'].map(id => found(id).result.details.preview?.[0].oldLine), [1, 81]);
  assert.deepEqual(opened, [file('pair.txt')]);
}

// Cancelled once started: nothing is written.
await withSession({ paths: [plugin] }, async (session, context) => {
  writeFileSync(file('cancel.txt'), 'old');
  const controller = new AbortController();
  const running = session.getToolDefinition('write').execute('cancel', { path: 'cancel.txt', content: 'new' }, controller.signal, undefined, context);
  controller.abort();
  await assert.rejects(running, /aborted/);
  assert.equal(text(file('cancel.txt')), 'old');
});

// A host whose first merge no longer passes through us: tools work, and the loss is said once.
const proto = AgentSession.prototype, hook = proto._refreshToolRegistry;
const { original } = Object.getOwnPropertySymbols(proto).map(key => proto[key]).find(value => value?.refresh === hook);
for (let i = 0; i < 2; i++) {
  notices.length = 0;
  try {
    await withSession({ paths: [plugin], mode: 'tui', uiContext, factories: [() => { proto._refreshToolRegistry = original; }] }, async (session, context) => {
      assert.equal(notices.filter(message => /Tools run normally, but bash labels and some diffs may be missing/.test(message)).length, i ? 0 : 1);
      const { result } = await context.executeTool('write', { path: 'native-' + i, content: 'x' });
      assert.equal(result.details, undefined);
      assert.equal(text(file('native-' + i)), 'x');
      const row = new ToolExecutionComponent('write', 'w', { path: 'native', content: 'x' }, {}, rowRenderers(session, 'write'), ui, cwd);
      row.updateResult({ ...result, isError: false }, false);
      assert.match(plain(row.render(80)), /● Write native[\s\S]*Written/);
    });
  } finally { proto._refreshToolRegistry = hook; }
}

console.log(`${host} execution: Write, Edit and Bash run in Pi; new, changed, unreadable and contested files are told apart after a cold restore`);
