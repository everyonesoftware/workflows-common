const shaPattern = /^[a-f0-9]{40}$/;
const versionPattern = /^0\.1\.[1-9][0-9]{0,9}$/;
const displayPattern = /^[A-Za-z0-9][A-Za-z0-9 .()+_-]{0,63}$/;
const assetPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,179}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function md(text) {
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\`*_\[\]<>@!|~]/g, '\\$&');
}

export function renderDescription({ repository, sections, downloads }) {
  if (!matches(/^[\w-][\w.-]*\/[\w-][\w.-]*$/, repository)) throw new Error('Invalid repository');
  const base = `https://github.com/${repository}`;
  const blocks = sections.map(({ label, version, sourceSha, previousSha, commits }) => {
    if (!matches(displayPattern, label) || !matches(versionPattern, version) || !matches(shaPattern, sourceSha) ||
        (previousSha !== undefined && !matches(shaPattern, previousSha))) throw new Error('Invalid release notes section');
    const groups = { Improvements: [], Fixes: [] };
    for (const { sha, subject } of commits) {
      if (!matches(shaPattern, sha) || typeof subject !== 'string') throw new Error('Invalid release notes commit');
      const original = subject.replace(/^(?:\[verified\]\s*)+/i, '');
      const prefix = /^([a-z]+)(?:\([^)]*\))?!?:\s*/i.exec(original);
      const text = prefix ? original.slice(prefix[0].length) : original;
      if (text) groups[prefix?.[1].toLowerCase() === 'fix' || /^(?:fix|repair|resolve)\b/i.test(text) ? 'Fixes' : 'Improvements'].push(`- ${md(text)}`);
    }
    const parts = Object.entries(groups).filter(([, lines]) => lines.length).map(([name, lines]) => `#### ${name}\n${lines.join('\n')}`);
    if (commits.length) parts.push(`#### Commits\n${commits.map(({ sha, subject }) => `- [\`${sha.slice(0, 7)}\`](${base}/commit/${sha}) — ${md(subject)}`).join('\n')}`);
    const detailed = parts.join('\n\n');
    const history = previousSha ? `${base}/compare/${previousSha}...${sourceSha}` : `${base}/commits/${sourceSha}`;
    const content = !detailed || Buffer.byteLength(detailed) > 24000 ? `[View the changes on GitHub](${history}).` : detailed;
    return `### ${label} ${version}\n\n${content}`;
  });
  const rows = downloads.map(({ label, version, tag, download, checksum, note }) => {
    if (!matches(displayPattern, label) || !matches(versionPattern, version) || ![`v${version}`, `v${version}-android`].includes(tag) ||
        !matches(assetPattern, download) || (checksum !== undefined && (!matches(assetPattern, checksum) || checksum === download)) ||
        (note !== undefined && !matches(displayPattern, note))) throw new Error('Invalid release download row');
    const url = `${base}/releases/download/${tag}`;
    return `| ${label} | ${version} | [Download](${url}/${download})${checksum ? ` · [SHA-256](${url}/${checksum})` : ''}${note ? ` (${md(note)})` : ''} |`;
  });
  return `## What's New\n\n${blocks.join('\n\n')}\n\n## Current Downloads\n\n| Platform | Version | Download |\n| --- | --- | --- |\n${rows.join('\n')}\n`;
}
