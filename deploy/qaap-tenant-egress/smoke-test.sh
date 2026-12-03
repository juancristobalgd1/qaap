#!/usr/bin/env bash
# Copyright (C) 2026 Qaap contributors.
# SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
#
# Smoke test of the tenant egress proxy image: the REAL squid.conf, started the way the orchestrator starts a tenant's
# proxy (user `proxy`, all capabilities dropped, read-only root, tmpfs /tmp, the per-tenant lists mounted as a read-only
# DIRECTORY), in front of a real sshd.
#
# It checks the SSH listener (port 3129):
#   - a CONNECT to a registered server with the right credential reaches the sshd (its banner comes back);
#   - no credential or a wrong one is a 407;
#   - an unregistered name or address, another port, a non-CONNECT request is a 403;
#   - a private, loopback, link-local or docker bridge address is a 403 even when it IS in the lists, and so is
#     a registered name that resolves to a private address (DNS rebinding);
#   - a platform address (ssh-platform-ips.txt: the VPS and the like) is a 403 even when it is a public address that IS in
#     ssh-ips.txt, and so is a registered name that resolves to it (DNS rebinding with a TTL that expired);
#   - the lists are re-read on SIGHUP: an address added later works, emptying the lists revokes access, and adding or
#     removing a platform address takes effect;
# and that the HTTP listener (3128) does not serve CONNECT to port 22.
#
# Needs: docker, python3, bash. Used by .github/workflows/qaap-tenant-egress-squid.yml; runnable locally.
#   QAAP_EGRESS_SMOKE_IMAGE    use this already built proxy image instead of building deploy/qaap-tenant-egress
#   QAAP_EGRESS_SMOKE_SUBNET   /24 for the test network (default 11.77.0.0/24). It must be a PUBLIC range that squid.conf does
#                              not deny: not 10/8, 172.16/12, 192.168/16, 100.64/10, 198.18/15 and not the documentation
#                              ranges (192.0.2/24, 198.51.100/24, 203.0.113/24: private_or_special_dst now matches the
#                              TypeScript address classifier and denies them), or the sshd could never be reached. It is
#                              only ever a local docker bridge: no packet addressed to it leaves the host.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
suffix="${QAAP_EGRESS_SMOKE_SUFFIX:-$$}"
subnet="${QAAP_EGRESS_SMOKE_SUBNET:-11.77.0.0/24}"
prefix="${subnet%.0/24}"
if [ "$prefix" = "$subnet" ]; then
    echo "QAAP_EGRESS_SMOKE_SUBNET must look like a.b.c.0/24, got: $subnet" >&2
    exit 2
fi
sshd_ip="$prefix.10"
proxy_ip="$prefix.2"
unlisted_ip="$prefix.99"
private_listed_ip='10.0.0.5'
rebind_ip='10.0.0.7'

network="qaap-egress-smoke-$suffix"
proxy="qaap-egress-smoke-proxy-$suffix"
sshd="qaap-egress-smoke-sshd-$suffix"
sshd_image="qaap-egress-smoke-sshd:$suffix"
proxy_image="${QAAP_EGRESS_SMOKE_IMAGE:-qaap-tenant-egress:smoke-$suffix}"
built_proxy_image=''
work="$(mktemp -d)"
tenant="$work/tenant"
password="smoke-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
credential="qaap-ssh:$password"
failures=0
attempts=1

cleanup() {
    local status=$?
    trap - EXIT
    if [ "$status" -ne 0 ] || [ "$failures" -ne 0 ]; then
        echo '--- proxy log (tail) ---'
        docker logs "$proxy" 2>&1 | tail -n 60 || true
        echo '--- sshd log (tail) ---'
        docker logs "$sshd" 2>&1 | tail -n 20 || true
    fi
    docker rm -f "$proxy" "$sshd" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    docker rmi -f "$sshd_image" >/dev/null 2>&1 || true
    if [ -n "$built_proxy_image" ]; then
        docker rmi -f "$built_proxy_image" >/dev/null 2>&1 || true
    fi
    rm -rf "$work"
    exit "$status"
}
trap cleanup EXIT

