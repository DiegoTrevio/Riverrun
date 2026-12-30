/**
 * Plantillas por giro para el asistente de configuración: el cliente elige su tipo de negocio
 * y el chatbot nace con personalidad, flujo, datos a pedir y reglas razonables. Todo es editable después.
 */
import type { DataField, Flow, Personality, Rules } from '../types.js';

export interface BusinessTemplate {
  key: string;
  label: string;
  /** Qué atiende el asistente (se combina con la descripción del cliente). */
  role: string;
  flow: Partial<Flow>;
  data_fields: Partial<DataField>[];
  custom_rules: string[];
  formality?: Personality['formality'];
  /** Si el giro suele agendar citas (activa la agenda en el chatbot). */
  booking?: boolean;
  /**
   * Lo que el asistente de creación propone para este giro (se puede cambiar en «Personalizar»): el trabajo del agente y
   * los datos que pide. El teléfono nunca va por omisión: WhatsApp ya lo da.
   */
  wizard?: { role: 'filter' | 'book' | 'assist' | 'sell'; collect: string[]; collect_other?: string; handoff_extra?: string };
  /** De qué puede hablar el agente, si «productos, servicios, precios, horarios y ubicación» no describe a este giro. */
  topics?: string;
  /** Servicio de la agenda que crea el asistente cuando el agente agenda (si no, «Cita en {negocio}» de 30 min). */
  service?: { name: string; duration_minutes: number };
}

const nameField = { key: 'nombre', label: 'Nombre', type: 'name', ask_when: 'de forma natural al inicio de la conversación' } as const;
const phoneField = { key: 'telefono', label: 'Teléfono', type: 'phone', ask_when: 'solo si el canal no lo da (chat web, Messenger, Instagram)' } as const;

