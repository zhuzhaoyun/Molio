import { useState, useCallback } from 'react';
import { api } from '../api/client';
import { useActiveVaultId } from '../stores/vaultStore';
import { useI18n } from '../i18n';
import { splitMultiFilePrefix, fileRefChipLabel } from './composerFileRefs';
import { MessageToolbar, type ToolbarAction } from './MessageToolbar';
import { useSelectMode, useIsSelected } from '../stores/messageSelectionStore';
import { MessageCheckbox } from './MessageCheckbox';
import { stripWikiQueryTrigger, stripDiagnoseDirective } from './kb/kbChatPrompts';
import type { ChatMessage } from '../hooks/useChatCore';

interface Props {
  message: ChatMessage;
  isLast?: boolean;
  /** Edit-and-resend. If absent, the edit button is hidden. */
  onEdit?: (messageId: string, newContent: string) => void;
  /** Request to delete (opens selection mode with this message's pair). */
  onRequestDelete?: (id: string) => void;
  /** Disable actions while a run is in progress. */
  disabled?: boolean;
}

/**
 * A path is safe to turn into a vault raw-file URL only when it is a plain
 * relative path. Reject anything that looks like a URL scheme (javascript:,
 * data:, etc.) — when vaultId is absent we would otherwise feed the raw value
 * straight into href/src, enabling script execution from stored/restored
 * message content.
 */
function isSafeImagePath(filePath: string): boolean {
  // Disallow an explicit scheme (contains a colon before any slash).
  return !/(^[a-z][a-z0-9+.-]*:)/i.test(filePath);
}

// Split content by markdown image syntax ![image](path) and render actual images.
// vaultId is passed in (from a reactive hook in the component) so the message
// re-renders when the active vault changes — reading the store imperatively
// during render yields stale URLs.
function renderContent(content: string, vaultId: string | null, t: (key: string) => string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  const regex = /!\[image\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(content)) !== null) {
    // Text before the image
    if (match.index > lastIndex) {
      const text = content.slice(lastIndex, match.index).trim();
      if (text) {
        parts.push(<span key={key++}>{text}</span>);
      }
    }

    const filePath = match[1];

    // Only render an image when we can resolve it to a safe vault URL. If
    // there is no active vault or the path looks like a URL scheme, render the
    // raw markdown as plain text instead of risking javascript:/data: URLs.
    if (!vaultId || !isSafeImagePath(filePath)) {
      parts.push(<span key={key++}>{match[0]}</span>);
      lastIndex = match.index + match[0].length;
      continue;
    }

    const imgUrl = api.rawFileUrl(vaultId, filePath);
    parts.push(
      <a
        key={key++}
        href={imgUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="user-image-link"
        data-testid="user-image"
      >
        <img src={imgUrl} alt={filePath} className="user-image" />
        <span className="user-image-view">{t('userMessage.viewOriginal')} ↗</span>
      </a>,
    );

    lastIndex = match.index + match[0].length;
  }

  // Remaining text after last image
  if (lastIndex < content.length) {
    const text = content.slice(lastIndex).trim();
    if (text) {
      parts.push(<span key={key++}>{text}</span>);
    }
  }

  // If no images found, return plain text
  if (parts.length === 0) return content;

  return parts;
}

