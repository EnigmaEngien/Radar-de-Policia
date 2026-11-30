
    (function () {
      'use strict';

      const MARKER_LIFETIME_MS = 2 * 60 * 60 * 1000;
      const HEATMAP_MIN_DWELL_MS = 2 * 60 * 1000;
      const HEATMAP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
      const VEHICLE_SELECTION_WINDOW_MS = 2 * 60 * 1000;
      const VEHICLE_TYPE_LABELS = { car: 'Automóvil', motorcycle: 'Motocicleta' };
      const VEHICLE_TYPE_EMOJI = { car: '🚗', motorcycle: '🏍️' };
      const MAX_COMMENT_LENGTH = 280;
      const COOLDOWN_MS = 30_000;
      const DUPLICATE_RADIUS_M = 30;
      const MAX_ACTIVE_MARKERS = 10;
      const FRESH_MARKER_MS = 5 * 60 * 1000;
      const DEFAULT_CENTER = [-22.3525402, -60.0351707];
      const DEFAULT_ZOOM = 15;
      const HEATMAP_SOURCE_ID = 'police-radar-heatmap';
      const HEATMAP_LAYER_ID = 'police-radar-heatmap-layer';

      const K = {
        markers: 'pr.markers.v1', userId: 'pr.userId.v1', theme: 'pr.theme.v1',
        lastPlacedAt: 'pr.lastPlacedAt.v1', onboarding: 'pr.onboarding.v1',
        keepPlacement: 'pr.keepPlacement.v1', heatmap: 'pr.heatmap.v1',
        heatmapHistory: 'pr.heatmapHistory.v1',
        hideMarkerIcons: 'pr.hideMarkerIcons.v1',
        hideCameraIcons: 'pr.hideCameraIcons.v1',
        cameras: 'pr.cameras.v1',
        defaultLocation: 'pr.defaultLocation.v1',
      };

      const TILES = {
        light: {
          url: 'https://tiles.openfreemap.org/styles/bright',
        },
        dark: {
          url: 'https://tiles.openfreemap.org/styles/bright',
        },
      };
      const MAP_ATTRIBUTION = '© OpenFreeMap, © OpenMapTiles, © OpenStreetMap contributors';

      function uuid() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
        return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      }
      function haversineMeters(a, b) {
        const R = 6_371_000, toRad = (d) => (d * Math.PI) / 180;
        const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
        const lat1 = toRad(a.lat), lat2 = toRad(b.lat);
        const h = Math.sin(dLat/2)**2 + Math.cos(lat1)*Math.cos(lat2)*Math.sin(dLng/2)**2;
        return 2 * R * Math.asin(Math.sqrt(h));
      }
      function formatDistance(m) {
        if (!Number.isFinite(m)) return '–';
        return m < 1000 ? Math.round(m) + ' m' : (m/1000).toFixed(1) + ' km';
      }
      function formatRelative(createdAt, now) {
        const diff = Math.max(0, now - createdAt), minutes = Math.floor(diff/60000);
        if (minutes < 1) return 'ahora mismo';
        if (minutes < 60) return 'hace ' + minutes + ' min';
        const h = Math.floor(minutes/60), rest = minutes % 60;
        return 'hace ' + h + ' h ' + rest + ' min';
      }
      function formatCountdown(ms) {
        const total = Math.max(0, Math.floor(ms/1000));
        const h = Math.floor(total/3600), m = Math.floor((total%3600)/60), s = total%60;
        if (h > 0) return h + ' h ' + m + ' min';
        if (m > 0) return m + ' min ' + s + ' s';
        return s + ' s';
      }
      function formatClock(ts) {
        return new Date(ts).toLocaleTimeString('es-PY', { hour: '2-digit', minute: '2-digit' });
      }

      function readJSON(key, fallback) {
        try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
      }
      function writeJSON(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {} }
      function isValidHeatmapPoint(point) {
        return point && typeof point.lat === 'number' && point.lat >= -90 && point.lat <= 90 &&
          typeof point.lng === 'number' && point.lng >= -180 && point.lng <= 180 &&
          typeof point.recordedAt === 'number';
      }
      function isValidCameraMarker(camera) {
        return camera && typeof camera.id === 'string' &&
          /^[A-Za-z0-9._-]{1,100}$/.test(camera.id) &&
          Number.isFinite(camera.lat) && camera.lat >= -90 && camera.lat <= 90 &&
          Number.isFinite(camera.lng) && camera.lng >= -180 && camera.lng <= 180 &&
          Number.isFinite(camera.createdAt);
      }
      function isValidDefaultLocation(location) {
        return location && Number.isFinite(location.lat) && location.lat >= -90 && location.lat <= 90 &&
          Number.isFinite(location.lng) && location.lng >= -180 && location.lng <= 180;
      }
      function loadHeatmapHistory() {
        if (state.serverBacked) return [];
        const now = Date.now(), raw = readJSON(K.heatmapHistory, []);
        const valid = Array.isArray(raw) ? raw.filter((point) =>
          isValidHeatmapPoint(point) && typeof point.markerId === 'string' &&
          point.recordedAt > now - HEATMAP_RETENTION_MS
        ) : [];
        if (!Array.isArray(raw) || valid.length !== raw.length) writeJSON(K.heatmapHistory, valid);
        return valid;
      }
      function recordLocalHeatmapHistory(markers, now = Date.now()) {
        if (state.serverBacked) return false;
        const next = state.heatmapHistory.filter((point) => point.recordedAt > now - HEATMAP_RETENTION_MS);
        const knownIds = new Set(next.map((point) => point.markerId));
        for (const marker of markers) {
          if (!marker || typeof marker.id !== 'string' ||
              !Number.isFinite(marker.lat) || marker.lat < -90 || marker.lat > 90 ||
              !Number.isFinite(marker.lng) || marker.lng < -180 || marker.lng > 180 ||
              !Number.isFinite(marker.createdAt) || !Number.isFinite(marker.expiresAt) ||
              marker.createdAt + HEATMAP_MIN_DWELL_MS >= now ||
              marker.createdAt + HEATMAP_MIN_DWELL_MS >= marker.expiresAt ||
              marker.createdAt + HEATMAP_MIN_DWELL_MS <= now - HEATMAP_RETENTION_MS ||
              knownIds.has(marker.id)) continue;
          next.push({
            markerId: marker.id,
            lat: marker.lat,
            lng: marker.lng,
            recordedAt: marker.createdAt + HEATMAP_MIN_DWELL_MS,
          });
          knownIds.add(marker.id);
        }
        if (JSON.stringify(next) === JSON.stringify(state.heatmapHistory)) return false;
        state.heatmapHistory = next;
        writeJSON(K.heatmapHistory, next);
        return true;
      }
      function getOrCreateUserId() {
        try { let id = localStorage.getItem(K.userId); if (id) return id; id = uuid(); localStorage.setItem(K.userId, id); return id; }
        catch { return uuid(); }
      }
      function loadMarkers() {
        const now = Date.now(), raw = readJSON(K.markers, []);
        const stored = Array.isArray(raw) ? raw : [];
        recordLocalHeatmapHistory(stored, now);
        const valid = stored.filter((m) => m && typeof m.id === 'string' && typeof m.lat === 'number' && typeof m.lng === 'number' && typeof m.createdAt === 'number' && typeof m.expiresAt === 'number' && m.expiresAt > now);
        if (!Array.isArray(raw) || valid.length !== raw.length) saveMarkers(valid);
        return valid;
      }
      function saveMarkers(list) {
        if (!state.serverBacked) writeJSON(K.markers, list);
      }
      function loadCameraMarkers() {
        const raw = readJSON(K.cameras, []);
        const valid = Array.isArray(raw) ? raw.filter(isValidCameraMarker) : [];
        if (!Array.isArray(raw) || valid.length !== raw.length) writeJSON(K.cameras, valid);
        return valid;
      }
      function saveCameraMarkers(list) {
        if (!state.serverBacked) writeJSON(K.cameras, list);
      }

      function getCsrfToken() {
        const match = document.cookie.match(/(?:^|;\s*)pr_csrf=([^;]+)/);
        return match ? decodeURIComponent(match[1]) : '';
      }

      async function requestServer(url, options = {}) {
        const headers = { ...(options.headers || {}) };
        if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = getCsrfToken();
        let response;
        try {
          response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...options, headers });
        } catch (cause) {
          const error = new Error('No se puede acceder al servidor de pruebas');
          error.cause = cause;
          throw error;
        }

        let data;
        try {
          data = await response.json();
        } catch (cause) {
          const error = new Error('El servidor de pruebas devolvió una respuesta no válida');
          error.cause = cause;
          throw error;
        }
        if (!response.ok) {
          if (response.status === 401 && state.serverBacked && state.account) setAccount(null);
          const error = new Error(data.error || 'Falló la solicitud al servidor de pruebas');
          error.status = response.status;
          error.code = data.error;
          error.details = data;
          throw error;
        }
        return data;
      }

      function setAccount(account) {
        state.account = account;
        if (account) state.userId = account.id;
        updateAccountButton();
        if (els.settingsModal && !els.settingsModal.classList.contains('hidden')) renderSettingsBody();
      }

      function updateAccountButton() {
        if (!els.accountBtn) return;
        if (state.account) {
          els.accountBtn.classList.add('account-avatar');
          els.accountBtnLabel.textContent = state.account.username.charAt(0);
          els.accountBtn.title = state.account.username + ' — abrir configuración avanzada';
          els.accountBtn.setAttribute('aria-label', 'Cuenta de ' + state.account.username);
        } else {
          els.accountBtn.classList.remove('account-avatar');
          els.accountBtnLabel.textContent = 'login';
          els.accountBtn.title = 'Entrar / crear cuenta';
          els.accountBtn.setAttribute('aria-label', 'Entrar');
        }
        if (els.logoutBtn) els.logoutBtn.classList.toggle('hidden', !state.account);
      }

      async function logout() {
        try { await requestServer('/api/auth/logout', { method: 'POST' }); } catch (_) {}
        setAccount(null);
        showToast('info', '👋 Sesión cerrada');
        window.location.href = '/login.html';
      }

      function requireAccount() {
        if (state.serverBacked && !state.account) {
          showToast('warning', '🔒 Inicia sesión para continuar');
          window.location.href = '/login.html';
          return false;
        }
        return true;
      }

      function openSettingsModal() {
        if (!els.settingsModal) return;
        renderSettingsBody();
        els.settingsModal.classList.remove('hidden');
        els.settingsModal.classList.add('grid');
      }

      function closeSettingsModal() {
        if (!els.settingsModal) return;
        els.settingsModal.classList.add('hidden');
        els.settingsModal.classList.remove('grid');
      }

      const SETTINGS_SECTIONS = [
        { id: 'general', label: 'General' },
        { id: 'usuarios', label: 'Usuarios' },
        { id: 'audit', label: 'Auditoría' },
        { id: 'datos', label: 'Datos' },
      ];
      let settingsSection = 'general';

      function renderSettingsBody() {
        const body = els.settingsBody;
        if (!body) return;
        if (!state.serverBacked) {
          body.innerHTML = '<div class="settings-content"><p class="settings-hint">Las cuentas solo están disponibles al usar el servidor de pruebas. Al abrir el archivo directamente, los marcadores se guardan solo en este navegador.</p></div>';
          return;
        }
        if (!state.account) {
          body.innerHTML =
            '<div class="settings-content"><section class="settings-section">' +
            '<h3>Cuenta</h3>' +
            '<p class="settings-hint">No has iniciado sesión. Usa la página de acceso para entrar o crear una cuenta.</p>' +
            '<button id="settings-go-login" type="button" class="settings-btn">Ir a entrar / crear cuenta</button>' +
            '</section></div>';
          body.querySelector('#settings-go-login').addEventListener('click', () => { window.location.href = '/login.html'; });
          return;
        }
        const isAdmin = state.account.role === 'admin';
        if (!isAdmin) settingsSection = 'general';
        let html = '';
        if (isAdmin) {
          html += '<div class="settings-layout"><nav class="settings-nav" aria-label="Secciones">' +
            SETTINGS_SECTIONS.map((section) =>
              '<button type="button" class="settings-nav-btn' + (settingsSection === section.id ? ' is-active' : '') +
              '" data-settings-section="' + section.id + '">' + section.label + '</button>'
            ).join('') +
            '</nav><div class="settings-content" id="settings-content"></div></div>';
        } else {
          html += '<div id="settings-content"></div>';
        }
        body.innerHTML = html;
        body.querySelectorAll('[data-settings-section]').forEach((btn) => {
          btn.addEventListener('click', () => {
            settingsSection = btn.getAttribute('data-settings-section');
            renderSettingsBody();
          });
        });
        renderSettingsSection();
      }

      function renderSettingsSection() {
        const content = els.settingsBody && els.settingsBody.querySelector('#settings-content');
        if (!content || !state.account) return;
        const isAdmin = state.account.role === 'admin';
        if (isAdmin && settingsSection === 'usuarios') renderUsersSection(content);
        else if (isAdmin && settingsSection === 'datos') renderDataSection(content);
        else if (isAdmin && settingsSection === 'audit') renderAuditSection(content);
        else renderGeneralSection(content);
      }

      function refreshAuditIfOpen() {
        if (els.settingsBody && els.settingsBody.querySelector('#settings-audit-list')) loadAuditLog();
      }

      function renderAuditSection(content) {
        content.innerHTML =
          '<section class="settings-section settings-section--audit">' +
          '<h3>Auditoría</h3>' +
          '<div class="settings-audit-actions">' +
          '<button id="settings-audit-refresh" type="button" class="settings-btn settings-btn-secondary settings-icon-btn" style="width:auto"><img src="assets/icons/refresh.svg" alt="" class="settings-inline-icon" /> Actualizar</button>' +
          '<a id="settings-audit-download" class="settings-btn settings-icon-btn" style="width:auto;text-decoration:none" href="/api/admin/audit?download=1" download="audit.log"><img src="assets/icons/download.svg" alt="" class="settings-inline-icon" /> Descargar</a>' +
          '</div>' +
          '<div id="settings-audit-list" class="settings-audit-list"><p class="settings-hint">Cargando…</p></div>' +
          '</section>';
        content.querySelector('#settings-audit-refresh').addEventListener('click', loadAuditLog);
        loadAuditLog();
      }

      async function loadAuditLog() {
        const listEl = els.settingsBody && els.settingsBody.querySelector('#settings-audit-list');
        if (!listEl) return;
        try {
          const data = await requestServer('/api/admin/audit');
          const entries = data.entries || [];
          if (!entries.length) {
            listEl.innerHTML = '<p class="settings-hint">Sin eventos todavía.</p>';
            return;
          }
          listEl.innerHTML = '';
          for (const entry of entries.slice().reverse()) {
            const row = document.createElement('div');
            row.className = 'settings-audit-row';
            const time = document.createElement('span');
            time.className = 'settings-audit-time';
            time.textContent = entry.at ? new Date(entry.at).toLocaleString() : '—';
            const text = document.createElement('span');
            text.className = 'settings-audit-text';
            const details = Object.entries(entry).filter(([key]) => !['at', 'action', 'actor'].includes(key))
              .map(([key, value]) => key + '=' + value).join(' ');
            text.textContent = entry.action + (entry.actor ? ' · ' + entry.actor : '') + (details ? ' · ' + details : '');
            row.appendChild(time); row.appendChild(text);
            listEl.appendChild(row);
          }
        } catch (error) {
          listEl.innerHTML = '<p class="settings-hint">No se pudo cargar el registro.</p>';
        }
      }

      function renderGeneralSection(content) {
        const account = state.account;
        content.innerHTML =
          '<section class="settings-section">' +
          '<h3>Cuenta</h3>' +
          '<div class="settings-account-row">' +
          '<div class="settings-user-meta"><div class="settings-user-name">👤 ' + escapeHtml(account.username) + '</div>' +
          '<span class="settings-role-badge' + (account.role === 'admin' ? ' settings-role-badge--admin' : '') + '">' + (account.role === 'admin' ? 'Administrador' : 'Usuario') + '</span></div>' +
          '<button id="settings-logout-btn" type="button" class="settings-btn settings-btn-danger" style="width:auto"><img src="assets/icons/logout.svg" alt="" class="settings-inline-icon" /> Salir</button>' +
          '</div></section>' +
          '<section class="settings-section">' +
          '<h3>Mi cuenta</h3>' +
          '<form id="settings-profile-form">' +
          '<input id="settings-profile-username" class="settings-input" type="text" placeholder="Nombre de usuario" required minlength="3" maxlength="32" />' +
          '<input id="settings-profile-password" class="settings-input" type="password" placeholder="Nueva contraseña (mín. 8 caracteres, en blanco para no cambiar)" minlength="8" />' +
          '<button type="submit" class="settings-btn">Guardar cambios</button>' +
          '</form></section>' +
          '<section class="settings-section">' +
          '<h3>Servidor</h3>' +
          '<div id="settings-server-info" class="settings-hint">Comprobando…</div>' +
          '</section>' +
          '<section class="settings-section">' +
          '<h3>Zona de peligro</h3>' +
          '<div class="settings-danger-row"><p>Elimina tu cuenta y todos tus marcadores y cámaras. Esta acción no se puede deshacer.</p>' +
          '<button id="settings-delete-account-btn" type="button" class="settings-btn settings-btn-danger settings-icon-btn"><img src="assets/icons/trash.svg" alt="" class="settings-inline-icon" /> Eliminar mi cuenta</button></div>' +
          '</section>';
        content.querySelector('#settings-logout-btn').addEventListener('click', logout);
        content.querySelector('#settings-delete-account-btn').addEventListener('click', async () => {
          if (!window.confirm('¿Seguro que quieres eliminar tu cuenta? Se quitarán todos tus marcadores y cámaras. Esta acción no se puede deshacer.')) return;
          try {
            await requestServer('/api/auth/account', { method: 'DELETE' });
            showToast('success', '🗑️ Cuenta eliminada');
            setAccount(null);
            window.location.href = '/login.html';
          } catch (error) {
            if (error.status === 409) showToast('error', '❌ La cuenta de administrador predeterminada no se puede eliminar');
            else showToast('error', '❌ No se pudo eliminar la cuenta');
          }
        });
        const profileForm = content.querySelector('#settings-profile-form');
        profileForm.querySelector('#settings-profile-username').value = account.username;
        profileForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const username = profileForm.querySelector('#settings-profile-username').value.trim();
          const password = profileForm.querySelector('#settings-profile-password').value;
          try {
            const data = await requestServer('/api/auth/profile', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username, ...(password ? { password } : {}) }),
            });
            setAccount(data.user);
            showToast('success', '✅ Cuenta actualizada');
            profileForm.querySelector('#settings-profile-password').value = '';
          } catch (error) {
            if (error.status === 409) showToast('warning', '⚠️ Ese usuario ya existe');
            else if (error.status === 400) showToast('error', '❌ Revisa el usuario (3–32 caracteres) y la contraseña (mín. 8)');
            else showToast('error', '❌ No se pudo actualizar la cuenta');
          }
        });
        requestServer('/api/health')
          .then(() => requestServer('/api/markers'))
          .then((snapshot) => {
            const info = content.querySelector('#settings-server-info');
            if (!info) return;
            info.textContent = 'Servidor de pruebas activo · ' + (snapshot.markers ? snapshot.markers.length : 0) + ' marcadores · ' +
              (snapshot.cameras ? snapshot.cameras.length : 0) + ' cámaras · ' +
              (snapshot.heatmap ? snapshot.heatmap.length : 0) + ' puntos de calor';
          })
          .catch(() => {
            const info = content.querySelector('#settings-server-info');
            if (info) info.textContent = 'No se pudo consultar el estado del servidor.';
          });
      }

      function renderUsersSection(content) {
        content.innerHTML =
          '<section class="settings-section">' +
          '<h3>Usuarios</h3>' +
          '<button id="settings-add-user-btn" type="button" class="settings-btn settings-add-user-btn">+ Agregar usuario</button>' +
          '<div id="settings-create-user-collapse" class="settings-collapsible hidden">' +
          '<form id="settings-create-user-form">' +
          '<input id="settings-new-username" class="settings-input" type="text" placeholder="Nuevo usuario" required minlength="3" maxlength="32" />' +
          '<input id="settings-new-password" class="settings-input" type="password" placeholder="Contraseña (mín. 8 caracteres)" required minlength="8" />' +
          '<select id="settings-new-role" class="settings-input"><option value="user">Usuario</option><option value="admin">Administrador</option></select>' +
          '<button type="submit" class="settings-btn">Crear usuario</button>' +
          '</form></div>' +
          '<div id="settings-user-list" class="settings-user-list"></div>' +
          '</section>';
        const addBtn = content.querySelector('#settings-add-user-btn');
        const collapse = content.querySelector('#settings-create-user-collapse');
        addBtn.addEventListener('click', () => {
          const opening = collapse.classList.contains('hidden');
          collapse.classList.toggle('hidden', !opening);
          collapse.classList.toggle('is-open', opening);
          addBtn.textContent = opening ? '– Cerrar' : '+ Agregar usuario';
          if (opening) content.querySelector('#settings-new-username').focus();
        });
        loadSettingsUsers();
        content.querySelector('#settings-create-user-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const username = content.querySelector('#settings-new-username').value.trim();
          const password = content.querySelector('#settings-new-password').value;
          const role = content.querySelector('#settings-new-role').value;
          try {
            await requestServer('/api/users', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username, password, role }),
            });
            showToast('success', '✅ Usuario creado');
              e.target.reset();
              collapse.classList.add('hidden');
              collapse.classList.remove('is-open');
              addBtn.textContent = '+ Agregar usuario';
              loadSettingsUsers();
              refreshAuditIfOpen();
          } catch (error) {
            if (error.status === 409) showToast('warning', '⚠️ Ese usuario ya existe');
            else showToast('error', '❌ No se pudo crear el usuario');
          }
        });
      }

      function renderDataSection(content) {
        content.innerHTML =
          '<section class="settings-section">' +
          '<h3>Datos</h3>' +
          '<div class="settings-danger-row"><p>Quita todos los marcadores activos del mapa.</p>' +
          '<button type="button" class="settings-btn settings-btn-danger settings-icon-btn" data-wipe="markers"><img src="assets/icons/trash.svg" alt="" class="settings-inline-icon" /> Borrar marcadores</button></div>' +
          '<div class="settings-danger-row"><p>Quita todas las cámaras fijas del mapa.</p>' +
          '<button type="button" class="settings-btn settings-btn-danger settings-icon-btn" data-wipe="cameras"><img src="assets/icons/trash.svg" alt="" class="settings-inline-icon" /> Borrar cámaras</button></div>' +
          '<div class="settings-danger-row"><p>Quita todo el historial del mapa de calor.</p>' +
          '<button type="button" class="settings-btn settings-btn-danger settings-icon-btn" data-wipe="heatmap"><img src="assets/icons/trash.svg" alt="" class="settings-inline-icon" /> Borrar mapa de calor</button></div>' +
          '</section>';
        const labels = {
          markers: ['todos los marcadores', '¿Quitar todos los marcadores activos?'],
          cameras: ['todas las cámaras', '¿Quitar todas las cámaras fijas?'],
          heatmap: ['el mapa de calor', '¿Borrar todo el historial del mapa de calor?'],
        };
        content.querySelectorAll('[data-wipe]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const kind = btn.getAttribute('data-wipe');
            if (!window.confirm(labels[kind][1])) return;
            btn.disabled = true;
            try {
              await requestServer('/api/admin/' + kind, { method: 'DELETE' });
              showToast('success', '🗑️ Se quitó ' + labels[kind][0]);
              refreshSharedMarkers();
              refreshAuditIfOpen();
            } catch (error) {
              showToast('error', '❌ No se pudo borrar ' + labels[kind][0]);
            } finally {
              btn.disabled = false;
            }
          });
        });
      }

      async function loadSettingsUsers() {
        const listEl = els.settingsBody && els.settingsBody.querySelector('#settings-user-list');
        if (!listEl || !state.account || state.account.role !== 'admin') return;
        try {
          const data = await requestServer('/api/users');
          renderSettingsUsers(data.users || []);
        } catch (error) {
          listEl.innerHTML = '<p class="settings-hint">No se pudieron cargar los usuarios.</p>';
        }
      }

      function renderSettingsUsers(users) {
        const listEl = els.settingsBody && els.settingsBody.querySelector('#settings-user-list');
        if (!listEl) return;
        if (!users.length) {
          listEl.innerHTML = '<p class="settings-hint">No hay usuarios.</p>';
          return;
        }
        listEl.innerHTML = '';
        for (const user of users) {
          const row = document.createElement('div');
          row.className = 'settings-user-row';
          const meta = document.createElement('div');
          meta.className = 'settings-user-meta';
          const name = document.createElement('div');
          name.className = 'settings-user-name';
          name.textContent = user.username;
          if (user.defaultAdmin) {
            const defaultBadge = document.createElement('span');
            defaultBadge.className = 'settings-role-badge settings-role-badge--admin';
            defaultBadge.textContent = 'Admin predeterminado';
            name.appendChild(defaultBadge);
          }
          if (user.suspended) {
            const suspendedBadge = document.createElement('span');
            suspendedBadge.className = 'settings-suspended-badge';
            suspendedBadge.textContent = 'Suspendido';
            name.appendChild(suspendedBadge);
          }
          const badge = document.createElement('span');
          badge.className = 'settings-role-badge' + (user.role === 'admin' ? ' settings-role-badge--admin' : '');
          badge.textContent = user.role === 'admin' ? 'Administrador' : 'Usuario';
          meta.appendChild(name); meta.appendChild(badge);
          const actions = document.createElement('div');
          actions.className = 'settings-user-actions';
          const isSelf = state.account && user.id === state.account.id;
          const resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.textContent = 'Contraseña';
          resetBtn.addEventListener('click', async () => {
            const password = window.prompt('Nueva contraseña para ' + user.username + ' (mín. 8 caracteres):');
            if (!password) return;
            try {
              await requestServer('/api/users/' + encodeURIComponent(user.id) + '/password', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password }),
              });
              showToast('success', '✅ Contraseña actualizada');
              refreshAuditIfOpen();
            } catch (error) {
              showToast('error', error.status === 400 ? '❌ La contraseña debe tener entre 8 y 128 caracteres' : '❌ No se pudo actualizar la contraseña');
            }
          });
          const roleBtn = document.createElement('button');
          roleBtn.type = 'button';
          roleBtn.textContent = user.role === 'admin' ? 'Quitar admin' : 'Hacer admin';
          roleBtn.disabled = isSelf || user.defaultAdmin;
          roleBtn.style.display = user.defaultAdmin ? 'none' : '';
          roleBtn.addEventListener('click', async () => {
            const role = user.role === 'admin' ? 'user' : 'admin';
            try {
              await requestServer('/api/users/' + encodeURIComponent(user.id) + '/role', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ role }),
              });
              showToast('success', '✅ Rol actualizado');
              loadSettingsUsers();
              refreshAuditIfOpen();
            } catch (error) {
              showToast('error', error.status === 409 ? '❌ No se puede quitar el último administrador' : '❌ No se pudo cambiar el rol');
            }
          });
          const suspendBtn = document.createElement('button');
          suspendBtn.type = 'button';
          suspendBtn.textContent = user.suspended ? 'Reactivar' : 'Suspender';
          suspendBtn.classList.add(user.suspended ? 'settings-action-ok' : 'settings-action-danger');
          suspendBtn.disabled = isSelf && !user.suspended;
          suspendBtn.style.display = user.defaultAdmin ? 'none' : '';
          suspendBtn.title = user.suspended ? 'Reactivar cuenta' : 'Suspender cuenta (cierra su sesión)';
          suspendBtn.addEventListener('click', async () => {
            try {
              await requestServer('/api/users/' + encodeURIComponent(user.id) + '/suspend', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ suspended: !user.suspended }),
              });
              showToast('success', user.suspended ? '✅ Cuenta reactivada' : '⛔ Cuenta suspendida');
              loadSettingsUsers();
              refreshAuditIfOpen();
            } catch (error) {
              showToast('error', error.status === 409 ? '❌ No se puede suspender al administrador principal' : '❌ No se pudo cambiar el estado de la cuenta');
            }
          });
          const deleteBtn = document.createElement('button');
          deleteBtn.type = 'button';
          deleteBtn.innerHTML = '<img src="assets/icons/trash.svg" alt="Eliminar" class="settings-inline-icon" />';
          deleteBtn.title = 'Eliminar usuario y sus marcadores';
          deleteBtn.className = 'settings-btn-danger settings-action-danger';
          deleteBtn.disabled = isSelf;
          deleteBtn.style.display = user.defaultAdmin ? 'none' : '';
          deleteBtn.title = 'Eliminar usuario y sus marcadores';
          deleteBtn.addEventListener('click', async () => {
            if (!window.confirm('¿Eliminar al usuario ' + user.username + '? También se quitarán sus marcadores y cámaras.')) return;
            try {
              await requestServer('/api/users/' + encodeURIComponent(user.id), { method: 'DELETE' });
              showToast('success', '🗑️ Usuario eliminado');
              loadSettingsUsers();
              refreshSharedMarkers();
              refreshAuditIfOpen();
            } catch (error) {
              showToast('error', error.status === 409 ? '❌ No se puede eliminar al administrador principal' : '❌ No se pudo eliminar el usuario');
            }
          });
          actions.appendChild(resetBtn); actions.appendChild(roleBtn); actions.appendChild(suspendBtn); actions.appendChild(deleteBtn);
          row.appendChild(meta); row.appendChild(actions);
          listEl.appendChild(row);
        }
      }

      function applySharedMarkers(markers, heatmap) {
        const valid = Array.isArray(markers) ? markers.filter((marker) =>
          marker && typeof marker.id === 'string' &&
          typeof marker.lat === 'number' && typeof marker.lng === 'number' &&
          typeof marker.createdAt === 'number' && typeof marker.expiresAt === 'number' &&
          marker.expiresAt > Date.now()
        ) : [];
        const previousMarkers = new Map(state.markers.map((marker) => [marker.id, marker]));
        const validById = new Map(valid.map((marker) => [marker.id, marker]));
        const ids = new Set(valid.map((marker) => marker.id));
        if (map) {
          for (const id of markerLayers.keys()) {
            const previous = previousMarkers.get(id);
            const next = validById.get(id);
            const previousComment = previous && previous.comment && previous.comment.text;
            const nextComment = next && next.comment && next.comment.text;
            const previousVehicleType = previous && previous.vehicleType;
            const nextVehicleType = next && next.vehicleType;
            if (!ids.has(id)) removeMarkerFromMap(id);
            else if (previous && next &&
                (previousComment !== nextComment || previousVehicleType !== nextVehicleType)) refreshMarkerOnMap(next);
          }
        }
        state.markers = valid;
        state.heatmapHistory = Array.isArray(heatmap) ? heatmap.filter((point) =>
          isValidHeatmapPoint(point) && point.recordedAt > Date.now() - HEATMAP_RETENTION_MS
        ) : [];
        if (map) valid.forEach(addMarkerToMap);
        updateMarkerCount();
        updateEmptyState();
      }

      function isValidSharedSnapshot(snapshot) {
        return snapshot && Array.isArray(snapshot.markers) &&
          Array.isArray(snapshot.heatmap) && Array.isArray(snapshot.cameras);
      }
      function applySharedSnapshot(snapshot) {
        if (!isValidSharedSnapshot(snapshot)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
        applySharedMarkers(snapshot.markers, snapshot.heatmap);
        applySharedCameraMarkers(snapshot.cameras);
      }

      let markerRefreshPending = false;
      async function refreshSharedMarkers(notify = true) {
        if (!state.serverBacked || markerRefreshPending) return;
        markerRefreshPending = true;
        try {
          const response = await requestServer('/api/markers');
          if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
          const wasOffline = !state.serverOnline;
          state.serverOnline = true;
          applySharedSnapshot(response);
          updateCooldownUI();
          if (wasOffline && notify) showToast('success', '✅ Se restableció la conexión con el servidor de pruebas');
        } catch (error) {
          if (state.serverOnline) {
            console.error('Falló la sincronización con el servidor de pruebas:', error);
            showToast('error', '❌ Se perdió la conexión con el servidor de pruebas');
          }
          state.serverOnline = false;
          updateCooldownUI();
        } finally {
          markerRefreshPending = false;
        }
      }
      function loadLastPlacedAt() {
        try { const raw = localStorage.getItem(K.lastPlacedAt), parsed = raw ? Number(raw) : 0;
          return Number.isFinite(parsed) && Date.now() - parsed < 60_000 ? parsed : 0; } catch { return 0; }
      }
      function saveLastPlacedAt(ts) { try { localStorage.setItem(K.lastPlacedAt, String(ts)); } catch (_) {} }
      function loadKeepPlacement() { try { return localStorage.getItem(K.keepPlacement) === '1'; } catch { return false; } }
      function saveKeepPlacement(v) { try { localStorage.setItem(K.keepPlacement, v ? '1' : '0'); } catch (_) {} }
      function loadHeatmapEnabled() { try { return localStorage.getItem(K.heatmap) === '1'; } catch { return false; } }
      function saveHeatmapEnabled(v) { try { localStorage.setItem(K.heatmap, v ? '1' : '0'); } catch (_) {} }
      function loadMarkerIconsHidden() { try { return localStorage.getItem(K.hideMarkerIcons) === '1'; } catch { return false; } }
      function saveMarkerIconsHidden(v) { try { localStorage.setItem(K.hideMarkerIcons, v ? '1' : '0'); } catch (_) {} }
      function loadCameraIconsHidden() { try { return localStorage.getItem(K.hideCameraIcons) === '1'; } catch { return false; } }
      function saveCameraIconsHidden(v) { try { localStorage.setItem(K.hideCameraIcons, v ? '1' : '0'); } catch (_) {} }
      function loadDefaultLocation() {
        const location = readJSON(K.defaultLocation, null);
        return isValidDefaultLocation(location) ? { lat: location.lat, lng: location.lng } : null;
      }

      const state = {
        markers: [], cameraMarkers: [], userId: '', account: null, theme: 'light', placementMode: null, keepPlacementMode: false,
        lastPlacedAt: 0, userPosition: null, locating: false, emptyStateDismissed: false,
        heatmapEnabled: false, heatmapHistory: [], markerIconsHidden: false, cameraIconsHidden: false,
        defaultLocation: null, defaultLocationDraft: null, defaultLocationPicking: false,
        serverBacked: window.location.protocol === 'http:' || window.location.protocol === 'https:',
        serverOnline: false, submittingMarker: false, submittingCamera: false,
      };

      let map = null, tileLayer = null, userLayerGroup = null, searchResultLayer = null;
      let defaultLocationMarker = null;
      let sidebarMapOffsetX = 0;
      const markerLayers = new Map();
      const cameraLayers = new Map();
      let toastIdCounter = 0;

      /* Búsqueda */
      let searchDebounceTimer = null;
      let searchAbortController = null;
      let searchActiveIndex = -1;
      let searchResults = [];

      const $ = (sel) => document.querySelector(sel);
      const els = {
        markerCount: $('#marker-count'), recenterBtn: $('#recenter-btn'), menuBtn: $('#menu-btn'),
        themeBtn: $('#theme-btn'), themeIcon: $('#theme-icon'), placementBanner: $('#placement-banner'),
        placementMessage: $('#placement-message'),
        placeBtn: $('#place-btn'), placeBtnLabel: $('#place-btn-label'),
        cameraBtn: $('#camera-btn'), cameraIcon: $('#camera-icon'),
        gpsBtn: $('#gps-btn'), gpsIcon: $('#gps-icon'), gpsBtnLabel: $('#gps-btn-label'),
        toasts: $('#toasts'), emptyState: $('#empty-state'), emptyStateClose: $('#empty-state-close'), onboarding: $('#onboarding'),
        onboardingBtn: $('#onboarding-btn'), sidebar: $('#sidebar'), sidebarDrawer: $('#sidebar-drawer'), sidebarClose: $('#sidebar-close'),
        keepPlacement: $('#keep-placement'), heatmapToggle: $('#show-heatmap'),
        hideMarkerIconsToggle: $('#hide-marker-icons'), hideCameraIconsToggle: $('#hide-camera-icons'),
        defaultLocationStatus: $('#default-location-status'), defaultLocationPick: $('#default-location-pick'),
        defaultLocationEditor: $('#default-location-editor'), defaultLocationCoordinates: $('#default-location-coordinates'),
        defaultLocationSave: $('#default-location-save'), defaultLocationCancel: $('#default-location-cancel'),
        searchInput: $('#search-input'), searchResults: $('#search-results'), searchClear: $('#search-clear'),
        settingsBtn: $('#settings-btn'), settingsModal: $('#settings-modal'), settingsClose: $('#settings-close'),
        settingsBody: $('#settings-body'),
        accountBtn: $('#account-btn'), accountBtnLabel: $('#account-btn-label'), logoutBtn: $('#logout-btn'),
      };

      function getInitialTheme() {
        try { const stored = localStorage.getItem(K.theme); if (stored === 'light' || stored === 'dark') return stored; } catch (_) {}
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }

      function applyTheme(theme) {
        state.theme = theme;
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.style.colorScheme = theme;
        try { localStorage.setItem(K.theme, theme); } catch (_) {}
        if (els.themeIcon) {
          const sun = els.themeIcon.querySelector('#theme-icon-sun');
          const moon = els.themeIcon.querySelector('#theme-icon-moon');
          if (sun && moon) {
            sun.classList.toggle('hidden', theme !== 'dark');
            moon.classList.toggle('hidden', theme === 'dark');
          }
        }
        if (map && tileLayer) {
          map.removeLayer(tileLayer);
          tileLayer = createMapStyleLayer(theme);
        }
      }
      function toggleTheme() { applyTheme(state.theme === 'dark' ? 'light' : 'dark'); }

      function createMapStyleLayer(theme) {
        const layer = L.maplibreGL({
          style: TILES[theme].url,
          attributionControl: { customAttribution: MAP_ATTRIBUTION },
        }).addTo(map);
        layer.getMaplibreMap().once('load', updateHeatmapLayer);
        return layer;
      }

      function showToast(type, message) {
        const colors = { success: 'bg-emerald-600 text-white', error: 'bg-red-600 text-white', info: 'bg-blue-600 text-white', warning: 'bg-amber-500 text-white' };
        const btn = document.createElement('button');
        btn.id = 'toast-' + ++toastIdCounter;
        btn.type = 'button';
        btn.className = 'pointer-events-auto max-w-md rounded-xl px-4 py-3 text-sm font-medium shadow-xl ' + colors[type];
        btn.style.animation = 'toast-in 0.25s ease-out';
        btn.textContent = message;
        btn.addEventListener('click', () => btn.remove());
        els.toasts.appendChild(btn);
        const all = els.toasts.querySelectorAll('button');
        if (all.length > 4) all[0].remove();
        setTimeout(() => { if (btn.parentNode) btn.remove(); }, 3800);
      }

      function createPoliceIcon(fresh, hasComment, vehicleType) {
        const vehicleBadge = Object.prototype.hasOwnProperty.call(VEHICLE_TYPE_EMOJI, vehicleType)
          ? '<span class="police-vehicle-badge" title="Vehículo: ' + VEHICLE_TYPE_LABELS[vehicleType] + '" aria-label="Vehículo: ' + VEHICLE_TYPE_LABELS[vehicleType] + '">' + VEHICLE_TYPE_EMOJI[vehicleType] + '</span>'
          : '';
        return L.divIcon({
          className: 'police-marker-icon',
          html: '<div class="police-pin' + (fresh ? ' police-pin--fresh' : '') + '"><img src="assets/icons/police-head.svg" alt="" class="police-head-icon">' +
            (hasComment ? '<span class="police-comment-badge" title="Este marcador tiene un comentario" aria-label="Este marcador tiene un comentario">💬</span>' : '') +
            vehicleBadge +
            '</div>',
          iconSize: [42,42], iconAnchor: [21,52], popupAnchor: [0,-50],
        });
      }

      function createCameraIcon() {
        return L.divIcon({
          className: 'camera-marker-icon',
          html: '<div class="camera-pin" aria-label="Cámara fija"><img src="assets/icons/camera-marker.svg" alt=""></div>',
          iconSize: [38, 38], iconAnchor: [19, 19], popupAnchor: [0, -19],
        });
      }

      function buildPopupContent(marker) {
        const now = Date.now(), remaining = marker.expiresAt - now;
        const distance = state.userPosition ? haversineMeters(state.userPosition, marker) : null;
        let html = '<div class="popup-card">';
        html += '<div class="popup-title"><span>🚓</span><span>Presencia policial reportada</span></div>';
        html += '<div class="popup-meta">📍 <span class="popup-relative" data-id="' + marker.id + '">' + formatRelative(marker.createdAt, now) + '</span> · ' + formatClock(marker.createdAt) + '</div>';
        html += '<div class="popup-countdown">⏳ Expira en <span data-id="' + marker.id + '">' + formatCountdown(remaining) + '</span></div>';
        if (distance !== null) html += '<div class="popup-distance"><span>📏</span><span>Distancia: ' + formatDistance(distance) + '</span></div>';
        html += '<div class="popup-meta">Ubicación: ' + (marker.source === 'gps' ? 'por GPS' : 'en el mapa');
        if (marker.accuracy !== undefined) html += ' · ± ' + Math.round(marker.accuracy) + ' m';
        html += '</div>';
        const commentText = marker.comment && typeof marker.comment.text === 'string' ? marker.comment.text : '';
        if (commentText) {
          const canDeleteComment = state.account && (marker.comment.userId === state.account.id || state.account.role === 'admin');
          html += '<div class="popup-comment"><strong>💬 Comentario</strong><p>' + escapeHtml(commentText) + '</p>' +
            (canDeleteComment ? '<button type="button" data-delete-comment="' + marker.id + '" class="popup-comment-delete-btn settings-icon-btn" title="Eliminar comentario"><img src="assets/icons/trash.svg" alt="" class="settings-inline-icon" /> Eliminar comentario</button>' : '') +
            '</div>';
        } else {
          html += '<form data-comment-form class="popup-comment-form">' +
            '<label for="comment-' + marker.id + '">Agregar un comentario</label>' +
            '<textarea id="comment-' + marker.id + '" name="comment" rows="2" maxlength="' + MAX_COMMENT_LENGTH + '" required placeholder="Agrega información breve…"></textarea>' +
            '<button type="submit" class="popup-comment-submit-btn">Guardar comentario</button>' +
            '</form>';
        }
        const vehicleTypeLabel = Object.prototype.hasOwnProperty.call(VEHICLE_TYPE_LABELS, marker.vehicleType)
          ? VEHICLE_TYPE_LABELS[marker.vehicleType]
          : '';
        const canSelectVehicle = marker.userId === state.userId &&
          now < marker.createdAt + VEHICLE_SELECTION_WINDOW_MS;
        if (canSelectVehicle) {
          html += '<div data-vehicle-selection data-id="' + marker.id + '" class="popup-vehicle-selection">' +
            '<span class="popup-vehicle-label">Tipo de vehículo (2 minutos)</span>' +
            '<div class="popup-vehicle-options" role="group" aria-label="Tipo de vehículo">' +
            '<button type="button" data-vehicle-type="car" class="popup-vehicle-option' +
            (marker.vehicleType === 'car' ? ' is-selected' : '') +
            '" aria-label="Automóvil" aria-pressed="' + (marker.vehicleType === 'car') + '">🚗</button>' +
            '<button type="button" data-vehicle-type="motorcycle" class="popup-vehicle-option' +
            (marker.vehicleType === 'motorcycle' ? ' is-selected' : '') +
            '" aria-label="Motocicleta" aria-pressed="' + (marker.vehicleType === 'motorcycle') + '">🏍️</button>' +
            '</div>' +
            '</div>';
        } else if (vehicleTypeLabel) {
          html += '<div class="popup-vehicle-type">' + VEHICLE_TYPE_EMOJI[marker.vehicleType] + ' <strong>' + vehicleTypeLabel + '</strong></div>';
        }
        html += '<button type="button" data-remove-marker="' + marker.id + '" class="popup-remove-btn">Reportar / quitar marcador</button>';
        html += '</div>';
        return html;
      }

      function buildCameraPopupContent(camera) {
        return '<div class="popup-card camera-popup">' +
          '<div class="popup-title"><img src="assets/icons/camera-marker.svg" alt="" class="camera-popup-icon"><span>Cámara fija</span></div>' +
          '<button type="button" data-remove-camera="' + camera.id + '" class="popup-remove-btn settings-icon-btn"><img src="assets/icons/trash.svg" alt="" class="settings-inline-icon" /> Eliminar cámara</button>' +
          '</div>';
      }

      function addMarkerToMap(marker) {
        if (markerLayers.has(marker.id)) return;
        const fresh = Date.now() - marker.createdAt < FRESH_MARKER_MS;
        const hasComment = Boolean(marker.comment && typeof marker.comment.text === 'string' && marker.comment.text.trim());
        const layer = L.marker([marker.lat, marker.lng], { icon: createPoliceIcon(fresh, hasComment, marker.vehicleType) });
        setMarkerLayerVisible(layer, !state.markerIconsHidden);
        layer.bindPopup(buildPopupContent(marker), { maxWidth: 280 });
        layer.on('popupopen', () => {
          const popupEl = layer.getPopup().getElement();
          if (!popupEl || popupEl.dataset.wired === '1') return;
          popupEl.dataset.wired = '1';
          popupEl.addEventListener('click', (e) => {
            const removeBtn = e.target.closest('[data-remove-marker]');
            if (removeBtn) {
              e.stopPropagation();
              const id = removeBtn.getAttribute('data-remove-marker');
              if (id) removeMarker(id);
              return;
            }
            const deleteCommentBtn = e.target.closest('[data-delete-comment]');
            if (deleteCommentBtn) {
              e.stopPropagation();
              const id = deleteCommentBtn.getAttribute('data-delete-comment');
              if (id) deleteMarkerComment(id);
              return;
            }
            const vehicleBtn = e.target.closest('[data-vehicle-type]');
            if (vehicleBtn) {
              e.stopPropagation();
              const section = vehicleBtn.closest('[data-vehicle-selection]');
              if (section) saveMarkerVehicleType(marker.id, vehicleBtn.getAttribute('data-vehicle-type'), section);
            }
          });
          popupEl.addEventListener('submit', (e) => {
            const form = e.target.closest('[data-comment-form]');
            if (!form) return;
            e.preventDefault();
            e.stopPropagation();
            addMarkerComment(marker.id, form);
          });
          popupEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.repeat) return;
            if (!e.target.closest) return;
            const form = e.target.closest('[data-comment-form]');
            const input = form && form.querySelector('textarea[name="comment"]');
            if (!input || e.target !== input) return;
            e.preventDefault();
            e.stopPropagation();
            addMarkerComment(marker.id, form);
          });
        });
        markerLayers.set(marker.id, layer);
      }
      function updateMarkerIconsVisibility() {
        markerLayers.forEach((layer) => setMarkerLayerVisible(layer, !state.markerIconsHidden));
        cameraLayers.forEach((layer) => setMarkerLayerVisible(layer, !state.markerIconsHidden && !state.cameraIconsHidden));
      }
      function setMarkerLayerVisible(layer, visible) {
        if (!map.hasLayer(layer)) layer.addTo(map);
        if (!visible && layer.isPopupOpen()) layer.closePopup();
        const element = layer.getElement();
        if (element) element.style.display = visible ? '' : 'none';
      }
      function removeMarkerFromMap(id) {
        const layer = markerLayers.get(id);
        if (layer) {
          if (layer.isPopupOpen()) layer.closePopup();
          map.removeLayer(layer);
          markerLayers.delete(id);
        }
      }
      function addCameraToMap(camera) {
        if (cameraLayers.has(camera.id)) return;
        const layer = L.marker([camera.lat, camera.lng], {
          icon: createCameraIcon(),
          title: 'Cámara fija',
        });
        setMarkerLayerVisible(layer, !state.markerIconsHidden && !state.cameraIconsHidden);
        layer.bindPopup(buildCameraPopupContent(camera), { maxWidth: 240 });
        layer.on('popupopen', () => {
          const popupEl = layer.getPopup().getElement();
          if (!popupEl) return;
          popupEl.querySelectorAll('[data-remove-camera]').forEach((button) => {
            button.addEventListener('click', (event) => {
              event.stopPropagation();
              const id = button.getAttribute('data-remove-camera');
              if (id) removeCamera(id);
            });
          });
        });
        cameraLayers.set(camera.id, layer);
      }
      function removeCameraFromMap(id) {
        const layer = cameraLayers.get(id);
        if (!layer) return;
        if (layer.isPopupOpen()) layer.closePopup();
        map.removeLayer(layer);
        cameraLayers.delete(id);
      }
      function applySharedCameraMarkers(cameras) {
        const valid = Array.isArray(cameras) ? cameras.filter(isValidCameraMarker) : [];
        const ids = new Set(valid.map((camera) => camera.id));
        if (map) {
          for (const id of cameraLayers.keys()) {
            if (!ids.has(id)) removeCameraFromMap(id);
          }
        }
        state.cameraMarkers = valid;
        if (map) valid.forEach(addCameraToMap);
      }
      function refreshMarkerOnMap(marker) {
        const layer = markerLayers.get(marker.id);
        if (!layer) { addMarkerToMap(marker); return; }
        const popupOpen = layer.isPopupOpen();
        if (popupOpen) layer.closePopup();
        const fresh = Date.now() - marker.createdAt < FRESH_MARKER_MS;
        const hasComment = Boolean(marker.comment && typeof marker.comment.text === 'string' && marker.comment.text.trim());
        layer.setIcon(createPoliceIcon(fresh, hasComment, marker.vehicleType));
        setMarkerLayerVisible(layer, !state.markerIconsHidden);
        layer.setPopupContent(buildPopupContent(marker));
        if (popupOpen && !state.markerIconsHidden) layer.openPopup();
      }

      async function placeMarker(input) {
        if (!requireAccount()) return { ok: false, reason: 'unauthorized' };
        if (state.serverBacked && !state.serverOnline) {
          showToast('error', '❌ Sin conexión con el servidor de pruebas. No se guardó el aviso.');
          return { ok: false, reason: 'server-offline' };
        }
        if (state.submittingMarker) return { ok: false, reason: 'submitting' };
        const now = Date.now();
        recordLocalHeatmapHistory(state.markers, now);
        const sinceLast = now - state.lastPlacedAt;
        if (sinceLast < COOLDOWN_MS) {
          const waitSeconds = Math.ceil((COOLDOWN_MS - sinceLast) / 1000);
          showToast('info', '⏳ Espera ' + waitSeconds + ' segundos más');
          return { ok: false, reason: 'cooldown', waitSeconds };
        }
        let active = state.markers.filter((m) => m.expiresAt > now);
        if (active.some((m) => haversineMeters(m, input) <= DUPLICATE_RADIUS_M)) {
          showToast('warning', '⚠️ Ya hay un marcador en esta ubicación');
          return { ok: false, reason: 'duplicate' };
        }
        const own = active.filter((m) => m.userId === state.userId);
        if (own.length >= MAX_ACTIVE_MARKERS) {
          const oldest = own.slice().sort((a,b) => a.createdAt - b.createdAt)[0];
          if (!state.serverBacked) {
            active = active.filter((m) => m.id !== oldest.id);
            removeMarkerFromMap(oldest.id);
            showToast('info', 'ℹ️ Se quitó tu marcador más antiguo (máximo: 10 activos)');
          }
        }
        const marker = { id: uuid(), lat: input.lat, lng: input.lng, createdAt: now, expiresAt: now + MARKER_LIFETIME_MS, accuracy: input.accuracy, source: input.source, userId: state.userId };
        if (state.serverBacked) {
          state.submittingMarker = true;
          updateCooldownUI();
          try {
            const response = await requestServer('/api/markers', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(marker),
            });
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
            if (response.replacedOldest) showToast('info', 'ℹ️ Se quitó tu marcador más antiguo (máximo: 10 activos)');
            state.lastPlacedAt = now; saveLastPlacedAt(now); updateCooldownUI();
            showToast('success', input.source === 'gps' ? '✅ Aviso agregado en tu ubicación' : '✅ Aviso agregado');
            if (!state.keepPlacementMode) setPlacementMode(false);
            return { ok: true, marker };
          } catch (error) {
            if (error.status === 409 && error.code === 'duplicate_marker') {
              await refreshSharedMarkers(false);
              showToast('warning', '⚠️ Ya hay un marcador en esta ubicación');
              return { ok: false, reason: 'duplicate' };
            }
            if (error.status) {
              showToast('error', '❌ El servidor de pruebas rechazó el aviso');
              return { ok: false, reason: 'server-rejected' };
            }
            console.error('No se pudo sincronizar el aviso:', error);
            state.serverOnline = false;
            showToast('error', '❌ Se perdió la conexión con el servidor. No se guardó el aviso.');
            return { ok: false, reason: 'server-offline' };
          } finally {
            state.submittingMarker = false;
            updateCooldownUI();
          }
        }
        state.markers = active.concat([marker]);
        saveMarkers(state.markers);
        addMarkerToMap(marker);
        updateMarkerCount(); updateEmptyState();
        state.lastPlacedAt = now; saveLastPlacedAt(now); updateCooldownUI();
        showToast('success', input.source === 'gps' ? '✅ Aviso agregado en tu ubicación' : '✅ Aviso agregado');
        if (!state.keepPlacementMode) setPlacementMode(false);
        return { ok: true, marker };
      }

      async function placeCamera(latlng) {
        if (!requireAccount()) return;
        if (state.serverBacked && !state.serverOnline) {
          showToast('error', '❌ Sin conexión con el servidor de pruebas. No se guardó la cámara.');
          return;
        }
        if (state.submittingCamera) return;
        const camera = {
          id: uuid(),
          lat: latlng.lat,
          lng: latlng.lng,
          createdAt: Date.now(),
          userId: state.userId,
        };
        if (state.serverBacked) {
          state.submittingCamera = true;
          updateCooldownUI();
          try {
            const response = await requestServer('/api/cameras', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(camera),
            });
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
            showToast('success', '✅ Cámara agregada');
            if (!state.keepPlacementMode) setPlacementMode(null);
          } catch (error) {
            if (error.status === 409) {
              showToast('warning', 'Ya existe una cámara con este identificador');
            } else if (error.status) {
              showToast('error', '❌ El servidor de pruebas rechazó la cámara');
            } else {
              console.error('No se pudo sincronizar la cámara:', error);
              state.serverOnline = false;
              showToast('error', '❌ Se perdió la conexión con el servidor. No se guardó la cámara.');
            }
          } finally {
            state.submittingCamera = false;
            updateCooldownUI();
          }
          return;
        }
        state.cameraMarkers.push(camera);
        saveCameraMarkers(state.cameraMarkers);
        addCameraToMap(camera);
        showToast('success', '✅ Cámara agregada');
        if (!state.keepPlacementMode) setPlacementMode(null);
      }

      async function deleteMarkerComment(id) {
        if (!requireAccount()) return;
        if (!window.confirm('¿Eliminar este comentario?')) return;
        if (!state.serverBacked) return;
        try {
          const response = await requestServer('/api/markers/' + encodeURIComponent(id) + '/comment', { method: 'DELETE' });
          applySharedSnapshot(response);
          showToast('success', '🗑️ Comentario eliminado');
        } catch (error) {
          if (error.status === 403) showToast('error', '❌ Solo el autor o un administrador pueden eliminar el comentario');
          else showToast('error', '❌ No se pudo eliminar el comentario');
        }
      }

      async function removeMarker(id) {
        if (!requireAccount()) return;
        if (!window.confirm('¿Estás seguro de que quieres eliminar este marcador?')) return;
        if (state.serverBacked) {
          try {
            const response = await requestServer('/api/markers/' + encodeURIComponent(id), { method: 'DELETE' });
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
            updateCooldownUI();
            showToast('success', '🗑️ Marcador quitado');
          } catch (error) {
            if (error.status) {
              showToast('error', '❌ No se pudo quitar el marcador');
            } else {
              console.error('No se pudo sincronizar el marcador:', error);
              state.serverOnline = false;
              showToast('error', '❌ Se perdió la conexión con el servidor. No se quitó el marcador.');
              updateCooldownUI();
            }
          }
          return;
        }
        recordLocalHeatmapHistory(state.markers);
        const before = state.markers.length;
        state.markers = state.markers.filter((m) => m.id !== id);
        if (state.markers.length !== before) {
          saveMarkers(state.markers); removeMarkerFromMap(id);
          updateMarkerCount(); updateEmptyState();
          showToast('success', '🗑️ Marcador quitado');
        }
      }

      async function removeCamera(id) {
        if (!requireAccount()) return;
        if (!window.confirm('¿Estás seguro de que quieres eliminar esta cámara fija?')) return;
        if (state.serverBacked) {
          try {
            const response = await requestServer('/api/cameras/' + encodeURIComponent(id), { method: 'DELETE' });
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
            updateCooldownUI();
            showToast('success', '🗑️ Cámara eliminada');
          } catch (error) {
            if (error.status) {
              showToast('error', '❌ No se pudo eliminar la cámara');
            } else {
              console.error('No se pudo sincronizar la cámara:', error);
              state.serverOnline = false;
              showToast('error', '❌ Se perdió la conexión con el servidor. No se eliminó la cámara.');
              updateCooldownUI();
            }
          }
          return;
        }
        const before = state.cameraMarkers.length;
        state.cameraMarkers = state.cameraMarkers.filter((camera) => camera.id !== id);
        if (state.cameraMarkers.length !== before) {
          saveCameraMarkers(state.cameraMarkers);
          removeCameraFromMap(id);
          showToast('success', '🗑️ Cámara eliminada');
        }
      }

      async function addMarkerComment(id, form) {
        if (!requireAccount()) return;
        const input = form.querySelector('textarea[name="comment"]');
        const button = form.querySelector('button[type="submit"]');
        const text = input ? input.value.trim() : '';
        if (!text || text.length > MAX_COMMENT_LENGTH) {
          showToast('warning', 'Escribe un comentario de hasta 280 caracteres');
          return;
        }
        if (state.serverBacked && !state.serverOnline) {
          showToast('error', '❌ Sin conexión con el servidor de pruebas. No se guardó el comentario.');
          return;
        }
        if (button) button.disabled = true;
        try {
          if (state.serverBacked) {
            const response = await requestServer('/api/markers/' + encodeURIComponent(id) + '/comment', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text }),
            });
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
          } else {
            const marker = state.markers.find((item) => item.id === id);
            if (!marker) {
              showToast('warning', 'El marcador ya no está disponible');
              return;
            }
            if (marker.comment) {
              showToast('warning', 'Este marcador ya tiene un comentario');
              return;
            }
            marker.comment = { text, createdAt: Date.now() };
            saveMarkers(state.markers);
            refreshMarkerOnMap(marker);
          }
          const updatedLayer = markerLayers.get(id);
          if (updatedLayer) updatedLayer.openPopup();
          showToast('success', '✅ Comentario guardado');
        } catch (error) {
          if (error.status === 409) {
            showToast('warning', 'Este marcador ya tiene un comentario');
          } else if (error.status === 404) {
            showToast('warning', 'El marcador ya no está disponible');
          } else if (error.status) {
            showToast('error', '❌ No se pudo guardar el comentario');
          } else {
            console.error('No se pudo sincronizar el comentario:', error);
            state.serverOnline = false;
            showToast('error', '❌ Se perdió la conexión con el servidor. No se guardó el comentario.');
          }
        } finally {
          if (button && button.isConnected) button.disabled = false;
          updateCooldownUI();
        }
      }

      async function saveMarkerVehicleType(id, vehicleType, section) {
        if (!requireAccount()) return;
        const marker = state.markers.find((item) => item.id === id);
        if (!Object.prototype.hasOwnProperty.call(VEHICLE_TYPE_LABELS, vehicleType)) {
          showToast('warning', 'Elige un automóvil o una motocicleta');
          return;
        }
        if (!marker || marker.userId !== state.userId) {
          showToast('warning', 'Solo quien creó el marcador puede elegir el vehículo');
          return;
        }
        if (Date.now() >= marker.createdAt + VEHICLE_SELECTION_WINDOW_MS) {
          refreshMarkerOnMap(marker);
          showToast('warning', 'El tiempo para elegir el vehículo terminó');
          return;
        }
        if (section.dataset.saving === 'true') return;
        if (state.serverBacked && !state.serverOnline) {
          showToast('error', '❌ Sin conexión con el servidor de pruebas. No se guardó el vehículo.');
          return;
        }
        section.dataset.saving = 'true';
        section.querySelectorAll('[data-vehicle-type]').forEach((button) => { button.disabled = true; });
        try {
          if (state.serverBacked) {
            const response = await requestServer('/api/markers/' + encodeURIComponent(id) + '/vehicle', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
               body: JSON.stringify({ vehicleType }),
            });
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
          } else {
            marker.vehicleType = vehicleType;
            saveMarkers(state.markers);
            refreshMarkerOnMap(marker);
          }
            const updatedLayer = markerLayers.get(id);
            if (updatedLayer) updatedLayer.openPopup();
          } catch (error) {
          if (error.status === 403) {
            showToast('warning', 'Solo quien creó el marcador puede elegir el vehículo');
          } else if (error.status === 404) {
            showToast('warning', 'El marcador ya no está disponible');
          } else if (error.status === 409) {
            showToast('warning', 'El tiempo para elegir el vehículo terminó');
          } else if (error.status === 405) {
            showToast('error', '❌ El servidor debe actualizarse para guardar el vehículo.');
          } else if (error.status) {
            showToast('error', '❌ No se pudo guardar el vehículo');
          } else {
            console.error('No se pudo sincronizar el tipo de vehículo:', error);
            state.serverOnline = false;
            showToast('error', '❌ Se perdió la conexión con el servidor. No se guardó el vehículo.');
          }
        } finally {
          if (section.isConnected) {
            delete section.dataset.saving;
            section.querySelectorAll('[data-vehicle-type]').forEach((button) => { button.disabled = false; });
          }
        }
      }

      function updateMarkerCount() {
        if (!state.serverBacked) recordLocalHeatmapHistory(state.markers);
        const count = state.markers.length;
        els.markerCount.textContent = count + ' activos';
        updateHeatmapLayer();
      }

      function updateHeatmapLayer() {
        if (!tileLayer) return;
        const glMap = tileLayer.getMaplibreMap();
        if (!glMap || !glMap.isStyleLoaded()) {
          if (glMap) glMap.once('load', updateHeatmapLayer);
          return;
        }
        if (!state.heatmapEnabled) {
          if (glMap.getLayer(HEATMAP_LAYER_ID)) glMap.removeLayer(HEATMAP_LAYER_ID);
          if (glMap.getSource(HEATMAP_SOURCE_ID)) glMap.removeSource(HEATMAP_SOURCE_ID);
          return;
        }
        const features = state.heatmapHistory
          .filter((point) => isValidHeatmapPoint(point) && point.recordedAt > Date.now() - HEATMAP_RETENTION_MS)
          .map((point) => ({
            type: 'Feature',
            properties: { weight: 0.5 },
            geometry: { type: 'Point', coordinates: [point.lng, point.lat] },
          }));
        const data = { type: 'FeatureCollection', features };
        const source = glMap.getSource(HEATMAP_SOURCE_ID);
        if (source) {
          source.setData(data);
          return;
        }
        glMap.addSource(HEATMAP_SOURCE_ID, { type: 'geojson', data });
        const firstSymbolLayer = glMap.getStyle().layers.find((layer) => layer.type === 'symbol');
        glMap.addLayer({
          id: HEATMAP_LAYER_ID,
          type: 'heatmap',
          source: HEATMAP_SOURCE_ID,
          paint: {
            'heatmap-weight': ['get', 'weight'],
            'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 0, 0.65, 9, 1.15],
            'heatmap-radius': [
              'interpolate', ['linear'], ['zoom'],
              0, 8,
              9, 24,
              13, 36,
              15, 64,
              17, 128,
              19, 220,
            ],
            'heatmap-opacity': 1,
            'heatmap-color': [
              'interpolate', ['linear'], ['heatmap-density'],
              0, 'rgba(46,156,214,0)',
              0.12, 'rgba(46,156,214,0.2)',
              0.25, 'rgba(39,194,208,0.2)',
              0.4, 'rgba(71,201,149,0.28)',
              0.55, 'rgba(215,223,88,0.4)',
              0.68, 'rgba(255,192,74,0.52)',
              0.82, 'rgba(247,164,68,0.68)',
              1, 'rgba(243,156,69,0.84)',
            ],
          },
        }, firstSymbolLayer && firstSymbolLayer.id);
      }

      function updateEmptyState() {
        const isEmpty = state.markers.length === 0;
        if (!isEmpty) state.emptyStateDismissed = false;
        els.emptyState.classList.toggle('hidden', !isEmpty || state.emptyStateDismissed);
      }

      function setPlacementMode(active) {
        const mode = active === true ? 'police' : active === false ? null : active;
        if (mode && state.defaultLocationPicking) cancelDefaultLocationPicking();
        state.placementMode = mode;
        if (map) map.getContainer().classList.toggle('placement-active', Boolean(mode));
        els.placeBtn.classList.toggle('placement-active-btn', mode === 'police');
        els.cameraBtn.classList.toggle('placement-active-btn', mode === 'camera');
        els.placeBtn.setAttribute('aria-pressed', String(mode === 'police'));
        els.cameraBtn.setAttribute('aria-pressed', String(mode === 'camera'));
        if (mode) {
          els.placementBanner.classList.remove('hidden');
          els.placementBanner.classList.add('flex');
          els.placementMessage.textContent = mode === 'camera'
            ? '👆 Toca el mapa para marcar una cámara fija'
            : '👆 Toca el mapa para marcar la ubicación de la policía';
        } else {
          els.placementBanner.classList.add('hidden');
          els.placementBanner.classList.remove('flex');
        }
        updateCooldownUI();
      }
      function togglePlacement() { setPlacementMode(state.placementMode === 'police' ? null : 'police'); }
      function toggleCameraPlacement() { setPlacementMode(state.placementMode === 'camera' ? null : 'camera'); }

      function formatCoordinates(location) {
        return location.lat.toFixed(5) + ', ' + location.lng.toFixed(5);
      }
      function updateDefaultLocationUI() {
        const picking = state.defaultLocationPicking;
        els.defaultLocationPick.textContent = picking
          ? 'Cancelar selección'
          : state.defaultLocation ? 'Cambiar ubicación' : '📍 Elegir en el mapa';
        els.defaultLocationPick.setAttribute('aria-pressed', String(picking));
        if (picking) {
          els.defaultLocationStatus.textContent = 'Toca el mapa para colocar el pin. Después podrás arrastrarlo para ajustar.';
        } else if (state.defaultLocationDraft) {
          els.defaultLocationStatus.textContent = 'Ubicación seleccionada. Puedes arrastrar el pin para ajustar.';
        } else if (state.defaultLocation) {
          els.defaultLocationStatus.textContent = 'Guardada: ' + formatCoordinates(state.defaultLocation);
        } else {
          els.defaultLocationStatus.textContent = 'Sin configurar. El mapa usará tu ubicación del dispositivo si está disponible.';
        }
        els.defaultLocationCoordinates.textContent = state.defaultLocationDraft
          ? formatCoordinates(state.defaultLocationDraft)
          : '';
        els.defaultLocationEditor.classList.toggle('hidden', !state.defaultLocationDraft);
      }
      function startDefaultLocationPicking() {
        if (state.placementMode) setPlacementMode(null);
        if (defaultLocationMarker) {
          map.removeLayer(defaultLocationMarker);
          defaultLocationMarker = null;
        }
        state.defaultLocationDraft = null;
        state.defaultLocationPicking = true;
        map.getContainer().classList.add('default-location-picking');
        els.placementMessage.textContent = '👆 Toca el mapa para colocar el pin de ubicación predeterminada';
        els.placementBanner.classList.remove('hidden');
        els.placementBanner.classList.add('flex');
        updateDefaultLocationUI();
        setSidebarOpen(false);
      }
      function cancelDefaultLocationPicking() {
        state.defaultLocationPicking = false;
        map.getContainer().classList.remove('default-location-picking');
        if (defaultLocationMarker) {
          map.removeLayer(defaultLocationMarker);
          defaultLocationMarker = null;
        }
        state.defaultLocationDraft = null;
        if (!state.placementMode) {
          els.placementBanner.classList.add('hidden');
          els.placementBanner.classList.remove('flex');
        }
        updateDefaultLocationUI();
      }
      function placeDefaultLocationPin(latlng) {
        const location = { lat: latlng.lat, lng: latlng.lng };
        if (!isValidDefaultLocation(location)) {
          showToast('error', '❌ La ubicación seleccionada no es válida');
          return;
        }
        state.defaultLocationDraft = location;
        defaultLocationMarker = L.marker([location.lat, location.lng], {
          icon: L.divIcon({
            className: 'default-location-marker-icon',
            html: '<span class="default-location-pin" aria-hidden="true"></span>',
            iconSize: [30, 36],
            iconAnchor: [15, 33],
          }),
          title: 'Ubicación predeterminada',
          draggable: true,
          autoPan: true,
        }).addTo(map);
        defaultLocationMarker.on('dragend', () => {
          const position = defaultLocationMarker.getLatLng();
          state.defaultLocationDraft = { lat: position.lat, lng: position.lng };
          updateDefaultLocationUI();
        });
        state.defaultLocationPicking = false;
        map.getContainer().classList.remove('default-location-picking');
        if (!state.placementMode) {
          els.placementBanner.classList.add('hidden');
          els.placementBanner.classList.remove('flex');
        }
        updateDefaultLocationUI();
        setSidebarOpen(true);
      }
      function saveDefaultLocationDraft() {
        const location = state.defaultLocationDraft;
        if (!isValidDefaultLocation(location)) {
          showToast('error', '❌ Selecciona una ubicación válida en el mapa');
          return;
        }
        state.defaultLocation = { lat: location.lat, lng: location.lng };
        writeJSON(K.defaultLocation, state.defaultLocation);
        if (defaultLocationMarker) {
          map.removeLayer(defaultLocationMarker);
          defaultLocationMarker = null;
        }
        state.defaultLocationDraft = null;
        updateDefaultLocationUI();
        map.flyTo([state.defaultLocation.lat, state.defaultLocation.lng], Math.max(map.getZoom(), DEFAULT_ZOOM), { duration: 0.8 });
        showToast('success', '✅ Ubicación predeterminada guardada');
      }
      function cancelDefaultLocationDraft() {
        if (defaultLocationMarker) {
          map.removeLayer(defaultLocationMarker);
          defaultLocationMarker = null;
        }
        state.defaultLocationDraft = null;
        updateDefaultLocationUI();
      }

      function updateCooldownUI() {
        const now = Date.now(), cooldownMs = Math.max(0, COOLDOWN_MS - (now - state.lastPlacedAt));
        const onCooldown = cooldownMs > 0, cooldownSeconds = Math.ceil(cooldownMs/1000);
        const cooldownLabel = 'Disponible en 0:' + String(cooldownSeconds).padStart(2,'0');
        if (state.placementMode === 'police') { els.placeBtn.disabled = false; els.placeBtnLabel.textContent = 'Toca el mapa… (cancelar)'; }
        else if (state.submittingMarker) { els.placeBtn.disabled = true; els.placeBtnLabel.textContent = 'Guardando…'; }
        else if (state.serverBacked && !state.serverOnline) { els.placeBtn.disabled = true; els.placeBtnLabel.textContent = 'Servidor no disponible'; }
        else if (onCooldown) { els.placeBtn.disabled = true; els.placeBtnLabel.textContent = cooldownLabel; }
        else { els.placeBtn.disabled = false; els.placeBtnLabel.textContent = 'Marcar ubicación'; }
        const cameraModeActive = state.placementMode === 'camera';
        els.cameraBtn.classList.toggle('hidden', state.markerIconsHidden || state.cameraIconsHidden);
        els.cameraBtn.disabled = state.submittingCamera || (!cameraModeActive && state.serverBacked && !state.serverOnline);
        els.cameraIcon.classList.toggle('camera-icon-active', cameraModeActive);
        els.cameraBtn.setAttribute('aria-label', cameraModeActive ? 'Cancelar marcado de cámara' : 'Marcar cámara fija');
        els.cameraBtn.title = cameraModeActive ? 'Cancelar marcado de cámara' : 'Marcar cámara fija';
        if (state.locating) {
          els.gpsIcon.innerHTML = '<span class="spinner inline-block h-4 w-4 rounded-full border-2 border-current border-t-transparent"></span>';
          els.gpsBtnLabel.textContent = 'Buscando ubicación…'; els.gpsBtn.disabled = true;
        } else if (state.serverBacked && !state.serverOnline) {
          els.gpsIcon.innerHTML = '<img src="assets/icons/gps.svg" alt="" />'; els.gpsBtnLabel.textContent = 'Servidor no disponible'; els.gpsBtn.disabled = true;
        } else if (state.submittingMarker) {
          els.gpsIcon.innerHTML = '<img src="assets/icons/gps.svg" alt="" />'; els.gpsBtnLabel.textContent = 'Guardando…'; els.gpsBtn.disabled = true;
        } else if (onCooldown) { els.gpsIcon.innerHTML = '<img src="assets/icons/gps.svg" alt="" />'; els.gpsBtnLabel.textContent = cooldownLabel; els.gpsBtn.disabled = true; }
        else { els.gpsIcon.innerHTML = '<img src="assets/icons/gps.svg" alt="" />'; els.gpsBtnLabel.textContent = 'Mi ubicación'; els.gpsBtn.disabled = false; }
      }

      function locate() {
        return new Promise((resolve) => {
          if (!('geolocation' in navigator)) { resolve(null); return; }
          navigator.geolocation.getCurrentPosition(
            (pos) => { const next = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }; state.userPosition = next; updateUserLocationLayer(); resolve(next); },
            (err) => { console.warn('Geolocation error:', err.message); resolve(null); },
            { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 }
          );
        });
      }

      function updateUserLocationLayer() {
        if (!map) return;
        if (userLayerGroup) { map.removeLayer(userLayerGroup); userLayerGroup = null; }
        const pos = state.userPosition; if (!pos) return;
        userLayerGroup = L.layerGroup().addTo(map);
        L.circle([pos.lat, pos.lng], { radius: pos.accuracy, color: '#2563EB', weight: 1, fillColor: '#3B82F6', fillOpacity: 0.12, interactive: false }).addTo(userLayerGroup);
        L.circleMarker([pos.lat, pos.lng], { radius: 8, color: '#ffffff', weight: 3, fillColor: '#2563EB', fillOpacity: 1 }).bindTooltip('Estás aquí', { direction: 'top', offset: [0,-8] }).addTo(userLayerGroup);
      }

      /* ============================================================ */
      /* Búsqueda mediante Photon API (sin clave, compatible con CORS) */
      /* ============================================================ */
      function clearSearchMarker() {
        if (searchResultLayer) { map.removeLayer(searchResultLayer); searchResultLayer = null; }
      }

      function showSearchMarker(lat, lng) {
        clearSearchMarker();
        const icon = L.divIcon({ className: 'search-pin-icon', html: '<div class="search-pin"></div>', iconSize: [22,22], iconAnchor: [11,11] });
        searchResultLayer = L.marker([lat, lng], { icon, interactive: false }).addTo(map);
      }

      function hideSearchDropdown() {
        els.searchResults.classList.add('hidden');
        els.searchResults.innerHTML = '';
        searchActiveIndex = -1;
        searchResults = [];
      }

      function renderSearchResults(results) {
        searchResults = results;
        searchActiveIndex = -1;
        if (results.length === 0) {
          els.searchResults.innerHTML = '<div class="search-empty">No se encontraron lugares</div>';
          els.searchResults.classList.remove('hidden');
          return;
        }
        els.searchResults.innerHTML = '';
        results.forEach((r, i) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'search-result-item';
          btn.dataset.index = String(i);
          const label = r.label || (r.name + (r.city ? ', ' + r.city : ''));
          const parts = [r.city, r.country].filter(Boolean);
          btn.innerHTML = '<div class="search-result-name">' + escapeHtml(label) + '</div>' +
            (parts.length ? '<div class="search-result-meta">' + escapeHtml(parts.join(' · ')) + '</div>' : '');
          btn.addEventListener('click', () => selectSearchResult(i));
          els.searchResults.appendChild(btn);
        });
        els.searchResults.classList.remove('hidden');
      }

      function escapeHtml(str) {
        return String(str).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
      }

      function selectSearchResult(index) {
        const r = searchResults[index];
        if (!r) return;
        const lat = r.geometry ? r.geometry.coordinates[1] : r.lat;
        const lng = r.geometry ? r.geometry.coordinates[0] : r.lng;
        if (typeof lat !== 'number' || typeof lng !== 'number') return;
        map.flyTo([lat, lng], Math.max(map.getZoom(), 16), { duration: 0.9 });
        showSearchMarker(lat, lng);
        hideSearchDropdown();
        els.searchInput.value = r.label || r.name || '';
        els.searchClear.classList.remove('hidden');
        els.searchInput.blur();
      }

      function updateSearchClear() {
        const has = els.searchInput.value.length > 0;
        els.searchClear.classList.toggle('hidden', !has);
      }

      async function performSearch(query) {
        if (searchAbortController) searchAbortController.abort();
        searchAbortController = new AbortController();
        const signal = searchAbortController.signal;
        try {
          const params = new URLSearchParams({ q: query, limit: '6' });
          let data;
          if (state.serverBacked) {
            data = await requestServer('/api/search?' + params.toString(), { signal });
          } else {
            const res = await fetch('https://photon.komoot.io/api/?' + params.toString(), { signal });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            data = await res.json();
          }
          const results = Array.isArray(data.features) ? data.features.map((feature) => {
            const properties = feature.properties || {};
            const label = properties.name || properties.street || properties.locality ||
              properties.city || properties.county || properties.state || properties.country || 'Lugar desconocido';
            const city = properties.city || properties.locality || properties.county || properties.state || '';
            return {
              label,
              city: city === label ? '' : city,
              country: properties.country || '',
              geometry: feature.geometry,
            };
          }) : [];
          renderSearchResults(results);
        } catch (err) {
          if (err.name === 'AbortError') return;
          els.searchResults.innerHTML = '<div class="search-empty">No se pudo realizar la búsqueda</div>';
          els.searchResults.classList.remove('hidden');
        }
      }

      function onSearchInput() {
        updateSearchClear();
        const q = els.searchInput.value.trim();
        if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
        if (q.length < 3) { hideSearchDropdown(); return; }
        searchDebounceTimer = setTimeout(() => performSearch(q), 350);
      }

      function onSearchKeydown(e) {
        if (els.searchResults.classList.contains('hidden') || searchResults.length === 0) {
          if (e.key === 'Escape') { els.searchInput.blur(); hideSearchDropdown(); }
          return;
        }
        const items = els.searchResults.querySelectorAll('.search-result-item');
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          searchActiveIndex = (searchActiveIndex + 1) % items.length;
          items.forEach((el, i) => el.style.backgroundColor = i === searchActiveIndex ? '' : '');
          // Resalta visualmente la sugerencia seleccionada.
          items.forEach((el, i) => el.classList.toggle('bg-blue-50', i === searchActiveIndex));
          items[searchActiveIndex]?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          searchActiveIndex = (searchActiveIndex - 1 + items.length) % items.length;
          items.forEach((el, i) => el.classList.toggle('bg-blue-50', i === searchActiveIndex));
          items[searchActiveIndex]?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (searchActiveIndex >= 0) selectSearchResult(searchActiveIndex);
          else if (searchResults.length > 0) selectSearchResult(0);
        } else if (e.key === 'Escape') {
          hideSearchDropdown();
        }
      }

      /* ============================================================ */
      /* Map                                                          */
      /* ============================================================ */
      function setupMap() {
        map = L.map('map', {
          center: state.defaultLocation ? [state.defaultLocation.lat, state.defaultLocation.lng] : DEFAULT_CENTER,
          zoom: DEFAULT_ZOOM, minZoom: 3, maxZoom: 19,
          zoomControl: false, worldCopyJump: true,
        });
        tileLayer = createMapStyleLayer(state.theme);
        L.control.zoom({ position: 'bottomright' }).addTo(map);

        map.on('click', (e) => {
          if (state.defaultLocationPicking) {
            placeDefaultLocationPin(e.latlng);
            return;
          }
          if (!state.placementMode) return;
          if (state.placementMode === 'camera') placeCamera(e.latlng);
          else placeMarker({ lat: e.latlng.lat, lng: e.latlng.lng, source: 'map-click' });
        });

        map.on('contextmenu', (e) => {
          if (state.defaultLocationPicking) return;
          if (e.originalEvent && e.originalEvent.preventDefault) e.originalEvent.preventDefault();
          const latlng = e.latlng;
          L.popup().setLatLng(latlng).setContent('<button type="button" id="ctx-place-btn" style="background:#2563eb;color:#fff;padding:8px 12px;border:0;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer">🚓 Reportar presencia policial aquí</button>').openOn(map);
          Promise.resolve().then(() => {
            const btn = document.getElementById('ctx-place-btn');
            if (btn) btn.addEventListener('click', () => { placeMarker({ lat: latlng.lat, lng: latlng.lng, source: 'map-click' }); map.closePopup(); });
          });
        });

        state.markers.forEach(addMarkerToMap);
        state.cameraMarkers.forEach(addCameraToMap);
        updateUserLocationLayer();
      }

      function tick() {
        const now = Date.now();
        if (!state.serverBacked && recordLocalHeatmapHistory(state.markers, now)) updateHeatmapLayer();
        const expired = state.markers.filter((m) => m.expiresAt <= now);
        if (expired.length > 0) {
          state.markers = state.markers.filter((m) => m.expiresAt > now);
          if (!state.serverBacked) saveMarkers(state.markers);
          expired.forEach((m) => removeMarkerFromMap(m.id));
          updateMarkerCount(); updateEmptyState();
        }
        document.querySelectorAll('.popup-countdown [data-id]').forEach((el) => {
          const id = el.getAttribute('data-id');
          const m = state.markers.find((x) => x.id === id);
          if (m) el.textContent = formatCountdown(m.expiresAt - now);
        });
        document.querySelectorAll('.popup-relative[data-id]').forEach((el) => {
          const id = el.getAttribute('data-id');
          const m = state.markers.find((x) => x.id === id);
          if (m) el.textContent = formatRelative(m.createdAt, now);
        });
        document.querySelectorAll('[data-vehicle-selection]').forEach((section) => {
          const id = section.getAttribute('data-id');
          const marker = state.markers.find((item) => item.id === id);
          if (marker && now < marker.createdAt + VEHICLE_SELECTION_WINDOW_MS) return;
          const vehicleTypeLabel = marker && Object.prototype.hasOwnProperty.call(VEHICLE_TYPE_LABELS, marker.vehicleType)
            ? VEHICLE_TYPE_LABELS[marker.vehicleType]
            : '';
          if (vehicleTypeLabel) {
            const display = document.createElement('div');
            display.className = 'popup-vehicle-type';
            display.textContent = VEHICLE_TYPE_EMOJI[marker.vehicleType] + ' ' + vehicleTypeLabel;
            section.replaceWith(display);
          } else {
            section.remove();
          }
        });
        updateCooldownUI();
      }

      function syncSidebarMapOffset(open) {
        if (!map) return;
        const targetOffsetX = open ? els.sidebar.offsetWidth / 2 : 0;
        const deltaX = targetOffsetX - sidebarMapOffsetX;
        sidebarMapOffsetX = targetOffsetX;
        if (deltaX !== 0) map.panBy([-deltaX, 0], { animate: true, duration: 0.3 });
      }

      function setSidebarOpen(open) {
        syncSidebarMapOffset(open);
        if (open) {
          document.body.classList.add('sidebar-open');
          els.sidebar.setAttribute('aria-hidden', 'false');
          els.sidebar.removeAttribute('inert');
          els.sidebar.classList.remove('pointer-events-none');
          els.sidebarDrawer.removeAttribute('inert');
          els.sidebarDrawer.classList.remove('-translate-x-full', 'pointer-events-none');
          els.sidebarDrawer.classList.add('translate-x-0', 'pointer-events-auto');
          els.menuBtn.setAttribute('aria-expanded', 'true');
          els.menuBtn.setAttribute('aria-label', 'Cerrar menú');
          els.menuBtn.setAttribute('title', 'Cerrar menú');
          els.sidebarClose.focus();
          return;
        }
        document.body.classList.remove('sidebar-open');
        els.sidebar.setAttribute('aria-hidden', 'true');
        els.sidebar.setAttribute('inert', '');
        els.sidebar.classList.add('pointer-events-none');
        els.sidebarDrawer.setAttribute('inert', '');
        els.sidebarDrawer.classList.remove('translate-x-0', 'pointer-events-auto');
        els.sidebarDrawer.classList.add('-translate-x-full', 'pointer-events-none');
        els.menuBtn.setAttribute('aria-expanded', 'false');
        els.menuBtn.setAttribute('aria-label', 'Abrir menú');
        els.menuBtn.setAttribute('title', 'Abrir menú');
        els.menuBtn.focus();
      }

      function wireEvents() {
        els.themeBtn.addEventListener('click', toggleTheme);
        els.emptyStateClose.addEventListener('click', () => {
          state.emptyStateDismissed = true;
          els.emptyState.classList.add('hidden');
        });

        els.recenterBtn.addEventListener('click', async () => {
          if (state.locating) return;
          state.locating = true; els.recenterBtn.disabled = true; updateCooldownUI();
          const pos = await locate();
          state.locating = false; els.recenterBtn.disabled = false; updateCooldownUI();
          if (pos) map.flyTo([pos.lat, pos.lng], Math.max(map.getZoom(), DEFAULT_ZOOM), { duration: 0.8 });
          else showToast('error', '❌ No se pudo obtener tu ubicación');
        });

        els.placeBtn.addEventListener('click', () => { if (els.placeBtn.disabled) return; togglePlacement(); });
        els.cameraBtn.addEventListener('click', () => { if (els.cameraBtn.disabled) return; toggleCameraPlacement(); });

        els.gpsBtn.addEventListener('click', async () => {
          if (els.gpsBtn.disabled) return;
          state.locating = true; updateCooldownUI();
          const pos = await locate();
          state.locating = false; updateCooldownUI();
          if (!pos) { showToast('error', '❌ No se pudo obtener tu ubicación. Toca el mapa para marcarla.'); return; }
          placeMarker({ lat: pos.lat, lng: pos.lng, source: 'gps', accuracy: pos.accuracy });
        });

        els.menuBtn.addEventListener('click', () => setSidebarOpen(els.menuBtn.getAttribute('aria-expanded') !== 'true'));
        els.sidebarClose.addEventListener('click', () => setSidebarOpen(false));
        window.addEventListener('resize', () => {
          if (document.body.classList.contains('sidebar-open')) syncSidebarMapOffset(true);
        });

        els.keepPlacement.checked = state.keepPlacementMode;
        els.keepPlacement.addEventListener('change', (e) => { state.keepPlacementMode = e.target.checked; saveKeepPlacement(state.keepPlacementMode); });
        els.heatmapToggle.checked = state.heatmapEnabled;
        els.heatmapToggle.addEventListener('change', () => {
          state.heatmapEnabled = els.heatmapToggle.checked;
          saveHeatmapEnabled(state.heatmapEnabled);
          updateHeatmapLayer();
        });
        els.hideMarkerIconsToggle.checked = state.markerIconsHidden;
        els.hideMarkerIconsToggle.addEventListener('change', () => {
          state.markerIconsHidden = els.hideMarkerIconsToggle.checked;
          saveMarkerIconsHidden(state.markerIconsHidden);
          if (state.markerIconsHidden && state.placementMode === 'camera') setPlacementMode(null);
          updateMarkerIconsVisibility();
          updateCooldownUI();
        });
        els.hideCameraIconsToggle.checked = state.cameraIconsHidden;
        els.hideCameraIconsToggle.addEventListener('change', () => {
          state.cameraIconsHidden = els.hideCameraIconsToggle.checked;
          saveCameraIconsHidden(state.cameraIconsHidden);
          if (state.cameraIconsHidden && state.placementMode === 'camera') setPlacementMode(null);
          updateMarkerIconsVisibility();
          updateCooldownUI();
        });
        updateDefaultLocationUI();
        els.defaultLocationPick.addEventListener('click', () => {
          if (state.defaultLocationPicking) cancelDefaultLocationPicking();
          else startDefaultLocationPicking();
        });
        els.defaultLocationSave.addEventListener('click', saveDefaultLocationDraft);
        els.defaultLocationCancel.addEventListener('click', cancelDefaultLocationDraft);

        els.onboardingBtn.addEventListener('click', () => {
          try { localStorage.setItem(K.onboarding, '1'); } catch (_) {}
          els.onboarding.classList.add('hidden'); els.onboarding.classList.remove('grid');
        });

        els.settingsBtn.addEventListener('click', () => { setSidebarOpen(false); openSettingsModal(); });
        els.settingsClose.addEventListener('click', closeSettingsModal);
        els.settingsModal.addEventListener('click', (e) => { if (e.target === els.settingsModal) closeSettingsModal(); });
        els.accountBtn.addEventListener('click', () => {
          if (!state.serverBacked) { openSettingsModal(); return; }
          if (state.account) openSettingsModal();
          else window.location.href = '/login.html';
        });
        els.logoutBtn.addEventListener('click', () => { if (!els.logoutBtn.disabled) logout(); });

        /* Búsqueda */
        els.searchInput.addEventListener('input', onSearchInput);
        els.searchInput.addEventListener('keydown', onSearchKeydown);
        els.searchInput.addEventListener('focus', () => {
          if (searchResults.length > 0 && els.searchResults.classList.contains('hidden')) {
            els.searchResults.classList.remove('hidden');
          }
        });
        els.searchClear.addEventListener('click', () => {
          els.searchInput.value = '';
          els.searchInput.focus();
          hideSearchDropdown();
          updateSearchClear();
          clearSearchMarker();
        });

        // Cierra la lista de sugerencias al hacer clic fuera de ella.
        document.addEventListener('click', (e) => {
          const wrap = els.searchInput.closest('.relative');
          if (wrap && !wrap.contains(e.target)) hideSearchDropdown();
        });

        // Escape global
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            if (!els.searchResults.classList.contains('hidden')) hideSearchDropdown();
            if (state.defaultLocationPicking) cancelDefaultLocationPicking();
            else if (state.placementMode) setPlacementMode(false);
            if (els.menuBtn.getAttribute('aria-expanded') === 'true') setSidebarOpen(false);
            if (els.settingsModal && !els.settingsModal.classList.contains('hidden')) closeSettingsModal();
          }
        });
      }

      async function init() {
        state.userId = getOrCreateUserId();
        state.heatmapEnabled = loadHeatmapEnabled();
        state.heatmapHistory = loadHeatmapHistory();
        state.markerIconsHidden = loadMarkerIconsHidden();
        state.cameraIconsHidden = loadCameraIconsHidden();
        state.defaultLocation = loadDefaultLocation();
        if (state.serverBacked) {
          try {
            const me = await requestServer('/api/auth/me');
            setAccount(me.user);
          } catch (_) {
            setAccount(null);
          }
          try {
            const response = await requestServer('/api/markers');
            if (!isValidSharedSnapshot(response)) throw new Error('Datos del mapa no válidos del servidor de pruebas');
            state.serverOnline = true;
            applySharedSnapshot(response);
          } catch (error) {
            console.error('No se pudieron cargar los datos del servidor de pruebas:', error);
            state.markers = [];
            state.cameraMarkers = [];
            showToast('error', '❌ No se puede acceder al servidor de pruebas. Los avisos compartidos no están disponibles.');
          }
        } else {
          state.markers = loadMarkers();
          state.cameraMarkers = loadCameraMarkers();
        }
        state.lastPlacedAt = loadLastPlacedAt();
        state.keepPlacementMode = loadKeepPlacement();
        state.theme = getInitialTheme();

        document.documentElement.classList.toggle('dark', state.theme === 'dark');
        document.documentElement.style.colorScheme = state.theme;
        if (els.themeIcon) {
          const sun = els.themeIcon.querySelector('#theme-icon-sun');
          const moon = els.themeIcon.querySelector('#theme-icon-moon');
          if (sun && moon) {
            sun.classList.toggle('hidden', state.theme !== 'dark');
            moon.classList.toggle('hidden', state.theme === 'dark');
          }
        }

        let seen = false;
        try { seen = localStorage.getItem(K.onboarding) === '1'; } catch (_) {}
        if (!seen) { els.onboarding.classList.remove('hidden'); els.onboarding.classList.add('grid'); }

        setupMap();
        updateMarkerCount(); updateEmptyState(); updateCooldownUI(); updateSearchClear();
        updateAccountButton();
        wireEvents();

        locate().then((pos) => {
          if (pos && !state.defaultLocation) map.setView([pos.lat, pos.lng], DEFAULT_ZOOM);
          else if (!pos && !state.defaultLocation) showToast('info', '📍 Ubicación predeterminada: Filadelfia, Paraguay. No se pudo determinar tu ubicación.');
        });

        setInterval(tick, 1000);
        if (state.serverBacked) setInterval(() => refreshSharedMarkers(), 2500);
      }

      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
      else init();
    })();
