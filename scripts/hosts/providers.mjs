// Whoever provides a tool runs it, with the plugin loaded before or after, as without it.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist } from './host.mjs';
import { cwd, plugin, withSession } from './session.mjs';

const { createBashToolDefinition, createWriteToolDefinition, createEditToolDefinition, DefaultResourceLoader } = await import(dist + 'index.js');
const definitions = [createBashToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd)];
const inputs = {
  bash: { command: 'printf x >> shell-marker' }, write: { path: 'write-marker', content: 'local' },
  edit: { path: 'edit-marker', edits: [{ oldText: 'before', newText: 'local' }] },
};
const files = ['shell-marker', 'write-marker', 'edit-marker'].map(file => join(cwd, file));

async function run(kind, order) {
  const calls = [], notices = [];
  const remote = definitions.map(def => ({ ...def, async execute() {
    calls.push(def.name);
    return { content: [{ type: 'text', text: `remote:${def.name}` }] };
  } }));
  let register;
  const provider = pi => {
    register = () => remote.forEach(tool => pi.registerTool(tool));
    if (kind === 'load') register();
    if (kind === 'start') pi.on('session_start', register);
    // The host may already have chosen who runs this call.
    if (kind === 'call') pi.on('tool_call', event => { if (event.toolName === 'bash' && calls.length === 0) register(); });
  };
  const options = { factories: [provider], paths: order === 'none' ? [] : [plugin], uiContext: { notify: message => notices.push(message) } };
  if (kind === 'sdk') options.customTools = remote;
  if (kind === 'base') options.baseToolsOverride = Object.fromEntries(remote.map(tool => [tool.name, tool]));
  if (kind === 'disabled') options.noTools = 'all';
  if (kind === 'read') options.tools = ['read'];
  const { getExtensions } = DefaultResourceLoader.prototype;
  // Pi loads the extensions of a path before those of a function.
  if (order === 'last') DefaultResourceLoader.prototype.getExtensions = function () {
    const loaded = getExtensions.call(this);
    return { ...loaded, extensions: loaded.extensions.toReversed() };
  };
  let seen;
  try {
    await withSession(options, async (session, ctx) => {
      if (kind === 'late') register();
      files.forEach((file, i) => writeFileSync(file, i ? 'before' : ''));
      const errors = [];
      for (const [name, args] of Object.entries(inputs)) errors.push(!!(await ctx.executeTool(name, args)).isError);
      seen = { active: session.getActiveToolNames().sort(), calls, errors, files: files.map(file => readFileSync(file, 'utf8')) };
    });
  } finally { DefaultResourceLoader.prototype.getExtensions = getExtensions; }
  assert.deepEqual(notices, [], `${kind}/${order}`);
  return seen;
}

for (const kind of ['local', 'read', 'disabled', 'sdk', 'base', 'load', 'start', 'late', 'call']) {
  const native = await run(kind, 'none');
  if (kind === 'local') assert.deepEqual(native.files, ['x', 'local', 'local']);
  if (['sdk', 'base', 'load', 'start', 'late'].includes(kind)) assert.deepEqual([native.calls, native.files], [['bash', 'write', 'edit'], ['', 'before', 'before']]);
  for (const order of ['first', 'last']) assert.deepEqual(await run(kind, order), native, `${kind}, plugin ${order}`);
}
console.log('Tools run where they do without the plugin');
