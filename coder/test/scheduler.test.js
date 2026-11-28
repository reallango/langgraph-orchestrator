import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-scheduler-'));
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');

const { db, q } = await import('../src/db.js');
const { assignTasks, machineUsable } = await import('../src/runner.js');
const { patchTask } = await import('../src/state.js');

const iso = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

function reset() {
  db.exec('DELETE FROM tasks; DELETE FROM machines; DELETE FROM steps; DELETE FROM changes;');
}

function machine(name, { enabled = 1, healthy = 1, model = 'qwen3-coder:30b', variant = 'lc-qwen3-coder-30b-32k' } = {}) {
  const r = q.insertMachine.run(name, 'http://127.0.0.1:11434', enabled, iso(0));
  const id = Number(r.lastInsertRowid);
  db.prepare('UPDATE machines SET healthy = ?, model = ?, variant = ? WHERE id = ?').run(healthy, model, variant, id);
  return q.machine.get(id);
}

function task(title, n, status = 'queued') {
  const id = `task${n}`;
  q.insertTask.run(id, null, null, 'acme/widget', 'github', 'main', title, 'do it',
    '[]', '[]', '[]', iso(n));
  if (status !== 'queued') patchTask(id, { status });
  return q.task.get(id);
}

test('two healthy machines run two tasks, FIFO, and unhealthy/disabled machines are never used', () => {
  reset();
  const m1 = machine('one');
  const m2 = machine('two');
  const disabled = machine('disabled', { enabled: 0 });
  const unhealthy = machine('unhealthy', { healthy: 0 });
  const noVariant = machine('no-variant', { variant: null });
  const t1 = task('first', 1);
  const t2 = task('second', 2);
  task('third', 3);

  assert.equal(machineUsable(m1), true);
  assert.equal(machineUsable(disabled), false);
  assert.equal(machineUsable(unhealthy), false);
  assert.equal(machineUsable(noVariant), false);

  const launched = [];
  const started = assignTasks({
    launch: (t, m) => {
      launched.push({ task: t.id, machine: m.id });
      patchTask(t.id, { status: 'running', machine_id: m.id });
    },
  });
  assert.equal(started.length, 2);
  assert.deepEqual(launched.map(x => x.task), [t1.id, t2.id]);
  assert.deepEqual(launched.map(x => x.machine), [m1.id, m2.id]);
  assert.ok(!launched.some(x => [disabled.id, unhealthy.id, noVariant.id].includes(x.machine)));

  // Both machines are busy now: the third task waits.
  const again = assignTasks({ launch: () => { throw new Error('must not launch'); } });
  assert.deepEqual(again, []);
  assert.equal(q.task.get('task3').status, 'queued');
});

test('a finished task frees its machine for the next queued task', () => {
  reset();
  const m = machine('one');
  const first = task('first', 1);
  const second = task('second', 2);
  const launched = [];
  assignTasks({ launch: (t, mach) => { launched.push(t.id); patchTask(t.id, { status: 'running', machine_id: mach.id }); } });
  assert.deepEqual(launched, [first.id]);
  patchTask(first.id, { status: 'passed', finished_at: iso(9) });
  assignTasks({ launch: (t, mach) => { launched.push(t.id); patchTask(t.id, { status: 'running', machine_id: mach.id }); } });
  assert.deepEqual(launched, [first.id, second.id]);
  assert.equal(q.task.get(second.id).status, 'running');
});
