/**
 * Cotización hecha por el equipo desde el panel: «Guardar cotización» la crea y «Generar PDF y marcar enviada» la deja
 * enviada. Inventario: las fotos de una unidad se suben, se reordenan con «↑» y se quitan.
 */
import assert from 'node:assert/strict';
import type { AreaContext } from '../areas.mts';

/** PNG de 1×1 píxel: el servidor revisa que el archivo sea de verdad una imagen. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

export const checks = {
  'Nueva cotización sin conversación: «Guardar cotización» la crea con el cliente y «Generar PDF y marcar enviada» la deja enviada con su PDF': async ({ h, pool, open, go }: AreaContext) => {
    const { page } = await open('admin');
    await go(page, 'cotizaciones/historial?id=new');
    await page.getByLabel('Nombre del cliente', { exact: true }).fill('Cliente de mostrador');
    await page.getByRole('button', { name: '+ Concepto', exact: true }).click();
    await page.locator('dialog').getByRole('button', { name: 'Agregar', exact: true }).click();
    await page.getByLabel('Concepto 1', { exact: true }).fill('Instalación especial');
    await page.getByLabel('Precio de Concepto', { exact: true }).fill('1500');
    await page.getByRole('button', { name: 'Guardar cotización', exact: true }).click();
    await page.getByRole('button', { name: 'Generar PDF y marcar enviada', exact: true }).waitFor();
    const row = async () => (await pool.query(`SELECT id, status, source, pdf_path, total_min::int AS total FROM quotes WHERE account_id = $1 AND customer_snapshot->>'nombre' = 'Cliente de mostrador'`, [h.accountId])).rows[0];
    const created = await row();
    assert.equal(created?.status, 'draft', 'no se creó la cotización');
    assert.equal(created.source, 'panel');
    assert.equal(created.total, 174000, '$1,500 + IVA');

    await page.getByRole('button', { name: 'Generar PDF y marcar enviada', exact: true }).click();
    await page.locator('dialog').locator('button.primary').click();
    await page.getByText('Enviada', { exact: true }).first().waitFor();
    const sent = await row();
    assert.equal(sent.status, 'sent', 'no quedó enviada');
    assert.ok(sent.pdf_path, 'no se generó el PDF');
  },

  'Inventario: subir dos fotos a una unidad, «↑» cambia el orden y «Quitar» la saca': async ({ h, pool, open, go }: AreaContext) => {
    const item = (await pool.query(
      `INSERT INTO price_items (account_id, code, name, unit, price_mode, price_min, iva_mode, location)
       VALUES ($1, 'CASA-BOTONES', 'Casa de botones', 'unidad', 'exact', 100000000, 'exempt', 'Cumbres') RETURNING id`, [h.accountId])).rows[0];
    const photos = async () => (await pool.query(
      `SELECT a.name FROM price_item_photos p JOIN attachments a ON a.id = p.attachment_id WHERE p.item_id = $1 ORDER BY p.sort`, [item.id])).rows.map((r) => r.name);
    const { page } = await open('admin');
    await go(page, `cotizaciones/precios?id=${item.id}`);
    const upload = page.getByLabel('Agregar foto', { exact: true });
    await upload.setInputFiles({ name: 'fachada.png', mimeType: 'image/png', buffer: PNG });
    await page.getByText('1. fachada.png').waitFor();
    await upload.setInputFiles({ name: 'cocina.png', mimeType: 'image/png', buffer: PNG });
    await page.getByText('2. cocina.png').waitFor();
    assert.deepEqual(await photos(), ['fachada.png', 'cocina.png']);

    await page.getByRole('button', { name: 'Subir cocina.png', exact: true }).click();
    await page.getByText('1. cocina.png').waitFor();
    assert.deepEqual(await photos(), ['cocina.png', 'fachada.png'], '«↑» no cambió el orden');

    await page.getByRole('button', { name: 'Quitar fachada.png', exact: true }).click();
    await page.getByText('2. fachada.png').waitFor({ state: 'detached' });
    assert.deepEqual(await photos(), ['cocina.png'], '«Quitar» no sacó la foto');
    await pool.query('DELETE FROM price_items WHERE id = $1', [item.id]);
  },
};
