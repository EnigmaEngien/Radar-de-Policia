# Account system + floating settings window

## Context (current code)
- `server.js`: dependency-free Node `http` server, no auth. Markers carry a client-generated `userId` (UUID in `localStorage`, `tracker.js:132`) which the server trusts (vehicle route checks `marker.userId === body.userId`, `server.js:388`; `DELETE /api/markers/:id` has no ownership check at all). State persists to `data/markers.json` via atomic rename behind a promise queue (`withMarkerStore` / `persistState`). Tests use `createServer({ dataFile, now, fetch })` in `test/server.test.js`.
- `tracker.js`: `state.userId = getOrCreateUserId()`; `state.serverBacked` is true on http(s); `file://` mode is localStorage-only.
- `tracker.html`: sidebar "Leyenda y configuración"; existing centered-modal pattern to reuse: `#onboarding` (`fixed inset-0 z-[3000] bg-black/50 backdrop-blur-sm`).

## Decisions (agreed with user)
1. View-only stays open: `GET /api/markers`, `/api/health`, `/api/search` stay public. All actions (POST marker/camera, comment, vehicle PUT, DELETE marker/camera) require a session.
2. First admin is bootstrapped from env vars `RADAR_ADMIN_USERNAME` / `RADAR_ADMIN_PASSWORD` at server start, only when the user store is empty. No Google OAuth (out of scope: Google requires HTTPS + registered domain for non-localhost redirect URIs); auth layer stays provider-agnostic.
3. Full admin user management: list users, create user (username+password+role), reset password, delete user (cascades: removes their markers/cameras), promote/demote admin. Admin may delete any marker/camera; normal users only their own (closes the current "anyone can delete anything" hole).
4. Passwords: `crypto.scryptSync` + per-user salt, `timingSafeEqual` verify. Zero new dependencies.
5. Sessions: server-side in-memory `Map<token, {userId, expiresAt}>`, 32-byte random token, `HttpOnly; SameSite=Lax; Path=/` cookie `pr_session`, 30-day sliding expiry. Server restart = logged out (acceptable for a test server).
6. User store: `data/users.json` (derived from `dataFile` dir; overridable via `options.usersFile`), persisted atomically like markers. `data/markers.json` format unchanged → old anonymous markers stay visible; they keep their legacy `userId`, vehicle window on them is expired anyway, deletion of foreign markers requires admin.
7. Login brute-force: in-memory limiter, 5 attempts per 5 min per IP+username, generic 401.
8. `file://` mode: unchanged, anonymous (no server = no accounts).
9. UI: sidebar gets a "⚙️ Configuración" button that opens `#settings-modal`: centered card over `bg-black/50 backdrop-blur-sm`, ESC/backdrop/close-button to dismiss. Inside: account section (login form when logged out; username/role/logout when logged in) and an admin-only section (user table with create/reset/delete/role-toggle).

## Server API (server.js)
- `POST /api/auth/login {username,password}` → sets `pr_session` cookie, returns `{ user }`; 401 generic on failure; rate-limited.
- `POST /api/auth/logout` → destroys session, clears cookie.
- `GET /api/auth/me` → `{ user }` or 401.
- `GET /api/users` (admin) → list of public users (no hashes).
- `POST /api/users` (admin) `{username, password, role}` → 201; 409 on duplicate username.
- `PUT /api/users/:id/password` (admin) `{password}` → reset.
- `PUT /api/users/:id/role` (admin) `{role}` → promote/demote; cannot change own role or demote the last admin.
- `DELETE /api/users/:id` (admin) → cannot delete self or last admin; cascades markers/cameras of that user; returns updated snapshot.
- Helpers: `parseCookies`, `publicUser`, `hashPassword`/`verifyPassword`, `createSession`/`getSessionUser`, `requireSession`, `requireAdmin`. Auth routes must be registered before the existing `405` catch-all.
- Guards on existing routes: all mutating marker/camera routes require session (401 otherwise). `POST /api/markers` sets `marker.userId = session.userId` (server overrides client value). Vehicle PUT: allowed if `session.userId === marker.userId || session role admin`. DELETE marker/camera: owner or admin.
- Admin bootstrap in `createServer`: `options.admin || { username: env RADAR_ADMIN_USERNAME, password: env RADAR_ADMIN_PASSWORD }`; if user store empty and creds valid (username `/^[A-Za-z0-9._-]{3,32}$/`, password ≥ 8 chars) → create admin, persist, log; if store empty and no creds → `console.warn` that user management/login is unavailable.

