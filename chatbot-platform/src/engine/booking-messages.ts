/**
 * Lo que el sistema le escribe al cliente al agendar, sin la IA: el horario que no existe o se acaba de ocupar y el enlace
 * o la persona de una llamada. Sale en el idioma y el trato del asistente (voiceOf), como el resto de sus respuestas.
 */
import type { AgendaContext } from '../automation/agenda.js';
import { localDate, localTime } from '../automation/time.js';
import type { Voice } from '../locale.js';

const OFFERED_SLOTS = 3;

/** «a, b o c». En inglés, con punto y coma: sus fechas ya llevan coma («Tuesday, November 17 at 9:30 AM»). */
function joinOptions(list: string[], v: Voice): string {
  const last = list[list.length - 1];
  if (list.length < 2) return last ?? '';
  const first = list.slice(0, -1);
  if (v !== 'en') return `${first.join(', ')} o ${last}`;
  return list.length === 2 ? `${first[0]} or ${last}` : `${first.join('; ')}; or ${last}`;
}

/** La clave ya trae la hora local del negocio («2026-11-17T09:30»): se lee como UTC para no moverla de zona. */
function slotText(slot: { key: string; label: string }, v: Voice): string {
  if (v !== 'en') return slot.label;
  const at = new Date(`${slot.key}:00Z`);
  return `${localDate(at, 'UTC', 'en')} at ${localTime(at, 'UTC', 'en')}`;
}

/** Respuesta segura cuando la IA propone un horario inexistente: horarios reales de la agenda. */
export function slotFallback(agenda: AgendaContext | null, v: Voice): string {
  const svc = agenda?.services.find((s) => (agenda.slots[s.id] ?? []).length);
  if (!agenda || !svc) {
    return {
      en: "I don't have any times available right now. Let me check with the team and I'll get back to you.",
      usted: 'Por ahora no tengo horarios disponibles; permítame revisarlo con el equipo y le aviso.',
      tu: 'Por ahora no tengo horarios disponibles; déjame revisarlo con el equipo y te aviso.',
    }[v];
  }
  const options = joinOptions(agenda.slots[svc.id].slice(0, OFFERED_SLOTS).map((x) => slotText(x, v)), v);
  return {
    en: `That time isn't available. For ${svc.name}, I can offer you ${options}. Which one works for you?`,
    usted: `Ese horario no lo tengo disponible. Para ${svc.name} le puedo ofrecer ${options}. ¿Cuál le acomoda?`,
    tu: `Ese horario no lo tengo disponible. Para ${svc.name} te puedo ofrecer ${options}. ¿Cuál te acomoda?`,
  }[v];
}

/** El horario elegido se ocupó antes de agendarlo. `alternatives` ya viene en el idioma del cliente (Agenda.book). */
export function slotTakenMessage(alternatives: string[], v: Voice): string {
  if (!alternatives.length) {
    return {
      en: 'Sorry, that time was just taken. Can I offer you another day?',
      usted: 'Uy, ese horario se acaba de ocupar. ¿Le puedo ofrecer otro día?',
      tu: 'Uy, ese horario se acaba de ocupar. ¿Te puedo ofrecer otro día?',
    }[v];
  }
  const options = joinOptions(alternatives, v);
  return {
    en: `Sorry, that time was just taken. I can offer you ${options}. Which one works for you?`,
    usted: `Uy, ese horario se acaba de ocupar. Le puedo ofrecer ${options}. ¿Cuál le acomoda?`,
    tu: `Uy, ese horario se acaba de ocupar. Te puedo ofrecer ${options}. ¿Cuál te acomoda?`,
  }[v];
}

/** Llamadas: con quién y, si es videollamada, el enlace (la IA no lo conoce al escribir). Vacío si no hay nada que decir. */
export function callDetailsMessage(a: { kind: string; meeting_url?: string | null; assigned_user_name?: string | null }, v: Voice): string {
  const person = a.assigned_user_name;
  if (a.meeting_url) {
    return v === 'en'
      ? `📹 Here is the link for your video call${person ? ` with ${person}` : ''}: ${a.meeting_url}`
      : `📹 Este es el enlace para la videollamada${person ? ` con ${person}` : ''}: ${a.meeting_url}`;
  }
  if (a.kind !== 'call' || !person) return '';
  return {
    en: `📞 ${person} will call you at that time.`,
    usted: `📞 Le llamará ${person} a esa hora.`,
    tu: `📞 Te llamará ${person} a esa hora.`,
  }[v];
}
