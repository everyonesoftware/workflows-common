import assert from 'node:assert/strict';
import test from 'node:test';

import { renderDescription } from '../actions/release-notes-v1/render.mjs';
const sha = '1'.repeat(40);
const previous = '2'.repeat(40);
const repository = 'owner/app';
const downloads = [
  { label: 'Android', version: '0.1.2', tag: 'v0.1.2-android', download: 'App-0.1.2.apk', checksum: 'App-0.1.2.apk.sha256' },
  { label: 'Windows x64', version: '0.1.1', tag: 'v0.1.1', download: 'Setup.exe', note: 'unsigned' },
];
const sections = [{ label: 'Android', version: '0.1.2', sourceSha: sha, previousSha: previous, commits: [
  { sha, subject: '[verified] fix(android): handle [retry]' },
  { sha: previous, subject: 'feat(android): add cards' },
] }];

test('renders Tuber-style notes and preserves the unchanged platform download version', () => {
  const body = renderDescription({ repository, sections, downloads });
  assert.match(body, /^## What's New\n\n### Android 0\.1\.2\n\n#### Improvements\n- add cards\n\n#### Fixes\n- handle \\\[retry\\\]\n\n#### Commits\n/);
  assert.doesNotMatch(body, /### Windows/);
  assert.match(body, /## Current Downloads\n\n\| Platform \| Version \| Download \|/);
  assert.match(body, /\| Windows x64 \| 0\.1\.1 \| \[Download\]\(https:\/\/github\.com\/owner\/app\/releases\/download\/v0\.1\.1\/Setup\.exe\) \(unsigned\) \|/);
  assert.match(body, /v0\.1\.2-android\/App-0\.1\.2\.apk\.sha256/);
});

test('omits empty categories, links history for a release without user-facing changes, and rejects unsafe links', () => {
  const body = renderDescription({ repository, sections: [{ ...sections[0], commits: [] }], downloads });
  assert.doesNotMatch(body, /#### /);
  assert.ok(body.includes(`/compare/${previous}...${sha}`));
  for (const patch of [{ tag: 'v0.1.3' }, { download: '../Setup.exe' }, { download: undefined }, { checksum: 'xy)|bad' }]) {
    assert.throws(() => renderDescription({ repository, sections, downloads: [{ ...downloads[0], ...patch }] }), /download/i);
  }
});
