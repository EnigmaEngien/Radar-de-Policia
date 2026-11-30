'use strict';

const crypto = require('node:crypto');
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
const SESSION_COOKIE = 'pr_session';
const CSRF_COOKIE = 'pr_csrf';
const AUDIT_LOG_MAX_BYTES = 5 * 1024 * 1024;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const USER_ROLES = new Set(['admin', 'user']);
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_IP_MAX_ATTEMPTS = 10;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const AUDIT_LOG_MAX_FILES = 3;
const API_RATE_MAX = 120;
const API_RATE_WINDOW_MS = 60 * 1000;
const REGISTER_RATE_MAX = 5;
const REGISTER_RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_CONNECTIONS = 500;
const CSP_POLICY = "default-src 'self'; script-src 'self' https://cdn.tailwindcss.com https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: blob: https://tiles.openfreemap.org; connect-src 'self' https://photon.komoot.io https://tiles.openfreemap.org; font-src 'self' data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

let trustProxyEnabled = false;

function isSecureRequest(request) {
  if (request.socket && request.socket.encrypted) return true;
  return trustProxyEnabled && request.headers['x-forwarded-proto'] === 'https';
}

function getClientIp(request) {
  if (trustProxyEnabled) {
    const forwarded = request.headers['x-forwarded-for'];
    if (forwarded) {
      const parts = String(forwarded).split(',').map((part) => part.trim()).filter(Boolean);
      const candidate = parts[parts.length - 1] || '';
      if (/^(\d{1,3}\.){3}\d{1,3}$/.test(candidate) || /^[0-9a-fA-F:]+$/.test(candidate)) return candidate;
    }
  }
  return request.socket.remoteAddress || '';
}

function securityHeaders(request) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
    'Content-Security-Policy': CSP_POLICY,
  };
  if (isSecureRequest(request)) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}
const STATIC_FILES = new Map([
  ['/', 'tracker.html'],
  ['/tracker.html', 'tracker.html'],
  ['/login.html', 'login.html'],
  ['/assets/css/tracker.css', 'assets/css/tracker.css'],
  ['/assets/js/tracker.js', 'assets/js/tracker.js'],
  ['/assets/icons/camera-marker.svg', 'assets/icons/camera-marker.svg'],
  ['/assets/icons/police-head.svg', 'assets/icons/police-head.svg'],
  ['/assets/icons/logout.svg', 'assets/icons/logout.svg'],
  ['/assets/icons/pin.svg', 'assets/icons/pin.svg'],
  ['/assets/icons/gps.svg', 'assets/icons/gps.svg'],
  ['/assets/icons/sun.svg', 'assets/icons/sun.svg'],
  ['/assets/icons/moon.svg', 'assets/icons/moon.svg'],
  ['/assets/js/theme-init.js', 'assets/js/theme-init.js'],
  ['/assets/js/tailwind-config.js', 'assets/js/tailwind-config.js'],
  ['/assets/js/login.js', 'assets/js/login.js'],
  ['/assets/icons/refresh.svg', 'assets/icons/refresh.svg'],
  ['/assets/icons/download.svg', 'assets/icons/download.svg'],
  ['/assets/icons/trash.svg', 'assets/icons/trash.svg'],
  ['/assets/icons/car.svg', 'assets/icons/car.svg'],
  ['/assets/icons/motorcycle.svg', 'assets/icons/motorcycle.svg'],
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
  if (!value || !VEHICLE_TYPES.has(value.vehicleType)) {
    throw new HttpError(400, 'invalid_vehicle_selection');
  }
  return value.vehicleType;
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
    Number.isFinite(comment.createdAt) &&
    (comment.userId === undefined ||
      (typeof comment.userId === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(comment.userId)));
}

function isValidUser(user) {
  return user &&
    typeof user.id === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(user.id) &&
    typeof user.username === 'string' && USERNAME_PATTERN.test(user.username) &&
    USER_ROLES.has(user.role) &&
    typeof user.salt === 'string' && /^[0-9a-f]{32}$/.test(user.salt) &&
    typeof user.hash === 'string' && /^[0-9a-f]{128}$/.test(user.hash) &&
    Number.isFinite(user.createdAt) &&
    (user.suspended === undefined || typeof user.suspended === 'boolean') &&
    (user.defaultAdmin === undefined || typeof user.defaultAdmin === 'boolean');
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    createdAt: user.createdAt,
    suspended: Boolean(user.suspended),
    defaultAdmin: Boolean(user.defaultAdmin),
  };
}

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

