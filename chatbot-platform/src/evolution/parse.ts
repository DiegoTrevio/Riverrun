import { fromContextInfo } from '../ads/referral.js';
import { describeInbound, type AdReferral, type InboundMessage } from '../channels/types.js';

/**
 * Normaliza el payload del webhook de Evolution API (evento messages.upsert)
 * a una estructura simple e independiente de la versión.
 */
export interface IncomingMessage extends InboundMessage {
  instance: string;
}

export function normalizeEventName(e: unknown): string {
  return String(e ?? '').toLowerCase().replace(/_/g, '.');
}

export function parseWebhook(payload: any): { event: string; instance: string; messages: IncomingMessage[] } {
  const event = normalizeEventName(payload?.event);
  const instance = String(payload?.instance ?? payload?.instanceName ?? '');
  const out: IncomingMessage[] = [];
  if (event !== 'messages.upsert') return { event, instance, messages: out };
  const items = Array.isArray(payload?.data) ? payload.data : payload?.data?.messages ?? [payload?.data];
  for (const d of items) {
    const m = parseOne(d, instance);
    if (m) out.push(m);
  }
  return { event, instance, messages: out };
}

function unwrap(message: any): any {
  let m = message ?? {};
  for (let i = 0; i < 4; i++) {
    const inner = m.ephemeralMessage?.message ?? m.viewOnceMessage?.message ?? m.viewOnceMessageV2?.message ?? m.documentWithCaptionMessage?.message ?? m.editedMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

/**
 * El anuncio del que vino el mensaje: el `contextInfo` con `externalAdReply` puede venir junto al mensaje
 * (`d.contextInfo`), en `messageContextInfo` o dentro del tipo de mensaje (p. ej. `extendedTextMessage.contextInfo`).
 * Nunca falla: sin anuncio reconocible devuelve undefined.
 */
function adOf(d: any, raw: any, msg: any): AdReferral | undefined {
  try {
    const places: unknown[] = [d?.contextInfo, d?.message?.messageContextInfo, raw?.messageContextInfo, msg?.messageContextInfo];
    for (const m of [msg, raw]) {
      if (!m || typeof m !== 'object') continue;
      for (const v of Object.values(m)) if (v && typeof v === 'object') places.push((v as any).contextInfo);
    }
    for (const ci of places) {
      const ad = fromContextInfo(ci);
      if (ad) return ad;
    }
  } catch {
    /* forma desconocida: sin anuncio */
  }
  return undefined;
}

/** Texto de un mensaje de WhatsApp (el citado llega completo dentro de `contextInfo.quotedMessage`). */
function textOf(message: any): string {
  const m = unwrap(message);
  const text = m.conversation ?? m.extendedTextMessage?.text ?? m.imageMessage?.caption ?? m.videoMessage?.caption ?? m.documentMessage?.caption ?? m.documentMessage?.fileName;
  return typeof text === 'string' ? text : '';
}

/** El mensaje al que el cliente respondió. Un anuncio o un reenvío también traen `contextInfo`, pero sin `stanzaId`. */
function quotedOf(d: any, msg: any): InboundMessage['quoted'] {
  const inner = Object.values(msg && typeof msg === 'object' ? msg : {}).map((v: any) => (v && typeof v === 'object' ? v.contextInfo : undefined));
  const ci: any = [...inner, d?.contextInfo].find((x: any) => typeof x?.stanzaId === 'string' && x.stanzaId);
  return ci ? { id: ci.stanzaId, text: textOf(ci.quotedMessage).slice(0, 1000) } : undefined;
}

function digits(s: string) {
  return (s || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function parseOne(d: any, instance: string): IncomingMessage | null {
  const key = d?.key;
  if (!key?.remoteJid || !key?.id) return null;
  const jid: string = key.remoteJid;
  // Ignorar grupos, estados y canales.
  if (jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return null;

  // WhatsApp puede usar identificadores @lid; el número real llega en campos alternos.
  const alt: string = key.remoteJidAlt || key.senderPn || d?.senderPn || '';
  const phone = jid.endsWith('@s.whatsapp.net') ? digits(jid) : digits(alt);

  const msg = unwrap(d.message);
  let type: IncomingMessage['type'] = 'other';
  let text = '';
  let media: IncomingMessage['media'];
  if (typeof msg.conversation === 'string') {
    type = 'text';
    text = msg.conversation;
  } else if (msg.extendedTextMessage) {
    type = 'text';
    text = msg.extendedTextMessage.text ?? '';
  } else if (msg.imageMessage) {
    type = 'image';
    text = msg.imageMessage.caption ?? '';
    media = { mimeType: msg.imageMessage.mimetype || undefined, size: Number(msg.imageMessage.fileLength) || undefined };
  } else if (msg.audioMessage) {
    type = 'audio';
    const seconds = Number(msg.audioMessage.seconds) || undefined;
    if (seconds) media = { seconds };
  } else if (msg.videoMessage) {
    type = 'video';
    text = msg.videoMessage.caption ?? '';
    // Con su tamaño se rechaza antes de descargar un video que no cabe (no se trae completo a memoria).
    media = { mimeType: msg.videoMessage.mimetype || undefined, size: Number(msg.videoMessage.fileLength) || undefined };
  } else if (msg.documentMessage) {
    type = 'document';
    const fileName = msg.documentMessage.fileName ?? '';
    text = msg.documentMessage.caption ?? fileName;
    media = { mimeType: msg.documentMessage.mimetype || undefined, filename: fileName || undefined, size: Number(msg.documentMessage.fileLength) || undefined };
  } else if (msg.stickerMessage) {
    type = 'sticker';
  } else if (msg.locationMessage) {
    type = 'location';
    const l = msg.locationMessage;
    text = [l.name, l.address, l.degreesLatitude && `${l.degreesLatitude},${l.degreesLongitude}`].filter(Boolean).join(' - ');
  } else if (msg.contactMessage) {
    type = 'contact';
    text = msg.contactMessage.displayName ?? '';
  } else if (msg.reactionMessage) {
    type = 'reaction';
    text = msg.reactionMessage.text ?? '';
  } else if (msg.buttonsResponseMessage || msg.listResponseMessage || msg.templateButtonReplyMessage) {
    type = 'text';
    text =
      msg.buttonsResponseMessage?.selectedDisplayText ??
      msg.listResponseMessage?.title ??
      msg.templateButtonReplyMessage?.selectedDisplayText ??
      '';
  } else if (msg.protocolMessage || msg.senderKeyDistributionMessage) {
    return null; // mensajes de sistema (borrados, llaves, etc.)
  }
  const ad = key.fromMe ? undefined : adOf(d, d.message, msg);
  const quoted = key.fromMe || type === 'reaction' ? undefined : quotedOf(d, msg);

  return {
    instance,
    messageId: key.id,
    externalId: jid,
    phone,
    displayName: d.pushName ?? '',
    fromMe: !!key.fromMe,
    type,
    text: String(text ?? '').trim(),
    timestamp: Number(d.messageTimestamp ?? Math.floor(Date.now() / 1000)),
    ...(media ? { media } : {}),
    ...(ad ? { ad } : {}),
    ...(quoted ? { quoted } : {}),
  };
}

/** Compatibilidad: representación textual de un mensaje entrante. */
export const describeIncoming = describeInbound;
