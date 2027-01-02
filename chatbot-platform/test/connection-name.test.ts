/** El panel habla de «conexión»: el proveedor de las redes no se nombra en lo que ve el negocio ni la cuenta maestra. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { hideProvider } from '../src/connection-name.js';

const PROVIDER = /\bzernio\b/i;
const root = new URL('..', import.meta.url).pathname;

/** Variables del servidor (no salen en el panel) y avisos de privacidad (nombran a quien recibe los datos). */
const EXEMPT = new Set(['src/config.ts', 'src/config-check.ts', 'src/routes/legal-pages.ts', 'src/routes/legal-pages-en.ts']);
/** Direcciones y nombres internos del código: no son texto para personas. */
const INTERNAL = /^(\/|\.{0,2}\/|https:\/\/zernio\.com$|x-zernio|zernio$|zernio:|zernio-)/i;
const SQL = /\b(SELECT|INSERT|UPDATE|FROM|WHERE|AND|OR)\b/;

function visibleTexts(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
    if (literal && PROVIDER.test(node.text) && !INTERNAL.test(node.text.trim()) && !SQL.test(node.text)) {
      found.push(node.text.replace(/\s+/g, ' ').slice(0, 120));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const filesIn = (dir: string, ext: string) =>
  (readdirSync(join(root, dir), { recursive: true }) as string[]).filter((f) => f.endsWith(ext)).map((f) => `${dir}/${f}`);

test('ningún texto del panel ni del servidor nombra al proveedor', () => {
  const files = [...filesIn('src', '.ts'), ...filesIn('public/js', '.js')].filter((f) => !EXEMPT.has(f));
  const named = files.flatMap((f) => visibleTexts(f).map((text) => `${f}: ${text}`));
  assert.deepEqual(named, []);
});

test('las traducciones y las páginas de ayuda tampoco', () => {
  for (const file of ['public/i18n/en.json', ...filesIn('public', '.html')]) {
    assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), PROVIDER, file);
  }
});

test('lo guardado antes y los errores de fuera se muestran sin el nombre', () => {
  assert.equal(hideProvider('Zernio: la cuenta se desconectó'), 'Conexión: la cuenta se desconectó');
  assert.equal(hideProvider('Zernio no confirmó la publicación'), 'El servicio de conexión no confirmó la publicación');
  assert.equal(hideProvider('Upgrade at https://zernio.com/pricing, please'), 'Upgrade at el servicio de conexión, please');
  assert.equal(hideProvider('Anuncios: Zernio respondió mal'), 'Anuncios: el servicio de conexión respondió mal');
  assert.equal(hideProvider('La cuenta de Zernio necesita pago'), 'La cuenta del servicio de conexión necesita pago');
  assert.equal(hideProvider('Nada que cambiar'), 'Nada que cambiar');
});
