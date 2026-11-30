'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createServer } = require('../server');

async function withServer(run, serverOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'police-radar-test-'));
  const dataFile = path.join(directory, 'markers.json');
  let currentTime = Date.now();
  const admin = serverOptions.admin === null ? undefined : (serverOptions.admin || { username: 'admin', password: 'admin-password-1' });
  const server = createServer({ ...serverOptions, admin, dataFile, now: () => currentTime });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const healthResponse = await fetch(`${baseUrl}/api/health`);
  const csrfCookie = (healthResponse.headers.get('set-cookie') || '').match(/pr_csrf=[^;]+/);
  const csrfToken = csrfCookie ? csrfCookie[0].split('=')[1] : '';
  const csrfCookiePair = csrfCookie ? csrfCookie[0] : '';
  const helpers = {
    async login(username = 'admin', password = 'admin-password-1') {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (!response.ok) throw new Error(`Login failed with status ${response.status}`);
      const setCookie = response.headers.get('set-cookie') || '';
      const match = setCookie.match(/pr_session=[^;]+/);
      if (!match) throw new Error('Login response had no session cookie');
      return match[0];
    },
    jsonHeaders(cookie) {
      return { 'content-type': 'application/json', cookie: `${csrfCookiePair}; ${cookie}`, 'x-csrf-token': csrfToken };
    },
    csrfOnlyHeaders() {
      return { 'content-type': 'application/json', cookie: csrfCookiePair, 'x-csrf-token': csrfToken };
    },
  };
  try {
    await run(baseUrl, dataFile, (value) => { currentTime = value; }, () => currentTime, helpers);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('proxies validated place searches through the server', async () => {
  const results = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { name: 'Filadelfia', country: 'Paraguay' },
      geometry: { type: 'Point', coordinates: [-60.0351707, -22.3525402] },
    }],
  };
  let upstreamUrl;
  let upstreamRequests = 0;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent('Filadelfia, Paraguay')}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), results);
    assert.equal(upstreamRequests, 1);
    const parsedUrl = new URL(upstreamUrl);
    assert.equal(parsedUrl.origin, 'https://photon.komoot.io');
    assert.equal(parsedUrl.pathname, '/api/');
    assert.equal(parsedUrl.searchParams.get('q'), 'Filadelfia, Paraguay');
    assert.equal(parsedUrl.searchParams.get('limit'), '6');
    assert.equal(parsedUrl.searchParams.has('lang'), false);

    assert.equal((await fetch(`${baseUrl}/api/search?q=ab`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/search?q=${'x'.repeat(121)}`)).status, 400);
    assert.equal(upstreamRequests, 1);
  }, {
    fetch: async (url) => {
      upstreamRequests += 1;
      upstreamUrl = String(url);
      return { ok: true, status: 200, json: async () => results };
    },
  });
});

test('serves the camera marker SVG', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/assets/icons/camera-marker.svg`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.match(await response.text(), /<title id="camera-title">Cámara fija<\/title>/);
  });
});

test('serves the police head marker SVG', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/assets/icons/police-head.svg`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.match(await response.text(), /<title id="police-head-title">Police officer head<\/title>/);
  });
});

function createMarker(overrides = {}) {
  const now = Date.now();
  return {
    id: `test-${Math.random().toString(36).slice(2)}`,
    lat: -22.35,
    lng: -60.03,
    createdAt: now,
    expiresAt: now + 2 * 60 * 60 * 1000,
    source: 'map-click',
    userId: 'test-user',
    ...overrides,
  };
}

test('shares, persists and removes markers through the API', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const marker = createMarker();
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);
    const createdData = await created.json();
    assert.equal(createdData.markers.length, 1);
    assert.deepEqual(createdData.heatmap, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), { markers: [{ ...marker, userId: createdData.markers[0].userId }], heatmap: [], cameras: [] });
    assert.notEqual(createdData.markers[0].userId, 'test-user');

    const listed = await fetch(`${baseUrl}/api/markers`);
    const listedData = await listed.json();
    assert.deepEqual(listedData.markers, createdData.markers);
    assert.deepEqual(listedData.heatmap, []);

    const removed = await fetch(`${baseUrl}/api/markers/${marker.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(cookie) });
    assert.equal(removed.status, 200);
    const removedData = await removed.json();
    assert.deepEqual(removedData.markers, []);
    assert.deepEqual(removedData.heatmap, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), { markers: [], heatmap: [], cameras: [] });
  });
});

