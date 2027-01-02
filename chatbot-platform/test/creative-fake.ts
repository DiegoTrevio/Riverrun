/**
 * Motor creativo simulado para las pruebas (contrato en docs/motor-creativo.md): un servidor HTTP local que guarda lo
 * que recibe y responde lo que cada prueba le pida. Nunca se llama al motor real ni a Higgsfield.
 */
import crypto from 'node:crypto';
import http from 'node:http';

export interface FakeJob { job_id: string; account_id: string; product_id: string | null; kind: string; options: unknown; budget_usd: number; idempotency_key: string; status: string; progress: number; spent_usd: number; outputs: unknown[]; error: unknown; log: string[] }
export interface FakeReq { method: string; path: string; auth: string; body: unknown; raw: Buffer }

/** Un JPEG gris de 4:5 en base64: lo que el motor devuelve como vista previa. */
const PREVIEW_JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAEC/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmAaQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB/9k=';

export const fake = {
  token: 'prueba-motor-sin-valor-real',
  requests: [] as FakeReq[],
  estimate: { usd: 0.16, worst_usd: 0.32, free: false, items: [{ what: 'fondo meta-historia', usd: 0.16 }], blocked: null as null | { code: string; message: string } },
  jobs: new Map<string, FakeJob>(),
  byKey: new Map<string, string>(),
  files: new Map<string, Buffer>(),
  cutout: { status: 'review', hero_ref: 'refs/01-foto.jpg', file: 'output/cutouts/hero.png', error: null as string | null },
  preview: { images: [PREVIEW_JPEG], problem: '', sample_background: true },
  /** Próximas respuestas forzadas por ruta ("POST /trabajos"): un error del contrato, un estado HTTP o una caída. */
  fail: new Map<string, { status: number; code?: string; message?: string; drop?: boolean }[]>(),
  photoN: 0,
  reset() {
    this.requests.length = 0;
    this.jobs.clear();
    this.byKey.clear();
    this.files.clear();
    this.fail.clear();
    this.estimate = { usd: 0.16, worst_usd: 0.32, free: false, items: [{ what: 'fondo meta-historia', usd: 0.16 }], blocked: null };
    this.cutout = { status: 'review', hero_ref: 'refs/01-foto.jpg', file: 'output/cutouts/hero.png', error: null };
    this.preview = { images: [PREVIEW_JPEG], problem: '', sample_background: true };
  },
  failNext(route: string, f: { status: number; code?: string; message?: string; drop?: boolean }) {
    const list = this.fail.get(route) ?? [];
    list.push(f);
    this.fail.set(route, list);
  },
  /** Termina un trabajo con piezas: guarda cada archivo y lo declara con su huella real (o una falsa si `badSha`). */
  finish(jobId: string, o: { spent: number; outputs?: { path: string; kind: string; data: Buffer; platform?: string; format?: string; badSha?: boolean; copy?: Record<string, unknown> }[]; status?: 'done' | 'error' | 'canceled'; error?: { code: string; message: string } }) {
    const j = this.jobs.get(jobId)!;
    j.status = o.status ?? 'done';
    j.spent_usd = o.spent;
    j.progress = 1;
    j.error = o.error ?? null;
    j.outputs = (o.outputs ?? []).map((x, i) => {
      this.files.set(`${j.account_id}/${j.product_id ?? 'marca'}/${x.path}`, x.data);
      const sha = crypto.createHash('sha256').update(x.data).digest('hex');
      return { id: `out-${i + 1}`, kind: x.kind, platform: x.platform ?? 'meta', format: x.format ?? 'meta-historia', path: x.path, bytes: x.data.length, sha256: x.badSha ? 'f'.repeat(64) : sha, width: 1440, height: 2560, duration: null, copy: x.copy ?? { headline: 'Tenis Modelo 2' } };
    });
  },
};

/**
 * Lo que el motor real acepta (pydantic con `extra="forbid"`, vidios/service_models.py): campos desconocidos o más
 * largos que su tope dan 400 `invalid`. El simulado lo revisa igual para que Riverrun no mande algo que el motor rechaza.
 */
