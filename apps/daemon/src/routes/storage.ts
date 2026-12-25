import { Hono } from 'hono';
import type { StorageScope } from '@molio/contracts';
import type { StorageCleanupService } from '../core/storage/service.js';
import { AuditError, type Initiator } from '../core/storage/audit.js';
import type { AuthClient } from '../core/auth/auth-client.js';

const scopes: StorageScope[] = ['all', 'wiki', 'logs', 'downloads', 'database'];
export function storageRoutes(service: StorageCleanupService, auth?: Pick<AuthClient, 'getStatus'>) {
  const app = new Hono<{ Bindings: { incoming?: import('node:http').IncomingMessage } }>();
  const actor = async (peer?: string): Promise<Initiator> => {
    const status = await auth?.getStatus().catch(() => null);
    return {
      trigger: 'manual',
      peer,
      sessionUserId: status?.loggedIn ? status.user.id : null,
      sessionStale: status?.stale,
      sessionUnavailable: !status,
    };
  };
  app.onError((err, c) => {
    if (err instanceof AuditError) return c.json({ error: 'STORAGE_AUDIT_UNAVAILABLE' }, 507);
    throw err;
  });
  app.get('/', async (c) => c.json(await service.report()));
  app.get('/pressure', async (c) => c.json(await service.pressure()));
  app.get('/legacy', async (c) => c.json(await service.legacy()));
  app.get('/auto', (c) => c.json({ enabled: service.enabled }));
  // No caller-supplied paths, cutoffs or force flags.
  app.put('/auto', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.enabled !== 'boolean') return c.body(null, 400);
    service.configure(body.enabled, await actor(c.env?.incoming?.socket?.remoteAddress));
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
    const report = await service.cleanAndReport(
      valid,
      undefined,
      c.req.header('X-Molio-Preview'),
      ids[0],
      await actor(c.env?.incoming?.socket?.remoteAddress),
    );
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
    return c.json(
      await service.cleanAndReport(
        'wiki',
        tokens,
        undefined,
        undefined,
        await actor(c.env?.incoming?.socket?.remoteAddress),
      ),
    );
  });
  return app;
}
