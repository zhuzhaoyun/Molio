import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parse, stringify } from 'smol-toml';
import {
  CODEX_EFFORTS, getCodexPreset, type CodexModel, type CodexPresetId, type CodexSettings,
} from '@molio/contracts';
import { molioDataDir, runtimeHome } from '../data-dir.js';
import { CodexConfigError } from './codex-config.js';

// Keep the selector and secret in one atomic, Molio-only snapshot. Never return
// this object from an API or store it in the generic /config response.
interface Selection {
  presetId: CodexPresetId;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  effort?: string;
}
const directory = () => path.join(molioDataDir(), 'codex-runtime');
const selectionFile = () => path.join(directory(), 'selection.json');
const validModel = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:/+@-]{0,199}$/.test(id) && id !== 'default';

function endpoint(value: unknown) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CodexConfigError('Invalid API base URL');
  }
  return url.toString().replace(/\/+$/, '');
}

function validate(saved: Selection) {
  const preset = getCodexPreset(saved.presetId);
  if (!preset || preset.id === 'inherit' ||
      (preset.isCustom ? endpoint(saved.baseUrl) !== saved.baseUrl : preset.baseUrl !== saved.baseUrl)) {
    throw new CodexConfigError('Invalid provider or endpoint');
  }
  if (saved.model === undefined ? (!preset.isOfficial || !!saved.apiKey) : !validModel(saved.model)) {
    throw new CodexConfigError('Invalid model ID');
  }
  if (saved.effort !== undefined && !CODEX_EFFORTS.includes(saved.effort)) {
    throw new CodexConfigError('Invalid reasoning effort');
  }
  if (saved.apiKey !== undefined && (preset.local || typeof saved.apiKey !== 'string' ||
      !saved.apiKey || /[\r\n\0]/.test(saved.apiKey))) {
    throw new CodexConfigError('Invalid API key');
  }
  if (!saved.apiKey && !preset.isOfficial && !preset.isCustom && !preset.local) {
    throw new CodexConfigError('API key required for this endpoint');
  }
}

function selection(): Selection | undefined {
  if (!fs.existsSync(selectionFile())) return undefined;
  let saved: Selection;
  try {
    saved = JSON.parse(fs.readFileSync(selectionFile(), 'utf8'));
  } catch {
    // JSON parser diagnostics may include the offending secret.
    throw new CodexConfigError('Cannot read Codex settings');
  }
  validate(saved);
  return saved;
}

