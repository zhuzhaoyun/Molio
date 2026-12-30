import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function remoteRefs(tag) {
  return execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main', tag, tag + '^{}'],
    { encoding: 'utf8', timeout: 30000 });
}

function createTag(ref, sha) {
  // Creation fails if another publisher won the race. Never update a tag.
  execFileSync('gh', ['api', '--method', 'POST', 'repos/' + process.env.GITHUB_REPOSITORY + '/git/refs',
    '-f', 'ref=' + ref, '-f', 'sha=' + sha], { timeout: 30000 });
}

export function resolveVersion(env, requireTag, readRefs = remoteRefs, pin) {
  const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const source = env.RELEASE_SOURCE || env.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(source) || (!manual && source !== env.GITHUB_SHA)) {
    throw Error('Invalid release source SHA');
  }
  const version = manual ? env.RELEASE_VERSION?.trim() : env.GITHUB_REF?.match(/^refs\/tags\/v(.+)$/)?.[1];
  // Validate before using the version in any shell, output file or Git argument.
  if (!version || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc|test|dirty)(?:\.(?:0|[1-9]\d*))?)?$/.test(version)) {
    throw Error('Invalid version. Use 0.4.14 or 0.4.14-beta.1 without the v prefix.');
  }
  const tag = 'refs/tags/v' + version;
  const refs = new Map(readRefs(tag).trim().split(/\r?\n/).map(line => {
    const [sha, name] = line.split('\t');
    return [name, sha];
  }));
  if (source !== env.GITHUB_SHA && refs.get('refs/heads/main') !== source) {
    throw Error('A source override must match main.');
  }
  const target = refs.get(tag + '^{}') ?? refs.get(tag);
  if (target) {
    if (target !== source) throw Error(tag + ' already points to ' + target + '. Choose a new version.');
  } else {
    if (requireTag || !manual) throw Error('Missing remote ' + tag);
    if (refs.get('refs/heads/main') !== source) throw Error('The main branch no longer matches this release.');
    if (pin) {
      pin(tag, source);
      return resolveVersion(env, true, readRefs);
    }
  }
  return version;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = resolveVersion(process.env, process.argv.includes('--require-tag'), remoteRefs,
    process.argv.includes('--pin-tag') ? createTag : undefined);
  appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + version + '\n');
  console.log('Verified v' + version + ' for ' + (process.env.RELEASE_SOURCE || process.env.GITHUB_SHA));
}
