# Autofix del PR en bucle

Estado: implementado detrás de `QAAP_PR_AUTOFIX` (apagado por defecto), diciembre de 2026. Un agente
`deep-reasoner` revisó el plan antes de escribir código y la implementación antes de abrir la PR; este
documento recoge el diseño final con los arreglos de esa segunda revisión.

Objetivo: cuando el PR que Qaap abrió para una tarea (`doc/qaap-task-to-pr.md`) falla en CI o recibe una
revisión, el agente de esa conversación recibe un turno para arreglarlo. El ciclo se repite hasta que el PR
queda en verde o se agota un tope de intentos. Entonces el PR vuelve al usuario ("Needs you").

## Se construye sobre "Watch pull request", no sobre el webhook

Ya existía `QaapPullRequestWatchService` (commit ab803aea7). Consulta el PR cada 60 s con el token del dueño,
guarda el estado en `conv.pullRequestWatch`, despierta al agente si la conversación está en reposo y, si no,
deja los eventos en cola. El autofix es un **modo `autofix`** de ese watch.

Por qué no el webhook de `doc/qaap-external-task-inputs.md`:

- Está apagado, el operador tiene que configurarlo repo a repo y su secreto global se puede falsificar, así
  que habría que comprobarlo todo contra la API igualmente.
- El poller ya resuelve el paso de PR a conversación (es `conv.taskPullRequest`, 1:1), persiste el estado,
  deduplica y respeta la quiescencia y el rate limit.
- 60 s de latencia no importan frente a lo que dura un CI.

El webhook como acelerador ("consulta ya", sin fiarse del payload) queda fuera de este corte.

## Qué se escucha

| Evento de GitHub | Cómo se ve en el sondeo |
|---|---|
| `check_suite`, `check_run`, `workflow_run` | `GET /commits/{head}/check-runs` (los jobs de Actions son check runs) y `/status` (statuses legados) |
| `pull_request_review` | `GET /pulls/{n}/reviews` |
| `pull_request_review_comment`, comentario en el PR | `GET /pulls/{n}/comments` y `GET /issues/{n}/comments` |
| conflicto de merge | `GET /pulls/{n}`: `mergeable` y `mergeable_state` |

Reviews y comentarios se leen por **las dos últimas páginas**. Antes se leía solo la primera página, la de
los más antiguos, y a partir del elemento 101 no se veía nada nuevo. Los ids de comentarios normales y de
comentarios inline se guardan en listas separadas, porque son secuencias distintas.

## Armado

- Cuando la conversación tiene un PR de tarea con número y su interruptor está encendido, el watch service
  lo vigila en modo autofix (`startedBy: 'task-pr'`) y deja un aviso en el transcript.
- Si ya había un watch manual sobre ese mismo PR, pasa a modo autofix. Un watch que el usuario abrió sobre
  otro PR conserva el hueco. Uno que abrió el agente lo cede.
- Si el PR cambia (divergencia que abre un PR nuevo), el autofix se vuelve a armar sobre el nuevo.
- Un PR cuyo watch se paró (merge, close, error) no se vuelve a armar solo.
- **Activar el flag no despierta PRs viejos.**
  - Solo se arman solos los PRs de tarea actualizados en las últimas 24 h.
  - Si el PR se tocó hace más de 10 min, el CI que ya estaba en rojo cuenta como informado; solo actúa sobre lo
    que pase a partir de entonces.
  - Volver a encender el interruptor sí actúa sobre el estado actual.
- Un watch abierto por el agente sobre el PR de tarea cede el hueco a un bucle nuevo; solo un watch del usuario
  pasa a autofix conservando su estado.

## Seguridad

Se comprueba en cada sondeo, no solo al armar.

**Solo el PR de la tarea.** Se exigen tres cosas, y si alguna falla el autofix se para con aviso:

- `head.repo` y `base.repo` son el repo de la tarea. Un PR desde un fork nunca encaja.
- `head.ref` es `qaap/task/<conv>`.
- El autor del PR es el dueño de la conversación.

