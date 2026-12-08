import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { discoverIndex, publish } from '../actions/release-v1/publish.mjs';
const repository = 'EveryoneSoftware/Test';
const sourceSha = 'a'.repeat(40);
const tag = 'v1.2.3';
const indexName = 'release-index.json';
const root = `repos/${repository}`;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const route404 = () => { throw Object.assign(new Error('Not found'), { status: 404 }); };
const link = (tag, name) => `https://github.com/${repository}/releases/download/${tag}/${name}`;
const release = (tag, id) => ({ id, tag_name: tag, draft: false, prerelease: false });
const asset = (tag, name, id, bytes) => ({
  id, name, size: bytes.length, state: 'uploaded', digest: `sha256:${hash(bytes)}`,
  browser_download_url: link(tag, name),
});

function discovery({ legacy = false, none = false, mutate = () => {} } = {}) {
  const oldTag = 'v1.0.0', oldSha = 'b'.repeat(40);
  const platforms = { android: { version: '1.0.0', tag: oldTag, sourceSha: oldSha,
    download: 'app.apk', checksum: 'app.apk.sha256' } };
  const index = Buffer.from(JSON.stringify({ schema: 1, tag, sourceSha, platforms }));
  const apk = Buffer.from('signed apk');
  const checksum = Buffer.from(`${hash(apk)}  app.apk\n`);
  const responses = new Map([
    [root, { default_branch: 'main' }],
    [`${root}/releases/latest`, none ? null : release(tag, 5)],
    [`${root}/releases/5/assets?per_page=100&page=1`, legacy ? [] : [asset(tag, indexName, 11, index)]],
    [`${root}/releases/assets/11`, index],
    [`${root}/git/ref/tags/${tag}`, { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: sourceSha } }],
    [`${root}/releases/tags/${oldTag}`, release(oldTag, 4)],
    [`${root}/git/ref/tags/${oldTag}`, { ref: `refs/tags/${oldTag}`, object: { type: 'commit', sha: oldSha } }],
    [`${root}/releases/4/assets?per_page=100&page=1`, [asset(oldTag, 'app.apk', 12, apk), asset(oldTag, 'app.apk.sha256', 13, checksum)]],
    [`${root}/releases/assets/13`, checksum],
  ]);
  mutate(responses);
  const transport = ({ endpoint, method }) => {
    assert.equal(method, 'GET');
    assert.ok(responses.has(endpoint), endpoint);
    return responses.get(endpoint) ?? route404();
  };
  return { platforms, transport };
}

test('discovers Latest index and validates a platform retained at its original tag', () => {
  const { platforms, transport } = discovery();
  assert.deepEqual(discoverIndex({ repository, transport }), { releaseId: 5, platforms });
});

test('returns Latest ID when legacy, and null only when there is no Latest', () => {
  assert.deepEqual(discoverIndex({ repository, ...discovery({ legacy: true }) }), { releaseId: 5, platforms: {} });
  assert.deepEqual(discoverIndex({ repository, ...discovery({ none: true }) }), { releaseId: null, platforms: {} });
});

for (const [name, mutate, error] of [
  ['index byte mismatch', m => m.set(`${root}/releases/assets/11`, Buffer.from('broken')), /byte mismatch/],
  ['wrong historical tag source', m => m.get(`${root}/git/ref/tags/v1.0.0`).object.sha = sourceSha, /tag source/],
  ['noncanonical asset URL', m => m.get(`${root}/releases/4/assets?per_page=100&page=1`)[0].browser_download_url += '?other', /asset metadata/],
  ['missing download digest', m => delete m.get(`${root}/releases/4/assets?per_page=100&page=1`)[0].digest, /asset metadata/],
  ['mismatched platform checksum', m => {
    const bad = Buffer.from(`${'f'.repeat(64)}  app.apk\n`);
    m.set(`${root}/releases/assets/13`, bad);
    m.get(`${root}/releases/4/assets?per_page=100&page=1`)[1].digest = `sha256:${hash(bad)}`;
  }, /checksum mismatch/],
  ['duplicate JSON keys', m => {
    const bytes = Buffer.from(String(m.get(`${root}/releases/assets/11`)).replace('"schema":1', '"schema":1,"schem\\u0061":1'));
    m.set(`${root}/releases/assets/11`, bytes);
    m.set(`${root}/releases/5/assets?per_page=100&page=1`, [asset(tag, indexName, 11, bytes)]);
  }, /duplicate key/],
]) {
  test(`does not fall back to legacy on ${name}`, () => {
    assert.throws(() => discoverIndex({ repository, ...discovery({ mutate }) }), error);
  });
}

