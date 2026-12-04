import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'tester@example.test');
  git('config', 'user.name', 'Tester');
  let count = 0;
  return {cwd, git, commit(path, subject) {
    mkdirSync(join(cwd, path, '..'), {recursive:true});
    writeFileSync(join(cwd, path), String(++count));
    git('add','--',path);
    git('commit','-qm',subject);
    return git('rev-parse','HEAD');
  }};
}
const record = (sourceSha, platform, n) => ({sourceSha,version:`0.1.${n}`,tag:`v0.1.${n}`,download:`${platform}-${n}.zip`});
const repository = 'example/sample';
const commitCountConfig = {...config, versionSource:'git-commit-count'};
const emptyIndex = {releaseId:null, platforms:{}};

function mergedHistory(t) {
  const h = history(t);
  h.commit('apps/windows/a','initial');
  h.git('switch','-qc','side');
  h.commit('apps/android/a','side change');
  h.commit('apps/android/a','another side change');
  h.git('switch','-q','main');
  h.commit('apps/windows/a','main change');
  h.git('merge','--no-ff','-qm','merge side','side');
  return {...h, head:h.git('rev-parse','HEAD')};
}

test('git-commit-count versions include merge commits and all reachable side commits', t => {
  const {cwd,git,head} = mergedHistory(t);
  git('switch','-qc','unmerged');
  git('commit','--allow-empty','-qm','unreachable commit');
  git('switch','--detach','-q',head);
  assert.equal(git('rev-list','--count','--first-parent',head),'3');
  const plan = buildPlan({cwd,config:commitCountConfig,head,runNumber:73,index:emptyIndex});
  assert.equal(plan.version,'0.1.5');
  assert.equal(plan.tag,'v0.1.5');
  assert.equal(plan.sourceSha,head);
  assert.equal(buildPlan({cwd,config:commitCountConfig,head,index:emptyIndex}).version,'0.1.5');
});

test('default version still uses the run number and optional offset', t => {
  const {cwd,head} = mergedHistory(t);
  const args = {cwd,head,runNumber:73,index:emptyIndex};
  assert.equal(buildPlan({...args,config}).version,'0.1.73');
  assert.equal(buildPlan({...args,config:{...config,versionOffset:null}}).version,'0.1.73');
  assert.equal(buildPlan({...args,config:{...config,versionOffset:7}}).version,'0.1.80');
  assert.throws(() => buildPlan({...args,config,runNumber:undefined}), /Invalid workflow run number/);
});

test('git-commit-count permits only zero or omitted version offsets', t => {
  const {cwd,head} = mergedHistory(t);
  const args = {cwd,head,runNumber:73,index:emptyIndex};
  assert.throws(() => buildPlan({...args,config:{...commitCountConfig,versionOffset:7}}), /versionOffset.*git-commit-count/);
  assert.throws(() => buildPlan({...args,config:{...commitCountConfig,versionOffset:null}}), /versionOffset.*git-commit-count/);
  assert.equal(buildPlan({...args,config:{...commitCountConfig,versionOffset:0}}).version,'0.1.5');
  assert.equal(buildPlan({...args,config:commitCountConfig}).version,'0.1.5');
});

test('unknown versionSource values fail closed', t => {
  const {cwd,head} = mergedHistory(t);
  const args = {cwd,head,runNumber:73,index:emptyIndex};
  for (const versionSource of ['first-parent', null]) {
    assert.throws(() => buildPlan({...args,config:{...config,versionSource}}), /Invalid release versionSource/);
  }
});

test('git-commit-count rejects a shallow checkout of the exact source', t => {
  const {cwd,git,head} = mergedHistory(t);
  const shallow = join(cwd,'shallow');
  git('clone','-q','--no-local','--depth','1','.',shallow);
  assert.equal(execFileSync('git',['rev-parse','--is-shallow-repository','HEAD'],{cwd:shallow,encoding:'utf8'}).trim(),`true\n${head}`);
  assert.throws(() => buildPlan({cwd:shallow,config:commitCountConfig,head,index:emptyIndex}), /full checkout of the exact source/);
});