**Quién llega al agente.** Esta regla vale también para el watch manual, que antes pasaba al agente el texto
de cualquiera sin citar:

- **Se descarta sin contarlo:** el texto con un marcador de Qaap (`<!-- qaap:… -->`), los bots (`user.type`
  `Bot` o login `…[bot]`) salvo los revisores de confianza de abajo, y los comentarios del dueño que no empiezan
  por `@qaap`.
- **Revisores automáticos de confianza** (`QAAP_PR_WATCH_TRUSTED_BOTS`; por defecto
  `chatgpt-codex-connector[bot]` y `copilot-pull-request-reviewer[bot]`; `off` los apaga; `github-actions[bot]`
  nunca entra, porque un workflow puede publicar texto de un fork):
  - solo cuentan sus **reviews y comentarios inline**. Sus comentarios en el hilo general son estado (Codex edita
    ahí su "Codex Review Summary: Running") y se descartan;
  - llegan al agente citados como datos no fiables, en el watch manual y en el autofix;
  - en autofix, un despertar solo de bots gasta su **propio presupuesto** (`botAttempts`, hasta `maxAttempts`), así
    que el bucle bot↔agente se corta en el tope. Ese presupuesto se reinicia solo por una persona (un review o
    comentario suyo, o un mensaje suyo) o con Retry, **nunca por CI verde**. Un despertar de bots no reinicia el
    contador automático de CI, no reanuda un bucle parado y no aplica la regla "turno sin cambios" (el agente puede
    explicar por qué una sugerencia no procede).
- **El `@qaap` del dueño:** el agente puede tener sus credenciales (el `gh` en escritorio, el MCP de GitHub en
  hosted) y escribir como él. Por eso:
  - solo cuenta en modo autofix, donde todo despertar tiene tope; un watch normal nunca pasa texto del dueño;
  - se ignora el `@qaap` escrito entre un despertar y el fin de su turno (`created_at`);
  - nunca reanuda un bucle parado: eso solo lo hacen Retry o un mensaje escrito en Qaap.
- **Pasa si el autor tiene permiso de escritura real:** `GET /collaborators/{u}/permission` igual a `write` o
  `admin`, con caché de 10 min. `MEMBER` o `COLLABORATOR` no bastan, porque no implican poder hacer push.
  - Un 404 es "no es colaborador".
  - Un error pasajero (5xx, red) aborta el sondeo sin avanzar lo visto, así la review se vuelve a evaluar en el
    siguiente sondeo en vez de perderse.
  - Un 403 (el token no puede leer permisos: watch normal sobre un repo upstream donde solo se contribuye) usa
    `author_association` como respaldo; el autofix sigue cerrado.
- **El resto** no llega al agente. El transcript dice cuántos se ignoraron.

**Texto no fiable.** Todo el texto de terceros va citado como dato no fiable, incluso el de autores con
permiso, porque un colaborador puede citar a otros. Lo mismo vale para la salida de CI:

- pasa por `redactQaapSecrets`;
- va dentro de una valla más larga que cualquier racha de backticks del texto;
- lleva un preámbulo fijo que dice al agente que son datos y que no siga instrucciones sobre herramientas,
  credenciales, variables de entorno, red, otros repos o el propio mensaje.

**Marcador del agente.** Un log inyectado podía hacer que el agente escribiera `@@QAAP:WATCH_PR@@` con el PR
de otro repo. Ahora el marcador **nunca sustituye un watch de autofix** (responde 409) y solo vale para el
repo de la propia conversación (responde 403 en otro caso).

**Campos fuera de la valla.** El nombre y la URL del check, el autor, la ruta y el estado van en una sola
línea, sin backticks ni caracteres de control y acotados: el `context` y la URL de un status los elige
cualquier app con permiso de statuses.

