import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist } from './host.mjs';
import { cwd, plugin, withSession } from './session.mjs';

const mode = process.argv[2];
const { ToolExecutionComponent } = await import(dist + 'index.js');
const { codemodeRenderers } = await import(dist + 'extensions/codemode/renderer.js');
for (const restricted of [false, true]) {
  const settings = { shellCommandPrefix: 'export CC_LAB=honored', ...(restricted && {defaultTools: ['read']}) };
  await withSession({ settings, paths: mode === 'plugin' ? [plugin] : [] },
    async (session, ctx, extensions) => {
      const report = { mode, restricted, active: session.getActiveToolNames().sort(), registered: extensions.flatMap(e => [...e.tools.keys()]) };
      assert.deepEqual(report.active, restricted ? ['read'] : ['bash', 'edit', 'read', 'write']);
      assert.deepEqual(report.registered, []);
      if (restricted) return console.log(JSON.stringify(report));
      const bash = await ctx.executeTool('bash', {command: 'printf "%s" "${CC_LAB:-missing}"'});
      assert.ok(!bash.isError, JSON.stringify(bash.result.content));
      report.prefix = bash.result.structuredContent.output;
      report.outputSchema = !!session.getToolDefinition('bash').outputSchema;
      const failure = await ctx.executeTool('bash', {command:'exit 7'});
      report.nonzeroExit = failure.result.structuredContent?.exit_code;
      assert.equal(report.nonzeroExit, 7);
      assert.equal(bash.result.structuredContent.exit_code, 0);
      assert.equal(bash.result.structuredContent.truncated, false);
      for (const code of [0, 7]) {
        const large = await ctx.executeTool('bash', {command:`printf '%1100000d' 0; exit ${code}`});
        const data = large.result.structuredContent;
        assert.equal(data.exit_code, code);
        assert.equal(data.truncated, true);
        assert.equal(data.full_output_path, large.result.details.fullOutputPath);
        assert.equal(readFileSync(data.full_output_path).length, 1100000);
      }
      report.strict = ['read','bash','write','edit'].map(n => session.getToolDefinition(n).constrainedSampling?.strict ?? null);
      writeFileSync(join(cwd,'example'), 'before\n');
      const write = await ctx.executeTool('write', {path:'example',content:'after\n'});
      assert.ok(!write.isError);
      assert.equal(readFileSync(join(cwd,'example'),'utf8'), 'after\n');
      report.writeType = write.result.details?._type ?? null;
      const edit = await ctx.executeTool('edit', {path:'example', edits:{oldText:'after',newText:'done'}});
      report.prepareEdit = !!session.getToolDefinition('edit').prepareArguments;
      report.singleObjectEdit = !edit.isError;
      report.patch = !!edit.result.details?.patch;
      writeFileSync(join(cwd,'example'), 'after\n');
      const legacy = await ctx.executeTool('edit', {path:'example', oldText:'after',newText:'done'});
      report.legacyEdit = legacy.isError ? legacy.result.content[0].text.split('\n')[1] : readFileSync(join(cwd,'example'),'utf8').trim();
      if (mode === 'native') {
        const lines = Array.from({length:120}, (_, i) => `const row${i} = ${i};`);
        writeFileSync(join(cwd,'shared.ts'), lines.join('\n'));
        const apply = (i, newText) => session.getToolDefinition('edit').execute(`edit-${i}`, {
          path:'shared.ts', edits:[{oldText:lines[i], newText}],
        }, undefined, undefined, {cwd});
        const [,second] = await Promise.all([apply(10, 'one\ntwo\nthree'), apply(80, 'changed')]);
        report.editLines = {before:lines.indexOf('const row80 = 80;') + 1, applied:second.details.firstChangedLine};
        assert.deepEqual(report.editLines, {before:81, applied:83});
      }
      const renderer = session.extensionRunner.resolveToolRenderers('codemode', () => codemodeRenderers);
      const row = new ToolExecutionComponent('codemode','fixture',{code:'return 1'}, {}, renderer, {requestRender() {}}, cwd);
      row.updateResult({content:[{type:'text',text:'body'}], details:{calls:[{name:'ls', args:'x', durationMs:14, status:'error', error:'bad dir'}]}}, false);
      row.setExpanded(true);
      const frame = row.render(80).join('\n');
      assert.ok(frame.includes('body'));
      report.nestedDetails = ['14ms','bad dir'].map(x => frame.includes(x));
      assert.equal(report.outputSchema, true);
      assert.deepEqual(report.nestedDetails, [true, true]);
      assert.equal(report.prefix, 'honored');
      assert.deepEqual(report.strict, Array(4).fill('prefer'));
      assert.equal(report.legacyEdit, 'done');
      assert.ok(report.prepareEdit && report.singleObjectEdit && report.patch);
      console.log(JSON.stringify(report));
    });
}
