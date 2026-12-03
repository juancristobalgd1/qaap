# Qaaq Remote-SSH: diseño (proyecto remoto completo, escritorio + qaaq.dev)

Estado: diseño aprobado (3 dic 2026). F2a (registro, claves y TOFU puro) fusionada; F2b-1 (listener SSH de Squid, conexión de prueba, TOFU por REST) implementada en `feat/remote-ssh-f2b1-egress`; terminal remota (F2b-2) y resto, no.
Código leído en `origin/master` @ `533c9a7a6` (3 dic 2026). Autor del diseño: sub-agente de diseño.

---

## Decisiones del usuario (3 dic 2026)

Cierran las preguntas abiertas de §6 que afectan a las primeras fases. No se cambian sin volver a preguntar.

- **F1 y F2 van en paralelo.** F1 (escritorio, Remote-SSH de Theia endurecido) vive en `packages/qaap-remote-electron`. F2 (alojado) vive en `packages/qaap-remote`, con `common`, `node` y `browser`. F2 se entrega en dos mitades: **F2a** (registro de servidores, claves y TOFU puro, sin red) y **F2b** (Squid, conexión real y terminal).
- **Autenticación solo con clave.** Qaaq genera un par ed25519 y la UI muestra la línea de `authorized_keys` con el comentario `qaaq:<login>` y la opción `restrict`. Se puede importar una clave propia (sin passphrase). **No hay contraseñas.** Esto sustituye a la opción de contraseña de §3.4.
- **Credenciales de modelos de IA en remoto:** salen del login del propio servidor. Qaaq nunca envía claves al servidor (respuesta a la pregunta 1 de §6). No aplica a F2a.
- **Tarjetas:** un repo remoto con `origin` en GitHub es una *ubicación* bajo la tarjeta existente, no una tarjeta aparte (pregunta 2). No aplica a F2a.
- **Alcance de v1:** solo el puerto 22, con nombres de host públicos o IP públicas literales (pregunta 3). Máximo **10 servidores por usuario** y **10 altas al día** (pregunta 6).
- Todo va detrás de `QAAP_REMOTE_SSH=1`, apagado por defecto.

## Estado de F2a (implementado en la rama `feat/remote-ssh-f2a-registry`)

Paquete `@theia/qaap-remote`, capa entre `qaap-shared-core` y `qaap-work-hub` (`node scripts/qaap-package-graph-check.js` lo verifica).

| Pieza | Fichero |
|---|---|
| Protocolo, flag y constantes (límites, rutas) | `src/common/qaap-remote-ssh-protocol.ts` |
| Clasificador de direcciones IP (IPv4 e IPv6, todas las grafías) | `src/node/qaap-remote-ssh-address-classifier.ts` |
| Validador de host (nombres y IP públicas literales) | `src/node/qaap-remote-ssh-host-validator.ts` |
| Claves ed25519 y línea de `authorized_keys` | `src/node/qaap-remote-ssh-key-service.ts` |
| Registro SQLite con la clave privada sellada | `src/node/qaap-remote-ssh-registry.ts` |
| TOFU puro: huella `SHA256:…`, decisión aceptar / confirmar / rechazar, interfaz `QaapRemoteHostKeyVerifier` | `src/node/qaap-remote-host-key.ts` |
| Verifier respaldado por el registro (la costura para F2b) | `src/node/qaap-remote-registry-host-key-verifier.ts` |
| Endpoint REST del plano de control y auditoría `remote.ssh.*` | `src/node/qaap-remote-ssh-endpoint.ts`, `qaap-remote-ssh-audit.ts` |
| Cliente del navegador | `src/browser/qaap-remote-ssh-client.ts` |
| UI de Ajustes → Servidores | `qaap-work-hub/src/browser/mobile-work-hub-remote-servers-section.ts` |

**Una clave por servidor, no por usuario.** Una clave filtrada o revocada cuesta un solo servidor, la línea pública que pega el usuario no sirve en ningún otro, y borrar el servidor borra su clave. El coste es una línea de `authorized_keys` por servidor, que el usuario tendría que añadir de todos modos.

**Modelo de datos** (`~/.qaap/remote-ssh.sqlite`, o `QAAP_REMOTE_SSH_DB_PATH`; fichero propio para no subir el `user_version` de los demás stores):

- `remote_ssh_hosts(owner, owner_github_id, id, label, host, port, username, host_key_algorithm, host_key_fingerprint, host_key_confirmed_at, private_key, public_key_type, public_key, key_fingerprint, key_imported, key_created_at, created_at, updated_at)`, clave primaria `(owner, id)` y única `(owner, owner_github_id, host, port, username)`. `private_key` va sellada con `QaapSecretCipher` y AAD `ssh:<login>:<githubId>:<hostId>:privateKey`. En producción sin `QAAP_SECRETS_KEYS` no se guarda ninguna clave (`sealing-unavailable`). Las migraciones del registro se anotan en `remote_ssh_migrations(version, applied_at)`, no en `PRAGMA user_version`: el almacén compartido de Qaap sella ese pragma en cada fichero que abre.
- `remote_ssh_creations(owner, id, created_at)`: registro de altas para el límite de 10 al día. Borrar un servidor no devuelve el cupo.

**API** (`/qaap/api/remote/ssh/hosts`, ruta del plano de control en `isControlPlanePath`; 404 con el flag apagado o dentro de un backend de tenant): `GET` lista, `POST` alta, `POST /:id/key` regenera la clave, `DELETE /:id/host-key` olvida la huella, `DELETE /:id` borra. Solo la sesión de navegador del dueño; un token de API recibe 403.

**Endurecimiento tras la revisión de seguridad de F2a (3 dic)**

- **RSA ≥ 3072 bits.** Una clave RSA importada de menos (1024, 2048) o cuyo tamaño no se pueda determinar se rechaza con `unsupported-type`. Las ed25519 y ECDSA no cambian.
- **`parseKey` sin sorpresas.** `undefined` (p. ej. un fichero OpenSSH con 0 claves) o una lista de claves devuelven `invalid-key` (400), no una excepción. Además, `generate()` repite el sorteo si `ssh2` produce una clave que su propio parser rechaza (medido: 18 de 3000 ed25519, ≈0,6 %); antes eso era un 500 esporádico al dar de alta un servidor.
- **Texto plano con cifrado activo.** Con `QAAP_SECRETS_KEYS` configurado, una fila cuya clave no es un sobre `qaapenc:` no se abre (`invalid-key`): el registro nunca la escribió así.
- **Borrado real.** La conexión del registro usa `PRAGMA secure_delete = ON`: borrar un servidor sobrescribe la clave sellada y la huella en las páginas de SQLite. Las copias de seguridad y el WAL anteriores al borrado no entran en esta garantía.
- **Reemplazo de claves limitado.** 5 por servidor y día (`remote_ssh_key_regenerations`, ventana móvil de 24 h; las propuestas con clave inválida no cuentan). Al superarlo: 429 `remote-ssh-key-limit` y auditoría `remote.ssh.limit` con `limit=key-limit`.
- **Cuerpo JSON mal formado o demasiado grande.** Un middleware tras `json()` responde 400 (413 si excede 32 kB) `remote-ssh-invalid-input`, sin registrar el error ni su `.body` (que puede ser la clave que el usuario pegaba). La autenticación sigue yendo primero (401, o 404 con el flag apagado).
- **Direcciones de la plataforma y lista de bloqueo** (`qaap-remote-ssh-platform-addresses.ts`):
  - `QAAP_REMOTE_SSH_BLOCKED_ADDRESSES`: IP y CIDR (v4 y v6) separados por comas, que el validador rechaza como literales (`blocked-address`). Las entradas inválidas se ignoran.
  - En el plano de control con el flag activo (nunca en un tenant), al arrancar se resuelven `QAAP_PUBLIC_HOST`, `staging.<QAAP_PUBLIC_HOST>` y `QAAP_PUBLIC_ALIAS_HOSTS` (A y AAAA). Las IP resultantes se bloquean (`product-domain`) y los nombres de los alias se tratan como el dominio del producto. Caché de 10 min; el refresco se lanza en segundo plano desde el siguiente `check`, con un mínimo de 60 s entre intentos; si un nombre falla, conserva sus direcciones anteriores. Hasta que acaba la primera resolución solo rigen la lista y la IP literal de `QAAP_PUBLIC_HOST`.
  - **Para F2b:** `QaapRemoteSshPlatformAddresses.check(ip)` / `isBlocked(ip)` es síncrono y debe ejecutarse sobre la IP a la que resolvió el host del usuario, justo antes de conectar, junto a `QaapRemoteSshAddressClassifier` (DNS rebinding). El validador solo ve literales: un nombre cuyo DNS apunte a la plataforma lo corta únicamente esta comprobación (y Squid).
  - Nota: `203.0.113.0/24` ya es espacio de documentación y el clasificador lo rechaza siempre; los specs usan `203.0.114.x`.
