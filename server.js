'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const MARKER_LIFETIME_MS = 2 * 60 * 60 * 1000;
const HEATMAP_MIN_DWELL_MS = 2 * 60 * 1000;
const HEATMAP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const VEHICLE_SELECTION_WINDOW_MS = 2 * 60 * 1000;
const VEHICLE_TYPES = new Set(['car', 'motorcycle']);
const MAX_COMMENT_LENGTH = 280;
const DUPLICATE_RADIUS_M = 30;
const MAX_ACTIVE_MARKERS = 10;
const MAX_REQUEST_BYTES = 16 * 1024;
const STATIC_FILES = new Map([
  ['/', 'tracker.html'],
  ['/tracker.html', 'tracker.html'],
  ['/assets/css/tracker.css', 'assets/css/tracker.css'],
  ['/assets/js/tracker.js', 'assets/js/tracker.js'],
  ['/assets/icons/camera-marker.svg', 'assets/icons/camera-marker.svg'],
  ['/assets/icons/police-head.svg', 'assets/icons/police-head.svg'],
]);

class HttpError extends Error {
  constructor(status, code, details = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isValidMarker(marker) {
  return marker &&
    typeof marker.id === 'string' &&
    /^[A-Za-z0-9._-]{1,100}$/.test(marker.id) &&
    typeof marker.userId === 'string' &&
    /^[A-Za-z0-9._-]{1,100}$/.test(marker.userId) &&
    Number.isFinite(marker.lat) && marker.lat >= -90 && marker.lat <= 90 &&
    Number.isFinite(marker.lng) && marker.lng >= -180 && marker.lng <= 180 &&
    Number.isFinite(marker.createdAt) &&
    Number.isFinite(marker.expiresAt) &&
    (marker.source === 'gps' || marker.source === 'map-click') &&
    (marker.accuracy === undefined || (Number.isFinite(marker.accuracy) && marker.accuracy >= 0)) &&
    (marker.vehicleType === undefined || VEHICLE_TYPES.has(marker.vehicleType)) &&
    (marker.comment === undefined || isValidComment(marker.comment));
}

function isValidCameraMarker(camera) {
  return camera &&
    typeof camera.id === 'string' &&
    /^[A-Za-z0-9._-]{1,100}$/.test(camera.id) &&
    typeof camera.userId === 'string' &&
    /^[A-Za-z0-9._-]{1,100}$/.test(camera.userId) &&
    Number.isFinite(camera.lat) && camera.lat >= -90 && camera.lat <= 90 &&
    Number.isFinite(camera.lng) && camera.lng >= -180 && camera.lng <= 180 &&
    Number.isFinite(camera.createdAt);
}

function validateComment(value) {
  if (!value || typeof value.text !== 'string') throw new HttpError(400, 'invalid_comment');
  const text = value.text.trim();
  if (!text || text.length > MAX_COMMENT_LENGTH) throw new HttpError(400, 'invalid_comment');
  return text;
}

function validateVehicleSelection(value) {
  if (!value ||
      typeof value.userId !== 'string' ||
      !/^[A-Za-z0-9._-]{1,100}$/.test(value.userId) ||
      !VEHICLE_TYPES.has(value.vehicleType)) {
    throw new HttpError(400, 'invalid_vehicle_selection');
  }
  return { userId: value.userId, vehicleType: value.vehicleType };
}

function isValidHeatmapPoint(point) {
  return point &&
    typeof point.markerId === 'string' &&
    /^[A-Za-z0-9._-]{1,100}$/.test(point.markerId) &&
    Number.isFinite(point.lat) && point.lat >= -90 && point.lat <= 90 &&
    Number.isFinite(point.lng) && point.lng >= -180 && point.lng <= 180 &&
    Number.isFinite(point.recordedAt);
}

function isValidComment(comment) {
  return comment &&
    typeof comment.text === 'string' &&
    comment.text.trim().length > 0 &&
    comment.text.length <= MAX_COMMENT_LENGTH &&
    Number.isFinite(comment.createdAt);
}

function validateNewMarker(value, now) {
  if (!isValidMarker(value)) throw new HttpError(400, 'invalid_marker');
  if (value.expiresAt <= now || value.expiresAt > value.createdAt + MARKER_LIFETIME_MS ||
      value.createdAt > now + 60_000) {
    throw new HttpError(400, 'invalid_expiration');
  }
  return {
    id: value.id,
    lat: value.lat,
    lng: value.lng,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    ...(value.accuracy === undefined ? {} : { accuracy: value.accuracy }),
    source: value.source,
    userId: value.userId,
  };
}

function validateNewCameraMarker(value, now) {
  if (!isValidCameraMarker(value) || value.createdAt > now + 60_000) {
    throw new HttpError(400, 'invalid_camera_marker');
  }
  return {
    id: value.id,
    lat: value.lat,
    lng: value.lng,
    createdAt: value.createdAt,
    userId: value.userId,
  };
}

function haversineMeters(a, b) {
  const radius = 6_371_000;
  const toRadians = (degrees) => degrees * Math.PI / 180;
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.sqrt(h));
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close',
  });
  response.end(body);
}

