#!/usr/bin/env python3
# Copyright (C) 2026 Qaap contributors.
# SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
"""One request to a tenant egress proxy listener, for smoke-test.sh.

Prints a single line the shell compares by prefix:
  status=<code>                           what the proxy answered (403 denied by an ACL, 407 credential needed)
  status=200 banner=<SSH-2.0-...>         a CONNECT tunnel was opened and the server spoke first
  error=<reason>                          no answer at all (proxy not up yet, reset, timeout)

It speaks raw HTTP so that nothing (curl, a library) rewrites the request: method, target and the
Proxy-Authorization header are exactly what is given.
"""
import argparse
import base64
import socket
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, required=True, help='published port of the proxy on 127.0.0.1')
    parser.add_argument('--target', required=True, help='host:port to CONNECT to')
    parser.add_argument('--auth', default='', help='user:password for Proxy-Authorization (default: none)')
    parser.add_argument('--method', default='CONNECT', choices=['CONNECT', 'GET'])
    parser.add_argument('--timeout', type=float, default=20.0)
    args = parser.parse_args()

    if args.method == 'CONNECT':
        request_line = f'CONNECT {args.target} HTTP/1.1'
    else:
        request_line = f'GET http://{args.target}/ HTTP/1.1'
    lines = [request_line, f'Host: {args.target}', 'User-Agent: qaap-egress-smoke']
    if args.auth:
        token = base64.b64encode(args.auth.encode('utf-8')).decode('ascii')
        lines.append(f'Proxy-Authorization: Basic {token}')
    payload = ('\r\n'.join(lines) + '\r\n\r\n').encode('ascii')

    try:
        with socket.create_connection(('127.0.0.1', args.port), timeout=args.timeout) as connection:
            connection.settimeout(args.timeout)
            connection.sendall(payload)
            received = b''
            while b'\r\n\r\n' not in received:
                chunk = connection.recv(4096)
                if not chunk:
                    break
                received += chunk
            status_line = received.split(b'\r\n', 1)[0].decode('latin-1')
            parts = status_line.split(' ')
            if len(parts) < 2 or not parts[0].startswith('HTTP/') or not parts[1].isdigit():
                print(f'error=not-http:{status_line[:60]!r}')
                return 0
            status = int(parts[1])
            if args.method != 'CONNECT' or status != 200:
                print(f'status={status}')
                return 0
            # The tunnel is open. An SSH server speaks first, so whatever follows the header block is its banner.
            rest = received.split(b'\r\n\r\n', 1)[1]
            while b'\n' not in rest:
                chunk = connection.recv(4096)
                if not chunk:
                    break
                rest += chunk
            banner = rest.split(b'\n', 1)[0].decode('latin-1').strip()
            print(f'status=200 banner={banner}')
            return 0
    except (OSError, socket.timeout) as error:
        print(f'error={type(error).__name__}')
        return 0


if __name__ == '__main__':
    sys.exit(main())
