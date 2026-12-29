import { Hono } from 'hono';
import { getAiPermissionMode, loadConfig, saveConfig, getAgentConfig, setAgentConfig, mergeConfig } from '../core/config.js';
import type { AppConfig, AgentConfig } from '../core/config.js';
import { AI_PERMISSION_MODES } from '@molio/contracts';

export interface ConfigRoutesHooks {
  /**
   * Called after any config write (PUT / or PUT /agents/:agentId). Agent env
   * overrides (e.g. CLAUDE_BIN) change binary resolution, so the agent
   * detection cache must be dropped — wired to RunManager.invalidateAgentCache
   * in server.ts.
   */
  onConfigChanged?: () => void;
}

export function configRoutes(hooks: ConfigRoutesHooks = {}): Hono {
  const app = new Hono();

  // GET /api/config
  app.get('/', (c) => {
    return c.json(loadConfig());
  });

  // Desktop draft setting displays the policy for new runs, never agent credentials.
  app.get('/ai-permission-mode', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ mode: getAiPermissionMode() });
  });

  // PUT /api/config — merge with existing config to prevent partial
  // updates from wiping agent configs (API keys, env vars, etc.).
  app.put('/', async (c) => {
    const body = await c.req.json<Partial<AppConfig>>();
    // 非法档位在入口拒绝（400），不落盘；缺省/手改坏的文件由
    // getAiPermissionMode() 容错回 full（见 core/config.ts）。
    if (
      body.aiPermissionMode !== undefined
      && !(AI_PERMISSION_MODES as readonly string[]).includes(body.aiPermissionMode)
    ) {
      return c.json({
        error: {
          code: 'BAD_REQUEST',
          message: `aiPermissionMode 必须是 ${AI_PERMISSION_MODES.join(' / ')} 之一`,
        },
      }, 400);
    }
    saveConfig(mergeConfig(body));
    hooks.onConfigChanged?.();
    return c.json({ ok: true });
  });

  // GET /api/config/agents/:agentId
  app.get('/agents/:agentId', (c) => {
    return c.json(getAgentConfig(c.req.param('agentId')));
  });

  // PUT /api/config/agents/:agentId
  app.put('/agents/:agentId', async (c) => {
    const body = await c.req.json<AgentConfig>();
    setAgentConfig(c.req.param('agentId'), body);
    hooks.onConfigChanged?.();
    return c.json({ ok: true });
  });

  return app;
}
