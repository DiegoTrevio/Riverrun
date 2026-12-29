/**
 * Montos que la respuesta calcula en una frase normal, sin escribir la operación: «con 20% de descuento la arrachera de
 * $340 te queda en $272», «el enganche es del 10%: $385,000 de $3,850,000», «una arrachera de $340 y dos cervezas de $60,
 * serían $460».
 *
 * Solo se acepta un monto que sale exacto de precios del negocio que la misma respuesta muestra, con un porcentaje que el
 * negocio maneja y la respuesta también dice, o con las cantidades que dijo el cliente. Así el cliente puede ver de dónde
 * sale. Un precio, un porcentaje o una cantidad que nadie dio no respaldan nada.
 */
export interface AmountSources {
  /** Precios del negocio que aparecen en la respuesta. */
  prices: number[];
  /** Porcentajes que dice la respuesta y que el negocio maneja. */
  percents: number[];
  /** Tasa de IVA del negocio, si la respuesta habla de IVA. */
  ivaRate: number | null;
  /** ¿La respuesta habla de un descuento? Solo entonces un porcentaje se resta. */
  discount: boolean;
  /** Cantidades que dijo el cliente y que la respuesta repite («dos cervezas»). */
  quantities: number[];
}

const MAX_PRICES = 6;
const MAX_QUANTITIES = 6;
const same = (a: number, b: number) => Math.abs(a - b) < 0.011;

/** ¿`amount` es la suma de todos los precios mostrados, cada uno una vez o por una cantidad que dijo el cliente? */
function isSum(amount: number, prices: number[], quantities: number[]): boolean {
  if (prices.length < 2 || prices.length > MAX_PRICES) return false;
  const reaches = (i: number, left: number): boolean => {
    if (i === prices.length) return same(left, 0);
    return left > 0 && quantities.some((q) => reaches(i + 1, left - prices[i] * q));
  };
  return reaches(0, amount);
}

/** Los montos de `amounts` que salen de las cuentas de arriba. */
export function derivedAmounts(amounts: number[], sources: AmountSources): Set<number> {
  const { percents, ivaRate, discount } = sources;
  const prices = [...new Set(sources.prices)];
  const quantities = [...new Set([1, ...sources.quantities])].slice(0, MAX_QUANTITIES);
  const found = new Set<number>(amounts.filter((a) => isSum(a, prices, quantities)));
  // El porcentaje también puede ir sobre la suma («$460 más IVA, $533.60»).
  const bases = [...prices, ...found];
  for (const amount of amounts) {
    const fits = bases.some((base) => percents.some((p) => same(amount, base * p / 100) || (discount && same(amount, base * (1 - p / 100))))
      || (ivaRate !== null && (same(amount, base * ivaRate) || same(amount, base * (1 + ivaRate)))));
    if (fits) found.add(amount);
  }
  return found;
}
