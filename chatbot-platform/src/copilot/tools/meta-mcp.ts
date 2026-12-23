/**
 * Herramientas del Copiloto, del Equipo de agentes y de `/mcp` para usar TODAS las funcionalidades del servidor oficial
 * de Meta Ads MCP (https://mcp.facebook.com/ads):
 *  - `meta_mcp_catalogo`: descubre las cuentas publicitarias y las 94+ herramientas disponibles en la cuenta (con su esquema exacto).
 *  - `meta_mcp_consultar`: ejecuta cualquier herramienta de solo lectura (reportes, insights, benchmarks, Ad Library, cuentas, píxeles, catálogos, experimentos, errores, ayuda).
 *  - `meta_mcp_subir_pieza`: sube una foto o video de Riverrun (`creative_assets`) directo a Meta (`adimages`/`advideos`) para obtener `image_hash` o `video_id`.
 *  - `meta_mcp_ejecutar`: ejecuta herramientas de creación/edición/activación/borrado en Meta Ads MCP con clasificación de riesgo real y aprobación humana cuando modifica entidades vivas, activa gasto o borra.
 */
import { z } from 'zod';
import {
  classifyMetaMcpTool, inspectMetaMcpTool, META_MCP_CATEGORIES, META_MCP_CATEGORY_LABELS, metaMcpEnabled, previewMetaBudget,
  type MetaBudgetCheck, type MetaMcpRisk,
} from '../../ads/meta-mcp.js';
import { budgetText } from '../../ads/meta-mcp-budget.js';
import { config } from '../../config.js';
import { ToolError } from '../executor.js';
import { defineTool, type ToolDef } from '../registry.js';
import { links } from '../summarize.js';

const Id = z.string().uuid();
const qs = (params: Record<string, string | undefined>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') sp.set(k, v);
  const s = sp.toString();
  return s ? `?${s}` : '';
};

const RISK_LABEL: Record<MetaMcpRisk, string> = {
  read: 'solo lectura',
  draft: 'crea borrador en pausa (no gasta)',
  write: 'modifica en Meta Ads',
  spend: 'activa gasto real en Meta Ads',
  delete: 'borra o sube datos sensibles en Meta Ads',
};

/** Lo que más importa al aprobar va primero: a qué se aplica, si se activa y cuánto gasta. */
const KEY_FIRST = /(?:^|_)(id|status)$|budget|bid|spend_cap|name$/i;

/**
 * Todos los argumentos que se ejecutarán, sin cortar ninguno: lo que no está en la tarjeta no se puede aprobar.
 * Los valores muy largos se abrevian a la vista, pero presupuesto, estado e id van siempre primero.
 */
const summarizeArgs = (args: Record<string, unknown>): string[] => {
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== '');
  entries.sort(([a], [b]) => Number(KEY_FIRST.test(b)) - Number(KEY_FIRST.test(a)));
  return entries.map(([k, v]) => {
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    return `${k}: ${val.length > 400 ? `${val.slice(0, 400)}…` : val}`;
  });
};

/** Cuánto se gastaría al día, ya en la moneda de la cuenta (Meta lo recibe en centavos), o que no se pudo confirmar. */
const budgetLines = (b: MetaBudgetCheck | null): string[] => {
  if (!b) return [];
  if (b.problem) return [b.problem];
  return [
    ...(b.perDay !== null ? [`Gasto por día: hasta ${budgetText(b.perDay, b.currency)} (tope de la instalación: ${budgetText(b.cap, b.currency)})`] : []),
    ...(b.unconfirmed ? ['No pude confirmar el presupuesto que ya tiene en Meta: revísalo ahí antes de aprobar.'] : []),
  ];
};

