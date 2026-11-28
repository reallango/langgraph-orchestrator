// Task runner: FIFO scheduler over whole machines, health polling, uid-isolated engine runs, live steps,
// branch push and pull-request creation.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { db, q } from './db.js';
import { getSettings } from './settings.js';
import { addStep, nowIso, patchTask } from './state.js';
import { bestCredential, repoInfo } from './scopes.js';
import { decrypt } from './secrets.js';
import * as git from './git.js';
import * as ollama from './ollama.js';
import { createPullRequest } from './providers.js';
import { slugify } from './tasks.js';

const active = new Map(); // task id -> run state
const usedUids = new Set();
let started = false;
let scheduleTimer = null;
let healthTimer = null;

export function machineUsable(machine) {
  return !!machine && !!machine.enabled && !!machine.healthy && !!machine.model && !!machine.variant;
}

export function branchNameFor(task, settings) {
  const prefix = String(settings.branch_prefix || 'local/').replace(/^\/+/, '');
  return `${prefix}${slugify(task.title)}-${task.id.slice(0, 8)}`;
}

function allocWorker() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return null;
  for (let i = 0; i < config.workerSlots; i++) {
    const uid = config.workerUid + i;
    if (!usedUids.has(uid)) {
      usedUids.add(uid);
      return { uid, gid: config.workerGid + i };
    }
  }
  throw new Error('no free worker uid; lower the number of concurrent tasks');
}

function pidsForUid(uid) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return out; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = fs.readFileSync(`/proc/${name}/status`, 'utf8');
      const m = status.match(/^Uid:\s+(\d+)/m);
      if (m && Number(m[1]) === uid) out.push(Number(name));
    } catch { /* the process exited */ }
  }
  return out;
}

function killRun(state) {
  if (state.uid != null) {
    for (const pid of pidsForUid(state.uid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  if (state.child?.pid) {
    try { process.kill(-state.child.pid, 'SIGKILL'); } catch { /* no group */ }
    try { state.child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

async function chownRecursive(target, uid, gid) {
  const st = await fsp.lstat(target);
  await fsp.lchown(target, uid, gid);
  if (st.isDirectory()) {
    for (const name of await fsp.readdir(target)) await chownRecursive(path.join(target, name), uid, gid);
  }
}

function buildEngineEnv(dir, settings) {
  // A clean environment: no MASTER_KEY, no repository tokens, nothing else inherited from this process.
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: path.join(dir, 'home'),
    TMPDIR: path.join(dir, 'tmp'),
    LANG: 'C.UTF-8',
    PYTHONPATH: config.engineCwd,
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    ORCH_RUNS_DIR: path.join(dir, 'runs'),
    ORCH_ALLOWED_ROOT: dir,
    ORCH_AIDER_TIMEOUT: String(settings.aider_timeout_sec),
    ORCH_CHECK_TIMEOUT: String(settings.check_timeout_sec),
    ORCH_LLM_TIMEOUT: String(settings.llm_timeout_sec),
    ORCH_MAX_REPAIRS: String(settings.max_repairs),
    ORCH_MAX_FILES: String(settings.max_files),
    GIT_AUTHOR_NAME: 'local-coder',
    GIT_AUTHOR_EMAIL: 'local-coder@localhost',
    GIT_COMMITTER_NAME: 'local-coder',
    GIT_COMMITTER_EMAIL: 'local-coder@localhost',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

const clip = (text, n) => {
  const s = String(text || '');
  return s.length <= n ? s : `${s.slice(0, n)}\n...[truncated ${s.length - n} chars]`;
};

function humanEvent(ev) {
  const kind = ev.kind || 'event';
  const t = ev.t ? new Date(Number(ev.t) * 1000).toISOString() : nowIso();
  let text;
  switch (kind) {
    case 'preflight':
      text = `preflight: model ${ev.model || '?'} on ${ev.branch || '?'} (base ${String(ev.base || '').slice(0, 8)})`;
      break;
    case 'setup':
      text = `setup: ${ev.cmd} (exit ${ev.rc})${ev.out ? `\n${clip(ev.out, 1500)}` : ''}`;
      break;
    case 'plan':
      text = `plan: ${ev.summary || ''}${ev.files?.length ? ` — files: ${ev.files.join(', ')}` : ''}`;
      break;
    case 'code':
      text = `code round ${ev.cycle}: ${ev.files?.length ? ev.files.join(', ') : 'no files changed'}`;
      break;
    case 'check':
      text = `checks round ${ev.cycle}: ${ev.passed ? 'passed' : 'failed'}${ev.verified === false ? ' (not verified)' : ''}`
        + `${!ev.passed && ev.report ? `\n${clip(ev.report, 3000)}` : ''}`;
      break;
    case 'finish':
      text = `engine finish: ${ev.status}${ev.reason ? ` — ${ev.reason}` : ''}`;
      break;
    case 'error':
      text = `engine error: ${ev.error || 'unknown error'}`;
      break;
    default:
      text = `${kind}: ${clip(JSON.stringify(ev), 1500)}`;
  }
  return { kind, text, t };
}

function handleEventLine(taskId, line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  const { kind, text, t } = humanEvent(ev);
  addStep(taskId, kind, text, t);
}

async function tailOnce(taskId, file, state) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return; }
  if (stat.size <= state.tailPos) return;
  const fh = await fsp.open(file, 'r');
  try {
    const length = stat.size - state.tailPos;
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, state.tailPos);
    state.tailPos = stat.size;
    const lines = (state.tailBuf + buf.toString('utf8')).split('\n');
    state.tailBuf = lines.pop();
    for (const line of lines) if (line.trim()) handleEventLine(taskId, line);
  } finally {
    await fh.close();
  }
}

function startTail(taskId, file, state) {
  state.tailPos = 0;
  state.tailBuf = '';
  state.tail = setInterval(() => { tailOnce(taskId, file, state).catch(() => {}); }, 500);
  tailOnce(taskId, file, state).catch(() => {});
}

async function finalTail(taskId, file, state) {
  clearInterval(state.tail);
  try { await tailOnce(taskId, file, state); } catch { /* ignore */ }
  if (state.tailBuf.trim()) handleEventLine(taskId, state.tailBuf);
  state.tailBuf = '';
}

function readRunJson(dir, taskId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'runs', taskId, 'run.json'), 'utf8'));
  } catch {
    return null;
  }
}

