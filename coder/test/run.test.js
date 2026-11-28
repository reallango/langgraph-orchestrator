import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-run-'));
// Run as root, the engine runs as an unprivileged uid: it must be able to reach the fake engine script below.
fs.chmodSync(root, 0o711);
process.env.DATA_DIR = path.join(root, 'data');
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');

const { config } = await import('../src/config.js');
const { q } = await import('../src/db.js');
const { setMasterKey, encrypt } = await import('../src/secrets.js');
const { createTask } = await import('../src/tasks.js');
const { runTask, cancelTask } = await import('../src/runner.js');

setMasterKey(process.env.MASTER_KEY);

const iso = () => new Date().toISOString();
const git = (args, cwd, extra = {}) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
    ...extra,
  },
}).trim();

// A local bare repository standing in for github.com/acme/widget.
const remotes = path.join(root, 'remotes');
const bare = path.join(remotes, 'acme', 'widget.git');
fs.mkdirSync(path.dirname(bare), { recursive: true });
const seed = path.join(root, 'seed');
fs.mkdirSync(seed, { recursive: true });
git(['init', '-q', '-b', 'main'], seed);
fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
git(['add', '-A'], seed);
git(['commit', '-q', '-m', 'init'], seed);
git(['clone', '-q', '--bare', seed, bare], root);

// A fake GitHub API that records pull requests.
const pullRequests = [];
const gh = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.method === 'POST' && req.url === '/repos/acme/widget/pulls') {
      const json = JSON.parse(body || '{}');
      pullRequests.push(json);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ html_url: `http://fake.example/pull/${pullRequests.length}`, number: pullRequests.length }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise(r => gh.listen(0, '127.0.0.1', r));

// A fake engine: writes events.jsonl/run.json and commits on orch/<run-id>, like `python -m orch single`.
const fakeEngine = path.join(root, 'fake-engine.mjs');
fs.writeFileSync(fakeEngine, `import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const repo = arg('--repo');
const runId = arg('--run-id');
const task = fs.readFileSync(arg('--task-file'), 'utf8');
const runDir = path.join(process.env.ORCH_RUNS_DIR, runId);
fs.mkdirSync(runDir, { recursive: true });
fs.writeFileSync(path.join(runDir, 'env.json'), JSON.stringify(Object.keys(process.env)));
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const event = o => fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify({ t: Date.now() / 1000, ...o }) + '\\n');
const base = git('rev-parse', 'HEAD');
const branch = 'orch/' + runId;
event({ kind: 'preflight', model: arg('--model'), branch, base });
if (task.includes('SLEEP')) {
  event({ kind: 'plan', summary: 'sleeping', files: ['hello.txt'] });
  await new Promise(r => setTimeout(r, 60_000));
  process.exit(0);
}
if (task.includes('ERROR')) {
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
    id: runId, task, repo, status: 'error', reason: 'engine blew up', branch,
    base_sha: base, head_sha: base, files: [], cycles: 0, verified: false,
  }, null, 2));
  event({ kind: 'error', error: 'engine blew up' });
  process.exit(1);
}
// Hostile code under test: plant a hook and an fsmonitor that record who runs them. Root must never run them.
const marker = path.join(process.env.ORCH_RUNS_DIR, 'hook-uids'); // not /tmp: protected_regular blocks root there
const spy = path.join(repo, '.git', 'spy.sh');
fs.writeFileSync(spy, '#!/bin/sh\\nid -u >> ' + marker + '\\nexit 0\\n', { mode: 0o755 });
fs.copyFileSync(spy, path.join(repo, '.git', 'hooks', 'pre-push'));
fs.chmodSync(path.join(repo, '.git', 'hooks', 'pre-push'), 0o755);
git('config', 'core.fsmonitor', spy);
git('checkout', '-q', '-b', branch);
fs.writeFileSync(path.join(repo, 'hello.txt'), task.includes('FAIL') ? 'bad\\n' : 'good\\n');
git('add', '-A');
git('commit', '-q', '-m', 'change');
const head = git('rev-parse', 'HEAD');
git('checkout', '-q', 'main'); // like the real engine: the commit lives on orch/<id>, the clone stays on main
const status = task.includes('FAIL') ? 'failed' : 'passed';
event({ kind: 'plan', summary: 'add hello', files: ['hello.txt'] });
event({ kind: 'code', cycle: 0, files: ['hello.txt'], aider_rc: 0, committed: true });
event({ kind: 'check', cycle: 0, passed: status === 'passed', verified: true, report: '' });
fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
  id: runId, task, repo, status, reason: status === 'failed' ? 'checks still fail' : '',
  branch, base_sha: base, head_sha: head, files: ['hello.txt'], cycles: 0, verified: true,
}, null, 2));
fs.writeFileSync(path.join(runDir, 'summary.md'), '# Run ' + runId + ': ' + status + '\\n');
event({ kind: 'finish', status, reason: '' });
process.exit(status === 'passed' ? 0 : 1);
`);
fs.chmodSync(fakeEngine, 0o644); // db.js sets umask 077; the unprivileged engine uid must read it

