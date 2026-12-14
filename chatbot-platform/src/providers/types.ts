/**
 * Capa de proveedores: Riverrun se monta sobre el mejor servicio de cada función (inventario, medios, firma…) y lo
 * puede cambiar sin tocar lo que lo usa. Cada función define su interfaz; cada proveedor la implementa.
 *
 * Por ahora la única función es el inventario (traer las unidades que el negocio ya publica en otro sistema). Las
 * funciones con proveedor principal y de respaldo (medios, llamadas) agregan aquí su interfaz cuando llegan.
 */

export const PROVIDER_FUNCTIONS = ['inventory'] as const;
export type ProviderFunction = (typeof PROVIDER_FUNCTIONS)[number];

export interface ProviderInfo {
  id: string;
  function: ProviderFunction;
  /** Nombre que ve el negocio. */
  name: string;
  /** Dónde sacar la llave, en palabras del negocio. */
  secretHelp: string;
}

/** Una unidad como la entrega el proveedor, ya en el formato de Riverrun (montos en centavos). */
export interface ExternalUnit {
  /** Id del proveedor: será la clave del concepto (letras, números y guiones). */
  externalId: string;
  /** Cambia cuando el proveedor modifica la unidad: si es igual, no se vuelve a pedir su detalle ni sus fotos. */
  version: string;
  title: string;
  description: string;
  /** Precio publicado en centavos, o null si no lo publica. */
  priceCents: number | null;
  currency: string;
  operation: 'sale' | 'rental';
  location: string;
  listingUrl: string;
  photoUrls: string[];
  /** Datos para buscar después (tipo, recámaras, baños…), en minúsculas y cortos. */
  attributes: Record<string, string>;
}

/** Cómo se consulta: la llave del negocio y un plazo para no colgar la sincronización. */
export interface FetchContext {
  secret: string;
  signal?: AbortSignal;
}

export interface InventoryProvider extends ProviderInfo {
  function: 'inventory';
  /** Revisa la llave con la consulta más barata. Lanza ProviderError si no sirve. */
  check(ctx: FetchContext): Promise<void>;
  /** Lista lo publicado (sin detalle): id y versión de cada unidad. Debe recorrer todas las páginas o lanzar. */
  list(ctx: FetchContext): Promise<{ externalId: string; version: string }[]>;
  /** Detalle completo de una unidad. */
  detail(ctx: FetchContext, externalId: string): Promise<ExternalUnit>;
}

/** Error del proveedor con un mensaje que se puede mostrar al negocio tal cual. */
export class ProviderError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'limit' | 'unavailable' | 'invalid' = 'unavailable') {
    super(message);
    this.name = 'ProviderError';
  }
}
