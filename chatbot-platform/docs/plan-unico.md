# Plan único

Riverrun se vende con un solo plan mensual, **Riverrun**, con dos precios:

| Precio | Clave | Moneda | IVA | Se cobra con | Se publica |
|---|---|---|---|---|---|
| $2,500 MXN al mes | `riverrun` | MXN | + 16 % (total $2,900) | Stripe o Mercado Pago | Sí, en `/precios` y el registro |
| $149 USD al mes | `riverrun-usd` | USD | Sin IVA | Solo Stripe | No, hasta tener la versión en inglés (`--usd-publico`) |

Los dos incluyen lo mismo:

| Incluye | Límite |
|---|---|
| Mensajes del asistente | Sin límite |
| Canales (WhatsApp, Instagram, chat web…) | 10 |
| Redes sociales conectadas (Zernio) | Sin límite: 5 incluidas y cada extra $120 MXN + IVA (o $7 USD) al mes |
| Personas del equipo | 10 |
| Asistentes | 5 |
| Archivos | 5 GB |
| Tope interno de IA (no se publica) | 20 USD al mes |

Complemento opcional, que el dueño enciende desde **Equipo de agentes**:

| Complemento | Precio | Suma al tope de IA |
|---|---|---|
| Equipo de agentes | $1,200 MXN + IVA ($1,392) o $69 USD al mes | 15 USD al mes |

Los precios del Equipo son **provisionales**: el dueño decide el precio final (constantes `TEAM_ADDON_MXN_CENTS`,
`TEAM_ADDON_USD_CENTS` y `TEAM_AI_USD_PER_MONTH` en `src/billing/single-plan.ts`).

## Cómo se aplica

En el servidor:

```bash
./riverrun plan-unico                 # crea o actualiza los dos precios y apaga los demás planes
./riverrun plan-unico --usd-publico   # igual, y además publica el precio en dólares
```