test('shares permanent camera markers until explicitly deleted', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const camera = {
      id: 'camera-test-1',
      lat: -22.35,
      lng: -60.03,
      createdAt: getNow(),
      userId: 'test-user',
    };
    const invalid = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ ...camera, lat: 91 }),
    });
    assert.equal(invalid.status, 400);

    const created = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(camera),
    });
    assert.equal(created.status, 201);
    const createdData = await created.json();
    assert.deepEqual(createdData.cameras, [{ ...camera, userId: createdData.cameras[0].userId }]);
    assert.deepEqual(createdData.markers, []);
    assert.deepEqual(createdData.heatmap, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), {
      markers: [],
      heatmap: [],
      cameras: [{ ...camera, userId: createdData.cameras[0].userId }],
    });

    setNow(camera.createdAt + 365 * 24 * 60 * 60 * 1000);
    const listed = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.deepEqual(listed.cameras, createdData.cameras);
    assert.deepEqual(listed.markers, []);
    assert.deepEqual(listed.heatmap, []);

    const freshCookie = await helpers.login();
    const deleted = await fetch(`${baseUrl}/api/cameras/${camera.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(freshCookie) });
    assert.equal(deleted.status, 200);
    const deletedData = await deleted.json();
    assert.deepEqual(deletedData.cameras, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), {
      markers: [],
      heatmap: [],
      cameras: [],
    });
  });
});

test('adds one validated comment to a shared marker', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const marker = createMarker();
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);

    const commentResponse = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ text: '  Kontrolle auf der Straße  ' }),
    });
    assert.equal(commentResponse.status, 200);
    const commented = await commentResponse.json();
    assert.equal(commented.markers[0].comment.text, 'Kontrolle auf der Straße');
    assert.equal(typeof commented.markers[0].comment.createdAt, 'number');
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).markers[0].comment.text, 'Kontrolle auf der Straße');

    const restartedServer = createServer({ dataFile });
    await new Promise((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = restartedServer.address();
      const reloaded = await (await fetch(`http://127.0.0.1:${address.port}/api/markers`)).json();
      assert.equal(reloaded.markers[0].comment.text, 'Kontrolle auf der Straße');
    } finally {
      await new Promise((resolve, reject) => restartedServer.close((error) => error ? reject(error) : resolve()));
    }

    const duplicate = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ text: 'Another comment' }),
    });
    assert.equal(duplicate.status, 409);

    const blank = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(blank.status, 400);

    const tooLong = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ text: 'x'.repeat(281) }),
    });
    assert.equal(tooLong.status, 400);

    const missingMarker = await fetch(`${baseUrl}/api/markers/not-found/comment`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ text: 'This marker does not exist' }),
    });
    assert.equal(missingMarker.status, 404);

    const anonymous = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: helpers.csrfOnlyHeaders(),
      body: JSON.stringify({ text: 'sin sesión' }),
    });
    assert.equal(anonymous.status, 401);
  });
});