async function hashPassword(password, salt) {
  return (await scryptAsync(password, salt)).toString('hex');
}

async function createUserRecord(username, password, role, now) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    id: `user-${crypto.randomUUID()}`,
    username,
    role,
    salt,
    hash: await hashPassword(password, salt),
    createdAt: now,
  };
}

async function verifyPassword(password, user) {
  const hash = await hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(request) {
  const header = request.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function validateUsername(value) {
  if (typeof value !== 'string' || !USERNAME_PATTERN.test(value)) throw new HttpError(400, 'invalid_username');
  return value;
}

function validatePassword(value) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, 'invalid_password');
  }
  return value;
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

function sendJson(response, status, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close',
    ...extraHeaders,
  };
  const existingCookie = response.getHeader('Set-Cookie');
  if (existingCookie && headers['Set-Cookie']) {
    headers['Set-Cookie'] = [...new Set([].concat(existingCookie, headers['Set-Cookie']))];
  }
  response.writeHead(status, headers);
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
  const usersFile = options.usersFile || path.join(path.dirname(dataFile), 'users.json');
  trustProxyEnabled = options.trustProxy !== undefined
    ? Boolean(options.trustProxy)
    : process.env.RADAR_TRUST_PROXY === '1';
  try { fs.mkdirSync(path.dirname(dataFile), { recursive: true, mode: 0o700 }); } catch { fs.mkdirSync(path.dirname(dataFile), { recursive: true }); }
  const allowRegistration = options.allowRegistration !== undefined
    ? Boolean(options.allowRegistration)
    : (process.env.RADAR_ALLOW_REGISTRATION || 'true') !== 'false';
  const apiRateMax = options.apiRateMax || API_RATE_MAX;
  const registerRateMax = options.registerRateMax || REGISTER_RATE_MAX;
  const auditFile = options.auditLog === false ? null : path.join(path.dirname(dataFile), 'audit.log');

  function auditLog(action, actor, details = {}) {
    if (!auditFile) return;
    const line = JSON.stringify({ at: new Date().toISOString(), action, actor, ...details }) + '\n';
    fs.promises.stat(auditFile).then(async (stat) => {
      if (stat.size > AUDIT_LOG_MAX_BYTES) {
        await fs.promises.rm(`${auditFile}.${AUDIT_LOG_MAX_FILES}`, { force: true }).catch(() => {});
        for (let index = AUDIT_LOG_MAX_FILES - 1; index >= 1; index -= 1) {
          await fs.promises.rename(`${auditFile}.${index}`, `${auditFile}.${index + 1}`).catch(() => {});
        }
        await fs.promises.rename(auditFile, `${auditFile}.1`).catch(() => {});
      }
    }).catch(() => {}).then(() => {
      fs.promises.appendFile(auditFile, line).catch(() => {});
    });
  }

  const rateBuckets = new Map();
  function checkRateLimit(key, prefix, max, windowMs) {
    const bucketKey = `${prefix}|${key}`;
    const currentTime = now();
    const entry = rateBuckets.get(bucketKey);
    if (entry && entry.resetAt > currentTime && entry.count >= max) {
      throw new HttpError(429, 'rate_limited');
    }
    if (!entry || entry.resetAt <= currentTime) {
      rateBuckets.set(bucketKey, { count: 1, resetAt: currentTime + windowMs });
    } else {
      entry.count += 1;
    }
  }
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
  let users = [];
  if (fs.existsSync(usersFile)) {
    const stored = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    const storedUsers = Array.isArray(stored) ? stored : stored && stored.users;
    if (!Array.isArray(storedUsers) || storedUsers.some((user) => !isValidUser(user))) {
      throw new Error(`Los datos de usuarios en ${usersFile} no son válidos.`);
    }
    users = storedUsers;
  }

  async function persistUsers() {
    const temporaryFile = `${usersFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporaryFile, JSON.stringify({ users }, null, 2), 'utf8');
    await fs.promises.rename(temporaryFile, usersFile);
    fs.promises.chmod(usersFile, 0o600).catch(() => {});
  }

  let userQueue = Promise.resolve();
  function withUserStore(operation) {
    const result = userQueue.then(operation);
    userQueue = result.catch(() => {});
    return result;
  }

  const sessions = new Map();
  const loginAttempts = new Map();

  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { userId, expiresAt: now() + SESSION_TTL_MS });
    return token;
  }

  function getSessionUser(request) {
    const token = parseCookies(request)[SESSION_COOKIE];
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= now()) {
      sessions.delete(token);
      return null;
    }
    session.expiresAt = now() + SESSION_TTL_MS;
    const user = users.find((item) => item.id === session.userId);
    if (!user) return null;
    if (user.suspended) {
      sessions.delete(token);
      return null;
    }
    return user;
  }

  function requireSession(request) {
    const user = getSessionUser(request);
    if (!user) throw new HttpError(401, 'unauthorized');
    return user;
  }

  function requireAdmin(request) {
    const user = requireSession(request);
    if (user.role !== 'admin') throw new HttpError(403, 'forbidden');
    return user;
  }

  function sessionCookieHeader(token, secure) {
    return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
  }

  function clearedSessionCookieHeader(secure) {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  }

  function checkLoginAttempts(request, username) {
    const ip = getClientIp(request);
    checkBucket(loginAttempts, `ip|${ip}`, LOGIN_IP_MAX_ATTEMPTS, LOGIN_WINDOW_MS);
    checkBucket(loginAttempts, `user|${ip}|${username.toLowerCase()}`, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS);
  }

  function checkBucket(map, key, max, windowMs) {
    const currentTime = now();
    const entry = map.get(key);
    if (entry && entry.resetAt > currentTime && entry.count >= max) {
      throw new HttpError(429, 'too_many_login_attempts');
    }
    if (!entry || entry.resetAt <= currentTime) {
      map.set(key, { count: 1, resetAt: currentTime + windowMs });
    } else {
      entry.count += 1;
    }
  }

  function pruneExpiredMaps() {
    const currentTime = now();
    for (const map of [loginAttempts, rateBuckets]) {
      for (const [key, entry] of map) {
        if (entry.resetAt <= currentTime) map.delete(key);
      }
    }
  }
  const pruneTimer = setInterval(pruneExpiredMaps, 60 * 1000);
  if (pruneTimer.unref) pruneTimer.unref();

  function clearLoginAttempts(request, username) {
    loginAttempts.delete(`user|${getClientIp(request)}|${username.toLowerCase()}`);
  }

  const adminCredentials = options.admin || (
    process.env.RADAR_ADMIN_USERNAME && process.env.RADAR_ADMIN_PASSWORD
      ? { username: process.env.RADAR_ADMIN_USERNAME, password: process.env.RADAR_ADMIN_PASSWORD }
      : null
  );
  let ready = Promise.resolve();
  if (users.length === 0) {
    if (adminCredentials) {
      const username = validateUsername(adminCredentials.username);
      const password = validatePassword(adminCredentials.password);
      if (password.length < 12) {
        console.warn('⚠️ La contraseña del administrador predeterminado es corta (< 12 caracteres). Cámbiala cuanto antes desde Configuración Avanzada → General.');
      }
      ready = userQueue
        .then(() => createUserRecord(username, password, 'admin', now()))
        .then((record) => {
          users.push({ ...record, defaultAdmin: true });
          return persistUsers();
        })
        .then(() => console.log(`Cuenta de administrador "${username}" creada en ${usersFile}.`))
        .catch((error) => console.error('No se pudo guardar la cuenta de administrador:', error));
    } else {
      console.warn('No hay cuentas de usuario. Define RADAR_ADMIN_USERNAME y RADAR_ADMIN_PASSWORD para crear la cuenta de administrador.');
    }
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
    for (const [key, value] of Object.entries(securityHeaders(request))) response.setHeader(key, value);
    try {
      const requestUrl = new URL(request.url, 'http://localhost');
      const clientIp = getClientIp(request);
      const cookies = parseCookies(request);

      if (request.method === 'GET' && !cookies[CSRF_COOKIE]) {
        const secureSuffix = isSecureRequest(request) ? '; Secure' : '';
        response.setHeader('Set-Cookie', `${CSRF_COOKIE}=${crypto.randomBytes(16).toString('hex')}; SameSite=Lax; Path=/${secureSuffix}`);
      }
      if (request.method !== 'GET' && requestUrl.pathname.startsWith('/api/') &&
          requestUrl.pathname !== '/api/auth/login' && requestUrl.pathname !== '/api/auth/register') {
        const csrfToken = request.headers['x-csrf-token'];
        if (!csrfToken || csrfToken !== cookies[CSRF_COOKIE]) throw new HttpError(403, 'csrf_token_invalid');
        checkRateLimit(clientIp, 'api', apiRateMax, API_RATE_WINDOW_MS);
      }

      if (requestUrl.pathname === '/api/health' && request.method === 'GET') {
        sendJson(response, 200, { ok: true });
        return;
      }

      if (requestUrl.pathname === '/api/auth/login' && request.method === 'POST') {
        await ready;
        const body = await readJsonBody(request);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!username || !password) throw new HttpError(400, 'invalid_credentials');
        const user = users.find((item) => item.username.toLowerCase() === username.toLowerCase());
        if (user && user.suspended) {
          auditLog('login_suspended', username, { ip: clientIp });
          throw new HttpError(401, 'account_suspended');
        }
        checkLoginAttempts(request, username);
        if (!user || !(await verifyPassword(password, user))) {
          auditLog('login_failed', username, { ip: clientIp });
          throw new HttpError(401, 'invalid_credentials');
        }
        clearLoginAttempts(request, username);
        auditLog('login', user.username, { ip: clientIp });
        const token = createSession(user.id);
        sendJson(response, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookieHeader(token, isSecureRequest(request)) });
        return;
      }

      if (requestUrl.pathname === '/api/auth/register' && request.method === 'POST') {
        await ready;
        if (!allowRegistration) throw new HttpError(403, 'registration_disabled');
        checkRateLimit(clientIp, 'register', registerRateMax, REGISTER_RATE_WINDOW_MS);
        const body = await readJsonBody(request);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!username || !password) throw new HttpError(400, 'invalid_credentials');
        checkLoginAttempts(request, username);
        const validatedUsername = validateUsername(username);
        const validatedPassword = validatePassword(password);
        const user = await withUserStore(async () => {
          if (users.some((item) => item.username.toLowerCase() === validatedUsername.toLowerCase())) {
            throw new HttpError(409, 'username_exists');
          }
          const record = await createUserRecord(validatedUsername, validatedPassword, 'user', now());
          users.push(record);
          await persistUsers();
          return record;
        });
        clearLoginAttempts(request, username);
        auditLog('register', user.username, { ip: clientIp });
        const token = createSession(user.id);
        sendJson(response, 201, { user: publicUser(user) }, { 'Set-Cookie': sessionCookieHeader(token, isSecureRequest(request)) });
        return;
      }

      if (requestUrl.pathname === '/api/auth/account' && request.method === 'DELETE') {
        await ready;
        const sessionUser = requireSession(request);
        if (sessionUser.defaultAdmin) throw new HttpError(409, 'default_admin');
        await withUserStore(async () => {
          const user = users.find((item) => item.id === sessionUser.id);
          if (!user) throw new HttpError(401, 'unauthorized');
          await withMarkerStore(async () => {
            await normalizeStore();
            const nextMarkers = markers.filter((marker) => marker.userId !== user.id);
            const nextCameras = cameras.filter((camera) => camera.userId !== user.id);
            if (nextMarkers.length !== markers.length || nextCameras.length !== cameras.length) {
              await persistState(nextMarkers, heatmap, nextCameras);
              markers = nextMarkers;
              cameras = nextCameras;
            }
          });
          users = users.filter((item) => item.id !== user.id);
          sessions.forEach((session, token) => { if (session.userId === user.id) sessions.delete(token); });
          await persistUsers();
          auditLog('account_self_delete', user.username, { ip: clientIp });
        });
        sendJson(response, 200, { ok: true }, { 'Set-Cookie': clearedSessionCookieHeader(isSecureRequest(request)) });
        return;
      }

      if (requestUrl.pathname === '/api/auth/logout' && request.method === 'POST') {
        const token = parseCookies(request)[SESSION_COOKIE];
        if (token) sessions.delete(token);
        sendJson(response, 200, { ok: true }, { 'Set-Cookie': clearedSessionCookieHeader(isSecureRequest(request)) });
        return;
      }

      if (requestUrl.pathname === '/api/auth/me' && request.method === 'GET') {
        await ready;
        const user = getSessionUser(request);
        if (!user) throw new HttpError(401, 'unauthorized');
        sendJson(response, 200, { user: publicUser(user) });
        return;
      }

      if (requestUrl.pathname === '/api/auth/profile' && request.method === 'PUT') {
        await ready;
        const sessionUser = requireSession(request);
        const body = await readJsonBody(request);
        const result = await withUserStore(async () => {
          const user = users.find((item) => item.id === sessionUser.id);
          if (!user) throw new HttpError(401, 'unauthorized');
          if (body.username !== undefined) {
            const username = validateUsername(typeof body.username === 'string' ? body.username.trim() : '');
            if (users.some((item) => item.id !== user.id && item.username.toLowerCase() === username.toLowerCase())) {
              throw new HttpError(409, 'username_exists');
            }
            user.username = username;
          }
          if (body.password !== undefined) {
            const password = validatePassword(body.password);
            user.salt = crypto.randomBytes(16).toString('hex');
            user.hash = await hashPassword(password, user.salt);
          }
          await persistUsers();
          return publicUser(user);
        });
        sendJson(response, 200, { user: result });
        return;
      }

      if (requestUrl.pathname === '/api/users' && request.method === 'GET') {
        await ready;
        requireAdmin(request);
        sendJson(response, 200, { users: users.map(publicUser) });
        return;
      }

      if (requestUrl.pathname === '/api/users' && request.method === 'POST') {
        await ready;
        requireAdmin(request);
        const body = await readJsonBody(request);
        const username = validateUsername(typeof body.username === 'string' ? body.username.trim() : '');
        const password = validatePassword(body.password);
        const role = body.role === undefined ? 'user' : body.role;
        if (!USER_ROLES.has(role)) throw new HttpError(400, 'invalid_role');
        const created = await withUserStore(async () => {
          if (users.some((item) => item.username.toLowerCase() === username.toLowerCase())) {
            throw new HttpError(409, 'username_exists');
          }
          const user = await createUserRecord(username, password, role, now());
          users.push(user);
          await persistUsers();
          return publicUser(user);
        });
        auditLog('user_create', requireAdmin(request).username, { target: created.username, role: created.role });
        sendJson(response, 201, { user: created });
        return;
      }

      const userActionRoute = requestUrl.pathname.match(/^\/api\/users\/([A-Za-z0-9._-]{1,100})\/(password|role|suspend)$/);
      if (userActionRoute && request.method === 'PUT') {
        await ready;
        const requester = requireAdmin(request);
        const id = userActionRoute[1];
        const action = userActionRoute[2];
        const body = await readJsonBody(request);
        const result = await withUserStore(async () => {
          const user = users.find((item) => item.id === id);
          if (!user) throw new HttpError(404, 'user_not_found');
          if (action === 'password') {
            const password = validatePassword(body.password);
            user.salt = crypto.randomBytes(16).toString('hex');
            user.hash = await hashPassword(password, user.salt);
          } else           if (action === 'suspend') {
            const suspended = body.suspended;
            if (typeof suspended !== 'boolean') throw new HttpError(400, 'invalid_suspended');
            if (user.defaultAdmin && suspended) throw new HttpError(409, 'default_admin');
            if (user.id === requester.id && suspended) throw new HttpError(409, 'cannot_suspend_self');
            if (user.role === 'admin' && suspended &&
                users.filter((item) => item.role === 'admin' && !item.suspended).length <= 1) {
              throw new HttpError(409, 'last_admin');
            }
            user.suspended = suspended;
            if (suspended) {
              sessions.forEach((session, token) => { if (session.userId === id) sessions.delete(token); });
            }
          } else {
            const role = body.role;
            if (!USER_ROLES.has(role)) throw new HttpError(400, 'invalid_role');
            if (user.defaultAdmin && role !== 'admin') throw new HttpError(409, 'default_admin');
            if (user.id === requester.id) throw new HttpError(409, 'cannot_change_own_role');
            if (user.role === 'admin' && role !== 'admin' &&
                users.filter((item) => item.role === 'admin' && !item.suspended).length <= 1) {
              throw new HttpError(409, 'last_admin');
            }
            user.role = role;
          }
          await persistUsers();
          return publicUser(user);
        });
        auditLog(`user_${action}`, requester.username, { target: result.username });
        sendJson(response, 200, { user: result });
        return;
      }

      const userDeleteRoute = requestUrl.pathname.match(/^\/api\/users\/([A-Za-z0-9._-]{1,100})$/);
      if (userDeleteRoute && request.method === 'DELETE') {
        await ready;
        const requester = requireAdmin(request);
        const id = userDeleteRoute[1];
        const result = await withUserStore(async () => {
          const user = users.find((item) => item.id === id);
          if (!user) throw new HttpError(404, 'user_not_found');
          if (user.defaultAdmin) throw new HttpError(409, 'default_admin');
          if (user.id === requester.id) throw new HttpError(409, 'cannot_delete_self');
          if (user.role === 'admin' && users.filter((item) => item.role === 'admin' && !item.suspended).length <= 1) {
            throw new HttpError(409, 'last_admin');
          }
          await withMarkerStore(async () => {
            await normalizeStore();
            const nextMarkers = markers.filter((marker) => marker.userId !== id);
            const nextCameras = cameras.filter((camera) => camera.userId !== id);
            if (nextMarkers.length !== markers.length || nextCameras.length !== cameras.length) {
              await persistState(nextMarkers, heatmap, nextCameras);
              markers = nextMarkers;
              cameras = nextCameras;
            }
          });
          users = users.filter((item) => item.id !== id);
          sessions.forEach((session, token) => { if (session.userId === id) sessions.delete(token); });
          await persistUsers();
          return publicUser(user);
        });
        auditLog('user_delete', requester.username, { target: result.username });
        sendJson(response, 200, { user: result });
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
        const sessionUser = requireSession(request);
        const marker = { ...validateNewMarker(await readJsonBody(request), now()), userId: sessionUser.id };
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
        const sessionUser = requireSession(request);
        const camera = { ...validateNewCameraMarker(await readJsonBody(request), now()), userId: sessionUser.id };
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
        const sessionUser = requireSession(request);
        const id = commentRoute[1];
        const text = validateComment(await readJsonBody(request));
        const result = await withMarkerStore(async () => {
          await normalizeStore();
          const marker = markers.find((existing) => existing.id === id);
          if (!marker) throw new HttpError(404, 'marker_not_found');
          if (marker.comment) throw new HttpError(409, 'comment_exists');
          const nextMarkers = markers.map((existing) => existing.id === id
            ? { ...existing, comment: { text, createdAt: now(), userId: sessionUser.id } }
            : existing);
          await persistState(nextMarkers, heatmap);
          markers = nextMarkers;
          return getSnapshot();
        });
        sendJson(response, 200, result);
        return;
      }

      if (request.method === 'DELETE' && commentRoute) {
        const sessionUser = requireSession(request);
        const id = commentRoute[1];
        const result = await withMarkerStore(async () => {
          await normalizeStore();
          const marker = markers.find((existing) => existing.id === id);
          if (!marker) throw new HttpError(404, 'marker_not_found');
          if (!marker.comment) throw new HttpError(404, 'comment_not_found');
          const isAuthor = marker.comment.userId === sessionUser.id;
          if (!isAuthor && sessionUser.role !== 'admin') throw new HttpError(403, 'not_comment_author');
          const nextMarkers = markers.map((existing) => existing.id === id
            ? { ...existing, comment: undefined }
            : existing);
          await persistState(nextMarkers, heatmap);
          markers = nextMarkers;
          if (!isAuthor) auditLog('comment_delete_admin', sessionUser.username, { markerId: id });
          return getSnapshot();
        });
        sendJson(response, 200, result);
        return;
      }

      const vehicleRoute = requestUrl.pathname.match(/^\/api\/markers\/([A-Za-z0-9._-]{1,100})\/vehicle$/);
      if (request.method === 'PUT' && vehicleRoute) {
        const sessionUser = requireSession(request);
        const id = vehicleRoute[1];
        const vehicleType = validateVehicleSelection(await readJsonBody(request));
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          const marker = markers.find((existing) => existing.id === id);
          if (!marker) throw new HttpError(404, 'marker_not_found');
          if (marker.userId !== sessionUser.id && sessionUser.role !== 'admin') {
            throw new HttpError(403, 'not_marker_owner');
          }
          if (now() >= marker.createdAt + VEHICLE_SELECTION_WINDOW_MS) {
            throw new HttpError(409, 'vehicle_selection_expired');
          }
          const nextMarkers = markers.map((existing) => existing.id === id
            ? { ...existing, vehicleType }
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
        const sessionUser = requireSession(request);
        const id = decodeURIComponent(requestUrl.pathname.slice(markerPathPrefix.length));
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new HttpError(400, 'invalid_marker_id');
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          const existing = markers.find((marker) => marker.id === id);
          if (existing && existing.userId !== sessionUser.id && sessionUser.role !== 'admin') {
            throw new HttpError(403, 'not_marker_owner');
          }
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
        const sessionUser = requireSession(request);
        const id = decodeURIComponent(requestUrl.pathname.slice(cameraPathPrefix.length));
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new HttpError(400, 'invalid_camera_id');
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          const existing = cameras.find((camera) => camera.id === id);
          if (existing && existing.userId !== sessionUser.id && sessionUser.role !== 'admin') {
            throw new HttpError(403, 'not_camera_owner');
          }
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

      if (requestUrl.pathname === '/api/admin/markers' && request.method === 'DELETE') {
        const admin = requireAdmin(request);
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          markers = [];
          await persistState(markers, heatmap, cameras);
          return getSnapshot();
        });
        auditLog('wipe_markers', admin.username);
        sendJson(response, 200, snapshot);
        return;
      }

      if (requestUrl.pathname === '/api/admin/cameras' && request.method === 'DELETE') {
        const admin = requireAdmin(request);
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          cameras = [];
          await persistState(markers, heatmap, cameras);
          return getSnapshot();
        });
        auditLog('wipe_cameras', admin.username);
        sendJson(response, 200, snapshot);
        return;
      }

      if (requestUrl.pathname === '/api/admin/heatmap' && request.method === 'DELETE') {
        const admin = requireAdmin(request);
        const snapshot = await withMarkerStore(async () => {
          await normalizeStore();
          heatmap = [];
          await persistState(markers, heatmap, cameras);
          return getSnapshot();
        });
        auditLog('wipe_heatmap', admin.username);
        sendJson(response, 200, snapshot);
        return;
      }

      if (requestUrl.pathname === '/api/admin/audit' && request.method === 'GET') {
        requireAdmin(request);
        if (requestUrl.searchParams.get('download') === '1') {
          let content = '';
          if (auditFile) {
            try { content = await fs.promises.readFile(auditFile, 'utf8'); } catch { content = ''; }
          }
          const body = Buffer.from(content, 'utf8');
          response.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="audit.log"',
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
          });
          response.end(body);
          return;
        }
        let entries = [];
        if (auditFile && fs.existsSync(auditFile)) {
          const lines = (await fs.promises.readFile(auditFile, 'utf8')).split('\n').filter(Boolean);
          entries = lines.slice(-200).map((line) => {
            try { return JSON.parse(line); } catch { return { at: null, action: 'línea inválida', actor: '', raw: line }; }
          });
        }
        sendJson(response, 200, { entries });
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

  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.on('close', () => clearInterval(pruneTimer));
  let connections = 0;
  server.on('connection', (socket) => {
    connections += 1;
    if (connections > MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    socket.on('close', () => { connections -= 1; });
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

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

if (require.main === module) {
  loadEnvFile(path.join(__dirname, '.env'));
  const port = Number(process.env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT debe ser un número entero entre 1 y 65535.');
  }

  const server = createServer();
  server.on('error', (error) => {
    console.error('Falló el servidor:', error);
    process.exitCode = 1;
  });
  const host = process.env.HOST || '127.0.0.1';
  server.listen(port, host, () => {
    console.log(`Radar Policial está escuchando en http://${host}:${port}/`);
    if (host === '0.0.0.0' || host === '::') printAccessUrls(port);
    if (host === '127.0.0.1' || host === 'localhost') {
      console.log('Escuchando solo en localhost. Para exponerlo públicamente, ponlo detrás de un proxy inverso con HTTPS (HOST=0.0.0.0, RADAR_TRUST_PROXY=1).');
    }
  });
}

module.exports = { createServer };