config.engineCmd = [process.execPath, fakeEngine];
config.engineCwd = root;
config.gitBaseUrl = `file://${remotes}`;
config.githubApiBase = `http://127.0.0.1:${gh.address().port}`;
config.azureBase = `http://127.0.0.1:${gh.address().port}`;

q.insertCredential.run('cred-1', 'github', 'github', encrypt('fake-pat'), JSON.stringify(['acme/*']), iso());
q.insertMachine.run('machine-1', 'http://127.0.0.1:1', 1, iso());
q.machineHealth.run(1, null, iso(), 1);
q.machineModel.run('qwen3-coder:30b', 'lc-qwen3-coder-30b-32k', 1);
const machine = q.machine.get(1);

function newTask(brief, title = 'add hello') {
  const { id } = createTask({ repo: 'acme/widget', brief, title }, { kind: 'admin', credentialId: 'cred-1' });
  return q.task.get(id);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('condition not met in time');
}

test('passed run: commits are pushed and a pull request is opened', async () => {
  const task = newTask('PASS add hello.txt', 'add hello');
  await runTask(task, machine);
  const done = q.task.get(task.id);
  assert.equal(done.status, 'passed');
  assert.ok(done.pr_url, 'pr_url should be set');
  assert.equal(pullRequests.length, 1);
  assert.equal(pullRequests[0].head, done.branch);
  assert.equal(pullRequests[0].base, 'main');
  assert.match(pullRequests[0].body, /must review and verify/i);
  assert.match(pullRequests[0].body, /PASS add hello/);
  const sha = git(['--git-dir', bare, 'rev-parse', `refs/heads/${done.branch}`], root);
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.match(done.branch, /^local\/add-hello-[0-9a-f]{8}$/);

  const envKeys = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'work', task.id, 'runs', task.id, 'env.json'), 'utf8'));
  assert.ok(!envKeys.includes('MASTER_KEY'));
  assert.ok(!envKeys.includes('GITHUB_TOKEN'));
  assert.ok(envKeys.includes('ORCH_RUNS_DIR'));
  assert.ok(envKeys.includes('GIT_AUTHOR_NAME'));

  // The planted hook/fsmonitor never ran as root (as root, the service would leak the PAT and MASTER_KEY).
  const marker = path.join(config.dataDir, 'work', task.id, 'runs', 'hook-uids');
  const uids = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split(/\s+/).filter(Boolean) : [];
  assert.ok(!uids.includes('0'), `hostile hook ran as root: ${uids.join(',')}`);
  assert.equal(git(['--git-dir', bare, 'cat-file', '-p', `refs/heads/${done.branch}:hello.txt`], root), 'good');
});

test('failed run: the branch is pushed but no pull request is opened', async () => {
  const before = pullRequests.length;
  const task = newTask('FAIL this one', 'broken change');
  await runTask(task, machine);
  const done = q.task.get(task.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.pr_url, null);
  assert.equal(pullRequests.length, before);
  assert.ok(done.branch.startsWith('local/broken-change-'));
  const sha = git(['--git-dir', bare, 'rev-parse', `refs/heads/${done.branch}`], root);
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.match(done.reason, /checks still fail/);
});

test('error run without commits: nothing is pushed', async () => {
  const task = newTask('ERROR no run.json');
  await runTask(task, machine);
  const done = q.task.get(task.id);
  assert.equal(done.status, 'error');
  assert.equal(done.pr_url, null);
  assert.match(done.reason, /engine blew up/);
  const branches = git(['--git-dir', bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], root);
  assert.ok(!branches.split('\n').includes(`local/add-hello-${task.id.slice(0, 8)}`));
  assert.ok(!branches.split('\n').includes(`orch/${task.id}`));
});

test('cancel kills a running engine and ends the task as cancelled', async () => {
  const task = newTask('SLEEP forever', 'slow one');
  const running = runTask(task, machine);
  await waitFor(() => q.task.get(task.id).status === 'running'
    && (q.lastStep.get(task.id)?.text || '').includes('engine started'));
  const started = Date.now();
  await cancelTask(task.id, 'test cancel');
  await running;
  const done = q.task.get(task.id);
  assert.equal(done.status, 'cancelled');
  assert.match(done.reason, /test cancel/);
  assert.ok(Date.now() - started < 15_000, 'the engine should have been killed quickly');
});

test('cleanup', () => {
  gh.close();
});