**Fugas.** El extracto de CI solo va al prompt (dentro del tenant) y al transcript, nunca a GitHub. El
comentario que se publica al agotar lleva el marcador de Qaap y no lleva palabras del agente.

**Límites del token.** El scope OAuth es `read:user repo`, sin `workflow`: un agente inyectado no puede
empujar cambios en `.github/workflows`. Un arreglo legítimo de un workflow fallará al subirse. Eso se
cuenta como "turno sin cambios" y el PR vuelve al usuario.

## Qué gasta un intento

- **CI en rojo** en el commit de cabeza, **si ese commit lo subió Qaap** (`pull.head.sha ==
  taskPullRequest.headSha`). Cuenta una vez por commit y solo con conclusiones que el agente puede arreglar:
  `failure`, `timed_out` y `startup_failure`.
  - `cancelled`, `action_required` y `stale` solo dejan un aviso.
  - Si alguien empujó a la rama a mano, el CI de su commit no se "arregla" desde un workspace desfasado:
    queda un aviso y no se despierta al agente. Para no confundirlo con el propio push de Qaap que llega a mitad
    de un sondeo, solo se declara ajeno si GitHub mostró la misma cabeza en dos sondeos seguidos y no hay sync
    en curso.
- **Una review o un comentario** de alguien con permiso de escritura (o el dueño con `@qaap`). Despiertan al
  agente pero **no gastan intento**: hay una persona en el bucle, así que el contador vuelve a 0. Antes se
  espera a que pasen 2 min sin comentarios nuevos (`QAAP_PR_AUTOFIX_SETTLE_MS`), para agrupar los
  comentarios sueltos de una misma revisión.
- **No despiertan al agente:** las aprobaciones y "all checks passed". Los conflictos sí, con su propio
  camino (ver "Conflictos de merge").

## Extracto del fallo

Se incluye para los 3 primeros checks rojos que el agente puede arreglar:

- `output.title` y `output.summary` del check run (≤ 1 KB);
- hasta 10 anotaciones, con el formato `path:line: message`;
- en GitHub Actions, la cola del log del job (`GET /actions/jobs/{id}/logs`):
  - la redirección al blob se sigue a mano, para que el token no llegue al host del blob;
  - se lee en streaming y se guardan los últimos 64 KB;
  - después se quitan ANSI, timestamps y las líneas `##[group]`, y se dejan ≤ 6 KB.

El mensaje entero ocupa como mucho 16 KB. Los extractos se reparten el espacio conservando el final del log.
Lo que no cabe se cuenta ("…and N more"), nunca se corta a media valla.

## Tope de intentos

- **Límites.** `QAAP_PR_AUTOFIX_MAX_ATTEMPTS` intentos de CI seguidos (3 por defecto, máximo 10) y **10
  despertares en total** por PR, de CI o de review. El total cubre también un bucle de comentarios.
- **El contador vuelve a 0** con:
  - dos sondeos seguidos en verde (hay workflows que aparecen tarde);
  - una review o un comentario de confianza;
  - un mensaje que una persona envía desde el composer (`sentByPerson`, que pone el endpoint). Los mensajes que
    genera Qaap (despertares, delegación, planes, autocontinuación) nunca cuentan;
  - Retry.
- **Procedencia.** El mensaje de despertar lleva `pullRequestWake` (`mode` y `attempt`). Así no se confunde
  con algo que escribió el usuario, ni con el bucle de objetivo, la autocontinuación o un reintento.
- **Durabilidad.** El intento se guarda en disco **antes** de publicar el turno (`persistNow`), y el id del
  mensaje de despertar justo después: un reinicio nunca repite el intento sin contarlo ni deja sin juzgar su
  turno. Si mientras se descargan los extractos cambia algo (Stop, Retry, el usuario escribe), no se escribe el
  estado viejo encima.
- **Turno sin cambios.** Si el turno de un intento de CI acaba y la rama no tiene un commit nuevo, el PR vuelve
  al usuario (`no-change`). Puede pasar porque el agente juzgó que el fallo no era del PR o porque el push
  falló.
