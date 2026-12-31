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
import * as express from '@theia/core/shared/express';
import { Container, ContainerModule } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { BrowserConnectionTokenBackendContribution, HttpConnectionValidator } from '@theia/core/lib/node/hosting/browser-connection-token';
import downloadModule from '@theia/filesystem/lib/node/download/file-download-backend-module';
import { FileDownloadEndpoint } from '@theia/filesystem/lib/node/download/file-download-endpoint';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapFileDownloadEndpoint } from './qaap-file-download-endpoint';
import { QaapHttpConnectionValidator } from './qaap-http-connection-validator';
import { QaapNodeFileUploadService } from './qaap-node-file-upload-service';

/** The real ownership rules; only the identity comes from a header. */
class TestAuthGuard extends QaapGithubAuthGuard {
    override authenticate(req: { headers: http.IncomingHttpHeaders }): QaapGithubAuthContext {
        const login = req.headers['x-test-login'];
        if (login === 'skip') {
            return { kind: 'skip', userLogin: 'local' };
        }
        return typeof login === 'string'
            ? { kind: 'authenticated', userLogin: login, sessionId: login } as unknown as QaapGithubAuthContext
            : { kind: 'unauthorized' };
    }
}

class TestUploadService extends QaapNodeFileUploadService {
    uploadDir = '';

    protected override async getTemporaryUploadDest(): Promise<string> {
        return this.uploadDir;
    }
}

