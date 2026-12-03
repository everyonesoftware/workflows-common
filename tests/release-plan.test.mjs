import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPlan, renderNotes } from '../actions/release-v1/policy.mjs';

const config = {schema:1, name:'Sample', verify:'scripts/check.sh', ignoredInputs:['docs/', '.github/release.json'], platforms:{
  android:{label:'Android', inputs:['apps/android/'], script:'scripts/android.sh', path:'out/android', prepare:'scripts/prepare.mjs'},
  windows:{label:'Windows x64', inputs:['apps/windows/'], script:'scripts/windows.ps1', path:'out/windows', prepare:'scripts/prepare.mjs'},
}};

function history(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'release-plan-test-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
  git('init', '-q');
  git('config', 'user.email', 'tester@example.test');
  git('config', 'user.name', 'Tester');
  let count = 0;
  return {cwd, commit(path, subject) {
    mkdirSync(join(cwd, path, '..'), {recursive:true});
    writeFileSync(join(cwd, path), String(++count));
    git('add','--',path);
    git('commit','-qm',subject);
    return git('rev-parse','HEAD');
  }};
}
const record = (sourceSha, platform, n) => ({sourceSha,version:`0.1.${n}`,tag:`v0.1.${n}`,download:`${platform}-${n}.zip`});
const repository = 'example/sample';

test('uses independent publication baselines and renders only changed platform notes', t => {
  const h = history(t);
  const windows = record(h.commit('apps/windows/a','feat: initial Windows code'),'windows',8);
  const fixed = h.commit('apps/android/a','[verified] fix(android): keep \u005bstate\u005d');
  const android = record(windows.sourceSha,'android',7);
  const head = h.commit('docs/guide','docs: explain build');
  const plan = buildPlan({cwd:h.cwd,config,head,runNumber:10,index:{releaseId:123,platforms:{android,windows}}});
  assert.deepEqual(plan.selected,['android']);
  const notes = renderNotes({repository,config,plan,cwd:h.cwd,platforms:{android:record(head,'android',10),windows}});
  assert.match(notes,/### Android 0\.1\.10\n\n#### Fixes\n- keep \\\[state\\\]/);
  assert.match(notes,new RegExp(`/commit/${fixed}`));
  assert.doesNotMatch(notes,/explain build|### Windows/);
  assert.match(notes,/\| Windows x64 \| 0\.1\.8 \| \[Download\]\(https:\/\/github\.com\/example\/sample\/releases\/download\/v0\.1\.8\/windows-8\.zip\)/);
});

test('docs-only never releases; unknown inputs select all and Windows keeps the canonical version tag', t => {
  const h = history(t);
  const base = h.commit('apps/windows/a','initial');
  const docs = h.commit('docs/a','docs only');
  const index = {releaseId:123,platforms:{android:record(base,'android',8),windows:record(base,'windows',8)}};
  const plan = head => buildPlan({cwd:h.cwd,config:{...config,androidOnlyTagSuffix:'-android'},head,runNumber:9,index});
  assert.deepEqual(plan(docs).selected,[]);
  const source = h.commit('new-shared-input','fix: shared issue');
  assert.deepEqual(plan(source).selected,['android','windows']);
  assert.equal(plan(source).tag,'v0.1.9');
});

test('rejects a non-increasing version on an affected platform', t => {
  const h = history(t);
  const base = h.commit('apps/windows/a','initial');
  const head = h.commit('apps/windows/a','fix: update');
  assert.throws(() => buildPlan({cwd:h.cwd,config,head,runNumber:8,index:{releaseId:123,platforms:{android:record(base,'android',8),windows:record(base,'windows',8)}}}), /version.*increase/i);
});