function readSummary(dir, taskId) {
  try { return fs.readFileSync(path.join(dir, 'runs', taskId, 'summary.md'), 'utf8').slice(0, 20_000); } catch { return ''; }
}

function prBody(task, machine, summary) {
  return [
    'Automated change by local-coder, a self-hosted single-model coder.',
    '',
    '## Brief',
    '',
    String(task.brief || '').slice(0, 20_000),
    '',
    '## Run summary',
    '',
    summary || '(no summary.md)',
    '',
    `Model: ${machine.model} (variant ${machine.variant}) on machine ${machine.name}.`,
    '',
    '**The requester must review and verify this pull request before merging.** No reviewer model checked it.',
  ].join('\n');
}

function finishWith(task, state, status, reason, extra = {}) {
  if (state.done) return q.task.get(task.id);
  // Cancellation and a machine going down win over whatever the engine just produced.
  if (state.stop) { status = state.stop.status; reason = state.stop.reason; }
  state.done = true;
  clearTimeout(state.timer);
  if (state.tail) clearInterval(state.tail);
  if (state.uid != null) usedUids.delete(state.uid);
  const text = `${status}${reason ? `: ${reason}` : ''}`;
  addStep(task.id, 'status', text);
  const row = patchTask(task.id, {
    status,
    reason: String(reason || '').slice(0, 4000),
    branch: extra.branch !== undefined ? extra.branch : task.branch,
    pr_url: extra.pr_url || null,
    finished_at: nowIso(),
  });
  pruneWorkdirs().catch(() => {});
  return row;
}

const RESULT_BRANCH = 'lc-result';

