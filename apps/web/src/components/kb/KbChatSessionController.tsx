import type { ManagedTransportState } from '../../api/managed-events';
// apps/web/src/components/kb/KbChatSessionController.tsx
//
// 无 DOM 的会话 controller：持有该标签的 `useChatCore`（消息 / SSE 订阅 / 历史加载 /
// resumeRun），并把 imperative API 经 `registerApi` 交出去。渲染完全交给 `children`
// render-prop（面板 view / 全屏壳共用同一份状态）。此文件不渲染任何 DOM。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage as ContractChatMessage, ActivityInfo } from '@molio/contracts';
import { api } from '../../api/client';
import { useChatCore, type CreateRunContext, type ChatMessage } from '../../hooks/useChatCore';
import { kbChatSessionsStore, type ChatSessionTab } from '../../stores/kbChatSessionsStore';
import { chatRuntimeStore } from '../../stores/chatRuntimeStore';
import { splitMessageText } from '../../utils/messageText';
import { onboardingStore } from '../../stores/onboardingStore';
import { type PastedImage, buildAttachmentPrefix } from '../ChatComposer';
import { useI18n } from '../../i18n';
import { WIKI_QUERY_TRIGGER, deriveChatTitle, DIAGNOSE_DIRECTIVE, wrapDiagnoseDirective } from './kbChatPrompts';
import { isDiagnoseRequest } from '../../utils/diagnoseIntent';

export interface KbChatSessionApi {
  send: (text: string) => void;
  clear: () => void;
  /** 就地切换：把本会话内容替换为目标会话（更新 store conversationId + 清空 + 从 DB 加载）。 */
  loadConversation: (conversationId: string) => void;
  /** 中断正在跑的 run（daemon 侧 DELETE）。无 run 时是安全的 no-op。
   *  返回 Promise 以便调用方可 await —— 中断后立即重发时，必须先等 cancel 完成，
   *  否则 cancel 的收尾 setState 会覆盖新 run 的 running 状态（D3 并发写风险）。 */
  cancel: () => void | Promise<void>;
}

/** controller 交出去供 view 渲染的状态 + 动作集合（面板 / 全屏共用）。 */
export interface KbChatSessionState {
  transportState: ManagedTransportState;
  retryTransport: () => void;
  messages: ChatMessage[];
  isRunning: boolean;
  activity: ActivityInfo | null;
  conversationId: string | null;
  /** 会话在 daemon 里记录的所属库——存档/落库的真相源（标签上的 vaultId 只是打开时的活动库）。 */
  conversationVaultId: string | null | undefined;
  send: (text: string, opts?: { queueIfRunning?: boolean }) => void;
  cancel: () => void;
  submitToolResult: (toolUseId: string, content: string) => Promise<void>;
  regenerateLast: () => void;
  editAndResend: (messageId: string, newContent: string) => void;
  deleteMessages: (ids: string[]) => Promise<void> | void;
  /** 面板/全屏共用的发送包装：pastedImages 前缀 + qa 首轮 WIKI_QUERY_TRIGGER + selectedText */
  buildSend: (selectedText?: string | null, onSelectedTextConsumed?: () => void)
    => (text: string, pastedImages?: PastedImage[]) => void;
}

export interface KbChatSessionControllerProps {
  session: ChatSessionTab;
  agentId: string | null;
  /** 当前窗口的 vault 路径（run 的 cwd）。会话按库隔离 → 挂载着的会话必属当前库。 */
  vaultPath: string | null;
  onRunningChange: (sessionId: string, running: boolean) => void;
  /** wiki 完成 → tree refresh */
  onComplete?: () => void;
  /** 历史加载失败（如 404）→ 传入本会话 id，让面板只关报错的那个标签 */
  onLoadError?: (sessionId: string) => void;
  registerApi: (sessionId: string, api: KbChatSessionApi) => void;
  unregisterApi: (sessionId: string) => void;
  /** 把 chat 状态交出去供 view 渲染（render-prop，App 层 Provider 也用它） */
  children: (state: KbChatSessionState) => ReactNode;
}

