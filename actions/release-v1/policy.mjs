import { execFileSync } from 'node:child_process';

const ids = ['android', 'windows'];
const shaPattern = /^[0-9a-f]{40}$/;
const versionPattern = /^0\.1\.([1-9]\d{0,4})$/;
const assetPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,179}$/;
const tagPattern = /^v0\.1\.[1-9]\d{0,4}(?:-android)?$/;
const filePattern = /^(?:\.?[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*\.?[A-Za-z0-9_-][A-Za-z0-9_.-]*\/?$/;
const displayPattern = /^[A-Za-z0-9][A-Za-z0-9 .()+_-]{0,63}$/;
const list = v => Array.isArray(v) && v.every(x => typeof x === 'string' && filePattern.test(x));
export const numberOf = version => Number(versionPattern.exec(version)?.[1]);
export const isAsset = name => typeof name === 'string' && assetPattern.test(name) && name !== 'release-index.json';
export const isPath = value => typeof value === 'string' && filePattern.test(value) && !value.endsWith('/');
export function validateConfig(c) {
  if (c?.schema !== 1 || !displayPattern.test(c.name ?? '') || !isPath(c.verify) || !c.verify.endsWith('.sh') ||
      !list(c.sharedInputs ?? []) || !list(c.ignoredInputs ?? []) ||
      ![undefined, '-android'].includes(c.androidOnlyTagSuffix) ||
      !Number.isSafeInteger(c.versionOffset ?? 0) || (c.versionOffset ?? 0) < 0 ||
      !c.platforms || !Object.keys(c.platforms).length || Object.keys(c.platforms).some(k => !ids.includes(k))) {
    throw new Error('Invalid release configuration');
  }
  for (const [id,p] of Object.entries(c.platforms)) {
    if (!p || !displayPattern.test(p.label ?? '') || !isPath(p.path) || !isPath(p.script) ||
        !p.script.endsWith(id === 'android' ? '.sh' : '.ps1') || !isPath(p.prepare) || !p.prepare.endsWith('.mjs') ||
        (p.baseline !== undefined && (!isPath(p.baseline) || !p.baseline.endsWith('.mjs'))) ||
        (p.evidencePath !== undefined && (id !== 'windows' || !isPath(p.evidencePath))) || !list(p.inputs)) {
      throw new Error(`Invalid ${id} release configuration`);
    }
  }
  return c;
}
export function validateRecord(p) {
  if (!p || !Number.isSafeInteger(numberOf(p.version)) || !shaPattern.test(p.sourceSha ?? '') ||
      !tagPattern.test(p.tag ?? '') || !p.tag.startsWith(`v${p.version}`) ||
      (p.tag !== `v${p.version}` && p.tag !== `v${p.version}-android`) ||
      !isAsset(p.download) || (p.checksum !== undefined && (!isAsset(p.checksum) || p.download === p.checksum))) {
    throw new Error('Invalid platform release record');
  }
  return p;
}
const matching = (paths, file) => paths.reduce((max, path) =>
  (path.endsWith('/') ? file.startsWith(path) : path === file) ? Math.max(max,path.length) : max, 0);
function relevant(config, platform, path) {
  const own = Object.entries(config.platforms).map(([id,p]) => [id,matching([...p.inputs,p.script],path)]);
  const shared = matching(config.sharedInputs ?? [],path);
  const known = Math.max(shared,...own.map(([,score]) => score));
  const ignore = matching(config.ignoredInputs ?? [],path);
  if (ignore > 0 && ignore >= known) return false;
  return known === 0 || shared === known || own.some(([id,score]) => id === platform && score === known);
}
function git(cwd, ...args) {
  return execFileSync('git',['--no-replace-objects',...args],{cwd,encoding:'utf8',maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']});
}
export function buildPlan({cwd,config,head,runNumber,index,legacy={}}) {
  validateConfig(config);
  if (!shaPattern.test(head ?? '') || git(cwd,'rev-parse','HEAD').trim() !== head || git(cwd,'rev-parse','--is-shallow-repository').trim() !== 'false') {
    throw new Error('Release planning requires a full checkout of the exact source');
  }
  if (!Number.isSafeInteger(runNumber) || runNumber < 1) throw new Error('Invalid workflow run number');
  const version = `0.1.${runNumber+(config.versionOffset ?? 0)}`;
  if (!(numberOf(version) <= 65534)) throw new Error('Invalid release version');
  const platforms = {...legacy,...index.platforms};
  const selected = [];
  for (const id of ids.filter(id => config.platforms[id])) {
    const previous = platforms[id];
    if (previous) validateRecord(previous);
    if (previous) git(cwd,'merge-base','--is-ancestor',previous.sourceSha,head);
    const changed = !previous || git(cwd,'diff','--name-only','--no-renames','-z',previous.sourceSha,head)
      .split('\0').filter(Boolean).some(path => relevant(config,id,path));
    if (!changed) continue;
    if (previous && numberOf(previous.version) >= numberOf(version)) throw new Error(`Release version must increase for ${id}`);
    selected.push(id);
  }
  const suffix = selected.length === 1 && selected[0] === 'android' ? config.androidOnlyTagSuffix ?? '' : '';
  return {selected,platforms,tag:`v${version}${suffix}`,version,sourceSha:head,baselineReleaseId:index.releaseId};
}
function changeLog(cwd,config,id,plan) {
  const base = plan.platforms[id]?.sourceSha;
  const range = base ? `${base}..${plan.sourceSha}` : plan.sourceSha;
  return git(cwd,'log','--reverse','--topo-order','--no-merges','--format=%H %s',range).trimEnd().split('\n').filter(Boolean).flatMap(line => {
    const sha = line.slice(0,40);
    const paths = git(cwd,'diff-tree','--root','-r','--no-commit-id','--name-only','--no-renames','-z',sha).split('\0').filter(Boolean);
    return paths.some(path => relevant(config,id,path)) ? [{sha,subject:line.slice(41)}] : [];
  });
}
function md(text) {
  return text.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/[\\`*_\[\]<>@!|~]/g,'\\$&');
}
export function renderNotes({repository,config,plan,platforms,cwd=process.cwd()}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Invalid repository');
  const base = `https://github.com/${repository}`;
  const blocks = plan.selected.map(id => {
    const changes = changeLog(cwd,config,id,plan);
    const groups = {Improvements:[],Fixes:[]};
    for (const {subject} of changes) {
      const original = subject.replace(/^(?:\[verified\]\s*)+/i,'');
      const prefix = /^([a-z]+)(?:\([^)]*\))?!?:\s*/i.exec(original);
      const text = prefix ? original.slice(prefix[0].length) : original;
      if (text) groups[prefix?.[1].toLowerCase()==='fix' || /^(?:fix|repair|resolve)\b/i.test(text) ? 'Fixes' : 'Improvements'].push(`- ${md(text)}`);
    }
    const sections = Object.entries(groups).filter(([,lines])=>lines.length).map(([label,lines])=>`#### ${label}\n${lines.join('\n')}`);
    if (changes.length) sections.push(`#### Commits\n${changes.map(({sha,subject})=>`- [\`${sha.slice(0,7)}\`](${base}/commit/${sha}) — ${md(subject)}`).join('\n')}`);
    const detailed = sections.join('\n\n');
    const previous = plan.platforms[id];
    const history = previous ? `${base}/compare/${previous.sourceSha}...${plan.sourceSha}` : `${base}/commits/${plan.sourceSha}`;
    const content = !detailed || Buffer.byteLength(detailed)>24000 ? `[View the changes on GitHub](${history}).` : detailed;
    return `### ${config.platforms[id].label} ${plan.version}\n\n${content}`;
  });
  const rows = ids.filter(id=>config.platforms[id] && platforms[id]).map(id => {
    const {tag,version,download,checksum} = validateRecord(platforms[id]);
    const url = `${base}/releases/download/${tag}`;
    return `| ${config.platforms[id].label} | ${version} | [Download](${url}/${download})${checksum ? ` · [SHA-256](${url}/${checksum})` : ''} |`;
  });
  return `## What's New\n\n${blocks.join('\n\n')}\n\n## Current Downloads\n\n| Platform | Version | Download |\n| --- | --- | --- |\n${rows.join('\n')}\n`;
}
