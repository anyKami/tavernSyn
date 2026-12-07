import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { connectUsbPeer, startUsbServer, syncUsb, USB_PROTOCOL } from '../helper/usb-service.mjs';
import { seal } from '../lib/manifest.mjs';
import { SyncError } from '../lib/io.mjs';

const phone = { deviceId: randomUUID(), deviceName: 'phone' };
const pc = { deviceId: randomUUID(), deviceName: 'pc' };

async function fixture(t, heartbeatMs = 25) {
    const session = {
        device: phone, stage: 'idle', failures: [],
        status() { return { protocol: USB_PROTOCOL, ...phone, stage: this.stage, job: this.job }; },
        async fail(error) { this.failures.push(error); this.stage = 'failed'; },
    };
    const server = await startUsbServer(session, { port: 0, idleMs: 10000, peerTimeoutMs: 200 });
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.port;
    const link = await connectUsbPeer({ device: pc }, { origin, heartbeatMs });
    t.after(() => link.close());
    return { session, server, link, origin };
}

for (const direction of ['pull', 'push']) {
    test('phone releases selected ' + direction + ' when the PC disappears between requests', { timeout: 4000 }, async t => {
        const { server, session, link } = await fixture(t);
        await link.chooseDirection(direction);
        // A live PC can take time stopping ST and acquiring its local lock.
        await delay(450);
        assert.equal(session.stage, 'idle');
        link.close();
        const reason = await server.closed;
        assert.equal(reason?.code, 'USB_NETWORK');
        assert.equal(session.stage, 'failed');
    });
}

test('a half-open upload cannot hold the phone port after the peer is lost', { timeout: 4000 }, async t => {
    const { server, session, link, origin } = await fixture(t);
    const { id } = await link.chooseDirection('push');
    let entered;
    const receiving = new Promise(resolve => { entered = resolve; });
    session.receive = async readable => {
        session.stage = 'receiving';
        for await (const chunk of readable) { assert.ok(chunk.length); entered(); }
        assert.fail('incomplete upload ended normally');
    };
    const upload = http.request(origin + '/receive', { method: 'POST', agent: false, headers: {
        authorization: 'Bearer ' + link.token, 'content-type': 'application/octet-stream',
        'x-tavernsyn-job': id, 'x-tavernsyn-peer': Buffer.from(JSON.stringify(pc)).toString('base64url'),
    } });
    upload.on('error', () => {});
    t.after(() => upload.destroy());
    upload.write('partial'); await receiving;
    link.close();
    // Actual payload traffic keeps the session live even if no heartbeat gets
    // through. After the stream stalls, the phone must release it on its own.
    for (let i = 0; i < 6; i++) {
        await delay(75); assert.equal(session.stage, 'receiving'); upload.write('more');
    }
    assert.equal((await server.closed)?.code, 'USB_NETWORK');
    assert.equal(session.failures[0]?.code, 'USB_NETWORK');
});

test('legacy heartbeat peers keep the original longer idle window', { timeout: 4000 }, async t => {
    const { server, session, link, origin } = await fixture(t, 60000);
    await link.chooseDirection('pull'); link.close();
    await delay(450);
    const response = await fetch(origin + '/status', { headers: { authorization: 'Bearer ' + link.token, connection: 'close' } });
    assert.equal(response.status, 200); await response.text();
    await server.close(); assert.deepEqual(session.failures, []);
});

test('normal phone shutdown releases a TCP connection that sent no HTTP headers', { timeout: 4000 }, async t => {
    const { server } = await fixture(t);
    const socket = net.connect(server.port, '127.0.0.1');
    t.after(() => socket.destroy());
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const ended = new Promise(resolve => socket.once('close', resolve));
    await server.close(); await ended;
});

