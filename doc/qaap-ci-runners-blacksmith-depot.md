# Faster CI Runners: Blacksmith & Depot Opt-In Guide

Inspired by `pingdotgg/t3code` (which builds desktop releases across platforms in under 10 minutes
using Blacksmith runners), Qaap's core CI workflows support switching runner labels via GitHub
Repository Variables while defaulting to standard GitHub-hosted runners (`ubuntu-22.04`,
`ubuntu-24.04`, `windows-2022`, `macos-15`).

## Why Switch?

Based on 30 days of telemetry on `juancristobalgd1/qaap` (~2,580 runner-hours/month):

- **GitHub-hosted runners** are bottlenecked by 2–4 vCPU general-purpose VMs, 10 GB cache eviction
  limits, and frequent `macos-15` arm64 runner capacity cancellations (`15 min` wasted per
  cancelled leg, causing >50% failure rate on desktop releases).
- **Blacksmith (`blacksmith.sh`)** runs on high-clock bare-metal CPUs with NVMe sticky caches,
  zero monthly base fee (3,000 free 2-vCPU min/month, pay-as-you-go thereafter), ~33% lower per-vCPU
  rates on Linux, and reliable Apple Silicon M4 macOS runners (`blacksmith-6vcpu-macos-26`) with no
  GitHub capacity cancellations.
- **Depot (`depot.dev`)** provides persistent remote NVMe BuildKit instances (`depot build`) that
  accelerate `qaap-vps-deploy.yml`'s `Publish immutable GHCR image` stage from ~7.6 min to ~1.5–2.5
  min (monthly plan starting at $20/mo).

## Activation (Zero Code Changes Required)

1. Install the Blacksmith GitHub App on the repository (or organization).
2. Configure any subset of these GitHub Repository Variables (**Settings → Secrets and variables → Actions → Variables**):

| Variable | Default (GitHub Actions) | Recommended Blacksmith Value |
| --- | --- | --- |
| `QAAP_RUNNER_LINUX` | `ubuntu-22.04` | `blacksmith-8vcpu-ubuntu-2404` (or `blacksmith-4vcpu-ubuntu-2204`) |
| `QAAP_RUNNER_LINUX_24` | `ubuntu-24.04` | `blacksmith-8vcpu-ubuntu-2404` |
| `QAAP_RUNNER_WINDOWS` | `windows-2022` | `blacksmith-8vcpu-windows-2022` |
| `QAAP_RUNNER_MACOS` | `macos-15` | `blacksmith-6vcpu-macos-26` |
| `QAAP_RUNNER_MACOS_X64` | `macos-15-intel` | `macos-15-intel` (keep GHA Intel unless cross-signing) |
| `QAAP_RUNNER_MACOS_RETRY` | `macos-14` | `blacksmith-6vcpu-macos-26` |

## Branch Protection Compatibility

All required check display names remain unchanged regardless of runner label:

- `Build and Test (ubuntu-22.04, node-22.x)`
- `Build and Test (ubuntu-22.04, node-24.x)`
- `Lint`
- `Playwright Tests (ubuntu-22.04,  Node.js 24.x)`
- `Smoke Test for Browser Example Production Build on ubuntu-22.04 with Node.js 24.x`
- `qaap-guards`
- `qaap:drift-check`

Removing or clearing the variables immediately falls back to GitHub-hosted runners.
