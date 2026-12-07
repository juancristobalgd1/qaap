# Qaap repair: failures on Qaap's side become issues in Qaap's repository

While it works, Qaap sometimes detects that something failed **on its own side**, not in the user's project. For
example, visual verification could not capture the preview: the capture tooling failed, Qaap found no runnable
preview target, or the dev preview never became reachable. Asking the user's agent to "re-enter the repair loop" and
change project files for those is wrong. Instead:

- **In the session:** the turn's evidence slot gets a short notice: "This is a problem on Qaap's side, not in the
  project: it has been reported as a Qaap repair, so no change is needed here." No repair turn starts.
- **In Qaap's repository** (`QAAP_SELF_REPAIR_REPO`): an issue labelled `qaap-repair` is opened, one per failure
  fingerprint. Repeats are throttled to one write per hour per fingerprint and are added as comments with a count.
  After a restart, open issues are found again through the hidden `<!-- qaap-repair:<fingerprint> -->` marker.

Failures in the project itself (render errors, a page that throws) keep the existing bounded repair loop.

## Privacy

A report carries a **fixed failure category** and allowlisted metadata only:
- the kind and the category (`capture-failed`, `capture-incomplete`, `no-preview-target`, `dev-server-not-ready`,
  `preview-not-ready`, `video-not-stored`, `other`);
- the harness id;
- `QAAP_BUILD_SHA`;
- a timestamp.

The failure's text never leaves the backend. Messages can quote project output (a dev server's stderr, route names),
which no pattern-based redaction can make safe, so the backend maps each message Qaap writes to its category
(`classifyQaapVisualCaptureFailure`) and sends only that. The control plane accepts only known categories and short
metadata from tenants. No login, project name, message, path, URL, prompt or code is included: reproduce from the
category and the code path that writes it.

## Flow

1. The backend that saw the failure queues the report in its `QaapSelfRepairOutbox`.
2. Where it is drained depends on the deployment:
   - **Backend per tenant:** the control plane's `QaapSelfRepairDrainer` drains every running tenant's outbox
     every minute (`/qaap/api/cloud/runtime/self-repair/outbox`, tenant-scoped signed probe, as the push outbox).
   - **Single backend:** the same process drains its own outbox.
3. `QaapSelfRepairReporter` files the reports. It is the only part that holds GitHub credentials, and tenant
   backends never do.

## Configuration (control plane)

| Variable | Meaning |
|---|---|
| `QAAP_SELF_REPAIR_REPO` | `owner/name` of Qaap's repository. Unset turns the feature off (reports are dropped from the queue after 6 h). |
| `QAAP_SELF_REPAIR_GITHUB_APP_ID` | ID of a GitHub App with **Issues: read & write**, installed on that repository. |
| `QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY` | The App's private key (PEM; `\n` escapes accepted). Alternative: `QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY_FILE`. |
| `QAAP_SELF_REPAIR_GITHUB_TOKEN` | Instead of the App, a token limited to that repository's issues. |

Setting up the App:
1. Open the App's settings → **Permissions → Issues: Read and write**, then accept the new permission on the
   installation.
2. Add the Qaap repository to the installation.
3. **Generate a private key**, which downloads a `.pem` file.
4. Put the App ID and the key in `/opt/qaap/.env` (back it up first), then restart with the safe script. Do the
   same for staging.
