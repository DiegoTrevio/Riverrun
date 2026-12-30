/**
 * Lo que una respuesta afirma (o niega) y el negocio no dijo.
 *
 * FactCorpus revisa cifras, ofertas, horas y enlaces; claims.ts, «tenemos X». Aquí se revisa lo que más compromete al
 * negocio y no se ve en ninguno de los dos: existencia, apartados, políticas (pagos, cancelación, garantía, mascotas),
 * descuentos sin cifra, plazos y días de apertura. También lo contrario: decir «no tenemos X» cuando la información no
 * habla de X es inventar igual que decir que sí.
 *
 * Una frase queda respaldada si el negocio dice lo mismo, con el mismo sentido (sí o no). Las preguntas, las
 * condiciones y «lo confirmo con el equipo» no afirman nada.
 */
import { claimedThings, isGenericWord, sourceKey } from './claims.js';
import { saysHired, unbackedWaiver, unknownVacancy, VACANCY_WORD } from './hiring.js';
import { listsIn, notForThatRow, swappedAmounts, type Lists } from './list-rows.js';
import { normalize } from './text.js';

export interface UnbackedOptions {
  /** Lo que escribió el cliente: respalda las cantidades que él dio («mi hijo tiene 5 años»), nada más. */
  customer?: string[];
  /** Lo último que preguntó el cliente: dice de qué habla un «sí, está disponible». */
  asked?: string;
  /** La cita se hace en esta respuesta: puede decir que quedó agendada. */
  booked?: boolean;
  /** El negocio usa la agenda: el sistema le da los horarios libres y le pide decir cuándo no hay. */
  agenda?: boolean;
  /** Plazos ya dichos en la conversación (se revisaron al enviarse). */
  durations?: string[];
}

/** Una frase con su sentido: `yes`, `no`, o `both` cuando no se puede saber. */
interface Clause {
  text: string;
  polarity: 'yes' | 'no' | 'both';
  /** El negocio niega todo lo que nombra: un renglón bajo «Prohibido:» o lo que sigue en «no manejamos nómina, maquila ni…». */
  allDenied?: boolean;
}

const SENTENCE = /(?<=[.!?])\s+|\n+/;
const CLAUSE = /[;()]|:(?!\d)|,(?!\d)|\.(?=\s|$)|[!¡]|\s(?:pero|aunque|sino|but|although)\s/;
const NEGATIVE = /\b(?:no|nunca|tampoco|jamas|ningun[ao]?|not|never|cannot)\b|n't\b/;
const NEGATIVE_START = /^[^a-z0-9]*(?:no|nunca|tampoco|not|never|por (?:ahora|el momento) no)\b/;
/** «Sí» respondiendo («Sí, pequeños»); sin acento solo si no abre una condición («si reservas…»). */
const POSITIVE_START = /^[^a-z0-9]*(?:si(?=\s*(?:[,.;:!]|$))|claro|por supuesto|asi es|correcto|desde luego|con gusto|yes|sure|of course)(?![a-z])/;

/** Un «no» que no niega el tema: «no hay problema», «no cobramos por traer mascota», «no es necesario». */
const NEUTRAL_NO = /\b(?:no hay|sin|no es|no tienes?)\s+(?:ningun |ninguna )?(?:problemas?|inconvenientes?|pena)\b|\bno (?:te|se) preocup\w+|\bno importa\b|\b(?:no (?:hay|tiene|tienen|lleva|genera)|sin)\s+(?:ningun |ninguna )?(?:cargos?|costos?|comisi[a-z]+|recargos?)(?: (?:extra|adicional(?:es)?))?|\bno (?:se )?(?:cobr\w+|es necesari\w+|necesitas?|hace falta)\b|\bno (?:problem|worries|extra (?:charge|cost|fee))\b/g;
const denies = (text: string) => NEGATIVE.test(text.replace(NEUTRAL_NO, ' '));
/** «Prohibido mascotas», «está prohibido fumar»: niegan sin decir «no». */
const PROHIBITED = /\b(?:prohib\w+|forbidden|prohibited|banned)\b/;
const deniesOrForbids = (text: string) => denies(text) || PROHIBITED.test(text);
/** Lo que va justo antes de la palabra negada: «sin mascotas», «sin servicio de comedor», «libre de humo». */
const WITHOUT = /\b(?:sin|libres? de) (?:(?:servicio|area|opcion|uso|acceso|derecho|entrada|venta) (?:de|a) )?$/;
/** Hasta dónde se mira hacia atrás: un renglón enorme sin puntos no debe detener al servidor. */
const LOOK_BACK = 60;
const isWithout = (text: string, at: number) => WITHOUT.test(text.slice(Math.max(0, at - LOOK_BACK), at));

