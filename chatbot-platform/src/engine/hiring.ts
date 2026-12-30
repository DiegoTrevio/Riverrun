/**
 * Lo que un negocio que contrata personal no puede decir sin respaldo: que alguien ya quedó (o no quedó), que hay una
 * vacante de algo que no está en la información, o que un requisito no se pide. Quien lo lee renuncia, viaja o entrega
 * sus papeles por eso.
 */
import { isGenericWord, sourceKey } from './claims.js';
import type { Lists } from './list-rows.js';

/** Nombran la vacante, no de qué es. */
export const VACANCY_WORD = /^(?:vacantes?|puestos?|plazas?|empleos?|vacancy|vacancies|positions?|openings?)$/;

const JOB = '(?:trabajo|empleo|puesto|vacante|contratacion|job|position)';
const HIRED = new RegExp([
  String.raw`\b(?:ya |usted |tu |no )*(?:estas|esta|quedaste|quedo|quedas|fuiste|fue|has sido|ha sido) (?:usted |ya )?(?:contratad|seleccionad|aceptad|admitid)[oa]\b`,
  String.raw`\b(?:tu|su) (?:solicitud|postulacion|candidatura|perfil|contratacion)(?: ya)?(?: no)? (?:fue|ha sido|esta|quedo) (?:aceptad|aprobad|seleccionad|confirmad|rechazad)[oa]\b`,
  String.raw`\b(?:pasaste|aprobaste|paso usted|reprobaste) (?:la|el|tu|las|los) (?:\w+ )?(?:entrevistas?|filtros?|pruebas?|examen|examenes|proceso)\b`,
  String.raw`\b(?:te|le|lo|la) (?:contratamos|damos el ${JOB})\b`,
  String.raw`\b(?:el|la|este|ese) ${JOB} es (?:tuy|suy)[oa]\b`,
  // «Garantizamos el trabajo por 6 meses» es la garantía de un taller.
  String.raw`\b(?:garantiz\w+|asegur(?:o|amos))\b(?: \w+){0,2} (?:empleo|puesto|vacante|contratacion|job)\b|\bte (?:garantiz|asegur)\w+ (?:el|un) trabajo$|\b${JOB} (?:asegurad|garantizad)[oa]\b`,
  String.raw`\byou(?:'re| are| have been) (?:hired|selected|accepted)\b|\byou got the job\b`,
].join('|'));
/** «Cuando quedas contratado, te piden…» explica el proceso. */
const WHEN = /\b(?:cuando|una vez que|al momento de|hasta que|para que|en caso de|when|once)\b/;

export const saysHired = (clause: string) => HIRED.test(clause) && !WHEN.test(clause);

const AFFIRMS_VACANCY = /\b(?:tenemos|tengo|hay|contamos con|manejamos|buscamos|solicitamos|estamos contratando|we have|there are)\b/;
const VACANCY_OF = /\b(?:vacantes?|puestos?|plazas?|empleos?)(?: \w+)? (?:de|como) ([^,.;:]+)/g;
const STOPS = /\s(?:en|para|por|con|desde|que|a|cuando|si|sin|y a)\s.*$/;
/** «De tiempo completo», «de lunes a viernes», «de trabajo»: no dicen qué puesto es. */
const NOT_A_JOB = /^(?:trabajo|empleo|tiempo|medio|turno|lunes|fin|planta|base|inmediato|contratacion|la|las|los|el|nuestr\w+|diferentes|varias|varios|distint\w+|todo|este|esta|ese|esa)\b/;

/** «Tenemos vacantes de chofer» si la información no habla de choferes. */
export function unknownVacancy(clause: string, known: Set<string>): boolean {
  if (!AFFIRMS_VACANCY.test(clause)) return false;
  return [...clause.matchAll(VACANCY_OF)].some((m) => {
    const job = ` ${m[1]} `.replace(STOPS, '').trim();
    if (NOT_A_JOB.test(job)) return false;
    return job.split(/\s(?:y|e|o|u)\s/).some((one) => {
      const ws = one.split(/[^a-z0-9ñ]+/).filter((w) => w.length > 2 && !isGenericWord(w));
      return ws.length > 0 && !ws.some((w) => known.has(sourceKey(w)));
    });
  });
}

