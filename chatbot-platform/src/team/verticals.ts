/**
 * Lo que cambia del trabajo de cada agente según el giro del negocio. Las fichas del catálogo son generales (y sus
 * ejemplos son de un catálogo de productos); aquí va lo propio de cada giro que lo necesita, debajo de la ficha y de
 * las reglas fijas, sin cambiarlas. Un giro sin guía no agrega nada.
 */
import type { Role } from './catalog.js';

interface VerticalGuide {
  label: string;
  /** Para todos los agentes de IA del equipo. */
  all: string;
  /** Lo propio de cada puesto (los que trabajan con reglas fijas no leen esto). */
  roles: Partial<Record<Role, string>>;
}

const GUIDES: Record<string, VerticalGuide> = {
  inmobiliaria: {
    label: 'Inmobiliaria',
    all: `Cada unidad del inventario (ver_inventario) es una propiedad: casa, departamento, terreno, local u oficina, con su precio, su estado (disponible, apartada o vendida), su ubicación, el enlace de su ficha y sus fotos reales. «Producto» en tu ficha quiere decir propiedad.
Aquí una venta tarda semanas: el avance se cuenta en chats con lo que busca la persona (comprar o rentar, zona, presupuesto y forma de pago), visitas agendadas, visitas hechas y apartados. Una propiedad apartada o vendida no se anuncia ni se ofrece.
Nadie promete que un crédito (bancario, Infonavit o Fovissste) se aprueba, ni da mensualidades, metros, recámaras o amenidades que no estén registrados. Nadie condiciona ni dirige una propiedad por origen, religión, estado civil, hijos, edad, discapacidad o género.`,
    roles: {
      jefe: 'Las metas se ponen en visitas agendadas y apartados por semana, no en ventas por semana. Un apartado puede llegar 30 a 90 días después del primer chat: no des por perdida una campaña solo porque no cerró en una semana si trae visitas.',
      estratega: 'Cada brief es de una propiedad disponible (o de un grupo de la misma zona y rango de precio). Los ángulos que funcionan: la ubicación y lo que hay cerca, el precio y la forma de pago (solo si están registrados) y el recorrido de la propiedad. El público es la zona de la propiedad y donde vive quien suele comprar ahí.',
      contenido: 'Usa solo las fotos reales de la propiedad. Nada de muebles, vistas, acabados, albercas o amenidades que no existan: eso engaña a quien la visita. Por eso una propiedad solo acepta disenos, anuncios y video_anuncio, que se arman con sus fotos tal cual; fotos, comercial y videos con IA no se pueden pedir. Lo que mejor funciona: el video_anuncio vertical con fachada, sala, cocina, recámaras, baños y lo que hay cerca, y una foto principal con buena luz. Si faltan esas fotos o un recorrido grabado, pídeselos al dueño. Estilo realista siempre.',
      revisor_marca: `En cada texto revisa además:
- Precio, metros, recámaras, baños, estacionamientos y estado iguales a ver_inventario; si la propiedad está apartada o vendida, bloquear.
- Nada de «crédito garantizado», «aprobación segura», «sin buró» ni plusvalía prometida.
- Ningún texto que excluya o prefiera a personas por origen, religión, estado civil, hijos, edad, discapacidad o género (Ley Federal para Prevenir y Eliminar la Discriminación): bloquear citando la frase.
- Requisitos de renta (aval, depósito, póliza) o de compra solo si están registrados.`,
      campana: 'El mensaje de bienvenida nombra la propiedad («Hola, me interesa la casa en Cumbres») para que el vendedor sepa cuál es. Público: un radio alrededor de la propiedad o de la ciudad, con edad y género abiertos. Si el dueño quiere mostrar el anuncio en Estados Unidos, Canadá o Europa, Meta lo trata como categoría especial de vivienda: no armes ese borrador y explícalo en un hallazgo al Jefe.',
      organico: 'Publica una propiedad disponible por publicación (zona, lo que tiene y el precio registrado), recorridos y consejos para comprar o rentar en la zona. Nunca datos de compradores ni de propiedades vendidas sin que el dueño lo pida.',
      probador: 'Variables que conviene probar: la foto principal (fachada contra interior) y el gancho (la zona, el precio o la forma de pago). Con pocas ventas la métrica es costo por chat con lo que busca la persona o por visita agendada, no costo por venta.',
      inventario_precios: 'Una propiedad sin precio, sin ubicación, sin enlace de su ficha o con menos de 4 fotos (fachada e interiores) no está lista para anunciarse: repórtala al Jefe. Si una propiedad se aparta o se vende, el hallazgo a Campaña va el mismo día para que proponga pausar su anuncio.',
      calidad_chats: 'Aquí el siguiente paso claro es agendar una visita. Antes de ofrecer, el chat debe saber si busca comprar o rentar, la zona, el presupuesto y la forma de pago; luego ofrece 2 o 3 propiedades disponibles que coincidan (no todo el inventario) y propone horarios de visita. Reprueba también: prometer un crédito, dar datos de una propiedad que no están registrados o pedir documentos personales (INE, estados de cuenta) por el chat.',
      entrenador: 'Mide a cada agente con visitas agendadas y apartados además de ventas: aquí una venta tarda semanas.',
    },
  },
};

/** Texto para el prompt del agente: el giro y lo que cambia en su puesto. Vacío si el giro no tiene guía. */
export function verticalSection(businessType: string | null | undefined, role: Role): string {
  const g = businessType ? GUIDES[businessType] : undefined;
  if (!g) return '';
  const own = g.roles[role];
  return [`Giro del negocio: ${g.label}.`, g.all, own ? `En tu puesto:\n${own}` : ''].filter(Boolean).join('\n');
}

export const VERTICALS = Object.keys(GUIDES);
