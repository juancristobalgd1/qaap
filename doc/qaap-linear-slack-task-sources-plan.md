# Plan: tareas de Qaaq desde Linear y Slack

Estado: Linear implementado (9 dic 2026, ver `doc/qaap-external-task-linear.md`, que manda sobre este plan donde
difieran); Slack pendiente (PR siguiente). Revisado por `deep-reasoner` (plan e implementación).

## 0. Arquitectura

Ruta común existente: intake en el plano de control → entrega firmada al tenant → `QaapExternalTaskLauncher`
→ `QaapTaskPullRequestService` → `QaapExternalTaskNotifier` → `source.postStatus`.

**Decisión central: todo lo que habla con Linear o Slack lo hace el plano de control.** El token del
workspace nunca entra en un tenant (allí corre el agente). Squid no cambia: el tenant no necesita egress a
`api.linear.app` ni a `slack.com`.

**El tenant no es de fiar para decidir dónde se publica.** El agente comparte contenedor con el backend del
tenant. Por eso el destino de cada respuesta (sesión de Linear, canal e hilo de Slack, `ts` del mensaje de
estado) vive **solo en el plano de control**. El tenant solo devuelve estados de un enum cerrado sobre un
identificador opaco.

### 0.1 Ida: intake (como hoy, con resultado tipado)

1. Webhook firmado → parse → dedup **durable** en el plano de control (`Linear-Delivery` / `event_id`) →
   usuario vinculado → límites → verificación con la API → acuse inmediato en el origen.
2. El plano de control crea un **handle** opaco y guarda en `external_task_open`: `handle`, login, fuente,
   destino de respuesta, repo, `repositoryId`, `subjectKey`, `conversationId` (cuando llega), claves ya
   publicadas, `lastSeq`.
3. Entrega firmada al tenant (la de hoy) con `{ handle, event neutro }`.
4. `dispatch` deja de reducir la respuesta a un string: el resultado tipado de `handleIntake`
   (`started` | `follow-up` | `refused(reason)` | `duplicate`) vuelve al plano de control, que publica en el
   origen los rechazos hechos en el tenant (`not-opted-in`, `no-clone`, `too-many-active`). Hoy esos rechazos
   solo van por web push, que en modo por tenant no llega.

### 0.2 Vuelta: outbox del tenant con sondeo (solo estados asíncronos)

- Estados asíncronos: PR abierto, sin cambios, fallo, `needs-sign-in`, `awaiting-consent`.
- El notifier del tenant, para Linear/Slack, escribe `{handle, statusKind, prNumber?, seq}` en una tabla
  `external-task-outbox` del SQLite del tenant, **en la misma escritura** que `markNotified` (clave única
  `conversationId + key`). Nunca `origin`, URLs ni texto.
- Claves de aviso de Linear/Slack incluyen el último mensaje del usuario (`pr:<n>:<lastUserMessageId>`), para
  que cada seguimiento reciba su respuesta.
- El plano de control sondea `POST /qaap/api/external-tasks/outbox` (aserción de tenant + HMAC con etiqueta
  propia; la cabecera se añade a las que borra el proxy) cada 15 s, solo para logins con filas abiertas y
  tenant en marcha. El sondeo **no** cuenta como actividad (`activity.touch`), así que no impide que el reaper
  pare el tenant; el reaper vacía el outbox antes de pararlo, y al despertar un tenant se vacía también.
- Al recibir: acepta solo handles de ese login; texto siempre desde plantilla del plano de control; la URL del
  PR se construye (`https://github.com/<owner>/<repo>/pull/<n>`) y antes de publicar se comprueba con el token
  del requester que ese PR existe en el repo ligado y sale de `qaap/task/<conversationId>`; orden por `seq`;
  tope de mensajes por handle; registra lo publicado de forma durable **antes** del ack.
- Peor caso de un tenant comprometido: miente sobre el estado de sus propios hilos.
- Modo compartido (sin backend por tenant): entrega en proceso, misma validación.

### 0.3 Generalización común (PR 0, sin cambio de comportamiento)