const strip = (s: string) => s.replace(/[*_~`]+/g, '').replace(/[’‘]/g, "'");
/** «Sí» afirma y «si» condiciona: sin los acentos serían iguales, así que el primero se quita antes. */
const withoutYes = (s: string) => s.replace(/(?<![\p{L}])sí(?![\p{L}])/giu, ' ');

const CONDITION = /(?:^|\s)(?:si|if|whether|unless)\s.*$/;

/** Quien habla no lo da por hecho: pregunta, condiciona o avisa que lo revisa. */
const HEDGE = new RegExp([
  String.raw`\b(?:quiza|quizas|tal vez|podria|podrian|depende|sujet[oa]s?|maybe|might|depends?|subject to)\b`,
  String.raw`\b(?:confirm(?:o|a|e|en|amos|ar|ara|aran|arte|arlo|arla|artelo)|revis(?:o|a|e|en|amos|ar|ara|arlo|arla|are)|consult(?:o|e|amos|ar|arlo|arla|are)|verific(?:o|a|amos|ar|ara|arlo)|valid(?:o|a|amos|ar|arlo)|averigu\w+|pregunt(?:o|amos|ar|arle|are)|check|confirm|verify|find out)\b(?! que\b| that\b)`,
  String.raw`\bno (?:lo |la |le |te )?(?:tengo|tenemos|cuento|contamos|manejo|manejamos|veo|encuentro|aparece|se|sabria|puedo|podemos)\b[^.]{0,25}\b(?:confirmad|informacion|datos?\b|detalles?\b|registrad|cargad|certeza|seguridad|a la mano|confirmar|asegurar|garantizar|decirte|prometer)`,
  String.raw`\b(?:don't|do not|can't|cannot) (?:(?:know|confirm|promise|guarantee|see)\b|have\b[^.]{0,25}\b(?:that|confirmed|information|info|details?)\b)`,
].join('|'));

function replyClauses(reply: string): Clause[] {
  return strip(reply).split(SENTENCE).filter((s) => s.trim() && !/\?\s*$/.test(s)).flatMap((s) => {
    // «Hola, ¿tienen…?» y «Claro. ¿Qué día…» : lo que va entre signos de pregunta no afirma nada.
    const said = normalize(withoutYes(s.replace(/¿[^?]*\?/g, '. ')));
    // «Te devolvemos el dinero si cancelas» afirma; lo que va detrás del «si» es la condición, no lo afirmado.
    return said.split(CLAUSE).map((x) => x.replace(CONDITION, '').trim()).filter(Boolean)
      .map((text): Clause => ({ text, polarity: deniesOrForbids(text) ? 'no' : 'yes' }));
  }).filter((c) => !HEDGE.test(c.text));
}

/**
 * Las instrucciones para el agente nombran temas sin decir nada de ellos: «si piden factura, pásalos con un asesor»,
 * «pregunta si pagará en efectivo», «nunca prometas garantía». Se quita esa parte; lo que manda decir sí cuenta («si
 * preguntan por mascotas, di que se aceptan pequeñas»).
 */
const withoutInstructions = (text: string) => text
  .replace(/^[^a-z0-9]*(?:si|cuando|if|when) (?:el cliente |la persona |alguien |te |les? |they |the customer )*(?:pregunt|pid|quier|solicit|necesit|mencion|dic|dig|ask|want|need)\w*[^,;:]*/, ' ')
  .replace(/\b(?:preguntal?es?|pregunta|ask) (?:si|whether|if|por)\b.*$/, ' ')
  .replace(/\b(?:no|nunca|jamas|never|don't) (?:promet\w+|menciones|digas|inventes|confirmes|promise|mention|say)\b.*$/, ' ');

/** Verbos con los que el negocio dice qué no hace o no tiene. «No cobramos» o «no necesitas» niegan el cobro o el requisito, no la cosa. */
const NOT_DONE = String.raw`(?:no|tampoco) (?:se )?(?:(?:permit|acept|inclu|ofrec|manej|contrat|vend|hac|realiz|recib|atend)\w+|tenemos|contamos con|cuenta con|trabajamos con|damos)`;
/** «No manejamos nómina, maquila ni outsourcing»: niega las tres, no solo la primera. */
const ITEM = String.raw`(?:(?!\b(?:pero|solo|si|y|e|sin|salvo|excepto)\b)[^;,.()])+`;
const NEGATED_LIST = new RegExp(String.raw`\b${NOT_DONE} (${ITEM}(?:,${ITEM})*\sni\s${ITEM})`);
/** «Envíos en la zona centro»: se niega el envío, no la zona. */
const ITEM_DETAIL = /\s(?:en|para|por|con|desde|hasta|a|al)\s.*$/;
/** «Prohibido:», «No se permite:»: niega cada viñeta de abajo. */
const DENIED_HEADING = new RegExp(String.raw`^[^a-z0-9]*(?:prohib\w+(?: \w+){0,3}|${NOT_DONE}(?: \w+){0,2})\s*:$`);

/**
 * Lo que dice el negocio, frase por frase. En una pregunta frecuente («¿Aceptan perros?» → «No, por el momento») el
 * sentido lo da la respuesta. Una pregunta sin respuesta (las que el agente le hace al cliente) no respalda nada.
 */
export function businessClauses(sources: string[]): Clause[] {
  const out: Clause[] = [];
  for (const source of sources) {
    const raw = source.split(/(?<=[.!?])\s+|\n+/).map((s) => ({ bullet: /^\s*(?:[-*•·✗❌]|\d+[.)])\s*\S/.test(s), line: strip(s).trim() })).filter((x) => x.line);
    const lines = raw.map((x) => x.line);
    let deniedList = false;
    lines.forEach((line, i) => {
      deniedList = deniedList && raw[i].bullet;
      if (/:$/.test(line)) deniedList = DENIED_HEADING.test(normalize(line));
      else if (deniedList) { out.push({ text: normalize(line), polarity: 'no', allDenied: true }); return; }
      if (/[?¿]/.test(line)) {
        const next = lines[i + 1];
        if (!next || /[?¿]/.test(next)) return;
        const answer = normalize(next).replace(NEUTRAL_NO, ' claro, ').trim();
        const polarity = NEGATIVE_START.test(answer) ? 'no' : POSITIVE_START.test(answer) ? 'yes' : NEGATIVE.test(answer) ? 'no' : 'both';
        out.push({ text: normalize(line), polarity });
        return;
      }
      // La frase completa sirve para buscar el tema; el sentido se ve en su parte («Tarjeta sí, efectivo no»).
      const said = withoutInstructions(normalize(line));
      const list = NEGATED_LIST.exec(said);
      for (const part of (list ? said.replace(list[0], ' ') : said).split(/[;,()]|\s(?:pero|aunque|sino|but)\s/)) {
        const text = part.trim();
        if (text) out.push({ text, polarity: deniesOrForbids(text) ? 'no' : 'yes' });
      }
      if (list) for (const text of list[1].split(/,|\sni\s/).map((x) => ` ${x.trim()} `.replace(ITEM_DETAIL, '').trim()).filter(Boolean)) out.push({ text, polarity: 'no', allDenied: true });
    });
  }
  return out;
}

/* ------------------------------ Temas que comprometen al negocio ------------------------------ */

interface Topic {
  /** La respuesta afirma o niega esto. */
  says: RegExp;
  /** Dónde lo dice el negocio. */
  about: RegExp;
  /** Otra forma en que el negocio respalda que la respuesta lo niegue, si en ninguna otra parte dice `unless`. */
  denied?: { by: RegExp; unless: RegExp };
  /** Forma de pago: «solo efectivo» respalda que no se aceptan las demás. */
  pay?: boolean;
  /** Ya lo revisa otra parte (FactCorpus): no se avisa dos veces. */
  unless?: RegExp;
}

const PAY = String.raw`\b(?:pag\w+|acept\w+|recib\w+|cobr\w+|manej\w+|pay\w*|accept\w*|take)\b[^.]*`;
const payment = (method: string, about = method): Topic => ({ says: new RegExp(`${PAY}(?:${method})`), about: new RegExp(about), pay: true });
const GIVES = String.raw`\b(?:pag(?:an?|amos)|dan|da|damos|recib\w+|hay|tendras|tienes?|tienen|tenemos|ofrec\w+|inclu\w+|cuentan? con|gan\w+|pay|offer|get)\b[^.]*`;
/** Lo que se le promete a quien entra a trabajar. */
const benefit = (what: string): Topic => ({ says: new RegExp(`${GIVES}(?:${what})`), about: new RegExp(what) });

const REMOTE = String.raw`\b(?:home ?office|teletrabajo|remote work)\b|\b(?:trabaj\w+|puestos?|vacantes?|modalidad|esquema|jornada|empleos?)\b[^.]{0,30}\b(?:remot[oa]s?|hibrid[oa]s?|a distancia|desde (?:tu |su |la )?casa)\b`;
const TOPICS: Topic[] = [
  { says: new RegExp(REMOTE), about: new RegExp(REMOTE), denied: { by: /\bpresencial(?:es)?\b/, unless: new RegExp(REMOTE) } },
  { says: /\bentrevistas?\b[^.]*\b(?:en linea|virtual(?:es)?|online|por (?:videollamada|zoom|meet|telefono))\b/, about: /\b(?:en linea|virtual(?:es)?|online|videollamadas?|zoom|meet|telefonic[oa]s?|por telefono)\b/, denied: { by: /\bentrevistas?\b[^.]*\bpresencial(?:es)?\b/, unless: /\bentrevistas?\b[^.]*\b(?:en linea|virtual|videollamada)/ } },
  { says: /\b(?:cobr\w+|pag\w+|deposit\w+|cubr\w+|cuesta)\b[^.]*\b(?:cuotas?|inscripcion|tramites?)\b/, about: /\b(?:cuotas?|inscripci[a-z]+|tramites?)\b/ },
  benefit(String.raw`\bseguros? (?:de (?:vida|gastos)|medicos?)\b`),
  benefit(String.raw`\bbonos?\b`),
  benefit(String.raw`\bhoras? extras?\b`),
  benefit(String.raw`\bcomisiones\b`),
  benefit(String.raw`\b(?:fondo|caja) de ahorro\b`),
  {
    says: /\b(?:acept|permit|admit|bienvenid|allow|welcome|friendly|(?:traer|venir|entrar|bring|come)\b)[^.]*\b(?:mascotas?|perr[oa]s?|perrit[oa]s?|gat[oa]s?|pets?|dogs?|cats?)\b|\b(?:mascotas?|perr[oa]s?|gat[oa]s?|pets?|dogs?|cats?)\b[^.]*\b(?:acept|permit|admit|bienvenid|allow|welcome|entrar|friendly)/,
    about: /\b(?:mascotas?|perr[oa]s?|perrit[oa]s?|gat[oa]s?|animal(?:es)?|pets?|dogs?|cats?)\b|pet.?friendly/,
  },
  payment(String.raw`\b(?:efectivo|cash)\b`),
  payment(String.raw`\b(?:tarjetas?|cards?)\b`, String.raw`\b(?:tarjetas?|credito|debito|visa|mastercard|amex|terminal|cards?|credit|debit)\b`),
  payment(String.raw`\b(?:transferencias?|spei|wire)\b`, String.raw`\b(?:transferencias?|spei|clabe|depositos?|wire|transfers?|cuenta bancaria)\b`),
  payment(String.raw`\bpaypal\b`),
  payment(String.raw`\boxxo\b`),
  payment(String.raw`\bmercado ?pago\b`),
  payment(String.raw`\b(?:bitcoin|cripto\w*|crypto\w*)\b`),
  payment(String.raw`\bcheques?\b`),
  payment(String.raw`\b(?:contra ?entrega|al recibir|cash on delivery)\b`),
  {
    says: /\b(?:meses sin intereses|a meses|msi|mensualidades|a plazos|en pagos|financiamiento|credito directo|installments?|financing)\b/,
    about: /\b(?:meses sin intereses|a meses|msi|mensualidad(?:es)?|plazos|en pagos|parcialidades|financia\w*|credito|installments?|financing)\b/,
  },
  {
    says: /\bfacturamos\b|\b(?:damos|dan|emitimos|entregamos|hacemos|incluye|enviamos|hay|tenemos|manejamos|ofrecemos|doy|hago)\b[^.]*\bfacturas?\b/,
    about: /\bfactur\w*|\bcfdi\b|\binvoices?\b/,
  },
  {
    says: /\b(?:puedes?|pueden|podras|podra|se puede|can)\b(?: \w+){0,2} (?:cancelar(?:la|lo)?|reagendar(?:la|lo)?|reprogramar(?:la|lo)?|cancel|reschedule)\b|\bcancelaci[a-z]+ (?:es|son|sin|gratis|gratuit\w+|flexible|libre)\b|\bfree cancellation\b/,
    about: /\bcancel\w*|\breagend\w*|\breprogram\w*|\breschedul\w*/,
  },
  {
    says: /\bdevolv(?:emos|eremos)\b[^.]*\b(?:dinero|pago|anticipo|importe)\b|\breembols(?:amos|aremos|able)\b|\b(?:hacemos|aceptamos|hay|damos|ofrecemos|tenemos|puedes?|manejamos)\b[^.]*\b(?:reembolsos?|devoluci[a-z]+|devolver(?:lo|la)?)\b|\bmoney back\b|\b(?:offer|give|accept|have|get)\b[^.]*\b(?:refunds?|returns?)\b/,
    about: /\breembols\w*|\bdevoluci\w*|\bdevolv\w*|\brefunds?\b|\breturns?\b|\bmoney back\b/,
  },
  {
    says: /\b(?:tiene|tienen|incluye|incluyen|con|damos|ofrecemos|hay|cuenta|cuentan|da|dan|has|includes?|comes? with)\b[^.]*\b(?:garantia|warranty|guarantee)\b|\bgarantia (?:es|de|dura|cubre|por|total)\b|\bgarantiz(?:o|amos|ad[oa]s?)\b|\bguaranteed\b/,
    about: /\bgarant\w*|\bwarrant\w*|\bguarant\w*/,
  },
  {
    says: /\b(?:hag\w*|hacer\w*|hacemos|doy|dar\w*|damos|aplic\w+|consig\w+|ofre\w+|tenemos|hay|tienes|tiene|manejamos|give|offer|get)\b[^.]*\b(?:descuentos?|rebajas?|discounts?)\b|\bprecio(?:s)? (?:especial(?:es)?|preferencial(?:es)?|de (?:amigo|promocion))\b|\bmejor(?:o|ar|arte|amos|arle)\b(?: \w+){0,2} precio\b|\bspecial price\b/,
    about: /\bdescuentos?\b|\brebaj\w*|\bpromoci\w*|\bofertas?\b|\bmayoreo\b|\bprecios? (?:especial|preferencial)\w*|\bdiscounts?\b|\bdeals?\b/,
    unless: /\d\s?(?:%|por ?ciento|percent)|\b\dx\d\b/,
  },
  {
    says: /\binclu\w+[^.]{0,20}\b(?:iva|impuestos)\b|\b(?:iva|impuestos)\b(?: \w+)? inclu\w+|\btax(?:es)? included\b/,
    about: /\binclu\w+[^.]{0,30}\b(?:iva|impuestos|tax(?:es)?)\b|\b(?:iva|impuestos|tax(?:es)?)\b[^.]{0,20}\binclu\w+/,
    // «Precios más IVA»: es verdad que no lo incluyen.
    denied: {
      by: /(?<!\bno\b.*)(?:\b(?:mas|sin|plus)|\+)\s*(?:el |los )?(?:iva|impuestos|tax(?:es)?)\b(?! (?:adicional|extra))/,
      unless: /\b(?:con|inclu\w+|exent\w+|with)\s+(?:el |ya )?(?:iva|impuestos|tax(?:es)?)\b|\b(?:iva|impuestos|tax(?:es)?)\b(?: ya)? inclu\w+|\bya (?:va|van|viene|vienen|esta|estan) inclu\w+/,
    },
  },
  {
    says: /\b(?:envi\w+|entreg\w+|ship\w*|deliver\w*)\b[^.]*\b(?:tod[oa] (?:el|la) (?:pais|republica)|todo mexico|nacional(?:es)?|internacional(?:es)?|nationwide|worldwide|internationally)\b/,
    about: /\btod[oa] (?:el|la) (?:pais|republica)\b|\b(?:todo|toda) (?:mexico|la republica)\b|\bnacional(?:es)?\b|\binternacional(?:es)?\b|\bnationwide\b|\bworldwide\b|\binternational\w*/,
  },
  {
    says: /\bdistribuidor(?:es)? (?:autorizad|oficial)\w*|\b(?:estamos|somos|personal|equipo|productos?|terapeutas?|tecnicos?|doctores?)\b[^.]*\bcertificad[oa]s?\b|\b(?:premiad|galardonad|avalad)[oa]s?\b|\b(?:licensed|certified)\b/,
    about: /\bautorizad\w*|\boficial\w*|\bcertific\w*|\bpremi\w*|\bgalard\w*|\bavalad\w*|\blicen[cs]\w*|\bcertified\b/,
  },
  {
    says: /\b(?:es|son|is|are) (?:totalmente |completamente |muy )?(?:segur[oa]s?|apt[oa]s?|safe) (?:para|durante|en|for)\b/,
    about: /\bsegur[oa]s? (?:para|durante|en)\b|\bapt[oa]s?\b|\brecomend\w*|\bpueden? (?:usar|tomar)\w*|\bsafe\b/,
  },
  {
    says: /\b(?:asesor\w*|equipo|alguien|persona|te (?:llam|contact|marc|escrib|contest|respond)\w+|team|someone)\b[^.]*\b(?:hoy mismo|en (?:unos|pocos) minutos|de inmediato|inmediatamente|ahora mismo|right away|immediately|in a few minutes)\b/,
    about: /\bhoy mismo\b|\ben (?:unos|pocos) minutos\b|\binmediat\w*|\bahora mismo\b|\bright away\b|\bimmediate\w*|\bin a few minutes\b/,
  },
];

const LIMITED = /\b(?:solo|solamente|unicamente|hasta|maximo|menos de|pequen[oa]s?|chic[oa]s?|only|small|up to|under)\b/;

/** «Precios más IVA» respalda que no lo incluyen; una pregunta contestada con «no» o un «ya va incluido» en otra parte, no. */
const deniedBy = (t: Topic, business: Clause[]) => !!t.denied
  && business.some((b) => b.polarity === 'yes' && t.denied!.by.test(b.text))
  && !business.some((b) => b.polarity !== 'no' && t.denied!.unless.test(b.text));

/** «No se puede usar la alberca sin gorra», «no se aceptan mascotas, salvo en terraza»: con la condición, sí se puede. */
const CONDITIONAL = /\b(?:sin(?! excepci)|salvo|excepto|a menos|unless|without|except)\b/;

/** El sentido con que el negocio nombra el tema: en «broca sin garantía», la frase afirma y la garantía se niega. */
function aboutTopic(t: Topic, b: Clause): Clause['polarity'] | null {
  // En «garantía: sin garantía» el nombre de la columna no afirma nada.
  const all = [...b.text.matchAll(new RegExp(t.about, 'g'))];
  const values = all.filter((m) => !/^\s*:/.test(b.text.slice(m.index + m[0].length)));
  const found = values.length ? values : all;
  if (!found.length) return null;
  if (b.polarity === 'yes' && found.every((m) => isWithout(b.text, m.index))) return 'no';
  if (b.polarity === 'no' && CONDITIONAL.test(b.text.slice(found[0].index + found[0][0].length))) return 'both';
  return b.polarity;
}

const EXCLUSIVE = String.raw`(?:solo|solamente|unicamente|exclusivamente|nada mas|only)`;
const PAYMENT_WORDS = String.raw`(?:se|aceptamos|acepta|aceptan|recibimos|recibe|manejamos|cobramos|formas?|metodos?|de|pagos?|en|con|por|y|o|e|el|la|los|efectivo|cash|tarjetas?|credito|debito|transferencias?|bancarias?|electronicas?|spei|depositos?|oxxo|paypal|cheques?|mercado|pago|accept|we|payments?|and|or|cards?)`;
/** La oración completa es «solo efectivo»: «propinas solo en efectivo» o «los martes solo efectivo» no dicen cómo se paga lo demás. */
const ONLY_PAYMENT = new RegExp(String.raw`^\W*(?:${PAYMENT_WORDS}\W+)*${EXCLUSIVE}(?:\W+${PAYMENT_WORDS})+\W*$`);
/** «Solo efectivo» y nada sobre tarjeta en otra parte: es verdad que no aceptan tarjeta. */
const onlyOtherPayment = (t: Topic, business: Clause[]) => !!t.pay
  && business.some((b) => b.polarity === 'yes' && ONLY_PAYMENT.test(b.text) && TOPICS.some((o) => o.pay && o !== t && o.about.test(b.text)))
  && !business.some((b) => b.polarity !== 'no' && t.about.test(b.text));

function unbackedTopics(reply: Clause[], business: Clause[]): string[] {
  const bad: string[] = [];
  for (const c of reply) {
    for (const t of TOPICS) {
      if (!t.says.test(c.text) || t.unless?.test(c.text)) continue;
      // «Se aceptan mascotas pequeñas» también respalda que las grandes no.
      const backs = (b: Clause) => {
        const said = aboutTopic(t, b);
        return !!said && (said === 'both' || said === c.polarity || (c.polarity === 'no' && LIMITED.test(b.text) && !(t.pay && ONLY_PAYMENT.test(b.text))));
      };
      if (!business.some(backs) && !(c.polarity === 'no' && (deniedBy(t, business) || onlyOtherPayment(t, business)))) bad.push(c.text);
    }
  }
  return bad;
}

/* ------------------------------ Existencia y disponibilidad ------------------------------ */

const IN_STOCK = /\b(?:hay|tenemos|contamos con|queda|quedan|nos quedan|cuento con)\b(?: \w+){0,3} (?:disponibilidad|existencias?|stock|cupos?|lugares|lugar|espacios?)\b|\b(?:esta|estan|sigue|siguen|tenemos|hay|queda|quedan)\b(?: \w+){0,5} disponibles?\b(?! (?:en (?!existencia|stock)|por|desde|las 24|todo))|\ben (?:existencia|stock)\b|\b(?:nos |solo |todavia |aun )?quedan (?:\w+ )?(?:\d+|pocos|pocas|ultim[oa]s|algun[oa]s)\b|\b(?:is|are|have) (?:\w+ ){0,3}(?:available|availability|openings|in stock)\b|\bonly \d+ left\b/;
const JOB = String.raw`(?:vacantes?|puestos?|plazas?)`;
const SOLD_OUT = new RegExp(String.raw`\b(?:agotad[oa]s?|vendid[oa]s?|sold out|out of stock)\b|\bvacantes?\b[^.]*\b(?:cubiert|cerrad|pausad|ocupad|suspendid)[oa]s?\b|\bpuestos?\b[^.]*\bcubiert[oa]s?\b|\b(?:vacantes?|puestos?)\b[^.]*\bya se (?:cubrio|cubrieron|ocupo)\b`);
/** «La vacante sigue abierta»: lo mismo que decir que hay existencia. */
const OPEN_JOB = new RegExp(String.raw`\b(?:esta|estan|sigue|siguen|continuan?)\b(?: \w+){0,2} (?:abiert|activ|vigent)[aeo]s?\b[^.]*\b${JOB}\b|\b${JOB}\b[^.]*\b(?:esta|estan|sigue|siguen|continuan?)\b(?: \w+){0,2} (?:abiert|activ|vigent)[aeo]s?\b`);
/** Una lista con estatus: «Estatus: Abierta», «| Cubierta |», «Vacantes: 3». */
const STATUS = String.raw`(?:\b(?:estatus|estado|status|situacion)\s*:?\s*|\|\s*)`;
const ROW_OPEN = new RegExp(String.raw`${STATUS}(?:abiert[oa]|activ[oa]|vigente|disponible|open)\b|\b(?:vacantes|plazas|lugares)\s*:\s*[1-9]|\b${JOB} (?:\w+ )?(?:abiert|activ|vigent)[aeo]s?\b`);
const ROW_CLOSED = new RegExp(String.raw`${STATUS}(?:cubiert[oa]|cerrad[oa]|pausad[oa]|suspendid[oa]|cancelad[oa]|inactiv[oa]|ocupad[oa]|closed|filled)\b|\b(?:vacantes|plazas|lugares)\s*:\s*0\b`);
/** «Vacantes disponibles» como título vale para los renglones de abajo. */
const OPEN_LIST = new RegExp(String.raw`^\W*${JOB} (?:\w+ )?(?:disponibles?|abiert[oa]s?|activ[oa]s?|vigentes?|actuales)\W*$`);
const LIST_ROW = /\s·\s|\|.*\|/;
/** «Los planes disponibles son…» presenta opciones; no dice que haya existencia. */
const OFFERED = /\b(?:opci[a-z]+|planes|plan|paquetes?|horarios?|modelos?|servicios?|metodos?|formas?|tallas?|colores|medidas?|presentaciones|options?|plans?|packages?|services?|sizes?|colors?)(?: \w+)? (?:disponibles?|available)\b/;
const STOCK_WORDS = /^(?:vacantes?|puestos?|plazas?|empleos?|abiert\w*|activ[oa]s?|vigentes?|cubiert\w*|cerrad\w*|pausad\w*|estatus|status|disponib\w*|existencia\w*|stock|agotad\w*|vendid\w*|cupos?|lugar\w*|espacios?|hay|esta|estan|sigue\w*|quedan?|tenemos|contamos|todavia|ahora|momento|fecha|hoy|manana|available|have|sold|left|only|still|para|solo|pero|claro|esos?|esas?|este|estas?|estos?|nuestr\w*|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|semana|seman\w*|that|this|there|with|que|una|uno|los|las|del|con|por|tus|sus|mas|muy|aun|ese|esa|son|ya|the|and|you|for|its|yes|are|not|nos|les|quiero|busco|tienes?|tienen|favor|gracias|hola|puedo|cuanto|cuesta|precio)$/;
const subject = (text: string) => text.split(/[^a-z0-9ñ-]+/).filter((w) => (w.length > 2 || /^\d{2,}$/.test(w)) && !STOCK_WORDS.test(w)).map(sourceKey);

function unbackedStock(reply: Clause[], sources: string[], agenda: boolean, asked: string): string[] {
  // Aquí cuenta la oración entera, con su título: «Zapato Luna / Tallas disponibles: 23, 24».
  const facts = sources.flatMap((s) => {
    const lines = strip(s).split(/(?<=[.!?])\s+|\n+/).map((x) => normalize(x)).filter(Boolean);
    let openList = false;
    return lines.map((text, i) => {
      const row = LIST_ROW.test(text);
      if (!row) openList = OPEN_LIST.test(text);
      return { text, row, open: openList && row, about: new Set([...subject(i ? lines[0] : ''), ...subject(text)]) };
    });
  });
  const isGone = (f: { text: string }) => ROW_CLOSED.test(f.text) || SOLD_OUT.test(f.text) || (NEGATIVE.test(f.text) && /\bdisponib\w*|\bexistencias?\b|\bstock\b|\bavailable\b/.test(f.text));
  const free = facts.filter((f) => (f.open || ROW_OPEN.test(f.text) || /\bdisponib\w*|\bexistencias?\b|\bstock\b|\bentrega inmediata\b|\bquedan\b|\bavailable\b/.test(f.text)) && !isGone(f) && (f.row || !NEGATIVE.test(f.text)) && !HEDGE.test(f.text.replace(CONDITION, '')));
  const gone = facts.filter(isGone);
  const lists = listsIn(sources.map(strip));
  // «No hay zapato rojo»: solo vale para eso mismo.
  const missing = facts.filter((f) => /\bno (?:hay|tenemos)\b/.test(f.text));
  return reply.filter((c) => {
    const soldOut = SOLD_OUT.test(c.text);
    if (!soldOut && ((!IN_STOCK.test(c.text) && !OPEN_JOB.test(c.text)) || OFFERED.test(c.text))) return false;
    if (agenda) return false;
    // «Sí, está disponible»: de qué habla lo dice la pregunta del cliente.
    const own = subject(c.text);
    const about = own.length ? own : subject(asked).filter((w) => facts.some((f) => f.about.has(w)));
    const none = soldOut !== (c.polarity === 'no');
    // «Auxiliar de almacén» no es «auxiliar administrativo»: si se nombra un renglón de la lista, solo vale ese.
    const named = lists.named(own.length ? c.text : asked);
    const same = (f: { text: string; row?: boolean; about: Set<string> }) => about.some((w) => f.about.has(w)) && (!f.row || !named.length || named.some((r) => r.text.includes(f.text)));
    return !(none ? gone : free).some((f) => same(f) || (!about.length && (none || !gone.length))) && !(none && missing.some(same));
  }).map((c) => c.text);
}

/* ------------------------------ Apartados y citas ------------------------------ */

const THING = '(?:reservaci[a-z]+|reserva|cita|pedido|lugar|mesa|habitacion|apartado|visita|booking|reservation|appointment|order)';
const DONE = '(?:confirmad|agendad|apartad|reservad|asegurad|separad)[oa]s?';
const BOOKED = new RegExp(String.raw`\b${THING}\b(?: \w+){0,3} (?:esta|quedo|queda|ha sido|fue|is|has been)(?: \w+){0,2} (?:${DONE}|confirmed|booked)\b|\b(?:ya )?(?:quedo|quedaste|quedas|estas)(?: \w+){0,3} ${DONE}\b|\byou(?:'re| are) (?:all )?(?:booked|confirmed)\b`);
/** «Agendé tu cita», «listo, cita confirmada», «te anoté», «he reservado tu lugar», «I've booked you». */
const JUST_BOOKED = new RegExp([
  String.raw`(?<!\bque )\b(?:agende|aparte|reserve|separe|agendamos|apartamos|reservamos) (?:tu|una|el|la) (?:\w+ )?${THING}\b`,
  String.raw`(?<!\bque )\bte (?:agende|aparte|reserve|anote|separe)\b`,
  String.raw`\b(?:he|hemos) (?:agendado|apartado|reservado|separado|confirmado)\b`,
  String.raw`^(?:(?:listo|perfecto|excelente) )?(?:tu |su )?${THING} (?:${DONE}|hech[oa]|confirmed|booked)\b`,
  String.raw`\b(?:i've|we've|i have|we have) (?:booked|scheduled|reserved)\b`,
].join('|'));
const HOLDS = /\bte (?:la |lo |las |los )?(?:apart(?:o|e|amos)|reserv(?:o|e|amos)|separ(?:o|e|amos)|guard(?:o|amos))\b/;

function unbackedBookings(reply: Clause[], business: Clause[], sources: string[], o: UnbackedOptions): string[] {
  if (o.booked) return [];
  const yes = business.filter((b) => b.polarity !== 'no');
  const done = (text: string) => BOOKED.test(text) || JUST_BOOKED.test(text);
  // Citas que el cliente ya tiene (agenda) o que alguien del negocio ya le confirmó: solo esas, no otra de otro día.
  const already = sources.flatMap((s) => (/\ncitas del cliente[^\n]*\n((?:- [^\n]*\n?)+)/i.exec(s)?.[1] ?? '').split('\n')).filter(Boolean).map(normalize)
    .concat(yes.filter((b) => done(b.text)).map((b) => b.text));
  const isAlready = (text: string) => already.some((a) => daysIn(text).every((x) => daysIn(a).includes(x)));
  // El negocio puede pedirle que confirme él mismo los pedidos; «el equipo la confirma» no es eso.
  const mayConfirm = yes.some((b) => /\b(?:confirma(?:les?|los|las)?|apartal[oa]s?|reserval[oa]s?)\b[^.]*\b(?:pedido|reserva|cita|lugar|mesa)/.test(b.text) && !/\bequipo|asesor|persona\b/.test(b.text));
  const mayHold = mayConfirm || o.agenda || yes.some((b) => /\b(?:apart(?:a|amos|ar|ado)|separ(?:a|amos|ar)|reserv(?:amos|ar))\b/.test(b.text));
  return reply.filter((c) => c.polarity === 'yes' && ((done(c.text) && !mayConfirm && !isAlready(c.text)) || (HOLDS.test(c.text) && !mayHold))).map((c) => c.text);
}

/* ------------------------------ Plazos ------------------------------ */

const NUM: Record<string, number> = {
  un: 1, una: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5, seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8,
  nueve: 9, nine: 9, diez: 10, ten: 10, doce: 12, twelve: 12, quince: 15, fifteen: 15, veinte: 20, twenty: 20, treinta: 30, thirty: 30,
};
const N = String.raw`(?:\d+(?:[.,]\d+)?|${Object.keys(NUM).join('|')})`;
const UNIT = '(?:minutos?|mins?|minutes?|horas?|hrs?|h|hours?|dias?|days?|semanas?|weeks?|mes|meses|months?|anos?|years?)';
const DURATION = new RegExp(String.raw`(?<![a-z\d.,:$])(?:(${N})\s?(?:a|o|y|-|–|to|or|and)\s?)?(${N})\s?-?(${UNIT})(?![a-z])(?:\s(?:y|con|and)\s(media|cuarto|\d{1,2})(?:\s?min\w*)?)?(?! de la semana)|(?<![a-z])(?:una )?hora y (media|cuarto)`, 'g');
const minutesOf = (unit: string) => /^min/.test(unit) ? 1 : /^h/.test(unit) ? 60 : /^(?:dia|day)/.test(unit) ? 1440 : /^(?:sem|week)/.test(unit) ? 10_080 : /^(?:mes|month)/.test(unit) ? 43_200 : 518_400;
const toNumber = (n: string) => NUM[n] ?? Number(n.replace(',', '.'));
/** «Un día» suelto es una forma de hablar; solo es un plazo detrás de «en», «hasta», «dura»… */
const LEAD = /\b(?:en|hasta|dentro de|de|por|dura|duran|tarda|tardan|toma|minimo|maximo|menos|con|in|within|takes|for)\s+$/;

/** Una hora del reloj no es un plazo: «de 9:00 a 18:00 hrs», «a las 18 h», «atendemos de 9 a 18 horas». */
const CLOCK = /\b\d{1,2}(?::\d{2})?\s?(?:a|-|–|to)\s?(?:las )?\d{1,2}:\d{2}\s?(?:horas|hrs?|h)?\b|\b\d{1,2}:\d{2}\s?(?:horas|hrs?|h)?\b|\ba las? \d{1,2}\s?(?:horas|hrs?|h)\b|\b\d{1,2}\s?(?:a|-|–)\s?(?:las )?(?:1[3-9]|2[0-4])\s?(?:horas|hrs?|h)\b/g;
const CLOCK_RANGE = /\b\d{1,2}\s?(?:a|-|–|to)\s?(?:las )?\d{1,2}\s?(?:horas|hrs?|h)\b/g;
/** «3 días a la semana», «4 años de uso»: una frecuencia o una edad, no un plazo del negocio. */
const NOT_A_TERM = /^\s*(?:a la semana|al mes|al dia|al ano|por semana|de uso|de antiguedad|de edad|a week|per week|old)\b/;

interface Duration { minutes: number; count: number; label: string; under?: boolean; from?: number }
function durationsIn(text: string, strict: boolean): Duration[] {
  const plain = normalize(text);
  const cue = OPENS.test(plain) || /\bhorarios?\b/.test(plain) || daysIn(plain).length > 0;
  const t = (strict && cue ? plain.replace(CLOCK_RANGE, ' ') : plain).replace(CLOCK, ' ');
  const out: Duration[] = [];
  // Turno «12x12» o «24x48»: horas que se trabajan y que se descansan.
  if (!strict && /\b(?:turnos?|jornadas?|rol(?:es)?|guardias?|descans\w+|shifts?)\b/.test(plain)) for (const m of plain.matchAll(/\b(8|12|24|48)\s?x\s?(8|12|16|24|36|48|72)\b/g)) for (const n of [m[1], m[2]]) out.push({ minutes: Number(n) * 60, count: Number(n), label: m[0] });
  for (const m of t.matchAll(DURATION)) {
    if (strict && NOT_A_TERM.test(t.slice(m.index + m[0].length))) continue;
    const under = /\b(?:menos de|maximo|a mas tardar en|less than|under)\s+(?:unos |unas )?$/.test(t.slice(0, m.index));
    if (m[5]) { out.push({ minutes: m[5] === 'media' ? 90 : 75, count: 1, label: m[0] }); continue; }
    if (strict && NUM[m[2]] === 1 && !(LEAD.test(t.slice(0, m.index)) || /^\s*(?:antes|despues|before|after)/.test(t.slice(m.index + m[0].length)))) continue;
    const extra = m[4] === 'media' ? 0.5 : m[4] === 'cuarto' ? 0.25 : 0;
    const unit = minutesOf(m[3]);
    const plus = m[4] && !extra ? Number(m[4]) : 0;
    const at = (n: string) => (toNumber(n) + extra) * unit + plus;
    if (m[1]) out.push({ minutes: at(m[1]), count: toNumber(m[1]), label: m[0].trim() });
    out.push({ minutes: at(m[2]), count: toNumber(m[2]), label: m[0].trim(), under, ...(m[1] ? { from: at(m[1]) } : {}) });
  }
  return out;
}

function unbackedDurations(reply: Clause[], sources: string[], customer: string[]): string[] {
  const told = sources.flatMap((s) => s.split('\n')).flatMap((line) => durationsIn(line, false));
  const known = new Set(told.map((d) => d.minutes));
  // «40 minutos» cabe en «de 30 a 45»; «menos de una hora» es cierto si tarda 45 minutos.
  const fits = (d: Duration) => told.some((k) => (k.from !== undefined && d.minutes >= k.from && d.minutes <= k.minutes) || (!!d.under && k.minutes <= d.minutes && k.minutes * 2 >= d.minutes));
  // 12 meses y un año son lo mismo, aunque el mes se cuente de 30 días.
  if (known.has(518_400)) known.add(43_200 * 12);
  const said = new Set<number>();
  for (const c of customer) {
    const ns = [...normalize(c).matchAll(new RegExp(String.raw`(?<![a-z\d])${N}(?![a-z\d])`, 'g'))].map((m) => toNumber(m[0]));
    ns.forEach((n, i) => { said.add(n); if (i) said.add(Math.abs(n - ns[i - 1])); });
  }
  return reply.flatMap((c) => durationsIn(c.text, true)).filter((d) => !known.has(d.minutes) && !fits(d) && !said.has(d.count)).map((d) => d.label);
}

/* ------------------------------ Días de apertura ------------------------------ */

const DAYS: [RegExp, string][] = [
  [/^(?:lunes|mondays?)$/, 'lunes'], [/^(?:martes|tuesdays?)$/, 'martes'], [/^(?:miercoles|wednesdays?)$/, 'miércoles'], [/^(?:jueves|thursdays?)$/, 'jueves'],
  [/^(?:viernes|fridays?)$/, 'viernes'], [/^(?:sabados?|saturdays?)$/, 'sábado'], [/^(?:domingos?|sundays?)$/, 'domingo'],
];
const DAY = '(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)';
const EVERY_DAY = /\b(?:todos los dias|diario|diariamente|toda la semana|7 dias|siete dias|24\/7|every day|daily|7 days|all week)\b/;
const WEEKEND = /\b(?:fin(?:es)? de semana|weekends?)\b/;
const OPENS = /\b(?:abr(?:e|en|imos|iremos)|abiert[oa]s?|atend(?:emos|eremos)|laboramos|damos servicio|estamos abiertos|(?:hacemos|hay|son las) entrevistas|entrevistamos|open)\b/;
const CLOSED = /\b(?:cerrad[oa]s?|cerramos|cierra|closed)\b/;
const dayIndex = (w: string) => DAYS.findIndex(([re]) => re.test(w));

/** «Lun-Sáb», «L a V», «mié»: como se escriben los horarios. «Mar» solo cuenta junto a otro día o a una hora. */
const SHORT: [RegExp, string][] = [
  [/\bl(?:\s+a\s+|\s?[-–]\s?)v\b/g, 'lunes a viernes'], [/\bl(?:\s+a\s+|\s?[-–]\s?)s\b/g, 'lunes a sabado'], [/\bl(?:\s+a\s+|\s?[-–]\s?)d\b/g, 'lunes a domingo'],
  [/\b(?:lun|mon)\b\.?/g, 'lunes'], [/\b(?:mar|tue)\b\.?(?=\s?(?:a|al|-|–|y|,)?\s?(?:\d|mie|jue|vie|sab|dom|viernes|sabado|domingo))/g, 'martes'], [/\b(?:mie|wed)\b\.?/g, 'miercoles'],
  [/\b(?:jue|thu)\b\.?/g, 'jueves'], [/\b(?:vie|fri)\b\.?/g, 'viernes'], [/\b(?:sab|sat)\b\.?/g, 'sabado'], [/\b(?:dom|sun)\b\.?(?!\w)/g, 'domingo'],
];
const longDays = (text: string) => SHORT.reduce((t, [re, full]) => t.replace(re, full), text);
/** «Todos los días excepto lunes». */
const EXCEPT = /\b(?:excepto|salvo|menos|except)\s+(?:(?:el|los|las|on|for)\s+)?((?:\w+(?:,| y| and)?\s?){1,4})/g;
const exceptDays = (text: string): number[] => [...text.matchAll(EXCEPT)].flatMap((m) => daysIn(m[1]));

function daysIn(raw: string): number[] {
  const skip = exceptDays(raw);
  return allDaysIn(longDays(raw).replace(EXCEPT, ' ')).filter((d) => !skip.includes(d));
}

function allDaysIn(text: string): number[] {
  if (EVERY_DAY.test(text)) return [0, 1, 2, 3, 4, 5, 6];
  const out = new Set<number>();
  let rest = text.replace(new RegExp(String.raw`\b(${DAY})\s?(?:a|al|-|–|to|through)\s?(${DAY})\b`, 'g'), (_m, a: string, b: string) => {
    for (let i = dayIndex(a), n = 0; n < 7; n++, i = (i + 1) % 7) { out.add(i); if (i === dayIndex(b)) break; }
    return ' ';
  });
  if (/\b(?:entre semana|weekdays?)\b/.test(rest)) for (let i = 0; i < 5; i++) out.add(i);
  if (WEEKEND.test(rest)) { out.add(5); out.add(6); rest = rest.replace(WEEKEND, ' '); }
  for (const m of rest.matchAll(new RegExp(String.raw`\b${DAY}\b`, 'g'))) out.add(dayIndex(m[0]));
  return [...out];
}

function unbackedOpenDays(reply: Clause[], sources: string[]): string[] {
  const open = new Set<number>();
  for (const line of sources.flatMap((s) => normalizeLines(s)).map(longDays)) {
    for (const part of line.split(/[;.]\s|\sy (?=(?:el |los )?(?:sabado|domingo)s? (?:de|cerrad))|,\s(?=(?:el |los )?(?:sabado|domingo))|,\s(?=[^,]*\b(?:no|cerrad\w*|closed)\b)/)) {
      if (CLOSED.test(part) || denies(part)) continue;
      if (OPENS.test(part) || /\bhorarios?\b|\d{1,2}(?::\d{2})?\s?(?:a|-|–|to)\s?(?:las )?\d|\b\d{1,2}\s?(?:am|pm|hrs?|h)\b/.test(part)) for (const d of daysIn(part)) open.add(d);
    }
  }
  // «Salvo los lunes, abrimos diario»: la excepción puede ir en otra parte de la frase.
  const except = reply.flatMap((c) => exceptDays(c.text));
  return reply.filter((c) => c.polarity === 'yes' && OPENS.test(c.text) && !CLOSED.test(c.text))
    .flatMap((c) => daysIn(c.text).filter((d) => !open.has(d) && !except.includes(d)).map((d) => `abrir en ${DAYS[d][1]}`));
}
const normalizeLines = (s: string) => strip(s).split(/\n+/).map((x) => normalize(x)).filter(Boolean);

/* ------------------------------ Cercanía ------------------------------ */

const NEAR = /\b(?:cerca|frente|junto|al lado|a un costado|a pasos|a (?:unas?|unos|pocas|pocos|dos|tres|cuatro|cinco|\d+) (?:cuadras?|calles?|pasos|metros|km|kilometros|minutos))\s(?:al?|del?)\s(?:las?\s|los\s|el\s)?([a-zñ]{4,})|\b(?:near|next to|across from|blocks from)\s(?:the\s)?([a-z]{4,})/g;
const unbackedPlaces = (reply: Clause[], known: Set<string>): string[] =>
  reply.flatMap((c) => [...c.text.matchAll(NEAR)].filter((m) => !/^(?:usted|ustedes|aqui|donde)$/.test(m[1] ?? m[2]) && !known.has(sourceKey(m[1] ?? m[2]))).map((m) => m[0]));

/* ------------------------------ «Tenemos X» y «no tenemos X» ------------------------------ */

const DENIES = /\b(?:no|tampoco|nunca|don't|do not|doesn't|does not)\s+(?:\w+ )?(?:tenemos|tiene|tienen|contamos con|cuenta con|ofrecemos|manejamos|aceptamos|acepta|vendemos|hacemos|realizamos|hay|incluye|incluyen|permitimos|damos|have|offer|accept|sell|provide|include|allow)\s+(.+)$/;
/** «No hay problema», «no tenemos ese dato»: no niegan algo que el negocio ofrezca. */
const NOT_A_THING = /^(?:de que|nada|ningun problema|(?:\w+ )?(?:problemas?|inconvenientes?|prisa|dudas?|pendiente|compromiso|limite|minimo|costo|cargo|manera|forma|acceso|detalles?|datos?|informacion|confirmad\w*|registrad\w*|registro|certeza|precios?|worries|problem|information|info|details?|access|that))\b/;
const DENIED_END = /\s(?:en|para|por|desde|hasta|que|cuando|si|porque|como|y|o|ni|al|ese|esa|esos|esas|for|on|at|in|because|or|and|this|that)\s.*$/;
/** «No se agenda sin anticipo» pide el anticipo. */
const DOUBLE_NEGATIVE = /\b(?:no|nunca|ni)\b.*\bsin(?: \w+)?$/;
/** La misma cosa negada en la información: «no contamos con gimnasio», «gimnasio: no», «sin gimnasio». */
const deniedNear = (text: string, k: string) => {
  const ws = text.split(/[^a-z0-9ñ'-]+/).filter(Boolean);
  return ws.some((w, i) => sourceKey(w) === k && !DOUBLE_NEGATIVE.test(ws.slice(Math.max(0, i - 12), i).join(' ')) && (
    /\bprohib\w+(?: \w+){0,4}$|\blibres? de$/.test(ws.slice(Math.max(0, i - 6), i).join(' '))
    || /\b(?:sin|(?:no|tampoco|don't|not)(?: \w+)? (?:tenemos|contamos|cuenta|ofrec\w+|manej\w+|acept\w+|permit\w+|vend\w+|contrat\w+|recib\w+|pag\w+|hac\w+|hay|inclu\w+|damos|se|have|offer|accept|allow\w*|include))\b(?: \w+){0,3}$/.test(ws.slice(Math.max(0, i - 7), i).join(' '))
    || /^(?:no|not)\b/.test(ws.slice(i + 1, i + 3).join(' '))));
};

/** ¿El negocio nombra esta palabra para negarla? */
const deniesWord = (b: Clause, k: string): boolean => {
  if (b.allDenied) return true;
  if (b.polarity === 'no') return /[?¿]/.test(b.text) || deniedNear(b.text, k);
  const ws = b.text.split(/[^a-z0-9ñ'-]+/).filter(Boolean);
  return b.polarity === 'yes' && ws.every((w, i) => sourceKey(w) !== k || WITHOUT.test(`${ws.slice(Math.max(0, i - 4), i).join(' ')} `));
};

/** «Puedes usar el celular», «contratamos menores», «se hace prueba de…»: permiten o hacen algo sin decir «tenemos». */
const PERMITS = /\b(?:puedes?|pueden|podras?|podran|se puede|se permiten?|permitimos|(?:esta|estan) permitid[oa]s?|aceptamos|se aceptan?|contratamos|recibimos|manejamos|hacemos|se hacen?|realizamos|pagamos|you can|we allow|we hire|we accept)\s+(.+)$/;
const OBJECT_END = /\s(?:en|para|por|desde|hasta|si|cuando|sin|con|porque|como|durante|in|at|on|with|without|if)\s.*$/;
/** «Usar el celular», «traerlo»: el verbo de lo que se permite, no la cosa. */
const INFINITIVE = /^(?:\w{2,}(?:ar|er|ir)(?:l[oa]s?|te|se|nos)?|use|bring|wear|have)$/;
/** Miden la cosa («menores de edad»), no la nombran. */
const NOT_THE_THING = /^(?:edad|anos?|meses|dias|horas|age|years?|old)$/;
const permitted = (clause: string): string[] => {
  const object = PERMITS.exec(clause)?.[1];
  if (!object) return [];
  const words = ` ${object} `.replace(OBJECT_END, '').split(/[^a-z0-9ñ-]+/).filter(Boolean);
  if (words.length > 1 && INFINITIVE.test(words[0])) words.shift();
  return words.filter((w) => w.length > 2 && !/\d/.test(w) && !isGenericWord(w) && !NOT_THE_THING.test(w));
};

function contradictedPermissions(reply: Clause[], business: Clause[]): string[] {
  return reply.filter((c) => {
    if (c.polarity !== 'yes') return false;
    const keys = [...new Set(permitted(c.text).map(sourceKey))];
    const seen = keys.map((k) => ({ k, said: business.filter((b) => b.text.split(/[^a-z0-9ñ-]+/).some((w) => sourceKey(w) === k)) })).filter((x) => x.said.length);
    if (!seen.length) return false;
    const onlyDenied = seen.filter((x) => x.said.every((b) => deniesWord(b, x.k) && (b.polarity === 'yes' || !CONDITIONAL.test(b.text))));
    if (onlyDenied.length === seen.length) return true;
    // «Hacemos prueba de embarazo» con «no hacemos prueba de embarazo», aunque sí haya otra prueba y otra nota nombre el
    // embarazo: cuenta lo que se dice de la cosa completa.
    const whole = business.filter((b) => seen.every((x) => x.said.includes(b)));
    return whole.length > 0
      && whole.every((b) => seen.some((x) => deniesWord(b, x.k)) && (b.polarity === 'yes' || !CONDITIONAL.test(b.text)))
      && whole.some((b) => {
        const own = b.text.split(/[^a-z0-9ñ-]+/).filter((w) => w.length > 2 && !isGenericWord(w) && !NOT_THE_THING.test(w) && !/(?:amos|emos|imos)$/.test(w)).map(sourceKey);
        // «Minisplit sin instalación» es una variante, no un «no hacemos instalación de minisplit».
        return b.polarity === 'no' && own.every((k) => keys.includes(k));
      });
  }).map((c) => c.text);
}

/** Lo que la lista del negocio no respalda: el dato de otro renglón, un «ya quedaste», un requisito que sí se pide. */
function unbackedRows(reply: string, clauses: Clause[], business: Clause[], lists: Lists, known: Set<string>): string[] {
  const denied = (sentence: string, k: string) => businessClauses([sentence]).filter((b) => b.text.split(/[^a-z0-9ñ-]+/).some((w) => sourceKey(w) === k)).every((b) => deniesWord(b, k));
  const faqNo = business.filter((b) => b.polarity === 'no' && /[?¿]/.test(b.text)).map((b) => b.text);
  const hired = (polarity: Clause['polarity']) => business.some((b) => b.polarity === polarity && saysHired(b.text));
  return [
    ...swappedAmounts(reply, lists),
    ...clauses.filter((c) => {
      const things = c.polarity === 'yes' && lists.rows.length ? [...claimedThings(c.text).flatMap((x) => x.things), permitted(c.text)] : [];
      return (things.length > 0 && notForThatRow(c.text, things, lists, denied))
        || (saysHired(c.text) && !hired(c.polarity))
        || unknownVacancy(c.text, known)
        || unbackedWaiver(c.text, c.polarity === 'no', lists, faqNo);
    }).map((c) => c.text),
  ];
}

function contradictedThings(reply: string, business: Clause[]): string[] {
  const bad: string[] = [];
  for (const { things } of claimedThings(reply)) for (const ws of things) {
    // «Vacantes de medio tiempo»: lo que se afirma es lo que va después de «vacantes».
    const named = ws.filter((w) => !isGenericWord(w) && !(ws.length > 1 && VACANCY_WORD.test(w)));
    const keys = named.map(sourceKey);
    // Cada palabra que el negocio menciona la menciona para negarla.
    const seen = keys.map((k) => business.filter((b) => b.text.split(/[^a-z0-9ñ-]+/).some((w) => sourceKey(w) === k)).map((b) => deniesWord(b, k))).filter((x) => x.length);
    if (seen.length && seen.every((x) => x.every(Boolean))) bad.push(ws.join(' '));
  }
  return bad;
}

function unbackedDenials(reply: Clause[], known: Set<string>): string[] {
  // «Solo manejamos primaria; no contamos con secundaria»: presenta la lista del negocio, no un dato nuevo.
  const closedList = reply.some((c) => /\b(?:solo|solamente|unicamente|only|just)\b/.test(c.text) && c.text.split(/[^a-z0-9ñ-]+/).some((w) => w.length > 3 && !isGenericWord(w) && known.has(sourceKey(w))));
  if (closedList) return [];
  return reply.flatMap((c) => {
    const thing = DENIES.exec(c.text)?.[1];
    // De un tema (pagos, trabajo desde casa) ya se revisó si el negocio respalda la negativa.
    if (!thing || NOT_A_THING.test(thing) || TOPICS.some((t) => t.says.test(c.text) && !t.unless?.test(c.text))) return [];
    const ws = ` ${thing} `.replace(DENIED_END, '').split(/[^a-z0-9ñ-]+/).filter((w) => w.length > 2 && !isGenericWord(w));
    return ws.length && !ws.some((w) => known.has(sourceKey(w))) ? [c.text] : [];
  });
}

/** Frases de la respuesta que la información del negocio no dice, o que la contradicen (en pocas palabras). */
export function unbackedStatements(reply: string, sources: string[], o: UnbackedOptions = {}): string[] {
  const clauses = replyClauses(reply);
  if (!clauses.length) return [];
  const business = businessClauses(sources);
  const known = new Set(business.flatMap((b) => b.text.split(/[^a-z0-9ñ-]+/)).filter((w) => w.length > 2).map(sourceKey));
  const found = [
    ...unbackedTopics(clauses, business),
    ...unbackedStock(clauses, sources, !!o.agenda, normalize(o.asked ?? '')),
    ...unbackedBookings(clauses, business, sources, o),
    ...unbackedDurations(clauses, [...sources, ...(o.durations ?? [])], o.customer ?? []),
    ...unbackedOpenDays(clauses, sources),
    ...unbackedPlaces(clauses, known),
    ...contradictedThings(reply, business),
    ...contradictedPermissions(clauses, business),
    ...unbackedRows(strip(reply), clauses, business, listsIn(sources.map(strip)), known),
    ...unbackedDenials(clauses, known),
  ];
  return [...new Set(found.map((x) => `«${x.slice(0, 80)}»`))];
}
