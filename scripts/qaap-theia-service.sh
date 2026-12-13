#!/usr/bin/env bash
# Which Theia color is serving? Sourced by the VPS scripts (update, safe-restart, rollback, backup, tenant-image,
# launch gate, verify-*): docker-compose.yml has two services for the control plane, `theia` (blue, the default) and
# `theia-green` (profile `green`, only created by the updater's pre-warmed handoff on its own isolated prewarm network).
# Exactly one of them should be running at any time. Only the color that holds the writer lock listens, and the DNS alias
# `theia` that Caddy dials belongs to exactly one container: blue owns it through its Compose service name, green only
# receives it from the handoff's route step (`docker network connect --alias theia`, see scripts/qaap-prewarm-route.py).
# Nothing here may assume the service is called `theia`, and no host-side probe may depend on blue's 127.0.0.1:4873
# publish (green publishes nothing): probes exec into the active container instead.
#
#   qaap_theia_running                 "<service> <container-id>" per running color (blue first)
#   qaap_active_theia_service          the running service name; rc 1 when none runs, rc 2 when both do
#   qaap_active_theia                  the running container id; same return codes
#   qaap_idle_theia_service            the other color (blue when nothing runs); rc 2 when both run
#   qaap_idle_theia                    the idle color's container id (any state), empty when it has none
#   qaap_theia_containers              ids of every control-plane container of either color, any state (stopped ones too)
#   qaap_theia_exec <cmd...>           docker exec -i into the active container
#   qaap_theia_http <GET|POST..> <path> [code|body]
#                                      HTTP request to the active backend's own loopback; `code` prints the status
#                                      (000 on a connection error), `body` prints the body and fails on status >= 400
#   qaap_theia_compose <args...>       docker compose with the green profile enabled (for ps/stop/rm/logs/up of a
#                                      named service ONLY: never run a bare `up` through it, that would start green)
#
# The project is resolved by compose itself (`docker compose ps`), so staging (its own compose project) never matches.

QAAP_THEIA_BLUE_SERVICE=theia
QAAP_THEIA_GREEN_SERVICE=theia-green

qaap_theia_compose() {
    docker compose --profile green "$@"
}

# $1 service, $2 `running` (default) or `all`. Prints its sole container id, if any.
qaap_theia_service_container() {
    local service="$1" scope="${2:-running}"
    local ids status=0 count
    if [[ "$scope" == all ]]; then
        ids="$(qaap_theia_compose ps -aq "$service")" || status=$?
    else
        ids="$(qaap_theia_compose ps -q --status running "$service")" || status=$?
    fi
    if (( status != 0 )); then
        echo "[qaap-theia-service] compose ps failed for $service (exit $status)" >&2
        # rc 1 is reserved by selectors for a valid empty inventory. Keep Docker's rc 1 distinct.
        (( status != 1 )) || status=3
        return "$status"
    fi
    ids="$(printf '%s\n' "$ids" | tr -d '\r' | sed '/^$/d')"
    count=0
    [[ -z "$ids" ]] || count="$(printf '%s\n' "$ids" | wc -l | tr -d ' ')"
    if (( count > 1 )); then
        echo "[qaap-theia-service] multiple containers returned for $service; refusing to choose one" >&2
        return 2
    fi
    if [[ -n "$ids" && ! "$ids" =~ ^[0-9a-f]{12,64}$ ]]; then
        echo "[qaap-theia-service] invalid container ID returned for $service; refusing to choose one" >&2
        return 2
    fi
    [[ -z "$ids" ]] || printf '%s\n' "$ids"
}

qaap_theia_running() {
    local service id status=0
    for service in "$QAAP_THEIA_BLUE_SERVICE" "$QAAP_THEIA_GREEN_SERVICE"; do
        id="$(qaap_theia_service_container "$service" running)" || { status=$?; return "$status"; }
        if [[ -n "$id" ]]; then
            printf '%s %s\n' "$service" "$id"
        fi
    done
}

# Shared by the three selectors below: prints the single running "<service> <id>" line, or explains why not (rc 1 / 2).
qaap_theia_single_running() {
    local running count status=0
    running="$(qaap_theia_running)" || { status=$?; return "$status"; }
    count=0
    [[ -z "$running" ]] || count="$(printf '%s\n' "$running" | wc -l | tr -d ' ')"
    if (( count == 0 )); then
        echo '[qaap-theia-service] no Theia container is running' >&2
        return 1
    fi
    if (( count > 1 )); then
        echo "[qaap-theia-service] more than one Theia color is running ($(printf '%s' "$running" | tr '\n' ',')); refusing to pick one" >&2
        return 2
    fi
    printf '%s\n' "$running"
}

qaap_active_theia_service() {
    local line
    line="$(qaap_theia_single_running)" || return $?
    printf '%s\n' "${line%% *}"
}

qaap_active_theia() {
    local line
    line="$(qaap_theia_single_running)" || return $?
    printf '%s\n' "${line#* }"
}

qaap_idle_theia_service() {
    local line rc=0
    line="$(qaap_theia_single_running 2>/dev/null)" || rc=$?
    if (( rc > 2 )); then
        return "$rc"
    fi
    if (( rc == 2 )); then
        echo '[qaap-theia-service] both Theia colors are running; no idle color' >&2
        return 2
    fi
    if (( rc == 0 )) && [[ "${line%% *}" == "$QAAP_THEIA_BLUE_SERVICE" ]]; then
        printf '%s\n' "$QAAP_THEIA_GREEN_SERVICE"
    else
        printf '%s\n' "$QAAP_THEIA_BLUE_SERVICE"
    fi
}

qaap_idle_theia() {
    local service
    service="$(qaap_idle_theia_service)" || return $?
    qaap_theia_service_container "$service" all
}

qaap_theia_containers() {
    local service id
    for service in "$QAAP_THEIA_BLUE_SERVICE" "$QAAP_THEIA_GREEN_SERVICE"; do
        id="$(qaap_theia_service_container "$service" all)" || return $?
        if [[ -n "$id" ]]; then
            printf '%s\n' "$id"
        fi
    done
}

qaap_theia_exec() {
    local container
    container="$(qaap_active_theia)" || return $?
    docker exec -i "$container" "$@"
}

# One request against the backend's own loopback (the port the container listens on, PORT or 4873).
qaap_theia_http() {
    local method="$1" path="$2" mode="${3:-body}"
    qaap_theia_exec node -e '
        const [method, path, mode] = process.argv.slice(1);
        const req = require("http").request({
            host: "127.0.0.1", port: process.env.PORT || 4873, method, path, timeout: 12000,
        }, res => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", chunk => data += chunk);
            res.on("end", () => {
                if (mode === "code") { process.stdout.write(String(res.statusCode)); return; }
                process.stdout.write(data);
                process.exit(res.statusCode >= 400 ? 22 : 0);
            });
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", () => { if (mode === "code") { process.stdout.write("000"); } process.exit(mode === "code" ? 0 : 7); });
        req.end();
    ' "$method" "$path" "$mode"
}