export const BUSINESS_TYPES: BusinessTemplate[] = [
  {
    key: 'restaurante',
    wizard: { role: 'sell', collect: ['nombre', 'personas'], collect_other: 'Dirección de entrega (si es a domicilio)' },
    label: 'Restaurante o cafetería',
    role: 'Atiendes a clientes que preguntan por el menú, precios, horarios, reservaciones y pedidos para llevar o a domicilio.',
    flow: {
      goal: 'Que el cliente haga una reservación o un pedido',
      steps: [
        { title: 'Entender qué busca', description: 'Reservación, pedido, menú o información' },
        { title: 'Dar la información exacta', description: 'Solo platillos y precios del menú registrado' },
        { title: 'Cerrar', description: 'Pedir fecha, hora y número de personas, o los platillos y la dirección de entrega' },
      ],
      on_goal_completed: 'Confirmar el resumen del pedido o reservación y avisar que el equipo lo confirma',
      on_goal_action: 'notify',
    },
    data_fields: [nameField, phoneField, { key: 'personas', label: 'Número de personas', type: 'number', ask_when: 'cuando quiera reservar' }, { key: 'direccion_entrega', label: 'Dirección de entrega', type: 'text', ask_when: 'cuando pida a domicilio' }],
    custom_rules: ['Nunca inventes platillos, ingredientes ni precios que no estén en el menú', 'Si preguntan por alergias, recomienda confirmar con el personal'],
    booking: true,
  },
  {
    key: 'salud',
    wizard: { role: 'book', collect: ['nombre'], collect_other: 'Motivo de la consulta', handoff_extra: 'Menciona una urgencia o un dolor fuerte' },
    label: 'Clínica, consultorio o dentista',
    role: 'Atiendes a pacientes que quieren información de servicios, costos, ubicación y agendar citas. No das diagnósticos ni recomendaciones médicas.',
    flow: {
      goal: 'Agendar una cita',
      steps: [
        { title: 'Motivo de la consulta', description: 'Preguntar qué servicio necesita, sin pedir detalles médicos sensibles' },
        { title: 'Informar', description: 'Costo, duración y preparación si está registrada' },
        { title: 'Agendar', description: 'Ofrecer horarios disponibles y confirmar' },
      ],
      on_goal_completed: 'Confirmar la cita con fecha, hora y dirección',
    },
    data_fields: [nameField, phoneField, { key: 'motivo', label: 'Motivo de la consulta', type: 'text', ask_when: 'antes de agendar' }],
    custom_rules: ['Nunca des diagnósticos, dosis ni indicaciones médicas', 'Ante una urgencia, indica llamar al número de emergencias o acudir a urgencias'],
    formality: 'usted',
    booking: true,
  },
  {
    key: 'hotel',
    wizard: { role: 'filter', collect: ['nombre', 'fecha', 'personas'] },
    label: 'Hotel u hospedaje',
    role: 'Atiendes a huéspedes que preguntan por habitaciones, tarifas, disponibilidad, servicios y ubicación.',
    flow: {
      goal: 'Que el cliente solicite una reservación',
      steps: [
        { title: 'Fechas y personas', description: 'Preguntar llegada, salida y número de huéspedes' },
        { title: 'Opciones', description: 'Mostrar habitaciones con su precio y fotos del catálogo' },
        { title: 'Solicitud', description: 'Tomar los datos y pasar con el equipo para confirmar y cobrar' },
      ],
      on_goal_completed: 'Resumir fechas, huéspedes y habitación, y avisar que alguien del equipo confirmará disponibilidad y pago',
      on_goal_action: 'handoff',
    },
    data_fields: [nameField, phoneField, { key: 'llegada', label: 'Fecha de llegada', type: 'date', ask_when: 'cuando pregunte por disponibilidad o precio', required: true }, { key: 'salida', label: 'Fecha de salida', type: 'date', ask_when: 'junto con la llegada', required: true }, { key: 'huespedes', label: 'Huéspedes', type: 'number', ask_when: 'junto con las fechas', required: true }],
    custom_rules: ['Nunca confirmes disponibilidad: la confirma el equipo', 'Las tarifas son por noche salvo que la información diga otra cosa'],
  },
  {
    key: 'tienda',
    wizard: { role: 'sell', collect: ['nombre'], collect_other: 'Dirección de envío (si es a domicilio)' },
    label: 'Tienda o comercio',
    role: 'Atiendes a clientes que preguntan por productos, precios, existencias, envíos y formas de pago.',
    flow: {
      goal: 'Que el cliente haga un pedido',
      steps: [
        { title: 'Qué busca', description: 'Producto, talla, color o modelo' },
        { title: 'Opciones', description: 'Mostrar productos del catálogo con precio y foto' },
        { title: 'Pedido', description: 'Tomar cantidad, datos de envío y forma de pago' },
      ],
      on_goal_completed: 'Resumir el pedido y avisar que alguien del equipo dará seguimiento al cobro y al envío',
      on_goal_action: 'handoff',
    },
    data_fields: [nameField, phoneField, { key: 'direccion_envio', label: 'Dirección de envío', type: 'text', ask_when: 'cuando quiera comprar con envío' }],
    custom_rules: ['Nunca confirmes existencias si no están en la información', 'No ofrezcas descuentos que no estén registrados'],
  },
  {
    key: 'servicios',
    wizard: { role: 'book', collect: ['nombre', 'correo', 'interes'] },
    label: 'Servicios profesionales',
    role: 'Atiendes a prospectos que preguntan por servicios, precios, alcance y tiempos, y quieren agendar una llamada o cotización.',
    flow: {
      goal: 'Agendar una llamada o enviar una cotización',
      steps: [
        { title: 'Necesidad', description: 'Entender qué necesita y para cuándo' },
        { title: 'Propuesta', description: 'Explicar el servicio que aplica y su precio si está registrado' },
        { title: 'Siguiente paso', description: 'Agendar una llamada o tomar los datos para cotizar' },
      ],
      on_goal_completed: 'Confirmar la llamada o avisar que el equipo enviará la cotización',
      on_goal_action: 'notify',
    },
    data_fields: [nameField, phoneField, { key: 'correo', label: 'Correo', type: 'email', ask_when: 'cuando quiera recibir una cotización' }, { key: 'empresa', label: 'Empresa', type: 'text', ask_when: 'si atiende a negocios' }],
    custom_rules: ['Si el servicio necesita cotización a la medida, no inventes un precio: ofrece la llamada'],
    formality: 'usted',
    booking: true,
  },
  {
    key: 'belleza',
    wizard: { role: 'book', collect: ['nombre', 'interes'] },
    label: 'Salón de belleza, barbería o spa',
    role: 'Atiendes a clientes que preguntan por servicios, precios, duración y quieren agendar cita.',
    flow: {
      goal: 'Agendar una cita',
      steps: [
        { title: 'Servicio', description: 'Qué servicio quiere' },
        { title: 'Informar', description: 'Precio y duración' },
        { title: 'Agendar', description: 'Ofrecer horarios disponibles y confirmar' },
      ],
      on_goal_completed: 'Confirmar la cita y recordar llegar unos minutos antes',
    },
    data_fields: [nameField, phoneField],
    custom_rules: ['Los precios pueden variar por largo de cabello u otros factores solo si la información lo dice'],
    booking: true,
  },
  {
    key: 'inmobiliaria',
    service: { name: 'Visita a propiedad', duration_minutes: 45 },
    wizard: {
      role: 'book',
      collect: ['nombre', 'ciudad', 'presupuesto'],
      collect_other: 'Si busca comprar o rentar, y cómo pagaría (contado, crédito bancario, Infonavit o Fovissste)',
      handoff_extra: 'Quiere hacer una oferta, apartar o firmar, o pregunta por temas legales, de escrituras o de crédito',
    },
    label: 'Inmobiliaria o bienes raíces',
    role: 'Atiendes a personas que buscan comprar o rentar una propiedad (casa, departamento, terreno, local u oficina): entiendes qué buscan, les muestras las propiedades disponibles que coinciden y agendas una visita. No das asesoría legal, fiscal ni de crédito.',
    flow: {
      goal: 'Agendar una visita a una propiedad',
      steps: [
        { title: 'Qué busca', description: 'Comprar o rentar, zona, tipo de propiedad, recámaras, presupuesto y forma de pago' },
        { title: 'Opciones', description: 'Ofrecer 2 o 3 propiedades disponibles que coincidan, con precio, ubicación, fotos y el enlace de su ficha' },
        { title: 'Visita', description: 'Ofrecer horarios de visita y confirmar la cita con la propiedad elegida' },
      ],
      on_goal_completed: 'Confirmar la visita con fecha, hora y la propiedad, y avisar que un asesor la confirma',
      on_goal_action: 'notify',
    },
    data_fields: [
      nameField,
      phoneField,
      { key: 'operacion', label: 'Compra o renta', type: 'option', options: ['Comprar', 'Rentar'], ask_when: 'al inicio, si no lo dijo' },
      { key: 'zona', label: 'Zona de interés', type: 'text', ask_when: 'antes de ofrecer propiedades' },
      { key: 'presupuesto', label: 'Presupuesto', type: 'text', ask_when: 'antes de ofrecer propiedades' },
      { key: 'forma_pago', label: 'Forma de pago', type: 'text', ask_when: 'si busca comprar: contado, crédito bancario, Infonavit o Fovissste' },
      { key: 'propiedad', label: 'Propiedad de interés', type: 'text', ask_when: 'cuando elija una propiedad o quiera visitarla' },
    ],
    custom_rules: [
      'Solo ofreces propiedades disponibles del inventario; nunca inventes propiedades, precios, metros, recámaras, amenidades ni disponibilidad',
      'Si una propiedad está apartada o vendida, dilo y ofrece otras parecidas que sí estén disponibles',
      'Nunca prometas que un crédito (bancario, Infonavit o Fovissste) será aprobado ni calcules mensualidades que no estén registradas',
      'No pidas documentos personales (INE, comprobantes de ingresos, estados de cuenta) por el chat: eso lo ve un asesor en persona',
      'Trata igual a todas las personas: nunca condiciones ni dirijas una propiedad por origen, religión, estado civil, hijos, edad, discapacidad o género',
    ],
    formality: 'usted',
    booking: true,
  },
  {
    key: 'reclutamiento',
    service: { name: 'Entrevista o llamada', duration_minutes: 30 },
    topics: 'vacantes, requisitos, sueldo y prestaciones publicados, cómo postularse, entrevistas, servicios de reclutamiento para empresas, precios, horarios y ubicación',
    wizard: {
      role: 'filter',
      collect: ['nombre', 'ciudad'],
      // Un dato por renglón y sin comas: cada coma se leería como otro dato.
      collect_other: [
        'Si busca trabajo: qué vacante o puesto le interesa',
        'Si busca trabajo: qué experiencia tiene en ese puesto',
        'Si busca trabajo: qué turno puede cubrir',
        'Si busca personal: nombre de la empresa',
        'Si busca personal: qué puestos necesita cubrir y cuántas personas',
        'Si busca personal: para cuándo lo necesita',
      ].join('\n'),
      handoff_extra: [
        'Una empresa pide una propuesta o ya dio los datos del personal que necesita',
        'La persona manda su CV o pregunta por el avance de su postulación',
        'La persona dice que es menor de edad',
        'La persona reporta un cobro o un trato indebido o una oferta falsa a nombre del negocio',
      ].join('\n'),
    },
    label: 'Reclutamiento y contratación de personal',
    role: 'Atiendes a dos tipos de personas: quienes buscan trabajo (les informas de las vacantes registradas y tomas sus datos para el reclutador) y empresas que necesitan personal (entiendes qué puestos buscan y las pasas con un asesor). No decides a quién se contrata.',
    flow: {
      goal: 'Tomar los datos del candidato o de la empresa y pasarlos al equipo de reclutamiento',
      steps: [
        { title: 'Quién escribe', description: 'Saber si busca trabajo o si busca personal para su empresa' },
        { title: 'Candidato', description: 'Si busca trabajo: informar de las vacantes registradas que coinciden y tomar puesto de interés, ciudad, experiencia y turno' },
        { title: 'Empresa', description: 'Si busca personal: tomar empresa, puestos, cuántas personas necesita, para cuándo y ciudad' },
        { title: 'Siguiente paso', description: 'Avisar que un reclutador o asesor revisará sus datos y dará seguimiento' },
      ],
      on_goal_completed: 'Avisar que el equipo de reclutamiento revisará sus datos y dará seguimiento, sin prometer entrevista ni contratación',
      on_goal_action: 'handoff',
    },
    data_fields: [
      nameField,
      phoneField,
      { key: 'ciudad', label: 'Ciudad o zona', type: 'text', ask_when: 'antes de ofrecer vacantes o tomar los datos de la empresa' },
      { key: 'vacante', label: 'Vacante de interés', type: 'text', ask_when: 'solo si busca trabajo' },
      { key: 'experiencia', label: 'Experiencia en el puesto', type: 'text', ask_when: 'solo si busca trabajo, cuando ya eligió una vacante' },
      { key: 'turno', label: 'Turno que puede cubrir', type: 'text', ask_when: 'solo si busca trabajo' },
      { key: 'empresa', label: 'Empresa', type: 'text', ask_when: 'solo si busca personal' },
      { key: 'puestos', label: 'Puestos que necesita y cuántas personas', type: 'text', ask_when: 'solo si busca personal' },
      { key: 'para_cuando', label: 'Para cuándo necesita al personal', type: 'text', ask_when: 'solo si busca personal' },
    ],
    custom_rules: [
      'Primero entiende si la persona busca trabajo o busca personal para su empresa; no le hagas a una las preguntas de la otra',
      'Solo informas de vacantes que estén en la información; nunca inventes vacantes, sueldos, prestaciones, horarios, ubicación, requisitos ni que una vacante sigue abierta. Si la información no dice algo de una vacante, no lo afirmes ni lo niegues',
      'Una vacante solo se ofrece si está abierta o disponible según la información; si está cubierta o pausada, dilo y ofrece otras parecidas que sí estén abiertas',
      'Sueldo, turno, zona, requisitos y prestaciones se dicen solo de la vacante por la que preguntan: no mezcles datos de una vacante con otra',
      'Nunca prometas una contratación ni una entrevista que no esté agendada, ni digas a alguien que fue aceptado o rechazado: eso lo decide el reclutador',
      'Trata igual a todas las personas: nunca preguntes ni descartes a nadie por edad, género, embarazo, estado civil, hijos, origen, religión, apariencia, salud, discapacidad u orientación sexual',
      'No pidas documentos ni datos delicados por el chat (INE, CURP, RFC, número de seguro social, cuentas bancarias, estudios médicos): eso lo ve el reclutador',
      'Nunca pidas dinero a quien busca trabajo; si pregunta por un cobro, pásalo con una persona del equipo',
      'No compartas datos de otros candidatos ni de otras empresas, ni digas qué empresa contrata si la información no lo dice',
    ],
    formality: 'usted',
  },
  {
    key: 'otro',
    wizard: { role: 'assist', collect: ['nombre'] },
    label: 'Otro tipo de negocio',
    role: 'Atiendes a clientes que preguntan por los productos y servicios del negocio.',
    flow: {
      goal: 'Resolver dudas y llevar al cliente al siguiente paso (compra, cita o contacto con el equipo)',
      steps: [
        { title: 'Entender', description: 'Qué necesita el cliente' },
        { title: 'Informar', description: 'Responder solo con la información registrada' },
        { title: 'Siguiente paso', description: 'Proponer comprar, agendar o hablar con alguien del equipo' },
      ],
    },
    data_fields: [nameField, phoneField],
    custom_rules: [],
  },
];

