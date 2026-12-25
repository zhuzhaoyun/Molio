// Loaded from the base commit with read-only permissions. Never run a PR
// command here. The required check succeeds only after the isolated Mac did.
import assert from 'node:assert/strict';
import { github, repo, retryRead } from './api.mjs';
import { backupRequest, verifyBackup } from './policy.mjs';

const env = process.env;
assert.equal(env.GITHUB_REPOSITORY, repo);
assert.equal(env.GITHUB_EVENT_NAME, 'pull_request');
assert.equal(env.GITHUB_RUN_ATTEMPT, '3');
const ticket = await retryRead(() =>
  backupRequest(github, repo, env.MOLIO_MAC_BACKUP_USER_ID, Number(env.GITHUB_RUN_ID)));
console.log('Waiting for trusted macOS 15 ARM64 result on merge commit', ticket.merge);
await verifyBackup(github, ticket, { head: env.EXPECTED_HEAD, merge: env.GITHUB_SHA });
console.log('Matched the macOS result from the trusted account for', ticket.context);