async function finalize(task, machine, secret, state, settings, run, dir, haveResult) {
  if (state.stop) return finishWith(task, state, state.stop.status, state.stop.reason);
  const status = ['passed', 'failed', 'error'].includes(run.status) ? run.status : 'error';
  let reason = String(run.reason || '');
  // Everything below runs in the root-owned mirror. The base is the mirror's own HEAD (the base branch as
  // cloned), not a value from run.json, which the worker wrote.
  const repoDir = state.mirrorDir;
  const source = RESULT_BRANCH;
  const commits = haveResult ? await git.commitCount(repoDir, await git.headSha(repoDir), source) : 0;
  if (state.stop) return finishWith(task, state, state.stop.status, state.stop.reason);
  let pushed = null;

  if (commits > 0 && status !== 'error') {
    const name = branchNameFor(task, settings);
    addStep(task.id, 'push', `pushing ${name} (${commits} commit${commits === 1 ? '' : 's'})`);
    try {
      await git.pushBranch({ dir: repoDir, url: state.url, provider: task.provider, secret, branch: name, source });
      pushed = name;
      addStep(task.id, 'push', `branch pushed: ${name}`);
    } catch (e) {
      addStep(task.id, 'error', `push failed: ${e.message}`);
      return finishWith(task, state, 'error', `push failed: ${e.message}`);
    }
  }
  if (state.stop) return finishWith(task, state, state.stop.status, state.stop.reason, { branch: pushed });

  let prUrl = null;
  if (status === 'passed' && pushed && settings.open_pr) {
    try {
      const pr = await createPullRequest({
        provider: task.provider,
        repo: task.repo,
        secret,
        title: task.title,
        head: pushed,
        base: task.base_branch,
        body: prBody(task, machine, readSummary(dir, task.id)),
      });
      prUrl = pr.url || null;
      addStep(task.id, 'pr', `pull request opened: ${prUrl || '(no url)'}`);
    } catch (e) {
      addStep(task.id, 'error', `pull request failed: ${e.message}`);
      reason = `${reason ? `${reason}; ` : ''}PR could not be opened: ${e.message}`;
    }
  }

  if (!commits) reason = reason || 'no commits were produced';
  return finishWith(task, state, status, reason, { branch: pushed, pr_url: prUrl });
}