test('allows only the marker creator to select a vehicle type during the first two minutes', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'bob', password: 'bob-password-1', role: 'user' }),
    });
    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    const bobCookie = await helpers.login('bob', 'bob-password-1');

    const marker = createMarker();
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);
    const createdData = await created.json();
    const ownerId = createdData.markers[0].userId;
    assert.notEqual(ownerId, 'test-user');

    const vehicleUrl = `${baseUrl}/api/markers/${marker.id}/vehicle`;
    const selectVehicle = (cookie, vehicleType) => fetch(vehicleUrl, {
      method: 'PUT',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ vehicleType }),
    });

    assert.equal((await selectVehicle(bobCookie, 'car')).status, 403);
    assert.equal((await selectVehicle(aliceCookie, 'bicycle')).status, 400);

    const selected = await selectVehicle(aliceCookie, 'motorcycle');
    assert.equal(selected.status, 200);
    assert.equal((await selected.json()).markers[0].vehicleType, 'motorcycle');
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).markers[0].vehicleType, 'motorcycle');

    setNow(marker.createdAt + 2 * 60 * 1000);
    assert.equal((await selectVehicle(aliceCookie, 'car')).status, 409);
    const persisted = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.equal(persisted.markers[0].vehicleType, 'motorcycle');
  });
});

test('allows up to ten active markers per user and replaces only the oldest on the eleventh', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const baseTime = getNow();
    const createdIds = [];
    let responseData;

    for (let index = 0; index < 11; index += 1) {
      const marker = createMarker({
        id: `limit-${index}`,
        lat: -22.35 + index * 0.001,
        createdAt: baseTime + index,
        expiresAt: baseTime + index + 2 * 60 * 60 * 1000,
      });
      createdIds.push(marker.id);
      const response = await fetch(`${baseUrl}/api/markers`, {
        method: 'POST',
        headers: helpers.jsonHeaders(cookie),
        body: JSON.stringify(marker),
      });
      assert.equal(response.status, 201);
      responseData = await response.json();
      assert.equal(responseData.replacedOldest, index === 10);
      setNow(baseTime + index + 1);
    }

    assert.equal(responseData.markers.length, 10);
    assert.deepEqual(responseData.markers.map((marker) => marker.id), createdIds.slice(1));
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).markers.map((marker) => marker.id), createdIds.slice(1));
  });
});

test('shares qualifying heatmap history after marker expiry and prunes it after 30 days', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const createdAt = getNow();
    const marker = createMarker({
      createdAt,
      expiresAt: createdAt + 2 * 60 * 60 * 1000,
    });
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);

    setNow(createdAt + 2 * 60 * 1000);
    const atTwoMinutes = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.deepEqual(atTwoMinutes.heatmap, []);

    setNow(createdAt + 2 * 60 * 1000 + 1);
    const mature = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.equal(mature.heatmap.length, 1);
    assert.deepEqual(mature.heatmap[0], {
      lat: marker.lat,
      lng: marker.lng,
      recordedAt: createdAt + 2 * 60 * 1000,
    });

    setNow(marker.expiresAt + 1);
    const expired = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.deepEqual(expired.markers, []);
    assert.equal(expired.heatmap.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).heatmap.length, 1);

    const restartedServer = createServer({ dataFile, now: getNow, admin: { username: 'admin', password: 'admin-password-1' } });
    await new Promise((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = restartedServer.address();
      const reloaded = await (await fetch(`http://127.0.0.1:${address.port}/api/markers`)).json();
      assert.deepEqual(reloaded.markers, []);
      assert.deepEqual(reloaded.heatmap, expired.heatmap);
    } finally {
      await new Promise((resolve, reject) => restartedServer.close((error) => error ? reject(error) : resolve()));
    }

    setNow(createdAt + 2 * 60 * 1000 + 30 * 24 * 60 * 60 * 1000);
    const retainedOut = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.deepEqual(retainedOut.heatmap, []);
  });
});