- `QaapExternalTaskSourceId = 'github' | 'linear' | 'slack'`; evento como unión discriminada por `source`.
  GitHub conserva sus campos. Todo `externalTask` guardado ya lleva `source: 'github'`, así que basta con
  auxiliares `subjectKey()` (GitHub mantiene la clave actual) y `subjectLabel()` (`#7`, `ENG-123`, `#canal`).
- El origen que guarda el tenant es neutro: `source`, `subjectKey`, `subjectLabel`, repo, `repositoryId`,
  requester, `deliveryId`, `handle` y, en Linear, el identificador validado (`^[A-Z][A-Z0-9]{0,9}-\d+$`). Sin
  ids de enrutado (también llegan al frontend en el resumen de la conversación).
- Launcher: título, etiqueta del push y logs pasan por `subjectLabel()`; consentimiento por fuente.
- Endpoint, notifier y entorno del orquestador pasan de "flag de GitHub" a "alguna fuente activa"; se pasan
  `QAAP_EXTERNAL_TASKS_LINEAR` / `_SLACK` a los tenants y se recrea el backend si cambian. El endpoint rechaza
  fuentes desconocidas (400) para que un tenant con imagen antigua no confunda un evento de Linear con uno de
  GitHub.
- Se coordina con el hilo que enciende `QAAP_EXTERNAL_TASKS_GITHUB` antes de fusionar (tocamos launcher,
  notifier y endpoint). El outbox va en el PR 1, junto con su primer consumidor.

## 1. Linear (PR 1)

**Disparo: Agents API de Linear** (recomendado). La app "Qaaq" aparece como agente al que se **delega** un
issue o se **menciona**. Webhook `AgentSessionEvent`: `created` → tarea nueva; `prompted` → seguimiento en la
misma conversación. Respuestas como *agent activities* en el issue.

- **Cada `created` y cada `prompted` reciben una actividad en ≤10 s**, también al ignorar o rechazar. La
  regla de silencio de GitHub no vale aquí: el issue es interno del workspace que instaló la app. Se contesta
  200 al webhook enseguida y se verifica después.
- **Un `prompted` solo vale si lo escribe el usuario vinculado que creó la sesión.** Si no, se ignora con log.
- Cada mención nueva crea otra sesión: el handle guarda la sesión del evento que lo disparó, así la nueva no
  se queda colgada.
- **OAuth:** instalar la app en el workspace (scopes `read`, `write`, `app:assignable`, `app:mentionable`) y,
  aparte, "vincular mi cuenta" (`actor=user`, `read`, solo para leer `viewer.id`; el token se descarta).
- **Webhook:** `POST /qaap/api/integrations/linear/webhook`, `raw()` propio por delante de cualquier `json()`,
  HMAC en tiempo constante de `Linear-Signature`, `webhookTimestamp` ≤60 s. El secreto es de nuestra app (no
  lo conoce ningún cliente), y aun así se confirma con la API: la sesión existe, su `creator` es el usuario
  vinculado, y el texto del issue se lee de la API (esa es la instantánea).
- **Respuestas** (sin texto del agente): `thought` "Working on it" (sin nombre de repo: si es privado, se lo
  diría a todo el workspace; el repo y la tarea van en el enlace externo de la sesión), `response` "Opened PR
  #N <url>", `error` o `elicitation` con el paso a seguir.
