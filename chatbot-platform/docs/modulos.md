# Módulos: Atención y Vendedor

Riverrun tiene dos módulos que cada negocio contrata por separado:

- **Atención:** el chatbot de siempre. Contesta dudas, agenda, cotiza y pasa con una persona. Se cobra con la mensualidad del plan único.
- **Vendedor:** el vendedor automatizado de casas y autos. Se cobra con comisión por venta.

Un negocio puede tener uno o los dos. Los dos usan la misma base: canales, contactos, conversaciones, archivos, inventario (lista de precios) y validador.

## Encenderlos

En **Perfiles de negocio**, el superadministrador ve dos casillas por cuenta: «Atención (chatbot)» y «Vendedor». El cambio queda en el registro. Las cuentas que ya existían quedan con Atención encendida y Vendedor apagado, así que nada cambia para ellas. Si las dos casillas están apagadas, el asistente no contesta y la lista lo marca en rojo.

Por API: `PUT /api/accounts/:id` con `support_enabled` y `sales_enabled` (solo superadministrador).

## Quién contesta

Cada conversación tiene un solo dueño a la vez (`conversations.owner_module`): `support` (Atención) o `sales` (Vendedor). Así el cliente nunca recibe dos respuestas.

- Atención contesta solo si la cuenta la tiene encendida y la conversación es suya.
- Si se apaga el Vendedor, sus conversaciones vuelven a Atención.
- Una emergencia siempre recibe el mensaje fijo y llega al equipo, sin importar qué módulos estén encendidos.

## Cómo se hablan

Ningún módulo importa código del otro. Se comunican con mensajes guardados en `module_messages`, y la prueba `test/module-boundaries.test.ts` falla si alguien rompe esta regla. Las funciones están en `src/modules/core.ts`:

| Función | Para qué |
|---|---|
| `handOffConversation` | Pasa la conversación al otro módulo y le deja lo que ya se sabe: prospecto listo para comprar (`lead_ready`), o duda que no es de venta (`not_sales`). |
| `sendModuleMessage` | Un aviso sin cambiar quién atiende: unidad apartada o vendida (`unit_status`), o cita agendada (`appointment`). Solo se guarda si el otro módulo está contratado. |
| `claimModuleMessages` | Cada módulo toma sus mensajes pendientes, en orden y sin repetirse aunque haya varias réplicas. Lee de todas las cuentas: cada mensaje se atiende solo con su `account_id`. |
| `finishModuleMessage` | Marca un mensaje como atendido. Si quien lo tomó se cae antes, el mensaje vuelve a entregarse a los 5 minutos, así que atenderlo dos veces no debe repetir el efecto. |
| `assertModule` | En las rutas de un módulo: responde 403 «Este negocio no tiene contratado el módulo …». |

Los mensajes entre módulos duran lo mismo que los mensajes de la cuenta: la retención los borra junto con ellos.

Por ahora el Vendedor todavía no contesta mensajes. Su motor llega en los siguientes pasos del plan, en `src/modules/sales`, con su propia marca de lectura: los mensajes que Atención deja pasar por ser del Vendedor no se pierden para él. Mientras tanto, una cuenta con solo Vendedor no recibe respuestas automáticas.
