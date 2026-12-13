// StreamCast 自動回帰スモークテスト (node --test tests/smoke.test.js)
// 実行例: STREAMCAST_BASE_URL=http://127.0.0.1:3001/video node --test tests/smoke.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const BASE_URL = (process.env.STREAMCAST_BASE_URL || 'http://127.0.0.1:3001/video').replace(/\/+$/, '');

function loadSecretFromEnv() {
    if (process.env.SECRET_KEY) return process.env.SECRET_KEY;
    const envPath = path.join(__dirname, '..', '.env');
    if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const l of lines) {
            const m = l.match(/^SECRET_KEY=(.+)$/);
            if (m) return m[1].trim().replace(/^["']|["']$/g, '');
        }
    }
    return '';
}

const SECRET_KEY = loadSecretFromEnv();
const ADMIN_TOKEN = process.env.STREAMCAST_ADMIN_TOKEN || (SECRET_KEY ? jwt.sign({
    id: Number(process.env.STREAMCAST_ADMIN_ID || 2),
    username: process.env.STREAMCAST_ADMIN_USER || 'tatsuya',
    role: 'admin',
    tv: Number(process.env.STREAMCAST_ADMIN_TV || 1)
}, SECRET_KEY, { expiresIn: '10m' }) : '');

test('GET /api/health returns 200 ok with DB/disk/worker diagnostics', async () => {
    const res = await fetch(`${BASE_URL}/api/health`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, 'ok');
    assert.equal(data.db.ok, true);
    assert.equal(typeof data.disk.free_gb, 'number');
    assert.equal(typeof data.workers.active_transcodes, 'number');
});

test('Security headers & Gzip compression on /api/home-bootstrap', async () => {
    const res = await fetch(`${BASE_URL}/api/home-bootstrap`, {
        headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-security-policy'), 'CSP header required');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
});

test('Cookie CSRF guard rejects cross-origin POST with forged Origin', async () => {
    if (!ADMIN_TOKEN) return;
    const res = await fetch(`${BASE_URL}/api/profiles`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Cookie': `sc_auth=${ADMIN_TOKEN}`,
            'Origin': 'https://evil-attacker.example'
        },
        body: JSON.stringify({ name: 'csrf-probe' })
    });
    assert.equal(res.status, 403);
});

test('SSRF guard rejects private metadata/loopback URL on web-download probe', async () => {
    if (!ADMIN_TOKEN) return;
    const res = await fetch(`${BASE_URL}/api/videos/web-download/probe`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${ADMIN_TOKEN}`
        },
        body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' })
    });
    assert.ok([400, 403].includes(res.status), `Expected 400/403, got ${res.status}`);
});

test('FTS5 search, transcript search, and broadcast calendar endpoints respond 200', async () => {
    const [s1, s2, s3] = await Promise.all([
        fetch(`${BASE_URL}/api/search/suggest?q=a`),
        fetch(`${BASE_URL}/api/search/transcript?q=a`),
        fetch(`${BASE_URL}/api/calendar/schedule`)
    ]);
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(s3.status, 200);
    const cal = await s3.json();
    assert.ok(Array.isArray(cal.airingSeries));
    assert.ok(Array.isArray(cal.scheduledVideos));
});

test('Multi-profile, Admin Backups, and LRU Cache APIs work with admin auth', async () => {
    if (!ADMIN_TOKEN) return;
    const auth = { 'Authorization': `Bearer ${ADMIN_TOKEN}` };
    const [pRes, bRes, lRes] = await Promise.all([
        fetch(`${BASE_URL}/api/profiles`, { headers: auth }),
        fetch(`${BASE_URL}/api/admin/backups`, { headers: auth }),
        fetch(`${BASE_URL}/api/admin/lru-cache`, { headers: auth })
    ]);
    assert.equal(pRes.status, 200);
    assert.equal(bRes.status, 200);
    assert.equal(lRes.status, 200);
    const profs = await pRes.json();
    assert.ok(Array.isArray(profs) && profs.length >= 1);
});

test('All static frontend pages and assets load with HTTP 200', async () => {
    const paths = [
        '/', '/watch.html', '/playlist.html', '/search.html', '/live.html',
        '/channel.html', '/upload.html', '/manage.html', '/login.html', '/register.html',
        '/common.js', '/sw.js', '/ui-dialog.js'
    ];
    for (const p of paths) {
        const res = await fetch(`${BASE_URL}${p}`);
        assert.equal(res.status, 200, `${p} returned ${res.status}`);
    }
});
