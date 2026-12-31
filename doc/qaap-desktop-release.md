# Qaap desktop installers (unsigned)

The desktop app (`examples/electron`) is packaged with electron-builder and published to GitHub Releases by
`.github/workflows/qaap-desktop-release.yml`. **The installers are not signed yet** (see "PENDIENTE: firmar").

## Publicar una versión

1. Crea y empuja un tag `desktop-vX.Y.Z` (solo números; p. ej. `git tag desktop-v0.1.0 && git push origin desktop-v0.1.0`),
   o lanza el workflow a mano (`workflow_dispatch`, campo `tag`).
2. El workflow compila, empaqueta en 4 runners (macos-15 arm64, macos-15-intel x64, windows-2022, ubuntu-22.04), sube todo a un
   borrador de release y, al final, lo publica **marcado como pre-release**. La versión de la app sale del tag (`X.Y.Z`).
   Los pasos de cada build viven en `.github/workflows/qaap-desktop-build.yml` (workflow reutilizable).
3. **macOS arm64 sin runner.** Los runners arm64 de GitHub cancelan a menudo por capacidad ("not acquired by Runner of type
   hosted"). Si tras la primera pasada falta `Qaap-mac-arm64.dmg`, el workflow lo reintenta una vez en `macos-14`. La
   publicación solo ocurre con los 5 instaladores en la release; si falta alguno, queda en borrador.
   - No se compila arm64 en el runner Intel a propósito: el paquete lleva los módulos nativos tal cual se instalaron
     (`npmRebuild: false`), así que un host x64 metería binarios x64 en la app arm64.
   - Último recurso, en un Mac Apple Silicon: `scripts/qaap-desktop-build-mac-local.sh desktop-vX.Y.Z` compila en un
     worktree temporal del tag los dos dmg (arm64 y, con Rosetta, x64; un segundo argumento elige uno), los comprueba, los sube
     a la release y la publica si ya están todos (necesita ~10 GB libres y `gh`).

## Artefactos (nombres fijos, sin versión)

| Plataforma | Archivo |
|---|---|
| macOS Apple Silicon | `Qaap-mac-arm64.dmg` |
| macOS Intel | `Qaap-mac-x64.dmg` |
| Windows x64 (NSIS) | `Qaap-win-x64.exe` |
| Linux | `Qaap-linux-x86_64.AppImage`, `Qaap-linux-x86_64.deb` |

Más `*.blockmap` y `latest*.yml` (feed de electron-updater). Las releases son pre-release, así que GitHub **no
resuelve** `/releases/latest/download/...` hasta que una se marque como "latest" (ver pendiente). La landing no depende de eso:
`QaapDesktopDownloadLinksService` busca la release `desktop-vX.Y.Z` más alta con los 5 instaladores y mueve a ella cualquier
enlace configurado que apunte a las releases de este repositorio, sea cual sea su versión. No hay que tocar nada al publicar:
la web se pone al día en unos 15 minutos. Un enlace a otro sitio se sirve tal cual; si GitHub no responde, se usa la última
versión conocida o, tras un arranque, el enlace configurado (por eso conviene que sea uno por tag que exista).

Variables del VPS (landing de descargas); sin ellas el botón no sale:

```
QAAP_DESKTOP_DOWNLOAD_URL_MAC=https://github.com/juancristobalgd1/qaap/releases/download/desktop-v0.1.115/Qaap-mac-arm64.dmg
QAAP_DESKTOP_DOWNLOAD_URL_WIN=https://github.com/juancristobalgd1/qaap/releases/download/desktop-v0.1.115/Qaap-win-x64.exe
QAAP_DESKTOP_DOWNLOAD_URL_LINUX=https://github.com/juancristobalgd1/qaap/releases/download/desktop-v0.1.115/Qaap-linux-x86_64.AppImage
```

El instalador de Mac con Intel no necesita variable: acompaña al enlace de Mac cuando este apunta a nuestras releases. Chrome y
Edge dicen qué chip tiene el Mac y el botón ofrece el suyo; Safari y Firefox no, así que el botón dice «Apple silicon» y el de
Intel sale justo debajo. El `.deb` no se ofrece en la landing.

## Actualizaciones automáticas

Código: `packages/qaap-product/src/electron-main/qaap-desktop-updater.ts` y `qaap-desktop-update-policy.ts`.
Comprueba a los 15 s de arrancar y cada 6 h la release `desktop-vX.Y.Z` más alta (API de GitHub, ignora otras releases y borradores).

- Windows y Linux AppImage: descarga en segundo plano y muestra una notificación discreta "Restart to update"
  (si no se pulsa, se instala al cerrar).
- macOS sin firma y Linux `.deb`: solo avisa ("Update available — download") y abre la página de releases.
- App sin empaquetar (desarrollo): desactivado. `QAAP_DESKTOP_AUTO_UPDATE=0` lo apaga también en instalado.

### Opciones de Settings → General (solo escritorio)

Guardadas por el proceso main de Electron en `<userData>/qaap-desktop-settings.json` (valen antes de que cargue ningún frontend);
el renderer las lee/escribe por RPC (`QaapDesktopSettingsService`, `qaap-desktop-settings-main-service.ts`).

- **Restart automatically on update** (por defecto ON): en modo auto-install, al terminar la descarga se hace
  `quitAndInstall()` en cuanto no haya turnos de agente locales en marcha; con alguno, espera y reintenta cuando el contador
  llega a 0 (`decideQaapUpdateRestart`). OFF: se mantiene el aviso "Restart to update". En macOS sin firmar (notify-only)
  no se puede instalar en sitio: la fila sale atenuada con una nota.
- **Caffeinate while agents are running** (por defecto OFF): `QaapDesktopCaffeinate` mantiene un `powerSaveBlocker`
  `prevent-app-suspension` mientras haya ≥1 turno local y la batería no baje de 10 % (sin batería o enchufado no se suelta).
  Electron 42 no tiene API de nivel de batería: en macOS se lee `pmset -g batt` (cada 60 s y en `on-battery`/`on-ac`); en otras
  plataformas solo se conoce `isOnBatteryPower()` y el nivel queda desconocido (no bloquea).
- El número de turnos locales lo envía el backend (`QaapAgentTurnsReporter`, mensaje `agent-turns` del puente IPC) aunque
  `QAAP_CLOUD_HANDOFF` esté apagado; el puente se engancha siempre al backend hijo. Un mensaje nuevo del puente DEBE estar en
  `BRIDGE_MESSAGE_KINDS` para que `hideBridgeMessagesFromLaterListeners` no lo deje llegar al handshake de puerto de Theia.
- **Independencia del handoff**: el blocker de caffeinate y el de `QaapCloudHandoffPowerMonitor` (transferencia en curso) son
  ids distintos y ninguno libera al otro. `prevent-app-suspension` evita el sueño por inactividad pero NO el cierre de tapa en
  macOS: el evento `suspend` sigue llegando y el handoff automático a la nube (`doc/qaap-auto-cloud-handoff.md`) funciona igual.

## Qué lleva el paquete

- Bundle de producción de `examples/electron` (`npm run build:production`) más, de `node_modules`, solo los `@theia/qaap-*`
  (recursos: login, media, skills) y el prebuild `@parcel/watcher-<plataforma>` (el watcher lo carga con `require` calculado).
- Plugins VS Code de `plugins/` (`npm run download:plugins`) en `resources/plugins`.
- Entorno de producción fijado al arrancar (`qaap-packaged-runtime-environment.ts`): `QAAP_DESKTOP=1`, `QAAP_SKIP_AUTH=1`
  (modo local loopback, como el script de desarrollo) y `THEIA_DEFAULT_PLUGINS=local-dir:<resources>/plugins`. Sin secretos.
- macOS: sin certificado, el hook `afterPack` (`examples/electron/build-resources/qaap-mac-adhoc-sign.js`) firma la app **ad-hoc**
  (`codesign --force --deep --sign -`) y verifica la firma antes de crear el DMG. Sin eso, Apple Silicon marcaba la descarga
  como «Qaap está dañado y no se puede abrir» (la app solo llevaba la firma del enlazador en el ejecutable). Con la firma
  ad-hoc sale el aviso normal de desarrollador no identificado: clic derecho → Abrir la primera vez. Si alguien ya descargó
  un DMG antiguo: `xattr -cr /Applications/Qaap.app && codesign --force --deep --sign - /Applications/Qaap.app`.
- Probar en local: `cd examples/electron && npm run build:production && npx electron-builder --config electron-builder.yml --publish never -c.extraMetadata.version=0.0.1 --mac dmg --arm64`
  (si ejecutas la app empaquetada junto a otra, usa `HOME=<dir temporal>` y `--user-data-dir`; los datos van a `~/.qaap`).

## PENDIENTE: firmar

- [ ] macOS: certificado **Developer ID Application** + notarización con `notarytool`. Secretos de GitHub: `APPLE_ID`,
      `APPLE_TEAM_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `CSC_LINK`, `CSC_KEY_PASSWORD`. En `electron-builder.yml`: quitar
      `identity: null`, activar `hardenedRuntime` (+ entitlements) y `notarize`; añadir el target `zip` (Squirrel.Mac lo necesita) y
      fusionar `latest-mac.yml` de arm64/x64 (hoy cada runner sube el suyo).
- [ ] Windows: certificado de firma de código (EV/OV o Azure Trusted Signing); quitar `signAndEditExecutable: false`.
- [ ] Activar el auto-update en macOS: poner `qaapDesktopSigned: true` en `extraMetadata` de `electron-builder.yml`.
- [ ] Quitar el flag pre-release (`--prerelease` en el paso Publish del workflow y `releaseType: prerelease`) y publicar como "latest".
- [ ] Linux: en Ubuntu 24.04+ el AppImage puede necesitar `--no-sandbox` (AppArmor restringe user namespaces); valorar paquete con `chrome-sandbox` setuid (.deb ya lo instala).
