/** Equipo de agentes sin base de datos: el catálogo de los 13, los contratos, las herramientas del equipo y el horario. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPILOT_TOOLS } from '../src/copilot/tools/index.js';
import { toolSpec } from '../src/copilot/registry.js';
import { MCP_READ_TOOLS, MCP_WRITE_TOOLS, GUIDE_TOOL, PENDING_TOOL } from '../src/mcp/tools.js';
import { CATALOG, COMMON_RULES, ROLES, ScheduleSchema, TEAM_TOOL_NAMES, AUTONOMIES } from '../src/team/catalog.js';
import { CONTRACTS, TASK_KINDS } from '../src/team/contracts.js';
import { contractGuide, teamTools } from '../src/team/tools.js';
import { ALWAYS_APPROVE, riskForAgent } from '../src/team/runner.js';
import { lastSlot, pickFair, scheduleDue, type Candidate } from '../src/team/scheduler.js';

const COPILOT = new Map(COPILOT_TOOLS.map((t) => [t.name, t]));
const ACC = '11111111-2222-4333-8444-555555555555';

test('catálogo: los 13 agentes del documento, cada uno con su clave', () => {
  assert.deepEqual([...ROLES], ['jefe', 'estratega', 'contenido', 'revisor_marca', 'campana', 'vendedor', 'seguimiento', 'auditor', 'organico', 'probador', 'inventario_precios', 'calidad_chats', 'reporte']);
  assert.deepEqual(Object.keys(CATALOG).sort(), [...ROLES].sort());
  for (const role of ROLES) assert.equal(CATALOG[role].role, role);
});

test('catálogo: cada agente es completo y coherente', () => {
  for (const def of Object.values(CATALOG)) {
    const where = def.role;
    assert.ok(def.title.length >= 3, where);
    assert.ok(def.summary.length >= 20 && def.summary.length <= 160, `${where}: resumen`);
    assert.ok(def.ficha.length >= 150, `${where}: ficha`);
    assert.ok(['ia', 'reglas'].includes(def.kind), where);
    assert.ok(AUTONOMIES.includes(def.autonomy), where);
    assert.ok(ScheduleSchema.safeParse(def.schedule).success, `${where}: horario`);
    assert.ok(def.budgetUsd >= 0 && def.budgetUsd <= 100, `${where}: tope`);
    assert.equal(new Set(def.tools).size, def.tools.length, `${where}: herramientas repetidas`);
    for (const k of [...def.accepts, ...def.sends]) assert.ok((TASK_KINDS as readonly string[]).includes(k), `${where}: ${k}`);
    for (const k of def.sends) assert.ok(!CONTRACTS[k].systemOnly, `${where} no puede mandar ${k}`);
    if (def.kind === 'reglas') {
      // Sin IA: no usan herramientas, no gastan y no reciben tareas.
      assert.deepEqual(def.tools, [], where);
      assert.equal(def.budgetUsd, 0, where);
      assert.deepEqual(def.accepts, [], where);
      assert.equal(def.autonomy, 'read', where);
      assert.notEqual(def.schedule.kind, 'off', `${where} necesita horario`);
    } else {
      // Herramientas reales del Copiloto (no las del propio Copiloto) o del equipo; al menos para entregar y pasar tareas.
      for (const name of def.tools) {
        const copilot = COPILOT.get(name);
        assert.ok(copilot || (TEAM_TOOL_NAMES as readonly string[]).includes(name), `${where}: «${name}» no existe`);
        assert.ok(!copilot?.meta, `${where}: «${name}» es del Copiloto`);
        assert.ok(!copilot || copilot.roles.includes('admin'), `${where}: «${name}» no la puede usar un administrador`);
      }
      for (const name of TEAM_TOOL_NAMES) assert.ok(def.tools.includes(name), `${where}: falta ${name}`);
      assert.ok(def.budgetUsd > 0, where);
    }
  }
});

test('catálogo: los roles de solo consulta no tienen herramientas que cambian cosas, y lo que gasta queda donde debe', () => {
  const contenido = CATALOG.contenido.tools;
  assert.ok(contenido.includes('pedir_contenido'));
  assert.ok(!CATALOG.reporte.tools.some((t) => ['publicar', 'pedir_contenido', 'enviar_mensaje', 'crear_cobro'].includes(t)));
  assert.ok(!CATALOG.revisor_marca.tools.some((t) => COPILOT.get(t) && !['ver_inventario', 'ver_contenido', 'ver_anuncios_whatsapp', 'ver_publicaciones', 'contexto_cuenta'].includes(t)));
  // Ningún agente tiene herramientas para mandar mensajes a clientes ni cobrar.
  for (const def of Object.values(CATALOG)) {
    for (const t of ['enviar_mensaje', 'enviar_foto', 'crear_cobro', 'lanzar_campana', 'borrar_agente']) assert.ok(!def.tools.includes(t), `${def.role}: ${t}`);
  }
});

test('contratos: todo lo que se manda tiene quién lo reciba, y cada agente con IA recibe algo', () => {
  for (const def of Object.values(CATALOG)) {
    for (const k of def.sends) {
      const receivers = ROLES.filter((r) => r !== def.role && CATALOG[r].kind === 'ia' && CATALOG[r].accepts.includes(k));
      assert.ok(receivers.length || CONTRACTS[k].toOwner, `${def.role} manda ${k} y nadie lo recibe`);
    }
    if (def.kind === 'ia') assert.ok(def.accepts.length, `${def.role} no recibe nada`);
  }
  // La cadena del documento: dueño → jefe → estratega/contenido → revisor; reporte al dueño.
  assert.ok(CONTRACTS.objetivo.fromOwner && CATALOG.jefe.accepts.includes('objetivo'));
  assert.ok(CATALOG.jefe.sends.includes('plan') && CATALOG.estratega.accepts.includes('plan'));
  assert.ok(CATALOG.estratega.sends.includes('brief_creativo') && CATALOG.contenido.accepts.includes('brief_creativo'));
  assert.ok(CATALOG.contenido.sends.includes('revision_marca') && CATALOG.revisor_marca.accepts.includes('revision_marca'));
  assert.ok(CATALOG.reporte.sends.includes('reporte') && CONTRACTS.reporte.toOwner);
  assert.ok(CONTRACTS.aviso.systemOnly);
  // Contratos válidos y con ejemplo que pasa.
  assert.ok(CONTRACTS.revision_marca.result!.safeParse({ dictamen: 'cambios', motivos: ['Precio distinto'] }).success);
  assert.ok(!CONTRACTS.revision_marca.result!.safeParse({ dictamen: 'quiza' }).success);
  assert.ok(!CONTRACTS.brief_creativo.payload.safeParse({ mensaje: 'x', publico: 'y', canal: 'tiktok' }).success);
});

test('herramientas del equipo: cortas, con esquema limpio y fuera del Copiloto y de MCP', () => {
  const run = { accountId: ACC, role: 'jefe' as const, task: null, delivered: false, sent: [], notes: 0 };
  const tools = teamTools(run);
  assert.deepEqual(tools.map((t) => t.name).sort(), [...TEAM_TOOL_NAMES].sort());
  const mcpNames = new Set([...MCP_READ_TOOLS, ...MCP_WRITE_TOOLS].map((t) => t.name).concat([GUIDE_TOOL, PENDING_TOOL]));
  for (const t of tools) {
    assert.ok(t.description.length <= 220, `${t.name}: ${t.description.length} caracteres`);
    assert.ok(!COPILOT.has(t.name), `${t.name} está en el Copiloto`);
    assert.ok(!mcpNames.has(t.name), `${t.name} está en MCP`);
    assert.equal(t.meta, true);
    const spec = toolSpec(t);
    assert.equal(spec.parameters.type, 'object');
    assert.equal(JSON.stringify(spec).includes('$schema'), false);
  }
  // Las fichas no se filtran entre agentes: la guía de contratos de uno no trae la ficha de otro.
  assert.ok(!contractGuide('contenido').includes(CATALOG.jefe.ficha.slice(0, 40)));
  assert.ok(COMMON_RULES.includes('Nunca inventes precios'));
});

test('riesgo por autonomía: approve pide aprobación de lo reversible; lo que llega a clientes o gasta siempre se aprueba', () => {
  assert.equal(riskForAgent({ level: 'reversible', reasons: [] }, 'approve', 'etiquetar').level, 'confirm');
  assert.equal(riskForAgent({ level: 'reversible', reasons: [] }, 'reversible', 'preparar_anuncio_whatsapp').level, 'reversible');
  assert.equal(riskForAgent({ level: 'reversible', reasons: [] }, 'reversible', 'cambiar_unidad').level, 'confirm');
  assert.equal(riskForAgent({ level: 'code', reasons: [] }, 'reversible', 'pedir_contenido').level, 'code');
  assert.equal(riskForAgent({ level: 'read', reasons: [] }, 'approve', 'ver_inventario').level, 'read');
  for (const name of ALWAYS_APPROVE) assert.ok(COPILOT.has(name), name);
});

test('horario: el último turno que le tocaba, en la zona del negocio', () => {
  const tz = 'America/Mexico_City'; // UTC-6, sin horario de verano
  const now = new Date('2026-12-15T15:30:00Z'); // martes 09:30 en CDMX
  assert.equal(lastSlot({ kind: 'off' }, tz, now), null);
  assert.equal(lastSlot({ kind: 'hourly' }, tz, now)!.toISOString(), '2026-12-15T15:00:00.000Z');
  assert.equal(lastSlot({ kind: 'daily', hour: 8 }, tz, now)!.toISOString(), '2026-12-15T14:00:00.000Z');
  assert.equal(lastSlot({ kind: 'daily', hour: 22 }, tz, now)!.toISOString(), '2026-12-15T04:00:00.000Z');
  assert.equal(lastSlot({ kind: 'weekly', day: 'mon', hour: 9 }, tz, now)!.toISOString(), '2026-12-14T15:00:00.000Z');
  assert.equal(lastSlot({ kind: 'weekly', day: 'tue', hour: 10 }, tz, now)!.toISOString(), '2026-12-08T16:00:00.000Z');
  // Le toca si el horario es posterior a su último turno y a cuando lo encendieron.
  const daily = { kind: 'daily', hour: 8 } as const;
  assert.equal(scheduleDue(daily, tz, now, null, new Date('2026-12-14T00:00:00Z')), true);
  assert.equal(scheduleDue(daily, tz, now, new Date('2026-12-15T14:01:00Z'), null), false);
  assert.equal(scheduleDue(daily, tz, now, null, new Date('2026-12-15T14:30:00Z')), false, 'encendido después de las 8: hasta mañana');
  assert.equal(scheduleDue({ kind: 'off' }, tz, now, null, null), false);
});

// --- Reparto justo entre clientes ------------------------------------------------------------------------------------
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const due = (account: string, roles: readonly string[], trigger: Candidate['trigger'] = 'horario'): Candidate[] => roles.map((role) => ({ account_id: account, role, trigger }));
const caps = { maxConcurrent: 4, maxPerAccount: 2 };

test('reparto: una cuenta con sus 13 agentes pendientes no deja esperando al único de otra cuenta', () => {
  // La cuenta A llega primero con los 13; B tiene uno solo.
  const picks = pickFair([...due(A, ROLES), ...due(B, ['reporte'])], { ...caps, running: [], lastServed: new Map() });
  assert.ok(picks.some((p) => p.account_id === B && p.role === 'reporte'), 'B entra en esta misma vuelta');
  assert.equal(picks.filter((p) => p.account_id === A).length, 2, 'A no pasa de su tope por cuenta');
  assert.equal(picks.length, 3);
  // Aunque B haya tenido turno hace poco, A ya tiene sus 2 corriendo: B sigue entrando.
  const busy = [`${A}:jefe`, `${A}:estratega`];
  const next = pickFair([...due(A, ROLES.slice(2)), ...due(B, ['auditor'])], { ...caps, running: busy, lastServed: new Map([[A, 1], [B, 2]]) });
  assert.deepEqual(next.map((p) => `${p.account_id === A ? 'A' : 'B'}:${p.role}`), ['B:auditor']);
});

test('reparto: primero la cuenta que lleva más sin turno, por vueltas, sin pasar del tope total', () => {
  const lastServed = new Map([[A, 5], [B, 3]]); // C nunca tuvo turno
  const picks = pickFair([...due(A, ['jefe', 'reporte', 'auditor']), ...due(B, ['jefe', 'reporte']), ...due(C, ['jefe', 'reporte'])], { ...caps, running: [], lastServed });
  assert.deepEqual(picks.map((p) => `${p.account_id === A ? 'A' : p.account_id === B ? 'B' : 'C'}:${p.role}`), ['C:jefe', 'B:jefe', 'A:jefe', 'C:reporte']);
  // Los turnos que ya corren cuentan para los dos topes.
  assert.deepEqual(pickFair(due(B, ['reporte']), { ...caps, running: [`${A}:a`, `${A}:b`, `${C}:a`, `${C}:b`], lastServed }), []);
  // Un agente que ya corre no se repite; dentro de una cuenta van primero los que tienen tareas.
  const own = pickFair([...due(A, ['jefe', 'reporte']), ...due(A, ['auditor'], 'tarea')], { ...caps, running: [`${A}:jefe`], lastServed });
  assert.deepEqual(own.map((p) => p.role), ['auditor']);
  // Topes configurables: con 1 por cuenta y 10 en total, una vuelta da uno a cada cuenta.
  assert.equal(pickFair([...due(A, ROLES), ...due(B, ROLES), ...due(C, ROLES)], { maxConcurrent: 10, maxPerAccount: 1, running: [], lastServed: new Map() }).length, 3);
});
