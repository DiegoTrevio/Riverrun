/**
 * Equipo de agentes sin base de datos: el catálogo de los 13, los contratos, las herramientas del equipo, el horario
 * (con el minuto de cada cuenta), los dos carriles del planificador y el texto del resumen diario.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPILOT_TOOLS } from '../src/copilot/tools/index.js';
import { toolSpec } from '../src/copilot/registry.js';
import { MCP_READ_TOOLS, MCP_WRITE_TOOLS, GUIDE_TOOL, PENDING_TOOL } from '../src/mcp/tools.js';
import { CATALOG, COMMON_RULES, RETIRED_ROLES, ROLES, ScheduleSchema, TEAM_TOOL_NAMES, TRAINER_TOOL_NAMES, NOTICE_TOOL_NAMES, NOTICE_ROLES, CRAFT_TOOL_NAMES, AUTONOMIES } from '../src/team/catalog.js';
import { CONTRACTS, TASK_KINDS, URGENT, URGENT_KINDS } from '../src/team/contracts.js';
import { digestText } from '../src/team/digest.js';
import { startAutonomy } from '../src/team/store.js';

test('nivel inicial: Campaña empieza pidiendo aprobación y gana «reversible»; los demás empiezan en su máximo', () => {
  assert.equal(startAutonomy('campana'), 'approve');
  for (const role of ROLES) {
    if (CATALOG[role].autonomy !== 'reversible') assert.equal(startAutonomy(role), CATALOG[role].autonomy, role);
  }
});
import { contractGuide, teamTools } from '../src/team/tools.js';
import { ALWAYS_APPROVE, riskForAgent } from '../src/team/runner.js';
import { accountOffsetMinutes, isRulesRole, lastSlot, pickFair, pickLanes, RULES_LANE_MAX, RULES_LANE_PER_ACCOUNT, scheduleDue, type Candidate } from '../src/team/scheduler.js';

const COPILOT = new Map(COPILOT_TOOLS.map((t) => [t.name, t]));
const ACC = '11111111-2222-4333-8444-555555555555';

test('catálogo: los 13 agentes del documento, cada uno con su clave', () => {
  assert.deepEqual([...ROLES], ['jefe', 'estratega', 'contenido', 'revisor_marca', 'campana', 'vendedor', 'seguimiento', 'auditor', 'organico', 'probador', 'inventario_precios', 'calidad_chats', 'entrenador']);
  assert.equal(ROLES.length, 13);
  assert.deepEqual(Object.keys(CATALOG).sort(), [...ROLES].sort());
  for (const role of ROLES) assert.equal(CATALOG[role].role, role);
  // El Reporte semanal ya no es un agente: lo hace el Jefe. Su nombre se queda para el historial.
  assert.ok(!(ROLES as readonly string[]).includes('reporte'));
  assert.ok(RETIRED_ROLES.reporte);
  assert.equal(CATALOG.probador.title, 'Probador de creativos');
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
      // Sin IA: no usan herramientas ni gastan; solo reciben las tareas que procesan sus reglas (ventas e interesados).
      assert.deepEqual(def.tools, [], where);
      assert.equal(def.budgetUsd, 0, where);
      for (const k of def.accepts) assert.ok(['venta', 'interesado_sin_cierre'].includes(k), `${where} no procesa ${k}`);
      assert.equal(def.autonomy, 'read', where);
      assert.notEqual(def.schedule.kind, 'off', `${where} necesita horario`);
    } else {
      // Herramientas reales del Copiloto (no las del propio Copiloto) o del equipo; al menos para entregar y pasar tareas.
      for (const name of def.tools) {
        const copilot = COPILOT.get(name);
        const team = (TEAM_TOOL_NAMES as readonly string[]).includes(name) || (def.role === 'entrenador' && (TRAINER_TOOL_NAMES as readonly string[]).includes(name))
          || ((NOTICE_ROLES as readonly string[]).includes(def.role) && (NOTICE_TOOL_NAMES as readonly string[]).includes(name))
          || (CRAFT_TOOL_NAMES as readonly string[]).includes(name);
        assert.ok(copilot || team, `${where}: «${name}» no existe`);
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
  assert.ok(!CATALOG.jefe.tools.some((t) => ['publicar', 'pedir_contenido', 'enviar_mensaje', 'crear_cobro'].includes(t)));
  // El Probador de creativos y el Entrenador solo consultan: nada que cambie cosas, publique o gaste.
  for (const role of ['probador', 'entrenador'] as const) {
    assert.equal(CATALOG[role].autonomy, 'read', role);
    for (const t of CATALOG[role].tools) {
      const tool = COPILOT.get(t);
      if (tool) assert.ok(!/^(publicar|pedir_contenido|preparar_|lanzar_|editar_|cambiar_|pausar_|reanudar_)/.test(t), `${role}: ${t}`);
    }
  }
  // Las pruebas del agente de WhatsApp pasaron del Probador a Calidad de chats.
  for (const t of ['ver_pruebas', 'editar_pruebas', 'correr_pruebas', 'probar_agente']) {
    assert.ok(CATALOG.calidad_chats.tools.includes(t), `calidad_chats: ${t}`);
    assert.ok(!CATALOG.probador.tools.includes(t), `probador: ${t}`);
  }
  // Solo el Entrenador lee el trabajo de todo el equipo y propone lecciones y niveles (etapa 3); no activa nada.
  for (const def of Object.values(CATALOG)) for (const t of TRAINER_TOOL_NAMES) assert.equal(def.tools.includes(t), def.role === 'entrenador', `${def.role}: ${t}`);
  assert.match(CATALOG.entrenador.ficha, /proponer_leccion/);
  assert.match(CATALOG.entrenador.ficha, /el dueño la aprueba/);
  assert.ok(!(TRAINER_TOOL_NAMES as readonly string[]).some((t) => /activar|aprobar|subir_nivel|retirar/.test(t)));
  // Solo Calidad de chats e Inventario y precios avisan al Vendedor (lo aprueba el dueño); nadie más.
  for (const def of Object.values(CATALOG)) for (const t of NOTICE_TOOL_NAMES) assert.equal(def.tools.includes(t), (NOTICE_ROLES as readonly string[]).includes(def.role), `${def.role}: ${t}`);
  assert.match(CATALOG.calidad_chats.ficha, /avisar_al_vendedor/);
  assert.match(CATALOG.inventario_precios.ficha, /avisar_al_vendedor/);
  assert.doesNotMatch(CATALOG.inventario_precios.ficha, /no hace falta avisarle/);
  assert.match(CATALOG.jefe.mondayRoutine ?? '', /reporte/);
  assert.ok(!CATALOG.revisor_marca.tools.some((t) => COPILOT.get(t) && !['ver_inventario', 'ver_contenido', 'ver_anuncios_whatsapp', 'ver_publicaciones', 'contexto_cuenta', 'meta_mcp_catalogo', 'meta_mcp_consultar'].includes(t)));
  // Ningún agente tiene herramientas para mandar mensajes a clientes ni cobrar.
  for (const def of Object.values(CATALOG)) {
    for (const t of ['enviar_mensaje', 'enviar_foto', 'crear_cobro', 'lanzar_campana', 'borrar_agente']) assert.ok(!def.tools.includes(t), `${def.role}: ${t}`);
  }
});

test('contratos: todo lo que se manda tiene quién lo reciba, y cada agente con IA recibe algo', () => {
  for (const def of Object.values(CATALOG)) {
    for (const k of def.sends) {
      const receivers = ROLES.filter((r) => r !== def.role && CATALOG[r].accepts.includes(k));
      assert.ok(receivers.length || CONTRACTS[k].toOwner, `${def.role} manda ${k} y nadie lo recibe`);
    }
    if (def.kind === 'ia') assert.ok(def.accepts.length, `${def.role} no recibe nada`);
  }
  // La cadena del documento: dueño → jefe → estratega/contenido → revisor; reporte al dueño.
  assert.ok(CONTRACTS.objetivo.fromOwner && CATALOG.jefe.accepts.includes('objetivo'));
  assert.ok(CATALOG.jefe.sends.includes('plan') && CATALOG.estratega.accepts.includes('plan'));
  assert.ok(CATALOG.estratega.sends.includes('brief_creativo') && CATALOG.contenido.accepts.includes('brief_creativo'));
  assert.ok(CATALOG.contenido.sends.includes('revision_marca') && CATALOG.revisor_marca.accepts.includes('revision_marca'));
  assert.ok(CATALOG.jefe.sends.includes('reporte') && CONTRACTS.reporte.toOwner, 'el Jefe hace el reporte del lunes');
  // Mapa de bandejas de la estructura (docs/equipo-de-agentes.md).
  const edge = (from: keyof typeof CATALOG, kind: string, to: keyof typeof CATALOG) =>
    assert.ok(CATALOG[from].sends.includes(kind as any) && CATALOG[to].accepts.includes(kind as any), `${from} → ${kind} → ${to}`);
  edge('probador', 'variantes', 'campana');
  edge('probador', 'ganadora', 'estratega');
  edge('contenido', 'pieza_lista', 'probador');
  edge('vendedor', 'venta', 'auditor');
  edge('vendedor', 'interesado_sin_cierre', 'seguimiento');
  for (const to of ['campana', 'probador', 'estratega', 'entrenador'] as const) edge('auditor', 'resultados_anuncios', to);
  edge('calidad_chats', 'calificacion_chats', 'entrenador');
  edge('entrenador', 'hallazgo', 'jefe');
  // Contratos estrictos: campos de más o variantes de más no pasan.
  const variantes = { prueba: 'Foto vs. texto', variable: 'foto', metrica: 'costo_por_chat', variantes: [{ nombre: 'A', texto: 'x', cambio: 'foto de frente' }, { nombre: 'B', texto: 'y', cambio: 'foto de lado' }] };
  assert.ok(CONTRACTS.variantes.payload.safeParse(variantes).success);
  assert.ok(!CONTRACTS.variantes.payload.safeParse({ ...variantes, extra: 1 }).success, 'sin campos de más');
  assert.ok(!CONTRACTS.variantes.payload.safeParse({ ...variantes, variantes: variantes.variantes.slice(0, 1) }).success, 'al menos 2 variantes');
  const venta = { venta_id: ACC, conversacion_id: ACC, tarjeta_id: '12', valor: 1500, moneda: 'MXN', ganada_en: '2026-12-15T15:00:00.000Z', anuncio_id: '1203', borrador_id: null, anuncio: null };
  assert.ok(CONTRACTS.venta.payload.safeParse(venta).success);
  assert.ok(!CONTRACTS.venta.payload.safeParse({ ...venta, anuncio_id: 'x y/z' }).success, 'id de anuncio con formato de Meta');
  assert.ok(!CONTRACTS.venta.payload.safeParse({ ...venta, valor: -1 }).success);
  assert.ok(!CONTRACTS.interesado_sin_cierre.payload.safeParse({ conversacion_id: ACC, tarjeta_id: '1', etapa: 'Cotizado', dias_sin_movimiento: 3, telefono: '55' }).success, 'sin datos personales de más');
  assert.ok(!CONTRACTS.hallazgo.payload.safeParse({ hallazgo: 'x', urgencia: 'me_urge' }).success, 'solo urgencias de la lista');
  // La lista de lo urgente es explícita y cerrada.
  assert.deepEqual([...URGENT_KINDS], ['campana_pausada', 'pago_o_precio', 'agente_sin_presupuesto', 'agente_bajo_nivel']);
  assert.deepEqual(Object.keys(URGENT), [...URGENT_KINDS]);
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
  // El Entrenador además lee turnos, tareas y memoria del equipo (solo consulta).
  const trainer = teamTools({ ...run, role: 'entrenador' as const });
  assert.deepEqual(trainer.map((t) => t.name).sort(), [...TEAM_TOOL_NAMES, ...TRAINER_TOOL_NAMES].sort());
  tools.push(...trainer.filter((t) => (TRAINER_TOOL_NAMES as readonly string[]).includes(t.name)));
  // Calidad de chats e Inventario y precios además proponen avisos al Vendedor.
  for (const role of NOTICE_ROLES) {
    const own = teamTools({ ...run, role });
    assert.deepEqual(own.map((t) => t.name).sort(), [...TEAM_TOOL_NAMES, ...NOTICE_TOOL_NAMES, ...(role === 'calidad_chats' ? ['muestra_de_chats'] : [])].sort(), role);
    if (role === 'calidad_chats') tools.push(...own.filter((t) => (NOTICE_TOOL_NAMES as readonly string[]).includes(t.name)));
  }
  // Cada herramienta de oficio es de un solo agente.
  for (const [name, role] of [['muestra_de_chats', 'calidad_chats'], ['ver_resultados_redes', 'organico']] as const) {
    assert.deepEqual(Object.values(CATALOG).filter((d) => d.tools.includes(name)).map((d) => d.role), [role]);
    tools.push(teamTools({ ...run, role }).find((t) => t.name === name)!);
  }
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

test('horario escalonado: cada cuenta en su propio minuto (0 a 57, de 3 en 3), estable', () => {
  const ids = Array.from({ length: 400 }, (_, i) => `${String(i).padStart(8, '0')}-0000-4000-8000-${String(i * 7919).padStart(12, '0')}`);
  const offsets = ids.map(accountOffsetMinutes);
  for (const o of offsets) assert.ok(o >= 0 && o <= 57 && o % 3 === 0, String(o));
  assert.equal(accountOffsetMinutes(ACC), accountOffsetMinutes(ACC), 'la misma cuenta, el mismo minuto');
  assert.ok(new Set(offsets).size >= 15, 'se reparten entre los minutos');
  const tz = 'America/Mexico_City';
  const now = new Date('2026-12-15T15:30:00Z'); // martes 09:30 en CDMX
  assert.equal(lastSlot({ kind: 'hourly' }, tz, now, 21)!.toISOString(), '2026-12-15T15:21:00.000Z');
  assert.equal(lastSlot({ kind: 'hourly' }, tz, now, 45)!.toISOString(), '2026-12-15T14:45:00.000Z', 'todavía no llega a su minuto: el de la hora anterior');
  assert.equal(lastSlot({ kind: 'daily', hour: 9 }, tz, now, 27)!.toISOString(), '2026-12-15T15:27:00.000Z');
  assert.equal(lastSlot({ kind: 'daily', hour: 9 }, tz, now, 33)!.toISOString(), '2026-12-14T15:33:00.000Z', 'hoy todavía no: el de ayer');
  assert.equal(lastSlot({ kind: 'weekly', day: 'tue', hour: 9 }, tz, now, 54)!.toISOString(), '2026-12-08T15:54:00.000Z');
  // Le toca una sola vez por hora: el turno de las 9:21 ya cuenta para la hora de las 9:21.
  assert.equal(scheduleDue({ kind: 'hourly' }, tz, now, new Date('2026-12-15T15:21:30Z'), null, 21), false);
  assert.equal(scheduleDue({ kind: 'hourly' }, tz, now, new Date('2026-12-15T15:10:00Z'), null, 21), true);
  assert.equal(scheduleDue({ kind: 'daily', hour: 9 }, tz, now, null, new Date('2026-12-15T15:00:00Z'), 33), false, 'encendido a las 9:00: su turno de las 9:33 aún no llega');
});

test('resumen del día: junta propuestas, campañas y hallazgos en un texto; sin nada, no hay resumen', () => {
  assert.equal(digestText([], []), null);
  const t = digestText(
    [{ role: 'contenido', title: 'Contenido', thread_id: ACC, count: 2 }],
    [{ kind: 'campana_lista', source: 'campana', title: 'Campaña: Promo de verano' }, { kind: 'hallazgo', source: 'auditor', title: 'Auditor de campañas: Decisiones' }, { kind: 'aprobacion', source: 'contenido', title: 'x' }],
  )!;
  assert.equal(t.count, 4);
  assert.match(t.title, /^Resumen del día: 4 cosas esperan tu revisión$/);
  assert.match(t.body, /Contenido \(2\)/);
  assert.match(t.body, /Promo de verano/);
  assert.match(t.body, /Nada se aprueba solo/);
});

// --- Reparto justo entre clientes ------------------------------------------------------------------------------------
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const due = (account: string, roles: readonly string[], trigger: Candidate['trigger'] = 'horario'): Candidate[] => roles.map((role) => ({ account_id: account, role, trigger }));
const caps = { maxConcurrent: 4, maxPerAccount: 2 };

test('reparto: una cuenta con sus 13 agentes pendientes no deja esperando al único de otra cuenta', () => {
  // La cuenta A llega primero con los 13; B tiene uno solo.
  const picks = pickFair([...due(A, ROLES), ...due(B, ['entrenador'])], { ...caps, running: [], lastServed: new Map() });
  assert.ok(picks.some((p) => p.account_id === B && p.role === 'entrenador'), 'B entra en esta misma vuelta');
  assert.equal(picks.filter((p) => p.account_id === A).length, 2, 'A no pasa de su tope por cuenta');
  assert.equal(picks.length, 3);
  // Aunque B haya tenido turno hace poco, A ya tiene sus 2 corriendo: B sigue entrando.
  const busy = [`${A}:jefe`, `${A}:estratega`];
  const next = pickFair([...due(A, ROLES.slice(2)), ...due(B, ['auditor'])], { ...caps, running: busy, lastServed: new Map([[A, 1], [B, 2]]) });
  assert.deepEqual(next.map((p) => `${p.account_id === A ? 'A' : 'B'}:${p.role}`), ['B:auditor']);
});

test('reparto: primero la cuenta que lleva más sin turno, por vueltas, sin pasar del tope total', () => {
  const lastServed = new Map([[A, 5], [B, 3]]); // C nunca tuvo turno
  const picks = pickFair([...due(A, ['jefe', 'entrenador', 'auditor']), ...due(B, ['jefe', 'entrenador']), ...due(C, ['jefe', 'entrenador'])], { ...caps, running: [], lastServed });
  assert.deepEqual(picks.map((p) => `${p.account_id === A ? 'A' : p.account_id === B ? 'B' : 'C'}:${p.role}`), ['C:jefe', 'B:jefe', 'A:jefe', 'C:entrenador']);
  // Los turnos que ya corren cuentan para los dos topes.
  assert.deepEqual(pickFair(due(B, ['entrenador']), { ...caps, running: [`${A}:a`, `${A}:b`, `${C}:a`, `${C}:b`], lastServed }), []);
  // Un agente que ya corre no se repite; dentro de una cuenta van primero los que tienen tareas.
  const own = pickFair([...due(A, ['jefe', 'entrenador']), ...due(A, ['auditor'], 'tarea')], { ...caps, running: [`${A}:jefe`], lastServed });
  assert.deepEqual(own.map((p) => p.role), ['auditor']);
  // Topes configurables: con 1 por cuenta y 10 en total, una vuelta da uno a cada cuenta.
  assert.equal(pickFair([...due(A, ROLES), ...due(B, ROLES), ...due(C, ROLES)], { maxConcurrent: 10, maxPerAccount: 1, running: [], lastServed: new Map() }).length, 3);
});

test('carril de reglas: Vendedor, Seguimiento y Auditor no cuentan contra los topes de los turnos con IA', () => {
  assert.deepEqual(ROLES.filter(isRulesRole), ['vendedor', 'seguimiento', 'auditor']);
  const lanes = { maxConcurrent: 8, maxPerAccount: 3, lastServed: new Map<string, number>() };
  // La cuenta A ya tiene sus 3 turnos con IA y el servidor sus 8: los de reglas de A y de B corren igual.
  const busy = [`${A}:jefe`, `${A}:estratega`, `${A}:contenido`, ...['a', 'b', 'c', 'd', 'e'].map((r) => `${B}:${r}`)];
  const picks = pickLanes([...due(A, ['campana', 'vendedor', 'auditor']), ...due(B, ['seguimiento', 'organico'])], { ...lanes, running: busy, runningRules: [] });
  assert.deepEqual(picks.map((p) => `${p.account_id === A ? 'A' : 'B'}:${p.role}`).sort(), ['A:auditor', 'A:vendedor', 'B:seguimiento']);
  // Y al revés: los de reglas corriendo no le quitan lugar a los de IA.
  const ia = pickLanes(due(A, ['jefe', 'estratega', 'contenido', 'campana']), { ...lanes, running: [], runningRules: [`${A}:vendedor`, `${A}:auditor`, `${A}:seguimiento`] });
  assert.equal(ia.length, 3, 'tope por cuenta de 3 con IA');
  // El carril de reglas tiene su propio tope.
  const many = Array.from({ length: 30 }, (_, i) => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`);
  const rules = pickLanes(many.flatMap((acc) => due(acc, ['vendedor', 'seguimiento', 'auditor', 'vendedor'])), { ...lanes, running: [], runningRules: [] });
  assert.equal(rules.length, RULES_LANE_MAX);
  assert.ok(RULES_LANE_PER_ACCOUNT >= 3, 'los tres de reglas de una cuenta caben a la vez');
});
