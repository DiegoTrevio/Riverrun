/**
 * Qué módulos que dependen del servidor (Anuncios por Zernio; Contenido y Publicidad por el motor creativo) se muestran
 * en el menú y qué le dice el panel a cada quien cuando aún no están listos. Sin DOM, para probarlo con node:test.
 *
 * Quien tiene la cuenta maestra ve los tres siempre: es quien los activa, así que cada pantalla le dice el paso exacto
 * que falta. Los demás administradores solo los ven cuando el servidor ya los ofrece.
 */

export const ZERNIO_STEP = 'Pega la llave de Zernio en Ajustes → Sistema → Redes sociales y pulsa «Guardar y probar».';
export const MOTOR_STEP = 'En la consola del servidor, dentro de la carpeta de Riverrun, corre ./riverrun motor activar (pide las llaves de Higgsfield).';

/** Entradas del menú: `{ anuncios, contenido, publicidad }` en true si se muestran. */
export function setupMenu(meta, { admin, superadmin }) {
  const ads = !!admin && (!!meta?.zernio_enabled || !!superadmin);
  const creative = !!admin && (!!meta?.creative_enabled || !!superadmin);
  return { anuncios: ads, contenido: creative, publicidad: creative };
}

/** Aviso de Anuncios cuando Zernio no está configurado; null si ya lo está. */
export function adsSetupNotice(meta, { superadmin }) {
  if (meta?.zernio_enabled) return null;
  return superadmin
    ? `Anuncios todavía no está activo en esta instalación. ${ZERNIO_STEP}`
    : 'Los anuncios no están activados en esta instalación. Pide al administrador que configure Zernio.';
}

/**
 * Estado de Contenido y Publicidad para el perfil abierto:
 * - `motor`: el servidor no tiene el motor creativo (aviso con el comando si es la cuenta maestra);
 * - `addon`: el perfil no lo tiene encendido (la cuenta maestra puede encenderlo ahí mismo);
 * - `ready`: listo para usar.
 */
export function creativeSetup(meta, addon, { superadmin }) {
  if (!meta?.creative_enabled) {
    return { state: 'motor', notice: superadmin
      ? `Contenido y Publicidad todavía no están activos en esta instalación. ${MOTOR_STEP}`
      : 'El servicio de fotos y videos no está activado en esta instalación. Pide al administrador de la plataforma que lo configure.' };
  }
  if (!addon?.enabled) {
    return { state: 'addon', canEnable: !!superadmin, notice: superadmin
      ? 'Este perfil todavía no tiene Contenido y Publicidad. Actívalo aquí y ponle un tope de gasto al mes.'
      : 'Este perfil todavía no tiene Contenido y Publicidad. Pide al administrador de la plataforma que lo active y le ponga un tope de gasto.' };
  }
  return { state: 'ready' };
}

export const PROFILE_STEP = 'Abre un perfil de negocio (arriba, en «Cuenta maestra») para ver y activar esto en ese negocio.';

/** La cuenta maestra en «Todos los perfiles»: estas pantallas son de un negocio, así que primero hay que abrir uno. */
export const needsProfile = ({ superadmin, hasProfile }) => !!superadmin && !hasProfile;