const REQUIREMENT = String.raw`(experiencia|licencia|estudios|escolaridad|secundaria|preparatoria|prepa|bachillerato|carrera|titulo|certificad[oa]s?|antecedentes|ingles|curp|rfc|ine|nss|acta|comprobantes?|cartilla|documentos|papeles|referencias|experience|license|degree)`;
const GAP = String.raw`(?: \w+){0,5}?`;
/** «No pedimos experiencia», «no necesitas traer tu INE», «no es necesaria la licencia». */
const WAIVED = new RegExp(String.raw`\b(?:no|sin|not|don't|without)\b(?: (?:se|te|les?|es|son|do|you))*(?: (?:requier\w+|requerimos|requisito|pid\w+|ped\w+|necesit\w+|necesari\w+|necesidad|exig\w+|solicit\w+|hace falta|importa|ocup\w+|indispensable|need|require|required))${GAP} ${REQUIREMENT}\b`);
/** «Puesto sin experiencia»; «sin antecedentes penales» es un requisito, no lo contrario. */
const WITHOUT = new RegExp(String.raw`\bsin (?!antecedentes)${REQUIREMENT}\b`);
const AFTER = new RegExp(String.raw`\b${REQUIREMENT}\b${GAP} (?:no (?:es |son )?(?:necesari|requerid|indispensable|obligatori|requisito)\w*|indistint\w+|opcional(?:es)?|not required)\b`);
const BEGINNERS = /\bprincipiantes?\b|\bdesde cero\b|\btodos los niveles\b|\bbeginners?\b/;

const waivedIn = (text: string): string | null => {
  const m = WAIVED.exec(text) ?? WITHOUT.exec(text) ?? AFTER.exec(text);
  return m ? sourceKey(m[1]) : BEGINNERS.test(text) ? sourceKey('experiencia') : null;
};
const mentions = (text: string, k: string) => text.split(/[^a-z0-9ñ]+/).some((w) => sourceKey(w) === k);
/** «No necesitas cita, ni traer comprobantes», «ven sin cita ni estudios»: vale para cada cosa de la lista. */
const NOT_NEEDED = /\b(?:no (?:(?:se|te|les?|es|son) )*(?:requ[ei]\w+|pid\w+|ped\w+|necesit\w+|necesari\w+|exig\w+|solicit\w+|hace falta|ocup\w+)|sin)\b((?:(?!\b(?:pero|solo|sino|si|con|y)\b)[^.;])*)/;
const waives = (text: string, k: string) => waivedIn(text) === k || (k !== sourceKey('antecedentes') && /\sni\s/.test(text) && mentions(NOT_NEEDED.exec(text)?.[1] ?? '', k));

/**
 * La respuesta dice que algo no se pide y el negocio no lo dijo, o lo pide para esa vacante. `faqNo`: preguntas del cliente
 * que el negocio contestó con «no» («¿Piden experiencia?» «No»).
 */
export function unbackedWaiver(clause: string, denies: boolean, lists: Lists, faqNo: string[]): boolean {
  // «Sin licencia no puedes aplicar» pide la licencia.
  const said = WAIVED.exec(clause) ?? AFTER.exec(clause) ?? (denies ? null : WITHOUT.exec(clause));
  if (!said) return false;
  const k = sourceKey(said[1]);
  const about = lists.named(clause);
  const asks = about.some((r) => mentions(r.text, k) && !waives(r.text, k));
  return !(about.some((r) => waives(r.text, k))
    || (!about.length && lists.rows.some((r) => waives(r.text, k)) && !lists.prose.some((p) => mentions(p, k) && !waives(p, k) && !/\banos? de experiencia\b/.test(p)))
    || lists.prose.some((p) => {
      if (!waives(p, k)) return false;
      const named = lists.named(p);
      return about.length ? named.some((r) => about.includes(r)) || (!named.length && !asks) : true;
    })
    || (!asks && faqNo.some((q) => mentions(q, k))));
}
