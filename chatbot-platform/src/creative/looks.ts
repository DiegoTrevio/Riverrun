/**
 * Estilo visual de una pieza del motor creativo (motor-creativo/config/settings.yaml → looks y vidios/looks.py; una
 * prueba revisa que coincidan). Es uno solo para todas las tomas, escenas y fotos del trabajo. Sin elegir: lo que diga
 * el pedido («video animado», «que no sea realista») o realista.
 */
export const VISUAL_STYLES = ['realista', 'animacion_3d', 'caricatura', 'ilustracion', 'plastilina', 'anime'] as const;
export type VisualStyle = (typeof VISUAL_STYLES)[number];
/** Calidades del comercial que pegan la foto real del producto en cada toma: solo combinan con el estilo realista. */
export const REAL_ONLY_QUALITIES = ['realista', 'realista_hd', 'realista_kling'] as const;