- **Dueño = login + id numérico de GitHub (resuelto en F2b-1, tras #655).** Un login se puede renombrar y luego lo puede registrar otra persona, así que el registro ya no se fía del login solo:
  - **Sesión.** `QaapRemoteSshEndpoint.requireOwner` toma el id de `QaapAuthSessionUser.stableGithubId(session.user)`. Una sesión sin id (anterior a #655, que se rellena sola en segundo plano, GitLab, `QAAP_SKIP_AUTH`) recibe **403 `remote-ssh-github-id-required`** y no ve nada; nunca se recurre al login. Solo cuenta una sesión de navegador real, no un token de API.
  - **Filas.** Todas las operaciones del registro reciben `{ login, githubId }` y filtran por login **y** `owner_github_id`: una fila con otro id es invisible, inabrible e inmodificable (`not-found`). `QaapRemoteSshRegistry.owner` rechaza (`github-id-required`) cualquier id que no sea un entero positivo seguro.
  - **Clave sellada.** AAD `ssh:<login>:<githubId>:<hostId>:privateKey`: copiar el valor a la fila de otra cuenta, aunque tenga el mismo login, no lo descifra.
  - **Adopción única.** Las filas de F2a (solo login, AAD antiguo, `owner_github_id` NULL) las reclama la **primera** cuenta que llegue con ese login y un id: se abre la clave con el AAD antiguo, se vuelve a sellar con el nuevo y se escribe el id, todo en una transacción `BEGIN IMMEDIATE`. Si el re-sellado falla, se revierte todo y se reintenta; una clave que ya no abre se reclama igualmente pero queda ilegible (`invalid-key`) hasta que el dueño la sustituya. Tras la adopción no hay ninguna fila `NULL` de ese login, así que un login renombrado o reutilizado no hereda claves. Consecuencia: quien cambió de login antes de abrir Servers por primera vez tras el despliegue no recupera sus servidores (hay que volver a darlos de alta); es el lado seguro del compromiso.
  - **Migración.** Al abrir el fichero, una base de F2a se reconstruye una vez (SQLite no puede añadir una columna a un `UNIQUE`): se copia la tabla con `owner_github_id` NULL y se anota la versión 1 en `remote_ssh_migrations`. Una base nueva ya nace con la forma final.
  - **Tenant.** La petición firmada al tenant (`QaapRemoteSshTenantConnectRequest`) lleva `ownerGithubId` (el de la fila), dentro del cuerpo firmado con HMAC. `QaapRemoteSshTenantConnector` rechaza (400) una petición sin un id válido y, si el tenant conoce su cuenta (`QAAP_TENANT_GITHUB_ID`, opcional), una cuyo id sea otro. Nada pone aún esa variable al arrancar un tenant (`qaap-tenant-spawn-service.ts`, con invariantes de CI): hasta entonces la comprobación efectiva es la del plano de control, que solo envía el id de la fila de la cuenta con sesión.
  - **Sigue valiendo** `QAAP_REMOTE_SSH_ALLOWED_LOGINS` para limitar el despliegue, y la clave privada de un servidor sigue sin salir del plano de control.
- **La clave en memoria.** `QaapSecretCipher.decrypt` solo devuelve `string`; no existe una variante que descifre a `Buffer`. `openPrivateKey` crea el `Buffer` que el llamador pone a cero, pero la cadena intermedia vive hasta que el recolector de basura la libera. Es una limitación del cifrador compartido (no se ha tocado); si F2b necesita cerrarla, el cambio correcto es un `decryptToBuffer` en `qaap-persistence`.

**Estado de F2b-1 (rama `feat/remote-ssh-f2b1-egress`):** hecho todo lo de abajo salvo la terminal remota, con el dueño atado al id de GitHub (viñeta «Dueño» de «Estado de F2a») y un workflow de CI que ejecuta el `squid.conf` real (`.github/workflows/qaap-tenant-egress-squid.yml`); detalle y cómo probarlo en `docs/HANDOFF.md`. La credencial del proxy se **deriva** del secreto del tenant en lugar de entregarse como fichero `0400` (§3.1 decía fichero): mismo modelo de amenaza, sin canal nuevo. **Lo que quedaba para F2b (histórico):** listener SSH de Squid con proxy-auth y listas host:22 por tenant, el connection manager con `ssh2` (usa `QaapRemoteHostKeyVerifier` en el `hostVerifier` y `QaapRemoteHostKeyPolicy.serverHostKeyAlgorithms` en `algorithms.serverHostKey`), el paso de la clave descifrada del plano de control al tenant, la comprobación de la IP resuelta con `QaapRemoteSshAddressClassifier` (DNS rebinding), el flujo «confirmar huella» tras la primera conexión, el botón «Test connection» y la terminal remota.


**Endurecimiento de la salida SSH tras la revisión de seguridad de la PR #656 (hecho):**

- **Direcciones de la plataforma también en Squid.** `check()` del plano de control solo corre al registrar y al hacer el test; un nombre con TTL 0 podía resolver a la IP del VPS cuando Squid lo volvía a resolver. Ahora el plano de control escribe `ssh-platform-ips.txt` en el directorio por tenant (mismo mecanismo y montaje de solo lectura que `ssh-hosts.txt`, `ssh-ips.txt` y `ssh.htpasswd`) y `squid.conf` tiene `acl platform_dst dst "/etc/squid/tenant/ssh-platform-ips.txt"` con `http_access deny ssh_listener platform_dst` antes de los `allow`. Contenido: lo que resuelven `QAAP_PUBLIC_HOST`, `staging.<él>` y `QAAP_PUBLIC_ALIAS_HOSTS`, sus literales IP y las direcciones sueltas de `QAAP_REMOTE_SSH_BLOCKED_ADDRESSES` (`QaapRemoteSshPlatformAddresses.proxyAddresses()`).
  - Solo IP literales v4/v6, una por línea (`QaapRemoteSshEgressLists.renderPlatformAddresses`): `/`, `-`, espacios, `#`, zone id, nombres y las direcciones no especificadas (`0.0.0.0`, `::`) se rechazan con error y no se escribe nada. Primera línea: centinela `192.0.0.1`; la imagen trae un `ssh-platform-ips.default.txt` solo con el centinela para que Squid arranque sin montaje.
  - Orden de escritura en `QaapRemoteSshEgressWriter.apply`: todo se renderiza y valida primero; después `ssh-platform-ips.txt`, las listas y, al final, la credencial (nunca se permite un servidor antes de negar la plataforma). Se regenera en cada sync y también cuando un refresco DNS de los nombres de la plataforma cambia sus direcciones (`onDidChangeAddresses`), para los tenants que este proceso ya ha tocado, con `SIGHUP`.
  - **Límite conocido:** un rango CIDR de `QAAP_REMOTE_SSH_BLOCKED_ADDRESSES` más ancho que `/32` o `/128` no cabe en el fichero (solo literales): el plano de control lo sigue aplicando, Squid no, y el backend lo avisa en el log. Para que Squid también lo niegue hay que listar las direcciones sueltas.
- **Sin `maxconn`.** Squid cuenta `maxconn` por IP de origen en todos los listeners y todo el tenant sale por una IP, así que el `npm install` del agente (3128) bloqueaba «Test connection». El límite real está en el tenant (una conexión por servidor) y en el plano de control (6 tests por minuto por usuario). Esto sustituye la viñeta «`maxconn` en Squid» de §3.2.
- **`dstdomain -n`** en `ssh_hosts`: Squid no hace DNS inverso de una IP literal para ver si «es» un nombre registrado.
- **`private_or_special_dst` alineado con `QaapRemoteSshAddressClassifier`:** añadidos 192.0.2.0/24, 198.51.100.0/24, **203.0.113.0/24**, 192.88.99.0/24, ::/128, 64:ff9b::/96, 2001::/32, 2002::/16 y ff00::/8, y además 2001:2::/48, 2001:10::/28, 2001:20::/28, 2001:db8::/32 y 3fff::/20 (los demás rangos de documentación y ORCHID del clasificador). Decisión sobre 203.0.113.0/24: se deniega, porque el clasificador ya lo rechaza siempre y dejarlo abierto en Squid sería una diferencia sin motivo. Como el smoke test usaba esa red para su sshd, ahora usa `11.77.0.0/24`: un rango público que Squid no deniega y que solo existe como bridge local de Docker (ningún paquete sale del host). El spec `qaap-tenant-egress-squid-conf.spec.ts` lee la lista de `squid.conf` y la compara con el clasificador.
- **Smoke test (CI):** nuevos casos: una IP pública en `ssh-ips.txt` y en `ssh-platform-ips.txt` da 403; un nombre registrado que resuelve a ella da 403; al quitarla del fichero y enviar `SIGHUP` vuelve a dar 200 (la recarga relee el fichero en ambos sentidos).

**Pendiente para F2b-2 (no se ha hecho):**

- **Cortar sesiones al revocar.** Quitar un servidor o rotar su clave cierra el acceso nuevo (lista de Squid) pero no las sesiones SSH ya abiertas: hay que cerrarlas en el tenant y, si hace falta, matar los túneles abiertos del proxy.
- **Reintentar el sync si falla.** Hoy un fallo al escribir las listas tras una baja solo se registra; falta reintentar con retroceso (y una reconciliación al arrancar el plano de control que reescriba los ficheros de todos los tenants, no solo los que se tocan).
- **`QAAP_TENANT_GITHUB_ID` desde el orquestador.** El tenant solo exige que el servidor pertenezca a su cuenta si conoce su id de GitHub; el orquestador debe inyectarlo al crear el contenedor (hoy no lo hace).

---

## 0. Resumen ejecutivo

- `@theia/remote` funciona según el **modelo A**: sube Node y el backend entero de Theia al servidor y la ventana pasa a hablar con ese backend. Solo existe para Electron, y la app de escritorio de Qaap **ya lo incluye** (`examples/electron/package.json:90`). Tiene dos fallos de seguridad propios del upstream: **no verifica la host key** y arranca el backend remoto en **`0.0.0.0` sin autenticación**.
- Para qaaq.dev recomiendo el **modelo C**, un "host remoto ligero". El tenant mantiene la sesión SSH. En el servidor se instala un helper pequeño y autocontenido (Node + un solo `.js`), derivado del exec server del sandbox de tareas que ya existe. Ese helper da ficheros, watch, búsqueda, PTY, exec y puentes de puertos sobre **un único canal SSH multiplexado**. Los agentes CLI se ejecutan **en el servidor** a través de la costura de spawn actual (`QaapTenantSpawnService`). El Tool Gate, las conversaciones, el Work Hub y las aprobaciones se quedan en el tenant.
- Red en alojado: hoy es imposible, porque Squid solo admite `CONNECT` al 443 (`deploy/qaap-tenant-egress/squid.conf:13,36`). Propuesta: añadir un listener SSH a Squid, con proxy-auth (solo lo usa el backend, nunca el agente) y una lista exacta host:22 registrada por el dueño desde el plano de control. Las IP privadas y de metadatos ya se deniegan.
- Escritorio: la fase 1 endurece y activa el Remote-SSH de Theia (modelo A), que sale casi gratis. A medio plazo, el escritorio usa el mismo modelo C, de modo que haya una sola ruta de código y el Work Hub quede unificado.

---

## 1. Cómo funciona `@theia/remote` por dentro

`packages/remote/package.json` declara solo `frontendElectron: lib/electron-browser/remote-frontend-module` y `backendElectron: lib/electron-node/remote-backend-module`. En el navegador no se carga nada.

### Flujo (backend local de Electron = "local backend")

1. **Comando** `SSH: Connect to Host…` (`electron-browser/remote-ssh-contribution.ts`). El navegador pide host y usuario por QuickInput y llama por RPC a `RemoteSSHConnectionProvider.establishConnection()`.
2. **Conexión SSH** (`electron-node/ssh/remote-ssh-connection-provider.ts`):
   - `establishSSHConnection()` usa `ssh2.Client`. Lee `~/.ssh/config` con `ssh-config` y las identidades de `~/.ssh/*` con `ssh-identity-file-collector.ts`.
   - `getAuthHandler()` prueba publickey (pide la passphrase por QuickInput), luego password y luego keyboard-interactive. QuickInput es un proxy RPC hacia el frontend, porque el servicio está en un `ConnectionContainerModule` (`remote-backend-module.ts`).
   - **No hay `hostVerifier`** en `.connect({...})` (línea 177): acepta cualquier host key, así que queda expuesto a MITM. Confirmado también con `git grep hostVerifier` (0 resultados).
   - `RemoteSSHConnection` implementa `RemoteConnection` (`remote-types.ts`):
     - `exec`: `client.exec`, que entrecomilla con `"…"`; un escapado frágil.
     - `execPartial`: con pty, y resuelve cuando un tester encuentra el patrón.
     - `copy`: SFTP `put` sobre el mismo cliente.
     - `forwardOut(socket)`: `direct-tcpip` a `127.0.0.1:remotePort`.
3. **Setup** (`electron-node/setup/remote-setup-service.ts`):
   1. detecta SO y arquitectura con `uname`;
   2. crea `~/.<app>-<version>-remote`;
   3. instala Node `22.20.0` (`remote-node-setup-service.ts`, `REMOTE_NODE_VERSION`). Lo descarga **en local** desde nodejs.org y lo sube por SFTP;
   4. empaqueta en tar.gz lo que declaran las `RemoteCopyContribution` y lo sube:
      - `MainCopyContribution` copia `package.json`, `lib/backend/**/*.js`, `lib/frontend` y `lib/webview`;
      - las dependencias nativas (`RemoteNativeDependencyContribution`) llegan con `AppNativeDependencyContribution`, que descarga `native-dependencies-<os>-<arch>.zip` de **las releases de eclipse-theia** (`app-native-dependency-contribution.ts:32`), elegidas por `THEIA_VERSION`;
   5. arranca `node lib/backend/main.js --hostname=0.0.0.0 --port=0 --remote` (líneas 107 y 117) y lee el puerto de stdout. **El backend remoto escucha en todas las interfaces del servidor del usuario sin autenticación.** `forwardOut` solo necesita `127.0.0.1`.
4. **Proxy local** (`remote-proxy-server-provider.ts`): `net.createServer().listen(0)`. Cada socket se reenvía con `remote.forwardOut(socket)`. `RemoteConnectionService` registra la conexión por puerto local.
5. **Recarga**: `AbstractRemoteRegistryContribution.openRemote()` (`remote-registry-contribution.ts:35`) recarga la ventana o abre otra con `?port=<proxy>&localPort=<original>`. Desde ese momento **todo** el frontend habla con el backend remoto: ficheros, terminales, plugins, Work Hub y agentes.
6. **Extras**:
   - `RemoteStatusService` (barra de estado);
   - `RemoteAutoShutdownService` apaga el backend remoto al quedarse sin conexiones;
   - port forwarding (`remote-port-forwarding-provider.ts` y widget);
   - `local-backend-services.ts` expone el disco local como `localfile://` mientras estás en remoto;
   - `RemoteUserStorageContribution` mantiene los settings de usuario en local;
   - `remote-electron-file-dialog-service.ts`.
7. `remote-wsl` y `dev-container` reutilizan la misma maquinaria `RemoteConnection` y el mismo setup.

### Qué se reutiliza y qué no

| Pieza | Electron | Navegador / qaaq.dev |
|---|---|---|
| `ssh2`, `ssh2-sftp-client`, `ssh-config` (deps) | Sí | Sí, como librerías en un paquete `qaap-*` del backend |
| `RemoteSSHConnectionProviderImpl` | Sí, con un subclass para la host key | No: lee `~/.ssh` del backend, usa QuickInput y no tiene TOFU |
| `RemoteSetupService` (Node + backend completo) | Sí, con un subclass para `127.0.0.1` y para copiar los ficheros de Qaap | No: instala un backend completo por usuario en su servidor y rompe el enrutado del tenant (ver §2-A) |
| `RemoteNodeSetupService` (descarga de Node por plataforma) | Sí | La lógica sí; importar desde `electron-node/` en `node/` viola la estratificación, así que hay que copiarla (unas 100 líneas) |
| Proxy y recarga con `?port=` | Sí | No: el navegador no elige el puerto, porque el router del plano de control enruta por login |
| Port forwarding UI | Sí | Se sustituye por la tabla de rutas de preview del tenant (`qaap-tenant-preview-route-table.ts`) |
| `MainCopyContribution` | **Incompleta para Qaap** | — |

Notas de la última fila:

- **No copia** los ficheros que los paquetes `qaap-*` resuelven con `findQaapPackageFile` (`node_modules/@theia/qaap-*/{lib,resources}`: hooks del Tool Gate, skills, helpers del sandbox; `electron-builder.yml` los incluye a mano).
- **No copia los plugins** (`--plugins=local-dir:../../plugins`): ningún paquete registra `RemoteCopyContribution` (`git grep` vacío fuera de `packages/remote`).
- Las dependencias nativas se bajan de eclipse-theia para `v1.73.0`. Hay que verificar que ese asset existe para nuestro `THEIA_VERSION`; si no, alojarlas nosotros.

---

## 2. Opciones de arquitectura para qaaq.dev

Contexto alojado:

- el navegador habla con el router del plano de control, que enruta a un backend por tenant (Docker rootless, root sin DAC_OVERRIDE);
- los agentes corren como `qaap-agent` o en sandboxes de tarea (`docker exec` a través de `QaapTenantSpawnService`);
- la salida pasa por Squid con allowlist (solo `CONNECT` a 443 y denegación de IP privadas);
- el estado (conversaciones, aprobaciones, Tool Gate, PR de tareas) vive en el SQLite del tenant.

### (A) Modelo Theia: backend de Qaaq en el servidor del usuario y el tenant hace de proxy

- **Cómo**: el backend del tenant sigue los pasos 2 a 4 de §1 y el router manda las conexiones RPC/WS de ese navegador al proxy del tenant, que las reenvía al backend remoto.
- **Complejidad**: muy alta.
  - El router y la autenticación por aserción HMAC suponen un backend por login. Un backend remoto no puede validar esas aserciones sin recibir el secreto del tenant, y no se lo podemos dar al servidor del usuario.
  - Habría que reescribir la selección de backend por pestaña.
- **Agentes**: corren en el servidor, con el runner completo de Qaaq allí. Pero el runner alojado asume tenant: uid-drop, sandbox, broker, cuotas, tokens del gate y credenciales de harness del HOME del tenant. Se necesitaría un tercer "modo de runtime".
- **Tool Gate y aprobaciones**: viven en el backend remoto. El estado de aprobación y la auditoría quedan en el servidor del usuario, fuera de nuestro control.
- **Rendimiento**: el mejor para el IDE, porque todo es local al servidor.
- **Dependencias en el servidor**: Node 22 (~100 MB) + backend de Qaaq + nativas + recursos `qaap-*` + plugins, con cientos de MB por versión. Además hay un backend de larga vida por usuario consumiendo RAM en su servidor.
- **Proyectos y worktrees**: fragmentación. El Work Hub de esa ventana solo ve el estado remoto, así que no hay sidebar con proyectos locales y remotos juntos y se rompe "un repo = una tarjeta". Cada versión de Qaaq exige reinstalar.
- **Veredicto**: no sirve para alojado. Sirve para escritorio a corto plazo (§4).

### (B) Servidor como destino de ejecución con primitivas SSH crudas

- **Cómo**:
  - el tenant mantiene un `ssh2.Client`;
  - un `FileSystemProvider` sobre SFTP con esquema `qaap-ssh://<hostId>/<ruta>`;
  - terminales como canales `shell` con pty;
  - agentes con `client.exec('cd <cwd> && claude …')`;
  - preview con `forwardOut`.
- **Complejidad**: media al principio y alta al final. SFTP no tiene **watch**, búsqueda ni git, así que:
  - el explorador y el editor necesitan sondeo;
  - ripgrep, `vscode.git` y los language servers del plugin host corren en el tenant sobre `file://` y no ven `qaap-ssh://`;
  - todo el `execFile('git', …)` y `fs.*` del runner sobre el cwd (checkpoints, diff, rewind, worktrees, PR de tarea, contexto de repo) tendría que reescribirse como `exec` remoto suelto.
- **Agentes**: corren en el servidor. Un `exec` SSH muere con la conexión (SIGHUP), así que un corte o el reaper del tenant matan el turno.
- **Tool Gate**:
  - los hooks remotos llaman al gate con un reverse port-forward (`forwardIn`), que depende de `AllowTcpForwarding` del sshd;
  - si el hook falla, Codex **deja pasar** la herramienta salvo con exit 2 (`doc/qaap-codex-tool-gate.md`). Hay que ser fail-closed a mano.
- **Rendimiento**: malo para árboles grandes, porque cada `stat` es un viaje de ida y vuelta (navegador → plano de control → tenant → Squid → servidor).
- **Dependencias en el servidor**: ninguna (sshd + subsistema SFTP) más las CLI de agente.
- **Encaje**: bueno, porque el estado queda en el tenant y el Work Hub sigue unificado. La deuda está en todas las rutas que dan por hecho que el cwd es local.

### (C) Recomendada: "host remoto ligero", B + un helper autocontenido multiplexado

Es la idea de Zed Remote y de VS Code Server, pero con la UI y el estado en el tenant. Reutiliza un diseño que ya probamos en producción: el **exec server del sandbox de tareas**.

- `qaap-task-sandbox-exec-server.ts` está pensado para copiarse solo: usa solo built-ins de Node y no depende de `tslib`.
- `qaap-task-sandbox-exec-protocol.ts` define tramas `[tipo u8][len u32][payload]` para:
  - exec, stdin, stdin EOF, señal, resize de tty, salida y error;
  - `connect`, que es un puente de puerto, la base de la preview;
  - `ports` y `ping`.
- `qaap-task-sandbox-exec-client-main.ts` es el proceso local que se hace pasar por el proceso remoto: código de salida, señales y kill.

Diseño:

1. **Transporte**: una sesión SSH por host y usuario Qaaq, abierta por el backend del tenant con `ssh2` y su opción `sock`, a través del proxy de salida (§3). Sobre ella, **un canal `exec`** ejecuta `~/.qaaq-server/<ver>/node ~/.qaaq-server/<ver>/qaap-remote-host.js attach`. Ese único canal multiplexa todas las operaciones (sesiones lógicas por id). No hace falta port forwarding en el sshd del usuario.
2. **Helper remoto** (`qaap-remote-host`):
   - es un daemon `setsid` con un socket unix `0600` en `~/.qaaq-server/run/<hash>.sock`, y `attach` lo puentea a stdio. Así los procesos (turnos de agente, dev servers, terminales) **sobreviven a cortes**, con un ring buffer de salida para re-attach;
   - operaciones de fichero: `stat`, `readdir`, `read`, `write`, `rename`, `delete`, `mkdir`, `watch` (`fs.watch` recursivo o inotify);
   - búsqueda: `rg` si existe, con `grep -r` de respaldo;
   - `exec` y `tty`, iguales que el exec server;
   - `connect host:port`, para preview y LSP;
   - `git`, que es exec, pero con una API de lote para status y diff;
   - **gate relay**: los hooks de agente en el servidor hablan con el socket local y el helper reenvía la decisión al tenant por el canal. Si el canal cae, responde *deny*.
3. **Tenant** (nuevo paquete `qaap-remote`, ver §5):
   - `QaapRemoteHostRegistry` (hosts, claves, known_hosts);
   - `QaapRemoteConnectionManager` (una sesión por host, reconexión con backoff, ping);
   - `QaapRemoteFileSystemProvider` (esquema `qaap-remote`), registrado como `FileSystemProvider` y proxificado al navegador como `RemoteFileSystemProvider`. Respeta el aislamiento: solo hosts del login de la conexión RPC, igual que `QaapTenantDiskFileSystemProvider`;
   - **placement "remote" en la costura de spawn**: `QaapTenantSpawnService.spawn()/spawnArgvPrepared()` ya convierte un spawn en `docker exec … run` cuando un sandbox es dueño del cwd. Con un cwd `qaap-remote://<host>/…`, lo convierte en `node qaap-remote-exec-client.js <request-file>`, que habla con el connection manager por un socket unix privado del backend. El runner, los adaptadores de harness, las terminales (`qaap-terminal-placement.ts`) y la preview no cambian de forma de proceso.
4. **Rutas "cwd local"**: las llamadas `fs` y `git` del runner sobre el cwd pasan a una interfaz `QaapWorkspaceFs` / `QaapWorkspaceExec`, con implementación local (la actual) y remota (el helper). Es el trabajo grueso y se hace por fases (§5).

- **Complejidad**: media-alta, pero incremental, y la parte difícil (protocolo de exec, señales, tty, puentes) ya existe.
- **Agentes**: corren en el servidor, junto a los ficheros, con herramientas nativas rápidas. Sobreviven a cortes gracias al daemon. El estado del turno, el transcript y las aprobaciones viven en el tenant.
- **Tool Gate y aprobaciones**:
  - siguen decidiéndose en `QaapToolGateService` del tenant;
  - los overlays de hooks (Claude `settings.json`, Codex `hooks.json` + trust) se escriben en el servidor dentro de un directorio temporal `0700` del helper, con el mismo principio fail-closed;
  - los proyectos remotos llevan una marca `remote` para endurecer la política por defecto, por ejemplo pedir aprobación para comandos destructivos y red;
  - el sandbox de tareas **no** aplica en el servidor; se puede sustituir opcionalmente por un devcontainer remoto más adelante.
- **Rendimiento**: bueno. Una sola sesión TCP, operaciones en lote, watch nativo y búsqueda en el servidor; el agente no paga latencia por herramienta. La UI paga un RTT extra (tenant ↔ servidor) en abrir y guardar ficheros.
- **Dependencias en el servidor**: Node 22 (se sube igual que Theia, ~30 MB comprimido, una vez por versión de Node; si hay `node ≥ 22` en el sistema, se puede usar) + `qaap-remote-host.js` (~100 KB) + las CLI de agente que el usuario quiera (detectadas; se ofrece instalar con su consentimiento). Instalación en `~/.qaaq-server/`, sin root. Plataformas: Linux x64/arm64 primero, macOS después y Windows fuera de alcance.
- **Proyectos y worktrees**:
  - identidad `ssh:<hostId>:<ruta-abs>`;
  - si el repo remoto tiene `origin` en GitHub, la tarjeta es **la del repo de GitHub** y el servidor aparece como **ubicación** (igual que el clon de escritorio y los worktrees, según `sidebar-never-duplicate-projects`). Sin `origin` de GitHub, tarjeta propia;
  - los worktrees de tarea se crean **en el servidor** (`~/.qaaq-server/worktrees/<repo>/<thread>`) con git remoto.

### (C') Variante: túnel saliente desde el servidor (modelo VS Code Tunnels / Coder)

Es el mismo helper, pero arrancado con un token de un solo uso (`curl https://qaaq.dev/install.sh | sh -s -- --token …`). **Abre él** un WSS hacia qaaq.dev y el plano de control lo enruta al tenant.

- Ventajas: elimina toda salida TCP/22 desde nuestra infraestructura (cero SSRF y cero escaneo de puertos) y funciona detrás de NAT.
- Inconvenientes: no es "SSH" para el usuario, necesita un endpoint público nuevo en el plano de control y un proceso que el usuario mantiene vivo.
- Encaja como **fase posterior** con el mismo protocolo: solo cambia el transporte.

### Comparativa

| | A (Theia) | B (SSH crudo) | **C (helper)** | C' (túnel) |
|---|---|---|---|---|
| Complejidad alojado | Muy alta | Media al inicio, alta al final | Media-alta, incremental | C + endpoint WSS |
| Agentes en el servidor | Sí (runner remoto) | Sí, mueren con el corte | **Sí, sobreviven** | Sí |
| Tool Gate y auditoría en Qaaq | No | Sí (port-forward frágil) | **Sí (relay en el canal)** | Sí |
| Watch y búsqueda | Sí | No (sondeo) | **Sí** | Sí |
| Instalación en el servidor | Cientos de MB por versión | Nada | Node + 100 KB | Node + 100 KB + servicio |
| Work Hub unificado / 1 repo = 1 tarjeta | No | Sí | **Sí** | Sí |
| Exposición de red de Qaaq | SSH saliente | SSH saliente | SSH saliente | **Ninguna** |

**Recomendación: C** para qaaq.dev (y a medio plazo también para escritorio), con **C' como segundo transporte** más adelante. Razones:

1. es la única opción que mantiene el Work Hub, las conversaciones, el Tool Gate y la auditoría en Qaaq y deja trabajar a los agentes junto a los ficheros;
2. reutiliza el protocolo y la costura de spawn ya endurecidos para el sandbox de tareas;
3. no exige permisos especiales en el sshd del usuario (sin forwarding) ni root;
4. la superficie que instala es mínima y versionable.

---

## 3. Seguridad y red en alojado

### 3.1 Salida de la conexión SSH

Hoy está bloqueada:

- Squid: `acl SSL_ports port 443` y `http_access deny CONNECT !SSL_ports`;
- los contenedores del tenant, con el proxy activo, no tienen bridge de salida directa (`doc/qaap-ci-invariants.md`).

Propuesta, sin abrir TCP crudo al tenant:

- **Listener SSH en el Squid del tenant** (`http_port 3129` con `myportname ssh_listener`), con reglas *antes* del bloque actual:
  - `acl ssh_hosts dstdomain "/etc/squid/tenant/ssh-hosts.txt"` y `acl ssh_ips dst "/etc/squid/tenant/ssh-ips.txt"` (IP públicas literales, que los usuarios de SSH usan mucho);
  - `acl ssh_port port 22`;
  - `allow CONNECT ssh_listener ssh_port (ssh_hosts|ssh_ips) !private_or_special_dst ssh_auth`, y `deny ssh_listener all`.
- **Proxy-auth (`ssh_auth`)**: una credencial por tenant generada por el plano de control (htpasswd en el montaje de solo lectura `/etc/squid/tenant/`). Al backend le llega en un fichero `0400` de root. El agente (`qaap-agent`, otro uid) y los sandboxes no la pueden leer, así que **el agente no puede abrir TCP/22 aunque conozca el host**.
- **Escritura de las listas**: las escribe solo el plano de control, con el mismo mecanismo que `QaapTenantEgressAllowlist`:
  - fichero con rename y centinela `.invalid`, `SIGHUP` a Squid;
  - endpoint de sesión de navegador del dueño en `isControlPlanePath`;
  - validación con `QaapTenantEgressHostValidator`, más una variante que admite IP públicas literales, rechaza privadas, reservadas y de metadatos, y comprueba también la IP resuelta.
- **Puertos**: 22 en v1. Los puertos personalizados (p. ej. 2222) van en un fichero por puerto, para no hacer el producto cartesiano host × puerto.
- **Alternativa**: un contenedor `qaap-ssh-egress` propio, es decir, un proxy CONNECT mínimo con allowlist host:puerto exacta, IP resuelta y fijada, límites de tasa y auditoría. Da más control (tasa por destino) a cambio de un contenedor más por tenant. Recomiendo empezar con Squid y pasar a esto si hacen falta límites finos.
- **Bastión central de Qaaq**: lo descarto. Concentraría las sesiones de todos los tenants en un proceso compartido, con más radio de impacto.

### 3.2 Anti-abuso (SSRF, escaneo, fuerza bruta)

- **SSRF y redes internas**: Squid ya niega tras resolver DNS `127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 (metadatos), 100.64/10, fc00::/7…` (`private_or_special_dst`) y las direcciones de la plataforma (`platform_dst`, fichero `ssh-platform-ips.txt`), y eso cubre DNS rebinding porque comprueba la IP a la que conecta. Además:
  - el validador rechaza `localhost`, `.internal` y `.local`, `qaaq.dev`, `QAAP_PUBLIC_HOST` y sus alias, las IP a las que resuelven y las de `QAAP_REMOTE_SSH_BLOCKED_ADDRESSES` (ver «Endurecimiento tras la revisión de seguridad de F2a»);
  - el guard de loopback del host (`qaap-tenant-loopback-guard`) sigue vigente.
- **Escaneo de puertos**: solo se llega a host:22 registrados, con un máximo de 10 hosts por usuario. Dar de alta un host requiere sesión de navegador y confirmación de la huella (TOFU), con un límite de 10 altas al día por usuario.
- **Fuerza bruta contra terceros**:
  - las contraseñas no se reintentan solas: como mucho 3 intentos de auth por conexión;
  - un circuito por host corta tras 5 fallos en una hora;
  - auditoría `remote.ssh.connect` (login, hostId, resultado, huella) en el log JSON existente (`QAAP_AUDIT_LOG_*`);
  - sin `maxconn` en Squid (cuenta por IP de origen e incluye el 3128; ver «Endurecimiento de la salida SSH»): el límite está en el tenant y en el plano de control (6 tests por minuto).
- **Reputación de IP**: todo sale con la IP del VPS. Esto debe ir en los términos de uso y conviene tener una alerta por tasa de fallos.

### 3.3 Verificación de la host key (TOFU)

- `hostVerifier` de `ssh2` con hash SHA256, presentado como `SHA256:…` igual que OpenSSH.
- **Primera conexión**: el backend aborta y devuelve la huella y el tipo de clave a la UI. El usuario confirma (se recomienda comparar con `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) y se guarda en `known_hosts` por usuario y host.
- **Huella distinta**: bloqueo duro con aviso tipo OpenSSH. Solo se puede "olvidar la clave" desde Ajustes, con confirmación.
- En escritorio hay que corregir el mismo agujero del upstream (§4).

### 3.4 Credenciales

- **Por defecto, Qaaq genera un par ed25519 por usuario** (`ssh2.utils.generateKeyPairSync('ed25519')`). La UI muestra la línea pública lista para `~/.ssh/authorized_keys`, con comentario `qaaq:<login>` y la opción `restrict` sugerida (sin agent forwarding).
- Opcionalmente se puede **importar** una clave privada (con passphrase, que se pide en cada conexión o se guarda si el usuario lo marca) o usar **contraseña** (sin guardar por defecto; se pide en cada conexión).
- **Almacenamiento**:
  - en el SQLite del plano de control (`@theia/qaap-persistence`), sellado con `QaapSecretCipher` (AES-256-GCM) y AAD `ssh:<login>:<githubId>:<hostId>:<campo>`, igual que el registro de MCP de usuario (`user-mcp/qaap-user-mcp-registry.ts`, `qaap-user-mcp-key-store.ts`);
  - la clave **solo se descifra para la conexión**: el plano de control la entrega al backend del tenant por el canal interno autenticado;
  - vive en memoria del proceso backend (root del tenant), solo durante el handshake, y el llamador pone a cero el `Buffer` (la cadena intermedia del cifrador compartido no se puede borrar; ver el endurecimiento de F2a). **Nunca** se escribe en el disco del tenant ni en el entorno de un hijo, y nunca llega al agente: otro uid, que no puede leer `/proc/<pid>/environ` ni la memoria del backend.
- **Revocación**: borrar el host borra la clave y el known_host. "Regenerar clave" invalida la anterior.

### 3.5 Aislamiento entre tenants y alcance del agente

- La sesión SSH existe solo en el backend de ese tenant. El registro filtra por login normalizado y el FS provider comprueba el login de la conexión RPC.
- La credencial de Squid es del tenant y las listas de Squid son de ese tenant.
- **Lo que el agente puede hacer**: lo mismo que el usuario SSH en su servidor (es la naturaleza de Remote-SSH). No puede:
  - abrir conexiones nuevas (sin credencial de proxy ni claves);
  - leer la clave privada;
  - saltar a otros hosts del registro, ni a otro host distinto del de su proyecto (el spawn remoto está ligado a `hostId` del cwd).
- **Credenciales LLM en el servidor**:
  - por defecto, el agente usa el login o la clave que el usuario tenga en su servidor;
  - las claves BYOK del usuario solo se inyectan en el entorno del turno remoto con consentimiento explícito por host;
  - **las credenciales gestionadas por Qaaq nunca se envían al servidor**. Para eso se puede usar un proxy LLM vía el canal (base URL apuntando al helper), como pregunta abierta.
- **Recomendación**: aviso en la UI de que la ejecución remota no lleva el sandbox de Qaaq; usuario SSH dedicado y sin sudo.

---

## 4. Escritorio (Electron)

**Hay una app de escritorio real**:

- `examples/electron` (productName `Qaap`, appId `dev.qaaq.desktop`);
- se publica con `.github/workflows/qaap-desktop-release.yml` (tags `desktop-vX.Y.Z`, instaladores sin firmar para macOS, Windows y Linux; `doc/qaap-desktop-release.md`);
- auto-update en `packages/qaap-product/src/electron-main/qaap-desktop-updater.ts`;
- ya depende de `@theia/remote`, `@theia/remote-wsl` y `@theia/dev-container` (`examples/electron/package.json:63,90,91`), así que **`SSH: Connect to Host…` ya está en el bundle**, aunque sin probar con Qaap.

Qué falta, todo en `packages/qaap-remote` (sin tocar upstream), en dos tramos.

**Corto plazo (modelo A endurecido)**:

1. **Host key**: subclass de `RemoteSSHConnectionProviderImpl`.
   - Sobrescribe `establishSSHConnection` para pasar `hostVerifier`: TOFU con huella en QuickInput y lectura de `~/.ssh/known_hosts` con `ssh2`; si la huella cambia, se rechaza.
   - Se rebindea en un `ConnectionContainerModule` propio, que admite `rebind` (`connection-container-module.ts:30`).
2. **Bind local**: subclass de `RemoteSetupService.startApplication` con `--hostname=127.0.0.1` y la regex del puerto adaptada.
3. **Ficheros de Qaap**: un `RemoteCopyContribution` que copie `node_modules/@theia/qaap-*/{package.json,lib,resources}` (lo mismo que `electron-builder.yml`) y los plugins integrados. La lista exacta se decide al probarlo.
4. **Nativas**: comprobar que existe `native-dependencies-*` para nuestro `THEIA_VERSION`. Si no, `RemoteNativeDependencyContribution` propio que apunte a assets de la release `desktop-v*`, construidos en el workflow de escritorio.
5. **Runtime remoto**: el backend remoto arranca con `--remote` y debe comportarse como "escritorio sin UI local":
   - keytar sin sesión gráfica, que ya cae al fichero `0600` de `qaap-harness-env-secret-store.ts`;
   - Seatbelt (`qaap-desktop-task-sandbox.ts`), que es solo macOS: en un Linux remoto, apagado;
   - revisar `isQaapHarnessLaunchOverrideRuntime()`.
6. **Work Hub**: una sección "Servidores" en la sidebar que lista los hosts de `~/.ssh/config` y los guardados. "Abrir" llama a `remote.ssh.connect` en **ventana nueva**. En esa ventana el Work Hub muestra el estado del servidor (proyectos, conversaciones y agentes ejecutándose allí), que es el modelo de VS Code.

**Medio plazo (convergencia con C)**:

- el backend local de Electron actúa como "tenant de un usuario": el mismo `qaap-remote` con sesión SSH local (lee `~/.ssh` y `ssh-agent`), el mismo helper y el mismo placement remoto;
- el host remoto aparece **como proyecto** en el Work Hub local, junto a los locales;
- en escritorio no hace falta Squid (no aplica la validación SSRF, o solo como aviso).

---

## 5. Plan por fases

Todo detrás de flags, con un PR pequeño por bloque, `ci:full` cuando toque specs con ficheros, sockets o rutas temporales (`CLAUDE.md`), y `node scripts/qaap-package-graph-check.js` y el drift check en verde.

**Paquete nuevo `packages/qaap-remote`**:

- `src/common`: protocolo y tipos;
- `src/node`: registro, connection manager, FS provider, placement;
- `src/browser`: UI de servidores y onboarding;
- `src/electron-*`: subclases de `@theia/remote`;
- `resources/qaap-remote-host.js`: helper compilado y autocontenido.

Capa: entre `qaap-shared-core` y `qaap-work-hub`. La integración con el runner necesita además una costura en `qaap-cloud-workspace`, con un contrato estructural para no crear ciclos.

### F1 — Escritorio: Remote-SSH de Theia endurecido (útil por sí sola)

- **Entregable**: en la app de escritorio, `SSH: Connect to Host…` funciona contra un Linux x64/arm64 con TOFU, backend en `127.0.0.1` y los ficheros de Qaap copiados. Más un acceso "Servidores" en la sidebar del Work Hub que abre ventana remota.
- **Ficheros**:
  - `qaap-remote/src/electron-node/{qaap-remote-ssh-connection-provider.ts,qaap-remote-setup-service.ts,qaap-remote-copy-contribution.ts,qaap-known-hosts.ts}`;
  - `src/electron-browser/qaap-remote-servers-contribution.ts`;
  - dependencia en `qaap-product`.
- **Flag**: preferencia `qaap.remote.ssh.enabled` (por defecto on en escritorio).
- **Riesgos**:
  - assets nativos de `v1.73.0`;
  - tamaño del tar (minutos en la primera conexión);
  - módulos Qaap que asumen escritorio local;
  - Work Hub en ventana remota sin probar.
- **Pruebas**:
  - spec del verifier, que debe rechazar si la huella cambia;
  - E2E local con `linuxserver/openssh-server` en Docker: conectar, abrir carpeta, terminal, un turno de Claude en remoto;
  - comprobar con `ss -ltn` en el servidor que el backend escucha en `127.0.0.1`.

### F2 — Alojado: servidores, claves, salida SSH y terminal remota (útil por sí sola)

- **Entregable**: en qaaq.dev, Ajustes → Servidores:
  - alta de host (host, usuario y, de momento, puerto 22);
  - par ed25519 generado y línea de `authorized_keys`;
  - "Probar conexión" con confirmación de huella;
  - **terminal remota** (canal shell con pty) desde el Work Hub o el IDE.
- **Ficheros**:
  - plano de control: `qaap-remote-host-registry.ts`, `qaap-remote-host-endpoint.ts` en `isControlPlanePath`, `qaap-remote-ssh-egress-list.ts`;
  - Squid: listener 3129, ACL `ssh_*` y htpasswd en `deploy/qaap-tenant-egress/`;
  - CI de Squid (`.github/workflows/qaap-tenant-egress-squid.yml`, no requerido): `squid -k parse` con el `squid.conf` real en la imagen de deploy y `deploy/qaap-tenant-egress/smoke-test.sh` (Squid con los flags de producción + un sshd real: credencial correcta llega al sshd, sin credencial 407, fuera de la allowlist o IP privada/de plataforma 403, y las listas se releen con `SIGHUP`);
  - orquestador: montaje y credencial;
  - tenant: `qaap-remote-connection-manager.ts`, `qaap-remote-terminal-placement.ts` (una terminal con placement `remote:<hostId>` lanza un exec-client local que abre el canal shell).
- **Flags**: `QAAP_REMOTE_SSH=1` (plano de control y tenant) y `QAAP_REMOTE_SSH_ALLOWED_LOGINS`.
- **Riesgos**:
  - cambio de Squid, que exige recrear los proxies una vez, como pasó con el allowlist;
  - IP de salida compartida;
  - custodia de claves (revisión de seguridad con deep-reasoner + Codex antes de fusionar).
- **Pruebas en staging**:
  - desde el tenant, `curl --proxy …:3129` sin credencial debe fallar;
  - con credencial a un host no registrado: 403;
  - a `169.254.169.254:22` y a `10.x:22`: 403;
  - a un host público de prueba registrado: OK;
  - como `qaap-agent`: sin acceso a la credencial;
  - TOFU con cambio de clave: bloqueo.
  - Hace falta **un host SSH público de pruebas** (una VM pequeña), porque Squid niega las IP privadas.

### F3 — Helper remoto y ficheros: abrir una carpeta del servidor como proyecto

- **Entregable**:
  - bootstrap (detección de plataforma, subida de Node y de `qaap-remote-host.js` a `~/.qaaq-server/`, daemon y `attach`);
  - `QaapRemoteFileSystemProvider` (`qaap-remote://`) con watch;
  - búsqueda en el servidor;
  - tarjeta de proyecto (identidad `ssh:` o ubicación bajo la tarjeta GitHub);
  - explorador y editor del IDE sobre el remoto;
  - terminales en el cwd del proyecto.
- **Ficheros**:
  - `qaap-remote/src/node/{qaap-remote-bootstrap.ts,qaap-remote-host-protocol.ts,qaap-remote-file-system-provider.ts}`;
  - `qaap-remote/src/remote-host/qaap-remote-host.ts`, que extiende el diseño de `qaap-task-sandbox-exec-server.ts` (spec de compatibilidad de protocolo como `qaap-task-sandbox-exec.spec.ts`);
  - en `qaap-shared-core`: identidad de clon y dedup para `ssh:` y ubicaciones.
- **Flag**: `QAAP_REMOTE_PROJECTS=1`.
- **Riesgos**:
  - componentes que asumen `file://`: Monaco funciona con cualquier esquema, pero search-in-workspace, `vscode.git` y los LSP del plugin host no, así que en esta fase el proyecto remoto es "editor + terminal + búsqueda propia";
  - regla de tarjeta única;
  - versionado del helper (versión en la ruta y sustitución atómica).
- **Pruebas**:
  - E2E con openssh en Docker en modo no estricto, en local;
  - staging: abrir un repo de 10k ficheros, medir el tiempo de listado y de abrir y guardar, matar la sesión TCP y comprobar que reconecta y que el watch sigue.

### F4 — Agentes en el servidor

- **Entregable**: el composer del Work Hub lanza Claude Code, Codex, OpenCode o Pi **en el servidor**:
  - placement remoto en `QaapTenantSpawnService`, con exec-client local y protocolo reutilizado;
  - overlays de hooks del Tool Gate escritos por el helper y relay del gate por el canal, fail-closed;
  - detección de CLI instaladas y versión, con instrucciones o instalación consentida;
  - turnos que sobreviven a cortes, re-attach y busy-probe del tenant para que el reaper no lo duerma con turnos remotos vivos.
- **Ficheros**:
  - `qaap-cloud-workspace/src/node/qaap-tenant-spawn-service.ts`: una rama de placement detrás de una interfaz `QaapRemoteSpawnTarget` inyectada desde `qaap-remote`;
  - `qaap-remote/src/node/{qaap-remote-exec-client-main.ts,qaap-remote-gate-relay.ts}`;
  - adaptadores de harness: las rutas de overlay pasan por `QaapWorkspaceFs`.
- **Flag**: `QAAP_REMOTE_AGENTS=1`.
- **Riesgos**:
  - CI invariants de spawn y terminales (leer `doc/qaap-ci-invariants.md` antes de tocar `qaap-tenant-spawn-service.ts`);
  - trust de hooks de Codex (el hash no es contrato público; el probe debe ejecutarse en el servidor);
  - credenciales LLM (§3.5).
- **Pruebas**:
  - golden corpus del Tool Gate sin cambios;
  - E2E con un turno real por CLI (editar un fichero, ejecutar un comando que el gate debe pedir y denegarlo);
  - cortar el canal a mitad de turno: el hook falla en *deny* y, al reconectar, el transcript continúa.

### F5 — Git, worktrees, diff review y PR de tarea en remoto

- **Entregable**:
  - `QaapWorkspaceExec` remoto para checkpoints, diff, rewind y contexto de repo;
  - worktrees de tarea en el servidor;
  - diff review y PR de tarea (`git push` desde el servidor con sus credenciales, o un token de GitHub de Qaaq por consentimiento; pregunta abierta).
- **Ficheros**: en `qaap-cloud-workspace`, un barrido de `execFile('git')` y `fs.*` sobre el cwd tras la interfaz.
- **Flag**: `QAAP_REMOTE_GIT=1`.
- **Riesgos**:
  - es el barrido más grande;
  - la versión de git del servidor (p. ej. `merge-tree --merge-base` exige git ≥ 2.40; ver la nota de git 2.39 en el tenant).
- **Pruebas**: specs con un `QaapWorkspaceExec` falso y un E2E de tarea a PR en staging.

### F6 — Preview y puertos

- **Entregable**: el dev server del servidor se ve en la preview de Qaaq. El helper hace `connect` a `127.0.0.1:<port>` y el tenant lo registra en `qaap-tenant-preview-route-table.ts`, igual que el puente del sandbox (`qaap-docker-dev-preview-upstream-tunnel.ts`).
- **Flag**: `QAAP_REMOTE_PREVIEW=1`.
- **Pruebas**: Vite en el servidor, recarga en caliente visible en la preview y cierre limpio.

### F7 — Escritorio sobre C y túnel saliente C'

- **Escritorio**: el mismo `qaap-remote` con sesión SSH local (`ssh-agent`, `~/.ssh/config`), de modo que el host remoto es un proyecto en el Work Hub local. El modelo A queda como "abrir ventana completa en el servidor".
- **C'**: instalador con token y WSS saliente hacia el plano de control, para servidores sin SSH accesible o detrás de NAT.

---

## 6. Preguntas abiertas para el usuario

1. **Credenciales LLM en el servidor**: ¿los agentes remotos usan solo el login o la clave que el usuario tenga en su servidor? ¿Permitimos inyectar sus claves BYOK por turno (con consentimiento)? ¿O construimos un proxy LLM por el canal para que ninguna clave salga de Qaaq?
2. **Tarjetas**: un repo remoto con `origin` en GitHub, ¿es una "ubicación" bajo la tarjeta GitHub existente (recomendado, coherente con la regla de tarjeta única) o una tarjeta aparte con insignia de servidor?
3. **Puertos e IP**: ¿solo el 22 en v1? ¿Aceptamos IP literales públicas (lo habitual en VPS) desde el principio?
4. **Contraseñas**: ¿permitimos auth por contraseña en alojado, o solo clave (recomendado: clave generada; contraseña solo pedida y nunca guardada)?
5. **Instalación en el servidor**: ¿está bien instalar Node en `~/.qaaq-server` sin preguntar, o se pide confirmación? ¿Y las CLI de agente?
6. **Planes y cuotas**: ¿Remote-SSH es para todos los planes o solo de pago? ¿Límite de hosts por usuario (propuesta: 10)?
7. **Escritorio**: ¿la F1 (Theia A endurecido, ventana remota separada) es aceptable como primer entregable, aunque el Work Hub de esa ventana solo vea el servidor?
8. **Push y PR desde el servidor**: ¿con las credenciales git del servidor o con el token de GitHub de Qaaq reenviado por el canal (más cómodo, pero expone el token al servidor)?
9. **Política del Tool Gate en remoto**: ¿más estricta por defecto (pedir aprobación para comandos destructivos y red) o la misma que en local?
10. **C'**: ¿interesa a corto plazo el túnel saliente (sin SSH entrante, detrás de NAT), que además elimina el riesgo de salida desde nuestra IP?