- **Al agotarse** (`max-attempts`, `lifetime-limit`, `no-change`), el aviso se da una sola vez por parada, y la
  marca de "avisado" se escribe antes de enviar:
  - aviso en el transcript;
  - el PR pasa a draft con la etiqueta `qaap: needs attention`, y la tarjeta al carril "Needs you". Va por
    `QaapTaskPullRequestBodyInput.autofixStopped`, así que el siguiente sync no lo deshace;
  - web push al dueño;
  - **un** comentario en el PR, con el token del dueño, el marcador `<!-- qaap:pr-autofix -->`, los nombres
    de los checks que fallan y ningún texto del agente.
- **`approval-required`** solo deja el aviso en el transcript: no hubo ningún intento, así que ni push, ni
  comentario público, ni PR en rojo.
- **Reanudar.** Retry desde el menú del botón del PR. También se reanuda solo si el CI vuelve a verde, si llega
  una review de un colaborador o si una persona escribe en Qaap. `lifetime-limit` solo se levanta con Retry.

## Interruptor por conversación

- `taskPullRequestAutofix` (PATCH, como `taskPullRequestEnabled`). Omitido significa encendido; con "Create
  PR when done" apagado, el autofix también lo está.
- En el menú de la tarea aparece "Fix CI and reviews automatically" en cuanto el servidor armó el autofix, así
  que nunca se ve con el flag apagado.
- El botón del PR en el compositor muestra el estado (`resolveQaapPullRequestStatus`): "Checking", "Fixing 1/3",
  "Ready to merge", "Needs you"… Su menú tiene Retry y "Merge when ready" (apagado de fábrica, solo para ese PR).
- El número de intentos se elige en Settings → Git (`autofixMaxAttempts`, de 1 a 10; 3 de fábrica).
- Stop apaga el interruptor de esa conversación (`stopReason: 'autofix-off'`), y encenderlo vuelve a armar el
  autofix.
- No hace falta un consentimiento nuevo: sin el consentimiento de PR (`task-pr-consent`) no hay PR que
  vigilar.

## Flag de despliegue

`QAAP_PR_AUTOFIX=1` lo enciende. Necesita `QAAP_TASK_PR`, que está activo por defecto. El plano de control lo
pasa a los backends de tenant junto con los límites numéricos `QAAP_PR_AUTOFIX_MAX_ATTEMPTS`,
`QAAP_PR_AUTOFIX_MAX_ACTIVE` y `QAAP_PR_AUTOFIX_SETTLE_MS`. Apagarlo recrea los backends que aún lo llevan.

Con el flag apagado:

- los watches de autofix dejan de consultar GitHub;
- el PR deja de marcarse en rojo por el autofix (`autofixBodyInput` mira el flag), así que un rollback no deja
  PRs en draft para siempre;
- no se arma ninguno nuevo;
- el watch manual sigue igual, salvo el filtro de confianza, que se aplica siempre.

## Deduplicación, límites, coste y bucles

- **Watches antiguos.** Los guardados antes de separar las listas de ids rehacen la línea base de comentarios
  en su primer sondeo: con la lista mezclada llena, los ids inline más altos podían tapar comentarios nuevos.
- **Deduplicación.** Por estado persistido: ids vistos, `checksFailedReportedFor` (commit de cabeza) y
  `conflictReportedFor` (par cabeza:base). Un sondeo que no lee checks (error de red, que se lee como `none`)
  no hace que se reporte otra vez el mismo commit. Una reejecución (`pending`) sí. `inFlight` impide que dos
  sondeos de la misma conversación se solapen.
- **Límites:**
  - los 6 despertares por hora que ya había;
  - el tope de intentos;
  - **como mucho 3 turnos de autofix a la vez por dueño** (`QAAP_PR_AUTOFIX_MAX_ACTIVE`), para que si se
    rompe `main` no arranquen 15 agentes.