test('does not archive a marker removed before the two-minute dwell threshold', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const createdAt = getNow();
    const marker = createMarker({
      createdAt,
      expiresAt: createdAt + 2 * 60 * 60 * 1000,
    });
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);

    setNow(createdAt + 2 * 60 * 1000 - 1);
    const removed = await fetch(`${baseUrl}/api/markers/${marker.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(cookie) });
    assert.equal(removed.status, 200);
    const removedData = await removed.json();
    assert.deepEqual(removedData.markers, []);
    assert.deepEqual(removedData.heatmap, []);
  });
});

test('rejects duplicate nearby markers, concurrent duplicates and malformed coordinates', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const first = createMarker();
    const create = (marker) => fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(marker),
    });

    assert.equal((await create(first)).status, 201);
    const duplicate = createMarker({ id: 'second', userId: 'another-user', lat: first.lat, lng: first.lng });
    assert.equal((await create(duplicate)).status, 409);

    const simultaneous = await Promise.all([
      create(createMarker({ id: 'concurrent-a', lat: 0, lng: 0 })),
      create(createMarker({ id: 'concurrent-b', userId: 'another-user', lat: 0, lng: 0 })),
    ]);
    assert.deepEqual(simultaneous.map((response) => response.status).sort(), [201, 409]);

    const invalid = createMarker({ id: 'invalid', lat: 91 });
    assert.equal((await create(invalid)).status, 400);

    const anonymous = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.csrfOnlyHeaders(),
      body: JSON.stringify(createMarker({ id: 'anon' })),
    });
    assert.equal(anonymous.status, 401);
  });
});

test('serves the login page', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/login.html`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), /id="auth-form"/);
  }, { admin: null });
});

test('open registration creates user accounts, sets a session and blocks admin routes for them', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const register = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'nuevo', password: 'nuevo-password-1' }),
    });
    assert.equal(register.status, 201);
    const registerData = await register.json();
    assert.equal(registerData.user.username, 'nuevo');
    assert.equal(registerData.user.role, 'user');
    assert.equal(registerData.user.hash, undefined);
    const cookie = (register.headers.get('set-cookie') || '').match(/pr_session=[^;]+/)[0];

    const me = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json();
    assert.equal(me.user.username, 'nuevo');

    assert.equal((await fetch(`${baseUrl}/api/users`, { headers: { cookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify({ username: 'otro', password: 'otro-password-1' }),
    })).status, 403);

    const duplicate = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'NUEVO', password: 'nuevo-password-2' }),
    });
    assert.equal(duplicate.status, 409);

    const shortPassword = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'corto', password: 'short' }),
    });
    assert.equal(shortPassword.status, 400);

    const badUsername = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'a', password: 'long-enough-password' }),
    });
    assert.equal(badUsername.status, 400);

    const usersFile = path.join(path.dirname(dataFile), 'users.json');
    const stored = JSON.parse(fs.readFileSync(usersFile, 'utf8')).users;
    assert.equal(stored.length, 2);
    assert.equal(stored.filter((user) => user.role === 'admin').length, 1);
    assert.equal(stored.filter((user) => user.role === 'user').length, 1);

    const marker = createMarker({ id: 'register-marker' });
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).markers[0].userId, registerData.user.id);
  });
});