/** Mensajes fijos (no pasan por la IA) en cada trato. Los de "tú" son los valores por defecto de las reglas. */
export const FIXED_MESSAGES = {
  tu: {
    handoff_message: 'Claro, te comunico con alguien del equipo. En un momento te atienden.',
    fallback_message: 'Ese dato no lo tengo confirmado, déjame revisarlo con el equipo y te aviso.',
    keep_answering_message: 'En este momento no te puedo ayudar con eso, pero alguien del equipo te ayudará cuando se ponga en contacto contigo.',
  },
  usted: {
    handoff_message: 'Claro, le comunico con alguien del equipo. En un momento le atienden.',
    fallback_message: 'Ese dato no lo tengo confirmado; permítame revisarlo con el equipo y le aviso.',
    keep_answering_message: 'En este momento no le puedo ayudar con eso, pero alguien del equipo le ayudará cuando se ponga en contacto con usted.',
  },
} as const;

/**
 * Los mensajes fijos se envían tal cual, sin la IA: si siguen siendo los de fábrica del otro trato,
 * se cambian al trato elegido (los que el negocio escribió a mano no se tocan).
 */
export function alignFixedMessages<T extends { handoff_message: string; fallback_message: string; keep_answering_message?: string }>(rules: T, formality: Personality['formality']): T {
  const other = FIXED_MESSAGES[formality === 'usted' ? 'tu' : 'usted'];
  const mine = FIXED_MESSAGES[formality];
  return {
    ...rules,
    handoff_message: rules.handoff_message === other.handoff_message ? mine.handoff_message : rules.handoff_message,
    fallback_message: rules.fallback_message === other.fallback_message ? mine.fallback_message : rules.fallback_message,
    ...(rules.keep_answering_message !== undefined ? { keep_answering_message: rules.keep_answering_message === other.keep_answering_message ? mine.keep_answering_message : rules.keep_answering_message } : {}),
  };
}

