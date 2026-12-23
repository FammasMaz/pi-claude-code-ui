import { execFile } from 'node:child_process';
import { delimiter, dirname } from 'node:path';

// Everything on every Node given, before a batch of work is done:
// npm run test:matrix -- /path/to/node22/bin/node /path/to/node24/bin/node
const nodes = process.argv.slice(2);
const failed = [];
const run = (script, node = process.execPath) => new Promise(resolve => {
  const env = { ...process.env, PATH: dirname(node) + delimiter + process.env.PATH }, started = Date.now();
  execFile('npm', ['run', ...script.split(' ')], { env, maxBuffer: Infinity, shell: process.platform === 'win32' }, (error, stdout, stderr) => {
    console.log(`${error ? 'FAILED' : 'ok'} ${script} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
    if (error) failed.push(`${script} on ${node}\n${stdout.slice(-4000)}${stderr.slice(-4000)}`);
    resolve();
  });
});
// The session suites take half of the cores, so one Node after another.
for (const node of nodes.length ? nodes : [process.execPath]) {
  console.log(`== ${node}`);
  for (const script of ['test', 'test:hosts', 'test:legacy']) await run(script, node);
}
await Promise.all(['typecheck', 'typecheck:host -- 1.0.1', 'typecheck:host -- 1.11.0', 'test:pack'].map(script => run(script)));
console.log(failed.length ? `\n${failed.join('\n\n')}` : 'All passed');
if (failed.length > 0) process.exitCode = 1;