test('admin can suspend users and wipe map data, with proper guards', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    const users = await (await fetch(`${baseUrl}/api/users`, { headers: { cookie: adminCookie } })).json();
    const alice = users.users.find((user) => user.username === 'alice');

    await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify(createMarker({ id: 'wipe-marker' })),
    });
    await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify({ id: 'wipe-camera', lat: -22.4, lng: -60.1, createdAt: getNow(), userId: 'x' }),
    });

    assert.equal((await fetch(`${baseUrl}/api/admin/markers`, { method: 'DELETE', headers: helpers.jsonHeaders(aliceCookie) })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/admin/markers`, { method: 'DELETE', headers: helpers.csrfOnlyHeaders() })).status, 401);

    const wipedMarkers = await fetch(`${baseUrl}/api/admin/markers`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) });
    assert.equal(wipedMarkers.status, 200);
    assert.deepEqual((await wipedMarkers.json()).markers, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).markers, []);

    const wipedCameras = await fetch(`${baseUrl}/api/admin/cameras`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) });
    assert.equal(wipedCameras.status, 200);
    assert.deepEqual((await wipedCameras.json()).cameras, []);

    const wipedHeatmap = await fetch(`${baseUrl}/api/admin/heatmap`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) });
    assert.equal(wipedHeatmap.status, 200);
    assert.deepEqual((await wipedHeatmap.json()).heatmap, []);

    assert.equal((await fetch(`${baseUrl}/api/users/${alice.id}/suspend`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify({ suspended: true }),
    })).status, 403);

    const suspended = await fetch(`${baseUrl}/api/users/${alice.id}/suspend`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ suspended: true }),
    });
    assert.equal(suspended.status, 200);
    assert.equal((await suspended.json()).user.suspended, true);

    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: aliceCookie } })).status, 401);
    const relogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    });
    assert.equal(relogin.status, 401);

    const adminId = users.users.find((user) => user.username === 'admin').id;
    assert.equal((await fetch(`${baseUrl}/api/users/${adminId}/suspend`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ suspended: true }),
    })).status, 409);

    const reactivated = await fetch(`${baseUrl}/api/users/${alice.id}/suspend`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ suspended: false }),
    });
    assert.equal(reactivated.status, 200);
    await helpers.login('alice', 'alice-password-1');
  });
});

test('protects the default admin and lets users change their own username and password', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    const me = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: adminCookie } })).json();
    assert.equal(me.user.defaultAdmin, true);

    assert.equal((await fetch(`${baseUrl}/api/users/${me.user.id}/suspend`, {
      method: 'PUT', headers: helpers.jsonHeaders(adminCookie), body: JSON.stringify({ suspended: true }),
    })).status, 409);
    assert.equal((await fetch(`${baseUrl}/api/users/${me.user.id}/role`, {
      method: 'PUT', headers: helpers.jsonHeaders(adminCookie), body: JSON.stringify({ role: 'user' }),
    })).status, 409);
    assert.equal((await fetch(`${baseUrl}/api/users/${me.user.id}`, {
      method: 'DELETE', headers: helpers.jsonHeaders(adminCookie),
    })).status, 409);

    await fetch(`${baseUrl}/api/users`, {
      method: 'POST', headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    const aliceMe = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: aliceCookie } })).json();
    assert.equal(aliceMe.user.defaultAdmin, false);

    assert.equal((await fetch(`${baseUrl}/api/auth/profile`, { method: 'PUT', headers: helpers.csrfOnlyHeaders() })).status, 401);

    const taken = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PUT', headers: helpers.jsonHeaders(aliceCookie), body: JSON.stringify({ username: 'admin' }),
    });
    assert.equal(taken.status, 409);

    const updated = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify({ username: 'alice2', password: 'alice-new-password-1' }),
    });
    assert.equal(updated.status, 200);
    const updatedUser = (await updated.json()).user;
    assert.equal(updatedUser.username, 'alice2');
    assert.equal(updatedUser.id, aliceMe.user.id);

    const usersFile = path.join(path.dirname(dataFile), 'users.json');
    const stored = JSON.parse(fs.readFileSync(usersFile, 'utf8')).users;
    assert.equal(stored.find((user) => user.id === aliceMe.user.id).username, 'alice2');

    assert.equal((await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    })).status, 401);
    const newCookie = await helpers.login('alice2', 'alice-new-password-1');
    assert.ok(newCookie);
    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: newCookie } })).status, 200);
  });
});

test('sends security headers on every response', async () => {
  await withServer(async (baseUrl) => {
    for (const path of ['/api/health', '/login.html', '/assets/icons/pin.svg']) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.match(response.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      assert.ok(response.headers.get('permissions-policy'));
    }
  });
});

test('marks the session cookie Secure behind a trusted proxy over HTTPS', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-1' }),
    });
    assert.match(login.headers.get('set-cookie') || '', /Secure/);
    assert.match(login.headers.get('strict-transport-security') || '', /max-age=/);

    const plain = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-1' }),
    });
    assert.doesNotMatch(plain.headers.get('set-cookie') || '', /Secure/);
  }, { trustProxy: true });
});

test('rate limits mutating API calls per IP', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    let lastStatus = 0;
    for (let i = 0; i < 5; i += 1) {
      const response = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: helpers.jsonHeaders(cookie) });
      lastStatus = response.status;
    }
    assert.equal(lastStatus, 429);
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
  }, { apiRateMax: 3 });
});

test('registration can be disabled via option/env', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'nuevo', password: 'nuevo-password-1' }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'registration_disabled');
  }, { allowRegistration: false });
});

test('rejects mutating API calls without a valid CSRF token', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const cookie = await helpers.login();
    const noToken = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(createMarker({ id: 'csrf-test' })),
    });
    assert.equal(noToken.status, 403);
    assert.equal((await noToken.json()).error, 'csrf_token_invalid');

    const wrongToken = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': 'wrong' },
      body: JSON.stringify(createMarker({ id: 'csrf-test' })),
    });
    assert.equal(wrongToken.status, 403);

    const ok = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(cookie),
      body: JSON.stringify(createMarker({ id: 'csrf-test' })),
    });
    assert.equal(ok.status, 201);
  });
});

test('comment author or admin can delete a comment', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST', headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST', headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'bob', password: 'bob-password-1', role: 'user' }),
    });
    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    const bobCookie = await helpers.login('bob', 'bob-password-1');

    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST', headers: helpers.jsonHeaders(aliceCookie), body: JSON.stringify(createMarker({ id: 'comment-marker' })),
    });
    assert.equal(created.status, 201);
    const markerId = (await created.json()).markers[0].id;

    const commented = await fetch(`${baseUrl}/api/markers/${markerId}/comment`, {
      method: 'POST', headers: helpers.jsonHeaders(aliceCookie), body: JSON.stringify({ text: 'comentario de alice' }),
    });
    assert.equal(commented.status, 200);
    const storedComment = (await commented.json()).markers[0].comment;
    assert.equal(typeof storedComment.userId, 'string');

    const bobDelete = await fetch(`${baseUrl}/api/markers/${markerId}/comment`, {
      method: 'DELETE', headers: helpers.jsonHeaders(bobCookie),
    });
    assert.equal(bobDelete.status, 403);

    const aliceDelete = await fetch(`${baseUrl}/api/markers/${markerId}/comment`, {
      method: 'DELETE', headers: helpers.jsonHeaders(aliceCookie),
    });
    assert.equal(aliceDelete.status, 200);
    assert.equal((await aliceDelete.json()).markers[0].comment, undefined);

    await fetch(`${baseUrl}/api/markers/${markerId}/comment`, {
      method: 'POST', headers: helpers.jsonHeaders(aliceCookie), body: JSON.stringify({ text: 'otro comentario' }),
    });
    const adminDelete = await fetch(`${baseUrl}/api/markers/${markerId}/comment`, {
      method: 'DELETE', headers: helpers.jsonHeaders(adminCookie),
    });
    assert.equal(adminDelete.status, 200);
    assert.equal((await adminDelete.json()).markers[0].comment, undefined);

    const missing = await fetch(`${baseUrl}/api/markers/${markerId}/comment`, {
      method: 'DELETE', headers: helpers.jsonHeaders(adminCookie),
    });
    assert.equal(missing.status, 404);
  });
});

test('locks out an IP after too many failed logins across different usernames', async () => {
  await withServer(async (baseUrl) => {
    for (let i = 0; i < 10; i += 1) {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: `bot-${i}`, password: 'wrong-password-1' }),
      });
      assert.equal(response.status, 401);
    }
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-1' }),
    });
    assert.equal(response.status, 429);
  });
});

test('marks the CSRF cookie Secure behind a trusted proxy over HTTPS', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.match(response.headers.get('set-cookie') || '', /pr_csrf=[^;]+; SameSite=Lax; Path=\/; Secure/);
    const plain = await fetch(`${baseUrl}/api/health`);
    assert.doesNotMatch(plain.headers.get('set-cookie') || '', /Secure/);
  }, { trustProxy: true });
});

test('login attempts on a suspended account do not trigger the rate-limit lockout', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST', headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    const users = await (await fetch(`${baseUrl}/api/users`, { headers: { cookie: adminCookie } })).json();
    const alice = users.users.find((user) => user.username === 'alice');
    const suspend = async (suspended) => fetch(`${baseUrl}/api/users/${alice.id}/suspend`, {
      method: 'PUT', headers: helpers.jsonHeaders(adminCookie), body: JSON.stringify({ suspended }),
    });
    const loginAlice = () => fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    });

    await suspend(true);
    for (let i = 0; i < 12; i += 1) {
      const attempt = await loginAlice();
      assert.equal(attempt.status, 401);
      assert.equal((await attempt.json()).error, 'account_suspended');
    }
    await suspend(false);
    assert.equal((await loginAlice()).status, 200);
  });
});

test('admin audit endpoint returns entries and supports download, others are blocked', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST', headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const audit = await fetch(`${baseUrl}/api/admin/audit`, { headers: { cookie: adminCookie } });
    assert.equal(audit.status, 200);
    const entries = (await audit.json()).entries;
    assert.ok(entries.some((entry) => entry.action === 'login' && entry.actor === 'admin'));
    assert.ok(entries.some((entry) => entry.action === 'user_create' && entry.target === 'alice'));
    assert.ok(entries.every((entry) => !('hash' in entry) && !('password' in entry)));

    const download = await fetch(`${baseUrl}/api/admin/audit?download=1`, { headers: { cookie: adminCookie } });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition') || '', /attachment; filename="audit.log"/);
    assert.match(await download.text(), /user_create/);

    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    assert.equal((await fetch(`${baseUrl}/api/admin/audit`, { headers: { cookie: aliceCookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/admin/audit`, { headers: helpers.csrfOnlyHeaders() })).status, 401);
  });
});