export const metaMcpCatalogo = defineTool({
  name: 'meta_mcp_catalogo',
  area: 'contenido',
  roles: ['admin'],
  description: 'Lista cuentas publicitarias y herramientas de Meta Ads MCP (campañas, creativos, audiencias, catálogos, píxeles, A/B y reportes). Pasa «herramienta» para ver sus parámetros exactos.',
  schema: z.object({
    categoria: z.enum(['todas', ...META_MCP_CATEGORIES]).optional().describe('Filtra por categoría: reportes, cuentas, campanas, creativos, audiencias, catalogos, pixeles, experimentos, diagnostico o todas'),
    buscar: z.string().trim().max(120).optional().describe('Palabra clave para buscar herramientas (p. ej. campaign, insight, audience, catalog, pixel)'),
    herramienta: z.string().trim().max(120).optional().describe('Nombre exacto de una herramienta de Meta MCP para obtener su inputSchema completo'),
  }),
  label: (a) => (a.herramienta ? `Revisando parámetros de ${a.herramienta} en Meta MCP…` : 'Consultando catálogo de Meta Ads MCP…'),
  risk: () => 'read',
  available: metaMcpEnabled,
  async execute(a, ctx) {
    const r = await ctx.call.get<any>(`/api/ads/meta-mcp/tools${qs({ category: a.categoria, search: a.buscar, tool: a.herramienta })}`);
    return {
      title: r.connected ? `Revisé Meta Ads MCP: ${r.total} herramienta${r.total === 1 ? '' : 's'}` : 'Meta Ads MCP no está conectado',
      links: [links.ads()],
      data: r,
    };
  },
});

export const metaMcpConsultar = defineTool({
  name: 'meta_mcp_consultar',
  area: 'contenido',
  roles: ['admin'],
  description: 'Ejecuta cualquier herramienta de solo lectura de Meta Ads MCP (reportes, insights, benchmarks, Ad Library, cuentas, audiencias, catálogos, píxeles, pruebas A/B, errores o ayuda).',
  schema: z.object({
    herramienta: z.string().trim().min(2).max(120).describe('Nombre exacto de la herramienta de solo lectura de Meta Ads MCP (p. ej. ads_get_ad_accounts, ads_get_ad_entities, ads_insights_performance_trend)'),
    argumentos: z.record(z.string(), z.unknown()).optional().describe('Objeto JSON con los parámetros que pide la herramienta'),
  }),
  label: (a) => `Consultando ${a.herramienta} en Meta Ads MCP…`,
  risk: () => 'read',
  available: metaMcpEnabled,
  async execute(a, ctx) {
    const argsJson = a.argumentos && Object.keys(a.argumentos).length ? JSON.stringify(a.argumentos) : undefined;
    const r = await ctx.call.get<any>(`/api/ads/meta-mcp/read${qs({ tool: a.herramienta, args: argsJson })}`);
    return {
      title: `Consulté ${a.herramienta} en Meta Ads MCP`,
      links: [links.ads()],
      data: r.data !== undefined ? { herramienta: r.tool, error: r.is_error || undefined, resultado: r.data } : { herramienta: r.tool, error: r.is_error || undefined, texto: r.text },
    };
  },
});

export const metaMcpSubirPieza = defineTool({
  name: 'meta_mcp_subir_pieza',
  area: 'contenido',
  roles: ['admin'],
  description: 'Sube una foto o video de Riverrun a la cuenta publicitaria de Meta Ads MCP y devuelve image_hash o video_id listo para ads_create_creative y ads_create_ad.',
  schema: z.object({
    pieza_id: Id.describe('Id de la pieza en Riverrun (ver_contenido o ver_anuncios_whatsapp)'),
    cuenta_id: z.string().trim().max(40).optional().describe('Cuenta publicitaria de Meta (act_…); opcional si ya hay una por defecto'),
    titulo: z.string().trim().max(120).optional().describe('Título opcional para videos'),
  }),
  label: () => 'Subiendo pieza a Meta Ads…',
  risk: () => 'reversible',
  available: metaMcpEnabled,
  async preview(a) {
    return {
      title: 'Subir pieza de Riverrun a Meta Ads',
      lines: [
        `Pieza: ${a.pieza_id}`,
        ...(a.cuenta_id ? [`Cuenta publicitaria: ${a.cuenta_id}`] : []),
        ...(a.titulo ? [`Título: ${a.titulo}`] : []),
        'Solo sube el archivo a la biblioteca de medios de Meta; no publica ni gasta.',
      ],
    };
  },
  async execute(a, ctx) {
    const r = await ctx.call.send<any>('POST', '/api/ads/meta-mcp/upload-asset', {
      asset_id: a.pieza_id,
      ...(a.cuenta_id ? { ad_account_id: a.cuenta_id } : {}),
      ...(a.titulo ? { title: a.titulo } : {}),
    });
    return {
      title: r.kind === 'video' ? `Subí el video a Meta Ads (${r.video_id})` : `Subí la foto a Meta Ads (${r.image_hash})`,
      links: [links.ads()],
      data: r,
    };
  },
});

