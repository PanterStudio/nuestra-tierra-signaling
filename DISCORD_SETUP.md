# Conexión Completa: Juego ↔ Servidor ↔ Panel Admin PC ↔ Discord

Esta guía conecta todo el entorno de **Nuestra Tierra 2.0** paso a paso.

## 1. Crear Webhooks en tu Servidor de Discord (rápido, 2 minutos)
En Discord → **Ajustes del Servidor → Integraciones → Webhooks → Nuevo Webhook**:
1. **Anuncios**: créalo en tu canal `#anuncios` y copia la URL.
2. **Soporte**: créalo en tu canal `#tickets-soporte` y copia la URL.
3. **Logs (opcional)**: créalo en `#logs-staff` y copia la URL.

Puedes pegarlos directamente en el **Panel Admin PC → Ajustes → Integración con Discord** y presionar **Probar Discord** para verificar en segundos.

## 2. Configurar Bot de Discord (para crear canales por ticket automáticamente)
1. Entra a https://discord.com/developers/applications → **New Application**.
2. Ve a **Bot** → genera un **Token** (`DISCORD_BOT_TOKEN`).
3. En **OAuth2 → URL Generator** marca `bot` con permisos:
   - `Manage Channels` (crear canales de ticket)
   - `Send Messages` / `Embed Links` / `Read Message History`
4. Invita el bot a tu servidor de Discord.
5. Activa el **Modo Desarrollador** en Discord y copia:
   - **ID del Servidor** → `DISCORD_GUILD_ID`
   - **ID de la categoría de tickets** → `DISCORD_TICKET_CATEGORY_ID` (por defecto `1487700686819823747`)
   - **ID del canal de anuncios** → `DISCORD_ANNOUNCEMENTS_CHANNEL_ID` (opcional si ya usas webhook)

## 3. Cargar variables en el Servidor (Local o Render)
- **En Render**: ve a tu servicio → **Environment** y agrega las variables de `.env.example`.
- **En Local**: copia `.env.example` a `.env` y llena los valores (nunca subas `.env` a GitHub).

## 4. Conectar el Panel Admin PC
1. Abre **Admin Nuestra Tierra** desde el escritorio e inicia sesión con `pantergamey@gmail.com`.
2. Ve a **Ajustes → Conexión al Servidor**:
   - URL: `https://nuestra-tierra-signaling.onrender.com` (o `http://127.0.0.1:8080` en local).
   - `ADMIN_API_KEY`: la misma clave configurada en Render.
3. En **Integración con Discord**, verifica el estado y haz clic en **Probar Discord**.

## Flujo automático resultante
- **Anuncio publicado en el Panel Admin** → se transmite por WebSocket a los jugadores conectados **y** se publica como embed en `#anuncios` de Discord.
- **Ticket creado en el juego (`SoporteUI`)** → se crea el canal en Discord, se envía al Panel Admin PC y queda enlazado.
- **Respuesta del jugador o del staff** → se sincroniza entre el juego, el Panel Admin PC y el canal de Discord del ticket.
- **Cierre de ticket** → notifica al jugador y al canal de Discord.