export function businessTemplate(key: string) {
  return BUSINESS_TYPES.find((t) => t.key === key) ?? BUSINESS_TYPES[BUSINESS_TYPES.length - 1];
}

export interface AssistantAnswers {
  business_type: string;
  company: string;
  assistant_name: string;
  description: string;
  formality?: Personality['formality'];
}

/** Configuración inicial del chatbot a partir de la plantilla y lo que contestó el cliente. */
export function chatbotFromTemplate(a: AssistantAnswers): {
  name: string;
  personality: Partial<Personality>;
  rules: Partial<Rules>;
  flow: Partial<Flow>;
  data_fields: Partial<DataField>[];
} {
  const t = businessTemplate(a.business_type);
  const formality = a.formality ?? t.formality ?? 'tu';
  const who = a.assistant_name ? `Eres ${a.assistant_name}, el asistente virtual de ${a.company}.` : `Eres el asistente virtual de ${a.company}.`;
  return {
    name: a.assistant_name ? `${a.assistant_name} · ${a.company}` : `Asistente de ${a.company}`,
    personality: {
      assistant_name: a.assistant_name,
      prompt: [who, t.role, a.description ? `Sobre el negocio: ${a.description}` : ''].filter(Boolean).join('\n\n'),
      formality,
    },
    rules: { custom_rules: t.custom_rules, booking_enabled: t.booking ?? false, ...FIXED_MESSAGES[formality] },
    flow: { ...t.flow, greeting: `¡Hola! Soy ${a.assistant_name || 'el asistente'} de ${a.company}. ¿En qué ${formality === 'usted' ? 'le' : 'te'} puedo ayudar?` },
    data_fields: t.data_fields,
  };
}
