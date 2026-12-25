import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { dist, host, tui } from './host.mjs';
import { rowRenderers, withSession } from './session.mjs';
import { settled as drawn } from '../settled.mjs';

const [mode, phase] = process.argv.slice(2);
const {theme} = await import(dist + 'modes/interactive/theme/theme.js');
const {ToolExecutionComponent} = await import(dist + 'index.js');
const cwd = process.cwd();

const { Container } = await import(tui + 'index.js');
const ui = Object.assign(new Container(), { terminal: {}, requestRender() {} });
let editor = () => ({ render: () => [] });
const uiContext = { theme, notify() {}, getEditorComponent: () => editor, setEditorComponent(next) { editor = next; next(ui, {}, {}); },
  setWidget(_, content) { if (typeof content === 'function') content(ui, theme); } };
const plugin = fileURLToPath(new URL('../../extensions/index.ts', import.meta.url));
const settled = async (row, width) => (await drawn(row, width)).join('\n');
const before = 'contextOnly\noldAlpha\noldBeta\ntailOnly\n';
const cases = [
  ['edit', 'edit.txt', {path:'edit.txt', edits:[{oldText:'oldBeta',newText:'newBeta'}, {oldText:'oldAlpha',newText:'newAlpha'}]}],
  ['write', 'overwrite.txt', {path:'overwrite.txt', content:'newAlpha\n'}],
  ['write', 'create.txt', {path:'create.txt', content:'newAlpha\n'}],
  ['bash', 'shell.txt', {command:'echo newAlpha > shell.txt'}],
];
if (mode === 'plugin') cases.push(['apply_patch', 'patch.txt', {patchText:'*** Begin Patch\n*** Update File: patch.txt\n@@\n-oldAlpha\n+newAlpha\n*** End Patch'}]);
await withSession({ paths: mode === 'plugin' ? [plugin] : [], mode: 'tui', uiContext }, async session => {
  for (const [name, file, args] of cases) {
    const live = phase === 'live';
    const record = `../${file}.json`;
    if (live && file !== 'create.txt') writeFileSync(file, before);
    if (phase === 'changed') writeFileSync(file, '\n'.repeat(40) + before);
    if (phase === 'deleted') rmSync(file);
    const saved = live ? undefined : JSON.parse(readFileSync(record,'utf8'));
    const def = session.getToolDefinition(name);
    const row = new ToolExecutionComponent(name, file, saved?.args ?? args, {showImages:false}, rowRenderers(session, name), ui, cwd);
    ui.addChild(row);
    if (live) {
      session.sessionManager.appendMessage({role:'assistant', content:[{type:'toolCall', id:file, name, arguments:args}], timestamp:1});
      row.setArgsComplete();
      await settled(row, 110);
      row.markExecutionStarted();
      const result = name === 'apply_patch' ? {content:[{type:'text',text:'Applied'}]} : await def.execute(file, args, undefined, undefined, {cwd, sessionManager:session.sessionManager});
      if (name === 'apply_patch') writeFileSync(file, before.replace('oldAlpha','newAlpha'));
      assert.ok(!result.isError);
      assert.ok(readFileSync(file,'utf8').includes('newAlpha'));
      const message = {role:'toolResult', toolName:name, toolCallId:file, content:result.content, details:result.details, isError:false};
      row.updateResult(result, false);
      writeFileSync(record, JSON.stringify({args, message}));
    } else {
      // Pi does not replay setArgsComplete/markExecutionStarted for stored toolResult messages.
      row.setExpanded(false);
      row.updateResult(saved.message);
    }
    const initial = await settled(row, 110);
    row.setExpanded(true);
    const expanded = await settled(row, 84);
    row.setExpanded(false);
    const restored = await settled(row, 110);
    const frames = JSON.stringify([initial, expanded, restored]);
    if (live) writeFileSync(record + '.frames', frames);
    const plain = stripVTControlCharacters(initial).replace(/[\uE000\uE001]/g,'');
    const header = plain.split('\n').map(s => s.trim()).find(Boolean);
    if (mode === 'plugin') {
      assert.ok(plain.includes('newAlpha'), `${file}: ${plain}`);
      if (file !== 'create.txt') assert.ok(plain.includes('oldAlpha'));
      if (name === 'edit') {
        assert.ok(plain.includes('Edit 1/2') && plain.includes('Edit 2/2'));
        // Nobody announced this call, so its lines come from the patch.
        assert.deepEqual(plain.match(/at line \d+/g), ['at line 3', 'at line 2']);
      }
      if (name === 'apply_patch') assert.ok(!plain.includes('at line'), 'the patch does not say where');
    }
    if (mode === 'plugin' && !live) assert.equal(frames, readFileSync(record + '.frames','utf8'), file);
    if (mode === 'plugin' && live) assert.match(initial, /\x1b\[/);
    if (!live && frames !== readFileSync(record + '.frames','utf8')) {
      console.log(`${host} ${mode} ${phase} ${file}: differs from live: ${header}`);
    }
    ui.removeChild(row);
  }
});
