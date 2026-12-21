import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DRAFT_BLOCK_LABEL } from './file-review-setting.js';
import { buildManifest, checkRoot, digest, identity, inspect, key } from './file-manifest.js';

const day = 86_400_000;
const ttl = 15 * 60_000;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const changed = () => new Error('文件或目录已变化，已停止。请重新核对清单。');

async function writeNew(file, data, mode = 0o600) {
  const handle = await fs.open(file, 'wx', mode);
  let id;
  try {
    id = identity(await handle.stat({ bigint: true }));
    await handle.writeFile(data);
    await handle.sync();
    return id;
  } catch (error) {
    // Remove only the incomplete exclusive creation that we still own.
    const current = await fs.lstat(file, { bigint: true }).catch(() => null);
    if (id && current && identity(current) === id) await fs.unlink(file);
    throw error;
  } finally {
    await handle.close();
  }
}

async function save(dir, log) {
  const temp = path.join(dir, randomUUID());
  await writeNew(temp, JSON.stringify(log));
  await fs.rename(temp, path.join(dir, 'batch.json'));
}

async function original(dir, step) {
  if (!uuid.test(step.backup)) throw new Error('恢复记录不完整。');
  const bytes = await fs.readFile(path.join(dir, step.backup));
  if (digest(bytes) !== step.hash) throw new Error('恢复副本校验失败。');
  return bytes;
}

async function validate(root, step) {
  const source = await inspect(root, step.name, !step.hash && !step.directory);
  if (!same(source.chain, step.chain) || source.hash !== step.hash || !!source.directory !== !!step.directory)
    throw changed();
  if (step.to) {
    const dest = await inspect(root, step.to, true);
    if (!dest.missing || !same(dest.chain, step.targetChain)) throw changed();
  }
  return source;
}

// Existing data is archived before any mutation. Never recursively delete
// a suggested directory, and never open an existing destination for writing.
async function apply(root, step, content) {
  const src = await validate(root, step);
  if (step.directory) return fs.rmdir(src.abs); // fails if a new child appeared
  if (step.to) {
    // Create-only move. A link to an existing destination always fails.
    const dest = path.join(root, step.to);
    await fs.link(src.abs, dest);
    try {
      await fs.unlink(src.abs);
    } catch (e) {
      await fs.unlink(dest);
      throw e;
    }
    return;
  }
  if (!step.after) return fs.unlink(src.abs);
  if (src.missing) {
    step.createdId = await writeNew(src.abs, content);
    return;
  }
  const temp = path.join(path.dirname(src.abs), '.molio-' + randomUUID());
  step.createdId = await writeNew(temp, content, step.mode);
  try {
    await validate(root, step);
    await fs.rename(temp, src.abs);
  } catch (e) {
    await fs.unlink(temp);
    throw e;
  }
}

async function checkUndo(root, step, dir, absentParents, recreated = new Map()) {
  if (step.hash) await original(dir, step);
  // Parents removed by this batch are recreated first during undo.
  if (absentParents.has(path.posix.dirname(step.name))) {
    if (step.directory) absentParents.add(step.name);
    return;
  }
  const source = await inspect(root, step.name, true);
  if (step.after ? source.hash !== step.after || source.chain.at(-1) !== step.createdId : !source.missing)
    throw changed();
  const originalParent = step.hash || step.directory ? step.chain.slice(0, -1) : step.chain;
  const parent = recreated.get(path.posix.dirname(step.name)) ?? originalParent;
  if (!same(source.missing ? source.chain : source.chain.slice(0, -1), parent)) throw changed();
  if (step.directory) absentParents.add(step.name);
  if (step.to) {
    const target = await inspect(root, step.to);
    if (
      target.hash !== step.hash ||
      target.chain.at(-1) !== step.chain.at(-1) ||
      !same(target.chain.slice(0, -1), step.targetChain)
    )
      throw changed();
  }
}

async function undo(root, step, dir, recreated) {
  await checkUndo(root, step, dir, new Set(), recreated);
  const file = path.join(root, step.name);
  if (step.directory) {
    await fs.mkdir(file);
    recreated.set(step.name, (await inspect(root, step.name)).chain);
    return;
  }
  if (step.to) {
    await fs.link(path.join(root, step.to), file);
    await fs.unlink(path.join(root, step.to));
  } else if (!step.hash) {
    await fs.unlink(file);
  } else {
    const data = await original(dir, step);
    if (!step.after) return writeNew(file, data, step.mode);
    const temp = path.join(path.dirname(file), '.molio-' + randomUUID());
    await writeNew(temp, data, step.mode);
    try {
      await checkUndo(root, step, dir, new Set(), recreated);
      await fs.rename(temp, file);
    } catch (e) {
      await fs.unlink(temp);
      throw e;
    }
  }
}