test('git-commit-count rejects a checkout that has moved past the requested source', t => {
  const h = mergedHistory(t);
  h.commit('apps/windows/a','new tip');
  assert.throws(() => buildPlan({cwd:h.cwd,config:commitCountConfig,head:h.head,index:emptyIndex}), /full checkout of the exact source/);
});

test('publish recomputes the commit-count plan before preparing artifacts', t => {
  const {cwd,head} = mergedHistory(t);
  const command = fileURLToPath(new URL('../actions/release-v1/main.mjs',import.meta.url));
  const output = join(cwd,'github-output');
  const preload = join(cwd,'fake-gh.mjs');
  mkdirSync(join(cwd,'.github'));
  mkdirSync(join(cwd,'scripts'));
  mkdirSync(join(cwd,'artifacts/android'),{recursive:true});
  writeFileSync(join(cwd,'.github/release.json'),JSON.stringify({...commitCountConfig,platforms:{android:config.platforms.android}}));
  writeFileSync(join(cwd,'scripts/check.sh'),'echo verified-fixture\n');
  writeFileSync(join(cwd,'scripts/prepare.mjs'),"console.error(JSON.stringify(process.argv.slice(4))); process.exit(42);\n");
  // Intercept only the remote boundary; no test can invoke the real GitHub CLI.
  writeFileSync(preload, `
    import children from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const real = children.execFileSync;
    children.execFileSync = (file,args,options) => {
      if (file !== 'gh') return real(file,args,options);
      if (args[4] === 'GET' && args[5] === 'repos/${repository}/releases/latest') {
        throw Object.assign(new Error('No Latest'),{stderr:'gh: Not Found (HTTP 404)'});
      }
      if (args[4] === 'GET' && args[5] === 'repos/${repository}') return Buffer.from('{"default_branch":"main"}');
      throw new Error('Unexpected GitHub request');
    };
    syncBuiltinESMExports();
  `);
  const run = (mode,extra = {}) => {
    const result = spawnSync(process.execPath,['--import',pathToFileURL(preload).href,command],{cwd,encoding:'utf8',env:{...process.env,
      GITHUB_EVENT_NAME:'push', GITHUB_REPOSITORY:repository, GITHUB_SHA:head, GITHUB_RUN_NUMBER:'73',
      GITHUB_OUTPUT:output, RELEASE_CONFIG:'.github/release.json', RELEASE_MODE:mode, ...extra,
    }});
    assert.ifError(result.error);
    return result;
  };
  const verified = run('plan',{GITHUB_EVENT_NAME:'pull_request',GITHUB_SHA:'',GITHUB_RUN_NUMBER:'',GITHUB_OUTPUT:''});
  assert.equal(verified.status,0,verified.stderr);
  assert.match(verified.stdout,/^verified-fixture\s*$/);
  const planned = run('plan');
  assert.equal(planned.status,0,planned.stderr);
  const plan = JSON.parse(readFileSync(output,'utf8').match(/^plan=(.*)$/m)[1]);
  assert.equal(plan.version,'0.1.5');
  const publish = plan => run('publish',{
    GITHUB_RUN_NUMBER:'91', RELEASE_PLAN:JSON.stringify(plan), RELEASE_ARTIFACTS:realpathSync(join(cwd,'artifacts')),
  });
  const rejected = publish({...plan,version:'0.1.91',tag:'v0.1.91'});
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr,/Invalid or empty publication plan/);
  const accepted = publish(plan);
  assert.notEqual(accepted.status,0);
  assert.match(accepted.stderr,/status: 42/);
  assert.ok(accepted.stderr.includes(JSON.stringify([plan.version,head,plan.tag])),accepted.stderr);
});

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
