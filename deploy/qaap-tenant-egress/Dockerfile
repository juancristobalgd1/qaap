FROM debian:bookworm-slim@sha256:7ff6ba31527b9e336162fa061746c366c4b2032f4d2cff2078bea43f78efe3f8

RUN apt-get update \
    && apt-get install -y --no-install-recommends squid ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY squid.conf /etc/squid/squid.conf
COPY allowed-domains.txt /etc/squid/allowed-domains.txt
# Default for a proxy started without the per-tenant mount: sentinel only (`.invalid` never resolves), so it parses.
COPY tenant-domains.default.txt /etc/squid/tenant/domains.txt
# Same for the SSH listener (3129): sentinel-only lists and an empty htpasswd, so a proxy started without a credential
# accepts nobody. The control plane's per-tenant mount replaces the whole directory.
COPY ssh-hosts.default.txt /etc/squid/tenant/ssh-hosts.txt
COPY ssh-ips.default.txt /etc/squid/tenant/ssh-ips.txt
# Platform addresses the SSH listener refuses (platform_dst): sentinel only, the control plane writes the real list.
COPY ssh-platform-ips.default.txt /etc/squid/tenant/ssh-platform-ips.txt
COPY ssh.default.htpasswd /etc/squid/tenant/ssh.htpasswd
RUN chmod 0755 /etc/squid/tenant && chmod 0644 /etc/squid/tenant/domains.txt /etc/squid/tenant/ssh-hosts.txt /etc/squid/tenant/ssh-ips.txt /etc/squid/tenant/ssh-platform-ips.txt /etc/squid/tenant/ssh.htpasswd
RUN squid -k parse -f /etc/squid/squid.conf

USER proxy
EXPOSE 3128 3129
ENTRYPOINT ["squid", "-N", "-f", "/etc/squid/squid.conf"]
