import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, Script } from 'node:vm';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const release = source('.github/workflows/release-v1.yml');
const windows = source('.github/workflows/build-windows-v1.yml');
const action = source('actions/release-v1/action.yml');
const step = (workflow, name) => workflow.split(`      - name: ${name}\n`)[1]?.split('\n      - ')[0];
const blockRun = (workflow, name) => {
  const run = step(workflow, name)?.split('\n        run: |\n')[1]?.replace(/^ {10}/gm, '');
  assert.ok(run, `missing script: ${name}`);
  return run;
};

test('publication needs a successful plan and every selected build, and never runs on cancellation', () => {
  const condition = release.match(/^  publish:\n    needs: \[plan, android, android-tv, windows\]\n(?:    #[^\n]*\n)*    if: >-\n((?:      [^\n]*\n)+)/m)?.[1].trim();
  assert.ok(condition);
  // Restricted to the shared operator subset here, with Actions outputs as strings.
  assert.match(condition, /!cancelled\(\)/);
  const evaluate = new Script(condition);
  const context = createContext({});
  const results = ['skipped', 'success', 'failure', 'cancelled'];
  const selections = ['false', 'true', '', 'invalid'];
  for (const plan of results) for (const android of results) for (const tv of results) for (const windows of results) {
    for (const a of selections) for (const t of selections) for (const w of selections) for (const cancelled of [false, true]) {
      const needs = { plan: { result: plan, outputs: { android: a, 'android-tv': t, windows: w } },
        android: { result: android }, 'android-tv': { result: tv }, windows: { result: windows } };
      const expected = !cancelled && plan === 'success' && [a,t,w].includes('true') &&
        [a,t,w].every((selected, i) => ({ true: 'success', false: 'skipped' })[selected] === [android,tv,windows][i]);
      Object.assign(context,{ needs, cancelled: () => cancelled, github: { event_name: 'push' } });
      assert.equal(evaluate.runInContext(context), expected, JSON.stringify({ needs, cancelled }));
    }
  }
  Object.assign(context,{ needs: { plan: { result: 'success', outputs: { android: 'true', 'android-tv': 'true', windows: 'true' } },
    android: { result: 'success' }, 'android-tv': { result: 'success' }, windows: { result: 'success' } },
    cancelled: () => false, github: { event_name: 'pull_request' } });
  assert.equal(evaluate.runInContext(context), false);
});

test('delegates selected builds and restores the exact artifact names into separate directories', () => {
  assert.match(release, /^concurrency:\n  group: .*'pull_request'.*'native-release-v1-pr-\{0\}', github\.run_id.*'native-release-v1-\{0\}', github\.repository.*\n  queue: max\n  cancel-in-progress: false/m);
  assert.match(release, /    concurrency:\n      group: native-release-v1-writer-\$\{\{ github\.repository \}\}\n      queue: max\n      cancel-in-progress: false/);
  for (const [platform,label,build] of [['android','Android','android'], ['android-tv','Android TV','android'], ['windows','Windows','windows']]) {
    const job = release.split(`\n  ${platform}:\n`)[1]?.split(/\n  [\w-]+:/)[0];
    const download = step(release, `Download ${label} build`);
    const artifact = `release-${platform}-\${{ github.sha }}`;
    assert.ok(job?.includes(`uses: $/.github/workflows/build-${build}-v1.yml`));
    assert.ok(job.includes("github.event_name != 'pull_request'"));
    assert.ok(job.includes(`needs.plan.outputs.${platform} == 'true'`));
    assert.ok(job.includes(`artifact-name: ${artifact}`));
    assert.ok(job.includes(`build-script: \${{ needs.plan.outputs.${platform}-script }}`));
    assert.ok(job.includes(`artifact-path: \${{ needs.plan.outputs.${platform}-path }}`));
    assert.ok(download?.includes(`if: needs.plan.outputs.${platform} == 'true'`));
    assert.ok(download?.includes(`name: ${artifact}`));
    assert.ok(download.includes(`path: \${{ steps.artifacts.outputs.directory }}/${platform}`));
    assert.ok(download.includes('uses: $/actions/restore-native-artifact-v1'));
  }
  for (const key of ['android-tv','android-tv-script','android-tv-path']) {
    assert.ok(release.includes(`${key}: \${{ steps.release.outputs.${key} }}`));
    assert.match(action,new RegExp(`  ${key}:\\n    description: [^\\n]+\\n    value: \\$\\{\\{ steps\\.release\\.outputs\\.${key} \\}\\}`));
  }
  for (const secret of ['keystore-base64','keystore-password','key-alias','key-password']) {
    assert.ok(release.split('\n  android-tv:\n')[1]?.split(/\n  [\w-]+:/)[0].includes(`${secret}: \${{ secrets.${secret} }}`));
  }
  assert.match(step(release,'Install Android verification tools'),/if: needs\.plan\.outputs\.android == 'true' \|\| needs\.plan\.outputs\.android-tv == 'true'/);
  const restore = source('actions/restore-native-artifact-v1/action.yml');
  assert.match(restore, /name: \$\{\{ inputs.name \}\}\n\s+path: \$\{\{ inputs.path \}\}\n\s+digest-mismatch: error/);
  assert.doesNotMatch(restore, /run-id:|github-token:|pattern:/);
  assert.match(release, /evidence-path: \$\{\{ needs\.plan\.outputs\.windows-evidence \}\}\n      read-publications: true/);
  assert.match(release, /windows-evidence: \$\{\{ steps\.release\.outputs\.windows-evidence \}\}/);
  assert.match(action, /windows-evidence:[\s\S]*?value: \$\{\{ steps\.release\.outputs\.windows-evidence \}\}/);
  assert.equal((release.match(/^      contents: write$/gm) ?? []).length, 1);
  assert.match(release, /^  publish:\n[\s\S]*?^      contents: write$/m);
  assert.match(step(release, 'Verify source and plan native releases'), /GH_TOKEN: \$\{\{ github\.event_name != 'pull_request' && github\.token \|\| '' \}\}/);
});

test('temporary native release artifacts expire after one day unless the caller overrides retention', () => {
  const retain = source('actions/retain-native-artifact-v1/action.yml');
  assert.match(retain, /^  retention-days:\n    description: [^\n]+\n    default: '1'$/m);
  assert.match(retain, /^        retention-days: \$\{\{ inputs\.retention-days \}\}$/m);
  for (const workflow of [release, windows, source('.github/workflows/build-android-v1.yml')]) {
    assert.match(workflow, /^      artifact-retention-days:\n        description: [^\n]+\n        type: number\n        default: 1$/m);
  }
  assert.equal((release.match(/^      artifact-retention-days: \$\{\{ inputs\.artifact-retention-days \}\}$/gm) ?? []).length, 3);
  for (const build of [windows, source('.github/workflows/build-android-v1.yml')]) {
    assert.match(build.split('uses: $/actions/retain-native-artifact-v1')[1], /^          retention-days: \$\{\{ inputs\.artifact-retention-days \}\}$/m);
  }
  assert.match(step(windows, 'Retain Windows diagnostics'), /retention-days: 3$/m);
  assert.match(step(windows, 'Retain Windows diagnostics'), /if: failure\(\) && /);
});

test('plan and publish check out full history at the event SHA', () => {
  for (const mode of ['plan','publish']) {
    const job = release.split(`\n  ${mode}:\n`)[1]?.split(/\n  \w+:/)[0];
    assert.match(job,/uses: actions\/checkout@[^\n]+\n        with:\n          ref: \$\{\{ github\.sha \}\}\n          fetch-depth: 0\n/);
    assert.match(job,new RegExp(`uses: \\$/actions/release-v1\\n        with:\\n          mode: ${mode}\\n`));
  }
});

test('the composite dispatches via environment only and preserves literal values', t => {
  const workspace = mkdtempSync(join(tmpdir(), 'release-composite-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const keys = ['MODE', 'CONFIG', 'PLAN', 'ARTIFACTS'];
  for (const key of keys) assert.match(action, new RegExp(`RELEASE_${key}: \\$\\{\\{ inputs\\.${key.toLowerCase()} \\}\\}`));
  const command = action.match(/^      run: (.+)$/m)?.[1];
  assert.ok(command);
  const actionPath = join(workspace, 'path with spaces');
  mkdirSync(actionPath);
  const environment = { RELEASE_MODE: 'publish', RELEASE_CONFIG: '.github/custom.json', RELEASE_PLAN: '{"literal":"$()"}', RELEASE_ARTIFACTS: '/path with spaces/build' };
  writeFileSync(join(actionPath, 'main.mjs'), `console.log(JSON.stringify({ args: process.argv.slice(2), env: Object.fromEntries(${JSON.stringify(keys)}.map(key => ['RELEASE_'+key, process.env['RELEASE_'+key]])) }));`);
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', command], { encoding: 'utf8', env: { ...process.env, ...environment, GITHUB_ACTION_PATH: actionPath } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { args: [], env: environment });
});

test('the release plan guard rejects a case-alias branch and tags', () => {
  const script = blockRun(release, 'Require the exact default-branch ref');
  for (const [branch, ref, status] of [['main', 'refs/heads/main', 0], ['main', 'refs/heads/Main', 1], ['main', 'refs/tags/main', 1], ['', 'refs/heads/', 1]]) {
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], { encoding: 'utf8', env: { ...process.env, DEFAULT_BRANCH: branch, GITHUB_REF: ref } });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
  }
});

test('Windows diagnostics are independent of the build result and require a safe separate directory', t => {
  const script = blockRun(windows, 'Validate diagnostic directory even after a failed build');
  const validation = step(windows, 'Validate diagnostic directory even after a failed build');
  const upload = step(windows, 'Retain Windows diagnostics');
  assert.match(validation, /if: always\(\)/);
  assert.match(upload, /if: failure\(\).*steps\.evidence\.outputs\.available == 'true'/);
  assert.match(upload, /name: \$\{\{ inputs\.artifact-name \}\}-evidence/);
  assert.match(step(windows, 'Run caller build'), /if: '!inputs\.read-publications'/);
  assert.match(step(windows, 'Run trusted caller build with read-only publication access'), /if: inputs\.read-publications[\s\S]+GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.equal((windows.match(/GH_TOKEN:/g) ?? []).length, 1);

  const workspace = mkdtempSync(join(tmpdir(), 'release-evidence-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const output = join(workspace, 'output');
  const run = path => {
    writeFileSync(output, '');
    const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'\n${script}`], {
      encoding: 'utf8', env: { ...process.env, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: output,
        RELEASE_EVIDENCE_DIR: path, RELEASE_ARTIFACT_DIR: 'dist/windows' },
    });
    assert.ifError(result.error);
    return { ...result, output: readFileSync(output, 'utf8').trim() };
  };
  for (const path of ['dist', 'DIST/Windows/smoke', 'diagnostics/../smoke', 'diagnostics/COM9.log']) assert.equal(run(path).status, 1, path);
  assert.equal(run('diagnostics').output, '');
  const dir = join(workspace, 'diagnostics');
  mkdirSync(dir);
  writeFileSync(join(dir, 'smoke.txt'), 'fixture');
  const validated = run('diagnostics');
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(validated.output, 'available=true');
  const linked = join(workspace, 'linked');
  symlinkSync(dir, linked, 'junction');
  assert.equal(run('linked').status, 1);
  symlinkSync(linked, join(dir, 'nested'), 'junction');
  assert.equal(run('diagnostics').status, 1);
});

test('Windows build token gate only accepts trusted default-branch events', () => {
  const script = blockRun(windows, 'Require a trusted ref for reading publications');
  const base = { ...process.env, DEFAULT_BRANCH: 'main', REPOSITORY_FORK: 'false', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' };
  for (const [env, status] of [
    [{}, 0], [{ GITHUB_EVENT_NAME: 'workflow_dispatch' }, 0],
    [{ GITHUB_EVENT_NAME: 'pull_request' }, 1], [{ REPOSITORY_FORK: 'true' }, 1],
    [{ REPOSITORY_FORK: 'null' }, 1], [{ GITHUB_REF: 'refs/heads/Main' }, 1], [{ GITHUB_REF: 'refs/tags/main' }, 1],
  ]) {
    const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'\n${script}`], {
      encoding: 'utf8', env: { ...base, ...env },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
  }
});
