# Tareas desde Linear

Estado: implementado detrás de `QAAP_EXTERNAL_TASKS_LINEAR` (apagado por defecto), diciembre de 2026.
Comparte la ruta común con las tareas desde issues de GitHub (`doc/qaap-external-task-inputs.md`).
El plan y la revisión de diseño están en `doc/qaap-linear-slack-task-sources-plan.md`.

## Qué ve un equipo

1. Un admin de Linear instala Qaaq en su workspace desde Qaaq: Ajustes → Integrations → «Install Qaaq in a Linear
   workspace».
2. Cada persona vincula su cuenta de Linear con la suya de Qaaq («Link my Linear account») y elige, por equipo o
   proyecto de Linear, el repo por defecto.
3. En Linear, **delega** un issue en «Qaaq» o lo **menciona** en un comentario. Si la mención lleva
   `repo:owner/name`, ese repo manda sobre el de por defecto.
4. Qaaq responde en la sesión del agente del propio issue:
   - un *thought* «On it» en menos de 10 s;
   - un enlace «Open in Qaaq» a la tarea;
   - al final, una *response* con el enlace al PR, o un *error* o *elicitation* con el paso a seguir.
5. El PR lleva `Fixes ENG-123`, así que la integración de Linear con GitHub lo enlaza sola. Si falla el CI, el
   autofix (#677) lo arregla.
6. Si la misma persona escribe otra vez en la sesión, entra como seguimiento en la misma conversación. El PR se
   actualiza y la sesión recibe su propia respuesta («Updated …»). Una mención con `repo:` de otro repo abre una
   tarea nueva.
7. **La primera tarea en un repo pide el consentimiento de PR**, el de siempre en Qaaq: Linear recibe «allow Qaaq to
   open pull requests on this repository». Basta con permitirlo una vez en Qaaq.

## Piezas

```
Linear ──AgentSessionEvent firmado──▶ plano de control: POST /qaap/api/integrations/linear/webhook
                                        │ 1. HMAC (Linear-Signature) sobre el cuerpo crudo, ≤ 60 s; 200 al momento
                                        │ 2. QaapLinearTaskIntake: dedup durable, app y workspace conocidos,
                                        │    sesión confirmada con la API de Linear, creador vinculado,
                                        │    «On it» en < 10 s, límites, repo + push real, filtro de texto
                                        │ 3. abre un handle (destino de respuestas guardado SOLO aquí)
                                        ▼
                    QaapExternalTaskDispatcher ── entrega firmada (la de GitHub) ──▶ backend del tenant
                                        ▼
                    QaapExternalTaskLauncher → conversación → QaapTaskPullRequestService → PR
                                        ▼
                    QaapExternalTaskNotifier → outbox del tenant {handle, tipo de estado, nº de PR}
                                        ▲
         QaapExternalTaskRelay (plano de control, cada 15 s, solo tenants en marcha) lee, valida, publica en Linear
```

| Pieza | Fichero |
|---|---|
| Tipos comunes (fuentes relayed, handle, outbox) | `qaap-cloud-workspace/src/common/qaap-external-task.ts` |
| Store del plano de control (instalaciones, vínculos, mapeos, dedup, handles) | `src/node/qaap-external-integration-store.ts` |
| API de Linear (OAuth + GraphQL) | `src/node/linear/qaap-linear-api.ts` |
| Tokens (refresco) | `src/node/linear/qaap-linear-token-service.ts` |
| Ajustes y OAuth | `src/node/linear/qaap-linear-integration-endpoint.ts` |
| Webhook | `src/node/linear/qaap-linear-webhook.ts`, `qaap-linear-webhook-endpoint.ts` |
| Intake y respuestas | `src/node/linear/qaap-linear-task-intake.ts` |
| Ida al tenant y outbox | `src/node/qaap-external-task-dispatcher.ts`, `qaap-external-task-outbox.ts` |
| Vuelta | `src/node/qaap-external-task-relay.ts` |
| Cliente del navegador | `qaap-shared-core/src/common/qaap-linear-integration-client.ts` |
| UI | `qaap-work-hub/src/browser/mobile-work-hub-integrations-section.ts` |

## Por qué el plano de control habla con Linear

- **El agente corre en el contenedor del tenant**, así que el token del workspace de Linear nunca entra en él. Los
  tokens viven sellados en el SQLite del plano de control. El tenant no tiene egress a `api.linear.app`, y Squid no
  cambia.
- **El tenant no decide dónde se publica.** Al despachar, el plano de control crea un *handle* opaco y guarda junto
  a él la sesión de Linear, el repo y la conversación. Al tenant solo le llega el handle. El `externalTask` guardado
  en la conversación es neutro: fuente, clave y etiqueta del sujeto (`ENG-123`), repo, requester y handle. No lleva
  ids de sesión, de workspace ni de usuario, porque viaja al frontend en el resumen de la conversación.
- **La vuelta trata al tenant como no fiable.** El relay:
  - descarta las entradas de handles que no emitió para ese login o de otra conversación;
  - solo acepta un tipo de estado de una lista cerrada;
  - antes de anunciar un PR, confirma con el token del requester que existe en el repo ligado y que sale de
    `qaap/task/<conversación>`;
  - acepta la rama `qaap/task/<conversación>-N` que el servicio de PR usa cuando tiene que empezar una rama nueva, y
    exige que la cabeza y la base del PR estén en el repo ligado (nunca un fork);
  - construye él la URL y todo el texto;
  - reserva cada respuesta en una transacción, con un tope de 20 por handle (también dentro de una misma página);
  - abandona una entrada que lleva ~10 min sin poder publicarse, para que no bloquee la cola.

  Cada disparo (delegación, mención, *prompt*) recibe **una sola respuesta final**. La clave es su entrega y solo
  vale un PR sincronizado después de que llegara. Así un seguimiento no recibe el PR anterior antes de que corra su
  turno, y los turnos del autofix (mismo disparo) no vuelven a anunciar nada.

  Un tenant comprometido, como mucho, miente sobre el estado de sus propias tareas.
- **Si se pierde la respuesta del tenant** al despachar (timeout), el handle no se cierra. La primera entrada del
  outbox con ese handle le da la conversación, así que el PR se anuncia igual.
- **Sin canal nuevo hacia el plano de control.** El plano de control ya alcanza al tenant: llama a
  `POST /qaap/api/external-tasks/outbox` y a `/outbox/ack` con una aserción de tenant y un HMAC con etiqueta propia
  (`x-qaap-external-task-outbox-signature`), una cabecera que el proxy borra del tráfico del navegador. El sondeo
  nunca despierta un tenant ni cuenta como actividad. Tras un reinicio del plano de control, la caché de targets está
  vacía: el relay inspecciona el contenedor y solo lo llama si está en marcha y no pausado. Antes de pausarlo o pararlo, el reaper vacía su outbox
  (como mucho 15 s).
- **Entrega al menos una vez, sin duplicados.** El notifier escribe la marca de «avisado» y la entrada del outbox en
  la misma escritura. El relay registra lo publicado antes del ack. Si Linear no responde, la entrada se reintenta
  en el siguiente sondeo.

## Seguridad

- **Firma del webhook.**
  - Es un HMAC-SHA256 hexadecimal del cuerpo crudo, comparado en tiempo constante, con `webhookTimestamp` a
    ≤ 60 s.
  - La ruta registra su propio parser `raw()` y va al principio del router. Si llega un cuerpo ya parseado,
    responde 401.
  - Sin `QAAP_LINEAR_WEBHOOK_SECRET` responde 503.
  - El secreto es de nuestra app de Linear, no de ningún cliente. Aun así, la sesión se confirma con la API de Linear
    antes de hacer nada.
- **Solo trabajo que alguien pidió.** El `creator` de una sesión que abre una automatización (una regla de triage, un
  Loop) es el asignado, que no ha pedido nada. Por eso una tarea solo empieza con un comentario del propio creador o
  con su propia delegación en el historial del issue (`toDelegate` = la app, `actorId` = el creador). Si no, Qaaq
  pide que lo mencione él mismo («ask for it yourself»). Las entregas de una misma sesión se procesan en orden.
- **Solo personas vinculadas, con sesión de GitHub viva en Qaaq.**
  - El requester es el `creator` de la sesión, confirmado con la API.
  - Su vínculo apunta a un login más el id estable de GitHub; nunca al login solo.
  - Un `prompted` solo vale si lo escribe ese mismo creador. Cualquiera del workspace, invitados incluidos, puede
    escribir en el hilo de la sesión.
- **CSRF de la vinculación.**
  - El `state` de OAuth se guarda en el servidor: es de un solo uso, dura 10 min y lleva el verificador PKCE y la
    cuenta que lo inició.
  - El callback solo lo acepta si el navegador que llega trae la sesión de esa misma cuenta.
  - Siempre se pide `prompt=consent`.
  - Un usuario de Linear solo se puede vincular a una cuenta. Para cambiarlo, primero hay que desvincularlo.
  - Sin estas reglas, un enlace enviado a otra persona ataría su Linear a la cuenta de Qaaq del atacante, y sus
    issues privados acabarían en el tenant del atacante.
- **Texto no fiable.** El código del agente llega a una rama cuyo CI corre con los secretos del repo antes de
  cualquier revisión, igual que con GitHub. Por eso:
  - la descripción solo entra en el prompt si la escribió el requester y nadie más la ha editado
    (`descriptionUpdatedBy` del historial);
  - el título solo entra si lo escribió un miembro humano que no es invitado y nadie más lo ha renombrado;
  - si el historial tiene más de 100 entradas (no se ha leído entero), no entra ningún texto del issue;
  - las palabras del propio requester siempre entran;
  - nunca entra texto de invitados, de integraciones (Intercom, Asks…) ni el `promptContext` de Linear;
  - todo va citado tras el preámbulo de datos no fiables, en una valla que no se puede cerrar desde dentro;
  - una automatización que delega un issue figura con el asignado como `creator`, así que este filtro también la
    cubre;
  - si no queda texto fiable, Qaaq pide la petición en la sesión.
- **Repo.**
  - La pista `repo:` solo se lee del texto del requester.
  - Un mapeo es solo un valor por defecto, y solo lo crea alguien con push.
  - Cada tarea vuelve a comprobar la allowlist del operador (`QAAP_EXTERNAL_TASKS_REPO_ALLOWLIST`), el push real con
    el token del requester y el id del repo. Un repo borrado y recreado con el mismo nombre no casa.
- **Las respuestas en Linear no llevan texto del agente**, solo estado y enlaces. El «On it» tampoco nombra el repo:
  si es privado, lo vería todo el workspace.
- **Tokens.**
  - Se sellan con `QaapSecretCipher`, con AAD `external:linear:<workspace>:<access|refresh>`.
  - En producción, sin `QAAP_SECRETS_KEYS` la instalación se rechaza.
  - Linear rota el refresh token en cada refresco y lo caduca a los 30 días. Por eso hay un solo refresco en vuelo
    por workspace, el nuevo refresh token se guarda antes de usar el access token, y cada instalación se refresca al
    menos una vez por semana.
  - Solo un `invalid_grant` marca la instalación como rota (hay que reinstalar); un `invalid_client` es un secreto
    mal puesto en el VPS y no rompe ninguna instalación.
- **Revocación.** Un evento `OAuthApp revoked` solo borra el workspace si el token de la instalación deja de
  funcionar: un usuario que revoca su propia autorización no puede desinstalar la app para todos. Por la misma duda,
  el token de usuario de «Link my account» no se revoca; nunca se guarda y caduca en un día.
- **Opt-in.** Vincular la cuenta es el opt-in a la fuente. El consentimiento de PR por repo sigue siendo el de
  siempre: si falta, Linear recibe «allow Qaaq to open pull requests».

## Límites

| Límite | Defecto | Variable |
|---|---|---|
| Tareas por requester y hora | 10 | `QAAP_EXTERNAL_TASKS_MAX_PER_HOUR` |
| Tareas por workspace de Linear y hora | 30 | `QAAP_EXTERNAL_TASKS_MAX_PER_WORKSPACE_HOUR` |
| Tareas externas activas por requester (todas las fuentes) | 3 | `QAAP_EXTERNAL_TASKS_MAX_ACTIVE` |
| Respuestas por handle | 20 | — |
| Texto citado (título + descripción + petición) | 8 KB | — |
| Dedup de entregas (durable) | 24 h | — |
| Handles y outbox sin actividad | 7 días | — |

Las tareas se cobran a la cuenta del requester, en su tenant, igual que una tarea de la Work Hub.

## Puesta en marcha (operador)

1. **Crear la app en Linear** (Settings → API → OAuth applications → New):
   - nombre «Qaaq» e icono;
   - **Callback URL**: `https://qaaq.dev/qaap/api/integrations/linear/oauth/callback`;
   - **Webhooks**: activados, URL `https://qaaq.dev/qaap/api/integrations/linear/webhook`, con los eventos «Agent
     session events» y la revocación de la app;
   - marcarla como pública solo si se va a instalar en workspaces de otras organizaciones.
2. **En el VPS** (`/opt/qaap/.env`, solo el plano de control):
   - `QAAP_LINEAR_CLIENT_ID`, `QAAP_LINEAR_CLIENT_SECRET` y `QAAP_LINEAR_WEBHOOK_SECRET`;
   - `QAAP_EXTERNAL_TASKS_LINEAR=1`;
   - comprobar que `QAAP_SECRETS_KEYS` está puesto.

   El orquestador pasa a los tenants solo el flag. Al cambiarlo, los backends de tenant se recrean.
3. **Staging** necesita su propia app de Linear, porque la URL del webhook es fija por app.
4. **En Qaaq**:
   - un admin del workspace de Linear instala desde Ajustes → Integrations;
   - cada persona vincula su cuenta y elige los repos por defecto;
   - el repo tiene que estar clonado en su workspace de Qaaq (la misma regla que con GitHub).

**Escritorio:** sin host público no hay webhooks, así que en el instalable la sección queda oculta (el flag está
apagado).

**Reversión:** con `QAAP_EXTERNAL_TASKS_LINEAR=0` todo responde 404 y la sección desaparece. Los datos quedan en
`~/.qaap/external-integrations.sqlite`.

## Pruebas

- Specs:
  - `qaap-linear-webhook.spec.ts`
  - `qaap-external-integration-store.spec.ts`
  - `qaap-linear-task-intake.spec.ts`
  - `qaap-external-task-relay.spec.ts`
  - `qaap-linear-integration-endpoint.spec.ts`
  - `qaap-external-task-endpoint.spec.ts`
  - y las ampliaciones de los specs de GitHub, el store del tenant, el orquestador y el proxy.
- E2E local: `node scripts/qaap-linear-task-e2e.mjs` (necesita `npm run build:browser`). Usa stubs de Linear y de
  GitHub, un `claude` falso y webhooks firmados. Comprueba:
  - las firmas;
  - el usuario sin vincular;
  - el acuse en menos de 10 s;
  - el origen neutro;
  - el PR con `Fixes ENG-1` anunciado en la sesión;
  - la reentrega;
  - el seguimiento del creador y el de otra persona;
  - que no se publica texto del agente.

## Fuera de este corte

- **Señal `stop`.** Detener desde Linear todavía no cancela la tarea: Qaaq responde «ábrela en Qaaq».
- **Ninguna prueba contra Linear de verdad.** Los nombres de campos y mutaciones vienen del esquema oficial
  (`linear/linear`, `packages/sdk/src/schema.graphql`) y de la documentación de diciembre de 2026. Antes de encender
  el flag en producción, la primera instalación real en staging tiene que confirmar:
  - el flujo `actor=app`;
  - el plazo de 10 s;
  - `addedExternalUrls`;
  - el historial: `descriptionUpdatedBy`, `toTitle`, y que la delegación aparece con `toDelegate` y `actorId`
    cuando llega el webhook;
  - que vincular la cuenta con el mismo admin que instaló no revoca la instalación;
  - que una sesión abierta por una automatización acaba en «ask for it yourself».
- **El relay en modo por tenant** (`readOutbox`/`ack` contra un contenedor real) solo está cubierto por specs: el E2E
  local corre en modo compartido.
- **La UI de Ajustes** sigue el patrón de «Servers»; no se ha probado en el navegador.
- **Slack**, con la misma interfaz: PR siguiente.