type Shape = { [k: string]: number | Shape | 'fonts' | 'socials' | 'specs' | 'bool' };
const BRAND: Shape = {
  name: 200, description: 2000, website: 300, logo: 120, fonts: 'fonts',
  colors: { primary: 7, on_primary: 7, accent: 7, on_accent: 7, text: 7, muted: 7 },
  voice: { tone: -12, words_use: -30, words_avoid: -30, formality: 40, examples: -10 },
  audience: { who: 500, pains: -12, motives: -12, objections: -12 },
  offer: { value_props: -12, guarantees: -12, shipping: 300 },
  contact: { whatsapp: 40, phone: 40, email: 200, address: 300, hours: 200, website: 300, socials: 'socials' },
  guidelines: 1000,
};
const PRODUCT: Shape = { title: 200, description: 5000, price: 60, price_before: 60, subject_type: 40, copy: { title: 200, subtitle: 200, cta: 80 }, specs: 'specs', variants: 'bool', brief: 1500 };
export function motorRejects(shape: Shape, body: unknown, at = ''): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return `${at || 'cuerpo'}: no es un objeto`;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const rule = shape[k];
    const where = at ? `${at}.${k}` : k;
    if (rule === undefined) return `${where}: campo desconocido`;
    if (typeof rule === 'number') {
      // positivo: texto de hasta N; negativo: lista de hasta -N textos.
      if (rule > 0 ? typeof v !== 'string' || v.length > rule : !Array.isArray(v) || v.length > -rule || v.some((x) => typeof x !== 'string')) return `${where}: fuera de tope`;
    } else if (rule === 'fonts') {
      const names = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : null;
      if (!names || names.length > 8 || names.some((n) => String(n).length > 80)) return `${where}: máximo 8 fuentes`;
    } else if (rule === 'socials') {
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length > 12) return `${where}: máximo 12 redes`;
    } else if (rule === 'specs') {
      if (!Array.isArray(v) || v.length > 8) return `${where}: máximo 8`;
      for (const s of v) if (typeof s !== 'string' && (typeof s !== 'object' || String(s.label ?? '').length > 40 || String(s.value ?? '').length > 60 || Object.keys(s).some((x) => !['label', 'value'].includes(x)))) return `${where}: especificación fuera de tope`;
    } else if (rule === 'bool') {
      if (typeof v !== 'number' || v < 1 || v > 10) return `${where}: fuera de rango`;
    } else {
      const inner = motorRejects(rule, v, where);
      if (inner) return inner;
    }
  }
  return null;
}
/** Ids de plantilla, toma, imagen y plataforma del motor (ID_RE). */
const MOTOR_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;
/** Topes de `textos` (vidios/service_models.py → DesignTexts). */
const DESIGN_TEXTS: Record<string, number> = { titulo: 90, subtitulo: 200, boton: 40, etiqueta: 30, descuento: 12, vigencia: 40, modelo: 40, pie: 90, legal: 180, credito_etiqueta: 20, credito_valor: 12, credito_plazo: 20 };
function designTextsRejected(textos: any): string | null {
  for (const [k, v] of Object.entries(textos ?? {})) {
    if (k === 'datos' || k === 'beneficios') continue;
    if (!DESIGN_TEXTS[k] || String(v).length > DESIGN_TEXTS[k]) return `textos.${k}: no válido`;
  }
  return null;
}
function optionsRejected(options: any): string | null {
  const texts = designTextsRejected(options?.textos);
  if (texts) return texts;
  if (options && 'idea_id' in options) return 'idea_id: campo desconocido';
  for (const key of ['solo', 'plantillas', 'plataformas', 'tomas']) {
    const list = options?.[key];
    if (Array.isArray(list) && list.some((x) => !MOTOR_ID.test(String(x)))) return `${key}: id no válido`;
  }
  return null;
}

