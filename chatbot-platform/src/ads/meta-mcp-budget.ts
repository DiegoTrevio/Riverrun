/**
 * Tope diario de la instalación (Sistema › Publicar anuncios) para lo que se hace por Meta Ads MCP. Meta recibe los
 * presupuestos en la unidad mínima de la moneda de la cuenta (centavos: 15000 = $150.00 MXN; en yenes o pesos chilenos,
 * enteros). Ante la duda se toma la lectura más cara, para que un monto mal entendido no pase el tope.
 */

/** Monedas que Meta maneja sin centavos. */
export const ZERO_DECIMAL_CURRENCIES = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'HUF', 'IDR', 'ISK', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'TWD', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);

/** Cuántas unidades mínimas tiene uno de la moneda; sin conocer la moneda, 1 (la lectura más cara). */
const minorUnits = (currency: string) => (!currency || ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 1 : 100);

const MAX_DEPTH = 6;
const MAX_JSON = 20_000;
const DAY_MS = 86400_000;
const KIND: Record<string, 'daily' | 'lifetime'> = {
  daily_budget: 'daily', daily_budget_amount: 'daily', budget: 'daily', budget_amount: 'daily',
  lifetime_budget: 'lifetime', lifetime_budget_amount: 'lifetime', total_budget: 'lifetime',
};

export interface RequestedBudget {
  /** El dato tal como se manda («daily_budget»). */
  key: string;
  type: 'daily' | 'lifetime';
  /** Lo que gastaría al día, en la moneda de la cuenta. Infinity: se mandó un presupuesto que no se entiende. */
  perDay: number;
}

/** `dailyBudget`, `Daily-Budget` y `daily_budget` son el mismo dato. */
const plainKey = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();
/** Datos dentro de un presupuesto que son números pero no dinero (horarios, ids). */
const NOT_MONEY = /time|date|day|hour|(?:^|_)ids?$/;
/** Algo que cambia el gasto dentro de un texto o de un nivel que ya no se revisa: no se deja pasar a ciegas. */
export const SPEND_WORDS = /budget|spend_cap|bid_|status/i;

/** Una lista de {name: 'daily_budget', value: 5000} dice lo mismo que {daily_budget: 5000}. */
export function withPairs(o: Record<string, unknown>): Record<string, unknown> {
  const name = o.name ?? o.key ?? o.field ?? o.property;
  return typeof name === 'string' && 'value' in o ? { ...o, [name]: o.value } : o;
}

/** Lee un texto que contiene JSON: su valor, `undefined` si es texto normal, o 'unreadable' si habla de gasto y no se puede leer. */
export function embeddedJson(text: string, depth: number): { value: unknown } | 'unreadable' | undefined {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return undefined;
  if (t.length <= MAX_JSON && depth <= MAX_DEPTH) {
    try { return { value: JSON.parse(t) }; } catch { /* abajo: ¿es texto normal o algo que no se entiende? */ }
  }
  return SPEND_WORDS.test(t) ? 'unreadable' : undefined;
}

/** Meta acepta fecha ISO o segundos desde 1970 (también se entienden milisegundos). */
function timeOf(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || String(v).trim() === '') return Date.parse(String(v ?? ''));
  return n > 1e11 ? n : n * 1000;
}
const START_KEYS = ['start_time', 'start_date'];
const END_KEYS = ['end_time', 'end_date', 'stop_time'];
const MAX_DAYS = 366;

/** Días que dura (de los datos hermanos); sin fechas válidas, 1: todo podría gastarse el mismo día. Si hay varias fechas, el plazo más corto. */
export function durationDays(o: Record<string, unknown>): number {
  const all = (keys: string[]) => Object.entries(o).filter(([k]) => keys.includes(plainKey(k))).map(([, v]) => timeOf(v)).filter(Number.isFinite);
  const ends = all(END_KEYS);
  if (!ends.length) return 1;
  const days = (Math.min(...ends) - Math.max(Date.now(), ...all(START_KEYS))) / DAY_MS;
  return days > 1 && days <= MAX_DAYS ? Math.floor(days) : 1;
}

/** Los datos que mueven las fechas de una campaña (acortar un presupuesto total sube lo que gasta al día). */
export function scheduleOf(args: unknown): Record<string, unknown> | null {
  const found: Record<string, unknown> = {};
  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const json = embeddedJson(value, depth);
      if (json && json !== 'unreadable') visit(json.value, depth + 1);
      return;
    }
    if (Array.isArray(value)) { for (const v of value) visit(v, depth + 1); return; }
    if (typeof value !== 'object') return;
    for (const [k, v] of Object.entries(withPairs(value as Record<string, unknown>))) {
      if ([...START_KEYS, ...END_KEYS].includes(plainKey(k)) && v !== null && v !== undefined && typeof v !== 'object') found[plainKey(k)] = v;
      else visit(v, depth + 1);
    }
  };
  visit(args, 0);
  return Object.keys(found).length ? found : null;
}

