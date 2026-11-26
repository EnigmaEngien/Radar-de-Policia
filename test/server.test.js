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
  const server = createServer({ ...serverOptions, dataFile, now: () => currentTime });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`, dataFile, (value) => { currentTime = value; }, () => currentTime);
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
  await withServer(async (baseUrl, dataFile) => {
    const marker = createMarker();
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);
    const createdData = await created.json();
    assert.equal(createdData.markers.length, 1);
    assert.deepEqual(createdData.heatmap, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), { markers: [marker], heatmap: [], cameras: [] });

    const listed = await fetch(`${baseUrl}/api/markers`);
    const listedData = await listed.json();
    assert.deepEqual(listedData.markers, [marker]);
    assert.deepEqual(listedData.heatmap, []);

    const removed = await fetch(`${baseUrl}/api/markers/${marker.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const removedData = await removed.json();
    assert.deepEqual(removedData.markers, []);
    assert.deepEqual(removedData.heatmap, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), { markers: [], heatmap: [], cameras: [] });
  });
});

test('shares permanent camera markers until explicitly deleted', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow) => {
    const camera = {
      id: 'camera-test-1',
      lat: -22.35,
      lng: -60.03,
      createdAt: getNow(),
      userId: 'test-user',
    };
    const invalid = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...camera, lat: 91 }),
    });
    assert.equal(invalid.status, 400);

    const created = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(camera),
    });
    assert.equal(created.status, 201);
    const createdData = await created.json();
    assert.deepEqual(createdData.cameras, [camera]);
    assert.deepEqual(createdData.markers, []);
    assert.deepEqual(createdData.heatmap, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), {
      markers: [],
      heatmap: [],
      cameras: [camera],
    });

    setNow(camera.createdAt + 365 * 24 * 60 * 60 * 1000);
    const listed = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.deepEqual(listed.cameras, [camera]);
    assert.deepEqual(listed.markers, []);
    assert.deepEqual(listed.heatmap, []);

    const deleted = await fetch(`${baseUrl}/api/cameras/${camera.id}`, { method: 'DELETE' });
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
  await withServer(async (baseUrl, dataFile) => {
    const marker = createMarker();
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);

    const commentResponse = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Another comment' }),
    });
    assert.equal(duplicate.status, 409);

    const blank = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(blank.status, 400);

    const tooLong = await fetch(`${baseUrl}/api/markers/${marker.id}/comment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(281) }),
    });
    assert.equal(tooLong.status, 400);

    const missingMarker = await fetch(`${baseUrl}/api/markers/not-found/comment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'This marker does not exist' }),
    });
    assert.equal(missingMarker.status, 404);
  });
});

test('allows only the marker creator to select a vehicle type during the first two minutes', async () => {
  await withServer(async (baseUrl, dataFile, setNow) => {
    const marker = createMarker();
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);

    const vehicleUrl = `${baseUrl}/api/markers/${marker.id}/vehicle`;
    const selectVehicle = (userId, vehicleType) => fetch(vehicleUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId, vehicleType }),
    });

    assert.equal((await selectVehicle('another-user', 'car')).status, 403);
    assert.equal((await selectVehicle(marker.userId, 'bicycle')).status, 400);

    const selected = await selectVehicle(marker.userId, 'motorcycle');
    assert.equal(selected.status, 200);
    assert.equal((await selected.json()).markers[0].vehicleType, 'motorcycle');
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).markers[0].vehicleType, 'motorcycle');

    setNow(marker.createdAt + 2 * 60 * 1000);
    assert.equal((await selectVehicle(marker.userId, 'car')).status, 409);
    const persisted = await (await fetch(`${baseUrl}/api/markers`)).json();
    assert.equal(persisted.markers[0].vehicleType, 'motorcycle');
  });
});

test('allows up to ten active markers per user and replaces only the oldest on the eleventh', async () => {
  await withServer(async (baseUrl, dataFile, setNow, getNow) => {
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
        headers: { 'content-type': 'application/json' },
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
  await withServer(async (baseUrl, dataFile, setNow, getNow) => {
    const createdAt = getNow();
    const marker = createMarker({
      createdAt,
      expiresAt: createdAt + 2 * 60 * 60 * 1000,
    });
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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

    const restartedServer = createServer({ dataFile, now: getNow });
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
  await withServer(async (baseUrl, dataFile, setNow, getNow) => {
    const createdAt = getNow();
    const marker = createMarker({
      createdAt,
      expiresAt: createdAt + 2 * 60 * 60 * 1000,
    });
    const created = await fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(marker),
    });
    assert.equal(created.status, 201);

    setNow(createdAt + 2 * 60 * 1000 - 1);
    const removed = await fetch(`${baseUrl}/api/markers/${marker.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const removedData = await removed.json();
    assert.deepEqual(removedData.markers, []);
    assert.deepEqual(removedData.heatmap, []);
  });
});

test('rejects duplicate nearby markers, concurrent duplicates and malformed coordinates', async () => {
  await withServer(async (baseUrl) => {
    const first = createMarker();
    const create = (marker) => fetch(`${baseUrl}/api/markers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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
  });
});
