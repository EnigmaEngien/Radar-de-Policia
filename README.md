<div align="center" style="background:#1D1F21;padding:18px 24px;border-radius:12px;display:flex;align-items:center;justify-content:center;gap:12px;">
  <img src="assets/icons/police-head.svg" alt="" width="40" height="40" />
  <span style="color:#F0F0F0;font-size:28px;font-weight:700;font-family:system-ui,sans-serif;">Radar Policial</span>
</div>

<p align="center"><em>Avisos ciudadanos de presencia policial en un mapa compartido en tiempo real.</em></p>

![Radar Policial en modo oscuro](docs/screenshot-dark.png)

## Qué hace

- **Mapa compartido en vivo**: cualquiera en la misma red ve los marcadores de todos. Al pulsar **Marcar ubicación** y tocar el mapa (o usar **Mi ubicación** con GPS) se crea un aviso policial que vence a las 2 horas.
- **Vehículo**: durante los primeros 2 minutos el autor puede indicar 🚗/🏍️; el icono aparece como insignia en la esquina inferior derecha del marcador.
- **Comentarios**: un comentario de hasta 280 caracteres por marcador (el autor o un administrador pueden eliminarlo).
- **Cámaras fijas**: se marcan con el botón ámbar y permanecen hasta que alguien las quite.
- **Mapa de calor** opcional: un aviso que permanece más de 2 minutos queda registrado hasta 30 días en el mapa de calor compartido (se puede activar/ocultar en la leyenda).
- **Búsqueda de lugares** vía Photon (Komoot) y tiles de OpenFreeMap.
- **Ubicación predeterminada** por navegador y modo claro/oscuro.

## Cuentas y administración

- En `login.html` los usuarios entran o crean cuenta (registro abierto; desactívalo con `RADAR_ALLOW_REGISTRATION=false`). La primera cuenta de administrador se crea desde `.env` (`RADAR_ADMIN_USERNAME` / `RADAR_ADMIN_PASSWORD`).
- **Configuración Avanzada** (panel flotante con desenfoque): secciones *General* (mi cuenta, cambiar usuario/contraseña, eliminar mi cuenta, estado del servidor), *Usuarios* (crear, suspender/reactivar, cambiar rol, restablecer contraseña, eliminar — el admin predeterminado está protegido), *Auditoría* (registro en vivo con descarga) y *Datos* (borrar marcadores, cámaras o mapa de calor).
- Seguridad: contraseñas con scrypt, sesiones en servidor con cookie `HttpOnly; SameSite=Lax`, CSRF en escrituras, límite de tasa por IP, cabeceras de seguridad + CSP, registro de auditoría con rotación.

## Cómo se ejecuta (setup local / LAN)

Requisitos: Node.js LTS. Sin dependencias que instalar (`npm install` no es necesario; no hay `node_modules`).

```powershell
# 1. credenciales del admin (una vez)
Copy-Item .env.example .env
#    edita .env y pon RADAR_ADMIN_USERNAME / RADAR_ADMIN_PASSWORD

# 2. arrancar
npm start
#    abre http://localhost:8787/  (login.html si no hay sesión)
```

- Los datos viven en `data/` (`markers.json`, `users.json`, `audit.log`) — está en `.gitignore`.
- Para la red local: `HOST=0.0.0.0 npm start` y comparte la IP que imprime el servidor (ajusta el firewall de Windows para redes privadas).

## Producción (público)

No expongas el puerto directamente. Coloca el servidor detrás de un proxy inverso con HTTPS (nginx/Caddy):

```powershell
$env:HOST = '0.0.0.0'
$env:RADAR_TRUST_PROXY = '1'   # cookies Secure + HSTS vía X-Forwarded-Proto
npm start
```

- El proxy termina TLS y reenvía a `127.0.0.1:8787`.
- Opcional: `RADAR_ALLOW_REGISTRATION=false` para que solo el admin cree cuentas.
- Backups de `data/` y ejecución como usuario sin privilegios (systemd/Docker). Un `Dockerfile` se añadirá más adelante.

## Estructura

- `tracker.html`, `login.html`: páginas.
- `assets/css/tracker.css`, `assets/js/tracker.js`, `assets/js/login.js`, `assets/icons/`: cliente e iconos SVG.
- `server.js`: servidor HTTP + API (sin dependencias).
- `test/server.test.js`: pruebas — `npm test`.
- `docs/screenshot-dark.png`: captura de ejemplo.
