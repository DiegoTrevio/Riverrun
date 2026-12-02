/** Qué falla de Meta es por falta de pago del negocio (código 131042 o el texto de pago), y nada más. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMetaPaymentError } from '../src/billing/whatsapp-meta.js';

test('el código 131042 de Meta (número o texto) es un problema de pago', () => {
  assert.equal(isMetaPaymentError(131042, ''), true);
  assert.equal(isMetaPaymentError('131042', ''), true);
  assert.equal(isMetaPaymentError('', '(#131042) Business eligibility payment issue'), true);
  assert.equal(isMetaPaymentError('', 'There was an error related to your payment method'), true);
});

test('otras fallas no se confunden con un problema de pago', () => {
  assert.equal(isMetaPaymentError('TEMPLATE_REQUIRED', 'Outside the 24h window'), false);
  assert.equal(isMetaPaymentError(131047, 'Re-engagement message'), false);
  assert.equal(isMetaPaymentError(undefined, undefined), false);
  assert.equal(isMetaPaymentError('', 'Customer asked about payment of their order'), false);
  assert.equal(isMetaPaymentError('', 'Payment issue with the order'), false);
  // Con otro código, el texto no basta.
  assert.equal(isMetaPaymentError('TEMPLATE_REQUIRED', 'There was an error related to your payment method'), false);
});
