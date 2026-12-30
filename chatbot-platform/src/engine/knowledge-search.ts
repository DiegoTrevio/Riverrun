/**
 * Búsqueda por palabras en la información del negocio, para cuando no cabe completa en el mensaje a la IA.
 *
 * Trabaja por pasajes y no por documentos: un catálogo de 30 000 caracteres no cabe entero, pero el renglón que pide el
 * cliente sí. Reconoce que el cliente no usa las palabras del negocio: plurales y conjugaciones («esterilizar» /
 * «Esterilización»), sinónimos («¿dónde están?» / «Ubicación»), faltas de ortografía («orario») y errores de dedo.
 * Solo decide qué se le muestra a la IA; lo que ella responda lo revisa el validador con sus propias reglas.
 */
import type { KnowledgeItem } from '../types.js';
import { normalize } from './text.js';

/** Lo que se busca: el mensaje de ahora pesa más que lo que se venía platicando. */
export interface KnowledgeQuery {
  latest: string;
  /** Mensajes anteriores: dan el tema cuando el de ahora no lo dice («¿y la de 8 kilos?»). */
  context?: string;
}

const PASSAGE_CHARS = 700;
/** Un elemento de este tamaño o menos va completo. */
const WHOLE_ITEM_CHARS = 1500;
const HEADING_CHARS = 60;
/** Lo que ocupan el título y los separadores de cada elemento en el prompt. */
const ITEM_OVERHEAD = 30;
/** Separa los pasajes de un mismo elemento que no van seguidos. */
export const PASSAGE_GAP = '\n[…]\n';

/** Tope de palabras que se buscan: un mensaje enorme no debe detener al servidor. */
const MAX_QUERY_WORDS = 60;
/** De cuántas palabras desconocidas se busca el error de dedo. */
const MAX_TYPOS = 10;

const CONTEXT_WEIGHT = 0.4;
const SYNONYM_WEIGHT = 0.6;
const TYPO_WEIGHT = 0.7;
const TITLE_WEIGHT = 0.5;

/** Palabras que no dicen de qué se habla. «Cuánto», «dónde» y «hora» no están: dicen qué dato se busca. */
const IGNORED = new Set(
  `al algo alguna alguno algunos ante antes asi aun bien cada como con contra cual cuales cuando de del desde dos el ella ellas
   ellos en entre era es esa ese eso esta estan este esto estos fue ha hay la las le les lo los mas me mi mis mucho muy nada ni
   no nos otra otro para pero poco por porque que quien se sea si sin sobre solo su sus tal tambien te tengo ti tiene tienen
   tienes tu tus un una uno unos ya yo hola buenas buenos dias tardes noches gracias favor quiero quisiera saber puedo puede
   pueden podria info informacion necesito ustedes usted oye disculpa hacen hace hacer son soy ser van voy dan
   the and for with you your yours our ours are was were has have had this that these those from they them their there here
   what when which who will would can could should about into over just than then also its not but all any some more most very
   been being does did how why get got hello thanks thank please want like know tell`.split(/\s+/),
);

/** Cada renglón: palabras con las que se pregunta y se responde por lo mismo, en español e inglés. */
const SYNONYMS = `
precio precios costo costos cuesta cuestan cuanto cobran cobra vale valen sale tarifa tarifas price prices cost costs much rate rates fee
donde ubicacion ubicados ubicadas direccion llegar llego queda encuentran encuentras calle avenida colonia mapa sucursal where address location located directions map
horario horarios hora horas abren abre abierto cierran cierra atienden lunes sabado domingo hours open opens close closes closed schedule
envio envios envian mandan entrega entregas paqueteria reparto domicilio shipping ship delivery deliver
casa domicilio visita
visita visitas visitar conocer recorrido tour visit
fiesta fiestas evento eventos festejar celebrar celebracion cumpleanos boda salon party event events birthday wedding
musica banda concierto show music band
factura facturas facturan facturar facturacion fiscal cfdi rfc invoice receipt
estacionamiento cochera parking estacionar estacionarme valet coche carro auto park
devolucion devoluciones cambio cambios regresar devolver reembolso return returns refund exchange
cancelar cancelo cancelacion cancel cancellation
telefono llamar llamo marcar marco numero contacto comunico phone call number contact
urgencia urgencias emergencia emergencias emergency urgent
meses msi mensualidades plazos financiamiento credito installments financing
pago pagos pagar tarjeta tarjetas transferencia efectivo deposito pay payment payments card cards cash
cita citas agendar agendo reservar reservacion reserva apartar turno appointment appointments book booking reservation reservations
anticipo enganche apartado adelanto deposit
garantia garantias warranty guarantee
cirugia cirugias operacion operar operan surgery
comer comida alimento alimentos ayuno food eat meal meals
desayuno desayunos breakfast
promocion promociones descuento descuentos oferta ofertas rebaja promo discount discounts deal deals sale
tarda tardan demora demoran duracion dura tiempo plazo long take takes
requisitos documentos papeles llevar llevo traer requirements documents bring
alberca piscina pool
wifi internet
mascota mascotas perro perros gato gatos pet pets dog dogs cat cats
nino ninos menores bebe kids children child
diente dientes dental dentista tooth teeth
kg kilo kilos kilogramos
litro litros lt
metro metros mt mts
personas gente invitados people guests capacidad caben capacity
sueldo sueldos salario salarios pagan gana ganan ganar ganaria salary wage wages
sueldo sueldos salario salarios cuanto
turno turnos horario jornada shift shifts
postular postularme postularse postulacion aplicar aplico solicitud curriculum cv apply application resume
entrevista entrevistas interview interviews
requisitos requisito piden escolaridad perfil experiencia requirements experience
documentos documentacion papeles papeleria ine curp nss
prestaciones beneficios seguro imss infonavit aguinaldo vales benefits insurance
contrato contratan contrata contratacion planta contract
habitacion habitaciones cuarto cuartos recamara recamaras room rooms bedroom bedrooms
`.trim().split('\n').map((x) => x.split(' '));

