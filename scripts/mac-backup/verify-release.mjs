import assert from 'node:assert/strict';
import { github, repo, retryRead } from './api.mjs';
import { verifyBackup } from './policy.mjs';
import { releaseRequest } from './release.mjs';

const env = process.env;
assert.equal(env.GITHUB_REPOSITORY, repo);
assert.equal(env.GITHUB_RUN_ATTEMPT, '3');
assert.equal(env.RELEASE_SOURCE, env.GITHUB_SHA);
const ticket = await retryRead(() =>
  releaseRequest(github, env.MOLIO_MAC_BACKUP_USER_ID, Number(env.GITHUB_RUN_ID)));
console.log('Waiting for isolated Mac release smoke on', ticket.head);
await verifyBackup(github, ticket, { head: env.GITHUB_SHA, merge: env.GITHUB_SHA });
console.log('Verified release smoke', ticket.context);
