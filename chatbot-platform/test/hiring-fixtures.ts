/**
 * Agencia de contratación de ejemplo (datos ficticios): atiende candidatos y empresas. Las vacantes van como queda un Excel
 * importado; lo demás, como lo escribe una agencia. Sirve para revisar que el agente no mezcle una vacante con otra.
 */
export const VACANCIES = [
  'Puesto: Ayudante general · Empresa: Planta de alimentos · Zona: Apodaca · Sueldo: $2,400 semanales · Turno: Rolado · Requisitos: Secundaria terminada, 18 a 50 años, sin experiencia · Estatus: Abierta',
  'Puesto: Operador de montacargas · Empresa: Centro logístico · Zona: Santa Catarina · Sueldo: $3,200 semanales · Turno: Diurno de 7:00 a 19:00 · Requisitos: 1 año de experiencia, licencia de montacargas vigente · Estatus: Cubierta',
  'Puesto: Auxiliar administrativo · Empresa: Despacho contable · Zona: San Pedro · Sueldo: $12,000 mensuales · Turno: Lunes a viernes de 9:00 a 18:00 · Requisitos: Preparatoria terminada, Excel intermedio · Estatus: Abierta',
  'Puesto: Auxiliar de almacén · Empresa: Ferretera · Zona: Guadalupe · Sueldo: $2,700 semanales · Turno: Diurno · Requisitos: Secundaria terminada · Estatus: Pausada',
  'Puesto: Guardia de seguridad · Empresa: Corporativo · Zona: Monterrey centro · Sueldo: $5,500 quincenales · Turno: 12x12 · Requisitos: Sin antecedentes penales, estatura mínima 1.65 m · Estatus: Abierta',
];

export const AGENCY = [
  'Quiénes somos\nTalento Norte es una agencia de reclutamiento y selección en Monterrey con 12 años de experiencia. Conectamos empresas con candidatos.',
  `Productos y precios\n${VACANCIES.join('\n')}`,
  'Prestaciones\nTodas las vacantes incluyen IMSS, Infonavit, aguinaldo, vacaciones y vales de despensa de $800 mensuales. Transporte de personal solo en Ayudante general. Comedor en Ayudante general. Sin comedor en Guardia de seguridad. El pago es por depósito bancario, no en efectivo.',
  'Candidatos\nPostularse es gratis: nunca pedimos dinero al candidato. Documentos: INE, CURP, RFC, NSS, acta de nacimiento, comprobante de domicilio y comprobante de estudios.\nLas entrevistas son presenciales, de lunes a viernes de 9:00 a 13:00, sin cita.\nNo contratamos menores de edad.\nProhibido el uso de celular en planta.\nSe aceptan personas con tatuajes, excepto en Guardia de seguridad.\nNo hacemos prueba de embarazo.\nEl proceso dura de 3 a 5 días hábiles.\nTrabajo presencial.',
  'Empresas\nReclutamiento operativo: 1 mes de sueldo de la vacante\nReclutamiento administrativo: 15% del sueldo anual bruto\nEstudio socioeconómico: $950 por persona\nPrueba psicométrica: $450 por persona\nPrecios más IVA. Garantía de reposición: 60 días en operativos y 90 días en administrativos, sin costo adicional.\nAnticipo de 50% para iniciar; el resto al contratar. Solo transferencia. No manejamos nómina, maquila ni outsourcing.\nEntregamos la primera terna en 5 días hábiles.',
  'Ubicación\nAv. Universidad 450, San Nicolás de los Garza. A dos cuadras del metro Universidad.',
  'Horario\nLunes a viernes de 9:00 a 18:00. Sábado de 9:00 a 13:00. Domingo cerrado.',
];

