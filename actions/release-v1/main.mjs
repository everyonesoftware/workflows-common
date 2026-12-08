import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { buildPlan, isAsset, isPath, platformIds, renderNotes, validateConfig, validateRecord } from './policy.mjs';
import { discoverIndex, publish } from './publish.mjs';

const cwd = realpathSync(process.cwd());
const repository = process.env.GITHUB_REPOSITORY;
const head = process.env.GITHUB_SHA;
const runNumber = Number(process.env.GITHUB_RUN_NUMBER);
const mode = process.env.RELEASE_MODE;
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '')) throw new Error('Invalid workflow repository');

function repoFile(path) {
  if (!isPath(path)) throw new Error('Invalid release configuration or hook path');
  const file = join(cwd,path);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file || !file.startsWith(cwd+sep)) throw new Error(`Invalid release file: ${path}`);
  return file;
}
const config = validateConfig(JSON.parse(readFileSync(repoFile(process.env.RELEASE_CONFIG || '.github/release.json'),'utf8')));
const hookEnv = {...process.env};
for (const name of ['GH_TOKEN','GITHUB_TOKEN','GITHUB_ENV','GITHUB_PATH','GITHUB_OUTPUT','GITHUB_STATE','GITHUB_STEP_SUMMARY','RELEASE_PLAN']) delete hookEnv[name];
const hook = (script,args=[],env=hookEnv) => JSON.parse(execFileSync(process.execPath,[repoFile(script),...args],{
  cwd,env,encoding:'utf8',timeout:600_000,maxBuffer:1024*1024,stdio:['ignore','pipe','inherit'],
}));
const index = async () => discoverIndex({repository});

if (mode === 'plan') {
  execFileSync('bash',[repoFile(config.verify)],{cwd,env:hookEnv,stdio:'inherit',timeout:600_000});
  // Non-release events are verification only.
  if (!['push','workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME)) process.exit(0);
  const current = await index();
  const legacy = {};
  for (const [id,p] of Object.entries(config.platforms)) {
    if (current.platforms[id] || !p.baseline) continue;
    const previous = hook(p.baseline,[id],{...hookEnv,GH_TOKEN:process.env.GH_TOKEN});
    if (previous !== null) legacy[id] = validateRecord(previous);
  }
  const plan = buildPlan({cwd,config,head,runNumber,index:current,legacy});
  const outputs = {plan:JSON.stringify(plan),version:plan.version};
  for (const id of platformIds) {
    outputs[id] = String(plan.selected.includes(id));
    if (config.platforms[id]) {
      outputs[`${id}-script`] = config.platforms[id].script;
      outputs[`${id}-path`] = config.platforms[id].path;
    }
  }
  outputs['windows-evidence'] = config.platforms.windows?.evidencePath ?? '';
  for (const [key,value] of Object.entries(outputs)) appendFileSync(process.env.GITHUB_OUTPUT,`${key}=${value}\n`);
  console.log(`Selected release platforms: ${plan.selected.join(', ') || 'none'}`);
} else if (mode === 'publish') {
  const plan = JSON.parse(process.env.RELEASE_PLAN);
  const current = await index();
  // A promotion can succeed before its readback fails. Let the publisher verify
  // that exact immutable release on a failed-job rerun, but never repromote it.
  const alreadyPublished = Array.isArray(plan.selected) && plan.selected.length > 0 &&
    plan.selected.every(id => current.platforms[id]?.tag === plan.tag && current.platforms[id]?.sourceSha === head);
  if (current.releaseId !== plan.baselineReleaseId && !alreadyPublished) throw new Error('Latest changed since verification; start a fresh run');
  const baseline = alreadyPublished ? {releaseId:plan.baselineReleaseId,platforms:{}} : current;
  const checked = buildPlan({cwd,config,head,runNumber,index:baseline,legacy:plan.platforms});
  if (!isDeepStrictEqual(checked,plan) || !plan.selected.length) throw new Error('Invalid or empty publication plan');
  const artifactRoot = resolve(process.env.RELEASE_ARTIFACTS);
  const workspace = mkdtempSync(join(tmpdir(),'release-stage-'));
  try {
    const files = [], names = new Set();
    const platforms = {...plan.platforms};
    for (const id of plan.selected) {
      const input = join(artifactRoot,id);
      if (realpathSync(input) !== input || !lstatSync(input).isDirectory()) throw new Error(`Missing ${id} release artifact directory`);
      const target = join(workspace,id);
      mkdirSync(target);
      const prepared = hook(config.platforms[id].prepare,[input,target,plan.version,head,plan.tag]);
      const platform = validateRecord({download:prepared?.download,...(prepared?.checksum===undefined?{}:{checksum:prepared.checksum}),tag:plan.tag,version:plan.version,sourceSha:head});
      const staged = readdirSync(target);
      if (!staged.includes(platform.download) || (platform.checksum && !staged.includes(platform.checksum))) throw new Error(`Missing ${id} download assets`);
      for (const name of staged) {
        const file = join(target,name);
        const stat = lstatSync(file);
        if (!isAsset(name) || names.has(name.toLowerCase()) || !stat.isFile() || !stat.size) throw new Error(`Invalid or duplicate release asset: ${name}`);
        names.add(name.toLowerCase());
        files.push(file);
      }
      platforms[id] = platform;
    }
    const body = renderNotes({repository,config,plan,platforms,cwd});
    const result = await publish({repository,tag:plan.tag,sourceSha:head,title:`${config.name} ${plan.version}`,body,files,platforms,baselineReleaseId:plan.baselineReleaseId});
    console.log(JSON.stringify(result));
  } finally { rmSync(workspace,{recursive:true,force:true}); }
} else throw new Error('Unknown release action mode');