function sendText(response, status, text) {
  const body = Buffer.from(text, 'utf8');
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close',
  });
  response.end(body);
}

async function readJsonBody(request) {
  const declaredLength = Number(request.headers['content-length'] || 0);
  if (declaredLength > MAX_REQUEST_BYTES) throw new HttpError(413, 'request_too_large');

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) throw new HttpError(413, 'request_too_large');
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

function createServer(options = {}) {
  const staticRoot = options.staticRoot || __dirname;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const fetchExternal = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch;
  const dataFile = options.dataFile || path.join(__dirname, 'data', 'markers.json');
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  if (!options.dataFile && !fs.existsSync(dataFile)) {
    const legacyDataFile = path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'PoliceRadarTest',
      'markers.json'
    );
    if (fs.existsSync(legacyDataFile)) {
      fs.copyFileSync(legacyDataFile, dataFile, fs.constants.COPYFILE_EXCL);
    }
  }

  let markers = [];
  let cameras = [];
  let heatmap = [];
  if (fs.existsSync(dataFile)) {
    const stored = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    const storedMarkers = Array.isArray(stored) ? stored : stored && stored.markers;
    const storedHeatmap = Array.isArray(stored) ? [] : stored && stored.heatmap;
    const storedCameras = Array.isArray(stored) ? [] : stored && stored.cameras === undefined ? [] : stored && stored.cameras;
    if (!Array.isArray(storedMarkers) || storedMarkers.some((marker) => !isValidMarker(marker)) ||
        !Array.isArray(storedHeatmap) || storedHeatmap.some((point) => !isValidHeatmapPoint(point)) ||
        !Array.isArray(storedCameras) || storedCameras.some((camera) => !isValidCameraMarker(camera))) {
      throw new Error(`Los datos de marcadores en ${dataFile} no son válidos.`);
    }
    markers = storedMarkers;
    heatmap = storedHeatmap;
    cameras = storedCameras;
  }
  let markerQueue = Promise.resolve();

  function withMarkerStore(operation) {
    const result = markerQueue.then(operation);
    markerQueue = result.catch(() => {});
    return result;
  }

  async function persistState(nextMarkers, nextHeatmap, nextCameras = cameras) {
    const temporaryFile = `${dataFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporaryFile, JSON.stringify({
      markers: nextMarkers,
      heatmap: nextHeatmap,
      cameras: nextCameras,
    }), 'utf8');
    await fs.promises.rename(temporaryFile, dataFile);
  }

  async function normalizeStore() {
    const currentTime = now();
    const nextHeatmap = heatmap.filter((point) => point.recordedAt > currentTime - HEATMAP_RETENTION_MS);
    let changed = nextHeatmap.length !== heatmap.length;
    const knownMarkerIds = new Set(heatmap.map((point) => point.markerId));
    for (const marker of markers) {
      const recordedAt = marker.createdAt + HEATMAP_MIN_DWELL_MS;
      if (recordedAt < currentTime && recordedAt < marker.expiresAt && !knownMarkerIds.has(marker.id)) {
        nextHeatmap.push({
          markerId: marker.id,
          lat: marker.lat,
          lng: marker.lng,
          recordedAt,
        });
        knownMarkerIds.add(marker.id);
        changed = true;
      }
    }
    const activeMarkers = markers.filter((marker) => marker.expiresAt > currentTime);
    if (activeMarkers.length !== markers.length) changed = true;
    if (changed) {
      await persistState(activeMarkers, nextHeatmap, cameras);
      markers = activeMarkers;
      heatmap = nextHeatmap;
    }
  }

  function getSnapshot() {
    return {
      markers: markers.slice(),
      heatmap: heatmap.map(({ lat, lng, recordedAt }) => ({ lat, lng, recordedAt })),
      cameras: cameras.slice(),
    };
  }

  const server = http.createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, 'http://localhost');

      if (requestUrl.pathname === '/api/health' && request.method === 'GET') {
        sendJson(response, 200, { ok: true });
        return;
      }

      if (requestUrl.pathname === '/api/search' && request.method === 'GET') {
        const query = (requestUrl.searchParams.get('q') || '').trim();
        if (query.length < 3 || query.length > 120) throw new HttpError(400, 'invalid_search_query');

        const searchUrl = new URL('https://photon.komoot.io/api/');
        searchUrl.searchParams.set('q', query);
        searchUrl.searchParams.set('limit', '6');
        let data;
        try {
          const upstream = await fetchExternal(searchUrl, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(8_000),
          });
          if (!upstream.ok) throw new Error(`Photon returned HTTP ${upstream.status}`);
          data = await upstream.json();
        } catch (error) {
          console.error('No se pudo completar la búsqueda de lugares con Photon:', error);
          throw new HttpError(502, 'search_provider_unavailable');
        }
        if (!data || !Array.isArray(data.features)) throw new HttpError(502, 'invalid_search_response');
        sendJson(response, 200, data);
        return;
      }

      if (requestUrl.pathname === '/api/markers' && request.method === 'GET') {
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          return getSnapshot();
        });
        sendJson(response, 200, snapshot);
        return;
      }

      if (requestUrl.pathname === '/api/markers' && request.method === 'POST') {
        const marker = validateNewMarker(await readJsonBody(request), now());
        const result = await withMarkerStore(async () => {
          await normalizeStore();
          if (markers.some((existing) => existing.id === marker.id) ||
              cameras.some((existing) => existing.id === marker.id) ||
              heatmap.some((point) => point.markerId === marker.id)) {
            throw new HttpError(409, 'marker_id_exists');
          }
          if (markers.some((existing) => haversineMeters(existing, marker) <= DUPLICATE_RADIUS_M)) {
            throw new HttpError(409, 'duplicate_marker');
          }

          let nextMarkers = markers.slice();
          const ownMarkers = nextMarkers
            .filter((existing) => existing.userId === marker.userId)
            .sort((a, b) => a.createdAt - b.createdAt);
          const replacedOldest = ownMarkers.length >= MAX_ACTIVE_MARKERS;
          if (replacedOldest) {
            const oldestId = ownMarkers[0].id;
            nextMarkers = nextMarkers.filter((existing) => existing.id !== oldestId);
          }
          nextMarkers.push(marker);
          await persistState(nextMarkers, heatmap);
          markers = nextMarkers;
          return { ...getSnapshot(), replacedOldest };
        });
        sendJson(response, 201, result);
        return;
      }

      if (requestUrl.pathname === '/api/cameras' && request.method === 'POST') {
        const camera = validateNewCameraMarker(await readJsonBody(request), now());
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          if (markers.some((existing) => existing.id === camera.id) ||
              cameras.some((existing) => existing.id === camera.id) ||
              heatmap.some((point) => point.markerId === camera.id)) {
            throw new HttpError(409, 'camera_id_exists');
          }
          const nextCameras = cameras.concat(camera);
          await persistState(markers, heatmap, nextCameras);
          cameras = nextCameras;
          return getSnapshot();
        });
        sendJson(response, 201, snapshot);
        return;
      }

      const commentRoute = requestUrl.pathname.match(/^\/api\/markers\/([A-Za-z0-9._-]{1,100})\/comment$/);
      if (request.method === 'POST' && commentRoute) {
        const id = commentRoute[1];
        const text = validateComment(await readJsonBody(request));
        const result = await withMarkerStore(async () => {
          await normalizeStore();
          const marker = markers.find((existing) => existing.id === id);
          if (!marker) throw new HttpError(404, 'marker_not_found');
          if (marker.comment) throw new HttpError(409, 'comment_exists');
          const nextMarkers = markers.map((existing) => existing.id === id
            ? { ...existing, comment: { text, createdAt: now() } }
            : existing);
          await persistState(nextMarkers, heatmap);
          markers = nextMarkers;
          return getSnapshot();
        });
        sendJson(response, 200, result);
        return;
      }

      const vehicleRoute = requestUrl.pathname.match(/^\/api\/markers\/([A-Za-z0-9._-]{1,100})\/vehicle$/);
      if (request.method === 'PUT' && vehicleRoute) {
        const id = vehicleRoute[1];
        const selection = validateVehicleSelection(await readJsonBody(request));
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          const marker = markers.find((existing) => existing.id === id);
          if (!marker) throw new HttpError(404, 'marker_not_found');
          if (marker.userId !== selection.userId) throw new HttpError(403, 'not_marker_owner');
          if (now() >= marker.createdAt + VEHICLE_SELECTION_WINDOW_MS) {
            throw new HttpError(409, 'vehicle_selection_expired');
          }
          const nextMarkers = markers.map((existing) => existing.id === id
            ? { ...existing, vehicleType: selection.vehicleType }
            : existing);
          await persistState(nextMarkers, heatmap);
          markers = nextMarkers;
          return getSnapshot();
        });
        sendJson(response, 200, snapshot);
        return;
      }

      const markerPathPrefix = '/api/markers/';
      if (request.method === 'DELETE' && requestUrl.pathname.startsWith(markerPathPrefix)) {
        const id = decodeURIComponent(requestUrl.pathname.slice(markerPathPrefix.length));
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new HttpError(400, 'invalid_marker_id');
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          const nextMarkers = markers.filter((marker) => marker.id !== id);
          if (nextMarkers.length !== markers.length) {
            await persistState(nextMarkers, heatmap);
            markers = nextMarkers;
          }
          return getSnapshot();
        });
        sendJson(response, 200, snapshot);
        return;
      }

      const cameraPathPrefix = '/api/cameras/';
      if (request.method === 'DELETE' && requestUrl.pathname.startsWith(cameraPathPrefix)) {
        const id = decodeURIComponent(requestUrl.pathname.slice(cameraPathPrefix.length));
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new HttpError(400, 'invalid_camera_id');
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          const nextCameras = cameras.filter((camera) => camera.id !== id);
          if (nextCameras.length !== cameras.length) {
            await persistState(markers, heatmap, nextCameras);
            cameras = nextCameras;
          }
          return getSnapshot();
        });
        sendJson(response, 200, snapshot);
        return;
      }

      if (request.method !== 'GET') {
        sendJson(response, 405, { error: 'method_not_allowed' });
        return;
      }

      const fileName = STATIC_FILES.get(requestUrl.pathname);
      if (!fileName) {
        sendText(response, 404, 'No se encontró el recurso solicitado.');
        return;
      }
      const filePath = path.join(staticRoot, fileName);
      if (!fs.existsSync(filePath)) {
        sendText(response, 404, 'No se encontró el recurso solicitado.');
        return;
      }
      const contentTypes = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.svg': 'image/svg+xml',
      };
      const body = await fs.promises.readFile(filePath);
      response.writeHead(200, {
        'Content-Type': contentTypes[path.extname(filePath)],
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Connection': 'close',
      });
      response.end(body);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.code, ...error.details });
      } else {
        console.error('Falló la solicitud:', error);
        if (!response.headersSent) sendJson(response, 500, { error: 'internal_server_error' });
        else response.destroy();
      }
    }
  });

  return server;
}

function printAccessUrls(port) {
  console.log(`Local: http://localhost:${port}/`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal) {
        console.log(`Red local: http://${address.address}:${port}/`);
      }
    }
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT debe ser un número entero entre 1 y 65535.');
  }

  const server = createServer();
  server.on('error', (error) => {
    console.error('Falló el servidor:', error);
    process.exitCode = 1;
  });
  server.listen(port, '0.0.0.0', () => {
    console.log(`El servidor de pruebas Radar Policial está escuchando en el puerto ${port}.`);
    printAccessUrls(port);
    console.log('Solo para la red interna. No expongas este servidor a Internet.');
  });
}

module.exports = { createServer };
