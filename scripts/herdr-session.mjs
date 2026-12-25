import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { host } from './hosts/host.mjs';
import { plugin, withSession } from './hosts/session.mjs';

// A local socket stands in for herdr; every request is one JSON line.
const socketPath = process.platform === 'win32' ? `pi-cc-herdr-${process.pid}` : join(process.env.TMPDIR, 'h.sock');
Object.assign(process.env, { HERDR_ENV: '1', HERDR_SOCKET_PATH: socketPath, HERDR_PANE_ID: 'pane' });
const received = [];
let refuse = 0;
const server = net.createServer(socket => socket.once('data', data => {
  received.push(JSON.parse(data));
  if (refuse > 0) { refuse--; socket.end(); } else socket.end('{}\n');
}));
await new Promise(resolve => server.listen(process.platform === 'win32' ? `\\\\.\\pipe\\${socketPath}` : socketPath, resolve));
const spinner = join(plugin, '..', 'spinner.ts');
const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
const states = () => received.filter(r => r.method === 'pane.report_agent').map(r => r.params.state);
const shutdown = session => session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
const run = async (session, type) => { await session.extensionRunner.emit({ type }); await settle(); };
const options = () => ({ paths: [spinner], uiContext: { notify() {} } });
const take = async () => { await settle(); return received.splice(0); };