const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const err = (res: http.ServerResponse, status: number, code: string, message: string) => send(res, status, { error: { code, message } });

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://motor');
    const path = decodeURIComponent(url.pathname);
    let body: any = null;
    if ((req.headers['content-type'] ?? '').includes('json') && raw.length) body = JSON.parse(raw.toString());
    fake.requests.push({ method: req.method ?? '', path, auth: String(req.headers.authorization ?? ''), body, raw });
    if (req.headers.authorization !== `Bearer ${fake.token}`) return err(res, 401, 'auth', 'Token inválido');
    const route = `${req.method} ${path.replace(/\/[0-9a-f-]{36}/g, '/:id').replace(/\/trabajos\/[^/]+/, '/trabajos/:job')}`;
    const forced = fake.fail.get(route)?.shift();
    if (forced?.drop) return req.socket.destroy();
    if (forced) return forced.code ? err(res, forced.status, forced.code, forced.message ?? 'falla simulada') : send(res, forced.status, { detail: 'sin código' });
    let m: RegExpMatchArray | null;
    if (path === '/salud') return send(res, 200, { ok: true, version: 'prueba', higgsfield: true, claude: true, ffmpeg: true, rembg: true, workers: 1, queued: 0, running: 0 });
    if (req.method === 'PUT' && /^\/cuentas\/[^/]+\/marca$/.test(path)) {
      const bad = motorRejects(BRAND, body);
      return bad ? err(res, 400, 'invalid', bad) : send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && /^\/cuentas\/[^/]+\/marca\/logo$/.test(path)) return send(res, 200, { ok: true, name: 'logo.png' });
    if (req.method === 'PUT' && /^\/cuentas\/[^/]+\/productos\/[^/]+$/.test(path)) {
      const bad = motorRejects(PRODUCT, body);
      return bad ? err(res, 400, 'invalid', bad) : send(res, 200, { ok: true, refs: 0 });
    }
    if (req.method === 'DELETE' && /^\/cuentas\/[^/]+\/productos\/[^/]+$/.test(path)) return send(res, 200, { ok: true });
    if (req.method === 'POST' && /\/referencias$/.test(path)) return send(res, 200, { name: `${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8)}.png` });
    if (req.method === 'POST' && /\/fotos$/.test(path)) return send(res, 200, { name: `${String(++fake.photoN).padStart(2, '0')}-foto.jpg`, refs: fake.photoN });
    if (req.method === 'POST' && /\/disenos\/vista$/.test(path)) {
      const bad = designTextsRejected(body?.textos);
      return bad ? err(res, 400, 'invalid', bad) : send(res, 200, fake.preview);
    }
    if (req.method === 'DELETE' && /\/fotos\/[^/]+$/.test(path)) return send(res, 200, { ok: true });
    if (req.method === 'POST' && /\/videos-referencia$/.test(path)) return send(res, 200, { name: '0a1b2c3d4e5f6a7b.mp4', seconds: 12.5 });
    if (req.method === 'GET' && /\/recorte$/.test(path)) return send(res, 200, fake.cutout);
    if (req.method === 'POST' && /\/recorte\/aprobar$/.test(path)) {
      fake.cutout = { ...fake.cutout, status: body?.foto ? 'review' : body?.aprobar ? 'approved' : 'rejected', hero_ref: body?.foto ?? fake.cutout.hero_ref };
      return send(res, 200, fake.cutout);
    }
    if ((req.method === 'POST' && path === '/estimar') || (req.method === 'POST' && path === '/trabajos')) {
      const bad = optionsRejected(body?.options);
      if (bad) return err(res, 400, 'invalid', bad);
    }
    if (req.method === 'POST' && path === '/estimar') return send(res, 200, fake.estimate);
    if (req.method === 'POST' && path === '/trabajos') {
      const known = fake.byKey.get(body.idempotency_key);
      if (known) return send(res, 202, { job_id: known });
      if (!fake.estimate.free && fake.estimate.worst_usd > body.budget_usd + 1e-9) return err(res, 402, 'budget_exceeded', 'El trabajo costaría más que lo apartado');
      const id = `mj-${fake.jobs.size + 1}`;
      fake.byKey.set(body.idempotency_key, id);
      fake.jobs.set(id, { job_id: id, account_id: body.account_id, product_id: body.product_id, kind: body.kind, options: body.options, budget_usd: body.budget_usd, idempotency_key: body.idempotency_key, status: 'running', progress: 0.1, spent_usd: 0, outputs: [], error: null, log: ['Empezando'] });
      return send(res, 202, { job_id: id });
    }
    if ((m = path.match(/^\/trabajos\/([^/]+)\/cancelar$/)) && req.method === 'POST') {
      const j = fake.jobs.get(m[1]);
      if (!j) return err(res, 404, 'not_found', 'No existe');
      j.status = 'canceled';
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/trabajos\/([^/]+)$/)) && req.method === 'GET') {
      const j = fake.jobs.get(m[1]);
      if (!j) return err(res, 404, 'not_found', 'No existe');
      return send(res, 200, { job_id: j.job_id, account_id: j.account_id, product_id: j.product_id, kind: j.kind, status: j.status, progress: j.progress, log: j.log, estimate_usd: fake.estimate.usd, spent_usd: j.spent_usd, outputs: j.outputs, error: j.error });
    }
    if ((m = path.match(/^\/archivos\/(.+)$/)) && req.method === 'GET') {
      const f = fake.files.get(m[1]);
      if (!f) return err(res, 404, 'not_found', 'No existe el archivo');
      res.writeHead(200, { 'content-type': m[1].endsWith('.png') ? 'image/png' : 'application/octet-stream' });
      return res.end(f);
    }
    return err(res, 404, 'not_found', 'Ruta simulada desconocida');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
server.unref();
export const fakeUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

/** PNG de 1×1 válido (completo). */
export const PNG = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D49444154789C6360000002000154A24F5D0000000049454E44AE426082', 'hex');

export function multipart(buffer: Buffer, name = 'foto.png') {
  const b = '----contenido';
  return {
    payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), buffer, Buffer.from(`\r\n--${b}--\r\n`)]),
    'content-type': `multipart/form-data; boundary=${b}`,
  };
}