test('a lost heartbeat response does not block all subsequent heartbeats', { timeout: 4000 }, async t => {
    const token = '12'.repeat(16);
    let polls = 0, second;
    const retried = new Promise(resolve => { second = resolve; });
    const server = http.createServer((req, res) => {
        if (req.url === '/status') {
            if (++polls === 1) return;
            second();
        }
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ protocol: USB_PROTOCOL, ...phone, stage: 'idle', token }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const link = await connectUsbPeer({ device: pc }, { origin: 'http://127.0.0.1:' + server.address().port, heartbeatMs: 25 });
    t.after(() => link.close());
    await retried; link.close(); assert.ok(polls >= 2);
});

test('peer loss drains a phone apply before releasing it and preserves the committed result', { timeout: 4000 }, async t => {
    const { server, session, link, origin } = await fixture(t);
    const { id } = await link.chooseDirection('push');
    let finishApply;
    session.stage = 'received'; session.job = { id };
    session.apply = async () => {
        session.stage = 'applying';
        await new Promise(resolve => { finishApply = resolve; });
        session.stage = 'completed';
    };
    const response = await fetch(origin + '/apply', { method: 'POST', headers: {
        authorization: 'Bearer ' + link.token, 'content-type': 'application/json', connection: 'close',
    }, body: JSON.stringify({ id }) });
    assert.equal(response.status, 202); await response.text();
    link.close();
    let closed = false; server.closed.then(() => { closed = true; });
    try {
        await delay(450);
        await assert.rejects(fetch(origin + '/status', { headers: { authorization: 'Bearer ' + link.token } }));
        assert.equal(closed, false);
        assert.equal(session.stage, 'applying');
    } finally { finishApply(); }
    await server.closed;
    assert.equal(session.stage, 'completed');
    assert.deepEqual(session.failures, []);
});

for (const report of ['phone status', 'phone HTTP response', 'PC apply']) {
    test('recovery stays scoped to the affected device: ' + report, async t => {
        const localApply = report === 'PC apply', direction = localApply ? 'pull' : 'push';
        const message = '锁与恢复日志需要管理员检查。', id = randomUUID(), manifest = seal([]);
        let applying = false, recorded;
        const server = http.createServer(async (req, res) => {
            for await (const _ of req) { /* Drain the small test snapshot or control request. */ }
            const status = { protocol: USB_PROTOCOL, ...phone, job: { id } };
            const reply = (value, code = 200) => {
                res.writeHead(code, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(value));
            };
            switch (req.url) {
                case '/hello': return reply({ ...status, stage: 'idle' });
                case '/select': return reply({ id, direction, selectedBy: 'computer' });
                case '/receive': return reply({ id, digest: manifest.digest });
                case '/export': return reply({ accepted: true, id }, 202);
                case '/payload':
                    res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-tavernsyn-job': id, 'x-tavernsyn-digest': manifest.digest });
                    res.end(); return;
                case '/apply':
                    applying = true;
                    return report === 'phone HTTP response' ? reply({ error: 'RECOVERY_REQUIRED', message }, 409) : reply({ accepted: true }, 202);
                case '/status':
                    if (applying) return reply({ ...status, stage: 'failed', job: { id, phase: 'RECOVERY_REQUIRED', error: { code: 'RECOVERY_REQUIRED', message } } });
                    return reply({ ...status, stage: localApply ? 'exported' : 'received' });
                default: return reply({}, 404);
            }
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
        const session = {
            device: pc, status: () => ({ stage: 'idle' }), export: async () => ({ payload: process.cwd(), manifest }),
            async receive(res) { for await (const _ of res) {} return { digest: manifest.digest }; },
            async apply() { throw new SyncError('RECOVERY_REQUIRED', message); },
            async fail(error) { recorded = error; },
        };
        const expected = localApply ? 'RECOVERY_REQUIRED' : 'USB_REMOTE_RECOVERY_REQUIRED';
        await assert.rejects(syncUsb(session, { origin: 'http://127.0.0.1:' + server.address().port,
            token: '12'.repeat(16), direction, pollMs: 5 }), { code: expected });
        assert.equal(recorded.code, expected);
        assert.ok(recorded.message.includes(message));
        if (!localApply) assert.match(recorded.message, /手机端/);
    });
}