- **PR:** la rama sigue siendo `qaap/task/<conversationId>` (de ella depende el autofix de #677). El cuerpo
  lleva `Fixes ENG-123` (solo el identificador): la integración GitHub de Linear enlaza el PR sola.
- **Revocación** de la app → se borran instalación, vínculos, mapeos y filas abiertas. Las tareas en curso
  siguen, sin respuesta en el origen.

**A comprobar con la documentación o el explorador GraphQL antes de escribir código:** valor exacto de
`actor` (`app` / `application`), PKCE, si la instalación exige admin, timeout del webhook, campo del autor de
un `prompted`, señal de `stop` (cancelar la conversación), `externalUrl` vs `externalUrls`, y si una sesión
caduca sin actividad (en tal caso, `thought` periódicos mientras el agente trabaja).

## 2. Slack (PR 2)

- **Disparo: mención `@qaaq`** (Events API, `app_mention`); un hilo = una conversación. Slash command después.
- **Firma** `v0` con ventana de 5 min, `url_verification`, ack <3 s, dedup durable por `event_id`.
- **Instalación** OAuth v2: `app_mentions:read`, `chat:write`, `channels:history`, `groups:history`. Rotación
  de tokens **apagada** en este corte (en Slack no se puede desactivar una vez activada); `xoxb` sellado.
  `app_uninstalled` / `tokens_revoked` → limpieza completa.
- **Vinculación** con "Sign in with Slack" (OIDC, `nonce`, `userInfo`). Nada de enlaces mágicos por mensaje.
- **Respuesta:** un mensaje de estado en el hilo que se actualiza (`chat.update`, ordenado por `seq`);
  rechazos con `chat.postEphemeral`.
- **Rechazos fijos:** Slack Connect (`is_ext_shared_channel` o usuario de otro equipo), instalaciones
  Enterprise (`is_enterprise_install`), mensajes con `bot_id`. Nuestros mensajes nunca mencionan `@qaaq`.
- El mrkdwn (`<@U…>`, `<url|label>`) se normaliza antes de citarlo.

## 3. Vinculación, opt-in y repo

- **Vínculo** `(source, workspaceId, externalUserId) → login + id de GitHub`. Un usuario externo solo puede
  estar vinculado a un login: para cambiarlo, primero se desvincula.
- **CSRF de la vinculación:** `state` guardado en el servidor, de un solo uso, 10 min; el callback exige que la
  sesión actual de Qaaq tenga el mismo login que el `state` y rechaza sin sesión; `prompt=consent` en Linear.
  Sin esto, un atacante podría atar el usuario de Linear de la víctima a su cuenta de Qaaq y recibir en su
  tenant los issues de la víctima.
- **Opt-in (decisión 2):** recomendación = vincular la cuenta es el opt-in a la fuente, más el consentimiento
  de PR por repo que ya existe. Aquí no hay secreto compartido que permita falsificar, y la invocación es
  explícita.
- **Repo destino:** (1) `repo:owner/name` en el texto **del requester** (nunca de la descripción del issue;
  invariante con spec); (2) mapeo proyecto de Linear → repo, luego equipo → repo; en Slack canal → repo;
  (3) si no, rechazo `no-repository` con el paso a seguir. El mapeo es un valor por defecto, nunca una
  autorización: lo crea un usuario vinculado con push en el repo, y cada lanzamiento vuelve a exigir push real
  del requester, allowlist del operador, clon existente y consentimiento de PR.

## 4. Seguridad

- **Texto de Linear (decisión 5):** por defecto estricto. La descripción entra en el prompt solo si su creador
  es el requester, no hay bot ni creador externo (Intercom, Asks…) y el historial no muestra cambios de la
  descripción por otra persona. Si no, solo el título y el texto propio del requester. Nunca `promptContext`
  tal cual. Motivo (el de GitHub): el código del agente llega a una rama cuyo CI corre con secretos antes de
  cualquier revisión.
- **Texto de Slack:** solo mensajes del requester (su mención y, si es suya, la raíz del hilo).
- Mismo preámbulo de datos no fiables y valla que GitHub. No descargamos enlaces ni adjuntos.
- **Solo usuarios vinculados** con sesión de GitHub viva en Qaaq.
- **Límites** antes de despertar el tenant: los actuales por requester y repo, más
  `QAAP_EXTERNAL_TASKS_MAX_PER_WORKSPACE_HOUR` (30). Activos: el `MAX_ACTIVE` actual, contando todas las fuentes.
- **Facturación:** la tarea corre en el tenant del requester, con su cuenta, como una tarea de la Work Hub.
- **Tokens:** store nuevo del plano de control (`@theia/qaap-persistence`), sellados con `QaapSecretCipher`
  y AAD `external:<source>:<workspaceId>:<campo>`. El cifrador devuelve texto en claro sin clave, así que el
  store **se niega** a guardar si no hay `QAAP_SECRETS_KEYS` (salvo desarrollo local). Linear rota el refresh
  token: refresco único en vuelo por workspace, se persiste el nuevo refresh token antes de usar el access
  token, y si el fallo es permanente la instalación queda marcada como rota y se avisa a quien la instaló.
- **Las respuestas nunca llevan texto del agente.** Repos públicos: el PR solo lleva `Fixes ENG-123` (Linear)
  o nada (Slack).

## 5. Flags y lo que tiene que crear el usuario

Flags apagados por defecto: `QAAP_EXTERNAL_TASKS_LINEAR`, `QAAP_EXTERNAL_TASKS_SLACK`. Apagados → rutas 404,
UI oculta, GET de estado `{ available: false }`.

- **Linear:** OAuth app (Settings → API) "Qaaq" con callback
  `https://qaaq.dev/qaap/api/integrations/linear/oauth/callback` y webhook
  `https://qaaq.dev/qaap/api/integrations/linear/webhook` (Agent session events + revocación). En el VPS:
  `QAAP_LINEAR_CLIENT_ID`, `QAAP_LINEAR_CLIENT_SECRET`, `QAAP_LINEAR_WEBHOOK_SECRET`.
- **Slack:** app desde manifiesto (irá en `doc/`). En el VPS: `QAAP_SLACK_CLIENT_ID`,
  `QAAP_SLACK_CLIENT_SECRET`, `QAAP_SLACK_SIGNING_SECRET`.
- **Staging** necesita sus propias apps (la URL del webhook es fija por app).
- `QAAP_SECRETS_KEYS` puesto en el VPS.
- **Escritorio:** sin host público no hay webhooks; la UI queda oculta. La app de escritorio sigue saliendo a
  la par tras cada fusión.

## 6. Entregables y verificación

- **PR 0 — común:** §0.3. Specs: claves de GitHub sin cambios, fuente desconocida → 400, flags hacia el tenant.
- **PR 1 — Linear:** store del plano de control (instalaciones, vínculos, mapeos, `external_task_open`, dedup),
  OAuth, webhook, fuente Linear (GraphQL con `QAAP_LINEAR_API_BASE_URL` para stubs), outbox + sondeo, UI de
  Integraciones (`nls.localize`), `doc/qaap-external-task-linear.md`.
  - E2E `scripts/qaap-linear-task-e2e.mjs`: firma mala 401, timestamp viejo, sin vincular → actividad con el
    paso a seguir, vinculado → `thought` <10 s + conversación + PR con `Fixes ENG-1` + `response`; reentrega
    sin efecto; `prompted` del creador → seguimiento con su propia respuesta; `prompted` de otro → ignorado;
    issue de bot/externo → solo título; ninguna actividad con texto del agente.
  - Spec de integración del sondeo en modo tenant: ack idempotente, handle ajeno rechazado, URL de PR forjada
    rechazada, vaciado antes de parar el tenant.
- **PR 2 — Slack:** lo mismo con Events API, OIDC y `scripts/qaap-slack-task-e2e.mjs`.
- Cada PR: `npx tsc -b`, drift check, package graph check, specs, etiqueta `ci:full`. Sin fusionar sin permiso.

## 7. Decisiones para el usuario

1. Disparo en Linear: Agents API (recomendado) o etiqueta.
2. Opt-in: vincular = opt-in + consentimiento de PR por repo (recomendado) o, además, opt-in por repo y fuente.
3. Slack: mención (recomendado) o slash command.
4. Generalización común en un PR 0 previo (recomendado) o dentro del PR de Linear.
5. Texto de Linear: estricto (recomendado) o fiarse de cualquier miembro no invitado.
6. Cuerpo del PR: `Fixes ENG-123` (recomendado; Linear mueve el issue al fusionar, según su configuración) o
   `Part of ENG-123` (solo enlaza).

## 8. Fuera de este corte

Slash command, Slack Connect, Enterprise Grid, rotación de tokens de Slack, agente por fuente, PR desde fork,
crear issues de Linear desde Qaaq.
