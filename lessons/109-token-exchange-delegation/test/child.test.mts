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

for (const [signal, outcome] of [['SIGKILL', 'killed'], ['SIGUSR2', 'exiting with code 0']] as const) {
  test('integration: cleanup reports a ready leader ' + outcome + ' before its exit event', async t => {
    fixture.requireReaper();
    const parent = fixture.child(t, ['--input-type=module', '--eval', `
      import { spawn } from 'node:child_process';
      process.on('SIGUSR2', () => process.exit(0));
      const descendant = spawn(process.execPath, ['--eval',
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write('ready')"],
        {stdio: ['ignore', 'pipe', 'ignore']});
      descendant.stdout.once('data', () => process.stdout.write('READY fixture 1\\n'));
    `]);
    await parent.port('fixture');
    const pid = parent.pid;
    assert.ok(pid);
    const descendants = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    assert.match(descendants, /^[1-9][0-9]*$/);
    const descendant = Number(descendants);
    const state = (id: number) => {
      const stat = readFileSync(`/proc/${id}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    };
    process.kill(pid, signal);
    const cutoff = performance.now() + 500;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    // Let Linux record the death while preventing Node from dispatching 'exit'.
    while (state(pid) !== 'Z') {
      assert.ok(performance.now() < cutoff, 'Leader did not become a zombie');
      Atomics.wait(pause, 0, 0, 2);
    }
    assert.notEqual(state(descendant), 'Z');
    let failure: unknown;
    await assert.rejects(parent.close(), (cause: unknown) => {
      assert.ok(cause instanceof Error);
      assert.match(cause.message, /Ready child exited unexpectedly/);
      failure = cause;
      return true;
    });
    assert.throws(() => process.kill(-pid, 0), {code: 'ESRCH'});
    assert.throws(() => process.kill(descendant, 0), {code: 'ESRCH'});
    parent.acknowledgeCloseFailure(failure);
  });
}

test('unit: failed child reclaim awaits group join and preserves the first cause', async () => {
  const original = new Error('group signal failed');
  const secondary = new Error('group join failed');
  for (const joinError of [undefined, secondary]) {
    const entered = new AbortController();
    const barrier = new AbortController();
    const entering = new Promise<void>(resolve => entered.signal.addEventListener('abort', () => resolve(), {once: true}));
    const released = new Promise<void>(resolve => barrier.signal.addEventListener('abort', () => resolve(), {once: true}));
    let settled = false;
    const joinGroup = async () => {
      entered.abort();
      await released;
      if (joinError) throw joinError;
    };
    const result = fixture.reclaimChild(
      () => { throw original; }, () => {}, Promise.resolve(), 1000, joinGroup,
    );
    const outcome = result.then(() => { settled = true; }, (error: unknown) => {
      settled = true;
      return error;
    });
    try {
      assert.equal(await Promise.race([entering.then(() => 'joined'), outcome]), 'joined');
      assert.equal(settled, false);
    } finally {
      barrier.abort();
      await outcome;
    }
    const error = await outcome;
    if (joinError) {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, original);
      assert.deepEqual(error.errors, [original, joinError]);
    } else {
      assert.equal(error, original);
    }
  }
});
