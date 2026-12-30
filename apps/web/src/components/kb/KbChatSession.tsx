// apps/web/src/components/kb/KbChatSession.tsx
//
// 面板态的会话【视图】：从 App 层 `KbChatSessionsProvider` 的 context 取本标签的状态，
// 渲染成 `ChatSessionView`。无 DOM 的状态/逻辑（useChatCore / 历史加载 / resumeRun /
// API 注册）在 `KbChatSessionController.tsx`，由 Provider 常驻挂载 —— 本文件只负责
// 面板特有的外壳类名、空态/选中预览、以及发送包装所需的 selectedText。
import { useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { ChatIcon, RobotIcon } from '../icons';
import { ChatSessionView } from '../ChatSessionView';
import { messageSelectionStore } from '../../stores/messageSelectionStore';
import { useCurrentContext } from '../../stores/currentContextStore';
import { useChatAgentId } from '../../stores/chatRuntimeStore';
import { onboardingStore } from '../../stores/onboardingStore';
import { type FileRef } from '../ChatComposer';
import { useI18n } from '../../i18n';
import type { ChatSessionTab } from '../../stores/kbChatSessionsStore';
import { kbChatSessionsStore, sessionComposerKey, sessionComposerMountKey } from '../../stores/kbChatSessionsStore';
import { useKbChatSessionState } from './KbChatSessionsProvider';

interface KbChatSessionViewProps {
  session: ChatSessionTab;
  /** 面板里非活动标签渲染为 display:none；由调用方给（`/chat` 恒为 true）。
   *  调用方已把 panelOpen 计入：面板收起时全部 false —— 由此驱动滚动记忆的
   *  「变为可见才恢复」，全屏里读到的位置得以在退回面板时带回来。 */
  active: boolean;
  /** 就此提问带入的选中文本（瞬态，首条消息消费）——只影响 view 的 buildSend 调用 */
  selectedText?: string | null;
  onSelectedTextConsumed?: () => void;
}

export function KbChatSession({
  session, active, selectedText, onSelectedTextConsumed,
}: KbChatSessionViewProps) {
  const { t } = useI18n();
  // 状态来自 App 层 Provider 的 controller（同一标签在面板 / `/chat` 共用一份 core）。
  // 首次渲染尚未 publish → null，bridge 的 effect 随后上报并触发重渲染。
  const state = useKbChatSessionState(session.id);
  // 引导的保存步：问答已完成、回答存回还没做。此时把最后一条回答的保存按钮
  // 常显 + 加文字标签——工具条默认 hover 才出现且只有图标，首次使用者找不到。
  const onboarding = useSyncExternalStore(
    onboardingStore.subscribe,
    onboardingStore.getState,
    onboardingStore.getState,
  );
  const agentId = useChatAgentId();
  const context = useCurrentContext();
  const guiding = onboarding?.status === 'active' && session.mode === 'qa';
  const latest = state?.messages.at(-1);
  const saveHint = guiding && onboarding.steps.ask && !onboarding.steps.save
    && latest?.role === 'assistant' && !!latest.turnSucceeded && !latest.error;

  const vaultId = session.vaultId;
  const sampleFiles = vaultId && context.vault?.id === vaultId && context.filePath === session.filePath
    ? context.sampleFiles : null;
  const firstQuestion = guiding && !onboarding.steps.ask && agentId && !selectedText
    ? sampleFiles && vaultId
      ? {
          label: t('kb.onboarding.sampleSuggest'),
          text: t('kb.onboarding.sampleQuestion'),
          refs: sampleFiles.map(filePath => ({ vaultId, filePath })),
        }
      : { label: t('kb.onboarding.suggest'), text: t('kb.onboarding.question') }
    : undefined;

  const initialFileRefs: FileRef[] =
    session.mode === 'qa' && session.filePath && session.vaultId
      ? [{ vaultId: session.vaultId, filePath: session.filePath }]
      : [];

  return (
    <div className="file-chat-session" style={{ display: active ? undefined : 'none' }} data-testid="kb-chat-session">
      {state && (
        <ChatSessionView
          messages={state.messages}
          isRunning={state.isRunning}
            transportState={state.transportState}
            onRetryTransport={state.retryTransport}
          activity={state.activity}
          conversationId={state.conversationId}
          conversationVaultId={state.conversationVaultId}
          onSend={state.buildSend(selectedText, onSelectedTextConsumed)}
          onSubmitForm={(text) => state.send(text)}
          onCancel={state.cancel}
          onSubmitToolResult={state.submitToolResult}
          onRegenerate={state.regenerateLast}
          onEdit={state.editAndResend}
          onContinue={() => state.send('继续')}
          onRequestDelete={(id) => messageSelectionStore.enterSelection(id, state.messages)}
          onDeleteMessages={state.deleteMessages}
          // 只有活动标签是勾选态宿主：非活动标签（display:none）不得用自己消息集裁剪
          // 全局单例里的选中 id，否则后台会话流式输出会清空当前会话的勾选态。
          pruneSelection={active}
          // mountKey 带 filePath：会话被重新指向新文件时（显式问答 / 打开的文件切换），
          // 重挂载 composer 让 initialFileRefs 重新播种引用 chip —— 否则 store 变了、
          // 挂载过的输入框永远不更新。
          // chip 缓存与草稿都按会话 id（sessionComposerKey）分桶：chip 缓存自带
          // 「由哪篇文档播种」标记，同一文档（面板 ⇄ 全屏）沿用摘除取舍，换文档重新播种；
          // 草稿则无论怎么切都不吞没发送前的文字。缓存不得比对话界面活得久——否则在 A
          // 摘掉 chip 后关掉对话再回来会永远没有 chip。
          saveHint={saveHint}
          firstQuestion={firstQuestion}
          composerDisabled={!agentId}
          // 两个 key 与全屏态（HomePage）共用同一真值源（见 kbChatSessionsStore）——R5 要求逐字一致。
          composerMountKey={sessionComposerMountKey(session.id, session.filePath)}
          composerKey={sessionComposerKey(session.id)}
          composerInitialFileRefs={initialFileRefs}
          // 可见性真相源：驱动滚动记忆的恢复时机（false→true 时落位）
          active={active}
          // 消息导航 rail：KB 问答会话（面板形态）启用
          messageRail
          // 面板保留既有 DOM 结构/类名与空态（空态含「就此提问」的选中文本预览）
          logClassName="file-chat-messages"
          composerBarClassName="file-chat-input"
          emptyState={
            <div className="file-chat-empty">
              <div className="file-chat-empty-icon">{session.mode === 'qa' ? <ChatIcon size={36} /> : <RobotIcon size={36} />}</div>
              {session.mode === 'qa' && !agentId ? (
                <>
                  <p>{t('home.noAgent')}</p>
                  <Link
                    to="/settings?tab=runtimes"
                    data-testid="kb-chat-runtime-settings"
                    onClick={() => kbChatSessionsStore.setPanelOpen(false)}
                  >
                    {t('kb.onboarding.actionConfigureAi')}
                  </Link>
                </>
              ) : (
                <p>{session.mode === 'qa' ? t('fileChat.ready') : t('kb.chatStarting')}</p>
              )}
              {session.mode === 'qa' && selectedText && (
                <div className="file-chat-selected-preview" data-testid="kb-chat-selected-preview">
                  <div className="file-chat-selected-label">{t('fileChat.selection')}</div>
                  <blockquote>{selectedText}</blockquote>
                </div>
              )}
            </div>
          }
        />
      )}
    </div>
  );
}