# The lists the control plane writes for a tenant: all start with a sentinel (Squid refuses an empty ACL file) and are
# replaced by rename, never edited in place. Arguments: space separated host names, space separated literal addresses,
# and (optional) space separated platform addresses (ssh-platform-ips.txt).
publish_lists() {
    local item
    {
        echo '.invalid'
        for item in $1; do echo "$item"; done
    } > "$tenant/.ssh-hosts.tmp"
    {
        echo '192.0.0.1'
        for item in $2; do echo "$item"; done
    } > "$tenant/.ssh-ips.tmp"
    {
        echo '192.0.0.1'
        for item in ${3:-}; do echo "$item"; done
    } > "$tenant/.ssh-platform-ips.tmp"
    chmod 0644 "$tenant/.ssh-hosts.tmp" "$tenant/.ssh-ips.tmp" "$tenant/.ssh-platform-ips.tmp"
    mv "$tenant/.ssh-platform-ips.tmp" "$tenant/ssh-platform-ips.txt"
    mv "$tenant/.ssh-hosts.tmp" "$tenant/ssh-hosts.txt"
    mv "$tenant/.ssh-ips.tmp" "$tenant/ssh-ips.txt"
}

# Squid reconfigures on SIGHUP (it is PID 1 with -N): the lists are read again, open tunnels stay.
reload_proxy() {
    docker kill --signal HUP "$proxy" >/dev/null
}

probe() { # probe <port> <host:port> [user:password] [method]
    python3 -I "$here/smoke-connect.py" --port "$1" --target "$2" ${3:+--auth "$3"} ${4:+--method "$4"}
}

# expect <description> <wanted prefix> <port> <host:port> <user:password or ''> [method]
# Retries (with `attempts` > 1) only for the checks that follow a reload, which takes a moment to apply.
expect() {
    local description="$1" wanted="$2" port="$3" target="$4" auth="$5" method="${6:-CONNECT}" got='' attempt
    for attempt in $(seq 1 "$attempts"); do
        got="$(probe "$port" "$target" "$auth" "$method" 2>&1 || true)"
        case "$got" in
            "$wanted"*)
                echo "ok    $description -> $got"
                return 0
                ;;
        esac
        if [ "$attempt" -lt "$attempts" ]; then
            sleep 1
        fi
    done
    echo "FAIL  $description -> wanted '$wanted', got '$got'"
    failures=$((failures + 1))
}

published_port() { # published_port <container port>
    docker port "$proxy" "$1/tcp" | sed -n '1s/.*://p'
}

# `docker logs | grep -q` would fail on SIGPIPE under pipefail; read the log into a variable instead.
log_contains() { # log_contains <container> <text>
    local logs
    logs="$(docker logs "$1" 2>&1 || true)"
    case "$logs" in
        *"$2"*) return 0 ;;
        *) return 1 ;;
    esac
}

echo '== build'
if [ -z "${QAAP_EGRESS_SMOKE_IMAGE:-}" ]; then
    docker build --quiet --tag "$proxy_image" "$here" >/dev/null
    built_proxy_image="$proxy_image"
fi
# sshd on the SAME pinned base image as the proxy, so the test pulls no extra, unpinned image.
base_image="$(sed -n 's/^FROM \(debian:[^ ]*\).*/\1/p' "$here/Dockerfile" | head -n 1)"
if [ -z "$base_image" ]; then
    echo 'Cannot read the base image from deploy/qaap-tenant-egress/Dockerfile' >&2
    exit 2
