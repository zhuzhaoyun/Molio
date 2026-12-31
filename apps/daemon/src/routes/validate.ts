/**
 * Daemon HTTP 路由层 JSON 入参边界窄化工具（零外部依赖，兼容 --frozen-lockfile）。
 *
 * 统一拦截损坏 JSON、null、顶层数组以及字段原始类型错误，在系统边界直接返回
 * 400 BAD_REQUEST，杜绝裸 `c.req.json<T>()` 将非法运行时值放进业务逻辑与 SQLite。
 */
import type { Context } from 'hono';
import type { ChatMessage, ToolEvent } from '@molio/contracts';

export type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: Response };

export function badRequest(c: Context, message: string): Response {
  return c.json({ error: { code: 'BAD_REQUEST', message } }, 400);
}

export async function parseJsonRecord(
  c: Context,
): Promise<ParseResult<Record<string, unknown>>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: badRequest(c, 'Invalid JSON body') };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, response: badRequest(c, 'JSON body must be an object') };
  }
  return { ok: true, data: raw as Record<string, unknown> };
}

/**
 * 解析可选 JSON 对象请求体：仅当请求体完全为空（0 字节或纯空白）时返回 `{}`，
 * 任何损坏 JSON、顶层 `null`、数组或原始值均返回 400 BAD_REQUEST。
 */
export async function parseOptionalJsonRecord(
  c: Context,
): Promise<ParseResult<Record<string, unknown>>> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, response: badRequest(c, 'Invalid request body') };
  }
  if (text.trim() === '') {
    return { ok: true, data: {} };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, response: badRequest(c, 'Invalid JSON body') };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, response: badRequest(c, 'JSON body must be an object') };
  }
  return { ok: true, data: raw as Record<string, unknown> };
}

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

export function isNonBlankString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isOptionalString(v: unknown): v is string | undefined {
  return v === undefined || typeof v === 'string';
}

export function isOptionalFiniteNumber(v: unknown): v is number | undefined {
  return v === undefined || (typeof v === 'number' && Number.isFinite(v));
}

export function isNullableString(v: unknown): v is string | null | undefined {
  return v === undefined || v === null || typeof v === 'string';
}

export function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((item) => typeof item === 'string' && item.length > 0);
}

function isNullableFiniteNumber(v: unknown): v is number | null | undefined {
  return v === null || isOptionalFiniteNumber(v);
}

function isValidToolEvent(v: unknown): v is ToolEvent {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  if (!isNonEmptyString(rec['id']) || typeof rec['name'] !== 'string') return false;
  if (!isOptionalString(rec['result'])) return false;
  if (rec['isError'] !== undefined && typeof rec['isError'] !== 'boolean') return false;
  if (rec['status'] !== 'running' && rec['status'] !== 'done' && rec['status'] !== 'error') return false;
  return true;
}

function isValidChatUsage(v: unknown): boolean {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  return (
    isNullableFiniteNumber(rec['input']) &&
    isNullableFiniteNumber(rec['output']) &&
    isNullableFiniteNumber(rec['cost'])
  );
}

/**
 * 严格对齐 `@molio/contracts` 中 `ChatMessage` 契约：
 * - 必填字段：`id`（非空 string）、`role`（user|assistant|system）、`content`（string）、`timestamp`（有限 number）
 * - 可选字段：`agentId`、`runId`、`thinking`、`tools`（`ToolEvent[]`）、`usage`
 */
export function isValidChatMessage(v: unknown): v is ChatMessage {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  if (!isNonEmptyString(rec['id'])) return false;
  if (rec['role'] !== 'user' && rec['role'] !== 'assistant' && rec['role'] !== 'system') {
    return false;
  }
  if (typeof rec['content'] !== 'string') return false;
  if (typeof rec['timestamp'] !== 'number' || !Number.isFinite(rec['timestamp'])) {
    return false;
  }
  if (!isOptionalString(rec['agentId']) || !isOptionalString(rec['runId']) || !isOptionalString(rec['thinking'])) {
    return false;
  }
  if (rec['tools'] !== undefined && (!Array.isArray(rec['tools']) || !rec['tools'].every(isValidToolEvent))) {
    return false;
  }
  if (rec['usage'] !== undefined && !isValidChatUsage(rec['usage'])) {
    return false;
  }
  return true;
}

export function isValidChatHistory(v: unknown): v is ChatMessage[] {
  return Array.isArray(v) && v.every(isValidChatMessage);
}
