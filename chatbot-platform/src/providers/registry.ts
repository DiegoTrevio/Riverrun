/** Proveedores disponibles por función. Agregar uno es implementar su interfaz y anotarlo aquí. */
import { easybroker } from './easybroker.js';
import type { InventoryProvider, ProviderInfo } from './types.js';

const INVENTORY: readonly InventoryProvider[] = [easybroker];

export function inventoryProviders(): readonly InventoryProvider[] {
  return INVENTORY;
}

export function inventoryProvider(id: string): InventoryProvider | null {
  return INVENTORY.find((p) => p.id === id) ?? null;
}

/** Lo que el panel puede ver de un proveedor (sin funciones). */
export const providerInfo = (p: ProviderInfo): ProviderInfo => ({ id: p.id, function: p.function, name: p.name, secretHelp: p.secretHelp });
