import { useState } from 'react';
import { CodeBlock } from './CodeBlock';
import './FileReview.css';

export interface FilePreview {
  id: string;
  root: string;
  groups: {
    op: 'remove' | 'move' | 'create' | 'write';
    path: string;
    to?: string;
    files: string[];
    bytes: number;
    directory?: boolean;
    directories?: string[];
    before?: string;
    after?: string;
  }[];
}

const verbs = { remove: '移入恢复区', create: '新增', write: '覆盖', move: '移动' };

export function FileReview({ raw, conversationId }: { raw: string; conversationId?: string | null }) {
  const bridge = window.__electron__?.fileReview;
  const [plan, setPlan] = useState<FilePreview>();
  const [selected, setSelected] = useState<number[]>([]);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState<{ id: string; count: number }>();
  const [restored, setRestored] = useState(false);
  const [notice, setNotice] = useState('');
  const groups = selected.map((i) => plan!.groups[i]!);
  const count = groups.reduce((n, g) => n + g.files.length, 0);
  const directories = groups.reduce((n, g) => n + (g.directories?.length ?? 0), 0);
  const bulk =
    groups.some((g) => g.directory) ||
    count >= 10 ||
    groups.reduce((n, g) => n + g.bytes, 0) >= 100 * 1024 * 1024;

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setNotice('');
    try {
      await fn();
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!bridge || !conversationId)
    return (
      <section className="file-review">
        <strong>文件变更草稿 · 未执行</strong>
        <p>请在桌面端原知识库会话中核对。这里只展示草稿，不改变运行时权限。</p>
        <CodeBlock lang="json" code={raw} />
      </section>
    );
  const decide = (indexes: number[]) =>
    act(async () => {
      const id = plan!.id;
      setPlan(undefined);
      setSelected([]);
      setAck(false);
      const batch = await bridge.decide(id, indexes);
      if (batch) setApplied(batch);
      else setNotice('本次草稿未执行。');
    });
  return (
    <section className="file-review" data-testid="file-review" aria-busy={busy}>
      <strong>AI 文件草稿 · {restored ? '已恢复' : applied ? '变更已保存' : '等待你核对'}</strong>
      {!applied && (
        <p>确认仅适用于本次草稿，不改变运行时权限。完全权限下，AI 仍可直接修改或删除文件。</p>
      )}
      {!plan && !applied && (
        <>
          <p>查看清单不会修改原件。</p>
          <button
            type="button"
            disabled={busy}
            data-testid="file-preview"
            onClick={() => act(async () => setPlan(await bridge.preview(conversationId, raw)))}
          >
            查看实际范围
          </button>
          <details>
            <summary>查看草稿</summary>
            <CodeBlock lang="json" code={raw} />
          </details>
        </>
      )}
      {plan && (
        <>
          <p>{plan.root}</p>
          {plan.groups.map((group, i) => (
            <div className="file-review-group" key={i}>
              <label>
                <input
                  type="checkbox"
                  data-testid="file-group"
                  checked={selected.includes(i)}
                  disabled={busy}
                  onChange={(e) => {
                    setSelected(e.target.checked ? [...selected, i] : selected.filter((x) => x !== i));
                    setAck(false);
                  }}
                />
                {verbs[group.op]} · {group.path}
                {group.to && ' → ' + group.to}
              </label>
              <details>
                <summary>
                  {group.files.length} 个文件
                  {!!group.directories?.length && `、${group.directories.length} 个文件夹`} · {group.bytes.toLocaleString()} 字节
                </summary>
                <pre>{[...(group.directories ?? []).map(dir => dir + '/'), ...group.files].join('\n')}</pre>
                {group.before !== undefined && (
                  <>
                    <strong>原内容</strong>
                    <pre>{group.before}</pre>
                  </>
                )}
                {group.after !== undefined && (
                  <>
                    <strong>草稿</strong>
                    <pre>{group.after}</pre>
                  </>
                )}
              </details>
            </div>
          ))}
          {bulk && (
            <label>
              <input
                type="checkbox"
                data-testid="file-ack"
                checked={ack}
                onChange={(e) => setAck(e.target.checked)}
              />
              我已核对整批操作和目录范围
            </label>
          )}
          <p>已选 {count} 个文件{directories > 0 && `、${directories} 个文件夹`}。未选中的项目保持原样。应用内可恢复 30 天。未核实有相同原件时，副本会继续保留在本机恢复区。</p>
          <div className="file-review-actions">
            <button type="button" disabled={busy} onClick={() => decide([])}>
              保留全部
            </button>
            <button
              type="button"
              data-testid="file-apply"
              disabled={busy || !selected.length || (bulk && !ack)}
              onClick={() => decide(selected)}
            >
              核对并确认所选操作
            </button>
          </div>
        </>
      )}
      {applied && !restored && (
        <>
          <p>本次处理了 {applied.count} 个文件。恢复时会检查后续修改。</p>
          <button
            type="button"
            data-testid="file-restore"
            disabled={busy}
            onClick={() =>
              act(async () => {
                if (await bridge.restore(applied.id)) setRestored(true);
              })
            }
          >
            恢复本次变更
          </button>
        </>
      )}
      {restored && <p data-testid="file-restored">已恢复原内容。</p>}
      <div role="status">{busy ? '正在核实文件状态…' : notice}</div>
    </section>
  );
}
