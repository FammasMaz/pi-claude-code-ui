import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dist } from './host.mjs';

// Send immediately, before extension initialization. Losing the first line was #48.
const extensions = ['index', 'spinner'].flatMap(name => ['-e', fileURLToPath(new URL(`../../extensions/${name}.ts`, import.meta.url))]);
async function check(paths, expected) {
  const child = spawn(process.execPath, [dist + 'bundle/cli.js', '--mode', 'rpc', '--no-session', '--no-extensions',
    '--no-skills', '--no-themes', '--no-context-files', ...paths], {
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 20000, env: {...process.env, PI_SKIP_VERSION_CHECK: '1'},
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.write('{"id":"first","type":"get_commands"}\n');
  let reply, status;
  for await (const line of createInterface({input:child.stdout})) {
    const message = JSON.parse(line);
    if (message.type === 'extension_ui_request' && message.message?.startsWith('Tool style:')) status = message;
    if (message.id === 'first') {
      reply = message;
      if (expected.includes('cc-tools')) child.stdin.write('{"id":"tools","type":"prompt","message":"/cc-tools"}\n');
      else child.stdin.end();
    }
    if (message.id === 'tools') child.stdin.end();
  }
  assert.equal(await exited, 0);
  assert.equal(reply?.success, true);
  if (expected.includes('cc-tools')) assert.equal(status?.method, 'notify', 'no panel outside the terminal UI');
  const commands = reply.data.commands.map(c => c.name);
  for (const name of expected) assert.ok(commands.includes(name), name);
  console.log('RPC first command received:', expected);
}
await check(extensions, ['cc-tools', 'cc-theme', 'cc-spinner']);
