/** Anuncios, Contenido y Publicidad en el menú: la cuenta maestra los ve siempre y cada pantalla dice qué falta. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOTOR_STEP, ZERNIO_STEP, adsSetupNotice, creativeSetup, needsProfile, setupMenu } from '../public/js/module-setup.js';

const OFF = { zernio_enabled: false, creative_enabled: false };
const ON = { zernio_enabled: true, creative_enabled: true };
const ALL = { anuncios: true, contenido: true, publicidad: true };
const NONE = { anuncios: false, contenido: false, publicidad: false };

test('la cuenta maestra ve Anuncios, Contenido y Publicidad aunque el servidor aún no los tenga', () => {
  assert.deepEqual(setupMenu(OFF, { admin: true, superadmin: true }), ALL);
});

test('un administrador de negocio solo los ve cuando el servidor ya los ofrece', () => {
  assert.deepEqual(setupMenu(OFF, { admin: true, superadmin: false }), NONE);
  assert.deepEqual(setupMenu(ON, { admin: true, superadmin: false }), ALL);
  assert.deepEqual(setupMenu({ zernio_enabled: true, creative_enabled: false }, { admin: true, superadmin: false }), { anuncios: true, contenido: false, publicidad: false });
});

test('un agente nunca los ve', () => {
  assert.deepEqual(setupMenu(ON, { admin: false, superadmin: false }), NONE);
});

test('Anuncios sin Zernio: la cuenta maestra recibe el paso exacto; los demás, que lo pidan', () => {
  assert.equal(adsSetupNotice(ON, { superadmin: true }), null);
  assert.ok(adsSetupNotice(OFF, { superadmin: true })!.includes(ZERNIO_STEP));
  const other = adsSetupNotice(OFF, { superadmin: false })!;
  assert.ok(!other.includes(ZERNIO_STEP));
  assert.match(other, /Pide al administrador/);
});

test('Contenido sin motor: la cuenta maestra recibe el comando; con motor y sin complemento, puede activarlo ahí', () => {
  const motor = creativeSetup(OFF, null, { superadmin: true });
  assert.equal(motor.state, 'motor');
  assert.ok(motor.notice!.includes(MOTOR_STEP));
  assert.ok(!creativeSetup(OFF, null, { superadmin: false }).notice!.includes(MOTOR_STEP));

  assert.equal(creativeSetup(ON, { enabled: false }, { superadmin: true }).canEnable, true);
  assert.equal(creativeSetup(ON, { enabled: false }, { superadmin: false }).canEnable, false);
  assert.equal(creativeSetup(ON, { enabled: true }, { superadmin: false }).state, 'ready');
});

test('la cuenta maestra en «Todos los perfiles» primero abre un perfil; un negocio ya está en el suyo', () => {
  assert.equal(needsProfile({ superadmin: true, hasProfile: false }), true);
  assert.equal(needsProfile({ superadmin: true, hasProfile: true }), false);
  assert.equal(needsProfile({ superadmin: false, hasProfile: false }), false);
});