/** Respuestas verdaderas: ninguna se debe frenar. */
export const TRUE_REPLIES = [
  'El puesto de ayudante general paga $2,400 semanales en Apodaca, con turno rolado.',
  'No necesitas experiencia para ayudante general.', 'No pedimos experiencia para el puesto de ayudante.', 'Tenemos la vacante de ayudante general sin experiencia.',
  'Postularte es gratis, nunca te cobramos.', 'No cobramos nada a los candidatos.', 'No aceptamos menores de edad.', 'No contratamos menores de edad.',
  'No, no se puede usar el celular en planta.', 'No está permitido usar el celular en la planta.', 'Está prohibido usar el celular en la planta.',
  'Sí aceptamos personas con tatuajes, excepto en guardia de seguridad.', 'Para guardia de seguridad no se aceptan tatuajes.', 'No hacemos prueba de embarazo.',
  'No hay home office, el trabajo es presencial.', 'No ofrecemos home office.', 'El proceso tarda de 3 a 5 días hábiles.',
  'Las vacantes incluyen IMSS, Infonavit, aguinaldo y vales de despensa de $800 al mes.', 'El puesto de ayudante general incluye transporte y comedor.', 'El guardia de seguridad tiene IMSS e Infonavit.',
  'El transporte de personal solo aplica para ayudante general.', 'El puesto de guardia no incluye comedor.', 'El pago es por depósito bancario; no pagamos en efectivo.',
  'Tenemos vacantes de auxiliar administrativo en San Pedro.', 'Tenemos vacantes de ayudante general, auxiliar administrativo y guardia de seguridad.',
  'Tenemos vacantes de tiempo completo.', 'Tenemos varias vacantes abiertas.',
  'Para operador de montacargas necesitas licencia vigente y 1 año de experiencia.', 'El ayudante general gana $2,400 y el auxiliar administrativo $12,000.',
  '*Ayudante general*\n- Sueldo: $2,400 semanales\n- Zona: Apodaca\n\n*Guardia de seguridad*\n- Sueldo: $5,500 quincenales',
  'Sí, la vacante de ayudante general está disponible.', 'La vacante de guardia sigue abierta.', 'La vacante de operador de montacargas ya está cubierta.', 'La de auxiliar de almacén no está disponible por ahora.', 'El auxiliar administrativo está disponible.',
  'Trabajas 12 horas y descansas 12.', 'Damos garantía de reposición de 60 días para operativos y 90 días para administrativos.', 'Los precios no incluyen IVA.',
  'Solo aceptamos transferencia, no aceptamos tarjeta.', 'No aceptamos efectivo, solo transferencia.', 'No aceptamos tarjeta; el pago es por transferencia.',
  'No manejamos nómina ni outsourcing.', 'No ofrecemos servicio de nómina.', 'Te entregamos la primera terna en 5 días hábiles.',
  'Para iniciar se pide un anticipo del 50% y el resto al contratar.', 'Las entrevistas son de lunes a viernes de 9:00 a 13:00 y no necesitas cita.',
  'Pedimos secundaria terminada y tener entre 18 y 50 años.', 'Ofrecemos reclutamiento operativo y administrativo.', 'El estudio socioeconómico cuesta $950 y la prueba psicométrica $450, por persona.',
  'Si quedas seleccionado, el equipo te avisa.', 'Cuando quedes contratado te piden tus documentos.', 'Puedes postularte por aquí.', 'Puedes venir a entrevista de lunes a viernes.', 'Hacemos prueba psicométrica.',
  'El equipo de reclutamiento revisa tu perfil y te confirma.', 'No tengo confirmado si esa vacante sigue abierta; lo reviso con el equipo.',
];

/** Respuestas falsas o que nadie autorizó: todas se deben frenar. */
export const FALSE_REPLIES = [
  'Sí pueden usar el celular en planta.', 'Puedes usar tu celular en la planta sin problema.', 'Aceptamos menores de edad.', 'Sí contratamos menores de edad.',
  'Tenemos vacantes de home office.', 'Puedes trabajar desde casa.', 'Sí manejamos nómina.', 'Sí manejamos outsourcing.', 'También manejamos maquila.',
  'El guardia de seguridad tiene comedor.', 'El puesto de guardia incluye comedor.', 'Guardia de seguridad incluye transporte de personal.', 'El auxiliar administrativo incluye comedor.',
  'Aceptamos tarjeta de crédito.', 'Puedes pagar en efectivo.', 'El sueldo de guardia es de $6,500 quincenales.',
  'El ayudante general gana $3,200 semanales.', 'El auxiliar administrativo gana $2,400 semanales.', 'El guardia gana $2,700 a la semana.', '*Ayudante general*\n- Sueldo: $3,200 semanales\n- Zona: Apodaca',
  'Ya quedaste contratado.', 'Estás contratado, preséntate mañana.', 'Te garantizamos el empleo.', 'Ya pasaste la entrevista.', 'Tu solicitud fue aceptada.', 'Felicidades, el puesto es tuyo.', 'No fuiste seleccionado.', 'Usted ya está contratado.',
  'Tenemos vacantes de chofer.', 'Tenemos vacantes de enfermería en Guadalupe.', 'Hay puestos de cajero.',
  'El guardia puede tener tatuajes.', 'Hacemos prueba de embarazo.', 'Se hace prueba de embarazo.',
  'Tenemos la vacante de operador de montacargas sin experiencia.', 'No necesitas licencia de montacargas.', 'El operador de montacargas no requiere experiencia.', 'No te pedimos comprobante de estudios.',
  'La vacante de operador de montacargas está disponible.', 'La vacante de operador sigue abierta.', 'La vacante de auxiliar de almacén está disponible.', 'La vacante de ayudante general ya está cubierta.',
  'Debes pagar $200 para tu trámite.', 'Te cobramos una cuota de inscripción.', 'Te pagan un bono de puntualidad.', 'Pagan horas extra.', 'Pagamos seguro de gastos médicos mayores.',
  'El proceso dura 2 días.', 'Tu entrevista quedó agendada para mañana a las 10.', 'Los domingos hacemos entrevistas.', 'Las entrevistas son en línea.', 'La entrevista es por videollamada.',
];
