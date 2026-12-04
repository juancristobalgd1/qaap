// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as express from '@theia/core/shared/express';
import { qaapServeBrotli } from './qaap-brotli-static-contribution';

/**
 * What the window of an SSH remote downloads from the remote backend: the application's `lib/frontend` with the `.br`
 * companions the desktop app uploaded next to `bundle.js` / `bundle.css` (no `.gz` ones: the Electron build writes none),
 * served by the same middleware and `express.static` the backend binds. Real HTTP, so the bytes counted are the bytes on the wire.
 */
describe('qaapServeBrotli on the frontend of an SSH remote backend', () => {

    const bundle = '/* qaap bundle */\n' + 'export function qaapExample() { return [1, 2, 3].map(value => value * 2); }\n'.repeat(20000);
    let frontendDir: string;
    let server: http.Server;
    let port: number;

    before(async () => {
        frontendDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-frontend-'));
        fs.writeFileSync(path.join(frontendDir, 'bundle.js'), bundle);
        fs.writeFileSync(path.join(frontendDir, 'bundle.js.br'), zlib.brotliCompressSync(bundle));
        fs.writeFileSync(path.join(frontendDir, 'plain.js'), bundle);
        const app = express();
        app.use((req, res, next) => {
            qaapServeBrotli(req, res, frontendDir).then(() => next(), next);
        });
        app.use(express.static(frontendDir));
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(frontendDir, { recursive: true, force: true });
    });

    /** The response as it crossed the wire: the `http` module never decompresses. */
    function get(url: string, acceptEncoding?: string): Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }> {
        return new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port, path: url, headers: acceptEncoding ? { 'Accept-Encoding': acceptEncoding } : {} }, response => {
                const chunks: Buffer[] = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
            }).on('error', reject);
        });
    }

    it('sends the Brotli companion with Content-Encoding: br to a client that accepts it', async () => {
        const { headers, body } = await get('/bundle.js', 'gzip, deflate, br');
        expect(headers['content-encoding']).to.equal('br');
        expect(headers['content-type']).to.contain('text/javascript');
        expect(headers['vary']).to.contain('Accept-Encoding');
        expect(zlib.brotliDecompressSync(body).toString()).to.equal(bundle);
        // The point of the companion: a fraction of the bytes crosses the tunnel.
        expect(body.length).to.be.lessThan(Buffer.byteLength(bundle) / 20);
    });

    it('sends the plain file to a client that does not accept Brotli', async () => {
        for (const encoding of [undefined, 'gzip', 'identity']) {
            const { headers, body } = await get('/bundle.js', encoding);
            expect(headers['content-encoding'], String(encoding)).to.equal(undefined);
            expect(headers['vary'], String(encoding)).to.contain('Accept-Encoding');
            expect(body.toString(), String(encoding)).to.equal(bundle);
        }
    });

    it('sends a file without a companion as it is, even to a client that accepts Brotli', async () => {
        const { headers, body } = await get('/plain.js', 'br');
        expect(headers['content-encoding']).to.equal(undefined);
        expect(body.length).to.equal(Buffer.byteLength(bundle));
    });
});
