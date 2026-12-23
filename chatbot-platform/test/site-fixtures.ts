/**
 * Páginas web de negocios de mentira, armadas como las hacen WordPress, Shopify, Wix o alguien a mano: un servidor local
 * que las sirve por ruta (`/wordpress/`, `/shopify/`…). Nunca se abre un sitio real.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
/** Un PNG liso de verdad (los navegadores y Word lo abren). */
export function png(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: width }, () => Buffer.from(rgba)))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

export const SVG_LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80"><rect width="240" height="80" rx="12" fill="#7a1fa2"/><circle cx="40" cy="40" r="20" fill="#ffb300"/></svg>';
/** Logo blanco sin fondo, como los que van sobre un encabezado oscuro. */
export const WHITE_LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80"><rect x="40" y="25" width="160" height="30" fill="#ffffff"/></svg>';

type Page = [type: string, body: string | Buffer] | { redirect: string };
const html = (head: string, body: string) => `<!doctype html><html lang="es"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

export const SITES: Record<string, Page> = {
  // WordPress: colores del tema en variables, y los de fábrica del editor y las redes, que no son de la marca.
  '/wordpress/': ['text/html; charset=utf-8', html(
    `<title>Clínica Dental Sonrisa | Dentistas en Monterrey</title><meta name="description" content="Clínica dental familiar en Monterrey con 15 a&ntilde;os de experiencia.">
     <link rel="stylesheet" href="/wordpress/style.css"><link rel="icon" href="/wordpress/icono.png"><link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;700" rel="stylesheet">
     <script type="application/ld+json">{"@context":"https://schema.org","@type":"Dentist","name":"Clínica Dental Sonrisa","telephone":"+52 81 1234 5678","address":{"@type":"PostalAddress","streetAddress":"Av. Juárez 123","addressLocality":"Monterrey"},"sameAs":["https://www.instagram.com/sonrisa"]}</script>`,
    `<header><a href="/wordpress/"><img class="custom-logo" src="/wordpress/logo.svg" alt="Sonrisa"></a><nav><a href="/wordpress/servicios">Servicios</a> <a href="/wordpress/contacto/">Contacto</a> <a href="/wordpress/aviso-de-privacidad">Aviso de privacidad</a></nav></header>
     <main><h1>Tu sonrisa en buenas manos</h1><p>Limpieza dental $600 y blanqueamiento $3,500. Agenda tu cita con nuestros especialistas.</p><a class="btn" href="/wordpress/contacto/">Agenda</a></main>
     <footer><a href="https://wa.me/528112345678">WhatsApp</a> <a href="mailto:hola@sonrisa.mx">hola@sonrisa.mx</a> <img src="/wordpress/visa.png" alt="Visa"></footer>`)],
  '/wordpress/servicios': ['text/html; charset=utf-8', html('<title>Servicios</title>', '<h1>Servicios</h1><p>Ortodoncia desde $15,000 en pagos.</p>')],
  '/wordpress/contacto/': ['text/html; charset=utf-8', html('<title>Contacto</title>', '<h1>Contacto</h1><p>Abrimos de lunes a viernes de 9 a 7.</p>')],
  '/wordpress/style.css': ['text/css', ':root{--wp--preset--color--vivid-red:#cf2e2e;--bs-primary:#0d6efd;--primary:#7a1fa2;--secondary:#ffb300}.btn{background:var(--primary);color:#fff}a{color:#7a1fa2}.facebook{background:#1877f2}.cta{background:#ffb300}'],
  '/wordpress/logo.svg': ['image/svg+xml', SVG_LOGO],
  '/wordpress/icono.png': ['image/png', png(32, 32, [122, 31, 162, 255])],
  // Shopify: theme-color, logo grande en PNG y catálogo en /collections/all.
  '/shopify/': ['text/html; charset=utf-8', html(
    '<title>Café Bruma</title><meta property="og:site_name" content="Café Bruma"><meta property="og:description" content="Café de especialidad tostado en Coatepec."><meta name="theme-color" content="#0b5d3b">',
    `<header class="header"><a href="/shopify/" class="header__logo"><img src="/shopify/logo.png?v=2" alt="Café Bruma" width="180"></a></header><a href="/shopify/collections/all">Catálogo</a>
     <p>Café en grano de Veracruz, recién tostado cada semana y enviado a todo México.</p><button style="background-color:#0b5d3b;color:#fff">Agregar</button><a href="tel:+522281234567">Llámanos</a>`)],
  '/shopify/collections/all': ['text/html; charset=utf-8', html('<title>Catálogo</title>', '<h1>Catálogo</h1><p>Bruma Clásico 500 g $240. Bruma Oscuro 500 g $260.</p>')],
  '/shopify/logo.png?v=2': ['image/png', png(200, 60, [11, 93, 59, 255])],
  // Hecha con JavaScript: casi sin texto, pero con su identidad en el encabezado.
  '/javascript/': ['text/html; charset=utf-8', html('<title>Estudio Norte</title><meta name="theme-color" content="#c2410c"><link rel="apple-touch-icon" href="/javascript/icono.png">', '<div id="root"></div><script src="/app.js"></script>')],
  '/javascript/icono.png': ['image/png', png(180, 180, [194, 65, 12, 255])],
  // A mano, sin hoja de estilo, en latin-1 y con el logo blanco sobre un encabezado oscuro.
  '/casera/': ['text/html; charset=iso-8859-1', Buffer.from(html('<title>Taller Muñoz</title>', '<div id="header" style="background:#123c69"><img src="/casera/logo-blanco.svg" alt="logo"></div><h1>Taller Muñoz</h1><p>Afinación $1,200. Frenos desde $900. Estamos en Calle Hidalgo 45, Puebla.</p>').replace('utf-8', 'iso-8859-1'), 'latin1')],
  '/casera/logo-blanco.svg': ['image/svg+xml', WHITE_LOGO],
  '/redirige': { redirect: '/shopify/' },
  '/interna': { redirect: 'http://169.254.169.254/latest/meta-data' },
  // Un «logo» que en realidad es otra cosa.
  '/falsa/': ['text/html; charset=utf-8', html('<title>Falsa</title>', '<header><img class="logo" src="/falsa/logo.png"></header><p>Un negocio con una imagen de logo que en realidad es una página de error del servidor.</p>')],
  '/falsa/logo.png': ['image/png', '<html>No encontrado</html>'],
};

export async function serveSites(): Promise<{ base: string; seen: string[]; close: () => void }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url!);
    const page = SITES[req.url!];
    if (!page) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('No existe'); }
    if ('redirect' in page) { res.writeHead(302, { location: page.redirect }); return res.end(); }
    res.writeHead(200, { 'content-type': page[0] }); res.end(page[1]);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}
