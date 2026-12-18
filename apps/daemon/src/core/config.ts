import * as fs from 'node:fs';
import * as path from 'node:path';
import { molioDataDir, runtimeHome } from './data-dir.js';
import { AI_PERMISSION_MODES } from '@molio/contracts';
import type { AiPermissionMode } from '@molio/contracts';

/**
 * Compute config paths lazily so tests that override `process.env.USERPROFILE`
 * (to point at a temp dir) actually redirect reads/writes — evaluating these
 * at module-load time would freeze them to the developer's real home before
 * the test's beforeEach runs.
 */
function configDir(): string {
  // MOLIO_DATA_DIR（见 core/data-dir.ts）：E2E 洁净数据目录——config.json 与
  // app.sqlite 同迁，测试读写 agent/provider 配置不再落到用户真实 ~/.molio。
  // claudeDir（~/.claude）刻意不跟随：读取真实 CC Switch 配置是功能语义。
  return molioDataDir();
}
function configFile(): string {
  return path.join(configDir(), 'config.json');
}
function claudeDir(): string {
  return runtimeHome('claude');
}
function claudeSettingsFile(): string {
  return path.join(claudeDir(), 'settings.json');
}
const CLAUDE_MANAGED_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_MODEL',
]);

/**
 * Hermes provider hint and legacy Codex metadata. New Codex settings are
 * private to codex-settings.ts and never enter the general config API.
 */
export interface AgentProviderMeta {
  presetId?: string;
  baseUrl?: string;
  model?: string;
  wireApi?: string;
}

export interface AgentConfig {
  binaryPath?: string;
  env?: Record<string, string>;
  provider?: AgentProviderMeta;
}

export interface WeixinConfig {
  enabled?: boolean;
  baseUrl?: string;
  cdnBaseUrl?: string;
  credentialsPath?: string;
  defaultAgentId?: string;
  defaultCwd?: string;
}

export interface FeishuConfig {
  enabled?: boolean;
  appId?: string;
  appSecret?: string;
  /** Default https://open.feishu.cn — override only for Lark int'l / self-hosted gateways. */
  baseUrl?: string;
  credentialsPath?: string;
  defaultAgentId?: string;
  defaultCwd?: string;
}

export interface AppConfig {
  agents: Record<string, AgentConfig>;
  defaultCwd?: string;
  defaultAgentId?: string;
  locale?: string;
  weixin?: WeixinConfig;
  feishu?: FeishuConfig;
  /** Preloading preferences — dismissed skills the user doesn't want prompted about. */
  preload?: {
    dismissed: string[];
  };
  /** 向量模型预载偏好（切片③）——用户点「跳过」后不再自动下载/建索引。 */
  vecModel?: {
    dismissed?: boolean;
  };
  /**
   * AI 权限模式（docs/2026-12-18-ai-permission-modes-design.md）。
   * 缺省/非法一律按 full（并记 warn 日志）；改动只影响之后新发起的任务。
   */
  aiPermissionMode?: AiPermissionMode;
}

const DEFAULT_CONFIG: AppConfig = {
  agents: {},
};

interface ClaudeSettingsFile {
  env?: Record<string, unknown>;
  [key: string]: unknown;
}

export function loadConfig(): AppConfig {
  try {
    const file = configFile();
    if (!fs.existsSync(file)) {
      return { ...DEFAULT_CONFIG };
    }
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      agents: { ...DEFAULT_CONFIG.agents, ...(parsed.agents || {}) },
    };
  } catch (err) {
    console.error('Failed to load config:', err);
    return { ...DEFAULT_CONFIG };
  }
}

/**
 * 读取生效的 AI 权限模式。每次调用重读 config.json（loadConfig 无缓存），
 * 缺省/非法值一律回退 full 并记一条 warn——绝不因配置被手工改坏而拒绝服务。
 */
export function getAiPermissionMode(): AiPermissionMode {
  const value = loadConfig().aiPermissionMode;
  if (value === undefined || value === null) return 'full';
  if ((AI_PERMISSION_MODES as readonly string[]).includes(value)) return value;
  console.warn(`[config] aiPermissionMode 非法值 "${String(value)}"，按 full 处理。`);
  return 'full';
}

export function saveConfig(config: AppConfig): void {
  try {
    const dir = configDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const file = configFile();
    const tmpFile = file + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(config, null, 2), 'utf8');
    fs.renameSync(tmpFile, file);
  } catch (err) {
    console.error('Failed to save config:', err);
    throw err;
  }
}

/**
 * Merge a partial config update with the existing config.
 * Preserves agent and weixin configurations that are absent from the partial.
 */
export function mergeConfig(partial: Partial<AppConfig>): AppConfig {
  const existing = loadConfig();
  return {
    ...existing,
    ...partial,
    agents: {
      ...existing.agents,
      ...(partial.agents ?? {}),
    },
    weixin: partial.weixin !== undefined
      ? { ...(existing.weixin ?? {}), ...partial.weixin }
      : existing.weixin,
    feishu: partial.feishu !== undefined
      ? { ...(existing.feishu ?? {}), ...partial.feishu }
      : existing.feishu,
    preload: partial.preload !== undefined
      ? { ...(existing.preload ?? { dismissed: [] }), ...partial.preload }
      : existing.preload,
    vecModel: partial.vecModel !== undefined
      ? { ...(existing.vecModel ?? {}), ...partial.vecModel }
      : existing.vecModel,
  };
}