/** Terminaciones de plural, género, diminutivo y conjugación, de la más larga a la más corta. */
const ENDINGS = `amientos imientos ations ation amiento imiento aciones iciones adores adoras acion icion ador adora iones ieron ando iendo aron
  arlos arlas erlos erlas arme arlo arla arse arte erlo erla erse irse amos emos imos aban ados adas idos idas itos itas mente ajes
  aba ado ada ido ida ito ita aje ion ing ar er ir es os as an en ed a o e s`.split(/\s+/);

/** Se escriben distinto y suenan igual: «orario», «bacuna», «limpiesa». Se aplica igual a la pregunta y a la información. */
const soundsLike = (w: string): string => w
  .replace(/(?<!c)h/g, '').replace(/v/g, 'b').replace(/z/g, 's').replace(/c(?=[ei])/g, 's').replace(/ll/g, 'y').replace(/qu(?=[ei])/g, 'k')
  .replace(/([a-z])\1/g, '$1');

/** Forma con la que se compara una palabra. Una cifra se compara completa. */
export function searchKey(word: string): string {
  if (/\d/.test(word)) return word;
  const ending = ENDINGS.find((e) => word.endsWith(e) && word.length - e.length >= (e.length > 2 ? 4 : 3));
  return soundsLike(ending ? word.slice(0, -ending.length) : word);
}

/** Palabras que dicen de qué se habla: sin relleno, y con las cifras («8kg» → 8 y kg) aunque sean cortas. */
const tokens = (text: string): string[] => (normalize(text)
  .replace(/(\d)[.,](?=\d{3}(?!\d))/g, '$1')
  .replace(/(\d)([a-z])/g, '$1 $2')
  .match(/[a-z0-9]+/g) ?? [])
  .filter((w) => /\d/.test(w) || (w.length > 1 && !IGNORED.has(w)));

const RELATED = new Map<string, Set<string>>();
for (const group of SYNONYMS) {
  const keys = group.map(searchKey);
  for (const k of keys) {
    const known = RELATED.get(k) ?? new Set<string>();
    for (const other of keys) if (other !== k) known.add(other);
    RELATED.set(k, known);
  }
}

/** ¿Un solo error de dedo (una letra de más, de menos, cambiada o dos volteadas)? */
function oneTypo(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const restA = a.slice(i), restB = b.slice(i);
  return restA.slice(1) === restB.slice(1) || restA.slice(1) === restB || restA === restB.slice(1)
    || (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2));
}

const isRow = (line: string) => (line.match(/\|/g) ?? []).length >= 2;
/** «Accesorios», «PAQUETES:», «## Envíos»: el renglón que dice de qué tratan los que siguen. */
const isHeading = (line: string) => /^#{1,6}\s/.test(line)
  || (line.length <= HEADING_CHARS && !/^[-*•·]/.test(line) && !/[\d.?!,;|]/.test(line));

