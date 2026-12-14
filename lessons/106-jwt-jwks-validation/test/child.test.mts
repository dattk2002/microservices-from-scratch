import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as fixture from './fixture.mts';

test('unit: child group join waits until the group disappears', async () => {
  let now = 0;
  await fixture.joinGroupExit(() => now < 20, 100, () => now, async ms => { now += ms; });
  assert.equal(now, 20);
});

test('unit: child group join rejects when the group survives the deadline', async () => {
  let now = 0;
  await assert.rejects(
    fixture.joinGroupExit(() => true, 15, () => now, async ms => { now += ms; }),
    /Child process group cleanup exceeded test deadline after SIGKILL/,
  );
  assert.equal(now, 15);
});

test('unit: descendant regression enforces a known orphan reaper before creating children', () => {
  for (const name of ['init', 'systemd', 'docker-init', 'tini', 'dumb-init']) assert.doesNotThrow(() => fixture.requireReaper(name));
  for (const name of ['node', 'bash', 'codex', '']) assert.throws(() => fixture.requireReaper(name), /reaping PID 1/);
});

test('integration: child result waits for descendant with independent stdio', async t => {
  fixture.requireReaper();
  const parent = fixture.child(t, ['--input-type=module', '--eval', `
    import { spawn } from 'node:child_process';
    const descendant = spawn(process.execPath, ['--eval',
      "setInterval(() => {}, 1000); process.stdout.write('ready')"],
      {stdio: ['ignore', 'pipe', 'ignore']});
    descendant.stdout.once('data', () => {
      process.stdout.write('group ' + process.pid + ' descendant ' + descendant.pid + '\\n',
        () => process.exit(0));
    });
  `]);
  const result = await parent.result();
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const ready = /^group ([1-9][0-9]*) descendant ([1-9][0-9]*)\n$/.exec(result.stdout);
  assert.ok(ready);
  assert.throws(() => process.kill(Number(ready[2]), 0), {code: 'ESRCH'});
  assert.throws(() => process.kill(-Number(ready[1]), 0), {code: 'ESRCH'});
});

test('integration: teardown reports a leader killed externally before its exit event', async t => {
  fixture.requireReaper();
  const parent = fixture.child(t, ['--input-type=module', '--eval', `
    import { spawn } from 'node:child_process';
    const descendant = spawn(process.execPath, ['--eval',
      "setInterval(() => {}, 1000); process.stdout.write('ready')"],
      {stdio: ['ignore', 'pipe', 'ignore']});
    descendant.stdout.once('data', () => console.log('ready'));
  `]);
  await parent.waitForOutput('ready');
  const pid = parent.pid;
  assert.ok(pid);

  // Poll synchronously so the kernel records the leader's exit before Node
  // can deliver its exit event. The descendant keeps the group alive.
  process.kill(pid, 'SIGKILL');
  const cutoff = performance.now() + 1000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')) break;
    assert.ok(performance.now() < cutoff, 'Expected the leader to become a zombie');
    Atomics.wait(wait, 0, 0, 5);
  }
  process.kill(-pid, 0);
  await assert.rejects(parent.close(), /Unexpected child exit: SIGKILL/);
  assert.throws(() => process.kill(-pid, 0), {code: 'ESRCH'});
});

test('unit: a leader SIGKILL remains unexpected during shutdown', () => {
  assert.equal(fixture.expectedChildExit(null, 'SIGKILL'), false);
  assert.equal(fixture.expectedChildExit(null, 'SIGKILL', true), false);
  assert.equal(fixture.expectedChildExit(0, null), true);
  assert.equal(fixture.expectedChildExit(1, null, true), false);
  assert.equal(fixture.expectedChildExit(null, 'SIGTERM', true), true);
  assert.equal(fixture.expectedChildExit(null, 'SIGTERM'), false);
});
