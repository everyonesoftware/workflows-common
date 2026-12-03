import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const indexName = 'release-index.json';
const maxIndex = 64 * 1024;
const maxChecksum = 64 * 1024;
const sha = /^[0-9a-f]{40}$/u;
const digest = /^sha256:[0-9a-f]{64}$/u;
const tagName = /^(?!.*\.\.)(?!.*(?:\.lock|\.)$)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const platformId = /^[a-z][a-z0-9-]{0,47}$/u;
const version = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function workspace(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'shared-release-'));
  try { return fn(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

// A conservative subset of filenames GitHub preserves unmodified on upload.
export function isAssetFilename(name) {
  return matches(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9_-])?$/u, name);
}

export function assetDownloadUrl(repository, tag, name) {
  validateRepository(repository);
  requireThat(matches(tagName, tag) && isAssetFilename(name), 'Invalid asset link identity');
  return `https://github.com/${repository}/releases/download/${tag}/${name}`;
}

function validateRepository(repository) {
  requireThat(matches(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/u, repository) &&
    !/\/\.{1,2}$/u.test(repository), 'Invalid GitHub repository');
}

function validatePlatforms(platforms) {
  requireThat(plain(platforms) && Object.keys(platforms).length > 0 && Object.keys(platforms).length <= 64,
    'Invalid release-index platforms');
  const entries = Object.entries(platforms).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
  return Object.fromEntries(entries.map(([id, p]) => {
    requireThat(matches(platformId, id) && plain(p) &&
      Object.keys(p).every(k => ['version', 'sourceSha', 'tag', 'download', 'checksum'].includes(k)) &&
      matches(version, p.version) && matches(sha, p.sourceSha) && matches(tagName, p.tag) &&
      isAssetFilename(p.download) && p.download !== indexName &&
      (!Object.hasOwn(p, 'checksum') || (isAssetFilename(p.checksum) && p.checksum !== p.download && p.checksum !== indexName)),
    'Invalid release-index platform record');
    return [id, { version: p.version, sourceSha: p.sourceSha, tag: p.tag, download: p.download,
      ...(Object.hasOwn(p, 'checksum') ? { checksum: p.checksum } : {}) }];
  }));
}

// JSON.parse accepts duplicate keys. Scan only after it has validated the grammar,
// decoding key escapes before comparison, then enforce the schema separately.
function parseIndex(bytes) {
  let text, value;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch { throw new Error('Invalid release-index JSON'); }
  const scopes = [];
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gu)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (/^\s*:/u.test(text.slice(index + token.length))) {
      const keys = scopes.at(-1), key = JSON.parse(token);
      requireThat(!keys.has(key), 'Invalid release-index duplicate key');
      keys.add(key);
    }
  }
  requireThat(plain(value) && Object.keys(value).length === 4 && value.schema === 1 &&
    matches(tagName, value.tag) && matches(sha, value.sourceSha), 'Invalid release-index schema');
  return { ...value, platforms: validatePlatforms(value.platforms) };
}