/** Parte un renglón muy largo por oraciones y, si una sola no cabe, por palabras. */
function splitLine(line: string): string[] {
  if (line.length <= PASSAGE_CHARS) return [line];
  const out: string[] = [];
  let current = '';
  // Sin puntos (una lista de precios en un solo renglón, común en un PDF) se corta después de un precio.
  const pieces = line.split(/(?<=[.!?;])\s+/).flatMap((s) => (s.length <= PASSAGE_CHARS ? [s] : s.split(/(?<=\$\s?\d[\d.,]{0,15})\s+/)));
  for (const piece of pieces.flatMap((s) => (s.length <= PASSAGE_CHARS ? [s] : s.match(new RegExp(`.{1,${PASSAGE_CHARS}}(?:\\s|$)|.{1,${PASSAGE_CHARS}}`, 'gu')) ?? [s]))) {
    if (current && current.length + piece.length + 1 > PASSAGE_CHARS) { out.push(current); current = ''; }
    current = current ? `${current} ${piece.trim()}` : piece.trim();
  }
  if (current) out.push(current);
  return out;
}

interface Passage { heading: string; text: string }

/**
 * Pasajes de renglones completos (un precio nunca se separa de su producto). Cada uno recuerda su encabezado, y una
 * pregunta no se queda al final sin su respuesta.
 */
export const passages = (content: string): Passage[] => split(content, NO_CONTEXT).passages;

/** Bajo qué encabezado termina un texto y si termina a media tabla: con eso empieza la parte que sigue. */
interface Context { heading: string; row: boolean }
const NO_CONTEXT: Context = { heading: '', row: false };

function split(content: string, from: Context): { passages: Passage[]; end: Context } {
  const out: Passage[] = [];
  let heading = from.heading, startHeading = from.heading, previousRow = from.row;
  let lines: string[] = [];
  let size = 0;
  const flush = (carry: string[] = []) => {
    const text = lines.join('\n').trim();
    if (text) out.push({ heading: text.startsWith(startHeading) ? '' : startHeading, text });
    lines = carry;
    size = carry.reduce((n, l) => n + l.length + 1, 0);
    startHeading = heading;
  };
  for (const line of content.split('\n').flatMap(splitLine)) {
    const clean = line.trim();
    if (size && size + line.length > PASSAGE_CHARS) {
      const last = lines.at(-1)?.trim() ?? '';
      if (lines.length > 1 && (last.endsWith('?') || (last && last === heading))) { lines.pop(); flush([last]); } else flush();
    }
    // El primer renglón de una tabla dice qué es cada columna.
    if (clean && (isHeading(clean) || (isRow(clean) && !previousRow))) {
      heading = clean;
      if (!lines.some((l) => l.trim())) startHeading = heading;
    }
    previousRow = isRow(clean);
    lines.push(line);
    size += line.length + 1;
  }
  flush();
  return { passages: out, end: { heading, row: previousRow } };
}

/** Un tema largo de un archivo se guarda en varios elementos (ver source-items.ts): los que comparten esta clave son el mismo documento. */
const documentKey = (k: KnowledgeItem): string | null => {
  const source = k.source_name || k.source_url;
  return source ? JSON.stringify([source, k.category, k.title]) : null;
};

/** Si de un documento guardado en varios elementos falta alguno, los que van se marcan: hay más que no se ve. */
export function markPartialDocuments(chosen: KnowledgeItem[], all: KnowledgeItem[]): KnowledgeItem[] {
  const present = new Map(chosen.map((k) => [k.id, k]));
  const incomplete = new Set(all.filter((k) => !present.has(k.id) || present.get(k.id)!.partial).map(documentKey));
  incomplete.delete(null);
  return chosen.map((k) => (!k.partial && incomplete.has(documentKey(k)) ? { ...k, partial: true } : k));
}

/** Texto de la búsqueda completa, de lo más viejo a lo más nuevo (para la búsqueda por significado). */
export const queryText = (q: string | KnowledgeQuery): string => (typeof q === 'string' ? q : [q.context, q.latest].filter(Boolean).join('\n'));

/** ¿El mensaje dice poco por sí solo («¿y el segundo?», «¿cuánto cuesta?») y hay que leerlo con lo anterior? */
export const dependsOnContext = (latest: string): boolean => new Set(tokens(latest)).size <= 3;

interface Candidate { item: number; order: number; text: string; heading: string; keys: Set<string>; titleKeys: Set<string>; score: number }

/** Peso de cada palabra buscada: la del mensaje de ahora, completa; la de lo platicado antes, menos. */
function queryWeights(query: string | KnowledgeQuery): Map<string, number> {
  const { latest, context = '' } = typeof query === 'string' ? { latest: query } : query;
  const weights = new Map<string, number>();
  for (const w of [...new Set(tokens(context))].slice(-MAX_QUERY_WORDS)) weights.set(searchKey(w), CONTEXT_WEIGHT);
  for (const w of [...new Set(tokens(latest))].slice(0, MAX_QUERY_WORDS)) weights.set(searchKey(w), 1);
  return weights;
}

