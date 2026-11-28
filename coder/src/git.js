// Git helpers. Repository tokens are passed to git only through the environment
// (GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n), never in a URL, an argument or a file.
import { spawn } from 'node:child_process';
import { config } from './config.js';

export function remoteUrl(repo, provider) {
  const segs = String(repo).split('/');
  if (config.gitBaseUrl) {
    const base = config.gitBaseUrl;
    if (provider === 'azure') return `${base}/${segs[0]}/${segs[1]}/_git/${segs[2]}`;
    return `${base}/${segs[0]}/${segs[1]}.git`;
  }
  if (provider === 'azure') {
    return `${config.azureBase}/${encodeURIComponent(segs[0])}/${encodeURIComponent(segs[1])}/_git/${encodeURIComponent(segs[2])}`;
  }
  return `https://github.com/${segs[0]}/${segs[1]}.git`;
}

// The Authorization header for a clone/fetch/push, scoped to the remote's origin.
export function authEnv(provider, secret, url, { safeDirectory = false } = {}) {
  const env = { GIT_TERMINAL_PROMPT: '0' };
  let origin = null;
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
  } catch { /* a local path or an unusual URL: no header */ }
  const pairs = [];
  if (safeDirectory) pairs.push(['safe.directory', '*']);
  if (origin && secret) {
    const raw = provider === 'github' ? `x-access-token:${secret}` : `:${secret}`;
    pairs.push([`http.${origin}/.extraheader`, `AUTHORIZATION: basic ${Buffer.from(raw).toString('base64')}`]);
  }
  for (const [i, [key, value]] of pairs.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  env.GIT_CONFIG_COUNT = String(pairs.length);
  return env;
}

export function run(args, { cwd, env = {}, timeoutSec = config.gitTimeoutSec } = {}) {
  return new Promise(resolve => {
    const childEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME || '/tmp',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...env,
    };
    // The runner is root but the worker owns the clone after a run: without this git refuses to read it.
    if (!('GIT_CONFIG_COUNT' in childEnv)) {
      childEnv.GIT_CONFIG_COUNT = '1';
      childEnv.GIT_CONFIG_KEY_0 = 'safe.directory';
      childEnv.GIT_CONFIG_VALUE_0 = '*';
    }
    const child = spawn('git', args, {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      out += `\nTIMEOUT after ${timeoutSec}s`;
    }, timeoutSec * 1000);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('error', e => { clearTimeout(timer); resolve({ code: -1, out: `${out}${e.message}` }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out: out.trim() }); });
  });
}

export async function cloneRepo({ repo, provider, secret, dir, branch }) {
  const url = remoteUrl(repo, provider);
  const env = authEnv(provider, secret, url);
  const r = await run(['clone', '--branch', branch, '--single-branch', '--', url, dir], { env });
  if (r.code !== 0) throw new Error(`git clone failed: ${r.out.slice(-2000)}`);
  return url;
}

export async function commitCount(dir, baseSha, ref = 'HEAD') {
  if (!baseSha) return 0;
  const r = await run(['rev-list', '--count', `${baseSha}..${ref}`], { cwd: dir });
  if (r.code !== 0) return 0;
  return Number(r.out) || 0;
}

export async function headSha(dir) {
  const r = await run(['rev-parse', 'HEAD'], { cwd: dir });
  return r.code === 0 ? r.out : '';
}

export async function pushBranch({ dir, url, provider, secret, branch, source = 'HEAD' }) {
  const env = authEnv(provider, secret, url, { safeDirectory: true });
  const r = await run(['push', 'origin', `${source}:refs/heads/${branch}`], { cwd: dir, env });
  if (r.code !== 0) throw new Error(`git push failed: ${r.out.slice(-2000)}`);
  return r.out;
}

export function remoteOrigin(dir) {
  return run(['remote', 'get-url', 'origin'], { cwd: dir });
}
