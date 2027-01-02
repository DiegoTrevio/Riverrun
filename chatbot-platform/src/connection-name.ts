/**
 * El panel habla de «conexión»: nunca nombra al proveedor que une a Riverrun con las redes sociales. Los textos propios
 * ya no lo dicen; esto limpia los que llegan de fuera (errores del proveedor) y los guardados antes de ese cambio.
 */
const SERVICE = 'el servicio de conexión';

export function hideProvider(text: string): string {
  if (!/zernio/i.test(text)) return text;
  return text
    .replace(/(^|[\s(«"])Zernio: /g, '$1Conexión: ')
    .replace(/(?:https?:\/\/)?(?:[\w-]+\.)*zernio\.com(?:\/[^\s),»"]*)?/gi, SERVICE)
    .replace(/\bzernio\b/gi, SERVICE)
    .replace(/\b(de|a) el servicio de conexión/gi, (_, p: string) => `${p}l servicio de conexión`)
    .replace(/^el servicio/, 'El servicio');
}
