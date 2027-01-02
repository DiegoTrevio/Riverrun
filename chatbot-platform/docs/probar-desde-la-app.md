# Probar todo desde la app: guía del piloto

Esta guía deja un negocio con anuncios a WhatsApp, contenido y el equipo de 13 agentes funcionando, todo desde el panel
de Riverrun. Lo que gasta dinero o le escribe a clientes sigue esperando tu aprobación en cada paso.

Tiempo: unos 30 minutos de configuración y después 2 semanas de uso normal.

## 0. Antes de empezar (una sola vez, en el servidor)

Estas tres cosas no se hacen desde el panel:

1. **Tener esta versión en el servidor.** Trae las migraciones 144 a 151. Hay dos maneras:
   - Unir los PR a `main` y correr `./riverrun update` (respaldo antes y vuelta atrás automática si algo falla).
   - Para probar sin unir: en el servidor, `git fetch origin && git branch --set-upstream-to=origin/claude/equipo-piloto`
     y luego `./riverrun update`. Cuando los PR se unan a `main`, regresa con
     `git branch --set-upstream-to=origin/main`. Si decides no unirlos, vuelve con `./riverrun restore` al respaldo
     que `update` hizo antes (las migraciones no se deshacen solas).
2. **Llave de IA de la plataforma** (`OPENROUTER_API_KEY` u `OPENAI_API_KEY` en el `.env`). Es la misma que ya usa el
   chatbot; los agentes de IA la usan y cuentan contra el tope de IA de cada cuenta.
3. **Motor creativo (opcional, para fotos y videos con Higgsfield):** `./riverrun motor activar` con las llaves de
   Higgsfield (y la de Anthropic). Sin él todo funciona, pero los anuncios usan las fotos que subas tú.

## 1. Como superadministrador, en Sistema

1. **Conexiones:** pega la llave de conexión (la de Zernio) y pulsa *Probar y reparar*. Debe quedar «Activa».
2. **Publicar anuncios:** marca *Dejar publicar anuncios*, pon el *Tope diario por anuncio* (por ejemplo 150, en la
   moneda de la cuenta publicitaria) y *Guardar*. Te pide confirmar y tu código. Encenderlo no gasta nada: cada
   anuncio se revisa en Meta y se lanza a mano.
   Si dice «Definido en el servidor», el `.env` trae `ADS_LAUNCH_ENABLED`; quítalo y corre `./riverrun restart` para
   manejarlo desde aquí.

## 2. El negocio del piloto

1. En **Perfiles de negocio**, crea la cuenta del negocio (o usa una que ya exista) e invita al dueño.
2. En la fila de esa cuenta, marca **Equipo sin complemento**: enciende el equipo sin cobrarle el complemento
   mientras dura el piloto.
3. Entra a la cuenta del negocio (o pídele al dueño que entre) y abre **Equipo de agentes**.

## 3. Primeros pasos (en Equipo de agentes)

La tarjeta *Primeros pasos* marca lo que falta; cada renglón lleva a su pantalla:

| Paso | Dónde | Qué poner |
|---|---|---|
| Enciende el Equipo de agentes | Equipo | Ya queda hecho con «Equipo sin complemento». |
| Pon tus metas de anuncios | Anuncios | Costo máximo por chat y por venta. Sin esto el Auditor no puede decidir. |
| Confirma la voz de tu marca | Contenido | Tono, palabras que sí y que no, lo que nunca se promete. |
| Conecta tu WhatsApp | Empezar | El número del negocio. Debe estar ligado a su página de Facebook. |
| Conecta tu cuenta de anuncios | Anuncios | La cuenta de Meta Ads del negocio, por Zernio, con tarjeta dada de alta en Meta. |
| Motor de contenido listo (opcional) | Contenido | Solo si activaste el motor en el servidor. |

Además, en **Contenido › Traer del inventario**, revisa que los productos tengan precio y foto: de ahí salen los
anuncios.

## 4. Encender los agentes

1. Pulsa **Encender los recomendados**. Enciende, en este orden y solo los que ya tienen lo que necesitan: Auditor de
   campañas, Inventario y precios, Revisor de marca, Vendedor de WhatsApp y Jefe. Los que falten dicen qué les falta.
2. Deja cada uno en **Propone y tú apruebas** o **Solo mira y avisa** durante el piloto. Ningún nivel gasta, publica,
   escribe a clientes ni cambia precios sin tu aprobación.
3. Para verlos trabajar sin esperar su horario, abre un agente y pulsa **Trabajar ahora**. Corren hasta 5 a la vez por
   cuenta; los demás esperan turno.
4. Después de unos días, enciende el resto (Estratega, Contenido, Campaña, Seguimiento, Orgánico, Probador de
   creativos, Calidad de chats y Entrenador).

## 5. Primer anuncio pagado

1. En **Contenido**, trae un producto del inventario y genera o sube la foto o el video.
2. En **Anuncios**, en *Crear anuncios*, elige a dónde lleva, arma el borrador (o deja que Campaña lo proponga) y pulsa *Revisar*.
3. Para lanzarlo: tu código, escribir el mismo presupuesto diario y que no pase del tope de Sistema. Meta cobra a la
   tarjeta de la cuenta publicitaria del negocio.

## 6. Qué revisar cada día

- **El resumen del día** que manda el Jefe al empezar su turno (8 a. m. de la zona de la cuenta). En el momento solo
  llega lo urgente: una campaña pausada por gastar de más, un problema de pago o de precio, un agente detenido por su
  presupuesto o uno que bajó de nivel.
- **Equipo › Esperan tu aprobación:** cada propuesta abre su conversación en el Copiloto para aprobarla o rechazarla.
- **Actividad:** todo lo que pasó (anuncios, publicaciones, contenido, campañas y lo que hizo la IA) y quién lo hizo.
- **Calificación por agente:** aparece desde 20 decisiones medidas. Los lunes el Entrenador propone lecciones y subidas
  de nivel; tú las apruebas en la tarjeta del agente.

## 7. Si algo no avanza

| Lo que ves | Qué revisar |
|---|---|
| «Publicar anuncios está apagado en esta instalación» | Sistema › Publicar anuncios. |
| El anuncio pide un presupuesto menor | Sube el *Tope diario por anuncio* en Sistema. |
| Un agente dice qué le falta al encenderlo | El renglón de *Primeros pasos* correspondiente. |
| «Ya hay otros agentes de tu cuenta trabajando a la vez» | Espera a que termine alguno; no es un error. |
| Un agente se detuvo por su presupuesto | El tope de IA de la cuenta; te avisa en el momento. |
| Anuncios sin cifras | La llave de Zernio y la cuenta de anuncios conectada. |
