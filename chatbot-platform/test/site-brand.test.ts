/** La identidad de un negocio a partir de su página web: colores, logo, contacto y páginas internas. Sin base de datos. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { serveSites } from './site-fixtures.js';

const { config } = await import('../src/config.js');
const { readSite, usefulLinks, withoutChrome } = await import('../src/site-brand/read.js');
const { extractIdentity } = await import('../src/site-brand/extract.js');
const { brandColors } = await import('../src/site-brand/colors.js');
const { readTags } = await import('../src/site-brand/html.js');
const { BrandProfile } = await import('../src/creative/brand.js');

let site: Awaited<ReturnType<typeof serveSites>>;
const allowed = config.allowPrivateWebhooks;
before(async () => { site = await serveSites(); config.allowPrivateWebhooks = true; });
after(() => { site.close(); config.allowPrivateWebhooks = allowed; });
const read = async (path: string) => { const r = await readSite(site.base + path); assert.ok(r, path); return r; };

test('WordPress: nombre, descripción, logo, colores del tema, letra y contacto', async () => {
  const r = await read('/wordpress/');
  assert.equal(r.identity.name, 'Clínica Dental Sonrisa');
  assert.equal(r.identity.website, `${site.base}/wordpress`);
  assert.equal(r.identity.description, 'Clínica dental familiar en Monterrey con 15 años de experiencia.');
  assert.equal(r.identity.colors?.primary?.toLowerCase(), '#7a1fa2');
  assert.equal(r.identity.colors?.accent?.toLowerCase(), '#ffb300');
  assert.deepEqual(r.identity.web_fonts, ['Poppins']);
  assert.equal(r.identity.contact?.whatsapp, '+528112345678');
  assert.equal(r.identity.contact?.email, 'hola@sonrisa.mx');
  assert.match(r.identity.contact?.address ?? '', /Av\. Juárez 123/);
  assert.equal(r.identity.contact?.socials?.instagram, 'https://www.instagram.com/sonrisa');
  assert.equal(r.logo?.mime, 'image/svg+xml');
});

test('lee las páginas internas útiles (precios, contacto) y no las legales', async () => {
  const r = await read('/wordpress/');
  assert.deepEqual(r.pages.map((p) => new URL(p).pathname), ['/wordpress/', '/wordpress/servicios', '/wordpress/contacto/']);
  assert.match(r.source!.text, /Limpieza dental \$600/);
  assert.match(r.source!.text, /Ortodoncia desde \$15,000/);
  assert.match(r.source!.text, /lunes a viernes de 9 a 7/);
  assert.ok(!site.seen.some((u) => u.includes('privacidad')));
});

test('Shopify: el theme-color manda, el logo PNG se baja y el teléfono sale del enlace', async () => {
  const r = await read('/shopify/');
  assert.equal(r.identity.name, 'Café Bruma');
  assert.equal(r.identity.colors?.primary?.toLowerCase(), '#0b5d3b');
  assert.equal(r.logo?.mime, 'image/png');
  assert.equal(r.identity.contact?.phone, '+522281234567');
  assert.match(r.source!.text, /Bruma Oscuro 500 g \$260/);
});

test('una página que se dibuja con JavaScript no da texto, pero sí su identidad', async () => {
  const r = await read('/javascript/');
  assert.equal(r.source, null);
  assert.equal(r.identity.colors?.primary?.toLowerCase(), '#c2410c');
  assert.equal(r.logo?.mime, 'image/png');
});

test('página hecha a mano en latin-1: acentos bien leídos y color del encabezado', async () => {
  const r = await read('/casera/');
  assert.equal(r.identity.name, 'Taller Muñoz');
  assert.equal(r.identity.colors?.primary?.toLowerCase(), '#123c69');
  assert.equal(r.logo?.mime, 'image/svg+xml');
});

test('sigue la redirección de la portada y resuelve sus enlaces desde la dirección final', async () => {
  const r = await read('/redirige');
  assert.equal(new URL(r.pages[0]).pathname, '/shopify/');
  assert.equal(r.logo?.mime, 'image/png');
});

test('un logo que en realidad no es imagen no se guarda', async () => {
  assert.equal((await read('/falsa/')).logo, null);
});

test('la red interna no se toca', async () => {
  config.allowPrivateWebhooks = false;
  try { await assert.rejects(readSite(`${site.base}/shopify/`)); } finally { config.allowPrivateWebhooks = true; }
  const n = site.seen.length;
  config.allowPrivateWebhooks = false;
  try { await assert.rejects(readSite('http://localhost/')); } finally { config.allowPrivateWebhooks = true; }
  assert.equal(site.seen.length, n);
});

test('lo que se propone siempre se puede guardar tal cual', async () => {
  for (const p of ['/wordpress/', '/shopify/', '/javascript/', '/casera/', '/falsa/']) assert.equal(BrandProfile.safeParse((await read(p)).identity).success, true, p);
  // Textos larguísimos, correos rotos y redes con direcciones que no son web se recortan o se dejan fuera.
  const long = 'x'.repeat(5000);
  const { profile } = extractIdentity([{ url: 'https://a.mx/', html: `<title>${long}</title><meta name="description" content="${long}"><a href="mailto:no-es-correo">x</a><a href="tel:${'9'.repeat(200)}">t</a><a href="javascript:alert(1)//instagram.com/x">i</a><script type="application/ld+json">{"@type":"Store","name":{"a":1},"telephone":["1"],"address":"${long}","openingHours":["${long}"]}</script>` }], []);
  const parsed = BrandProfile.safeParse(profile);
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  assert.doesNotMatch(JSON.stringify(profile), /javascript:/);
});

test('colores: los de fábrica de Bootstrap, WordPress y redes no son de la marca; sin color claro no se inventa', () => {
  assert.deepEqual(brandColors({ css: [':root{--bs-primary:#0d6efd;--wp--preset--color--vivid-red:#cf2e2e}.fb{background:#1877f2}'], inline: [], themeColor: '' }).primary ?? '', '');
  assert.equal(brandColors({ css: ['body{color:#333;background:#fff}'], inline: [], themeColor: '#ffffff' }).primary ?? '', '');
  assert.equal(brandColors({ css: ['.btn-primary{background:rgb(200, 30, 60)}'], inline: [], themeColor: '' }).primary?.toLowerCase(), '#c81e3c');
});

test('withoutChrome quita solo el menú y el pie repetidos', () => {
  assert.equal(withoutChrome('Menú\nPrecios\nCorte $200\nPie', 'Menú\nInicio\nPie'), 'Precios\nCorte $200');
});

test('usefulLinks: mismo sitio, sin repetir y como máximo cinco', () => {
  const links = Array.from({ length: 12 }, (_, i) => `<a href="/servicios/${i}">s</a>`).join('');
  const got = usefulLinks({ url: 'https://www.a.mx/', html: `<a href="https://otro.mx/precios">x</a><a href="/precios#a">p</a><a href="https://a.mx/precios/">p</a><a href="/lista-de-precios.pdf">pdf</a>${links}` });
  assert.equal(got.length, 5);
  assert.equal(got[0], 'https://www.a.mx/precios');
  assert.ok(!got.some((u) => u.includes('otro.mx') || u.endsWith('.pdf')));
});

test('un negocio con «legal» o «cuentas» en su dominio también se lee por dentro', () => {
  assert.deepEqual(usefulLinks({ url: 'https://abogadoslegal.mx/', html: '<a href="/servicios">Servicios</a><a href="/aviso-legal">Contacto legal</a>' }), ['https://abogadoslegal.mx/servicios']);
});

test('una página hecha para trabar al lector se termina rápido', () => {
  const N = 300_000;
  const hostile = ['<'.repeat(N), '<a '.repeat(N / 3), '<svg class="logo">'.repeat(N / 18), `<a href="${'"<a '.repeat(N / 4)}`, '<!--'.repeat(N / 4), '<script type="application/ld+json">{'.repeat(N / 35), '<header>'.repeat(N / 8),
    '<svg class="logo">'.repeat(150_000), `<a href="/${'/'.repeat(19_000)}a">x</a>`.repeat(150), `<a href="/servicios/${'/'.repeat(1_900)}a">x</a>`.repeat(1_000), '<a>'.repeat(1_000_000)];
  const css = ['a{'.repeat(N / 2), '{'.repeat(N), `${'--primary:var(--primary);'.repeat(N / 25)}`, '/*'.repeat(N / 2), `.btn{background:${'rgb('.repeat(N / 4)}`, `${'a{'.repeat(N / 2)}}`];
  const start = performance.now();
  for (const x of hostile) { readTags(x); extractIdentity([{ url: 'https://a.mx/', html: x }], []); usefulLinks({ url: 'https://a.mx/', html: x }); }
  for (const x of css) brandColors({ css: [x], inline: [], themeColor: '' });
  const ms = performance.now() - start;
  assert.ok(ms < 5000, `${Math.round(ms)} ms`);
});
