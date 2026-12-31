<div align='center'>

<br />

<img src='https://raw.githubusercontent.com/eclipse-theia/theia/master/logo/theia.svg?sanitize=true' alt='theia-ext-logo' width='100px' />

<h2>QAAP - DEVICES EXTENSION</h2>

<hr />

</div>

## Description

The `@theia/qaap-devices` extension adds support for iOS Simulators and Android Emulators to the Qaaq desktop app. Agents use it to drive the devices, and the user watches them live in a **Device** panel.

- **Device service** (`src/node/qaap-device-service.ts`).
  - **iOS Simulator:** uses `xcrun simctl`.
  - **Android Emulator:** uses the SDK `adb` and `emulator`. Qaaq writes its own AVD, `Qaaq_Phone`, without `avdmanager`, and boots it headless with `-prop qaap.owner=<token>`.
  - **agent-device:** the bundled [`agent-device`](https://github.com/callstack/agent-device) CLI (MIT) runs as a child process for agent actions and panel input. Its state lives in `~/.qaap/devices`, and every call runs from one Qaaq workspace directory.
  - **Ownership:**
    - Qaaq creates and owns its devices ("Qaaq iPhone", `Qaaq_Phone`).
    - It never shuts down a device that was already running.
    - A ledger (`~/.qaap/devices/qaaq-devices-ledger.json`) records the owner pid and start time. On startup it reaps only Qaaq-owned devices whose owner process has died.
- **Panel endpoint** `/qaap/api/user-device/*` (`src/node/qaap-user-device-endpoint.ts`).
  - It accepts signed-in, same-origin requests only: it checks `Sec-Fetch-Site`, `Origin` and a loopback `Host`, and requires JSON bodies. Where devices are off (the web app), `/config` alone answers on any `Host`.
  - The live screen is streamed as `multipart/x-mixed-replace`.
  - Panel input supports tap and Home.
  - It serves the screenshots agents took.
- **Device panel** (`src/browser/qaap-device-panel-widget.tsx`).
  - The Work Hub hosts it in its right panel through `QaapDevicePanelHost`.
  - The IDE shows it in Theia's right area.
  - Narrow viewports show it as a full-screen overlay.
  - The transcript opens it with the `qaap-devices:open-panel` window event.

The agent tools are `device_list`, `device_open`, `device_run`, `device_screenshot` and `device_close`. They live in `@theia/qaap-cloud-workspace`:

- the MCP toolset `device` in `resources/qaap-delegate-mcp.mjs`;
- the endpoint `/qaap/api/agent-device/*`;
- the token scope `device`.

Both sides use the contract in `src/common/qaap-device-protocol.ts`.

Device support runs only in the desktop app. `isQaapDevicesEnabled` keeps it off on hosted, tenant-backend, public multi-tenant and Windows backends. `QAAP_DEVICES=0` turns it off, and nothing can force it on. While it is off, no process is spawned and `/config` answers `{ "enabled": false }`.

The design, its review and the next phases are in [`doc/qaap-devices-plan.md`](../../doc/qaap-devices-plan.md).

## Additional Information

- [Theia - GitHub](https://github.com/eclipse-theia/theia)
- [Theia - Website](https://theia-ide.org/)

## License

- [Eclipse Public License 2.0](http://www.eclipse.org/legal/epl-2.0/)
- [Secondary GNU General Public License, version 2 with the GNU Classpath Exception](https://projects.eclipse.org/license/secondary-gpl-2.0-cp)
