import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const suites = {
  // The slow ones first, so that none is left to run alone at the end.
  lifecycle: '../interactive-lifecycle.mjs', replay: 'replay.mjs', panel: '../settings-panel.mjs',
  spinner: '../spinner-session.mjs', herdr: '../herdr-session.mjs', intent: '../intent-session.mjs',
  presentation: '../presentation-session.mjs', execution: '../execution-session.mjs',
  switches: '../interactive-switches.mjs', codemode: '../codemode-session.mjs', settings: '../settings-session.mjs', terminal: '../terminal-session.mjs', fullscreen: '../fullscreen-mouse.test.mjs', copy: '../fullscreen-copy.test.mjs',
  cache: '../test-render-cache.ts', streaming: '../streaming-session.ts', contracts: 'contracts.mjs',
  payload: 'payload.mjs', rpc: 'rpc.mjs', providers: 'providers.mjs',
};
const [version, ...filters] = process.argv.slice(2);
const versions = ['1.0.1', '1.11.0'];
if (version && !versions.includes(version)) throw new Error(`Unknown Pi version: ${version}`);

const jobs = [];
for (const suite of filters.length ? filters : Object.keys(suites)) {
  if (!Object.hasOwn(suites, suite)) throw new Error(`Unknown suite: ${suite}`);
  const variants = ['lifecycle', 'switches', 'panel'].includes(suite) ? ['regular', 'fullscreen'] : ['contracts', 'replay'].includes(suite) ? ['native', 'plugin'] : [''];
  for (const host of version ? [version] : versions) for (const mode of variants) jobs.push({ host, suite, mode });
}

const TIMEOUT_MS = 90000;
const homes = new Set(), children = new Set();
// What Pi compiles the plugin to, half the work of most runs. It checks each file by a hash of its source.
const compiled = mkdtempSync(join(tmpdir(), 'pi-cc-compiled-'));
homes.add(compiled);
for (const host of versions) mkdirSync(join(compiled, host));
// A child leads a process group, for what it starts can outlive it. Pi exits with 0 on SIGTERM, so nothing gentler.
const kill = child => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* It has ended. */ } };
const removeHome = home => { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); homes.delete(home); };
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    for (const child of children) kill(child);
    for (const home of homes) try { removeHome(home); } catch { /* A process that is just ending. */ }
    process.exit(code);
  });
}

/** Resolves to what went wrong, if anything. Every run has a home of its own, so they can run side by side. */
async function run({ host, suite, mode }, print) {
  const script = fileURLToPath(new URL(suites[suite], import.meta.url));
  const home = mkdtempSync(join(tmpdir(), 'pi-cc-test-'));
  homes.add(home);
  try {
    const cwd = join(home, 'project');
    const agent = join(home, 'agent');
    const tmp = join(home, 'tmp');
    for (const dir of [tmp, cwd, agent]) mkdirSync(dir);
    symlinkSync(join(compiled, host), join(tmp, 'jiti'), 'junction');
    for (const phase of suite === 'replay' ? ['live', 'unchanged', 'changed', 'deleted'] : ['']) {
      const child = spawn(process.execPath, ['--experimental-strip-types', script, mode, phase], {
        cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, PI_CODING_AGENT_DIR: agent, PI_TEST_HOST: host, PI_TEST_VERSION: process.env.PI_TEST_VERSION ?? '', PI_OFFLINE: '1', COLORTERM: 'truecolor' },
      });
      children.add(child);
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', print);
      let late = false;
      const timer = setTimeout(() => { late = true; kill(child); }, TIMEOUT_MS);
      try {
        const [code, signal] = await once(child, 'close');
        if (late) return `no end after ${TIMEOUT_MS / 1000} s`;
        if (code !== 0) return signal ?? `exit ${code}`;
      } finally {
        clearTimeout(timer);
        children.delete(child);
      }
    }
  } finally { removeHome(home); }
}

const total = jobs.length, failed = [];
// Half of the cores stay free for whoever works meanwhile, and so that no time limit is missed.
await Promise.all(Array.from({ length: Math.min(total, Math.max(1, availableParallelism() >> 1)) }, async () => {
  for (let job; (job = jobs.shift());) {
    const name = `Pi ${job.host} / ${job.suite} ${job.mode}`.trim();
    let output = '';
    const problem = await run(job, text => { output += text; }).catch(error => String(error));
    process.stdout.write(`${name}\n${output}`);
    if (problem) failed.push(`${name}: ${problem}`);
  }
}));
removeHome(compiled);
console.log(failed.length ? `${failed.length} of ${total} runs failed\n${failed.join('\n')}` : `All ${total} runs passed`);
if (failed.length > 0) process.exitCode = 1;
