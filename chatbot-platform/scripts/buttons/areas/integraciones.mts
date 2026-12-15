/**
 * Integraciones: un webhook de punta a punta (crear, enviar una prueba que llega, borrar), una llave de la API (crear,
 * revocar), una llave de asistente de IA (generar, revocar) y conectar un asistente con OAuth (permitir y no permitir).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ext, waitFor } from '../../../test/harness.js';
import { toast, type AreaContext } from '../areas.mts';

export const checks = {
  'Crear webhook → Enviar prueba llega a la dirección → Borrar lo quita': async ({ h, pool, open, go }: AreaContext) => {
    const url = `${process.env.EVOLUTION_URL}/hook-auditoria`;
    const { page } = await open('admin');
    await go(page, 'integraciones');
    const form = page.locator('.card', { has: page.getByRole('button', { name: 'Crear webhook' }) });
    await form.getByLabel('Dirección (URL)').fill(url);
    await form.getByLabel('Descripción').fill('Webhook de la auditoría');
    await form.getByRole('checkbox').first().check();
    await form.getByRole('button', { name: 'Crear webhook' }).click();
    await page.waitForTimeout(400);
    const ep = (await pool.query(`SELECT id, events FROM webhook_endpoints WHERE account_id = $1 AND url = $2`, [h.accountId, url])).rows[0];
    assert.ok(ep, 'el webhook no se creó');
    const card = page.locator('.card, li, tr', { hasText: 'Webhook de la auditoría' }).last();
    await card.getByRole('button', { name: 'Enviar prueba' }).click();
    const before = ext.requests.filter((r: any) => r.path === '/hook-auditoria').length;
    await page.locator('dialog').getByRole('button', { name: 'Enviar' }).click();
    await waitFor(() => ext.requests.filter((r: any) => r.path === '/hook-auditoria').length > before, 8000);
    const sent = ext.requests.filter((r: any) => r.path === '/hook-auditoria').at(-1);
    assert.match(JSON.stringify(sent.body ?? {}), /"test":\s*true/, 'la prueba no va marcada "test": true');
    await card.getByRole('button', { name: 'Borrar' }).click();
    await page.locator('dialog').getByRole('button', { name: 'Continuar' }).click();
    await toast(page, 'Borrado');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM webhook_endpoints WHERE id = $1`, [ep.id])).rows[0].n, 0);
  },
  'Crear llave muestra la llave una vez; Revocar la desactiva': async ({ h, pool, open, go }: AreaContext) => {
    const { page } = await open('admin');
    await go(page, 'integraciones');
    await page.getByLabel('Nombre de la llave').fill('Llave de la auditoría');
    await page.getByRole('button', { name: 'Crear llave' }).click();
    const shown = page.getByRole('dialog', { name: 'Tu llave nueva' });
    const key = await shown.locator('input').inputValue();
    assert.ok(key.length >= 20, `llave mostrada: «${key}»`);
    await shown.getByRole('button', { name: 'Ya la copié' }).click();
    const row = (await pool.query(`SELECT id, revoked_at FROM api_keys WHERE account_id = $1 AND name = 'Llave de la auditoría'`, [h.accountId])).rows[0];
    assert.ok(row && !row.revoked_at, 'la llave no quedó guardada');
    await page.locator('tr', { hasText: 'Llave de la auditoría' }).getByRole('button', { name: /Revocar/ }).click();
    await page.locator('dialog').getByRole('button', { name: 'Continuar' }).click();
    await page.waitForTimeout(400);
    assert.ok((await pool.query(`SELECT revoked_at FROM api_keys WHERE id = $1`, [row.id])).rows[0].revoked_at, 'la llave sigue activa');
  },
  'Generar llave para el asistente la muestra una vez; Revocar la desactiva': async ({ h, pool, open, go }: AreaContext) => {
    const { page } = await open('admin');
    await go(page, 'integraciones');
    const form = page.locator('.card', { has: page.getByRole('button', { name: 'Generar llave para el asistente' }) });
    await form.getByLabel('Nombre').fill('Grok de la auditoría');
    await form.getByRole('button', { name: 'Generar llave para el asistente' }).click();
    const shown = page.getByRole('dialog', { name: 'Tu llave nueva' });
    assert.match(await shown.locator('input').inputValue(), /^rrm_/);
    await shown.getByRole('button', { name: 'Ya la copié' }).click();
    const row = (await pool.query(`SELECT id FROM mcp_keys WHERE account_id = $1 AND name = 'Grok de la auditoría'`, [h.accountId])).rows[0];
    assert.ok(row, 'la llave no quedó guardada');
    await page.locator('tr', { hasText: 'Grok de la auditoría' }).getByRole('button', { name: 'Revocar' }).click();
    await page.locator('dialog').getByRole('button', { name: 'Continuar' }).click();
    await page.waitForTimeout(400);
    assert.ok((await pool.query(`SELECT revoked_at FROM mcp_keys WHERE id = $1`, [row.id])).rows[0].revoked_at, 'la llave sigue activa');
  },
  'Conectar un asistente (OAuth): No permitir regresa sin acceso; Permitir crea la conexión con lo elegido': async ({ h, pool, open, go }: AreaContext) => {
    const redirect = `${process.env.EVOLUTION_URL}/oauth-vuelta`;
    const reg = await h.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Grok de prueba', redirect_uris: [redirect] } });
    const clientId = (reg.json() as { client_id: string }).client_id;
    const challenge = crypto.createHash('sha256').update('v'.repeat(50)).digest('base64url');
    const request = async () => {
      const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 's1' });
      const r = await h.app.inject({ method: 'GET', url: `/oauth/authorize?${q}` });
      return String(r.headers.location).split('#/')[1];
    };
    const { page } = await open('admin');
    await go(page, await request());
    // El navegador de la auditoría no sale del panel: basta ver a dónde intenta regresar.
    const denied = page.waitForRequest(/oauth-vuelta\?error=access_denied/);
    await page.getByRole('button', { name: 'No permitir' }).click();
    await denied;

    // Otra pestaña: la primera se quedó en la página de error del regreso bloqueado.
    const { page: second } = await open('admin');
    await go(second, await request());
    await second.getByRole('checkbox', { name: 'Inventario' }).check();
    const [what, days] = await second.locator('main select').all();
    await what.selectOption('approve');
    await days.selectOption('7');
    const allowed = second.waitForRequest(/oauth-vuelta\?code=rra_/);
    await second.getByRole('button', { name: 'Permitir', exact: true }).click();
    await allowed;
    const key = (await pool.query(`SELECT areas, autonomy FROM mcp_keys WHERE account_id = $1 AND oauth_client_id = $2`, [h.accountId, clientId])).rows[0];
    assert.ok(key?.areas.includes('inventario'), JSON.stringify(key));
    assert.equal(key.autonomy, 'approve');
  },
};
