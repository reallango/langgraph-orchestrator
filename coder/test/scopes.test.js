import test from 'node:test';
import assert from 'node:assert/strict';

const {
  bestCredential, bestProfile, repoInfo, scopeMatches, scopeSpecificity, validScope,
} = await import('../src/scopes.js');

test('repository shapes', () => {
  assert.equal(repoInfo('owner/name').provider, 'github');
  assert.equal(repoInfo('org/project/repo').provider, 'azure');
  assert.equal(repoInfo('owner'), null);
  assert.equal(repoInfo('a/b/c/d'), null);
  assert.equal(repoInfo('a//b').segs.join('/'), 'a/b'); // empty segments are normalised away
});

test('GitHub scope matching is case-insensitive', () => {
  assert.ok(scopeMatches('owner/*', 'owner/name'));
  assert.ok(scopeMatches('Owner/*', 'owner/NAME'));
  assert.ok(scopeMatches('owner/name', 'Owner/Name'));
  assert.ok(!scopeMatches('owner/name', 'owner/other'));
  assert.ok(!scopeMatches('other/*', 'owner/name'));
  assert.ok(!scopeMatches('owner/*', 'owner')); // a wildcard needs at least one more segment
});

test('Azure scope matching', () => {
  assert.ok(scopeMatches('org/*', 'org/project/repo'));
  assert.ok(scopeMatches('org/project/*', 'org/project/repo'));
  assert.ok(scopeMatches('org/project/repo', 'ORG/Project/Repo'));
  assert.ok(!scopeMatches('org/project/*', 'org/project')); // too short
  assert.ok(!scopeMatches('org/other/*', 'org/project/repo'));
});

test('only a trailing wildcard is allowed', () => {
  assert.ok(validScope('owner/*'));
  assert.ok(validScope('org/project/repo'));
  assert.ok(!validScope('*/name'));
  assert.ok(!validScope('a/b/c/d'));
  assert.ok(!validScope('*'));
  assert.ok(!validScope(''));
});

test('specificity: exact beats wildcard, deeper beats shallower', () => {
  assert.ok(scopeSpecificity('org/project/repo') > scopeSpecificity('org/project/*'));
  assert.ok(scopeSpecificity('org/project/*') > scopeSpecificity('org/*'));
  assert.ok(scopeSpecificity('owner/name') > scopeSpecificity('owner/*'));
});

test('bestCredential picks the most specific matching credential and the right kind', () => {
  const credentials = [
    { id: 'a', kind: 'github', scopes: JSON.stringify(['owner/*']) },
    { id: 'b', kind: 'github', scopes: JSON.stringify(['owner/specific']) },
    { id: 'c', kind: 'azure', scopes: JSON.stringify(['org/project/*']) },
    { id: 'd', kind: 'github', scopes: JSON.stringify(['owner/specific']) },
  ];
  assert.equal(bestCredential(credentials, 'owner/specific').credential.id, 'b'); // first of equal specificity
  assert.equal(bestCredential(credentials, 'owner/other').credential.id, 'a');
  assert.equal(bestCredential(credentials, 'org/project/repo').credential.id, 'c');
  assert.equal(bestCredential(credentials, 'org/project/repo').credential.kind, 'azure');
  assert.equal(bestCredential(credentials, 'elsewhere/repo'), null);
});

test('bestProfile uses the most specific pattern', () => {
  const profiles = [
    { pattern: 'owner/*', base_branch: 'develop' },
    { pattern: 'owner/app', base_branch: 'main' },
  ];
  assert.equal(bestProfile(profiles, 'owner/app').profile.base_branch, 'main');
  assert.equal(bestProfile(profiles, 'owner/other').profile.base_branch, 'develop');
  assert.equal(bestProfile(profiles, 'nobody/app'), null);
});
