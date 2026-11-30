# Next up
>User managment
>Admin consol
>maybe ready for https

# Radar Policial — servidor

El servidor permite acceder a la aplicación desde la red local y sincroniza los avisos entre los participantes. Los marcadores vencen después de dos horas. Los datos se guardan en `data/markers.json` dentro de esta carpeta del proyecto. Si existe el archivo anterior en `%LOCALAPPDATA%\PoliceRadarTest\markers.json`, se copia al proyecto al iniciar por primera vez; el archivo anterior se conserva.

## Inicio

Instala Node.js LTS y ejecuta este comando desde la carpeta del proyecto:

```powershell
npm start
```

## Estructura

- `tracker.html`: entrada de la aplicación; también se puede abrir directamente en el navegador.
- `assets/css/`: estilos de la aplicación.
- `assets/js/`: lógica del cliente.
- `assets/icons/`: iconos SVG de la policía y las cámaras.
- `server.js`: servidor HTTP y API compartida.
- `test/`: pruebas del servidor.

El servidor mostrará las direcciones de la red local. Los participantes conectados a la misma red pueden abrir cualquiera de ellas en el navegador. Si Windows Firewall solicita permiso, permite el acceso solo en redes privadas.

La búsqueda de lugares se consulta desde el servidor a Photon para evitar bloqueos CORS del navegador. El servidor necesita acceso HTTPS saliente a Internet.

El mapa de calor opcional se activa en «Leyenda y configuración». Un aviso se agrega al mapa compartido solo después de permanecer activo más de dos minutos. Su aporte se conserva hasta 30 días, incluso si el marcador vence o se quita. Desde la misma sección puedes ocultar los iconos de los marcadores para ver mejor el mapa de calor. Ambas preferencias se guardan en cada navegador.

La sección «Ubicación predeterminada» permite elegir y guardar un punto en el mapa con un pin arrastrable. El mapa se centrará allí al abrir la aplicación; «Mi ubicación» y el botón para centrar siguen usando el GPS del dispositivo. Esta ubicación se guarda solo en ese navegador.

Las cámaras se pueden marcar por separado y permanecen en el mapa compartido hasta que alguien las elimine. No cuentan como avisos policiales activos ni aparecen en el mapa de calor.

En la ventana emergente de cada marcador se puede dejar un comentario de hasta 280 caracteres. Los comentarios se comparten con todos los participantes y se eliminan junto con el marcador.

Ejecuta las pruebas con `npm test`.

## Cuentas y seguridad

- Las cuentas viven en `data/users.json` (en `.gitignore`). La primera cuenta de administrador se crea desde las variables `RADAR_ADMIN_USERNAME` / `RADAR_ADMIN_PASSWORD` (ver `.env.example`; copia a `.env`).
- Los usuarios pueden registrarse en `login.html` (desactiva con `RADAR_ALLOW_REGISTRATION=false`) o crearse desde el panel de administración («Configuración Avanzada»).
- Las sesiones usan cookies `HttpOnly; SameSite=Lax` con token de servidor; los endpoints de escritura exigen token CSRF y tienen límite de tasa por IP.
- Por defecto el servidor escucha solo en `127.0.0.1`. Para exponerlo públicamente, ponlo detrás de un proxy inverso con HTTPS: `HOST=0.0.0.0` y `RADAR_TRUST_PROXY=1` (activa cookies `Secure` y HSTS). Nunca lo expongas a Internet sin HTTPS.