## Client
- `tracker.html`: `#settings-modal` markup (backdrop + card + close button) and a "⚙️ Configuración" button in the sidebar Configuración section.
- `tracker.css`: modal styles (reuse onboarding look), scrollable user list, small form styles.
- `tracker.js`:
  - `state.account = null | { id, username, role }`; `state.userId` becomes `account ? account.id : legacyAnonymousId` (legacy id only used in `file://` mode).
  - On boot when `serverBacked`: `GET /api/auth/me` → set account (cache in `localStorage pr.account.v1`, but always trust the server response).
  - `requestServer`: `credentials: 'same-origin'`; on 401 clear account.
  - Gate actions when `serverBacked && !state.account`: `placeMarker`, `placeCamera`, `addMarkerComment`, `saveMarkerVehicleType`, `removeMarker`, `removeCamera` → toast "🔒 Inicia sesión en Configuración" + open settings modal.
  - Settings modal logic: open/close (button, ESC, backdrop), render account section (login form → `POST /api/auth/login`; logged-in view with logout), admin section (load `GET /api/users`, render rows with reset/delete/role actions, create-user form). After login/logout re-render modal and refresh markers.

## Migration
- No changes needed to `data/markers.json`; old anonymous markers remain. `data/users.json` is created on first boot.

## Failure modes / security
- scrypt + salt + timingSafeEqual; generic 401 (no user-enumeration); login rate limit; cookie HttpOnly + SameSite=Lax (CSRF mitigated; LAN tool); `MAX_REQUEST_BYTES` already caps bodies; never return password hashes; protect last admin and self-delete/self-demote; 401 (not 403) on mutating routes when logged out; provider-agnostic `verifyCredentials` so OAuth can be added later behind HTTPS.

## Validation
- Extend `test/server.test.js` (existing `createServer` options pattern; add `options.admin` + temp `usersFile`): admin bootstrap, login ok/bad, `/api/auth/me`, admin creates user, non-admin 403 on `/api/users`, 401 without session on POST marker, marker gets session `userId`, foreign DELETE 403 / admin DELETE ok, user delete cascades markers, last-admin protection.
- Manual: `RADAR_ADMIN_USERNAME=admin RADAR_ADMIN_PASSWORD=... npm start`; two browser sessions; verify modal blur, login, admin CRUD, gating when logged out; `file://` still anonymous. Run `npm test`.

## Change during implementation (agreed with user)
- Login/signup moved to a **separate page `login.html`** (tabs "Entrar" / "Crear cuenta"). `POST /api/auth/register` allows open self-registration with role `user`. Tracker stays view-only when logged out; any action requiring an account redirects to `/login.html` (also after logout). The settings modal no longer contains a login form — logged-out it shows a button to `/login.html`; logged-in it shows account + logout + (admin-only) user management. Admin account creation in the panel is unchanged.

## Change during implementation (agreed with user)
- Admin panel redesigned as a two-pane modal: left nav with **Usuarios / Datos / General**, right side shows the active section.
  - Usuarios: create user, per-user reset password, role toggle, **suspend/reactivate** (new `suspended` flag; suspended users can't log in and their sessions are killed; last-admin/self protected), delete (cascades markers/cameras).
  - Datos: wipe all markers (`DELETE /api/admin/markers`), all cameras (`/api/admin/cameras`), heatmap history (`/api/admin/heatmap`) — all admin-only, persisted.
  - General: account info + server status (health, counts).
- Sidebar: "⚙️ Configuración Avanzada" moved to the bottom of the Configuración section; red "🚪 Cerrar sesión" button pinned at the sidebar bottom (visible when logged in; logout redirects to `/login.html`).
- Topbar: account button right of the theme switch — 🔑 login icon when logged out (click → `/login.html`), avatar with the username initial when logged in (click → settings modal).

## Task order
1. server.js auth core (users store, sessions, cookies, bootstrap, auth routes, guards, ownership checks)
2. test/server.test.js coverage; `npm test` green
3. tracker.html modal + sidebar button
4. tracker.css modal styles
5. tracker.js client (session bootstrap, gating, modal UI, login/logout/user mgmt)
6. Manual browser verification of full flow