export function getAgentConfig(agentId: string): AgentConfig {
  const config = loadConfig();
  const base = config.agents[agentId] || {};
  if (agentId !== 'claude') return base;

  const legacyEnv = pickClaudeManagedEnv(base.env);
  const claudeEnv = loadClaudeSettingsEnv();
  if (!claudeEnv && Object.keys(legacyEnv).length > 0) {
    tryMigrateClaudeEnv(config, legacyEnv);
  } else if (claudeEnv && Object.keys(legacyEnv).length > 0) {
    tryCleanupClaudeEnvFromMolioConfig(config);
  }

  const effectiveClaudeEnv = loadClaudeSettingsEnv() ?? legacyEnv;
  const localEnv = omitClaudeManagedEnv(base.env);
  if (Object.keys(effectiveClaudeEnv).length === 0) {
    return localEnv ? { ...base, env: localEnv } : { ...base, env: undefined };
  }

  return {
    ...base,
    env: {
      ...(localEnv ?? {}),
      ...effectiveClaudeEnv,
    },
  };
}

export function setAgentConfig(agentId: string, agentConfig: AgentConfig): void {
  const config = loadConfig();
  if (agentId === 'claude') {
    saveClaudeSettingsEnv(agentConfig.env ?? {});
    config.agents[agentId] = {
      ...agentConfig,
      env: omitClaudeManagedEnv(agentConfig.env),
    };
  } else {
    config.agents[agentId] = agentConfig;
  }
  saveConfig(config);
}

export function buildAgentEnv(agentId: string, agentConfig: AgentConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  if (agentConfig.env) Object.assign(env, agentConfig.env);
  if (agentConfig.binaryPath) {
    env[`${agentId.toUpperCase()}_BIN`] = agentConfig.binaryPath;
  }
  return env;
}

function loadClaudeSettingsEnv(): Record<string, string> | null {
  const settings = readJsonFile<ClaudeSettingsFile>(claudeSettingsFile());
  if (!settings?.env || typeof settings.env !== 'object') return null;

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings.env)) {
    if (!CLAUDE_MANAGED_ENV_KEYS.has(key)) continue;
    if (typeof value === 'string') env[key] = value;
  }
  return Object.keys(env).length > 0 ? env : null;
}

function saveClaudeSettingsEnv(agentEnv: Record<string, string>): void {
  const settingsFile = claudeSettingsFile();
  const settings = readJsonFile<ClaudeSettingsFile>(settingsFile) ?? {};
  const existingEnv = settings.env && typeof settings.env === 'object'
    ? { ...settings.env }
    : {};

  for (const key of CLAUDE_MANAGED_ENV_KEYS) {
    delete existingEnv[key];
  }

  for (const [key, value] of Object.entries(agentEnv)) {
    if (!CLAUDE_MANAGED_ENV_KEYS.has(key)) continue;
    if (typeof value === 'string' && value.trim() !== '') {
      existingEnv[key] = value;
    }
  }

  const nextSettings: ClaudeSettingsFile = { ...settings };
  if (Object.keys(existingEnv).length > 0) {
    nextSettings.env = existingEnv;
  } else {
    delete nextSettings.env;
  }

  writeJsonFileAtomic(settingsFile, nextSettings, claudeDir());
}

function pickClaudeManagedEnv(env?: Record<string, string>): Record<string, string> {
  const picked: Record<string, string> = {};
  if (!env) return picked;
  for (const [key, value] of Object.entries(env)) {
    if (CLAUDE_MANAGED_ENV_KEYS.has(key) && typeof value === 'string') {
      picked[key] = value;
    }
  }
  return picked;
}

function omitClaudeManagedEnv(env?: Record<string, string>): Record<string, string> | undefined {
  if (!env) return undefined;
  const remaining: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!CLAUDE_MANAGED_ENV_KEYS.has(key) && typeof value === 'string') {
      remaining[key] = value;
    }
  }
  return Object.keys(remaining).length > 0 ? remaining : undefined;
}

function tryMigrateClaudeEnv(config: AppConfig, legacyEnv: Record<string, string>): void {
  try {
    saveClaudeSettingsEnv(legacyEnv);
    tryCleanupClaudeEnvFromMolioConfig(config);
  } catch (err) {
    console.warn('Failed to migrate Claude env to ~/.claude/settings.json:', err);
  }
}

function tryCleanupClaudeEnvFromMolioConfig(config: AppConfig): void {
  const current = config.agents['claude'];
  if (!current) return;
  const nextEnv = omitClaudeManagedEnv(current.env);
  const changed = Object.keys(pickClaudeManagedEnv(current.env)).length > 0;
  if (!changed) return;

  config.agents['claude'] = {
    ...current,
    env: nextEnv,
  };
  saveConfig(config);
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(filePath: string, data: unknown, dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  const tmpFile = filePath + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}
