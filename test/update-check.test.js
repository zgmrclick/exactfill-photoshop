const assert = require('node:assert/strict');
const test = require('node:test');

const store = new Map();
global.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
};

const updates = require('../update-check.js');
const appInfo = require('../app-info.js');
const manifest = require('../manifest.json');

const release = (tag, url = 'https://github.com/x/y/releases/tag/' + tag) => async () => ({
    ok: true, status: 200, json: async () => ({ tag_name: tag, html_url: url }),
});

test('версії порівнюються числами, а не рядками', () => {
    assert.equal(updates.compareVersions('1.10.0', '1.9.3'), 1);
    assert.equal(updates.compareVersions('v1.7.1', '1.7.1'), 0);
    assert.equal(updates.compareVersions('1.7.0', '1.7.1'), -1);
    assert.equal(updates.compareVersions('2.0', '1.99.99'), 1);
});

test('адреса API виводиться з репозиторію і дозволена в manifest', () => {
    const url = updates.apiUrl();
    assert.equal(url, 'https://api.github.com/repos/zgmrclick/exactfill-photoshop/releases/latest');
    assert.ok(manifest.requiredPermissions.network.domains.includes(new URL(url).origin),
        'без домену в manifest UXP заблокує запит');
});

test('новіший реліз показує банер, однаковий — ні', async () => {
    store.clear();
    const newer = await updates.check({ force: true, fetchImpl: release('v99.0.0') });
    assert.equal(newer.newer, true);
    assert.equal(newer.showBanner, true);
    assert.equal(newer.version, '99.0.0');

    store.clear();
    const same = await updates.check({ force: true, fetchImpl: release('v' + appInfo.version) });
    assert.equal(same.newer, false);
    assert.equal(same.showBanner, false);
});

test('автоперевірка ходить у мережу не частіше разу на добу', async () => {
    store.clear();
    let calls = 0;
    const fetchImpl = async () => { calls++; return release('v99.0.0')(); };
    const t0 = 1_000_000;
    await updates.check({ fetchImpl, now: t0 });
    await updates.check({ fetchImpl, now: t0 + 60_000 });
    assert.equal(calls, 1, 'другий виклик того ж дня — з кешу');
    await updates.check({ fetchImpl, now: t0 + updates.CHECK_EVERY_MS + 1 });
    assert.equal(calls, 2);
});

test('вимкнена автоперевірка мережі не чіпає, ручна — чіпає', async () => {
    store.clear();
    let calls = 0;
    const fetchImpl = async () => { calls++; return release('v99.0.0')(); };
    updates.setAutoEnabled(false);
    assert.equal(await updates.check({ fetchImpl }), null);
    assert.equal(calls, 0);
    await updates.check({ force: true, fetchImpl });
    assert.equal(calls, 1);
    updates.setAutoEnabled(true);
});

test('сховане оновлення не повертається, а наступна версія — показується', async () => {
    store.clear();
    const first = await updates.check({ force: true, fetchImpl: release('v99.0.0') });
    updates.dismiss(first.version);
    const again = await updates.check({ force: true, fetchImpl: release('v99.0.0') });
    assert.equal(again.showBanner, false);
    assert.equal(again.newer, true, 'крапка біля «Налаштувань» лишається');
    const next = await updates.check({ force: true, fetchImpl: release('v99.1.0') });
    assert.equal(next.showBanner, true);
});

test('помилка HTTP і дивний тег не ламають і не пишуть кеш', async () => {
    store.clear();
    await assert.rejects(updates.check({ force: true, fetchImpl: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
    await assert.rejects(updates.check({ force: true, fetchImpl: release('nightly') }), /unexpected tag/);
    assert.equal(store.size, 0);
});

test('ручна перевірка падає на запасний шлях лише при мережевій відмові', async () => {
    store.clear();
    let curlCalls = 0;
    const blocked = async () => { throw new TypeError('Network request failed'); };
    const curl = async () => { curlCalls++; return { ok: true, status: 200, text: async () => '{"tag_name":"v99.0.0"}' }; };
    const info = await updates.check({ force: true, fetchImpl: blocked, fallbackFetch: curl });
    assert.equal(info.version, '99.0.0');
    assert.equal(curlCalls, 1);
    // HTTP-відповідь — це не блок фаєрвола: curl тут нічого не змінить
    await assert.rejects(updates.check({ force: true, fetchImpl: async () => ({ ok: false, status: 404 }), fallbackFetch: curl }), /HTTP 404/);
    assert.equal(curlCalls, 1);
});
