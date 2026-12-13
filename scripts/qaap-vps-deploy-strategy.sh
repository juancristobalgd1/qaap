#!/usr/bin/env bash

# Blue-Green must remain blocked until the control plane can safely coexist with itself.
qaap_vps_validate_deploy_strategy() {
    local strategy="${QAAP_DEPLOY_STRATEGY:-serial}"

    case "$strategy" in
        serial)
            return 0
            ;;
        blue-green)
            cat >&2 <<'EOF'
[qaap-vps-update] QAAP_DEPLOY_STRATEGY=blue-green is blocked: this release shares writable SQLite/runtime state between control-plane instances, has one published backend port, and does not drain WebSocket sessions. Use the serial deploy strategy. See doc/qaap-blue-green-readiness.md.
EOF
            return 2
            ;;
        *)
            echo "[qaap-vps-update] unsupported QAAP_DEPLOY_STRATEGY: $strategy (expected serial)" >&2
            return 2
            ;;
    esac
}