try {
  await withSession({ paths: [spinner], mode: 'print' }, async session => {
    await run(session, 'agent_start');
    await shutdown(session);
  });
  assert.deepEqual(await take(), [], 'a session without a UI does not speak for the pane');

  await withSession(options(), async root => {
    const id = root.sessionManager.getSessionId();
    const [announced, idle, ...rest] = await take();
    assert.deepEqual(rest, []);
    assert.equal(announced.method, 'pane.report_agent_session');
    assert.equal(announced.params.agent_session_id, id);
    assert.deepEqual([idle.params.state, idle.params.pane_id, idle.params.source, idle.params.agent], ['idle', 'pane', 'herdr:pi', 'pi']);
    await run(root, 'agent_start');
    await run(root, 'turn_start');
    assert.deepEqual(states(), ['working'], 'the state is sent once per change');
    received.length = 0;

    // A second UI session in this process, loaded separately, must not take the pane over.
    await withSession(options(), async other => {
      await run(other, 'agent_start');
      await shutdown(other);
      assert.deepEqual(await take(), []);
    });
    await run(root, 'agent_end');
    assert.deepEqual(await take(), [], 'agent_end may still be followed by a retry');
    await run(root, 'agent_settled');
    assert.deepEqual(states(), ['idle']);
    received.length = 0;

    await withSession(options(), async heir => {
      await run(root, 'agent_start');
      await take();
      await shutdown(root);
      await run(root, 'agent_start');
      assert.deepEqual((await take()).map(r => [r.params.agent_session_id, r.params.state]), [[id, 'idle']],
        'a closed session reports idle once and then stays silent');
      await run(heir, 'agent_start');
      const reports = await take();
      assert.deepEqual(reports.map(r => r.params.state), [undefined, 'working']);
      for (const { params } of reports) assert.equal(params.agent_session_id, heir.sessionManager.getSessionId());
    });
  });
  // heir was disposed without a shutdown event: the pane is free, not locked.
  await take();
  const seqs = [];
  await withSession(options(), async session => {
    for (let i = 0; i < 3; i++) {
      await run(session, 'agent_start');
      await session.reload();
      seqs.push(...(await take()).sort((a, b) => a.params.seq - b.params.seq));
    }
    assert.deepEqual(seqs.filter(r => r.params.state).map(r => r.params.state),
      ['idle', ...Array.from({ length: 3 }, () => ['working', 'idle', 'idle']).flat()]);
    assert.equal(new Set(seqs.map(r => r.params.seq)).size, seqs.length);
    assert.deepEqual(seqs.filter(r => r.params.session_start_source === 'reload').length, 3);

    // Delivery is retried once with the same number, but not after it became obsolete.
    refuse = 2;
    await run(session, 'agent_start');
    const retried = (await take()).filter(r => r.params.state);
    assert.deepEqual(retried.map(r => r.params.state), ['working', 'working']);
    assert.equal(retried[0].params.seq, retried[1].params.seq);
    refuse = 1;
    void session.extensionRunner.emit({ type: 'agent_settled' });
    void session.extensionRunner.emit({ type: 'agent_start' });
    assert.deepEqual((await take()).filter(r => r.params.state).map(r => r.params.state), ['idle', 'working']);

    // The closing report may be retried only while no other session speaks for the pane.
    refuse = 1;
    await shutdown(session);
    assert.deepEqual((await take()).map(r => r.params.state), ['idle', 'idle']);
  });

  // Two separately loaded copies change hands within one millisecond, with herdr refusing.
  const { now } = Date;
  const at = now() + 1000;
  await withSession(options(), old => withSession(options(), async heir => {
    await heir.reload(); // Pi caches loaded files until then; this evaluates them again.
    await take();
    Date.now = () => at;
    try {
      refuse = 2;
      void old.extensionRunner.emit({ type: 'agent_start' });
      void shutdown(old);
      void heir.extensionRunner.emit({ type: 'agent_start' });
      const reports = await take();
      const of = session => reports.filter(r => r.params.agent_session_id === session.sessionManager.getSessionId());
      const last = Math.max(...of(old).map(r => r.params.seq));
      assert.ok(of(heir).length >= 2);
      for (const { params } of of(heir)) assert.ok(params.seq > last, 'the new owner must outrank every earlier report');
      assert.deepEqual(of(heir).filter(r => r.params.state).map(r => r.params.state), ['working']);
    } finally { Date.now = now; }
  }));

  // Closing hands over: neither a queued nor a failed report may follow the new owner's.
  await withSession(options(), old => withSession(options(), async heir => {
    await take();
    refuse = 1;
    await shutdown(old);
    await heir.extensionRunner.emit({ type: 'agent_start' });
    const reports = (await take()).filter(r => r.params.state);
    assert.deepEqual(reports.map(r => r.params.state), ['idle', 'working']);
  }));

  // A bare dispose emits nothing; the report in flight is not repeated for a dead session.
  await take();
  await withSession(options(), async session => {
    await take();
    refuse = 2; // the session announcement and the state
    await session.extensionRunner.emit({ type: 'agent_start' });
    session.dispose();
    assert.deepEqual((await take()).filter(r => r.params.state).map(r => r.params.state), ['working']);
  });
  await take();
  await withSession(options(), async session => {
    await run(session, 'agent_start');
    await take();
    void session.extensionRunner.emit({ type: 'agent_settled' });
    void session.extensionRunner.emit({ type: 'agent_start' });
    session.dispose();
    assert.deepEqual((await take()).filter(r => r.params.state).map(r => r.params.state), ['idle'], 'nor is one still queued');
  });
  mkdirSync(join(process.env.PI_CODING_AGENT_DIR, 'extensions'), { recursive: true });
  const official = join(process.env.PI_CODING_AGENT_DIR, 'extensions', 'herdr-agent-state.ts');
  writeFileSync(official, '// HERDR_INTEGRATION_ID=pi');
  await withSession(options(), async session => {
    await session.reload(); // Pi caches loaded factories until a reload.
    await take();
    await run(session, 'agent_start');
    await shutdown(session);
    assert.deepEqual(await take(), [], 'the official integration stays the only reporter');
    rmSync(official);
    await session.reload();
    assert.deepEqual((await take()).map(r => r.params.state), [undefined, 'idle']);
  });

  // An unreachable herdr must not delay or fail the session.
  server.close();
  await withSession(options(), session => shutdown(session));
} finally {
  server.close();
}
console.log(`${host} herdr: pane ownership, handover, retry and late reports OK`);
