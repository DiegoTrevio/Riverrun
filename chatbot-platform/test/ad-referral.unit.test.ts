/**
 * De qué anuncio vino un chat: Evolution/Baileys (`contextInfo.externalAdReply` en cualquiera de sus lugares) y Zernio
 * (`metadata.referral` de Meta). Solo se acepta lo que claramente es un anuncio, con id con forma de id, enlaces https
 * cortos y textos recortados; lo demás se ignora sin fallar.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromContextInfo, fromExternalAdReply, fromMetaReferral } from '../src/ads/referral.js';
import { parseWebhook } from '../src/evolution/parse.js';
import { parseZernioEvent } from '../src/channels/zernio.js';

const EAR = { sourceType: 'ad', sourceId: '120210000000000123', sourceUrl: 'https://fb.me/abc123', title: 'Habitación doble 20% menos', ctwaClid: 'Aff-Kx_9Zq1' };

test('externalAdReply de un anuncio: id, enlace, título y clic', () => {
  assert.deepEqual(fromExternalAdReply(EAR), { adId: '120210000000000123', sourceUrl: 'https://fb.me/abc123', headline: 'Habitación doble 20% menos', clickId: 'Aff-Kx_9Zq1' });
  // Sin sourceType, solo si contextInfo dice que vino de un anuncio.
  const noType = { sourceId: '999', title: 'x' };
  assert.equal(fromExternalAdReply(noType), null);
  assert.equal(fromContextInfo({ externalAdReply: noType, entryPointConversionSource: 'ctwa_ad' })?.adId, '999');
  assert.equal(fromContextInfo({ externalAdReply: noType, conversionSource: 'FB_Ads' })?.adId, '999');
  assert.equal(fromContextInfo({ externalAdReply: noType, entryPointConversionSource: 'click_to_chat_link' }), null);
});

test('externalAdReply que no es anuncio o trae datos raros: se ignora o se limpia, nunca falla', () => {
  assert.equal(fromExternalAdReply({ ...EAR, sourceType: 'post' }), null, 'una publicación compartida no es un anuncio');
  assert.equal(fromExternalAdReply({ ...EAR, sourceId: '../../etc' }), null);
  assert.equal(fromExternalAdReply({ ...EAR, sourceId: 'a b' }), null);
  assert.equal(fromExternalAdReply({ ...EAR, sourceId: 'x'.repeat(81) }), null);
  assert.equal(fromExternalAdReply({ ...EAR, sourceId: '' }), null);
  assert.equal(fromExternalAdReply(null), null);
  assert.equal(fromExternalAdReply('ad'), null);
  assert.equal(fromExternalAdReply([EAR]), null);
  const http = fromExternalAdReply({ ...EAR, sourceUrl: 'http://fb.me/abc' })!;
  assert.equal(http.sourceUrl, undefined, 'solo https');
  assert.equal(fromExternalAdReply({ ...EAR, sourceUrl: `https://fb.me/${'a'.repeat(500)}` })!.sourceUrl, undefined, 'enlace muy largo');
  assert.equal(fromExternalAdReply({ ...EAR, sourceUrl: 'https://user:pw@fb.me/x' })!.sourceUrl, undefined);
  assert.equal(fromExternalAdReply({ ...EAR, sourceUrl: 'javascript:alert(1)' })!.sourceUrl, undefined);
  const long = fromExternalAdReply({ ...EAR, title: `Hola\u0000\n${'ñ'.repeat(300)}` })!;
  assert.equal([...long.headline!].length, 200);
  assert.ok(!/[\u0000-\u001f]/.test(long.headline!));
  assert.equal(fromExternalAdReply({ ...EAR, ctwaClid: 'no válido con espacios' })!.clickId, undefined);
  assert.equal(fromExternalAdReply({ ...EAR, sourceId: 120210000000000 })!.adId, '120210000000000', 'un id numérico también');
  // Getter que truena: no sale el error.
  const evil = Object.defineProperty({}, 'sourceType', { get() { throw new Error('x'); } });
  assert.equal(fromExternalAdReply(evil), null);
});

test('referral de Meta por Zernio: Messenger/Instagram (ad_id) y WhatsApp Cloud (source_type ad)', () => {
  assert.deepEqual(fromMetaReferral({ ref: 'x', source: 'ADS', type: 'OPEN_THREAD', ad_id: '6045246247433', referer_uri: 'https://www.facebook.com/ads/xyz', ads_context_data: { ad_title: 'Promo diciembre', photo_url: 'https://scontent.example/p.jpg' } }),
    { adId: '6045246247433', sourceUrl: 'https://www.facebook.com/ads/xyz', headline: 'Promo diciembre' });
  assert.deepEqual(fromMetaReferral({ source_url: 'https://fb.me/3cr4Wqqkv', source_id: '120208000000001', source_type: 'ad', headline: 'Cabañas', body: 'x', media_type: 'image', ctwa_clid: 'ARAkLk_Q' }),
    { adId: '120208000000001', sourceUrl: 'https://fb.me/3cr4Wqqkv', headline: 'Cabañas', clickId: 'ARAkLk_Q' });
  assert.deepEqual(fromMetaReferral({ sourceType: 'ad', sourceId: '777', sourceUrl: 'https://fb.me/z' }), { adId: '777', sourceUrl: 'https://fb.me/z' }, 'en camelCase');
  assert.equal(fromMetaReferral({ source_type: 'post', source_id: '123' }), null, 'una publicación no es un anuncio');
  assert.equal(fromMetaReferral({ source: 'SHORTLINK', ref: 'promo' }), null, 'un enlace m.me sin anuncio');
  assert.equal(fromMetaReferral({ ad_id: 'drop table;' }), null);
  assert.equal(fromMetaReferral({ source_type: 'ad', source_id: '1', source_url: 'http://fb.me/x' })!.sourceUrl, undefined);
  assert.equal(fromMetaReferral(undefined), null);
  assert.equal(fromMetaReferral(42), null);
});

const evo = (message: Record<string, unknown>, extra: Record<string, unknown> = {}, fromMe = false) => parseWebhook({
  event: 'messages.upsert', instance: 'palmas',
  data: { key: { remoteJid: '5215511112222@s.whatsapp.net', fromMe, id: 'M1' }, pushName: 'Ana', message, messageTimestamp: 1700000000, ...extra },
}).messages[0];

test('Evolution: el anuncio se lee de cualquier contextInfo (texto extendido, foto, junto al mensaje o messageContextInfo)', () => {
  assert.equal(evo({ extendedTextMessage: { text: 'Hola, quiero informes', contextInfo: { externalAdReply: EAR } } }).ad?.adId, EAR.sourceId);
  assert.equal(evo({ imageMessage: { caption: 'esta', contextInfo: { externalAdReply: EAR } } }).ad?.adId, EAR.sourceId);
  assert.equal(evo({ conversation: 'Hola' }, { contextInfo: { externalAdReply: EAR } }).ad?.adId, EAR.sourceId);
  assert.equal(evo({ conversation: 'Hola', messageContextInfo: { externalAdReply: EAR } }).ad?.adId, EAR.sourceId);
  assert.equal(evo({ ephemeralMessage: { message: { extendedTextMessage: { text: 'Hola', contextInfo: { externalAdReply: EAR } } } } }).ad?.adId, EAR.sourceId, 'dentro de un mensaje temporal');
  const m = evo({ extendedTextMessage: { text: 'Hola', contextInfo: { externalAdReply: EAR } } });
  assert.deepEqual([m.type, m.text, m.ad?.headline, m.ad?.sourceUrl], ['text', 'Hola', EAR.title, EAR.sourceUrl]);
});

test('Evolution: sin anuncio, con algo que no es anuncio o en un mensaje propio, no hay `ad`', () => {
  assert.equal(evo({ conversation: 'Hola' }).ad, undefined);
  assert.equal('ad' in evo({ conversation: 'Hola' }), false);
  assert.equal(evo({ extendedTextMessage: { text: 'mira', contextInfo: { externalAdReply: { ...EAR, sourceType: 'post' } } } }).ad, undefined);
  assert.equal(evo({ extendedTextMessage: { text: 'x', contextInfo: { externalAdReply: { ...EAR, sourceId: '<script>' } } } }).ad, undefined);
  assert.equal(evo({ extendedTextMessage: { text: 'x', contextInfo: { externalAdReply: EAR } } }, {}, true).ad, undefined, 'el eco del negocio no cuenta');
  assert.equal(evo({ extendedTextMessage: { text: 'x', contextInfo: 'raro' } }).ad, undefined);
});

const zev = (metadata: unknown, event = 'message.received', where: 'body' | 'message' = 'body') => parseZernioEvent({
  event,
  message: { id: 'z1', conversationId: 'conv1', platformMessageId: 'wamid.1', text: 'Hola, vi su anuncio', direction: event === 'message.sent' ? 'outgoing' : 'incoming', sender: { phoneNumber: '+52 55 1111 2222', name: 'Ana' }, ...(where === 'message' ? { metadata } : {}) },
  ...(where === 'body' ? { metadata } : {}),
}).messages[0];

test('Zernio: metadata.referral (del evento o del mensaje) se vuelve el anuncio del chat; nada en mensajes enviados', () => {
  const ref = { source_type: 'ad', source_id: '120208000000001', source_url: 'https://fb.me/x', headline: 'Cabañas', ctwa_clid: 'ARAk' };
  assert.deepEqual(zev({ referral: ref }).ad, { adId: '120208000000001', sourceUrl: 'https://fb.me/x', headline: 'Cabañas', clickId: 'ARAk' });
  assert.equal(zev({ referral: { ad_id: '6045', ads_context_data: { ad_title: 'Promo' } } }, 'message.received', 'message').ad?.adId, '6045');
  assert.equal(zev({ referral: ref }, 'message.sent').ad, undefined);
  assert.equal(zev({ referral: { source_type: 'post', source_id: '1' } }).ad, undefined);
  assert.equal(zev({ quickReplyPayload: 'x' }).ad, undefined);
  assert.equal(zev(undefined).ad, undefined);
  assert.equal(zev({ referral: 'texto' }).ad, undefined);
});