export const metaMcpEjecutar = defineTool({
  name: 'meta_mcp_ejecutar',
  area: 'contenido',
  roles: ['admin'],
  description: 'Ejecuta una acción de cambio en Meta Ads MCP: crear campañas/anuncios en pausa, editar, audiencias, catálogos, píxeles, A/B o activar gasto (gasto y borrados siempre piden aprobación).',
  schema: z.object({
    herramienta: z.string().trim().min(2).max(120).describe('Nombre exacto de la herramienta de escritura de Meta Ads MCP (p. ej. ads_create_campaign, ads_create_ad_set, ads_create_creative, ads_create_ad, ads_update_entity, ads_activate_entity)'),
    argumentos: z.record(z.string(), z.unknown()).optional().describe('Objeto JSON con los argumentos exactos de la herramienta (consúltalos con meta_mcp_catalogo)'),
    resumen: z.string().trim().max(240).optional().describe('Explicación corta en español para la tarjeta de aprobación del dueño'),
  }),
  label: (a) => `Ejecutando ${a.herramienta} en Meta Ads MCP…`,
  grants: ['POST /api/ads/meta-mcp/call'],
  grantOnConfirm: true,
  available: metaMcpEnabled,
  async risk(a, ctx) {
    const args = a.argumentos ?? {};
    const info = await inspectMetaMcpTool(ctx.accountId, a.herramienta, args);
    const r = info.risk;
    if (r === 'read') throw new ToolError('datos_invalidos', `«${a.herramienta}» es de solo lectura: usa meta_mcp_consultar.`);
    if (r === 'draft') return 'reversible';
    if (r === 'spend') {
      return {
        level: config.mfa.required ? 'code' : 'confirm',
        reasons: ['Activa entrega o gasto real en Meta Ads (cobra de la tarjeta de la cuenta publicitaria).'],
      };
    }
    if (r === 'delete') {
      return {
        level: config.mfa.required ? 'code' : 'confirm',
        reasons: ['Borra permanentemente o envía datos de clientes a Meta Ads.'],
      };
    }
    return {
      level: 'confirm',
      reasons: ['Modifica campañas, audiencias, catálogos, píxeles o experimentos en Meta Ads.'],
    };
  },
  async preview(a, ctx) {
    const args = a.argumentos ?? {};
    const info = await inspectMetaMcpTool(ctx.accountId, a.herramienta, args);
    const risk = info.risk === 'read' ? classifyMetaMcpTool({ name: a.herramienta }, args) : info.risk;
    const prefix = risk === 'spend' ? 'Activar gasto en Meta' : risk === 'delete' ? 'Acción irreversible en Meta' : risk === 'draft' ? 'Crear borrador en Meta' : 'Cambiar en Meta Ads';
    return {
      title: `${prefix} · ${a.herramienta}`,
      lines: [
        ...(a.resumen ? [a.resumen] : []),
        `Categoría: ${META_MCP_CATEGORY_LABELS[info.category]} · Riesgo: ${RISK_LABEL[risk]}`,
        ...budgetLines(await previewMetaBudget(ctx.accountId, a.herramienta, args, risk)),
        ...summarizeArgs(args),
      ],
    };
  },
  async execute(a, ctx) {
    const r = await ctx.call.send<any>('POST', '/api/ads/meta-mcp/call', {
      tool: a.herramienta,
      args: a.argumentos ?? {},
    });
    return {
      title: `Meta Ads MCP · ${a.herramienta}${r.is_error ? ' (con error)' : ''}`,
      links: [links.ads()],
      data: r.data !== undefined ? { herramienta: r.tool, riesgo: r.risk, error: r.is_error || undefined, resultado: r.data } : { herramienta: r.tool, riesgo: r.risk, error: r.is_error || undefined, texto: r.text },
    };
  },
});

export const META_MCP_TOOLS: ToolDef[] = [metaMcpCatalogo, metaMcpConsultar, metaMcpSubirPieza, metaMcpEjecutar];