/** Da a cada pasaje la suma de lo que coincide; una palabra rara en la información vale más que una que está en todo. */
function score(candidates: Candidate[], query: string | KnowledgeQuery): void {
  const frequency = new Map<string, number>();
  for (const c of candidates) for (const k of new Set([...c.keys, ...c.titleKeys])) frequency.set(k, (frequency.get(k) ?? 0) + 1);
  const rarity = (k: string) => Math.log(1 + candidates.length / (frequency.get(k) ?? 1));
  let typos = 0;
  for (const [key, weight] of queryWeights(query)) {
    const forms = new Map<string, number>();
    for (const k of RELATED.get(key) ?? []) if (frequency.has(k)) forms.set(k, SYNONYM_WEIGHT * rarity(k));
    if (frequency.has(key)) forms.set(key, rarity(key));
    else if (weight === 1 && key.length >= 5 && !/\d/.test(key) && typos++ < MAX_TYPOS) for (const k of frequency.keys()) if (k[0] === key[0] && oneTypo(key, k)) forms.set(k, TYPO_WEIGHT * rarity(k));
    if (!forms.size) continue;
    for (const c of candidates) {
      let best = 0;
      for (const [k, value] of forms) best = Math.max(best, c.keys.has(k) ? value : c.titleKeys.has(k) ? value * TITLE_WEIGHT : 0);
      c.score += weight * best;
    }
  }
}

const itemSize = (k: KnowledgeItem) => k.title.length + k.content.length + ITEM_OVERHEAD;

/**
 * Elige la información relevante sin pasar el presupuesto de caracteres. Si todo cabe, va todo. Si no, van los elementos
 * «siempre presentes» y los pasajes que mejor responden. Un elemento que va por partes sale con `partial`, para que la IA
 * sepa que hay más.
 */
export function selectKnowledge(items: KnowledgeItem[], query: string | KnowledgeQuery, budget: number): KnowledgeItem[] {
  if (items.reduce((n, k) => n + itemSize(k), 0) <= budget) return items;
  const contexts = new Map<string, Context>();
  const candidates = items.flatMap((k, item): Candidate[] => {
    if (k.always_include) return [];
    // La segunda parte de un documento sigue bajo el encabezado (o las columnas) con que terminó la primera.
    const key = documentKey(k);
    const { passages: found, end } = split(k.content, (key && contexts.get(key)) || NO_CONTEXT);
    if (key) contexts.set(key, end);
    const parts = k.content.length <= WHOLE_ITEM_CHARS ? [{ heading: found[0]?.heading ?? '', text: k.content }] : found;
    const titleKeys = new Set(tokens(`${k.title} ${k.category}`).map(searchKey));
    return parts.map((p, order) => ({ item, order, ...p, keys: new Set(tokens(`${p.heading} ${p.text}`).map(searchKey)), titleKeys, score: 0 }));
  });
  score(candidates, query);

  let used = items.filter((k) => k.always_include).reduce((n, k) => n + itemSize(k), 0);
  const chosen = new Map<number, Candidate[]>();
  for (const c of [...candidates].sort((a, b) => b.score - a.score || a.item - b.item || a.order - b.order)) {
    const siblings = chosen.get(c.item);
    const size = c.text.length + (c.heading ? c.heading.length + 1 : 0) + (siblings ? PASSAGE_GAP.length : items[c.item].title.length + ITEM_OVERHEAD);
    if (used + size > budget) continue;
    used += size;
    chosen.set(c.item, [...(siblings ?? []), c]);
  }
  const partsOf = (item: number) => candidates.filter((c) => c.item === item).length;
  // En el orden original, para que el principio del prompt cambie lo menos posible (mejor caché).
  const result = items.flatMap((k, i) => {
    if (k.always_include) return [k];
    const picked = chosen.get(i);
    if (!picked) return [];
    const content = assemble(picked);
    if (picked.length < partsOf(i)) return [{ ...k, content, partial: true }];
    // Completo. Si el original trae mucho espacio en blanco que no se contó, va sin él; si sigue a otra parte, con su encabezado.
    return [picked.some((c) => c.order === 0 && c.heading) || k.content.length > content.length + PASSAGE_CHARS ? { ...k, content } : k];
  });
  return markPartialDocuments(result, items);
}

/** Une los pasajes elegidos en su orden; donde falta algo en medio, se marca. */
function assemble(picked: Candidate[]): string {
  const ordered = [...picked].sort((a, b) => a.order - b.order);
  return ordered.map((c, i) => {
    const follows = i > 0 && ordered[i - 1].order === c.order - 1;
    const text = c.heading && !follows ? `${c.heading}\n${c.text}` : c.text;
    return i === 0 ? text : `${follows ? '\n' : PASSAGE_GAP}${text}`;
  }).join('');
}