fi
docker build --quiet --tag "$sshd_image" - >/dev/null <<DOCKERFILE
FROM $base_image
RUN apt-get update \\
    && apt-get install -y --no-install-recommends openssh-server \\
    && rm -rf /var/lib/apt/lists/* \\
    && mkdir -p /run/sshd \\
    && ssh-keygen -A
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
DOCKERFILE

echo '== tenant lists and credential'
mkdir -p "$tenant"
chmod 0755 "$tenant"
# Registered: sshd.smoke.test (resolves to the sshd), evil.smoke.test (resolves to a private address, see below).
# Listed addresses: private ones that must stay denied however they are listed.
publish_lists 'sshd.smoke.test evil.smoke.test' "$private_listed_ip 127.0.0.1 169.254.169.254 172.17.0.1"
echo '.invalid' > "$tenant/domains.txt"
# Same format as QaapRemoteSshProxyCredential.htpasswdLine: the plain MD5 hex digest (basic_ncsa_auth has no {SHA}).
printf 'qaap-ssh:%s\n' "$(printf '%s' "$password" | openssl dgst -md5 -r | cut -d' ' -f1)" > "$tenant/ssh.htpasswd"
chmod 0644 "$tenant/domains.txt" "$tenant/ssh.htpasswd"

echo '== squid -k parse'
docker run --rm --entrypoint squid "$proxy_image" -v | sed -n '1p'
# As root, like the `RUN squid -k parse` of the Dockerfile; the proxy then really starts as user `proxy` below.
docker run --rm --user root --entrypoint squid "$proxy_image" -k parse -f /etc/squid/squid.conf
docker run --rm --user root --volume "$tenant:/etc/squid/tenant:ro" --entrypoint squid "$proxy_image" -k parse -f /etc/squid/squid.conf

echo '== start sshd and proxy'
docker network create --subnet "$subnet" "$network" >/dev/null
docker run --detach --name "$sshd" --network "$network" --ip "$sshd_ip" \
    --network-alias sshd.smoke.test --network-alias other.smoke.test "$sshd_image" >/dev/null
for _ in $(seq 1 30); do
    if log_contains "$sshd" 'Server listening'; then
        break
    fi
    sleep 1
done
log_contains "$sshd" 'Server listening' || { echo 'sshd did not start' >&2; exit 1; }

# Same HostConfig as the orchestrator gives a tenant's proxy: user proxy, no capabilities, no new privileges, read-only
# root, tmpfs /tmp and the lists as a read-only directory mount. evil.smoke.test is a registered name that resolves to a
# private address (what a DNS rebinding looks like to Squid).
docker run --detach --name "$proxy" --network "$network" --ip "$proxy_ip" \
    --user proxy --cap-drop ALL --security-opt no-new-privileges:true --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
    --volume "$tenant:/etc/squid/tenant:ro" \
    --add-host "evil.smoke.test:$rebind_ip" \
    --publish 127.0.0.1::3128 --publish 127.0.0.1::3129 \
    "$proxy_image" >/dev/null
ssh_port="$(published_port 3129)"
http_port="$(published_port 3128)"
echo "proxy: ssh listener on 127.0.0.1:$ssh_port, http listener on 127.0.0.1:$http_port"
ready=''
answer=''
for _ in $(seq 1 40); do
    answer="$(probe "$ssh_port" 'sshd.smoke.test:22' '' || true)"
    case "$answer" in
        status=*)
            ready=1
            break
            ;;
    esac
    sleep 1
done
[ -n "$ready" ] || { echo 'the proxy did not come up' >&2; exit 1; }

echo '== SSH listener: registered server'
expect 'registered name, right credential reaches the sshd' 'status=200 banner=SSH-2.0-' "$ssh_port" 'sshd.smoke.test:22' "$credential"
expect 'no credential is a 407' 'status=407' "$ssh_port" 'sshd.smoke.test:22' ''
expect 'a wrong password is a 407' 'status=407' "$ssh_port" 'sshd.smoke.test:22' "qaap-ssh:not-$password"
expect 'a wrong user is a 407' 'status=407' "$ssh_port" 'sshd.smoke.test:22' "someone:$password"

echo '== SSH listener: destinations outside the allowlist'
expect 'a name that is not registered (same sshd behind it) is a 403' 'status=403' "$ssh_port" 'other.smoke.test:22' "$credential"
expect 'an address that is not registered is a 403' 'status=403' "$ssh_port" "$unlisted_ip:22" "$credential"
expect 'a registered server on another port is a 403' 'status=403' "$ssh_port" 'sshd.smoke.test:2222' "$credential"
expect 'a registered server on 443 is a 403' 'status=403' "$ssh_port" 'sshd.smoke.test:443' "$credential"
expect 'a plain GET through the SSH listener is a 403' 'status=403' "$ssh_port" 'sshd.smoke.test:22' "$credential" GET

echo '== SSH listener: private and platform addresses, even when listed'
expect 'a private address in the list is a 403' 'status=403' "$ssh_port" "$private_listed_ip:22" "$credential"
expect 'loopback in the list is a 403' 'status=403' "$ssh_port" '127.0.0.1:22' "$credential"
expect 'link-local (metadata) in the list is a 403' 'status=403' "$ssh_port" '169.254.169.254:22' "$credential"
expect 'the docker bridge address in the list is a 403' 'status=403' "$ssh_port" '172.17.0.1:22' "$credential"
expect 'a registered name that resolves to a private address is a 403' 'status=403' "$ssh_port" 'evil.smoke.test:22' "$credential"

echo '== HTTP listener never serves SSH'
expect 'CONNECT to port 22 on 3128 is a 403' 'status=403' "$http_port" 'sshd.smoke.test:22' "$credential"
expect 'CONNECT to port 22 on 3128 without credential is a 403' 'status=403' "$http_port" 'sshd.smoke.test:22' ''

echo '== lists are re-read on SIGHUP: add an address'
publish_lists 'sshd.smoke.test evil.smoke.test' "$sshd_ip $private_listed_ip 127.0.0.1 169.254.169.254 172.17.0.1"
reload_proxy
attempts=15
expect 'a registered address reaches the sshd after the reload' 'status=200 banner=SSH-2.0-' "$ssh_port" "$sshd_ip:22" "$credential"
attempts=1
expect 'the private addresses are still denied after the reload' 'status=403' "$ssh_port" "$private_listed_ip:22" "$credential"
expect 'the registered name still works' 'status=200 banner=SSH-2.0-' "$ssh_port" 'sshd.smoke.test:22' "$credential"

echo '== platform addresses: refused even when public and registered'
# sshd_ip is a PUBLIC address that is in ssh-ips.txt and that sshd.smoke.test (registered) resolves to; now it is also a
# platform address (the VPS, say). Both ways in must close, and only the SIGHUP re-read of ssh-platform-ips.txt does it.
publish_lists 'sshd.smoke.test evil.smoke.test' "$sshd_ip $private_listed_ip 127.0.0.1 169.254.169.254 172.17.0.1" "$sshd_ip"
reload_proxy
attempts=15
expect 'a public address in ssh-ips.txt AND ssh-platform-ips.txt is a 403' 'status=403' "$ssh_port" "$sshd_ip:22" "$credential"
expect 'a registered name that resolves to a platform address is a 403 (DNS rebinding)' 'status=403' "$ssh_port" 'sshd.smoke.test:22' "$credential"
attempts=1
expect 'a name that is not registered is still a 403' 'status=403' "$ssh_port" 'other.smoke.test:22' "$credential"
# Take it out again: the same reload path must also OPEN what the file no longer lists, so the denials above come from the
# file and not from a stale cache or a broken config.
publish_lists 'sshd.smoke.test evil.smoke.test' "$sshd_ip $private_listed_ip 127.0.0.1 169.254.169.254 172.17.0.1" ''
reload_proxy
attempts=15
expect 'once removed from ssh-platform-ips.txt the registered address works again' 'status=200 banner=SSH-2.0-' "$ssh_port" "$sshd_ip:22" "$credential"
expect 'once removed from ssh-platform-ips.txt the registered name works again' 'status=200 banner=SSH-2.0-' "$ssh_port" 'sshd.smoke.test:22' "$credential"
attempts=1

echo '== lists are re-read on SIGHUP: revoke everything'
publish_lists '' ''
reload_proxy
attempts=15
expect 'the registered name is revoked' 'status=403' "$ssh_port" 'sshd.smoke.test:22' "$credential"
expect 'the registered address is revoked' 'status=403' "$ssh_port" "$sshd_ip:22" "$credential"
attempts=1

if [ "$failures" -ne 0 ]; then
    echo "$failures check(s) failed" >&2
    exit 1
fi
echo 'all checks passed'