Con `--usd-publico`, el precio en dólares lo ve quien entra en inglés (precios, registro y Mi plan de un negocio que
atiende en inglés); en español se sigue viendo el de pesos. Ver [idiomas](idiomas.md#precios-y-planes-en-dólares).

Fuera de Docker: `npm run plans:single`. Se puede correr las veces que se quiera. Los planes que apaga no se borran:
quien ya pagaba uno lo conserva con sus límites; nadie nuevo lo puede contratar. Los precios y límites viven en
`src/billing/single-plan.ts`; también se pueden ajustar a mano en **Planes y cobro**, pero volver a correr el comando
los regresa a los de ese archivo.

## Por qué alcanza para Zernio y la IA

Zernio cobra a la plataforma por cada red conectada (gratis las 2 primeras de toda la plataforma, luego 6 USD al mes
hasta la 10.ª, 3 USD hasta la 100.ª y 1 USD después) y por cada mensaje enviado después de los primeros 10,000 al mes
(0.0001 USD). Los mensajes recibidos y los comentarios no cuestan.

Los mensajes no tienen límite. Lo que protege el costo es el **tope de IA de 20 USD al mes**: al llegar, el asistente
deja de contestar solo hasta el mes siguiente (el negocio puede seguir contestando a mano). Los mensajes de Zernio son
baratos: 100,000 enviados cuestan 10 USD. Con el modelo por omisión (DeepSeek V4 Flash 0731, unos 0.0007 USD por
respuesta), 20 USD alcanzan unas 25,000 respuestas del asistente al mes; con gpt-4.1-mini, 50 USD daban unas 10,000. Un mes muy pesado, con todo al tope y la tarifa más alta de Zernio:

| Concepto | USD al mes |
|---|---|
| 5 redes incluidas × 6 USD | 30 |
| 100,000 mensajes × 0.0001 USD | 10 |
| IA (se corta en el tope) | 20 |
| **Total** | **60** de 149 que se cobran (en pesos, unos 1,110 de 2,500) |

Un negocio típico usa 2 o 3 redes y mucho menos IA, así que el margen real es mayor. Lo que no tiene tope son los
mensajes que envían las automatizaciones y campañas sin IA (1 USD por cada 10,000); si un negocio abusa, ponle un límite
de mensajes con el botón **Límites** de su cuenta. La prueba `test/single-plan.test.ts` falla si un cambio de límites
deja ese mes por encima de la mitad del precio. No cuenta
el servidor, las comisiones de Stripe (alrededor de 4 %) ni los mensajes de plantilla de WhatsApp, que Meta cobra a la
cuenta de WhatsApp Business del negocio.

## Redes extra

Las redes sociales no tienen límite. El precio incluye 5 y cada red conectada de más (también las que piden reconectar,
porque Zernio las sigue cobrando) se suma al cobro mensual: **$120 MXN + IVA** ($139.20) o **$7 USD**. Cubre los 6 USD
que cobra Zernio por red en su tarifa más alta, más la comisión de cobro.

- Cuando cambia el número de redes extra, la revisión periódica (cada pocos minutos) ajusta la suscripción: en Stripe,
  un concepto «Red social extra» con la cantidad de redes; en Mercado Pago, el monto de la suscripción. El cambio se
  cobra completo desde el siguiente cobro, sin prorratear, y los administradores reciben un aviso con el nuevo monto.
- Si el proveedor falla, no se da por hecho: se reintenta en la siguiente revisión.
- Mientras un cambio de plan espera su primer cobro en Mercado Pago, las redes extra esperan también.
- En Stripe, al pasar de un plan anual a uno mensual, las redes extra y el Equipo de agentes siguen cobrándose con el plan
  nuevo desde su primer cobro. Si conectas o quitas redes, o apagas el Equipo, antes de que termine el año pagado, el
  cambio programado se corrige solo.
- Precios, registro y Mi plan muestran «5 redes sociales incluidas; cada red extra $120 MXN + IVA al mes».
- Código: `src/billing/social-extras.ts`; precio por plan en las columnas `social_accounts_included` y
  `social_account_extra_cents` de `plans` (0 = el plan no cobra redes de más).

## Equipo de agentes (complemento)

El dueño (con verificación reciente) lo enciende o apaga desde **Equipo de agentes**; antes de confirmar ve el nuevo
total mensual exacto. Mientras está encendido:

- Se cobra **$1,200 MXN + IVA** ($1,392) o **$69 USD** al mes por el mismo camino que las redes extra: en Stripe, un
  concepto «Equipo de agentes» (cantidad 1); en Mercado Pago, el monto de la suscripción. Mismo candado, mismas reglas de
  cuándo se ajusta (no con cancelación pendiente, cobros detenidos o un cambio de plan esperando), mismo aviso por correo
  y mismo registro de errores. Sin prorratear: el cobro completo empieza en el siguiente periodo.
- El tope de IA de la cuenta sube 15 USD (20 + 15 = 35 USD al mes en el plan único).
- Apagarlo deja de cobrarlo desde el siguiente periodo y apaga los agentes de la cuenta (su memoria y sus tareas se
  conservan).

Cuánto cuesta en el peor caso: el Equipo gastando sus 15 USD de IA, de 69 USD que se cobran (en pesos, unos 300 de
1,200). Un mes muy pesado con todo encendido: 60 + 15 = **75 USD de 218** (149 + 69).

Sin el complemento, los agentes se pueden encender solo en prueba (con el tope de IA de prueba, sin IA extra), en
cuentas activadas a mano sin plan (sin límite, como hoy) o si el superadmin lo habilita para esa cuenta (casilla
**Equipo** en **Cuentas**).

## Topar un límite

Como no hay un plan más grande, al topar un límite el negocio ve «Para ampliarlo, escríbenos» (con `SUPPORT_CONTACT`
si está configurado) en lugar de «cambia de plan». Para ampliarle algo, usa el botón **Límites** de esa cuenta en
**Cuentas** (excepción sobre su plan). Nunca se le sugiere
un precio en otra moneda ni un plan privado.

## IVA por moneda

El IVA (`BILLING_TAX_PERCENT`) se suma solo a los planes en las monedas de `BILLING_TAX_CURRENCIES` (`MXN` por omisión).
El precio en dólares se cobra tal cual. Confirma con tu contador cómo facturar las ventas a Estados Unidos (exportación
de servicios) antes de publicar ese precio.