// Transport requests contain only fixed endpoints or validated path components.
// Never echo gh error bodies (which may include user-controlled release text).
function ghTransport({ endpoint, method, input, contentType, binary, output }) {
  const args = ['api', '--hostname', 'github.com', '--method', method, endpoint,
    '-H', `Accept: ${binary ? 'application/octet-stream' : 'application/vnd.github+json'}`];
  if (input) args.push('-H', `Content-Type: ${contentType}`, '--input', input);
  const fd = output ? openSync(output, 'wx', 0o600) : undefined;
  let result;
  try {
    result = execFileSync('gh', args, {
      stdio: ['ignore', fd ?? 'pipe', 'pipe'], timeout: 5 * 60 * 1000,
      maxBuffer: binary ? maxIndex + 1024 : 16 * 1024 * 1024,
    });
  } catch (error) {
    const status = /^gh: [^\r\n]* \(HTTP (\d{3})\)\r?$/mu.exec(String(error.stderr))?.[1];
    throw Object.assign(new Error(`GitHub ${method} failed${status ? ` (HTTP ${status})` : ''}`), { status: Number(status) });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (output) return undefined;
  if (binary) return result;
  try { return JSON.parse(result); }
  catch { throw new Error(`Invalid GitHub ${method} response`); }
}

function optional404(fn) {
  try { return fn(); }
  catch (error) { if (error.status === 404) return null; throw error; }
}

function github(repository, transport) {
  validateRepository(repository);
  requireThat(typeof transport === 'function', 'Invalid publication transport');
  const root = `repos/${repository}`;
  const get = (path = '', extra = {}) => transport({ endpoint: root + (path ? '/' + path : ''), method: 'GET', ...extra });
  return { get, root, transport, repository };
}

function publicRelease(release, tag, id = release?.id) {
  requireThat(positiveId(id) && release?.id === id && matches(tagName, release.tag_name) &&
    (tag === undefined || release.tag_name === tag) && release.draft === false && release.prerelease === false,
  'Invalid stable public release identity');
  return release;
}

function latest(api) {
  const release = optional404(() => api.get('releases/latest'));
  if (release !== null) return publicRelease(release);
  // An inaccessible repository can also return 404. Do not equate it with first publication.
  requireThat(typeof api.get()?.default_branch === 'string', 'Could not verify repository for missing Latest');
  return null;
}

function checkTag(api, tag, sourceSha, { allowMissing = false } = {}) {
  const ref = optional404(() => api.get(`git/ref/tags/${tag}`));
  if (ref === null && allowMissing) return;
  requireThat(ref?.ref === `refs/tags/${tag}`, 'Release tag source reference mismatch');
  let object = ref.object;
  const seen = new Set();
  while (object?.type === 'tag') {
    requireThat(matches(sha, object.sha) && seen.size < 16 && !seen.has(object.sha), 'Invalid annotated release tag chain');
    seen.add(object.sha);
    const annotated = api.get(`git/tags/${object.sha}`);
    requireThat(annotated?.sha === object.sha, 'Annotated release tag readback mismatch');
    object = annotated.object;
  }
  requireThat(object?.type === 'commit' && object.sha === sourceSha, 'Release tag source mismatch');
}

function inventory(api, id) {
  const assets = new Map(), ids = new Set();
  for (let page = 1; page <= 11; page++) {
    const list = api.get(`releases/${id}/assets?per_page=100&page=${page}`);
    requireThat(Array.isArray(list) && list.length <= 100, 'Invalid release asset inventory');
    for (const asset of list) {
      requireThat(typeof asset?.name === 'string' && positiveId(asset.id) && !assets.has(asset.name) && !ids.has(asset.id),
        'Invalid release asset inventory identity');
      assets.set(asset.name, asset);
      ids.add(asset.id);
    }
    if (list.length < 100) return assets;
  }
  throw new Error('Release asset inventory exceeds verification limit');
}

function hasCanonicalUrl(api, tag, asset) {
  const expected = assetDownloadUrl(api.repository, tag, asset.name);
  const prefix = `https://github.com/${api.repository}/`;
  const url = asset.browser_download_url;
  return typeof url === 'string' && url.startsWith('https://github.com/') &&
    url.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() && url.slice(prefix.length) === expected.slice(prefix.length);
}

function publicAsset(api, tag, asset) {
  requireThat(asset?.state === 'uploaded' && Number.isSafeInteger(asset.size) && asset.size > 0 &&
    matches(digest, asset.digest) && hasCanonicalUrl(api, tag, asset), 'Invalid public release asset metadata or digest');
  return asset;
}

function readSmallAsset(api, asset, limit) {
  requireThat(asset.size <= limit, 'Release metadata asset exceeds byte limit');
  const bytes = api.get(`releases/assets/${asset.id}`, { binary: true });
  requireThat(Buffer.isBuffer(bytes) && bytes.length === asset.size && `sha256:${hash(bytes)}` === asset.digest,
    'Release metadata asset byte mismatch');
  return bytes;
}

function verifyChecksum(bytes, name, sha256) {
  requireThat(bytes.length <= maxChecksum, 'Release checksum exceeds byte limit');
  const lines = bytes.toString('utf8').trimEnd().split(/\r?\n/u);
  if (lines.length === 1 && lines[0].toLowerCase() === sha256) return;
  const entries = lines.map(line => /^([0-9a-f]{64}) [ *](.+)$/iu.exec(line));
  const matches = entries.filter(entry => entry?.[2] === name);
  requireThat(matches.length === 1 && matches[0][1].toLowerCase() === sha256, 'Release platform checksum mismatch');
}

function verifyPublicPlatforms(api, platforms, known = new Map()) {
  const releases = new Map(known);
  for (const record of Object.values(platforms)) {
    const { tag, sourceSha, download, checksum } = record;
    if (!releases.has(tag)) {
      const { id } = publicRelease(api.get(`releases/tags/${tag}`), tag);
      releases.set(tag, { assets: inventory(api, id) });
    }
    const release = releases.get(tag);
    if (release.sourceSha === undefined) {
      checkTag(api, tag, sourceSha);
      release.sourceSha = sourceSha;
    }
    requireThat(release.sourceSha === sourceSha, 'Platform release tag source mismatch');
    const asset = publicAsset(api, tag, release.assets.get(download));
    if (checksum) {
      const sidecar = publicAsset(api, tag, release.assets.get(checksum));
      verifyChecksum(readSmallAsset(api, sidecar, maxChecksum), download, asset.digest.slice(7));
    }
  }
}

function discover(api, release) {
  if (release === null) return { releaseId: null, platforms: {} };
  const { id: releaseId, tag_name: tag } = release;
  const assets = inventory(api, releaseId);
  if (!assets.has(indexName)) return { releaseId, platforms: {} };
  const index = parseIndex(readSmallAsset(api, publicAsset(api, tag, assets.get(indexName)), maxIndex));
  requireThat(index.tag === tag, 'Latest release-index tag mismatch');
  checkTag(api, tag, index.sourceSha);
  verifyPublicPlatforms(api, index.platforms, new Map([[tag, { assets, sourceSha: index.sourceSha }]]));
  return { releaseId, platforms: index.platforms };
}

/** Synchronous. The optional transport receives {endpoint, method, binary, ...}. */
export function discoverIndex({ repository, transport = ghTransport }) {
  const api = github(repository, transport);
  return discover(api, latest(api));
}

function fileDigest(path, limit = 2 * 1024 ** 3 - 1) {
  const fd = openSync(path, 'r');
  const hasher = createHash('sha256'), chunk = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  try {
    for (let n; (n = readSync(fd, chunk));) {
      size += n;
      requireThat(size <= limit, 'Release file exceeds byte limit');
      hasher.update(chunk.subarray(0, n));
    }
  } finally { closeSync(fd); }
  return { size, digest: `sha256:${hasher.digest('hex')}` };
}

function stage(dir, files, index) {
  requireThat(Array.isArray(files) && files.length > 0 && files.length < 1000, 'Invalid publication file list');
  const expected = new Map(), stageDir = join(dir, 'uploads');
  const lowerNames = new Set([indexName]);
  mkdirSync(stageDir);
  for (const input of files) {
    requireThat(typeof input === 'string' && isAbsolute(input), 'Publication requires absolute file paths');
    const name = basename(input);
    requireThat(isAssetFilename(name) && !lowerNames.has(name.toLowerCase()), 'Invalid or duplicate publication asset filename');
    lowerNames.add(name.toLowerCase());
    const stat = lstatSync(input);
    requireThat(stat.isFile() && stat.size > 0 && stat.size < 2 * 1024 ** 3, 'Invalid publication input file');
    const path = join(stageDir, name);
    copyFileSync(input, path, constants.COPYFILE_EXCL);
    const details = fileDigest(path);
    requireThat(details.size === stat.size, 'Publication input changed during staging');
    expected.set(name, { path, ...details });
  }
  const bytes = Buffer.from(JSON.stringify(index) + '\n');
  requireThat(bytes.length <= maxIndex, 'Release index exceeds byte limit');
  const path = join(stageDir, indexName);
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  expected.set(indexName, { path, bytes, size: bytes.length, digest: `sha256:${hash(bytes)}` });
  return expected;
}

function jsonRequest(api, dir, endpoint, method, payload) {
  const input = join(dir, 'request.json');
  writeFileSync(input, JSON.stringify(payload), { mode: 0o600 });
  return api.transport({ endpoint, method, input, contentType: 'application/json' });
}

function findDraft(api, dir, tag) {
  // An unpromoted tag may not exist; REST tag/list lookups need not show its draft.
  const [owner, name] = api.repository.split('/');
  const result = jsonRequest(api, dir, 'graphql', 'POST', {
    query: 'query PendingRelease($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){databaseId isDraft}}}',
    variables: { owner, name, tag },
  });
  const release = result?.data?.repository?.release;
  requireThat(!result?.errors?.length && release !== undefined, 'Could not look up pending release');
  if (release === null) return null;
  requireThat(positiveId(release.databaseId) && release.isDraft === true, 'Pending release lookup identity mismatch');
  return release.databaseId;
}

function verifyBranch(api, branch, sourceSha) {
  const ref = process.env.GITHUB_REF;
  const intended = branch ?? (ref?.startsWith('refs/heads/') ? ref.slice(11) : undefined);
  requireThat(typeof intended === 'string' && intended.length > 0 &&
    api.get()?.default_branch === intended, 'Publication must target the repository default branch');
  const head = api.get(`branches/${encodeURIComponent(intended)}`);
  requireThat(head?.name === intended && head.commit?.sha === sourceSha, 'Default branch head no longer matches publication source');
}

function verifyRelease(release, id, index, { title, body }, draft) {
  requireThat(positiveId(id) && release?.id === id && release.tag_name === index.tag && release.draft === draft &&
    release.prerelease === false && release.name === title && release.body === body &&
    (!draft || release.target_commitish === index.sourceSha), 'Release identity or description changed');
  return release;
}

function verifyInventory(api, id, tag, expected, { draft, complete = true, previous = new Map() }) {
  const live = inventory(api, id);
  requireThat(!complete || live.size === expected.size, 'Release is missing verified assets or has unexpected assets');
  for (const [name, asset] of live) {
    const entry = expected.get(name);
    requireThat(entry && asset.state === 'uploaded' && asset.size === entry.size &&
      (asset.digest === entry.digest || (draft && asset.digest == null)), 'Release asset metadata or digest conflict');
    if (!draft) publicAsset(api, tag, asset);
  }
  for (const [name, asset] of previous) {
    requireThat(live.get(name)?.id === asset.id, 'Release asset ID changed');
  }
  return live;
}

function verifyBytes(api, dir, live, expected) {
  for (const [name, { id }] of live) {
    const entry = expected.get(name), endpoint = `releases/assets/${id}`;
    if (entry.bytes) {
      const bytes = api.get(endpoint, { binary: true });
      requireThat(Buffer.isBuffer(bytes) && bytes.equals(entry.bytes), 'Release index byte mismatch');
    } else {
      const output = join(dir, `readback-${id}`);
      try {
        api.get(endpoint, { binary: true, output });
        const actual = fileDigest(output);
        requireThat(actual.size === entry.size && actual.digest === entry.digest, 'Release asset byte mismatch');
      } finally { rmSync(output, { force: true }); }
    }
  }
}

function splitPlatforms(index, expected) {
  const historical = {};
  let count = 0;
  for (const [id, record] of Object.entries(index.platforms)) {
    const { tag, sourceSha, download, checksum } = record;
    if (tag !== index.tag) {
      historical[id] = record;
      continue;
    }
    count++;
    const asset = expected.get(download);
    requireThat(sourceSha === index.sourceSha && asset, 'Current platform source or staged asset mismatch');
    if (checksum) {
      const sidecar = expected.get(checksum);
      requireThat(sidecar && sidecar.size <= maxChecksum, 'Invalid staged platform checksum');
      verifyChecksum(readFileSync(sidecar.path), download, asset.digest.slice(7));
    }
  }
  requireThat(count > 0, 'At least one platform must reference the new release');
  return historical;
}

function verifyPublic(api, dir, id, index, notes, expected, historical, previous) {
  const path = `releases/${id}`;
  verifyRelease(api.get(path), id, index, notes, false);
  verifyRelease(api.get(`releases/tags/${index.tag}`), id, index, notes, false);
  checkTag(api, index.tag, index.sourceSha);
  const publicAssets = verifyInventory(api, id, index.tag, expected, { draft: false, previous });
  verifyBytes(api, dir, publicAssets, expected);
  verifyPublicPlatforms(api, historical);
  const pointer = latest(api);
  requireThat(pointer?.id === id && pointer.tag_name === index.tag, 'Verified release is not GitHub Latest');
  return { releaseId: id, tag: index.tag, sourceSha: index.sourceSha, platforms: index.platforms,
    url: `https://github.com/${api.repository}/releases/tag/${index.tag}` };
}

/** Synchronous. Serialize all release writers outside this module; GitHub PATCH has no CAS. */
export function publish({ repository, tag, sourceSha, title, body, files, platforms, baselineReleaseId,
  branch, transport = ghTransport }) {
  const api = github(repository, transport);
  requireThat(matches(tagName, tag) && matches(sha, sourceSha) && typeof title === 'string' && title.trim() &&
    typeof body === 'string' && (baselineReleaseId === null || positiveId(baselineReleaseId)), 'Invalid publication identity or baseline');
  const index = { schema: 1, tag, sourceSha, platforms: validatePlatforms(platforms) }, notes = { title, body };
  return workspace(dir => {
    const expected = stage(dir, files, index);
    const historical = splitPlatforms(index, expected);
    const exact = optional404(() => api.get(`releases/tags/${tag}`));
    const before = latest(api);
    if (exact !== null) {
      publicRelease(exact, tag);
      requireThat(before?.id === exact.id, 'Existing public release is not Latest; refusing to repromote it');
      return verifyPublic(api, dir, exact.id, index, notes, expected, historical);
    }
    requireThat((before?.id ?? null) === baselineReleaseId, 'Latest release baseline changed');
    const base = discover(api, before);
    for (const [id, prior] of Object.entries(base.platforms)) {
      const next = Object.hasOwn(index.platforms, id) && index.platforms[id];
      requireThat(next && (next.tag === tag || isDeepStrictEqual(next, prior)), 'Indexed baseline platform omitted or replaced by a historical release');
    }
    verifyPublicPlatforms(api, historical);
    verifyBranch(api, branch, sourceSha);
    checkTag(api, tag, sourceSha, { allowMissing: true });
    const pending = findDraft(api, dir, tag);
    const id = pending ?? jsonRequest(api, dir, `${api.root}/releases`, 'POST', {
      tag_name: tag, target_commitish: sourceSha, name: title, body, draft: true, prerelease: false, make_latest: 'false',
    })?.id;
    requireThat(positiveId(id), 'Invalid release draft ID');
    const path = `releases/${id}`;
    verifyRelease(api.get(path), id, index, notes, true);
    const found = verifyInventory(api, id, tag, expected, { draft: true, complete: false });
    verifyBytes(api, dir, found, expected);
    const uploaded = new Map(found);
    for (const [name, entry] of expected) {
      if (found.has(name)) continue;
      const endpoint = `https://uploads.github.com/${api.root}/${path}/assets?name=${encodeURIComponent(name)}`;
      const asset = api.transport({ endpoint, method: 'POST', input: entry.path, contentType: 'application/octet-stream' });
      requireThat(asset?.name === name && positiveId(asset.id), 'Invalid release asset upload response');
      uploaded.set(name, asset);
    }
    const staged = verifyInventory(api, id, tag, expected, { draft: true, previous: uploaded });
    verifyBytes(api, dir, new Map([...staged].filter(([name]) => !found.has(name))), expected);
    verifyInventory(api, id, tag, expected, { draft: true, previous: staged });
    verifyRelease(api.get(path), id, index, notes, true);
    checkTag(api, tag, sourceSha, { allowMissing: true });
    const live = latest(api);
    requireThat((live?.id ?? null) === baselineReleaseId, 'Latest release baseline changed before promotion');
    requireThat(isDeepStrictEqual(discover(api, live), base), 'Latest release baseline index changed before promotion');
    verifyBranch(api, branch, sourceSha);
    jsonRequest(api, dir, `${api.root}/${path}`, 'PATCH', { draft: false, prerelease: false, make_latest: 'true' });
    return verifyPublic(api, dir, id, index, notes, expected, historical, staged);
  });
}