function writePrivate(file: string, data: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readNative(name: string) {
  const home = process.env.MOLIO_CODEX_HOME || process.env.CODEX_HOME || runtimeHome('codex');
  const file = path.join(home, name);
  try {
    if (fs.statSync(file).size > 16 * 1024 * 1024) return {};
    const text = fs.readFileSync(file, 'utf8');
    return (name.endsWith('.toml') ? parse(text) : JSON.parse(text)) as Record<string, unknown> ?? {};
  } catch { return {}; }
}

function modelList(rows: unknown, native = false): CodexModel[] {
  if (!Array.isArray(rows)) return [];
  const models = new Map<string, CodexModel>();
  for (const item of rows) {
    if (!item || typeof item !== 'object' || (native && item.visibility !== 'list')) continue;
    const id = native ? item.slug : item.id;
    if (!validModel(id) || models.has(id)) continue;
    const label = native && typeof item.display_name === 'string' ? item.display_name : id;
    const efforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels.map((r: { effort?: string }) => r?.effort)
        .filter((effort: string) => CODEX_EFFORTS.includes(effort)) : [];
    models.set(id, { id, label, efforts });
    if (models.size >= 250) break;
  }
  return [...models.values()];
}

// Never proxy a URL supplied by the browser. The server can run on a NAS.
export async function discoverLocal(id: string, request = fetch): Promise<CodexModel[]> {
  const preset = getCodexPreset(id);
  if (!preset?.local) throw new CodexConfigError('Unknown local runtime');
  const res = await request(preset.baseUrl + '/models', {
    signal: AbortSignal.timeout(3000), redirect: 'error',
  });
  if (!res.ok) throw new Error('Local model server unavailable');
  const json = await res.json() as { data?: unknown };
  if (!Array.isArray(json.data)) throw new Error('Invalid model catalog');
  return modelList(json.data);
}

export function codexSettings(officialCatalog = false): CodexSettings {
  const saved = selection();
  const config = readNative('config.toml');
  const auth = readNative('auth.json');
  const nativeModel = validModel(config.model) ? config.model : null;
  const nativeAuth = auth.auth_mode === 'chatgpt' || (auth.tokens && !auth.auth_mode)
    ? 'chatgpt' : auth.OPENAI_API_KEY || auth.auth_mode === 'apikey' ? 'apiKey' : 'unknown';
  const external = typeof config.model_provider === 'string' && config.model_provider !== 'openai';
  const presetHint = saved?.presetId ?? (external ? 'inherit' : 'official');
  const official = presetHint === 'official';
  const preset = getCodexPreset(presetHint)!;
  const model = saved?.model ?? ((!saved || (official && !external && !saved.apiKey)) ? nativeModel : null);
  const models = official || officialCatalog ? modelList(readNative('models_cache.json').models, true)
    : preset.models.map(m => ({ ...m, efforts: [] }));
  const inheritedEffort = typeof config.model_reasoning_effort === 'string' ? config.model_reasoning_effort : null;
  return {
    presetHint, baseUrl: saved?.baseUrl ?? (preset.baseUrl || null), model, models,
    auth: saved?.apiKey ? 'apiKey' : official ? nativeAuth : presetHint === 'inherit' ? 'unknown' : 'none',
    externalModel: external && !!nativeModel,
    nativeAuth, nativeModel: external ? null : nativeModel,
    hasKey: Boolean(saved?.apiKey), wireApi: 'responses',
    effort: saved?.effort ?? null, inheritedEffort,
    modelOverride: saved?.model ?? null,
  };
}

export function saveCodexSettings(body: Record<string, unknown>) {
  const preset = typeof body.presetId === 'string' && getCodexPreset(body.presetId);
  if (!preset) throw new CodexConfigError('Invalid provider');
  if (preset.id === 'inherit') {
    fs.rmSync(selectionFile(), { force: true });
    return;
  }
  if (body.wireApi && body.wireApi !== 'responses') throw new CodexConfigError('Codex requires Responses API');
  if (body.auth !== undefined && !['none', 'native', 'apiKey'].includes(String(body.auth))) {
    throw new CodexConfigError('Invalid authentication mode');
  }
  const model = body.model || undefined;
  const effort = body.effort || undefined;
  if ((model !== undefined && !validModel(model)) || (effort !== undefined && typeof effort !== 'string')) {
    throw new CodexConfigError('Invalid model or effort');
  }
  const baseUrl = preset.isCustom ? endpoint(body.baseUrl) : preset.baseUrl;
  const prior = selection();
  const keep = prior?.presetId === preset.id && prior.baseUrl === baseUrl;
  const useKey = !preset.local && body.auth !== 'none' && (!preset.isOfficial || body.auth === 'apiKey');
  const apiKey = useKey
    ? (typeof body.apiKey === 'string' && body.apiKey.trim()) || (keep ? prior.apiKey : undefined)
    : undefined;
  if (body.auth === 'apiKey' && !apiKey) throw new CodexConfigError('API key required for this endpoint');
  // A third-party model from the user's config must not accidentally be
  // requested from OpenAI after switching the provider back to official.
  if (preset.isOfficial && !model) {
    const native = readNative('config.toml');
    if (native.model && native.model_provider && native.model_provider !== 'openai') {
      throw new CodexConfigError('Choose an OpenAI model');
    }
  }
  const next: Selection = { presetId: preset.id, model, effort, baseUrl, apiKey };
  validate(next);
  writePrivate(selectionFile(), JSON.stringify(next));
}

// Build the environment before spawning. Explicit chat selections override the
// Molio default. Native login is read in place, never copied into another home.
export function codexLaunch() {
  const saved = selection();
  const env: Record<string, string> = {};
  const args: string[] = [];
  if (process.env.MOLIO_CODEX_HOME) env.CODEX_HOME = process.env.MOLIO_CODEX_HOME;
  if (saved) {
    if (saved.presetId === 'official' && !saved.apiKey) {
      args.push('-c', 'model_provider=openai');
    } else {
      // A different endpoint always gets a different CLI home. In-flight runs
      // cannot start reading the next provider's config or credentials.
      const baseUrl = saved.presetId === 'official' ? 'https://api.openai.com/v1' : saved.baseUrl!;
      const config = stringify({
        model_provider: 'molio',
        model_providers: { molio: {
          name: saved.presetId, base_url: baseUrl, wire_api: 'responses', requires_openai_auth: false,
          ...(saved.apiKey ? { env_key: 'MOLIO_CODEX_PROVIDER_KEY' } : {}),
        } },
      });
      const home = path.join(directory(), createHash('sha256').update(config).digest('hex').slice(0, 20));
      const file = path.join(home, 'config.toml');
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== config) writePrivate(file, config);
      env.CODEX_HOME = home;
      if (saved.apiKey) env.MOLIO_CODEX_PROVIDER_KEY = saved.apiKey;
    }
    if (saved.effort) args.push('-c', 'model_reasoning_effort=' + saved.effort);
  }
  return { model: saved?.model, env, args, managed: !!saved };
}
