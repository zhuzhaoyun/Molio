// workflow_run executes only the default branch copy. No release checkout.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { github, repo } from './api.mjs';
import { retryRelease } from './release.mjs';

const env = process.env;
assert.equal(env.GITHUB_REPOSITORY, repo);
assert.equal(env.GITHUB_EVENT_NAME, 'workflow_run');
const { workflow_run } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
console.log(retryRelease(github, workflow_run, env.MOLIO_MAC_BACKUP_USER_ID));