function publication(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'shared-publish-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tag = options.tv ? 'v0.1.10' : 'v1.2.3';
  const name = 'setup.exe', bytes = Buffer.from('installer bytes');
  const path = join(dir, name);
  writeFileSync(path, bytes);
  const platforms = { windows: { version: '1.2.3', sourceSha, tag, download: name } };
  const files = [path], historical = new Map();

  const oldRelease = release(options.tv ? 'v0.1.8' : 'v1.2.2', 7);
  if (options.tv) {
    files.length = 0;
    const oldSha = 'b'.repeat(40);
    const android = { version: '0.1.7', tag: 'v0.1.7-android', sourceSha: oldSha, download: 'phone.apk', checksum: 'phone.apk.sha256' };
    const windows = { version: '0.1.8', tag: oldRelease.tag_name, sourceSha: oldSha, download: name };
    Object.assign(platforms, { android, windows });
    for (const [{ tag, download }, releaseId, assetId, sidecar, sidecarBytes] of [
      [android, 6, 31, android.checksum, Buffer.from(`${hash(Buffer.from(android.download))}  ${android.download}\n`)],
      [windows, 7, 33, indexName, Buffer.from(JSON.stringify({ schema: 1, tag: windows.tag, sourceSha: oldSha, platforms }))],
    ]) {
      historical.set(`${root}/releases/tags/${tag}`, release(tag, releaseId));
      historical.set(`${root}/git/ref/tags/${tag}`, { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: oldSha } });
      historical.set(`${root}/releases/${releaseId}/assets?per_page=100&page=1`, [
        asset(tag, download, assetId, Buffer.from(download)), asset(tag, sidecar, assetId + 1, sidecarBytes),
      ]);
      historical.set(`${root}/releases/assets/${assetId + 1}`, sidecarBytes);
    }
    const stage = (assetName, payload) => {
      writeFileSync(join(dir, assetName), payload);
      files.push(join(dir, assetName));
    };
    for (const [id, download] of [['android-tv', 'tv.apk'], ...(options.tv === 'combined' ? [['android', 'phone.apk']] : [])]) {
      const apk = Buffer.from(`signed fixture ${id}`), checksum = `${download}.sha256`;
      stage(download, apk);
      stage(checksum, `${hash(apk)}  ${download}\n`);
      stage(`build.${id}.json`, JSON.stringify({ sourceSha, tag }));
      platforms[id] = { version: '0.1.10', sourceSha, tag, download, checksum };
    }
  }
  const title = 'Release title', body = `Download: ${link(tag, options.tv ? 'tv.apk' : name)}\n`;
  const current = { ...release(tag, 8), draft: true, name: title, body, target_commitish: sourceSha,
    html_url: `https://github.com/${repository}/releases/tag/${tag}` };
  const assets = new Map(), downloads = new Set(), events = [];
  let created = !!options.resume, promoted = false;
  if (options.resume) assets.set(name, { id: 21, bytes });
  const transport = ({ endpoint, method, binary, output, input, contentType }) => {
    assert.ok(!input || input !== '-');
    if (historical.has(endpoint)) {
      assert.equal(method, 'GET');
      return historical.get(endpoint);
    }
    if (method === 'POST' || method === 'PATCH') events.push(method + ' ' + endpoint);
    if (endpoint === 'graphql') {
      assert.equal(method, 'POST');
      assert.equal(JSON.parse(readFileSync(input)).variables.tag, tag);
      return { data: { repository: { release: created ? { databaseId: 8, isDraft: !promoted } : null } } };
    }
    if (endpoint === root) return { default_branch: 'main' };
    if (endpoint === `${root}/releases/latest`) {
      return promoted ? { ...current } : options.stale || (options.lateStale && assets.size === 2) ? release('v-other', 6) : oldRelease;
    }
    if (endpoint === `${root}/branches/main`) return { name: 'main', commit: { sha: options.moved && assets.size === 2 ? 'd'.repeat(40) : sourceSha } };
    if (endpoint === `${root}/releases/7/assets?per_page=100&page=1`) {
      if (options.baselineEdited && assets.size === 2) return [asset(oldRelease.tag_name, indexName, 200, Buffer.from('malformed'))];
      return [];
    }
    if (endpoint === `${root}/releases/assets/200`) return Buffer.from('malformed');
    if (endpoint === `${root}/releases/tags/${tag}`) return promoted ? { ...current } : route404();
    if (endpoint === `${root}/git/ref/tags/${tag}`) {
      if (!promoted && !options.wrongTag) return route404();
      return { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: options.wrongTag ? 'd'.repeat(40) : sourceSha } };
    }
    if (endpoint === `${root}/releases` && method === 'POST') {
      assert.equal(created, false);
      assert.equal(contentType, 'application/json');
      assert.deepEqual(JSON.parse(readFileSync(input)), { tag_name: tag, target_commitish: sourceSha,
        name: title, body, draft: true, prerelease: false, make_latest: 'false' });
      created = true;
      return { id: 8 };
    }
    if (endpoint === `${root}/releases/8`) {
      if (method === 'PATCH') {
        assert.equal(assets.size, files.length + 1);
        assert.deepEqual([...downloads].sort(), [...assets.values()].map(a => a.id).sort());
        assert.deepEqual(JSON.parse(readFileSync(input)), { draft: false, prerelease: false, make_latest: 'true' });
        current.draft = false;
        promoted = true;
      }
      return { ...current };
    }
    if (endpoint.startsWith(`https://uploads.github.com/${root}/releases/8/assets?name=`)) {
      assert.equal(contentType, 'application/octet-stream');
      const name = new URL(endpoint).searchParams.get('name');
      assert.equal(basename(input), name);
      assert.equal(assets.has(name), false);
      const id = 21 + assets.size;
      const bytes = readFileSync(input);
      assets.set(name, { id, bytes });
      return { name, id };
    }
    if (endpoint === `${root}/releases/8/assets?per_page=100&page=1`) {
      return [...assets].map(([name, { id, bytes }]) => asset(tag, name, id, bytes));
    }
    for (const [name, { id, bytes }] of assets) {
      if (endpoint !== `${root}/releases/assets/${id}`) continue;
      assert.equal(binary, true);
      downloads.add(id);
      const result = options.corrupt && name === indexName ? Buffer.alloc(bytes.length) : bytes;
      if (!output) return result;
      writeFileSync(output, result);
      return undefined;
    }
    assert.fail(`Unexpected request: ${method} ${endpoint}`);
  };
  const args = { repository, tag, sourceSha, title, body, files, platforms,
    baselineReleaseId: 7, branch: 'main', transport };
  return { args, assets, events, promoted: () => promoted };
}