async function execute(task, machine, settings, state) {
  const credential = q.credential.get(task.credential_id);
  if (!credential) throw new Error('no repository credential is stored for this task');
  const info = repoInfo(task.repo);
  if (!info) throw new Error('invalid repository name');
  const best = bestCredential([credential], task.repo);
  if (!best) throw new Error(`the stored credential no longer covers ${task.repo}`);
  const secret = decrypt(credential.secret);

  const dir = path.join(config.dataDir, 'work', task.id);
  const repoDir = path.join(dir, 'repo');
  state.taskDir = dir;
  state.repoDir = repoDir;
  await fsp.rm(dir, { recursive: true, force: true });
  for (const sub of ['repo', 'home', 'runs', 'logs', 'tmp']) await fsp.mkdir(path.join(dir, sub), { recursive: true });
  // Workers may traverse /data/work to reach their own 700 directory, but not list it or read the database.
  await fsp.chmod(path.join(config.dataDir, 'work'), 0o711).catch(() => {});

  // Root-owned clone next to the task dir (never chowned, 700). Pushes happen from here only.
  const mirrorDir = path.join(config.dataDir, 'work', `${task.id}.mirror`);
  state.mirrorDir = mirrorDir;
  await fsp.rm(mirrorDir, { recursive: true, force: true });
  addStep(task.id, 'clone', `cloning ${task.repo} @ ${task.base_branch}`);
  state.url = await git.cloneRepo({
    repo: task.repo, provider: task.provider, secret, dir: mirrorDir, branch: task.base_branch,
  });
  await fsp.chmod(mirrorDir, 0o700).catch(() => {});
  await fsp.rm(repoDir, { recursive: true, force: true });
  await git.cloneLocal({ from: mirrorDir, dir: repoDir, url: state.url });
  if (state.stop) return finishWith(task, state, state.stop.status, state.stop.reason);
  addStep(task.id, 'clone', 'clone finished');

  await fsp.writeFile(path.join(dir, 'task.md'), task.brief, 'utf8');

  const worker = allocWorker();
  state.uid = worker?.uid ?? null;
  state.gid = worker?.gid ?? null;
  if (worker) await chownRecursive(dir, worker.uid, worker.gid);

  state.timer = setTimeout(() => {
    if (state.done) return;
    state.stop = { status: 'cancelled', reason: `task timeout after ${settings.task_timeout_min} min` };
    addStep(task.id, 'status', `timeout: stopping the run`);
    killRun(state);
  }, Math.max(1, settings.task_timeout_min) * 60_000);

  const parseList = value => {
    try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  };
  const args = [
    ...config.engineCmd.slice(1),
    'single',
    '--repo', repoDir,
    '--task-file', path.join(dir, 'task.md'),
    '--model', machine.variant,
    '--base-url', `${ollama.base(machine.base_url)}/v1`,
    '--run-id', task.id,
    ...parseList(task.checks).flatMap(c => ['--check', c]),
    ...parseList(task.setup).flatMap(c => ['--setup', c]),
    ...parseList(task.files).flatMap(f => ['--file', f]),
    '--max-repairs', String(settings.max_repairs),
    '--max-files', String(settings.max_files),
  ];
  const log = fs.createWriteStream(path.join(dir, 'logs', 'engine.log'));
  let stderrTail = '';
  const child = spawn(config.engineCmd[0], args, {
    cwd: config.engineCwd,
    env: buildEngineEnv(dir, settings),
    uid: worker?.uid ?? undefined,
    gid: worker?.gid ?? undefined,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.child = child;
  child.stdout.pipe(log);
  child.stderr.on('data', d => { stderrTail = (stderrTail + String(d)).slice(-4000); log.write(d); });
  const eventsFile = path.join(dir, 'runs', task.id, 'events.jsonl');
  startTail(task.id, eventsFile, state);
  addStep(task.id, 'engine', `engine started: ${machine.variant} on ${machine.name}`);

  const code = await new Promise(resolve => {
    child.on('error', e => resolve(-1));
    child.on('close', c => resolve(c ?? -1));
  });
  await finalTail(task.id, eventsFile, state);
  try { log.end(); } catch { /* ignore */ }
  // Anything the code under test left running (servers started by setup or checks) goes now.
  if (state.uid != null) for (const pid of pidsForUid(state.uid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }

  if (state.stop) return finishWith(task, state, state.stop.status, state.stop.reason);
  const run = readRunJson(dir, task.id);
  if (!run) {
    return finishWith(task, state, 'error',
      `engine exited ${code} without run.json${stderrTail ? `: ${clip(stderrTail, 800)}` : ''}`);
  }
  // Bring the engine's branch into the mirror without root running git in the worker's repo.
  const ref = `refs/heads/orch/${task.id}`;
  const bundle = path.join(config.dataDir, 'work', `${task.id}.bundle`);
  const b = await git.bundleBranch({
    dir: repoDir, ref, out: bundle, uid: state.uid, gid: state.gid, env: buildEngineEnv(dir, settings),
  });
  let haveResult = false;
  if (b.code === 0) {
    try {
      await git.fetchBundle({ mirror: state.mirrorDir, bundle, ref, into: RESULT_BRANCH });
      haveResult = true;
    } catch (e) {
      addStep(task.id, 'error', e.message);
    }
  }
  await fsp.rm(bundle, { force: true }).catch(() => {});
  return finalize(task, machine, secret, state, settings, run, dir, haveResult);
}

export async function runTask(task, machine) {
  if (active.has(task.id)) return;
  const settings = getSettings();
  const state = { stop: null, done: false, child: null, uid: null, timer: null, tail: null };
  active.set(task.id, state);
  patchTask(task.id, {
    status: 'running', started_at: nowIso(), machine_id: machine.id, model: machine.variant, run_id: task.id,
  });
  addStep(task.id, 'machine', `machine assigned: ${machine.name} (${machine.variant})`);
  try {
    await execute(task, machine, settings, state);
  } catch (e) {
    addStep(task.id, 'error', `run failed: ${e.message}`);
    const stop = state.stop;
    finishWith(task, state, stop?.status || 'error', stop?.reason || String(e.message || e).slice(0, 2000));
  } finally {
    if (state.tail) clearInterval(state.tail);
    clearTimeout(state.timer);
    if (state.uid != null) usedUids.delete(state.uid);
    active.delete(task.id);
  }
}

export function assignTasks({ launch = runTask } = {}) {
  const busy = new Set(q.runningTasks.all().map(t => t.machine_id));
  const machines = q.machines.all().filter(m => machineUsable(m) && !busy.has(m.id));
  const queued = q.queuedTasks.all();
  const started_ = [];
  for (let i = 0; i < machines.length && i < queued.length; i++) {
    started_.push({ task: queued[i].id, machine: machines[i].id });
    Promise.resolve(launch(queued[i], machines[i])).catch(e => console.error(`[runner] ${e.message}`));
  }
  return started_;
}

export async function ensureMachineVariant(machine) {
  const settings = getSettings();
  const result = await ollama.ensureVariant(machine, settings.num_ctx);
  q.machineVariant.run(result.variant, machine.id);
  return result;
}

export function abortTask(taskId, status, reason) {
  const state = active.get(taskId);
  const task = q.task.get(taskId);
  if (state && !state.done) {
    state.stop = { status, reason };
    addStep(taskId, 'status', `${status}: ${reason}`);
    killRun(state);
    return;
  }
  if (task && task.status === 'running') {
    addStep(taskId, 'status', `${status}: ${reason}`);
    patchTask(taskId, { status, reason, finished_at: nowIso() });
  }
}

export async function healthTick() {
  for (const machine of q.machines.all()) {
    const r = await ollama.pollHealth(machine);
    q.machineHealth.run(r.healthy ? 1 : 0, r.error, nowIso(), machine.id);
    if (!r.healthy) {
      for (const task of q.tasksOnMachine.all(machine.id)) {
        abortTask(task.id, 'error', `machine ${machine.name} went down: ${r.error || 'Ollama did not answer'}`);
      }
    }
    if (r.healthy && machine.enabled && machine.model) {
      const expected = ollama.variantName(machine.model, getSettings().num_ctx);
      if (machine.variant !== expected) {
        try {
          await ensureMachineVariant({ ...machine, healthy: 1 });
        } catch (e) {
          q.machineVariant.run(null, machine.id);
          q.machineHealth.run(1, `variant: ${String(e.message || e).slice(0, 300)}`, nowIso(), machine.id);
        }
      }
    }
  }
}

export async function cancelTask(id, reason = 'cancelled by request') {
  const task = q.task.get(id);
  if (!task) return null;
  if (task.status === 'queued') {
    addStep(id, 'status', `cancelled: ${reason}`);
    return patchTask(id, { status: 'cancelled', reason, finished_at: nowIso() });
  }
  if (task.status !== 'running') return task;
  const state = active.get(id);
  if (state && !state.done) {
    state.stop = { status: 'cancelled', reason };
    addStep(id, 'status', `cancelling: ${reason}`);
    killRun(state);
  } else {
    addStep(id, 'status', `cancelled: ${reason}`);
    patchTask(id, { status: 'cancelled', reason, finished_at: nowIso() });
  }
  return q.task.get(id);
}

export async function pruneWorkdirs() {
  const keep = getSettings().keep_workdirs;
  const done = q.tasks.all()
    .filter(t => t.finished_at && ['passed', 'failed', 'error', 'cancelled'].includes(t.status))
    .sort((a, b) => Date.parse(b.finished_at) - Date.parse(a.finished_at));
  const workDir = path.join(config.dataDir, 'work');
  for (const task of done.slice(Math.max(0, keep))) {
    for (const name of [task.id, `${task.id}.mirror`, `${task.id}.bundle`]) {
      await fsp.rm(path.join(workDir, name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function startRunner() {
  if (started) return;
  started = true;
  // Health from a previous process is stale: nothing is used until this process has polled it.
  db.exec('UPDATE machines SET healthy = 0');
  for (const task of q.runningTasks.all()) {
    addStep(task.id, 'status', 'error: service restarted while the task was running');
    patchTask(task.id, { status: 'error', reason: 'service restarted while the task was running', finished_at: nowIso() });
  }
  pruneWorkdirs().catch(() => {});
  await healthTick().catch(e => console.error(`[health] ${e.message}`));
  assignTasks();
  scheduleTimer = setInterval(() => { try { assignTasks(); } catch (e) { console.error(`[schedule] ${e.message}`); } }, config.scheduleSec * 1000);
  healthTimer = setInterval(() => { healthTick().catch(e => console.error(`[health] ${e.message}`)); }, config.healthSec * 1000);
  scheduleTimer.unref?.();
  healthTimer.unref?.();
}

export function stopRunner() {
  started = false;
  clearInterval(scheduleTimer);
  clearInterval(healthTimer);
  scheduleTimer = healthTimer = null;
  for (const [id, state] of active) {
    state.stop = { status: 'cancelled', reason: 'service stopping' };
    killRun(state);
    active.delete(id);
  }
}

export function activeCount() {
  return active.size;
}