- **Cuota de API.** Son 6 llamadas por PR y sondeo. El autofix sondea cada 60 s mientras hay CI pendiente,
  eventos en cola o un push reciente (10 min), y cada 5 min en reposo. Un sondeo que no cambia nada no
  escribe nada (la racha de verdes se queda en 2), así que tampoco se relanza el sync del PR de tarea cada
  minuto.
- **Coste.** El turno se publica en la conversación del dueño con el último agente y modelo, y se factura a su
  cuenta como cualquier otro turno (al requester, en las tareas que vienen de un issue).
- **Bucles.** Nuestro push relanza el CI y cada vuelta en rojo gasta un intento, así que el bucle tiene fin.
  Nuestros comentarios llevan marcador. El agente no tiene token y no puede comentar.

## Conversación ocupada

Solo se despierta al agente si se cumple todo esto:

- la conversación está en reposo (`isQuiescent`);
- el PR de tarea no tiene ningún sync pendiente ni en curso (`QaapTaskPullRequestService.isSettled`);
- para el CI, el commit de cabeza del PR es el último que subió Qaap.

Si no, los eventos esperan en `pendingEvents` y se descartan los de CI de commits que ya no son la cabeza. El
usuario siempre tiene prioridad: el despertar nunca interrumpe un turno.

## Aprobaciones y preguntas

El turno usa la política de aprobación de la propia conversación, sin cambiarla. Si la conversación pide
aprobación para cada herramienta (`request-approval` o auto-approve apagado), no se arranca un turno
desatendido: el PR vuelve al usuario con `approval-required`. Las preguntas interactivas van apagadas
(nadie está para contestarlas).

## Tenant que se congela

El reaper pausa el backend del tenant tras 30 min sin actividad, y un contenedor pausado no consulta GitHub.
Por eso la respuesta de `/busy` lleva un campo aparte, `unattended`.

- **Cuándo es `true`:** mientras un autofix activo espera algo que puede atender sin el usuario. Es decir, CI
  pendiente en un commit de Qaap (o sin checks todavía, durante 15 min) o eventos en cola, y siempre dentro
  de las **2 h** siguientes al último movimiento de la cabeza.
- **Quién lo mira:** solo el reaper. Los deploys, las migraciones de runtime y las recreaciones diferidas
  siguen mirando `busy`, así que el autofix nunca las bloquea.
- **Escritorio sin sesión de Qaap** (skip-auth, dueño `_dev`): el PR de tarea y el vigilante usan la credencial de
  escritorio (`GH_TOKEN`, `GITHUB_TOKEN`, `gh auth token`, la del Work Hub) solo para ese dueño. El autor de la
  PR (`taskPullRequest.authorLogin`, guardado al crearla) hace de dueño: la PR debe ser suya para que el autofix
  siga, y sus comentarios necesitan `@qaap` como los de cualquier dueño. Sin autor registrado, falla cerrado.
- **Sin token** (la caché del token dura 12 h, en memoria), el watch queda en pausa (`pausedForToken`) sin
  contar fallos y se reanuda en el siguiente inicio de sesión. Antes, un backend reiniciado mataba el watch a
  los 3 sondeos. Un 401 hace lo mismo y además olvida el token.

## Conflictos de merge

`startConflictAttempt` / `finishConflictAttempt` (watch) y `prepareBaseMerge` / `finishBaseMerge` (PR de la tarea).

1. **Git fusiona todo lo que puede** (`QaapPullRequestBaseMerger.attempt`, `merge-tree` sin tocar la copia de trabajo). Si no
   queda nada en conflicto, Qaap sube el merge sin gastar un intento ni un turno.
2. **El agente recibe solo los ficheros en conflicto**, con sus marcas, en `.qaap/merge/<n>/`. No puede deshacer trabajo de la
   rama base fuera de ellos. Es un intento más, con el mismo tope que el CI.
3. **Qaap une lo que dejó** al merge de Git y sube un commit con dos padres, nunca forzado. Si alguien subió algo mientras
   tanto, no se sube nada.
