/**
 * Importar el inventario de EasyBroker desde Lista de precios: «Conectar e importar» guarda la llave y trae las
 * propiedades; «Actualizar solo cada 6 horas» se apaga; «Cambiar llave» muestra el formulario; «Importar ahora» vuelve
 * a importar; «Desconectar» (con confirmación) borra la conexión y deja las unidades.
 *
 * EasyBroker es de mentira y vive en esta máquina (EASYBROKER_API_URL): la auditoría nunca sale a internet. Se queda
 * prendido para el recorrido que sigue, que también puede presionar estos botones.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { toast, type AreaContext } from '../areas.mts';

const KEY = 'llave-eb-botones-0001';
let started = false;
async function fakeEasyBroker() {
  if (started) return;
  started = true;
  const server = http.createServer((req, res) => {
    if (req.headers['x-authorization'] !== KEY) { res.writeHead(401); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/v1/properties') {
      return res.end(JSON.stringify({ pagination: { next_page: null }, content: [{ public_id: 'EB-BOT1', updated_at: '2026-12-01T10:00:00Z' }] }));
    }
    return res.end(JSON.stringify({
      public_id: 'EB-BOT1', updated_at: '2026-12-01T10:00:00Z', title: 'Casa de la auditoría', property_type: 'Casa',
      location: { name: 'Cumbres, Monterrey' }, operations: [{ type: 'sale', amount: 2500000, currency: 'MXN' }], property_images: [],
    }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  process.env.EASYBROKER_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

export const checks = {
  'Lista de precios: conectar EasyBroker importa sus casas; «Actualizar solo cada 6 horas», «Cambiar llave», «Importar ahora» y «Desconectar» hacen lo que dicen': async ({ h, pool, open, go }: AreaContext) => {
    await fakeEasyBroker();
    const conn = async () => (await pool.query(`SELECT * FROM provider_connections WHERE account_id = $1 AND provider = 'easybroker'`, [h.accountId])).rows[0];
    const { page } = await open('admin');
    await go(page, 'cotizaciones/precios');
    await page.getByText('Importar de EasyBroker', { exact: true }).click();
    await page.getByLabel('Llave de API de EasyBroker', { exact: true }).fill(KEY);
    await page.getByRole('button', { name: 'Conectar e importar', exact: true }).click();
    await toast(page, 'EasyBroker conectado: importando tu inventario');
    for (let i = 0; i < 100 && !(await conn())?.last_sync_at; i++) await page.waitForTimeout(100);
    const c = await conn();
    assert.equal(c?.status, 'ok', c?.last_error || 'no se conectó');
    const unit = (await pool.query(`SELECT name, source, active FROM price_items WHERE account_id = $1 AND code = 'EB-BOT1'`, [h.accountId])).rows[0];
    assert.equal(unit?.source, 'easybroker', 'no se importó la casa');

    await go(page, 'cotizaciones/precios');
    await page.getByText('De EasyBroker', { exact: true }).first().waitFor();
    await page.getByText('Inventario de EasyBroker: conectado', { exact: true }).click();
    await page.getByRole('checkbox', { name: 'Actualizar solo cada 6 horas', exact: true }).first().uncheck();
    await toast(page, 'Ya no se actualizará solo');
    assert.equal((await conn()).auto_sync, false, 'no se apagó la actualización automática');

    const change = page.getByRole('button', { name: 'Cambiar llave', exact: true });
    await change.click();
    assert.equal(await change.getAttribute('aria-expanded'), 'true');
    await page.getByRole('button', { name: 'Guardar la llave nueva e importar', exact: true }).waitFor();

    // Recién importado, «Importar ahora» pide esperar; ya pasado el rato, importa.
    await page.getByRole('button', { name: 'Importar ahora', exact: true }).click();
    await page.getByText('Se acaba de importar; espera un par de minutos.').first().waitFor();
    await pool.query(`UPDATE provider_connections SET last_sync_at = now() - interval '10 minutes' WHERE id = $1`, [c.id]);
    const before = (await conn()).last_sync_at.getTime();
    await go(page, 'cotizaciones/precios');
    await page.getByText('Inventario de EasyBroker: conectado', { exact: true }).click();
    await page.getByRole('button', { name: 'Importar ahora', exact: true }).click();
    await toast(page, 'Importando tu inventario');
    for (let i = 0; i < 100 && (await conn()).last_sync_at.getTime() === before; i++) await page.waitForTimeout(100);
    assert.notEqual((await conn()).last_sync_at.getTime(), before, '«Importar ahora» no importó');

    await go(page, 'cotizaciones/precios');
    await page.getByText(/^Inventario de EasyBroker/).click();
    await page.getByRole('button', { name: 'Desconectar', exact: true }).click();
    await page.locator('dialog').locator('button.primary').click();
    await toast(page, 'EasyBroker desconectado');
    assert.equal(await conn(), undefined, 'no se desconectó');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM price_items WHERE account_id = $1 AND code = 'EB-BOT1'`, [h.accountId])).rows[0].n, 1, 'la casa importada se debe quedar');
  },
};
