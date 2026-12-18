/** Shared provider metadata. Overrides are stored only in Molio. */
export type CodexWireApi = 'responses' | 'chat';
export type CodexPresetId = 'deepseek' | 'dashscope' | 'official' | 'custom' | 'ollama' | 'lmstudio' | 'inherit';

export interface CodexProviderPreset {
  id: CodexPresetId;
  name: string;
  /** API endpoint. Empty string = no fixed endpoint (official / custom). */
  baseUrl: string;
  wireApi: CodexWireApi;
  /** Model list for the UI dropdown. Empty = free-form input or not needed. */
  models: { id: string; label: string }[];
  apiKeyHint?: string;
  apiKeyUrl?: string;
  docsUrl?: string;
  /** Use the built-in OpenAI provider. */
  isOfficial?: boolean;
  isCustom?: boolean;
  local?: boolean;
}

export const CODEX_PROVIDER_PRESETS: CodexProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    wireApi: 'responses',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek Flash' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
    apiKeyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/',
  },
  {
    id: 'dashscope',
    name: '阿里云 DashScope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    wireApi: 'responses',
    models: ['qwen3.7-max', 'qwen3.7-plus', 'qwen4-max', 'auto'].map(id => ({ id, label: id })),
    apiKeyUrl: 'https://dashscope.console.aliyun.com/apiKey',
  },
  {
    id: 'official',
    name: 'OpenAI 官方',
    baseUrl: '',
    wireApi: 'responses',
    models: [],
    isOfficial: true,
  },
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', local: true, wireApi: 'responses', models: [] },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', local: true, wireApi: 'responses', models: [] },
  { id: 'inherit', name: 'Codex CLI', baseUrl: '', wireApi: 'responses', models: [] },
  {
    id: 'custom',
    name: '自定义',
    baseUrl: '',
    wireApi: 'responses',
    models: [],
    isCustom: true,
  },
];

/** Lookup a preset by id. Returns undefined for unknown ids. */
export function getCodexPreset(id: string): CodexProviderPreset | undefined {
  return CODEX_PROVIDER_PRESETS.find((p) => p.id === id);
}

export const CODEX_EFFORTS: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

export interface CodexModel { id: string; label: string; efforts: string[] }
export interface CodexSettings {
  presetHint: CodexPresetId;
  model: string | null;
  modelOverride: string | null;
  nativeModel: string | null;
  externalModel: boolean;
  models: CodexModel[];
  baseUrl: string | null;
  auth: 'chatgpt' | 'apiKey' | 'none' | 'unknown';
  nativeAuth: 'chatgpt' | 'apiKey' | 'unknown';
  hasKey: boolean;
  wireApi: 'responses';
  effort: string | null;
  inheritedEffort: string | null;
}
