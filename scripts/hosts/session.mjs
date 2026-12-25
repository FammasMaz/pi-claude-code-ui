import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dist } from './host.mjs';

const { AgentSession, createAgentSession,
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import(dist + 'index.js');
const { Agent } = await import(dist + '../../pi-agent-core/dist/index.js');
const { initTheme } = await import(dist + 'modes/interactive/theme/theme.js');
initTheme('dark', false);
export const cwd = join(process.cwd(), 'session');
mkdirSync(cwd, { recursive: true });
export const plugin = fileURLToPath(new URL('../../extensions/index.ts', import.meta.url));

export async function withSession({ paths = [], factories = [], settings = {}, baseToolsOverride, uiContext, mode = 'rpc', ...options }, test) {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const settingsManager = SettingsManager.inMemory(settings);
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noThemes: true, noContextFiles: true, noPromptTemplates: true, extensionFactories: factories, additionalExtensionPaths: paths });
  await resourceLoader.reload();
  const loaded = resourceLoader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const config = { cwd, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd), ...options };
  // createAgentSession does not forward baseToolsOverride to the constructor.
  const session = baseToolsOverride ? new AgentSession({ ...config, baseToolsOverride, agent: new Agent(),
    modelRuntime: await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') }),
  }) : (await createAgentSession(config)).session;
  const errors = [];
  try {
    await session.bindExtensions({mode, uiContext, onError: e => errors.push(e)});
    assert.deepEqual(errors, []);
    const parent = { type: 'toolCall', id: 'parent', name: 'codemode', arguments: {} };
    session.agent.state.messages = [{role:'assistant', content:[parent], timestamp:1}];
    await test(session, session.extensionRunner.createToolContext(parent.id, undefined), loaded.extensions);
    assert.deepEqual(errors, []);
  } finally { await session.dispose(); }
}

/** What InteractiveMode hands a tool row. */
export const rowRenderers = (session, name) =>
  session.extensionRunner.resolveToolRenderers(name, () => session.getToolDefinition(name));
