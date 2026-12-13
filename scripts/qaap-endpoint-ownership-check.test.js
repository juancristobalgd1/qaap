#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { extractEndpoints } = require('./qaap-endpoint-ownership-check');

function scan(source) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-route-ownership-'));
    const file = path.join(directory, 'route.ts');
    try {
        fs.writeFileSync(file, source);
        return extractEndpoints(file);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test('a guard in an unrelated method does not guard a route', () => {
    const [endpoint] = scan(`
        class Routes {
            configure(app: Application): void {
                app.post('/public', (req, res) => this.handlePublic(req, res));
            }
            protected handlePublic(req: Request, res: Response): void { res.sendStatus(200); }
            protected unrelatedAdmin(req: Request, res: Response): void {
                this.auth.requireOwner(req, res);
            }
        }
    `);
    assert.equal(endpoint.guarded, false);
    assert.deepEqual(endpoint.markers, []);
});

test('a loopback check in an unrelated helper does not guard a route', () => {
    const [endpoint] = scan(`
        class Routes {
            configure(router: Router): void {
                router.get('/health', (req, res) => this.handleHealth(req, res));
            }
            protected handleHealth(req: Request, res: Response): void { res.json({ ready: true }); }
            protected unrelatedDeploy(req: Request): boolean { return this.isLoopback(req); }
        }
    `);
    assert.equal(endpoint.guarded, false);
    assert.deepEqual(endpoint.markers, []);
});

test('a guard reached through the route handler delegation is recognized', () => {
    const [endpoint] = scan(`
        class Routes {
            configure(app: Application): void {
                app.post('/internal', (req, res) => this.handleFence(req, res));
            }
            protected handleFence(req: Request, res: Response): void {
                if (!this.isLoopback(req) || !this.hasAdmissionToken(req)) { res.sendStatus(404); }
            }
            protected hasAdmissionToken(req: Request): boolean { return this.token(req); }
        }
    `);
    assert.equal(endpoint.guarded, true);
    assert.ok(endpoint.markers.includes('this.isLoopback(req)'));
    assert.ok(endpoint.markers.includes('this.hasAdmissionToken(req)'));
});