function toChatMessage(m: ContractChatMessage): ChatMessage {
  return {
    id: m.id,
    role: m.role as 'user' | 'assistant',
    content: m.content,
    timestamp: m.timestamp,
    agentId: m.agentId,
    runId: m.runId,
    tools: m.tools as ChatMessage['tools'],
    usage: m.usage,
  };
}

export function KbChatSessionController({
  session, agentId, vaultPath,
  onRunningChange, onComplete, onLoadError, registerApi, unregisterApi, children,
}: KbChatSessionControllerProps) {
  const { t } = useI18n();

  const createRun = useCallback(async (ctx: CreateRunContext) => {
    if (!agentId) {
      throw new Error('No agent selected — please choose an agent before sending a message.');
    }
    const contractHistory = ctx.history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({
        id: m.id, role: m.role as 'user' | 'assistant', content: m.content,
        timestamp: m.timestamp, agentId: m.agentId, runId: m.runId,
        tools: m.tools, usage: m.usage,
      }));
    const result = await api.createRun({
      agentId,
      message: ctx.message,
      // 发送瞬间读 store 快照——pill 选择的模型对下一条消息即时生效
      model: chatRuntimeStore.getState().model ?? undefined,
      cwd: vaultPath ?? undefined,
      conversationId: ctx.conversationId ?? undefined,
      history: contractHistory.length > 0 ? contractHistory : undefined,
    });
    if (result.conversationId) {
      kbChatSessionsStore.updateSession(session.id, { conversationId: result.conversationId });
      const cur = kbChatSessionsStore.getSessions().find((s) => s.id === session.id);
      if (cur && cur.title === '新会话') {
        kbChatSessionsStore.updateSession(session.id, { title: deriveChatTitle(ctx.message) });
      }
    }
    return { runId: result.runId, conversationId: result.conversationId };
  }, [agentId, vaultPath, session.id]);

  // 重新生成 / 编辑重发（消息级工具条）也要走 controller：`useChatCore` 缺少 rewindResend
  // 时 regenerateLast / editAndResend 会直接 no-op（见 useChatCore.ts 的 `if (!rewindResend) return;`）。
  // 语义与旧 App 级 useChat 的 rewindResend 一致（createRun 的镜像：带 agentId/cwd/model）。
  const rewindResend = useCallback(async ({ conversationId, newContent }: { conversationId: string; newContent: string }) => {
    return api.rewindResend(conversationId, {
      newContent,
      agentId: agentId ?? undefined,
      cwd: vaultPath ?? undefined,
      model: chatRuntimeStore.getState().model ?? undefined,
    });
  }, [agentId, vaultPath]);

  const chat = useChatCore({ agentId, createRun, rewindResend, onComplete: session.mode === 'qa' ? undefined : onComplete });

  // POST 成功只表示已受理。历史回放、过程叙述、空回复和中途失败均不计入。
  const lastMessage = chat.messages.at(-1);
  useEffect(() => {
    if (session.mode !== 'qa' || !session.vaultId || lastMessage?.role !== 'assistant') return;
    if (onboardingStore.getState()?.status !== 'active') return;
    if (lastMessage.turnSucceeded && !lastMessage.error && splitMessageText(lastMessage).answer.trim()) {
      onboardingStore.markAsk();
    }
  }, [session.mode, session.vaultId, lastMessage]);

  // #6: 追踪最新消息数。DB 历史加载是异步的——若加载完成前用户已发送消息（乐观消息已入列），
  // 迟到的 setMessages 会覆盖掉乐观消息（conversationId 守卫拦不住：id 未变），这里用它做守卫。
  const messageCountRef = useRef(chat.messages.length);
  messageCountRef.current = chat.messages.length;

  // 隐式诊断指令（见 utils/diagnoseIntent.ts）同一会话只注入一次：首条命中后置位，
  // 后续消息（包括再次抱怨）不再包裹——重复注入只会让每条消息都顶着体检指令。
  // 用 ref 而非 state：buildSend 不因此重建（chat.messages 不进它的依赖数组）。
  // 历史加载的两条路径（挂载 + openConversation 就地切换）都要按 DB 内容回填标记，
  // 否则从历史打开一个诊断过的会话再抱怨，会被重复注入；clear（新会话）复位。
  const diagnosedRef = useRef(false);

  // api 注册：send/clear 通过 ref 转发到最新 chat 方法，api 对象稳定
  const sendRef = useRef(chat.send); sendRef.current = chat.send;
  const setMessagesRef = useRef(chat.setMessages); setMessagesRef.current = chat.setMessages;
  const cancelRef = useRef(chat.cancel); cancelRef.current = chat.cancel;
  const resetRef = useRef(chat.reset); resetRef.current = chat.reset;
  const resumeRef = useRef(chat.resumeRun); resumeRef.current = chat.resumeRun;
  const submitToolResultRef = useRef(chat.submitToolResult); submitToolResultRef.current = chat.submitToolResult;
  const regenerateRef = useRef(chat.regenerateLast); regenerateRef.current = chat.regenerateLast;
  const editRef = useRef(chat.editAndResend); editRef.current = chat.editAndResend;
  const deleteMessagesRef = useRef(chat.deleteMessages); deleteMessagesRef.current = chat.deleteMessages;
  // 防卸载后异步回调（maybeResume 的 listRuns）触发订阅
  const mountedRef = useRef(false);

  // 重挂载/切历史恢复：DB 加载后若该会话存在活跃 run（running/pending），重新订阅回放直播。
  // listRuns 失败 → 退化为静态历史（不阻塞加载）。守卫条件（末条是 user）在 resumeRun 内部。
  const maybeResume = useCallback(async (conversationId: string) => {
    try {
      const runs = await api.listRuns();
      if (!mountedRef.current) return;
      const active = runs.find((r) =>
        r.conversationId === conversationId && (r.status === 'running' || r.status === 'pending'));
      if (active) resumeRef.current({ runId: active.id });
    } catch { /* listRuns 失败 → 退化为静态历史 */ }
  }, []);

  // 挂载时从 DB 加载历史（异步，不用 initialMessages）。
  // 注意：不能用 loadedRef 挡住第二次执行 —— dev 下 StrictMode 会 mount→cleanup→mount，
  // 第一次调用被 cleanup 的 cancelled 丢弃后，第二次必须重跑 fetch，否则历史永远加载不出来。
  // 用 per-effect 的 cancelled 标志即可：StrictMode 下第二次调用是新 fetch 并正常完成。
  useEffect(() => {
    const loadedConversationId = session.conversationId;
    if (!loadedConversationId) return;
    let cancelled = false;
    // 全量导航/刷新（桌面端 reload、浏览器刷新）不会执行 React cleanup —— 在途的历史
    // 加载 fetch 会被中断并 reject，若此时触发 onLoadError → closeSession，会把正在恢复的
    // 会话标签永久清掉（persist 先于新页面写入空列表）。pagehide 在导航/刷新时必然触发，
    // 用它兜底把 cancelled 置真，中断的加载一律丢弃、不误关标签（方案 D 面板任意页面
    // 常驻挂载，恢复加载可能在任意页面进行）。
    const onPageHide = () => { cancelled = true; };
    window.addEventListener('pagehide', onPageHide);
    api.listConversationMessages(loadedConversationId)
      .then((msgs) => {
        if (cancelled) return;
        // #6: 用户在加载完成前已发送消息（messageCount > 0）→ 迟到的 setMessages 会覆盖乐观
        // 消息，直接丢弃 DB 历史（conversationId 守卫拦不住：id 未变）。
        if (messageCountRef.current > 0) return;
        // 竞态守卫：加载期间会话被 clear（conversationId 置 null）或指向新会话 → 丢弃迟到结果
        const cur = kbChatSessionsStore.getSessions().find((s) => s.id === session.id);
        if (!cur || cur.conversationId !== loadedConversationId) return;
        chat.setMessages(msgs.map(toChatMessage), loadedConversationId);
        diagnosedRef.current = msgs.some((m) => m.role === 'user' && m.content.startsWith(DIAGNOSE_DIRECTIVE));
        // 该会话存在活跃 run（回复进行中）→ 重新订阅回放直播，避免 UI 把 run 弄丢
        void maybeResume(loadedConversationId);
        const firstUser = msgs.find((m) => m.role === 'user');
        // 只在该会话标题仍是占位（新会话/加载中）时派生 —— 用户重命名过的不被历史加载覆盖
        const curTitle = kbChatSessionsStore.getSessions().find((s) => s.id === session.id)?.title;
        if (firstUser && session.mode === 'qa' && (curTitle === '新会话' || curTitle === '加载中…')) {
          kbChatSessionsStore.updateSession(session.id, { title: deriveChatTitle(firstUser.content) });
        }
      })
      .catch(() => { if (!cancelled) onLoadError?.(session.id); });
    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', onPageHide);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 会话线程绑定 vault（run 的 cwd）。**切库不再重置会话血统** ——
  // 会话标签已按库隔离（见 kbChatSessionsStore.sessionsOfVault）：切到别的库时，
  // 别的库的会话根本不挂载（provider 只渲染当前库的 controller），本会话随之卸载；
  // 切回来时重新挂载并按 conversationId 从 DB 拉历史，内容原样回来。
  //
  // 旧实现在这里检测到 vault 变化就 reset()（清消息 + 清 conversationId + 改写 vaultId），
  // 后果有两个：① 旧库的标签留在新库的标签栏里却查不到内容（用户报障）；
  // ② vault 对象晚一步就位（vaultPath 由 null 变成真实路径）也会误判成「切库」，
  // 把刚建的会话内容清掉。现在这两条都不成立了。

  // 会话所属库：daemon 里 conversations.vault_id 才是真相源。标签上的 vaultId
  // 是「打开时」的活动库——历史会话跨库打开（历史页不切库）时就对不上了。
  // 题卡按它取库（存为题库 / 解析库内图片 / 答题落库），错了会把文件存进别人库。
  // 挂在 conversationId 上而不是挂载时取一次：首轮发消息才创建 conversation，
  // 那时没有加载动作会触发取库。
  // null 表示已确认无绑定库。undefined 表示尚未核实，禁止按上一次会话或活动库写实验。
  const [owner, setOwner] = useState<{ id: string; vaultId: string | null }>();
  const conversationVaultId = !chat.conversationId ? null
    : owner?.id === chat.conversationId ? owner.vaultId : undefined;
  useEffect(() => {
    const id = chat.conversationId;
    if (!id) {
      setOwner(undefined);
      return;
    }
    let cancelled = false;
    api.getConversation(id)
      .then((conversation) => {
        if (!cancelled) setOwner({ id, vaultId: conversation.vaultId ?? null });
      })
      .catch(() => {
        if (!cancelled) setOwner(undefined);
      });
    return () => { cancelled = true; };
  }, [chat.conversationId]);

  // running 上报（驱动 wiki 互斥判断 + 关闭确认）
  useEffect(() => { onRunningChange(session.id, chat.isRunning); }, [chat.isRunning, session.id, onRunningChange]);

  const apiObj = useMemo<KbChatSessionApi>(() => ({
    send: (text) => sendRef.current(text),
    clear: () => {
      setMessagesRef.current([], null);
      diagnosedRef.current = false;
      kbChatSessionsStore.updateSession(session.id, { conversationId: null });
    },
    // 就地切换（历史打开不走新标签）：更新 store conversationId → 清空当前 → 从 DB 加载。
    // store 的 openConversation 已把 conversationId 换成目标值，这里负责真正加载内容。
    loadConversation: (conversationId) => {
      kbChatSessionsStore.updateSession(session.id, { conversationId, title: '加载中…' });
      setMessagesRef.current([], conversationId);
      api.listConversationMessages(conversationId)
        .then((msgs) => {
          // 竞态守卫：切换期间又被切换/清除 → 丢弃迟到结果
          const cur = kbChatSessionsStore.getSessions().find((s) => s.id === session.id);
          if (!cur || cur.conversationId !== conversationId) return;
          chat.setMessages(msgs.map(toChatMessage), conversationId);
          diagnosedRef.current = msgs.some((m) => m.role === 'user' && m.content.startsWith(DIAGNOSE_DIRECTIVE));
          // 切到的历史会话若正在生成 → 恢复直播（与重挂载同一启发式）
          void maybeResume(conversationId);
          const firstUser = msgs.find((m) => m.role === 'user');
          // 只在该会话标题仍是占位（新会话/加载中）时派生 —— 用户重命名过的不被历史加载覆盖
          const curTitle = kbChatSessionsStore.getSessions().find((s) => s.id === session.id)?.title;
          if (firstUser && session.mode === 'qa' && (curTitle === '新会话' || curTitle === '加载中…')) {
            kbChatSessionsStore.updateSession(session.id, { title: deriveChatTitle(firstUser.content) });
          }
        })
        .catch(() => onLoadError?.(session.id));
    },
    cancel: () => cancelRef.current(),
  }), [session.id, onLoadError, maybeResume]);
  useEffect(() => {
    registerApi(session.id, apiObj);
    return () => unregisterApi(session.id);
  }, [session.id, apiObj, registerApi, unregisterApi]);

  // 卸载时关闭 SSE（不 cancel run —— 后台任务继续跑，仅断开订阅，防 EventSource 泄漏/卸载后 setState）
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetRef.current();
    };
  }, []);

  // 面板/全屏共用的发送包装：原样搬自旧 KbChatSession.handleSend
  const buildSend = useCallback(
    (selectedText?: string | null, onSelectedTextConsumed?: () => void) =>
      (text: string, pastedImages?: PastedImage[]) => {
        // Inline @/skill refs in `text` were already expanded by ChatComposer.
        const prefix = buildAttachmentPrefix(pastedImages ?? []);
        let message = text;
        if (prefix) message = `${prefix}\n\n${message || ''}`;
        if (selectedText) {
          message = `${t('kb.fileChatContextPrefix')}\n> ${selectedText}\n\n${message}`;
          onSelectedTextConsumed?.();
        }
        const isFirstTurn = chat.conversationId == null;
        const wrapped = session.mode === 'qa' && isFirstTurn ? WIKI_QUERY_TRIGGER(message) : message;
        // 隐式诊断触发（仅 qa 模式）：故障抱怨包上体检指令再发。判定看用户原文
        // `message`，注入在既有包装 `wrapped` 之外——指令在最外层、独占首行，
        // 展示层 stripDiagnoseDirective 先剥它、再剥 wiki-query 触发语。
        let outgoing = wrapped;
        if (session.mode === 'qa' && !diagnosedRef.current && isDiagnoseRequest(message)) {
          outgoing = wrapDiagnoseDirective(outgoing);
          diagnosedRef.current = true;
        }
        sendRef.current(outgoing, { queueIfRunning: true });
      },
    [t, session.mode, chat.conversationId],
  );

  const state = useMemo<KbChatSessionState>(() => ({
    transportState: chat.transportState,
    retryTransport: chat.retryTransport,
    messages: chat.messages,
    isRunning: chat.isRunning,
    activity: chat.activity ?? null,
    conversationId: chat.conversationId ?? null,
    conversationVaultId,
    send: (text, opts) => {
      sendRef.current(text, opts);
    },
    cancel: () => { void cancelRef.current(); },
    submitToolResult: (toolUseId, content) => submitToolResultRef.current(toolUseId, content),
    regenerateLast: () => { void regenerateRef.current(); },
    editAndResend: (messageId, newContent) => { void editRef.current(messageId, newContent); },
    deleteMessages: (ids) => deleteMessagesRef.current(ids),
    buildSend,
  }), [
    chat.messages, chat.isRunning, chat.activity, chat.conversationId, conversationVaultId, chat.transportState, chat.retryTransport, buildSend, session.mode,
  ]);

  return <>{children(state)}</>;
}