export class FileReview {
  #plans = new Map();
  #busy = false;

  constructor(storage, { now = Date.now, quota = 5 * 1024 ** 3, isReadOnly = () => false } = {}) {
    this.storage = storage;
    this.now = now;
    this.quota = quota;
    this.isReadOnly = isReadOnly;
  }

  #requireWritable() {
    if (this.isReadOnly()) {
      throw new Error('已禁止执行 AI 文件草稿。要核对并执行草稿，请在「文件」菜单中取消勾选「' + DRAFT_BLOCK_LABEL + '」。');
    }
  }

  discard(owner) {
    for (const [id, plan] of this.#plans) {
      if (plan.expires <= this.now() || plan.context.owner === owner) this.#plans.delete(id);
    }
  }

  async preview(context, ops) {
    return this.#exclusive(() => this.#scan(context, ops));
  }

  async #scan(context, ops) {
    this.discard(context.owner);
    this.#requireWritable();
    const { root } = context;
    const rootId = await checkRoot(root);
    await fs.mkdir(this.storage, { recursive: true, mode: 0o700 });
    const storage = await fs.realpath(this.storage);
    if (!(await fs.lstat(this.storage)).isDirectory()) throw new Error('恢复区不可用。');
    if (
      [root, storage].some((p, i) => key([storage, root][i]).startsWith(key(p) + path.sep)) ||
      key(root) === key(storage)
    )
      throw new Error('恢复区与工作目录必须分离。');
    const operations = structuredClone(ops);
    const groups = await buildManifest(root, operations);
    const id = randomUUID();
    this.#plans.set(id, { context: { ...context }, rootId, operations, groups, expires: this.now() + ttl });
    return { id, root, groups: structuredClone(groups.map(({ steps, ...group }) => group)) };
  }

  async #exclusive(fn) {
    if (this.#busy) throw new Error('另一个文件操作仍在进行，请稍后重试。');
    this.#busy = true;
    try {
      return await fn();
    } finally {
      this.#busy = false;
    }
  }

  async #load(id) {
    if (!uuid.test(id)) throw new Error('无效的恢复记录。');
    const dir = path.join(this.storage, id);
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error('无效的恢复目录。');
    const log = JSON.parse(await fs.readFile(path.join(dir, 'batch.json'), 'utf8'));
    if (log.id !== id) throw new Error('恢复记录不匹配。');
    return { dir, log };
  }

  async #records() {
    await fs.mkdir(this.storage, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(this.storage)).isDirectory()) throw new Error('恢复区不可用。');
    const records = [];
    for (const id of await fs.readdir(this.storage)) {
      if (!uuid.test(id)) continue;
      const record = await this.#load(id);
      // Never replay an interrupted commit automatically. Keep the entire
      // archive until the original locations have been reconciled.
      if (['applying', 'restoring'].includes(record.log.state)) {
        record.log.state = 'needs_review';
        await save(record.dir, record.log);
      }
      records.push(record);
    }
    return records.sort((a, b) => b.log.at - a.log.at);
  }

  async history() {
    return this.#exclusive(async () =>
      (await this.#records()).map(({ log }) => {
        const { id, root, vaultId, state, at, count, runId } = log;
        return { id, root, vaultId, state, at, count, runId };
      }),
    );
  }

  async #checkedRecords(context) {
    const records = await this.#records();
    for (const { log } of records) {
      if (
        ['applying', 'restoring', 'needs_review'].includes(log.state) &&
        (key(context.root) === key(log.root) ||
          key(context.root).startsWith(key(log.root) + path.sep) ||
          key(log.root).startsWith(key(context.root) + path.sep))
      ) {
        throw new Error('此目录有未完成的变更，请先核对恢复区。');
      }
    }
    return records;
  }

  async pruneExpired() {
    return this.#exclusive(async () => this.#expire(await this.#records()));
  }

  async #capacity(context, need) {
    const used = await this.#expire(await this.#checkedRecords(context), context);
    if (used + need > this.quota) throw new Error('恢复区容量不足，未修改原件。');
  }

  async #expire(records, context) {
    let used = 0;
    for (const { dir, log } of records) {
      if (
        context?.messageId &&
        log.messageId === context.messageId &&
        log.runId === context.runId &&
        ['committed', 'restored', 'expired'].includes(log.state)
      ) {
        throw new Error('这条草稿已经处理过，请在文件历史中核对。');
      }
      if (
        ['committed', 'restored', 'rolled_back', 'preparing'].includes(log.state) &&
        this.now() - log.at >= 30 * day
      ) {
        for (const step of log.steps) {
          if (step.backup && uuid.test(step.backup))
            await fs.rm(path.join(dir, step.backup), { force: true });
        }
        log.state = 'expired';
        log.bytes = 0;
        await save(dir, log);
      }
      if (log.state === 'expired' && this.now() - log.at >= 90 * day) {
        await fs.rm(path.join(dir, 'completed.jsonl'), { force: true });
        await fs.unlink(path.join(dir, 'batch.json'));
        await fs.rmdir(dir);
      }
      used += log.bytes;
    }
    return used;
  }

  async decide(context, id, indexes, confirm) {
    return this.#exclusive(async () => {
      const plan = this.#plans.get(id);
      if (!plan || !same(plan.context, context) || plan.expires <= this.now())
        throw new Error('预览失效，请重新核对。');
      this.#plans.delete(id);
      if (
        !Array.isArray(indexes) ||
        new Set(indexes).size !== indexes.length ||
        indexes.some((i) => !Number.isSafeInteger(i) || !plan.groups[i])
      )
        throw new Error('无效的选择。');
      if (!indexes.length) return null;
      this.#requireWritable();
      const groups = indexes.map((i) => plan.groups[i]);
      const steps = groups.flatMap((g) => g.steps);
      const count = steps.filter((s) => !s.directory).length;
      const { root, vaultId, runId, messageId } = context;
      if (!(await confirm({ root, count, groups: structuredClone(groups) }))) return null;
      // The user can block drafts in another window during native confirmation.
      this.#requireWritable();
      const current = await buildManifest(
        root,
        indexes.map((i) => plan.operations[i]),
      );
      if (plan.expires <= this.now() || plan.rootId !== (await checkRoot(root)) || !same(groups, current))
        throw changed();
      const bytes = groups.reduce((sum, g) => sum + (g.op === 'create' ? 0 : g.bytes), 0);
      await this.#capacity(context, bytes);
      for (const step of steps) if (step.hash) step.backup = randomUUID();
      const log = {
        id,
        at: this.now(),
        root,
        rootId: plan.rootId,
        vaultId,
        runId,
        messageId,
        count,
        bytes,
        steps,
        state: 'preparing',
      };
      const dir = path.join(this.storage, id);
      await fs.mkdir(dir, { mode: 0o700 });
      await save(dir, log);
      const done = [];
      try {
        for (const step of steps) {
          if (!step.hash) continue;
          const src = await validate(root, step);
          await writeNew(path.join(dir, step.backup), src.data);
          await original(dir, step);
        }
        if (plan.expires <= this.now()) throw new Error('审批已过期。');
        this.#requireWritable();
        log.state = 'applying';
        await save(dir, log);
        for (const group of groups) {
          for (const step of group.steps) {
            this.#requireWritable();
            await apply(root, step, group.after);
            done.push(step);
            // Record each completed filesystem change independently of
            // chat/log rotation. Recovery never infers execution from prose.
            await fs.appendFile(
              path.join(dir, 'completed.jsonl'),
              JSON.stringify({
                at: this.now(),
                step: done.length - 1,
                op: group.op,
              }) + '\n',
              { mode: 0o600, flush: true },
            );
          }
        }
        log.state = 'committed';
        await save(dir, log);
        return { id, count };
      } catch (error) {
        try {
          const recreated = new Map();
          for (const step of done.reverse()) await undo(root, step, dir, recreated);
          log.state = 'rolled_back';
        } catch {
          log.state = 'needs_review';
        }
        await save(dir, log);
        if (log.state === 'needs_review') throw new Error('部分操作无法回滚，请核对恢复区，暂停写入。');
        throw error;
      }
    });
  }

  async restore(context, id, confirm) {
    return this.#exclusive(async () => {
      const record = (await this.#checkedRecords(context)).find((row) => row.log.id === id);
      if (!record) throw new Error('未找到恢复记录。');
      const { dir, log } = record;
      if (
        log.state !== 'committed' ||
        log.root !== context.root ||
        log.vaultId !== context.vaultId ||
        this.now() - log.at >= 30 * day
      )
        throw new Error('该批次无法恢复或已过期。');
      if (!(await confirm({ root: log.root, count: log.count, steps: log.steps }))) return null;
      if (this.now() - log.at >= 30 * day || (await checkRoot(log.root)) !== log.rootId) throw changed();
      const steps = [...log.steps].reverse();
      const absent = new Set();
      for (const step of steps) await checkUndo(log.root, step, dir, absent);
      log.state = 'restoring';
      await save(dir, log);
      try {
        const recreated = new Map();
        for (const step of steps) await undo(log.root, step, dir, recreated);
        log.state = 'restored';
      } catch {
        log.state = 'needs_review';
        throw new Error('恢复中断，已保留副本，请核对恢复区。');
      } finally {
        await save(dir, log);
      }
      return { id, count: log.count };
    });
  }
}