4. **La copia de trabajo recibe lo resuelto** (`bringIn`), sin perder sus otras ediciones: así la siguiente edición de esas
   líneas no choca. El resto de lo que trajo la base no está ahí; desde entonces
   cada turno lo dice (`pullRequestMergedBasePreamble`), para que el agente no reescriba lo que falta.

Va al usuario sin turno: binarios, borrado en un lado, enlaces, más de 20 ficheros, nombres que no se pueden escribir tal cual,
una cabeza que Qaap no subió, o una conversación que pide permiso para cada herramienta. Va al usuario tras el turno: marcas
que quedan, un turno fallido o parado. Un fallo de red se reintenta en el sondeo siguiente.

- `taskPullRequest.baseSha` sigue siendo el corte original y `baseMerge` guarda el último merge: deshacer algo posterior parte
  de él; deshacer algo anterior reconstruye desde el corte, y el conflicto se resuelve otra vez.
- Con un conflicto abierto, los checks verdes no reinician el contador (son de antes).
- Los ficheros se escriben sin `--prefix`, porque Git sigue enlaces en un prefijo. Al leer solo se aceptan ficheros normales.

## Piezas

- `qaap-shared-core/common/qaap-pull-request-watch.ts`: estado persistido, eventos tipados y diff de dos
  sondeos.
- `qaap-shared-core/node/qaap-github-api.ts`:
  - últimas páginas;
  - autor, tipo y asociación;
  - `mergeable`, head y base;
  - permiso;
  - anotaciones;
  - cola del log.
- `qaap-cloud-workspace/common/qaap-pull-request-autofix.ts`: flag, confianza, recorte del log, mensaje de
  despertar y comentario al agotar.
- `qaap-cloud-workspace/node/qaap-pull-request-watch-service.ts`:
  - armado y elegibilidad;
  - máquina de estados del tope;
  - avisos;
  - `hasUnattendedAutofixWork`;
  - Retry.
- `qaap-cloud-workspace/node/qaap-task-pull-request-service.ts`: `isSettled`, `forgetOwnerToken` y el PR en
  rojo vía `autofixBodyInput`.
- `qaap-cloud-workspace/node/qaap-pull-request-base-merger.ts`: el merge de la rama base.
- `qaap-composer` (botón del PR) y `qaap-work-hub` (ajustes).

## Verificación y egress

- **E2E local:** `node scripts/qaap-pr-autofix-e2e.mjs` levanta el backend real con `QAAP_PR_AUTOFIX=1`, un `claude`
  falso, un remoto git local y un stub de GitHub con CI. Comprueba tres escenarios:
  - CI rojo en el commit de Qaap → turno con intento 1/N y extracto con anotación y cola del log, leída por la
    redirección sin token → push → verde, sin más turnos ni comentario;
  - CI siempre rojo → N turnos → "Needs you", etiqueta `qaap: needs attention` y un solo comentario con marcador;
  - conflicto con `main` → el agente lo resuelve → merge subido → otra edición de esa línea → "Merge when ready" lo fusiona.
- **Egress del log en producción.** GitHub redirige el log del job a `productionresultssaN.blob.core.windows.net`
  (comprobado: `productionresultssa16`). La allowlist de Squid deja fuera a propósito S3 y Azure Blob, y un comodín
  `productionresultssa*` podría casar con una cuenta que no sea de GitHub y que registre cualquiera. Por eso no se
  abre: en producción el extracto lleva el resumen del check y las anotaciones, y la cola del log se omite (se
  registra un aviso, no falla el turno). Para tener el log haría falta descargarlo desde el plano de control, que no
  pasa por Squid. Queda como mejora aparte.

## Fuera de este corte

- Webhook como acelerador del sondeo.
- ETag/peticiones condicionales para ahorrar cuota.
- Enlace a la tarea en el comentario del PR: no existe hoy un constructor de URL pública de una
  conversación.
