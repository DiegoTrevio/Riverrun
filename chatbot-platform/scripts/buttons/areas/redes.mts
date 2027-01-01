/** Publicaciones en redes: guardar una como borrador (no sale a ninguna red) y lo que dice si falta algo. */
import assert from 'node:assert/strict';
import { toast, type AreaContext } from '../areas.mts';
import { encryptSecret } from '../../../src/secret.js';

export const checks = {
  'Nueva publicación → «Guardar como borrador»: sin red lo dice claro; con red la guarda sin publicarla': async ({ h, pool, open, go }: AreaContext) => {
    const { page } = await open('admin');
    await go(page, 'publicaciones/nueva');
    await page.getByPlaceholder('¿Qué quieres publicar?').fill('Borrador de la auditoría: promoción de diciembre');
    await page.getByRole('radio', { name: 'Guardar como borrador' }).check();
    await page.getByRole('button', { name: 'Guardar borrador', exact: true }).click();
    // Sin red elegida: el aviso y la lista dicen qué falta, sin la clave interna del campo ni repetido.
    await toast(page, 'Elige al menos una red');
    assert.equal((await page.locator('.main li', { hasText: 'Elige al menos una red' }).first().innerText()).trim(), 'Elige al menos una red');
    await page.getByRole('checkbox', { name: /Instagram · @hotelpalmas/ }).first().check();
    // Publicar en Instagram sin foto: el aviso dice qué red la pide (el nombre de la red no se quita).
    await page.getByRole('radio', { name: 'Publicar ahora' }).check();
    await page.getByRole('button', { name: 'Publicar ahora', exact: true }).click();
    await toast(page, /^Instagram.*necesita una foto o un video/);
    await page.getByRole('radio', { name: 'Guardar como borrador' }).check();
    await page.getByRole('button', { name: 'Guardar borrador', exact: true }).click();
    await toast(page, 'Borrador guardado');
    await page.waitForURL(/#\/publicaciones$/);
    const row = (await pool.query(`SELECT status FROM social_publications WHERE account_id = $1 AND text LIKE 'Borrador de la auditoría%'`, [h.accountId])).rows[0];
    assert.equal(row?.status, 'borrador');
  },
  'Publicar directo: sin elegir nada avisa, y «Conectar lo elegido» conecta la página de Facebook': async ({ open, h, pool, base }: AreaContext) => {
    // Lo que queda guardado al volver de Facebook, para no salir a la red.
    const page1 = { id: 'PAG_BOTONES', name: 'Página de la auditoría', picture: '', token: 'token-botones', instagram: null };
    const session = (await pool.query(
      `INSERT INTO meta_publish_sessions (account_id, nonce_hash, pages_enc, expires_at) VALUES ($1, 'x', $2, now() + interval '10 minutes') RETURNING id`,
      [h.accountId, encryptSecret(JSON.stringify([page1]))])).rows[0].id;
    const connected = async () => (await pool.query(`SELECT count(*)::int AS n FROM social_accounts WHERE zernio_account_id = 'meta:facebook:PAG_BOTONES'`)).rows[0].n;
    try {
      const { page } = await open('superadmin');
      await page.goto(`${base}/#/redes?directo=${session}&account_id=${h.accountId}`);
      const save = page.getByRole('button', { name: 'Conectar lo elegido' });
      await save.click();
      await toast(page, /Elige al menos una página/);
      assert.equal(await connected(), 0);
      await page.getByLabel('Página de Facebook').check();
      await save.click();
      await page.getByText('Publica directo, sin Zernio').waitFor();
      assert.equal(await connected(), 1);
    } finally {
      await pool.query(`DELETE FROM social_accounts WHERE zernio_account_id = 'meta:facebook:PAG_BOTONES'`);
      await pool.query(`DELETE FROM meta_publish_sessions WHERE id = $1`, [session]);
    }
  },
};