test('stages and verifies draft assets by ID before promotion, then verifies public retry without writes', t => {
  const { args, assets, events, promoted } = publication(t);
  assert.equal(publish(args)?.releaseId, 8);
  assert.equal(promoted(), true);
  assert.deepEqual(JSON.parse(assets.get(indexName).bytes), { schema: 1, tag, sourceSha, platforms: args.platforms });
  events.length = 0;
  assert.equal(publish(args)?.releaseId, 8);
  assert.deepEqual(events, []);
});

for (const tv of ['only', 'combined']) {
  test(`promotes a full ${tv === 'only' ? 'TV-only' : 'combined phone and TV'} release with a verified index`, t => {
    const { args, assets, promoted } = publication(t, { tv });
    const result = publish(args);
    assert.equal(promoted(), true);
    assert.equal(result.tag, 'v0.1.10');
    assert.equal(result.platforms.windows.tag, 'v0.1.8');
    assert.equal(result.platforms.android.tag, tv === 'only' ? 'v0.1.7-android' : result.tag);
    assert.equal(result.platforms['android-tv'].tag, result.tag);
    assert.deepEqual([...assets.keys()], [
      'tv.apk', 'tv.apk.sha256', 'build.android-tv.json',
      ...(tv === 'combined' ? ['phone.apk', 'phone.apk.sha256', 'build.android.json'] : []), indexName,
    ]);
    assert.deepEqual(discoverIndex(args), { releaseId: 8, platforms: args.platforms });
  });
}

test('resumes a matching pending-tag draft without overwriting the existing asset', t => {
  const { args, events } = publication(t, { resume: true });
  assert.equal(publish(args)?.releaseId, 8);
  assert.equal(events.filter(event => event.startsWith('POST https://uploads.github.com')).length, 1);
  assert.ok(events.some(event => event.endsWith(`name=${indexName}`)));
});

for (const [name, options, error, noDraft] of [
  ['stale baseline', { stale: true }, /baseline/i, true],
  ['Latest changes during staging', { lateStale: true }, /baseline/i, false],
  ['an index is added to the same baseline release during staging', { baselineEdited: true }, /index JSON/i, false],
  ['wrong existing tag', { wrongTag: true }, /tag source/i, true],
  ['corrupted index readback', { corrupt: true }, /byte mismatch/i, false],
  ['advanced branch head', { moved: true }, /branch head/i, false],
]) {
  test(`does not promote on ${name}`, t => {
    const { args, events, promoted } = publication(t, options);
    assert.throws(() => publish(args), error);
    assert.equal(promoted(), false);
    if (noDraft) assert.ok(!events.includes(`POST ${root}/releases`));
  });
}
