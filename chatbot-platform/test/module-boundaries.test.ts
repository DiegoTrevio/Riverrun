/**
 * Límites entre módulos: el Vendedor (src/modules/sales) no importa código de Atención (el motor del chatbot) y nadie
 * fuera de él importa al Vendedor; los dos se hablan solo por src/modules/core.ts. Así un cliente puede contratar uno
 * sin el otro. Ver docs/modulos.md.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '..', 'src');
const files = (dir: string): string[] => fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : /\.ts$/.test(d.name) ? [path.join(dir, d.name)] : []))
  : [];
/** Archivos de src/ que importa un archivo (solo rutas relativas), ya resueltos. */
const importsOf = (file: string): string[] => [...fs.readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)]
  .map((m) => path.relative(SRC, path.resolve(path.dirname(file), m[1])).replace(/\.js$/, '.ts'));
const rel = (f: string) => path.relative(SRC, f);

const ATTENTION = ['engine/', 'quotes/agent.ts', 'automation/'];
const inSales = (p: string) => p.startsWith('modules/sales/');

test('el Vendedor no importa el motor de Atención', () => {
  const bad = files(path.join(SRC, 'modules', 'sales')).flatMap((f) => importsOf(f).filter((i) => ATTENTION.some((a) => i.startsWith(a))).map((i) => `${rel(f)} → ${i}`));
  assert.deepEqual(bad, []);
});

test('nada fuera del Vendedor lo importa (se habla con él por src/modules/core.ts)', () => {
  const bad = files(SRC).filter((f) => !inSales(rel(f))).flatMap((f) => importsOf(f).filter(inSales).map((i) => `${rel(f)} → ${i}`));
  assert.deepEqual(bad, []);
});

test('la base compartida de módulos no depende de ninguno de los dos', () => {
  const bad = importsOf(path.join(SRC, 'modules', 'core.ts')).filter((i) => inSales(i) || ATTENTION.some((a) => i.startsWith(a)));
  assert.deepEqual(bad, []);
});

test('la revisión de imports sí detecta un import prohibido (prueba del detector)', () => {
  const tmp = fs.mkdtempSync(path.join(SRC, 'modules', '.probe-'));
  const probe = path.join(tmp, 'x.ts');
  fs.writeFileSync(probe, "import { Engine } from '../../engine/engine.js';\n");
  try {
    assert.deepEqual(importsOf(probe), ['engine/engine.ts']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