/** Presupuestos que trae una llamada, a cualquier profundidad (también dentro de JSON escrito como texto). */
export function requestedBudgets(args: unknown, currency: string): RequestedBudget[] {
  const out: RequestedBudget[] = [];
  const add = (key: string, type: RequestedBudget['type'], v: unknown, siblings: Record<string, unknown>) => {
    const raw = String(v).trim();
    const n = Number(raw);
    // Con decimales no pueden ser centavos: ya viene en la moneda de la cuenta.
    const amount = /^\d+$/.test(raw) ? n / minorUnits(currency) : n;
    out.push({ key, type, perDay: !Number.isFinite(amount) || amount < 0 ? Infinity : type === 'lifetime' ? amount / durationDays(siblings) : amount });
  };
  // `inBudget`: dentro de un dato de presupuesto («budget: {amount: 5000}»), donde cualquier cifra es dinero.
  const visit = (value: unknown, depth: number, inBudget: boolean): void => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      const json = embeddedJson(value, depth);
      if (json === 'unreadable') out.push({ key: 'datos', type: 'daily', perDay: Infinity });
      else if (json) visit(json.value, depth + 1, inBudget);
      return;
    }
    if (typeof value === 'number') { if (inBudget) add('budget', 'daily', value, {}); return; }
    if (typeof value !== 'object') return;
    if (depth > MAX_DEPTH) {
      if (inBudget || SPEND_WORDS.test(JSON.stringify(value))) out.push({ key: 'datos', type: 'daily', perDay: Infinity });
      return;
    }
    if (Array.isArray(value)) { for (const v of value) visit(v, depth + 1, inBudget); return; }
    const o = withPairs(value as Record<string, unknown>);
    // Un aumento en porcentaje no dice cuánto se gastaría.
    const relative = Object.entries(o).some(([k, v]) => plainKey(k) === 'budget_value_type' && String(v).toUpperCase() !== 'ABSOLUTE');
    for (const [k, v] of Object.entries(o)) {
      const key = plainKey(k);
      const budgetKey = key.includes('budget');
      const money = (budgetKey || inBudget) && !NOT_MONEY.test(key);
      const text = typeof v === 'string' ? v.trim() : '';
      const isAmount = typeof v === 'number' || (text !== '' && !/^[[{]/.test(text));
      if (KIND[key] && isAmount) add(k, KIND[key], v, o);
      else if (money && key === 'budget_value' && relative) out.push({ key: k, type: 'daily', perDay: Infinity });
      // Un presupuesto con otro nombre: se cuenta como diario, la lectura más cara. Sin cifras («budget_type») no es un monto.
      else if (money && (typeof v === 'number' || (isAmount && /^\D{0,4}\d[\d.,]*\D{0,4}$/.test(text)))) add(k, 'daily', v, o);
      else visit(v, depth + 1, (inBudget || budgetKey) && !NOT_MONEY.test(key));
    }
  };
  visit(args, 0, false);
  return out;
}

const nf = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 2 });
export const budgetText = (amount: number, currency: string) => (Number.isFinite(amount) ? `$${nf.format(amount)}${currency ? ` ${currency}` : ''}` : 'un monto que no se entiende');

/** El motivo por el que un presupuesto pasa el tope, o null si está dentro. */
export function overCapReason(budgets: RequestedBudget[], cap: number, currency: string): string | null {
  const worst = budgets.reduce<RequestedBudget | null>((a, b) => (!a || b.perDay > a.perDay ? b : a), null);
  if (!worst || worst.perDay <= cap) return null;
  const amount = budgetText(worst.perDay, currency);
  const hint = !currency
    ? ' No se conoce la moneda de la cuenta: indica la cuenta publicitaria o vuelve a conectar Meta Ads MCP.'
    : worst.type === 'lifetime' ? ' Es un presupuesto total: usa uno diario, o ponle fecha de inicio y de fin para repartirlo por día.' : '';
  return `El presupuesto (hasta ${amount} al día) pasa el tope diario de esta instalación (${budgetText(cap, currency)}).${hint} Baja el presupuesto o pide al superadministrador que suba el tope en Sistema › Publicar anuncios.`;
}
