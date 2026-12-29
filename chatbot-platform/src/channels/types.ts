import type { z } from 'zod';
import type { Transport } from '../engine/transport.js';
import type { Channel, ChannelType, Contact } from '../types.js';

/**
 * El anuncio del que vino el mensaje (Click-to-WhatsApp, Messenger o Instagram): lo manda Meta en el primer mensaje que
 * el cliente escribe al tocar el anuncio. Solo se guarda el id del anuncio y lo que se ve de él (nunca se sigue el enlace).
 */
export interface AdReferral {
  /** Id del anuncio en Meta (el mismo que se guarda al lanzar el anuncio a WhatsApp). */
  adId: string;
  /** Enlace https del anuncio o la publicación (si Meta lo da). */
  sourceUrl?: string;
  /** Título del anuncio. */
  headline?: string;
  /** Id del clic (ctwa_clid) que da Meta para medir conversiones. */
  clickId?: string;
}

/** Mensaje entrante normalizado, igual para todas las plataformas. */
export interface InboundMessage {
  messageId: string;
  /** Se guarda en el historial pero no se contesta (p. ej. correos por encima del freno de bucles). */
  captureOnly?: boolean;
  /** Por qué no se contesta (con `captureOnly`): queda en los datos del mensaje. */
  held?: string;
  /** Identificador del cliente en la plataforma. */
  externalId: string;
  phone: string;
  displayName: string;
  /** Enviado desde la cuenta del negocio (eco propio o respuesta manual de una persona). */
  fromMe: boolean;
  type: 'text' | 'image' | 'audio' | 'video' | 'document' | 'sticker' | 'location' | 'contact' | 'reaction' | 'other';
  text: string;
  /** Segundos Unix. */
  timestamp: number;
  /** El cliente tocó un botón: su identificador (el texto del mensaje es la etiqueta del botón). */
  payload?: string;
  /** El cliente usó «Responder» sobre otro mensaje: el id de ese mensaje en la plataforma y, si lo manda, su texto. */
  quoted?: { id?: string; text?: string };
  /** Referencia para descargar audio (transcripción). */
  media?: {
    id?: string;
    url?: string;
    mimeType?: string;
    /** Nombre del documento tal como lo envió el cliente. */
    filename?: string;
    /** Tamaño que declara la plataforma (se revisa antes de descargar). */
    size?: number;
    /** Duración de la nota de voz (para el costo de la transcripción). */
    seconds?: number;
  };
  /** El cliente llegó tocando un anuncio (para saber qué anuncio trae chats y ventas). */
  ad?: AdReferral;
}

export interface WebhookRequest {
  channel: Channel;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string | undefined>;
  body: any;
  rawBody?: Buffer;
}

export interface ParseResult {
  messages: InboundMessage[];
  /** Eventos informativos para los registros (p.ej. cambios de conexión). */
  notices?: { level: 'info' | 'warn'; message: string }[];
  /** Nuevo estado de conexión informado por la plataforma (WhatsApp: open | connecting | close). */
  connection?: string;
  /** Motivo de una desconexión (WhatsApp): logged_out | banned | replaced | connection_lost. */
  connectionReason?: string;
  /** QR nuevo enviado por la plataforma (WhatsApp: qrcode.updated). */
  qr?: string;
  /** Código por número que acompaña al QR nuevo (WhatsApp, si se vincula por número): sustituye al anterior. */
  pairingCode?: string;
}

export interface SetupResult {
  ok: boolean;
  message: string;
  /** Cambios de configuración a guardar (p.ej. nombre del bot de Telegram). */
  config?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

export interface ChannelAdapter {
  type: ChannelType;
  label: string;
  /** Autenticidad de la petición (firma o secreto). Si devuelve false, se rechaza con 401. */
  verifyRequest?(req: WebhookRequest): boolean;
  /** Verificación por GET (Meta). Devuelve el texto a responder o null si no es válida. */
  handleVerification?(req: WebhookRequest): string | null;
  parse(req: WebhookRequest): ParseResult;
  transport(channel: Channel, contact: Contact): Transport;
  downloadAudio?(channel: Channel, msg: InboundMessage): Promise<{ buffer: Buffer; mimeType: string } | null>;
  /** Foto o documento del cliente: los bytes tal como llegaron. Sin este método, el mensaje queda sin archivo y se indica el motivo. */
  downloadMedia?(channel: Channel, msg: InboundMessage): Promise<{ buffer: Buffer; mimeType: string; fileName?: string } | null>;
  /** Después de guardar lo recibido: confirmaciones que pide la plataforma (Telegram: que se tocó un botón). Nunca falla. */
  acknowledge?(req: WebhookRequest): Promise<void>;
  /** Conecta/valida el canal con la plataforma (registrar webhook, validar token...). */
  setup?(channel: Channel, webhookUrl: string): Promise<SetupResult>;
  status?(channel: Channel): Promise<{ state: string; details?: Record<string, unknown> }>;
  /** Valores que se generan al crear el canal (p.ej. tokens de verificación). */
  initialConfig?(): Record<string, unknown>;
  configSchema: z.ZodType<Record<string, any>>;
}

/** Archivos que se leen de un mismo mensaje del cliente (las redes admiten hasta 10 fotos por envío). */
const MAX_FILES_PER_MESSAGE = 10;

/**
 * Un mensaje con varios archivos: el primero conserva el identificador y el texto; los demás llegan como mensajes propios
 * («id#2», «id#3»…). El eco de algo que envió el negocio sigue siendo un solo mensaje.
 */
export function withExtraFiles(first: InboundMessage, files: Pick<InboundMessage, 'type' | 'media'>[]): InboundMessage[] {
  if (first.fromMe) return [first];
  const { payload: _payload, ad: _ad, ...base } = first;
  return [first, ...files.slice(0, MAX_FILES_PER_MESSAGE - 1).map((f, i) => ({ ...base, messageId: `${first.messageId}#${i + 2}`, text: '', type: f.type, media: f.media }))];
}

/** ¿Es el texto que se guarda cuando el cliente manda un archivo sin escribir nada? */
export function isMediaPlaceholder(content: string): boolean {
  return /^\[El cliente envió [^"\]]*\]$/.test(content.trim());
}

export function describeInbound(m: Pick<InboundMessage, 'type' | 'text'>): string {
  switch (m.type) {
    case 'text':
      return m.text;
    case 'image':
      return m.text ? `[El cliente envió una imagen con el texto: "${m.text}"]` : '[El cliente envió una imagen]';
    case 'audio':
      return '[El cliente envió una nota de voz]';
    case 'video':
      return m.text ? `[El cliente envió un video: "${m.text}"]` : '[El cliente envió un video]';
    case 'document':
      return `[El cliente envió un documento${m.text ? `: ${m.text}` : ''}]`;
    case 'sticker':
      return '[El cliente envió un sticker]';
    case 'location':
      return `[El cliente compartió una ubicación${m.text ? `: ${m.text}` : ''}]`;
    case 'contact':
      return `[El cliente compartió un contacto${m.text ? `: ${m.text}` : ''}]`;
    case 'reaction':
      return m.text ? `[El cliente reaccionó con ${m.text}]` : '[El cliente quitó una reacción]';
    default:
      return '[El cliente envió un mensaje no compatible]';
  }
}
