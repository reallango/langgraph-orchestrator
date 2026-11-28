// Repository names, credential scope patterns and profile matching.
//
// A GitHub repository is owner/name (2 segments), an Azure DevOps repository is org/project/repo (3 segments).
// Scope patterns: owner/*, owner/name, org/*, org/project/*, org/project/repo. A trailing * matches one or more
// remaining segments, so org/* covers every project and repository of an Azure organisation. Matching is
// case-insensitive; the most specific pattern (most fixed segments) wins.

const SEG = /^[^/\\\u0000-\u001f]+$/;

export function splitRepo(value) {
  return String(value || '').trim().split('/').map(s => s.trim()).filter(Boolean);
}

export function repoInfo(value) {
  const segs = splitRepo(value);
  if (!segs.every(s => SEG.test(s) && s !== '.' && s !== '..')) return null;
  if (segs.length === 2) return { provider: 'github', segs, owner: segs[0], name: segs[1] };
  if (segs.length === 3) return { provider: 'azure', segs, org: segs[0], project: segs[1], repo: segs[2] };
  return null;
}

export function validRepo(value) {
  return repoInfo(value) !== null;
}

export function normalizeRepo(value) {
  return splitRepo(value).join('/');
}

function patternSegs(pattern) {
  const segs = splitRepo(pattern);
  if (!segs.length || segs.length > 3) return null;
  if (segs.length === 1 && segs[0] === '*') return null; // a bare * is too broad to be useful
  if (segs.slice(0, -1).some(s => s.includes('*'))) return null;
  if (!segs.every(s => s === '*' || (SEG.test(s) && s !== '.' && s !== '..'))) return null;
  return segs;
}

export function validScope(pattern) {
  return patternSegs(pattern) !== null;
}

export function scopeMatches(pattern, repo) {
  const p = patternSegs(pattern);
  const r = splitRepo(repo);
  if (!p || !r.length) return false;
  const wildcard = p[p.length - 1] === '*';
  const fixed = wildcard ? p.slice(0, -1) : p;
  if (wildcard) {
    if (r.length <= fixed.length) return false;
  } else if (r.length !== fixed.length) {
    return false;
  }
  return fixed.every((s, i) => s.toLowerCase() === r[i].toLowerCase());
}

export function scopeSpecificity(pattern) {
  const p = patternSegs(pattern);
  if (!p) return -1;
  const wildcard = p[p.length - 1] === '*';
  const fixed = wildcard ? p.length - 1 : p.length;
  return fixed * 10 + (wildcard ? 0 : 1);
}

// Which credential may act on a repository. `credentials` are already limited to the ones a token may use.
export function bestCredential(credentials, repo) {
  const info = repoInfo(repo);
  if (!info) return null;
  let best = null;
  for (const credential of credentials) {
    if (credential.kind !== info.provider) continue;
    for (const pattern of parseScopes(credential.scopes)) {
      if (!scopeMatches(pattern, repo)) continue;
      const specificity = scopeSpecificity(pattern);
      if (!best || specificity > best.specificity) best = { credential, pattern, specificity };
    }
  }
  return best;
}

export function parseScopes(value) {
  if (Array.isArray(value)) return value.map(String).map(s => s.trim()).filter(Boolean);
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.map(String).map(s => s.trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// The most specific profile for a repository (pattern -> default branch, setup and check commands).
export function bestProfile(profiles, repo) {
  let best = null;
  for (const profile of profiles) {
    if (!scopeMatches(profile.pattern, repo)) continue;
    const specificity = scopeSpecificity(profile.pattern);
    if (!best || specificity > best.specificity) best = { profile, specificity };
  }
  return best;
}

// Azure scopes expanded to (org, project?) pairs, for listing projects and repositories.
export function azureTargets(scopes) {
  const out = [];
  const seen = new Set();
  const add = (org, project) => {
    const key = `${org.toLowerCase()}/${project ? project.toLowerCase() : ''}`;
    if (!seen.has(key)) { seen.add(key); out.push({ org, project: project || null }); }
  };
  for (const pattern of scopes) {
    const segs = patternSegs(pattern);
    if (!segs) continue;
    const wildcard = segs[segs.length - 1] === '*';
    if (wildcard) {
      if (segs.length === 2) add(segs[0], null);
      else if (segs.length === 3) add(segs[0], segs[1]);
    } else if (segs.length === 3) {
      add(segs[0], segs[1]);
    }
  }
  return out;
}

export function azureExactRepos(scopes) {
  return scopes.filter(p => {
    const segs = patternSegs(p);
    return segs && segs.length === 3 && segs[2] !== '*';
  });
}

export function scopeOrganizations(scopes) {
  const orgs = [];
  for (const pattern of scopes) {
    const segs = patternSegs(pattern);
    if (segs && segs[0] && !orgs.includes(segs[0])) orgs.push(segs[0]);
  }
  return orgs;
}
