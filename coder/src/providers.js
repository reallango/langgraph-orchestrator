// GitHub and Azure DevOps REST calls: pull requests, credential checks and repository listing.
import { config } from './config.js';
import { azureExactRepos, azureTargets, parseScopes, repoInfo, scopeMatches, scopeOrganizations } from './scopes.js';

const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'local-coder',
};

async function call(url, { method = 'GET', headers = {}, body, timeoutMs = 20_000 } = {}) {
  const r = await fetch(url, {
    method,
    headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!r.ok) {
    const detail = (data?.message || data?.error_description || text || '').slice(0, 300);
    throw new Error(`HTTP ${r.status}${detail ? `: ${detail}` : ''}`);
  }
  return { status: r.status, headers: r.headers, data, text };
}

const ghHeaders = secret => ({ ...GITHUB_HEADERS, Authorization: `Bearer ${secret}` });
const azureHeaders = secret => ({ Authorization: `Basic ${Buffer.from(`:${secret}`).toString('base64')}` });

export async function githubUser(secret) {
  const r = await call(`${config.githubApiBase}/user`, { headers: ghHeaders(secret) });
  return { login: r.data?.login, scopes: r.headers.get('x-oauth-scopes') || '' };
}

export async function azureProjects(secret, org) {
  const r = await call(`${config.azureBase}/${encodeURIComponent(org)}/_apis/projects?api-version=7.1`, { headers: azureHeaders(secret) });
  return (r.data?.value || []).map(p => p.name).filter(Boolean);
}

export async function azureRepos(secret, org, project) {
  const r = await call(
    `${config.azureBase}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git/repositories?api-version=7.1`,
    { headers: azureHeaders(secret) },
  );
  return (r.data?.value || []).map(x => x.name).filter(Boolean);
}

export async function testCredential(credential) {
  const scopes = parseScopes(credential.scopes);
  try {
    if (credential.kind === 'github') {
      const u = await githubUser(credential.secret);
      return { ok: true, detail: `GitHub user ${u.login}${u.scopes ? ` (scopes: ${u.scopes})` : ' (no scopes header)'}` };
    }
    const orgs = scopeOrganizations(scopes);
    if (!orgs.length) return { ok: false, error: 'no organisation in the scopes (use org/*, org/project/* or org/project/repo)' };
    const found = [];
    for (const org of orgs) found.push(`${org}: ${(await azureProjects(credential.secret, org)).length} project(s)`);
    return { ok: true, detail: found.join(', ') };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 300) };
  }
}

export async function createPullRequest({ provider, repo, secret, title, head, base, body }) {
  const info = repoInfo(repo);
  if (!info) throw new Error('invalid repository');
  if (provider === 'github') {
    const r = await call(`${config.githubApiBase}/repos/${info.owner}/${info.name}/pulls`, {
      method: 'POST',
      headers: ghHeaders(secret),
      body: { title, head, base, body },
    });
    return { url: r.data?.html_url || `https://github.com/${repo}/pull/${r.data?.number}`, number: r.data?.number };
  }
  const r = await call(
    `${config.azureBase}/${encodeURIComponent(info.org)}/${encodeURIComponent(info.project)}/_apis/git/repositories/${encodeURIComponent(info.repo)}/pullrequests?api-version=7.1`,
    {
      method: 'POST',
      headers: azureHeaders(secret),
      body: {
        sourceRefName: `refs/heads/${head}`,
        targetRefName: `refs/heads/${base}`,
        title,
        description: body,
      },
    },
  );
  const id = r.data?.pullRequestId;
  return { url: `${config.azureBase}/${info.org}/${info.project}/_git/${info.repo}/pullrequest/${id}`, number: id };
}

async function listGithub(secret, scopes, filter) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await call(`${config.githubApiBase}/user/repos?per_page=100&page=${page}&sort=updated`, { headers: ghHeaders(secret) });
    const items = Array.isArray(r.data) ? r.data : [];
    for (const item of items) {
      const full = item.full_name;
      if (!full || !scopes.some(p => scopeMatches(p, full))) continue;
      if (filter && !full.toLowerCase().includes(filter.toLowerCase())) continue;
      out.push(full);
    }
    if (items.length < 100) break;
  }
  return out;
}

async function listAzure(secret, scopes, filter) {
  const out = new Set();
  for (const exact of azureExactRepos(scopes)) {
    if (!filter || exact.toLowerCase().includes(filter.toLowerCase())) out.add(exact);
  }
  for (const { org, project } of azureTargets(scopes)) {
    const projects = project ? [project] : await azureProjects(secret, org);
    for (const p of projects) {
      for (const repo of await azureRepos(secret, org, p)) {
        const full = `${org}/${p}/${repo}`;
        if (!scopes.some(s => scopeMatches(s, full))) continue;
        if (filter && !full.toLowerCase().includes(filter.toLowerCase())) continue;
        out.add(full);
      }
    }
  }
  return [...out];
}

export async function scanToken(kind, secret, { org = '' } = {}) {
  if (kind === 'github') {
    const user = await githubUser(secret);
    const repos = [];
    for (let page = 1; page <= 20; page++) {
      const r = await call(`${config.githubApiBase}/user/repos?per_page=100&page=${page}&sort=full_name`, { headers: ghHeaders(secret) });
      const items = Array.isArray(r.data) ? r.data : [];
      for (const item of items) {
        const full = item.full_name;
        if (full) repos.push(full);
      }
      if (items.length < 100) break;
    }
    
    // Group by owner
    const owners = new Map();
    for (const repo of repos) {
      const owner = repo.split('/')[0];
      if (!owners.has(owner)) owners.set(owner, []);
      owners.get(owner).push(repo);
    }
    
    // Create suggestions
    const suggestions = [];
    
    // First: entries per owner
    const sortedOwners = Array.from(owners.keys()).sort((a, b) => {
      if (a.toLowerCase() === user.login.toLowerCase()) return -1;
      if (b.toLowerCase() === user.login.toLowerCase()) return 1;
      return a.toLowerCase().localeCompare(b.toLowerCase());
    });
    
    for (const owner of sortedOwners) {
      const ownerRepos = owners.get(owner);
      const count = ownerRepos.length;
      const label = `all ${count} ${count === 1 ? 'repository' : 'repositories'} of ${owner}`;
      suggestions.push({ pattern: `${owner}/*`, label });
    }
    
    // Then: individual repositories
    const sortedRepos = repos.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    for (const repo of sortedRepos) {
      suggestions.push({ pattern: repo, label: repo });
    }
    
    return { account: user.login, suggestions };
  } else if (kind === 'azure') {
    if (!org) throw new Error('give the Azure DevOps organization to scan');
    
    const projects = await azureProjects(secret, org);
    
    const suggestions = [
      { pattern: `${org}/*`, label: `all projects of ${org}` }
    ];
    
    // Add project patterns
    for (const project of projects.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
      suggestions.push({ pattern: `${org}/${project}/*`, label: `all repositories of ${org}/${project}` });
    }
    
    // Add individual repository patterns
    for (const project of projects.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
      const repos = await azureRepos(secret, org, project);
      for (const repo of repos.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
        suggestions.push({ pattern: `${org}/${project}/${repo}`, label: `${org}/${project}/${repo}` });
      }
    }
    
    return { account: org, suggestions };
  } else {
    throw new Error('kind must be github or azure');
  }
}

export async function listRepos(credential, filter = '') {
  const scopes = parseScopes(credential.scopes);
  return credential.kind === 'github'
    ? listGithub(credential.secret, scopes, filter)
    : listAzure(credential.secret, scopes, filter);
}