describe('Qaap file routes', () => {
    const ENV_KEYS = ['QAAP_REPOS_ROOT', 'THEIA_PLUGINS_DIR', 'THEIA_CONFIG_DIR'] as const;
    const savedEnv = new Map<string, string | undefined>();
    let root: string;
    let own: string;
    let foreign: string;
    let secret: string;
    let icon: string;
    let uploads: string;
    let server: http.Server;

    const container = (guarded: boolean): Container => {
        const result = new Container();
        result.bind(ILogger).to(MockLogger).inSingletonScope();
        result.load(downloadModule);
        result.load(new ContainerModule((bind, _unbind, _isBound, rebind) => {
            bind(QaapGithubSessionStore).toConstantValue({} as QaapGithubSessionStore);
            bind(QaapGithubAuthGuard).to(TestAuthGuard).inSingletonScope();
            bind(TestUploadService).toSelf().inSingletonScope();
            // Stands in for Theia's token cookie check, which only the local single-user mode uses.
            bind(BrowserConnectionTokenBackendContribution).toConstantValue({
                validateRequest: (req: express.Request, res: express.Response, next: express.NextFunction) =>
                    req.headers['x-test-token'] ? next() : res.sendStatus(403)
            } as unknown as BrowserConnectionTokenBackendContribution);
            if (guarded) {
                bind(HttpConnectionValidator).to(QaapHttpConnectionValidator).inSingletonScope();
                bind(QaapFileDownloadEndpoint).toSelf().inSingletonScope();
                rebind(FileDownloadEndpoint).toService(QaapFileDownloadEndpoint);
            } else {
                const open: HttpConnectionValidator = { validateRequest: (_req, _res, next) => next() };
                bind(HttpConnectionValidator).toConstantValue(open);
            }
        }));
        return result;
    };

    const start = async (guarded: boolean): Promise<http.Server> => {
        const app = express();
        const services = container(guarded);
        services.get(FileDownloadEndpoint).configure(app);
        const upload = services.get(TestUploadService);
        upload.uploadDir = uploads;
        await upload.configure(app);
        return new Promise(resolve => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
    };

    const request = (url: string, login?: string, init: RequestInit = {}, target = server): Promise<Response> =>
        fetch(`http://127.0.0.1:${(target.address() as AddressInfo).port}${url}`, {
            ...init,
            headers: { ...(login ? { 'x-test-login': login } : {}), ...(init.headers as Record<string, string> | undefined) },
        });

    const uri = (fsPath: string): string => FileUri.create(fsPath).toString();
    const single = (fsPath: string): string => `/file?${encodeURIComponent(uri(fsPath))}`;
    const prepare = (fsPath: string): string => `/files/?uri=${encodeURIComponent(uri(fsPath))}`;
    const put = (...paths: string[]): RequestInit =>
        ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uris: paths.map(uri) }) });

    before(async () => {
        ENV_KEYS.forEach(key => savedEnv.set(key, process.env[key]));
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-file-routes-')));
        const write = (relative: string, content: string): string => {
            const file = path.join(root, relative);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
            return file;
        };
        own = write('repos/users/alice/acme/app/own file.txt', 'own');
        write('repos/users/alice/acme/app/other.txt', 'other');
        foreign = write('repos/users/bob/acme/app/foreign.txt', 'foreign');
        secret = write('secret.txt', 'secret');
        icon = write('plugins/ext/icon.svg', '<svg/>');
        uploads = path.join(root, 'uploads');
        fs.mkdirSync(uploads);
        fs.symlinkSync(secret, path.join(path.dirname(own), 'link.txt'));
        process.env.QAAP_REPOS_ROOT = path.join(root, 'repos');
        process.env.THEIA_PLUGINS_DIR = path.join(root, 'plugins');
        process.env.THEIA_CONFIG_DIR = path.join(root, 'config');
        server = await start(true);
    });

    after(async () => {
        await new Promise(resolve => server ? server.close(resolve) : resolve(undefined));
        for (const [key, value] of savedEnv) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('refuses every route without a session', async () => {
        for (const url of [single(own), single(secret), prepare(own), '/files', '/files/download/?id=x', '/FILE?x', '/file/?x', '/file']) {
            expect((await request(url)).status, url).to.equal(401);
        }
        expect((await request('/files', undefined, put(own))).status).to.equal(401);
        expect((await request(single(own), undefined, { method: 'HEAD' })).status).to.equal(401);
    });

    it('replaces upstream routes that do not check the caller', async () => {
        const upstream = await start(false);
        try {
            expect(await (await request(single(secret), undefined, {}, upstream)).text()).to.equal('secret');
        } finally {
            await new Promise(resolve => upstream.close(resolve));
        }
    });

    it('serves and downloads the caller\'s own files', async () => {
        expect(await (await request(single(own), 'alice')).text()).to.equal('own');
        const prepared = await request(prepare(own), 'alice');
        expect(prepared.status).to.equal(200);
        const { id } = await prepared.json() as { id: string };
        expect(await (await request(`/files/download/?id=${id}`, 'alice')).text()).to.equal('own');
        expect((await request(`/files/download/?id=${id}`)).status).to.equal(401);
        expect((await request('/files', 'alice', put(own, path.join(path.dirname(own), 'other.txt')))).status).to.equal(200);
    });

    it('refuses foreign files, server files, symlink escapes and traversal', async () => {
        const link = path.join(path.dirname(own), 'link.txt');
        for (const target of [foreign, secret, link]) {
            expect((await request(single(target), 'alice')).status, target).to.equal(403);
            expect((await request(prepare(target), 'alice')).status, target).to.equal(403);
            expect((await request('/files', 'alice', put(own, target))).status, target).to.equal(403);
        }
        const traversal = encodeURIComponent(`file://${path.dirname(own)}/../../../bob/acme/app/foreign.txt`);
        expect((await request(`/file?${traversal}`, 'alice')).status).to.be.oneOf([400, 403]);
        expect((await request(`/files/?uri=${traversal}`, 'alice')).status).to.be.oneOf([400, 403]);
        expect((await request('/file?%E0%A4%A', 'alice')).status).to.equal(400);
        expect((await request(`${prepare(own)}&uri=${encodeURIComponent(uri(secret))}`, 'alice')).status).to.equal(400);
    });

    it('serves extension icons to a signed-in user through /file only', async () => {
        expect((await request(single(icon), 'alice')).status).to.equal(200);
        expect((await request(prepare(icon), 'alice')).status).to.equal(403);
        expect((await request(single(icon))).status).to.equal(401);
    });

    it('refuses a cross-site request that carries the session', async () => {
        for (const site of ['cross-site', 'same-site']) {
            expect((await request(prepare(own), 'alice', { headers: { 'sec-fetch-site': site } })).status).to.equal(403);
        }
    });

    it('keeps the connection check of Theia, and no path limits, in the local single-user mode', async () => {
        const local = { headers: { 'x-test-token': '1' } };
        expect(await (await request(single(secret), 'skip', local)).text()).to.equal('secret');
        expect((await request(prepare(secret), 'skip', local)).status).to.equal(200);
        expect((await request(single(secret), 'skip')).status).to.equal(403);
    });

    it('does not store an upload before checking the session', async () => {
        const upload = (login?: string): Promise<Response> => {
            const body = new FormData();
            body.set('uri', uri(path.join(path.dirname(own), 'uploaded.txt')));
            body.set('file', new Blob(['data']), 'uploaded.txt');
            return request('/file-upload', login, { method: 'POST', body });
        };
        expect((await upload()).status).to.equal(401);
        expect(fs.readdirSync(uploads)).to.deep.equal([]);
        expect((await upload('alice')).status).to.equal(200);
        expect(fs.readFileSync(path.join(path.dirname(own), 'uploaded.txt'), 'utf8')).to.equal('data');
    });
});
