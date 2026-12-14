/**
 * Conexiones con proveedores externos (hoy: inventario de EasyBroker). Solo administradores. La llave se prueba antes
 * de guardarla, se guarda cifrada y nunca vuelve al panel (solo sus últimos 4 caracteres).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, notFound, requireRole, targetAccount } from '../access.js';
import { limited } from '../identity/rate-limit.js';
import { logEvent } from '../logs.js';
import { getConnection, listConnections, publicConnection, removeConnection, saveConnection, setAutoSync } from '../providers/connections.js';
import { runInventorySync } from '../providers/inventory-sync.js';
import { inventoryProvider, inventoryProviders, providerInfo } from '../providers/registry.js';
import { ProviderError } from '../providers/types.js';
import { parse } from './util.js';

/** Probar llaves llama al proveedor: un tope por cuenta evita usar Riverrun para adivinar llaves. */
const CHECKS_PER_HOUR = 10;
/** Entre una importación a mano y la siguiente. */
const MANUAL_SYNC_GAP_MS = 2 * 60_000;

const ConnectBody = z.object({
  secret: z.string().trim().min(8, 'Pega la llave completa').max(500).optional(),
  auto_sync: z.boolean().optional(),
});

/** Corre la sincronización sin esperarla: el panel ve el avance al recargar. */
function startSync(connectionId: string) {
  void runInventorySync(connectionId).catch((e) => logEvent({ level: 'error', source: 'system', message: `Sincronización de inventario: ${e?.message ?? e}` }));
}

export async function providerRoutes(api: FastifyInstance) {
  const admins = { preHandler: requireRole('admin') };
  const providerFor = (id: string) => {
    const p = inventoryProvider(id);
    if (!p) throw notFound('Proveedor no encontrado');
    return p;
  };

  api.get('/api/provider-connections', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const connections = await listConnections(accountId);
    return inventoryProviders().map((p) => {
      const c = connections.find((x) => x.provider === p.id);
      return { ...providerInfo(p), connection: c ? publicConnection(c) : null };
    });
  });

  /** Conectar (o cambiar la llave) y empezar la primera importación; sin llave, solo cambia la importación automática. */
  api.put('/api/provider-connections/:provider', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id ?? req.body?.account_id);
    const provider = providerFor(req.params.provider);
    const body = parse(ConnectBody, req.body ?? {});
    if (!body.secret) {
      const c = await setAutoSync(accountId, provider.id, body.auto_sync ?? true);
      if (!c) throw new HttpError(400, 'Pega la llave para conectar');
      return publicConnection(c);
    }
    if (await limited(`provider-check:${accountId}`, CHECKS_PER_HOUR, 3600_000)) throw new HttpError(429, 'Probaste muchas llaves en la última hora; espera un rato.');
    try {
      await provider.check({ secret: body.secret });
    } catch (e) {
      if (e instanceof ProviderError) throw new HttpError(400, e.message);
      throw e;
    }
    const c = await saveConnection(accountId, provider.function, provider.id, body.secret, body.auto_sync ?? true);
    await logEvent({ level: 'info', source: 'admin', message: `${req.user.email} conectó el inventario de ${provider.name}`, accountId });
    startSync(c.id);
    return publicConnection(c);
  });

  api.post('/api/provider-connections/:provider/sync', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id ?? req.body?.account_id);
    const provider = providerFor(req.params.provider);
    const c = await getConnection(accountId, provider.id);
    if (!c) throw notFound(`Primero conecta ${provider.name}`);
    const view = publicConnection(c);
    if (view.syncing) throw new HttpError(409, 'Ya se está importando; espera a que termine.');
    if (c.last_sync_at && Date.now() - new Date(c.last_sync_at).getTime() < MANUAL_SYNC_GAP_MS) throw new HttpError(429, 'Se acaba de importar; espera un par de minutos.');
    startSync(c.id);
    return { ...view, syncing: true };
  });

  /** Desconectar: se borra la llave. Las unidades importadas se quedan (ya no se actualizan solas). */
  api.delete('/api/provider-connections/:provider', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const provider = providerFor(req.params.provider);
    if (!(await removeConnection(accountId, provider.id))) throw notFound('No estaba conectado');
    await logEvent({ level: 'info', source: 'admin', message: `${req.user.email} desconectó el inventario de ${provider.name}`, accountId });
    return { ok: true };
  });
}
