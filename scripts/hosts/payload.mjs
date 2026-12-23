// What Pi tells a model about its tools: the plugin adds a label to bash, and the schemas stay strict.
import assert from 'node:assert/strict';
import { dist, host } from './host.mjs';
import { plugin, withSession } from './session.mjs';

const ai = dist + '../../pi-ai/dist/';
const { normalizeContext, toToolDeclaration, validateToolArguments } = await import(ai + 'index.js');

// Stop at the SDK transport, after serialization. Never call a provider.
async function payload(model, tools) {
  const { stream } = await import(ai + `api/${model.api}.js`);
  const context = normalizeContext({ tools: tools.map(toToolDeclaration), messages: [{ role: 'user', content: 'test', timestamp: 0 }] });
  let body;
  const result = await stream(model, context, {
    apiKey: 'offline', async fetch(_, init) {
      body = JSON.parse(init.body);
      return new Response('{}', { status: 400 });
    },
  }).result();
  assert.ok(body?.tools, result.errorMessage);
  return body.tools;
}

const without = (tools, field) => structuredClone(tools).map(tool => {
  delete tool[field].properties.displaySummary;
  tool[field].required = tool[field].required.filter(name => name !== 'displaySummary');
  return tool;
});

const definitions = async paths => {
  let tools;
  await withSession({ paths }, session => { tools = ['read', 'bash', 'edit', 'write'].map(name => session.getToolDefinition(name)); });
  return tools;
};
const native = await definitions([]), ours = await definitions([plugin]);
for (const [provider, id, field] of [['anthropic', 'claude-sonnet-4-6', 'input_schema'], ['openai', 'gpt-5.4', 'parameters']]) {
  const factory = await import(ai + `providers/${provider}.js`);
  const model = factory[`${provider}Provider`]().getModels().find(model => model.id === id);
  const before = await payload(model, native), after = await payload(model, ours);
  assert.equal(after.length, 4);
  assert.ok(after.every(tool => tool.strict === true));
  assert.deepEqual(without(after, field), before, 'nothing else changes');
  const bash = after.find(tool => tool.name === 'bash')[field];
  assert.ok(bash.required.includes('displaySummary'), 'a strict schema requires every field, and lets it be null');
  assert.deepEqual(bash.properties.displaySummary.anyOf.map(option => option.type).sort(), ['null', 'string']);
}
assert.deepEqual(validateToolArguments(ours.find(tool => tool.name === 'bash'), {
  name: 'bash', arguments: { command: 'true', timeout: null, displaySummary: null },
}), { command: 'true' });
console.log(`Pi ${host}: strict tool schemas passed`);
