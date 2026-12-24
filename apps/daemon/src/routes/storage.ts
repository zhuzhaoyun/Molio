import { Hono } from 'hono';
import type { StorageScope } from '@molio/contracts';
import type { StorageCleanupService } from '../core/storage/service.js';

const scopes: StorageScope[] = ['all', 'wiki', 'logs', 'downloads', 'database'];
export function storageRoutes(service: StorageCleanupService) {
  const app = new Hono();
  app.get('/', async (c) => c.json(await service.report()));
  app.get('/pressure', async (c) => c.json(await service.pressure()));
  app.get('/legacy', async (c) => c.json(await service.legacy()));
  app.get('/auto', (c) => c.json({ enabled: service.enabled }));
  // No caller-supplied paths, cutoffs or force flags.
  app.put('/auto', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.enabled !== 'boolean') return c.body(null, 400);
    service.enabled = body.enabled;
    return c.json({ enabled: service.enabled });
  });
  app.post('/clean', async (c) => {
    const scope = c.req.query('scope');
    const ids = c.req.queries('vaultId') ?? [];
    const valid = scope === 'vault' ? scope : scopes.find((s) => s === scope);
    if (!valid || c.req.queries('scope')?.length !== 1 || c.req.header('X-Molio-Storage') !== 'clean')
      return c.body(null, 400);
    // A malformed single-library request must never fall back to a global sweep.
    if (valid === 'vault' ? ids.length !== 1 || !ids[0]?.trim() : ids.length !== 0) return c.body(null, 400);
    const report = await service.cleanAndReport(valid, undefined, c.req.header('X-Molio-Preview'), ids[0]);
    return report ? c.json(report) : c.body(null, 409);
  });
  app.post('/legacy', async (c) => {
    if (c.req.header('X-Molio-Storage') !== 'legacy') return c.body(null, 400);
    const tokens = (await c.req.json().catch(() => null))?.tokens;
    if (
      !Array.isArray(tokens) ||
      !tokens.length ||
      tokens.length > 1000 ||
      tokens.some((t) => typeof t !== 'string' || !/^[a-f0-9]{64}$/.test(t))
    )
      return c.body(null, 400);
    return c.json(await service.cleanAndReport('wiki', tokens));
  });
  return app;
}
