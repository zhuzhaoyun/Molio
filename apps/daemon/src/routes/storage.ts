import { Hono } from 'hono';
import type { StorageCleanupService } from '../core/storage/service.js';

export function storageRoutes(service: StorageCleanupService) {
  const app = new Hono();
  app.get('/', async (c) => c.json(await service.report()));
  app.get('/auto', (c) => c.json({ enabled: service.enabled }));
  // No caller-supplied paths, cutoffs or force flags.
  app.put('/auto', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.enabled !== 'boolean') return c.body(null, 400);
    service.enabled = body.enabled;
    return c.json({ enabled: service.enabled });
  });
  app.post('/clean', async (c) => {
    if (c.req.header('X-Molio-Storage') !== 'clean') return c.body(null, 400);
    await service.clean();
    return c.json(await service.report());
  });
  return app;
}
