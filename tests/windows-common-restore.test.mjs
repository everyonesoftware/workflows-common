import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n');
test('only the trusted Windows job opts into scoped package credentials', () => {
  const release = read('.github/workflows/release-v1.yml');
  assert.match(release, /uses: \$\/\.github\/workflows\/build-windows-v1\.yml\s+permissions:\s+contents: read\s+packages: read/);
  assert.match(release, /windows-common-projects: \$\{\{ inputs\.windows-common-projects \}\}/);
  const windows = read('.github/workflows/build-windows-v1.yml');
  const validation = read('.github/workflows/validate.yml');
  assert.match(validation, /uses: \$\/\.github\/workflows\/build-windows-v1\.yml\s+permissions:\s+contents: read\s+packages: read/);
  assert.match(windows, /Require a trusted ref[^\n]*\s+if:[^\n]*windows-common-projects/);
  assert.match(windows, /uses: \$\/actions\/restore-windows-common-v1\s+if: inputs\.windows-common-projects != ''\s+with:\s+projects: [^\n]+\s+token: \$\{\{ github\.token \}\}/);
});

test('mapped restore uses a fresh cache and never persists the token', () => {
  const fixture = fileURLToPath(new URL('tests/windows-common-restore.fixture.ps1', root));
  const script = fileURLToPath(new URL('actions/restore-windows-common-v1/restore.ps1', root));
  const result = spawnSync('pwsh', ['-NoProfile', '-File', fixture, script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? `${result.stdout}\n${result.stderr}`);
});