export function UserMessage({ message, isLast, onEdit, onRequestDelete, disabled }: Props) {
  const vaultId = useActiveVaultId();
  const { t } = useI18n();
  const selectMode = useSelectMode();
  const selected = useIsSelected(message.id);
  const [editing, setEditing] = useState(false);
  // KB 问答首轮消息体可能带两类发给 agent 的指令前缀：诊断指令（故障抱怨自动
  // 包裹，最外层）与 wiki-query 触发语——展示/复制/编辑只应见到用户自己的话；
  // 消息体保持原样，不动存储与发送。先剥外层诊断指令、再剥触发语。
  const displayContent = stripWikiQueryTrigger(stripDiagnoseDirective(message.content));
  const [draft, setDraft] = useState(displayContent);
  // 整卷交卷消息（提交判卷：《…》开头）默认紧凑一行：多题卷的协议墙
  // （N × 题干+评分点+指纹行）在消息流里是纯噪音，展开态保全文。
  // 编辑/复制仍用全文（isLast 的编辑入口不折叠）。
  const isPaperSubmission = displayContent.startsWith('提交判卷：《');
  const [paperExpanded, setPaperExpanded] = useState(false);

  const files = splitMultiFilePrefix(displayContent);
  const rendered = renderContent(files?.text ?? displayContent, vaultId, t);
  const paperSummary = isPaperSubmission
    ? (() => {
      const firstLine = displayContent.split('\n', 1)[0] ?? displayContent;
      const subjectCount = (displayContent.match(/【大题作答·第\d+题】/g) ?? []).length;
      return subjectCount > 0
        ? `${firstLine} · ${t('quiz.paperSummary', { n: subjectCount })}`
        : firstLine;
    })()
    : '';

  const startEdit = useCallback(() => {
    if (selectMode) return;
    setDraft(displayContent);
    setEditing(true);
  }, [displayContent, selectMode]);

  const cancelEdit = useCallback(() => {
    setDraft(displayContent);
    setEditing(false);
  }, [displayContent]);

  const saveEdit = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed) return; // empty save disabled in UI
    setEditing(false);
    onEdit?.(message.id, trimmed);
  }, [draft, onEdit, message.id]);

  const actions: ToolbarAction[] = [
    {
      key: 'copy', label: '复制', testid: 'msg-copy-btn',
      text: displayContent, onClick: () => {},
    },
  ];
  if (onEdit && isLast) {
    actions.push({
      key: 'edit', label: '编辑', testid: 'msg-edit-btn',
      text: '', onClick: startEdit,
    });
  }

  return (
    <div
      className={`msg user${selectMode ? ' select-mode' : ''}${selected ? ' selected' : ''}`}
      data-testid="user-message"
    >
      <div className="role">
        <span className="msg-time">{formatTime(message.timestamp)}</span>
        {message.queued && (
          <span className="msg-queued-badge" data-testid="msg-queued-badge">
            <span className="msg-queued-dot" />
            {t('userMessage.queued')}
          </span>
        )}
      </div>

      {selectMode && <MessageCheckbox id={message.id} />}
      {editing ? (
        <div className="user-edit">
          <textarea
            data-testid="msg-edit-textarea"
            className="user-edit-input"
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            rows={Math.min(10, Math.max(2, draft.split('\n').length))}
          />
          <div className="user-edit-actions">
            <button data-testid="msg-edit-cancel" className="user-edit-cancel" onClick={cancelEdit}>
              {t('common.cancel')}
            </button>
            <button
              data-testid="msg-edit-save"
              className="user-edit-save"
              onClick={saveEdit}
              disabled={!draft.trim() || disabled}
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      ) : isPaperSubmission && !paperExpanded && !selectMode ? (
        <>
          <div className="user-text" data-testid="paper-bubble-summary">
            <span>{paperSummary}</span>
            <button
              type="button"
              className="bubble-compact-toggle"
              data-testid="paper-bubble-expand"
              onClick={() => setPaperExpanded(true)}
            >
              {t('quiz.paperExpand')} ▾
            </button>
          </div>
          {!selectMode && (
            <MessageToolbar
              actions={actions}
              overflow={onRequestDelete ? [{
                key: 'delete', label: '删除', testid: 'overflow-item-delete',
                text: '', onClick: () => onRequestDelete(message.id),
              }] : undefined}
            />
          )}
        </>
      ) : (
        <>
          <div className="user-text">
            {files && (
              <span className="user-file-refs">
                {files.paths.map((path, index) => (
                  <span key={index} title={path} data-testid="message-file-ref">{fileRefChipLabel(path)}</span>
                ))}
              </span>
            )}
            {rendered}
            {isPaperSubmission && (
              <button
                type="button"
                className="bubble-compact-toggle"
                data-testid="paper-bubble-expand"
                onClick={() => setPaperExpanded(false)}
              >
                {t('quiz.paperCollapse')} ▴
              </button>
            )}
          </div>
          {!selectMode && (
            <MessageToolbar
              actions={actions}
              overflow={onRequestDelete ? [{
                key: 'delete', label: '删除', testid: 'overflow-item-delete',
                text: '', onClick: () => onRequestDelete(message.id),
              }] : undefined}
            />
          )}
        </>
      )}
    </div>
  );
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
