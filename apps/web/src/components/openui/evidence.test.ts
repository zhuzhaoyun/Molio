import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolEvent } from '../../hooks/useChatCore.ts';
import { checkDocument, readDocuments } from './evidence.ts';

const read: ToolEvent = {
  id: 'read', name: 'Read', status: 'done', input: { file_path: '/kb/wiki/A.md' }, result: 'one',
};

test('only completed, in-vault document reads count as evidence', async () => {
  const receipts = readDocuments([
    { ...read, input: '/kb2/wiki/A.md' }, { ...read, input: '../A.md' },
    { ...read, input: '.agents/skills/wiki-query/SKILL.md' },
    { ...read, input: 'wiki/B.md', status: 'running' },
    { ...read, input: 'wiki/B.md', isError: true },
    { ...read, input: 'wiki/B.md', name: 'Glob' },
    { ...read, input: 'wiki/B.md', result: '' },
    read,
  ], '/kb');
  assert.deepEqual([...receipts], [['wiki/A.md', [{ result: 'one', direct: true }]]]);
  let calls = 0;
  const lookup = async (path: string) => { calls++; return { path, content: 'one' }; };
  for (const path of ['A.md', 'wiki/B.md', 'other/A.md', 'wiki/unknown.md', '../A.md']) {
    assert.equal(await checkDocument(path, [], receipts, lookup), 'unconfirmed');
  }
  assert.equal(await checkDocument('wiki/A.md', ['not in record'], receipts, lookup), 'unconfirmed');
  assert.equal(calls, 0);
  assert.equal(await checkDocument('./wiki/A.md', [], receipts, lookup), 'read');
  assert.equal(await checkDocument('wiki/A.md', ['one'], receipts, lookup), 'quoted');
  assert.equal(await checkDocument('wiki/A.md', [], receipts, async () => ({ path: 'other/A.md' })), 'unconfirmed');
  assert.equal(await checkDocument('wiki/A.md', [], receipts, async () => null), 'unconfirmed');
  assert.equal(await checkDocument('wiki/A.md', [], receipts, async () => { throw Error('gone'); }), 'unconfirmed');
});

test('one successful command can read several documents without pooling their quotes', async () => {
  const receipts = readDocuments([{ ...read, name: 'Bash',
    input: { command: "/bin/zsh -lc 'cat wiki/A.md wiki/B.md'" }, result: 'first\nsecond' }], '/kb');
  const lookup = async (path: string) => ({ path, content: path === 'wiki/A.md' ? 'first' : 'second' });
  assert.equal(await checkDocument('wiki/A.md', ['first'], receipts, lookup), 'quoted');
  assert.equal(await checkDocument('wiki/B.md', ['first'], receipts, lookup), 'unconfirmed');
  assert.equal(await checkDocument('wiki/A.md', ['first', 'second'], receipts, lookup), 'unconfirmed');
});

test('a partial plain-text source needs matching evidence in the result and in the current file', async () => {
  const path = 'raw/reference.txt';
  const result = '一段已经读到的原文';
  const receipts = readDocuments([{ ...read, name: 'Bash',
    input: { command: `/bin/zsh -lc "sed -n '10,12p' ${path}"` }, result }], '/kb');
  const lookup = async () => ({ path, content: '文档开头\n' + result + '\n未被读取的段落' });
  assert.equal(await checkDocument(path, [result], receipts, lookup), 'quoted');
  assert.equal(await checkDocument(path, [], receipts, lookup), 'unconfirmed');
  assert.equal(await checkDocument(path, ['未被读取的段落'], receipts, lookup), 'unconfirmed');
  assert.equal(await checkDocument(path, [result], receipts,
    async () => ({ path, content: '已修改' })), 'unconfirmed');
  for (const name of ['../other.txt', '/kb2/out.txt', '.molio/wiki-build/notes.txt', 'raw/*.txt', 'raw/pic.png']) {
    assert.equal(readDocuments([{ ...read, input: name }], '/kb').size, 0, name);
  }
});

test('a shell path alone is not proof that a document was returned', async () => {
  const receipts = readDocuments([{ ...read, name: 'Bash',
    input: { command: 'cat wiki/A.md wiki/B.md' }, result: 'first document\n' }], '/kb');
  const lookup = async (path: string) => ({ path, content: path === 'wiki/A.md' ? 'first document\n' : 'second document' });
  assert.equal(await checkDocument('wiki/B.md', [], receipts, lookup), 'unconfirmed');
  assert.equal(await checkDocument('wiki/A.md', [], receipts, lookup), 'read');
  assert.equal(await checkDocument('wiki/A.md', [], receipts, async path => ({ path, content: '  ' })), 'unconfirmed');
  for (const command of ['cat wiki/A.md || cat wiki/B.md', 'cd archive && cat wiki/A.md', 'for f in wiki/A.md; do echo "$f"; done']) {
    const ambiguous = readDocuments([{ ...read, name: 'Bash', input: { command }, result: 'first document' }], '/kb');
    assert.equal(ambiguous.size, 0);
  }
});