test('users can delete their own account with cascade, default admin cannot', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST', headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    await fetch(`${baseUrl}/api/markers`, {
      method: 'POST', headers: helpers.jsonHeaders(aliceCookie), body: JSON.stringify(createMarker({ id: 'self-del-marker' })),
    });

    assert.equal((await fetch(`${baseUrl}/api/auth/account`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) })).status, 409);

    const deleted = await fetch(`${baseUrl}/api/auth/account`, { method: 'DELETE', headers: helpers.jsonHeaders(aliceCookie) });
    assert.equal(deleted.status, 200);
    assert.match(deleted.headers.get('set-cookie') || '', /Max-Age=0/);
    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: aliceCookie } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    })).status, 401);
    const snapshot = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.equal(snapshot.markers.some((m) => m.id === 'self-del-marker'), false);
    const users = await (await fetch(`${baseUrl}/api/users`, { headers: { cookie: adminCookie } })).json();
    assert.equal(users.users.some((u) => u.username === 'alice'), false);
  });
});

test('bootstraps the admin account and requires login for actions while reads stay public', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    assert.equal((await fetch(`${baseUrl}/api/auth/me`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/markers`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);

    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    const cookie = await helpers.login();
    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } });
    assert.equal(me.status, 200);
    const meData = await me.json();
    assert.equal(meData.user.username, 'admin');
    assert.equal(meData.user.role, 'admin');
    assert.equal(meData.user.hash, undefined);

    const usersFile = path.join(path.dirname(dataFile), 'users.json');
    const storedUsers = JSON.parse(fs.readFileSync(usersFile, 'utf8')).users;
    assert.equal(storedUsers.length, 1);
    assert.equal(storedUsers[0].role, 'admin');
    assert.match(storedUsers[0].hash, /^[0-9a-f]{128}$/);

    const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: helpers.jsonHeaders(cookie) });
    assert.equal(logout.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).status, 401);
  });
});

test('admin manages users and ownership rules protect markers', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow, helpers) => {
    const adminCookie = await helpers.login();

    assert.equal((await fetch(`${baseUrl}/api/users`)).status, 401);

    const created = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1', role: 'user' }),
    });
    assert.equal(created.status, 201);
    const alice = (await created.json()).user;
    assert.equal(alice.role, 'user');

    const duplicate = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'ALICE', password: 'alice-password-1' }),
    });
    assert.equal(duplicate.status, 409);

    const shortPassword = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'carol', password: 'short' }),
    });
    assert.equal(shortPassword.status, 400);

    const list = await (await fetch(`${baseUrl}/api/users`, { headers: { cookie: adminCookie } })).json();
    assert.equal(list.users.length, 2);
    assert.ok(list.users.every((user) => user.hash === undefined));

    const aliceCookie = await helpers.login('alice', 'alice-password-1');
    assert.equal((await fetch(`${baseUrl}/api/users`, { headers: { cookie: aliceCookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify({ username: 'mallory', password: 'mallory-password-1' }),
    })).status, 403);

    const marker = createMarker({ id: 'owned-marker' });
    const createdMarker = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify(marker),
    });
    assert.equal(createdMarker.status, 201);
    const ownerId = (await createdMarker.json()).markers[0].userId;
    assert.equal(ownerId, alice.id);

    const adminDelete = await fetch(`${baseUrl}/api/markers/${marker.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) });
    assert.equal(adminDelete.status, 200);

    const marker2 = createMarker({ id: 'owned-marker-2' });
    await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie),
      body: JSON.stringify(marker2),
    });
    const bobCreate = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ username: 'bob', password: 'bob-password-1', role: 'user' }),
    });
    const bob = (await bobCreate.json()).user;
    const bobCookie = await helpers.login('bob', 'bob-password-1');
    const bobDelete = await fetch(`${baseUrl}/api/markers/${marker2.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(bobCookie) });
    assert.equal(bobDelete.status, 403);
    const aliceDelete = await fetch(`${baseUrl}/api/markers/${marker2.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(aliceCookie) });
    assert.equal(aliceDelete.status, 200);

    const reset = await fetch(`${baseUrl}/api/users/${alice.id}/password`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ password: 'alice-new-password-1' }),
    });
    assert.equal(reset.status, 200);
    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
    });
    assert.equal(oldLogin.status, 401);
    const aliceCookie2 = await helpers.login('alice', 'alice-new-password-1');

    const promote = await fetch(`${baseUrl}/api/users/${bob.id}/role`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(promote.status, 200);
    const selfDemote = await fetch(`${baseUrl}/api/users/${alice.id}/role`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ role: 'user' }),
    });
    assert.equal(selfDemote.status, 200);
    const adminSelfDemote = await fetch(`${baseUrl}/api/users/${(await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: adminCookie } })).json()).user.id}/role`, {
      method: 'PUT',
      headers: helpers.jsonHeaders(adminCookie),
      body: JSON.stringify({ role: 'user' }),
    });
    assert.equal(adminSelfDemote.status, 409);

    const deleteSelf = await fetch(`${baseUrl}/api/users/${alice.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(aliceCookie2) });
    assert.equal(deleteSelf.status, 403);

    await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: helpers.jsonHeaders(aliceCookie2),
      body: JSON.stringify(createMarker({ id: 'cascade-marker' })),
    });
    const deleted = await fetch(`${baseUrl}/api/users/${alice.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) });
    assert.equal(deleted.status, 200);
    const usersAfterDelete = await (await fetch(`${baseUrl}/api/users`, { headers: { cookie: adminCookie } })).json();
    assert.equal(usersAfterDelete.users.some((user) => user.id === alice.id), false);
    const snapshotAfterDelete = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.equal(snapshotAfterDelete.markers.some((m) => m.id === 'cascade-marker'), false);

    const lastAdmin = await fetch(`${baseUrl}/api/users/${(await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: adminCookie } })).json()).user.id}`, { method: 'DELETE', headers: helpers.jsonHeaders(adminCookie) });
    assert.equal(lastAdmin.status, 409);
  });
});
