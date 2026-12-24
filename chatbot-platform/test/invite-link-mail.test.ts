/** Con correo configurado, la invitación llega al buzón y la respuesta no trae el enlace, ni a la cuenta maestra. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

let received = '';
const smtp = net.createServer((sock) => {
  let data = false;
  sock.write('220 prueba\r\n');
  sock.on('data', (chunk) => {
    const text = chunk.toString();
    if (data) {
      received += text;
      if (!received.endsWith('\r\n.\r\n')) return;
      data = false;
      sock.write('250 ok\r\n');
    } else if (/^DATA/i.test(text)) {
      data = true;
      sock.write('354 adelante\r\n');
    } else if (/^QUIT/i.test(text)) sock.end('221 adios\r\n');
    else sock.write('250 ok\r\n');
  });
});
await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
process.env.SMTP_URL = `smtp://127.0.0.1:${(smtp.address() as net.AddressInfo).port}`;
const { createHarness, dbAvailable, pool } = await import('./harness.js');

const ok = await dbAvailable();
let h: Awaited<ReturnType<typeof createHarness>>;
before(async () => {
  if (ok) h = await createHarness();
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
  smtp.close();
});

test('el correo sale: sin enlace en la respuesta', { skip: !ok && 'PostgreSQL de pruebas no disponible' }, async () => {
  const r = await h.authed('POST', '/api/accounts', { name: 'Con Correo', owner: { email: 'dueno@correo.mx' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().invitation, { email: 'dueno@correo.mx', mail_sent: true });
  assert.match(received, /dueno@correo\.mx/);
});
