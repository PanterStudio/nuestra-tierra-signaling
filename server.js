const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer, WebSocket } = require("ws");

// Cargar .env local automáticamente si existe (sin dependencias externas)
(function loadLocalEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (process.env[k] === undefined) process.env[k] = v;
  }
})();

const PORT = Number(process.env.PORT || 8080);
const MAX_PLAYERS_PER_ROOM = 5;
const MAX_EDITORS_PER_COLLAB = 6;
const COLLAB_COLORS = ["#FFC52E", "#2ECC71", "#38BDF8", "#F472B6", "#A78BFA", "#FB923C"];

/**
 * Salas activas:
 * code -> {
 *   code: string,
 *   name: string,
 *   hostId: 1,
 *   nextPeerId: number,
 *   started: boolean,
 *   mapName: string,
 *   peers: Map<number, { peerId: number, name: string, ws: WebSocket }>
 * }
 */
const rooms = new Map();
const collabRooms = new Map();

function generateCollabCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return collabRooms.has(code) || rooms.has(code) ? generateCollabCode() : code;
}

function serializeCollabPeers(room) {
  const list = [];
  for (const peer of room.peers.values()) {
    list.push({
      peer_id: peer.peerId,
      name: peer.name,
      color: peer.color,
      discord: peer.discord || "",
      avatar_url: peer.avatarUrl || "",
      ping_ms: Number(peer.pingMs || 0),
      is_host: peer.peerId === room.hostId,
    });
  }
  return list;
}

function serializeCollabSummary(room) {
  const host = room.peers.get(room.hostId);
  return {
    code: room.code,
    project_name: room.projectName,
    host_name: host ? host.name : "Creador",
    editors: room.peers.size,
    max_editors: MAX_EDITORS_PER_COLLAB,
    revision: room.revision,
  };
}

const ROOM_HOST_GRACE_MS = 45 * 1000;

function removeClientFromCollab(ws, explicit = false) {
  const code = ws.collabCode;
  const peerId = ws.collabPeerId;
  if (!code || !peerId) return;

  const room = collabRooms.get(code);
  ws.collabCode = null;
  ws.collabPeerId = null;
  if (!room) return;

  const leaving = room.peers.get(peerId);

  if (peerId === room.hostId) {
    if (!explicit) {
      // Periodo de gracia para evitar que un microcorte o cambio de app del host borre la sala
      if (room.graceTimer) clearTimeout(room.graceTimer);
      room.graceTimer = setTimeout(() => {
        room.graceTimer = null;
        if (!collabRooms.has(code)) return;
        for (const other of room.peers.values()) {
          if (other.peerId !== room.hostId) {
            other.ws.collabCode = null;
            other.ws.collabPeerId = null;
            sendJson(other.ws, {
              type: "collab_closed",
              reason: "El creador principal se desconectó. La sala fue cerrada.",
            });
          }
        }
        collabRooms.delete(code);
      }, ROOM_HOST_GRACE_MS);
      return;
    }
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    room.peers.delete(peerId);
    // Por seguridad, si el creador principal sale explícitamente, se cierra la sala
    for (const other of room.peers.values()) {
      other.ws.collabCode = null;
      other.ws.collabPeerId = null;
      sendJson(other.ws, {
        type: "collab_closed",
        reason: "El creador principal salió. La sala fue cerrada.",
      });
    }
    collabRooms.delete(code);
    return;
  }

  room.peers.delete(peerId);
  if (room.peers.size === 0) {
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    collabRooms.delete(code);
    return;
  }

  const peersList = serializeCollabPeers(room);
  for (const other of room.peers.values()) {
    sendJson(other.ws, {
      type: "collab_peer_left",
      peer_id: peerId,
      name: leaving ? leaving.name : "Editor",
      host_id: room.hostId,
      peers: peersList,
    });
  }
}

// Presencia ligera en memoria (TTL 90s, sin base de datos ni WebSocket permanente)
const ONLINE_TTL_MS = 90 * 1000;
const onlinePlayers = new Map();

// ── Estado Administrativo en memoria (Anuncios, Tickets y Moderación) ───────
const ADMIN_API_KEY = String(process.env.ADMIN_API_KEY || "").trim();

const fsMod = require("fs");
const pathMod = require("path");
const BANS_FILE = pathMod.join(__dirname, "bans.json");
const bansStore = new Map();
const pendingModActions = new Map();


const REMOTE_CFG_FILE = pathMod.join(__dirname, "remote_config.json");
const ANTICHEAT_FILE = pathMod.join(__dirname, "anticheat.json");
let remoteConfig = {
  min_version: "2.0.0",
  game_maintenance: false,
  maintenance_msg: "Servidor en mantenimiento programado.",
  xp_multiplier: 1.0,
  money_multiplier: 1.0,
  welcome_msg: "¡Bienvenido a Nuestra Tierra 2.0!",
};
const anticheatAlerts = [];

function loadStudioState() {
  try {
    if (fsMod.existsSync(REMOTE_CFG_FILE)) {
      remoteConfig = { ...remoteConfig, ...JSON.parse(fsMod.readFileSync(REMOTE_CFG_FILE, "utf8")) };
    }
    if (fsMod.existsSync(ANTICHEAT_FILE)) {
      const arr = JSON.parse(fsMod.readFileSync(ANTICHEAT_FILE, "utf8"));
      if (Array.isArray(arr)) anticheatAlerts.push(...arr.slice(0, 100));
    }
  } catch {}
}
function saveRemoteConfig() {
  try { fsMod.writeFileSync(REMOTE_CFG_FILE, JSON.stringify(remoteConfig, null, 2)); } catch {}
}
function saveAnticheat() {
  try { fsMod.writeFileSync(ANTICHEAT_FILE, JSON.stringify(anticheatAlerts.slice(0, 100), null, 2)); } catch {}
}

const NOTIF_FILE = pathMod.join(__dirname, "notifications.json");
let notificationsList = [];
function loadNotifs() {
  try {
    if (fsMod.existsSync(NOTIF_FILE)) {
      const arr = JSON.parse(fsMod.readFileSync(NOTIF_FILE, "utf8"));
      if (Array.isArray(arr)) notificationsList = arr;
    }
  } catch {}
}
function saveNotifs() {
  try { fsMod.writeFileSync(NOTIF_FILE, JSON.stringify(notificationsList.slice(0, 50), null, 2)); } catch {}
}
loadNotifs();

loadStudioState();

function loadBans() {
  try {
    if (fsMod.existsSync(BANS_FILE)) {
      const arr = JSON.parse(fsMod.readFileSync(BANS_FILE, "utf8"));
      if (Array.isArray(arr)) {
        for (const b of arr) if (b && b.id) bansStore.set(String(b.id), b);
      }
    }
  } catch {}
}
function saveBans() {
  try {
    fsMod.writeFileSync(BANS_FILE, JSON.stringify(Array.from(bansStore.values()), null, 2));
  } catch {}
}
function getActiveBan(id) {
  const b = bansStore.get(String(id));
  if (!b) return null;
  if (b.expires_at && Number(b.expires_at) <= Date.now()) {
    bansStore.delete(String(id));
    saveBans();
    return null;
  }
  return b;
}
loadBans();

const ticketsStore = new Map(); // ticketId -> { id, category, discord_category_id, player_name, player_username, player_id, player_public_id, player_email, player_avatar, priority, status, created_at, updated_at, messages: [], ws }
const TICKETS_FILE = path.join(__dirname, "tickets_store.json");
const announcementsStore = []; // { id, title, message, type, priority, duration_sec, active, author, created_at }
const MAX_ANNOUNCEMENTS = 40;
const MAX_TICKETS = 200;

function loadTicketsFromDisk() {
  try {
    if (!fs.existsSync(TICKETS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(TICKETS_FILE, "utf8"));
    if (Array.isArray(raw)) {
      for (const t of raw) {
        if (t && t.id) {
          ticketsStore.set(String(t.id), { ...t, ws: null });
        }
      }
      console.log(`[Soporte] ${ticketsStore.size} tickets cargados desde disco.`);
    }
  } catch (e) {
    console.warn("[Soporte] No se pudo cargar tickets_store.json:", e.message);
  }
}

function saveTicketsToDisk() {
  try {
    const arr = Array.from(ticketsStore.values()).map((t) => ({ ...t, ws: undefined }));
    fs.writeFileSync(TICKETS_FILE, JSON.stringify(arr, null, 2), "utf8");
  } catch (e) {
    console.warn("[Soporte] No se pudo guardar tickets_store.json:", e.message);
  }
}

loadTicketsFromDisk();

function isLocalAddress(addr) {
  const a = String(addr || "");
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

function isAdminAuthorized(req) {
  if (ADMIN_API_KEY) {
    const provided = String(req.headers["x-admin-key"] || "").trim();
    return provided === ADMIN_API_KEY;
  }
  return isLocalAddress(req.socket && req.socket.remoteAddress);
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Admin-Key");
}

function sendHttpJson(res, status, payload) {
  setCorsHeaders(res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        req.destroy();
        reject(new Error("Payload demasiado grande"));
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

function serializeTicket(t) {
  const playerName = String(t.player_name || "Conductor");
  const playerUsername = String(t.player_username || playerName);
  const playerEmail = String(t.player_email || "");
  const playerAvatar = String(t.player_avatar || "");
  return {
    id: t.id,
    category: t.category,
    discord_category_id: t.discord_category_id,
    discord_channel_id: t.discord_channel_id || "",
    player_name: playerName,
    player_username: playerUsername,
    player_id: String(t.player_id || ""),
    player_public_id: Number(t.player_public_id || 0),
    player_email: playerEmail,
    player_avatar: playerAvatar,
    // Alias explícitos para PanterAdmin
    nombre: playerName,
    usuario: playerUsername,
    correo: playerEmail,
    icono: playerAvatar,
    priority: t.priority,
    status: t.status,
    created_at: t.created_at,
    updated_at: t.updated_at,
    messages: t.messages,
  };
}

function crearTicketEnVivo(data, wsConn = null) {
  const ticketId = "NT-" + Math.floor(1000 + Math.random() * 9000);
  const cat = String(data.category || "ASISTENCIA GENERAL").slice(0, 64);
  const discordCategoryId = String(data.discord_category_id || process.env.DISCORD_TICKET_CATEGORY_ID || "1487700686819823747");
  const playerName = String(data.player_name || data.nombre || "Conductor").slice(0, 48);
  const playerUsername = String(data.player_username || data.usuario || playerName).slice(0, 48);
  const playerId = String(data.player_id || data.uid || "").slice(0, 80);
  const playerPublicId = Number(data.player_public_id || 0);
  const playerEmail = String(data.player_email || data.correo || data.email || "").slice(0, 120);
  const playerAvatar = String(data.player_avatar || data.icono || data.avatar || "").slice(0, 300);
  const priority = String(data.priority || "NORMAL").toUpperCase();
  const msg = String(data.message || "").slice(0, 1000);
  console.log(`[Soporte] Ticket ${ticketId} de ${playerName} (@${playerUsername} | ${playerEmail || "sin correo"}) [${cat}]: ${msg}`);

  if (ticketsStore.size >= MAX_TICKETS) {
    const oldestKey = ticketsStore.keys().next().value;
    if (oldestKey) ticketsStore.delete(oldestKey);
  }
  const ticket = {
    id: ticketId,
    category: cat,
    discord_category_id: discordCategoryId,
    discord_channel_id: "",
    player_name: playerName,
    player_username: playerUsername,
    player_id: playerId,
    player_public_id: playerPublicId,
    player_email: playerEmail,
    player_avatar: playerAvatar,
    priority,
    status: "abierto",
    created_at: Date.now(),
    updated_at: Date.now(),
    ws: wsConn,
    messages: [
      {
        id: `msg-${Date.now()}`,
        sender: "player",
        author: playerName,
        text: msg,
        ts: Date.now(),
      },
    ],
  };
  ticketsStore.set(ticketId, ticket);
  saveTicketsToDisk();

  const botToken = process.env.DISCORD_BOT_TOKEN || "";
  const guildId = process.env.DISCORD_GUILD_ID || "";
  if (botToken && guildId) {
    const channelName = `${ticketId.toLowerCase()}-${playerUsername.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "jugador"}`;
    fetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, {
      method: "POST",
      headers: {
        "Authorization": `Bot ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: channelName,
        type: 0,
        parent_id: discordCategoryId,
        topic: `Ticket ${ticketId} | ${playerName} (@${playerUsername}) | ${playerEmail || "sin correo"} | ${cat} | ${priority}`,
      }),
    }).then((r) => r.ok ? r.json() : null).then((ch) => {
      if (ch && ch.id) {
        const storedTicket = ticketsStore.get(ticketId);
        if (storedTicket) {
          storedTicket.discord_channel_id = ch.id;
          saveTicketsToDisk();
        }
        sendDiscordChannelMessage(ch.id, {
          content: `**${ticketId}** | **${playerName}** (@${playerUsername}) | ${playerEmail || "sin correo"} (${cat} - ${priority})\n${msg}`,
        });
      }
    }).catch(() => {});
  }

  const webhookUrl = process.env.DISCORD_SUPPORT_WEBHOOK || "";
  if (webhookUrl) {
    fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `**${ticketId}** [Cat: ${discordCategoryId}] | **${playerName}** (@${playerUsername}) | ${playerEmail || "sin correo"} (${cat} - ${priority})\n${msg}`,
      }),
    }).catch(() => {});
  }
  return ticket;
}

function getDiscordConfigStatus() {
  return {
    bot_token_configured: Boolean(process.env.DISCORD_BOT_TOKEN),
    guild_id_configured: Boolean(process.env.DISCORD_GUILD_ID),
    ticket_category_id: String(process.env.DISCORD_TICKET_CATEGORY_ID || "1487700686819823747"),
    announcements_channel_configured: Boolean(process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID),
    announcements_webhook_configured: Boolean(process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK),
    support_webhook_configured: Boolean(process.env.DISCORD_SUPPORT_WEBHOOK),
    logs_webhook_configured: Boolean(process.env.DISCORD_LOGS_WEBHOOK),
  };
}

async function sendDiscordChannelMessage(channelId, body) {
  const botToken = process.env.DISCORD_BOT_TOKEN || "";
  if (!botToken || !channelId) return false;
  try {
    const r = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bot ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function sendDiscordWebhook(webhookUrl, body) {
  if (!webhookUrl) return false;
  try {
    const r = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return r.ok;
  } catch {
    return false;
  }
}

function discordEmbedColor(priority) {
  const p = String(priority || "").toLowerCase();
  if (p === "urgente" || p === "alta") return 0xc74742;
  if (p === "importante" || p === "evento") return 0xe0ad47;
  return 0x38bdf8;
}

function broadcastAllWs(payload) {
  const raw = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  }
}

function pruneOnlinePlayers() {
  const now = Date.now();
  for (const [id, entry] of onlinePlayers.entries()) {
    if (now - entry.lastSeen > ONLINE_TTL_MS) {
      onlinePlayers.delete(id);
    }
  }
}

function getOnlinePlayersList() {
  pruneOnlinePlayers();
  return Array.from(onlinePlayers.values())
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .slice(0, 60)
    .map(({ id, name, level, discord, provider, status, avatarUrl, lastSeen }) => ({
      id,
      name,
      level,
      discord,
      provider: provider || "",
      status,
      avatar_url: avatarUrl || "",
      last_seen: lastSeen,
    }));
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function serializeRoomSummary(room) {
  const host = room.peers.get(room.hostId);
  return {
    code: room.code,
    name: room.name,
    host_name: host ? host.name : "Anfitrión",
    players: room.peers.size,
    max_players: MAX_PLAYERS_PER_ROOM,
    started: room.started,
    map_name: room.mapName,
    map_id: room.mapId || "",
  };
}

function getPlayersDictionary(room) {
  const dict = {};
  for (const [peerId, peer] of room.peers.entries()) {
    dict[String(peerId)] = peer.name;
  }
  return dict;
}

function broadcastRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    if (!room.started) {
      list.push(serializeRoomSummary(room));
    }
  }
  const msg = { type: "room_list", rooms: list };
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && !client.roomCode) {
      sendJson(client, msg);
    }
  }
}

function broadcastRoomPlayers(room) {
  const msg = {
    type: "players_updated",
    code: room.code,
    players: getPlayersDictionary(room),
  };
  for (const peer of room.peers.values()) {
    sendJson(peer.ws, msg);
  }
}

function removeClientFromRoom(ws, explicit = false) {
  const code = ws.roomCode;
  const peerId = ws.peerId;
  if (!code || !peerId) return;

  const room = rooms.get(code);
  ws.roomCode = null;
  ws.peerId = null;

  if (!room) return;

  if (peerId === room.hostId) {
    if (!explicit) {
      // Periodo de gracia para evitar que un cambio de app (WhatsApp/Discord) o microcorte borre la sala
      if (room.graceTimer) clearTimeout(room.graceTimer);
      room.graceTimer = setTimeout(() => {
        room.graceTimer = null;
        if (!rooms.has(code)) return;
        for (const other of room.peers.values()) {
          if (other.peerId !== room.hostId) {
            other.ws.roomCode = null;
            other.ws.peerId = null;
            sendJson(other.ws, {
              type: "room_closed",
              reason: "El anfitrión se desconectó. La sala fue cerrada.",
            });
          }
        }
        rooms.delete(code);
        roomChatHistory.delete(code);
        broadcastRoomList();
      }, ROOM_HOST_GRACE_MS);
      return;
    }
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    room.peers.delete(peerId);
    // Si el host sale explícitamente, cerrar la sala y avisar a los demás
    for (const other of room.peers.values()) {
      other.ws.roomCode = null;
      other.ws.peerId = null;
      sendJson(other.ws, {
        type: "room_closed",
        reason: "El anfitrión cerró la sala.",
      });
    }
    rooms.delete(code);
    roomChatHistory.delete(code);
    broadcastRoomList();
    return;
  }

  room.peers.delete(peerId);
  if (room.peers.size === 0) {
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = null;
    }
    rooms.delete(code);
    roomChatHistory.delete(code);
    broadcastRoomList();
    return;
  }

  for (const other of room.peers.values()) {
    sendJson(other.ws, {
      type: "peer_disconnected",
      peer_id: peerId,
    });
  }
  broadcastRoomPlayers(room);
  broadcastRoomList();
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = reqUrl.pathname;

  if (req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/health" || pathname === "/") {
    pruneOnlinePlayers();
    sendHttpJson(res, 200, {
      status: "ok",
      service: "nuestra-tierra-webrtc-signaling",
      active_rooms: rooms.size,
      active_collab_rooms: collabRooms.size,
      online_players: onlinePlayers.size,
      open_tickets: Array.from(ticketsStore.values()).filter((t) => t.status === "abierto").length,
      active_announcements: announcementsStore.filter((a) => a.active).length,
    });
    return;
  }

  if (req.method === "GET" && pathname === "/online") {
    const players = getOnlinePlayersList();
    sendHttpJson(res, 200, { count: players.length, players });
    return;
  }

  if (req.method === "GET" && pathname === "/announcements") {
    const active = announcementsStore.filter((a) => a.active);
    sendHttpJson(res, 200, { announcements: active });
    return;
  }

  // ── Endpoints públicos en vivo para Tickets desde el juego ──────────────
  if (req.method === "GET" && pathname === "/tickets") {
    const qPlayerId = String(parsedUrl.searchParams.get("player_id") || "").trim();
    const qEmail = String(parsedUrl.searchParams.get("player_email") || "").trim().toLowerCase();
    const qIds = String(parsedUrl.searchParams.get("ids") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const idSet = new Set(qIds);
    const list = Array.from(ticketsStore.values())
      .filter((t) => {
        if (idSet.has(t.id)) return true;
        if (qPlayerId && String(t.player_id || "") === qPlayerId) return true;
        if (qEmail && String(t.player_email || "").trim().toLowerCase() === qEmail) return true;
        return false;
      })
      .sort((a, b) => b.updated_at - a.updated_at)
      .map(serializeTicket);
    sendHttpJson(res, 200, { ok: true, tickets: list });
    return;
  }

  const pubGetMatch = pathname.match(/^\/tickets\/([^/]+)$/);
  if (req.method === "GET" && pubGetMatch) {
    const ticketId = decodeURIComponent(pubGetMatch[1]);
    const ticket = ticketsStore.get(ticketId);
    if (!ticket) {
      sendHttpJson(res, 404, { ok: false, error: `Ticket ${ticketId} no encontrado.` });
      return;
    }
    sendHttpJson(res, 200, { ok: true, ticket: serializeTicket(ticket) });
    return;
  }

  if (req.method === "POST" && pathname === "/tickets") {
    try {
      const data = await readJsonBody(req);
      const msg = String(data.message || "").trim();
      if (!msg) {
        sendHttpJson(res, 400, { ok: false, error: "El mensaje del ticket no puede estar vacío." });
        return;
      }
      const ticket = crearTicketEnVivo(data, null);
      sendHttpJson(res, 200, { ok: true, ticket_id: ticket.id, ticket: serializeTicket(ticket) });
    } catch (e) {
      sendHttpJson(res, 400, { ok: false, error: e.message || "Error creando ticket." });
    }
    return;
  }

  const pubMsgMatch = pathname.match(/^\/tickets\/([^/]+)\/message$/);
  if (req.method === "POST" && pubMsgMatch) {
    try {
      const ticketId = decodeURIComponent(pubMsgMatch[1]);
      const ticket = ticketsStore.get(ticketId);
      if (!ticket) {
        sendHttpJson(res, 404, { ok: false, error: `Ticket ${ticketId} no encontrado.` });
        return;
      }
      const data = await readJsonBody(req);
      const msg = String(data.message || "").trim().slice(0, 1000);
      if (!msg) {
        sendHttpJson(res, 400, { ok: false, error: "El mensaje no puede estar vacío." });
        return;
      }
      ticket.updated_at = Date.now();
      ticket.messages.push({
        id: `msg-${Date.now()}`,
        sender: "player",
        author: ticket.player_name,
        text: msg,
        ts: Date.now(),
      });
      saveTicketsToDisk();
      if (ticket.discord_channel_id) {
        sendDiscordChannelMessage(ticket.discord_channel_id, {
          content: `**${ticket.player_name}** (en juego): ${msg}`,
        });
      }
      sendHttpJson(res, 200, { ok: true, ticket: serializeTicket(ticket) });
    } catch (e) {
      sendHttpJson(res, 400, { ok: false, error: e.message || "Error enviando mensaje." });
    }
    return;
  }

  // ── Endpoints Administrativos (/admin/*) ────────────────────────────────
  if (pathname.startsWith("/admin/")) {
    if (!isAdminAuthorized(req)) {
      sendHttpJson(res, 401, {
        ok: false,
        error: ADMIN_API_KEY
          ? "Clave X-Admin-Key inválida o ausente."
          : "Acceso admin restringido a localhost hasta definir ADMIN_API_KEY.",
      });
      return;
    }

    try {
      if (req.method === "GET" && pathname === "/admin/status") {
        pruneOnlinePlayers();
        const activeRooms = Array.from(rooms.values()).map((r) => serializeRoomSummary(r));
        const activeCollab = Array.from(collabRooms.values()).map((r) => serializeCollabSummary(r));
        const tickets = Array.from(ticketsStore.values()).sort((a, b) => b.updated_at - a.updated_at);
        sendHttpJson(res, 200, {
          ok: true,
          ts: Date.now(),
          uptime_sec: Math.round(process.uptime()),
          ws_clients: wss.clients.size,
          chat_clients: chatClients.size,
          online_players: getOnlinePlayersList(),
          rooms: activeRooms,
          collab_rooms: activeCollab,
          open_tickets: tickets.filter((t) => t.status === "abierto").length,
          total_tickets: tickets.length,
          announcements_count: announcementsStore.filter((a) => a.active).length,
          global_chat_history: globalChatHistory.slice(-25),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/admin/announcements") {
        sendHttpJson(res, 200, { ok: true, announcements: announcementsStore });
        return;
      }

      if (req.method === "POST" && pathname === "/admin/announcements") {
        const data = await readJsonBody(req);
        const title = String(data.title || "Anuncio Oficial").trim().slice(0, 80);
        const message = String(data.message || "").trim().slice(0, 400);
        if (!message) {
          sendHttpJson(res, 400, { ok: false, error: "El mensaje del anuncio es obligatorio." });
          return;
        }
        const entry = {
          id: `ann-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          title,
          message,
          kind: String(data.kind || "banner").slice(0, 24),
          priority: String(data.priority || "normal").slice(0, 20),
          duration_sec: Math.max(3, Math.min(300, Number(data.duration_sec || 12))),
          author: String(data.author || "Staff NT").trim().slice(0, 32),
          active: data.active !== false,
          created_at: Date.now(),
        };
        announcementsStore.unshift(entry);
        if (announcementsStore.length > MAX_ANNOUNCEMENTS) {
          announcementsStore.pop();
        }
        if (entry.active) {
          broadcastAllWs({ type: "server_announcement", announcement: entry });
          const embedPayload = {
            embeds: [{
              title: entry.title,
              description: entry.message,
              color: discordEmbedColor(entry.priority),
              fields: [
                { name: "Tipo", value: entry.kind, inline: true },
                { name: "Prioridad", value: entry.priority, inline: true },
                { name: "Publicado por", value: entry.author, inline: true },
              ],
              footer: { text: "Nuestra Tierra 2.0 • Anuncio Oficial" },
              timestamp: new Date(entry.created_at).toISOString(),
            }],
          };
          if (process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK) {
            entry.discord_sent = await sendDiscordWebhook(process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK, embedPayload);
          } else if (process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID) {
            entry.discord_sent = await sendDiscordChannelMessage(process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID, embedPayload);
          } else {
            entry.discord_sent = false;
          }
        }
        sendHttpJson(res, 201, { ok: true, announcement: entry });
        return;
      }

      if (req.method === "GET" && pathname === "/admin/discord/status") {
        sendHttpJson(res, 200, { ok: true, discord: getDiscordConfigStatus() });
        return;
      }

      if (req.method === "POST" && pathname === "/admin/discord/test") {
        const data = await readJsonBody(req);
        const target = String(data.target || "announcements");
        const payload = {
          embeds: [{
            title: "Prueba de Conexión — Nuestra Tierra 2.0",
            description: "El servidor de señalización está conectado correctamente con Discord.",
            color: 0xe0ad47,
            timestamp: new Date().toISOString(),
          }],
        };
        let sent = false;
        if (target === "support" && process.env.DISCORD_SUPPORT_WEBHOOK) {
          sent = await sendDiscordWebhook(process.env.DISCORD_SUPPORT_WEBHOOK, payload);
        } else if (target === "logs" && process.env.DISCORD_LOGS_WEBHOOK) {
          sent = await sendDiscordWebhook(process.env.DISCORD_LOGS_WEBHOOK, payload);
        } else if (process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK) {
          sent = await sendDiscordWebhook(process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK, payload);
        } else if (process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID) {
          sent = await sendDiscordChannelMessage(process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID, payload);
        }
        sendHttpJson(res, sent ? 200 : 400, {
          ok: sent,
          error: sent ? null : "No hay webhook o canal configurado para esta prueba en el servidor.",
          discord: getDiscordConfigStatus(),
        });
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/admin/announcements/")) {
        const id = pathname.replace("/admin/announcements/", "").trim();
        const idx = announcementsStore.findIndex((a) => a.id === id);
        if (idx === -1) {
          sendHttpJson(res, 404, { ok: false, error: "Anuncio no encontrado." });
          return;
        }
        announcementsStore.splice(idx, 1);
        sendHttpJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/admin/tickets") {
        const list = Array.from(ticketsStore.values())
          .sort((a, b) => b.updated_at - a.updated_at)
          .map(serializeTicket);
        sendHttpJson(res, 200, { ok: true, tickets: list });
        return;
      }

      const replyMatch = pathname.match(/^\/admin\/tickets\/([^/]+)\/reply$/);
      if (req.method === "POST" && replyMatch) {
        const ticketId = decodeURIComponent(replyMatch[1]);
        const ticket = ticketsStore.get(ticketId);
        if (!ticket) {
          sendHttpJson(res, 404, { ok: false, error: `Ticket ${ticketId} no encontrado.` });
          return;
        }
        const data = await readJsonBody(req);
        const message = String(data.message || "").trim().slice(0, 1000);
        const staffName = String(data.staff_name || "SOPORTE NT").trim().slice(0, 36);
        if (!message) {
          sendHttpJson(res, 400, { ok: false, error: "El mensaje no puede estar vacío." });
          return;
        }
        const msgObj = {
          id: `msg-${Date.now()}`,
          sender: "staff",
          author: staffName,
          text: message,
          ts: Date.now(),
        };
        ticket.messages.push(msgObj);
        ticket.updated_at = Date.now();
        if (ticket.status === "abierto") ticket.status = "en_proceso";
        saveTicketsToDisk();
        if (ticket.ws && ticket.ws.readyState === WebSocket.OPEN) {
          sendJson(ticket.ws, {
            action: "staff_reply",
            ticket_id: ticketId,
            staff_name: staffName,
            message,
          });
        }
        if (ticket.discord_channel_id) {
          sendDiscordChannelMessage(ticket.discord_channel_id, {
            content: `**[${staffName}]** (desde Panel Admin): ${message}`,
          });
        }
        sendHttpJson(res, 200, { ok: true, ticket: serializeTicket(ticket) });
        return;
      }

      const closeMatch = pathname.match(/^\/admin\/tickets\/([^/]+)\/close$/);
      if (req.method === "POST" && closeMatch) {
        const ticketId = decodeURIComponent(closeMatch[1]);
        const ticket = ticketsStore.get(ticketId);
        if (!ticket) {
          sendHttpJson(res, 404, { ok: false, error: `Ticket ${ticketId} no encontrado.` });
          return;
        }
        const data = await readJsonBody(req);
        const by = String(data.by || "Staff NT").trim().slice(0, 36);
        ticket.status = "cerrado";
        ticket.updated_at = Date.now();
        saveTicketsToDisk();
        if (ticket.ws && ticket.ws.readyState === WebSocket.OPEN) {
          sendJson(ticket.ws, { action: "ticket_closed", ticket_id: ticketId, by });
        }
        if (ticket.discord_channel_id) {
          sendDiscordChannelMessage(ticket.discord_channel_id, {
            content: `Ticket **${ticketId}** cerrado por **${by}** desde el Panel Admin.`,
          });
        }
        sendHttpJson(res, 200, { ok: true, ticket: serializeTicket(ticket) });
        return;
      }

      
      
      
      if (req.method === "POST" && pathname === "/admin/notifications") {
        const d = await readJsonBody(req);
        const item = {
          id: String(d.id || ("NOTIF-" + Date.now())),
          title: String(d.title || "").slice(0, 120),
          message: String(d.message || "").slice(0, 1200),
          image_url: String(d.image_url || "").slice(0, 500),
          badge: String(d.badge || "AVISO").slice(0, 30),
          play_sound: d.play_sound !== false,
          show_on_web: d.show_on_web !== false,
          show_on_game: d.show_on_game !== false,
          active: d.active !== false,
          created_at: d.created_at || Date.now(),
        };
        notificationsList = [item, ...notificationsList.filter((x) => x.id !== item.id)];
        saveNotifs();
        sendHttpJson(res, 200, { ok: true, notification: item });
        return;
      }
      const notifDelMatch = pathname.match(/^\/admin\/notifications\/([^/]+)$/);
      if (notifDelMatch && req.method === "DELETE") {
        const nid = decodeURIComponent(notifDelMatch[1]);
        notificationsList = notificationsList.filter((x) => x.id !== nid);
        saveNotifs();
        sendHttpJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/admin/config") {
        sendHttpJson(res, 200, { ok: true, config: remoteConfig });
        return;
      }
      if (req.method === "PUT" && pathname === "/admin/config") {
        const data = await readJsonBody(req);
        remoteConfig = {
          ...remoteConfig,
          ...(data.min_version !== undefined ? { min_version: String(data.min_version).slice(0, 24) } : {}),
          ...(data.game_maintenance !== undefined ? { game_maintenance: Boolean(data.game_maintenance) } : {}),
          ...(data.maintenance_msg !== undefined ? { maintenance_msg: String(data.maintenance_msg).slice(0, 240) } : {}),
          ...(data.xp_multiplier !== undefined ? { xp_multiplier: Math.max(0.5, Math.min(10, Number(data.xp_multiplier) || 1)) } : {}),
          ...(data.money_multiplier !== undefined ? { money_multiplier: Math.max(0.5, Math.min(10, Number(data.money_multiplier) || 1)) } : {}),
          ...(data.welcome_msg !== undefined ? { welcome_msg: String(data.welcome_msg).slice(0, 240) } : {}),
        };
        saveRemoteConfig();
        sendHttpJson(res, 200, { ok: true, config: remoteConfig });
        return;
      }
      if (req.method === "GET" && pathname === "/admin/anticheat") {
        sendHttpJson(res, 200, { ok: true, alerts: anticheatAlerts });
        return;
      }
      if (req.method === "GET" && pathname === "/admin/chat") {
        sendHttpJson(res, 200, { ok: true, messages: globalChatHistory });
        return;
      }
      const roomMsgMatch = pathname.match(/^\/admin\/rooms\/([^/]+)\/message$/);
      if (roomMsgMatch && req.method === "POST") {
        const code = decodeURIComponent(roomMsgMatch[1]).toUpperCase();
        const data = await readJsonBody(req);
        const room = rooms.get(code);
        if (!room) { sendHttpJson(res, 404, { ok: false, error: "Sala no encontrada" }); return; }
        const text = String(data.message || "").trim().slice(0, 200);
        for (const p of room.peers.values()) {
          if (p.ws && p.ws.readyState === WebSocket.OPEN) {
            sendJson(p.ws, { type: "admin_room_notice", room: code, message: text });
          }
        }
        sendHttpJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/admin/bans") {
        const now = Date.now();
        const list = [];
        for (const [id, b] of bansStore.entries()) {
          if (b.expires_at && Number(b.expires_at) <= now) continue;
          list.push(b);
        }
        list.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
        sendHttpJson(res, 200, { ok: true, bans: list });
        return;
      }

      if (req.method === "POST" && pathname === "/admin/moderation/action") {
        const data = await readJsonBody(req);
        const pid = String(data.player_id || "").trim();
        const pname = String(data.player_name || "Jugador").trim();
        const type = String(data.type || "warn").trim();
        const message = String(data.message || "").trim().slice(0, 300);
        const by = String(data.by || "Staff NT").trim();
        const durHours = data.duration_hours !== undefined && data.duration_hours !== null ? Number(data.duration_hours) : null;
        if (!pid) { sendHttpJson(res, 400, { ok: false, error: "player_id requerido" }); return; }

        if (type === "ban") {
          const expiresAt = (durHours && durHours > 0) ? Date.now() + durHours * 3600 * 1000 : null;
          const banObj = {
            id: pid,
            name: pname,
            reason: message || "Incumplimiento de normas",
            duration_hours: durHours,
            expires_at: expiresAt,
            banned_by: by,
            created_at: Date.now(),
          };
          bansStore.set(pid, banObj);
          saveBans();
          sendHttpJson(res, 200, { ok: true, ban: banObj });
          return;
        }

        const q = pendingModActions.get(pid) || [];
        q.push({ type, message: message || (type === "kick" ? "Expulsado por el Staff." : "Advertencia del Staff."), by, ts: Date.now() });
        pendingModActions.set(pid, q);
        sendHttpJson(res, 200, { ok: true });
        return;
      }

      const banIdMatch = pathname.match(/^\/admin\/bans\/([^/]+)$/);
      if (banIdMatch && req.method === "PATCH") {
        const bid = decodeURIComponent(banIdMatch[1]);
        const b = bansStore.get(bid);
        if (!b) { sendHttpJson(res, 404, { ok: false, error: "Baneo no encontrado" }); return; }
        const data = await readJsonBody(req);
        if (data.reason !== undefined) b.reason = String(data.reason).trim().slice(0, 300);
        if (data.duration_hours !== undefined) {
          const h = data.duration_hours === null ? null : Number(data.duration_hours);
          b.duration_hours = h;
          b.expires_at = (h && h > 0) ? Date.now() + h * 3600 * 1000 : null;
        }
        saveBans();
        sendHttpJson(res, 200, { ok: true, ban: b });
        return;
      }
      if (banIdMatch && req.method === "DELETE") {
        const bid = decodeURIComponent(banIdMatch[1]);
        bansStore.delete(bid);
        saveBans();
        sendHttpJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/admin/chat/broadcast") {
        const data = await readJsonBody(req);
        const text = String(data.text || "").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX_LEN);
        const fromName = String(data.staff_name || "STAFF NT").trim().slice(0, 32);
        if (!text) {
          sendHttpJson(res, 400, { ok: false, error: "El mensaje no puede estar vacío." });
          return;
        }
        const msgEntry = {
          id: `${Date.now()}-${Math.floor(Math.random() * 10000)}`,
          from_id: "staff-admin",
          from_name: fromName,
          from_numero_id: 0,
          is_staff: true,
          text,
          ts: Date.now(),
        };
        globalChatHistory.push(msgEntry);
        if (globalChatHistory.length > MAX_GLOBAL_CHAT_HISTORY) {
          globalChatHistory.shift();
        }
        broadcastChat({ type: "chat_global_msg", message: msgEntry });
        sendHttpJson(res, 200, { ok: true, message: msgEntry });
        return;
      }

      const roomCloseMatch = pathname.match(/^\/admin\/rooms\/([^/]+)\/close$/);
      if (req.method === "POST" && roomCloseMatch) {
        const code = decodeURIComponent(roomCloseMatch[1]).toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          sendHttpJson(res, 404, { ok: false, error: `Sala ${code} no encontrada.` });
          return;
        }
        for (const peer of room.peers.values()) {
          peer.ws.roomCode = null;
          peer.ws.peerId = null;
          sendJson(peer.ws, {
            type: "room_closed",
            reason: "Sala cerrada por administración.",
          });
        }
        rooms.delete(code);
        broadcastRoomList();
        sendHttpJson(res, 200, { ok: true, closed: code });
        return;
      }

      sendHttpJson(res, 404, { ok: false, error: "Ruta admin no encontrada." });
      return;
    } catch (err) {
      sendHttpJson(res, 400, { ok: false, error: err && err.message ? err.message : "Error de solicitud" });
      return;
    }
  }

  
  
  if (req.method === "GET" && pathname === "/notifications/active") {
    const active = notificationsList.filter((n) => n.active !== false);
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify({ ok: true, notifications: active }));
    return;
  }

  if (req.method === "GET" && pathname === "/config") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, config: remoteConfig }));
    return;
  }
  if (req.method === "POST" && pathname === "/anticheat/alert") {
    let body = "";
    req.on("data", (c) => { if (body.length < 4096) body += c; });
    req.on("end", () => {
      try {
        const d = JSON.parse(body || "{}");
        anticheatAlerts.unshift({
          id: "AC-" + Date.now(),
          player_id: String(d.player_id || ""),
          player_name: String(d.player_name || "Jugador"),
          reason: String(d.reason || "Anomalía detectada"),
          detail: String(d.detail || ""),
          severity: String(d.severity || "alta"),
          ts: Date.now(),
        });
        if (anticheatAlerts.length > 100) anticheatAlerts.length = 100;
        saveAnticheat();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        res.writeHead(400);
        res.end("Bad JSON");
      }
    });
    return;
  }

  if (req.method === "POST" && pathname === "/presence") {
    let body = "";
    req.on("data", (chunk) => {
      if (body.length < 2048) body += chunk;
    });
    req.on("end", () => {
      try {
        const data = JSON.parse(body || "{}");
        const id = String(data.id || "").trim().slice(0, 64);
        const name = String(data.name || "Conductor").trim().slice(0, 32) || "Conductor";
        if (id) {
          onlinePlayers.set(id, {
            id,
            name,
            level: Math.max(0, Number(data.level || 0)),
            discord: String(data.discord || "").trim().slice(0, 36),
            provider: String(data.provider || "").trim().slice(0, 32),
            status: String(data.status || "En menu").trim().slice(0, 32),
            avatarUrl: String(data.avatar_url || "").trim().slice(0, 300),
            lastSeen: Date.now(),
          });
        }
        const players = getOnlinePlayersList();
        res.writeHead(200, { "Content-Type": "application/json" });
        const activeBan = id ? getActiveBan(id) : null;
        const actions = id ? (pendingModActions.get(id) || []) : [];
        if (id && actions.length) pendingModActions.delete(id);
        res.end(JSON.stringify({ ok: true, count: players.length, players, ban: activeBan, actions }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "JSON inválido" }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

const MAX_GLOBAL_CHAT_HISTORY = 35;
const MAX_ROOM_CHAT_HISTORY = 35;
const CHAT_MAX_LEN = 180;
const CHAT_RATE_LIMIT_MS = 1200;
const chatClients = new Map(); // userId -> ws
const globalChatHistory = [];
const roomChatHistory = new Map(); // roomCode -> Array[msg]

function broadcastChat(payload, excludeWs = null) {
  const raw = JSON.stringify(payload);
  for (const clientWs of chatClients.values()) {
    if (clientWs !== excludeWs && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(raw);
    }
  }
}

function broadcastRoomChat(roomCode, payload, excludeWs = null) {
  if (!roomCode) return;
  const raw = JSON.stringify(payload);
  for (const clientWs of chatClients.values()) {
    if (clientWs !== excludeWs && clientWs.chatRoomCode === roomCode && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(raw);
    }
  }
}

function removeClientFromChat(ws) {
  const userId = ws.chatUserId;
  if (!userId) return;
  ws.chatUserId = null;
  if (chatClients.get(userId) === ws) {
    chatClients.delete(userId);
    broadcastChat({ type: "chat_user_offline", user_id: userId });
  }
}

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.roomCode = null;
  ws.peerId = null;
  ws.chatUserId = null;
  ws.chatUserName = "";
  ws.chatNumeroId = 0;
  ws.chatRoomCode = "";
  ws.chatPeerId = 0;
  ws.lastChatAt = 0;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  sendJson(ws, { type: "welcome", message: "Conectado al servidor WebRTC P2P" });

  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      sendJson(ws, { type: "error", message: "JSON inválido" });
      return;
    }

    const type = String(data.type || "");
    const action = String(data.action || "");

    if (action === "ticket_create") {
      const ticket = crearTicketEnVivo(data, ws);
      sendJson(ws, { action: "ticket_created", ticket_id: ticket.id, discord_category_id: ticket.discord_category_id });
      sendJson(ws, {
        action: "ticket_reply",
        ticket_id: ticket.id,
        area: "SOPORTE NT",
        message: `Ticket ${ticket.id} registrado en vivo. Un miembro del equipo atendera tu caso.`
      });
      return;
    }

    if (action === "ticket_reconnect") {
      const ticketId = String(data.ticket_id || "");
      const existing = ticketsStore.get(ticketId);
      if (existing) {
        existing.ws = ws;
      }
      return;
    }

    if (action === "ticket_message" || action === "ticket_send_msg") {
      const ticketId = String(data.ticket_id || "");
      const msg = String(data.message || "").slice(0, 1000);
      console.log(`[Soporte] Mensaje en ${ticketId}: ${msg}`);
      const existing = ticketsStore.get(ticketId);
      if (existing) {
        existing.ws = ws;
        existing.updated_at = Date.now();
        existing.messages.push({
          id: `msg-${Date.now()}`,
          sender: "player",
          author: existing.player_name,
          text: msg,
          ts: Date.now(),
        });
        saveTicketsToDisk();
        if (existing.discord_channel_id) {
          sendDiscordChannelMessage(existing.discord_channel_id, {
            content: `**${existing.player_name}** (en juego): ${msg}`,
          });
        }
      }
      sendJson(ws, {
        action: "staff_reply",
        ticket_id: ticketId,
        staff_name: "SOPORTE NT",
        message: "Mensaje recibido y anexado a tu ticket " + ticketId + "."
      });
      return;
    }

    if (action === "ticket_close") {
      const ticketId = String(data.ticket_id || "");
      const existing = ticketsStore.get(ticketId);
      if (existing) {
        existing.status = "cerrado";
        existing.updated_at = Date.now();
        saveTicketsToDisk();
      }
      sendJson(ws, { action: "ticket_closed", ticket_id: ticketId, by: "Usuario" });
      return;
    }

    if (type === "list_rooms") {
      const list = [];
      for (const room of rooms.values()) {
        if (!room.started) {
          list.push(serializeRoomSummary(room));
        }
      }
      sendJson(ws, { type: "room_list", rooms: list });
      return;
    }

    if (type === "create_room") {
      removeClientFromRoom(ws);

      const code = generateRoomCode();
      const playerName = String(data.player_name || "Anfitrión").slice(0, 24);
      const roomName = String(data.room_name || `Sala de ${playerName}`).slice(0, 40);
      const mapName = String(data.map_name || "Principal").slice(0, 40);
      const mapId = String(data.map_id || "").slice(0, 80);

      const room = {
        code,
        name: roomName,
        hostId: 1,
        nextPeerId: 2,
        started: false,
        mapName,
        mapId,
        peers: new Map(),
      };

      room.peers.set(1, { peerId: 1, name: playerName, ws });
      rooms.set(code, room);

      ws.roomCode = code;
      ws.peerId = 1;

      sendJson(ws, {
        type: "room_created",
        code,
        peer_id: 1,
        room: serializeRoomSummary(room),
        players: getPlayersDictionary(room),
      });
      broadcastRoomList();
      return;
    }

    if (type === "join_room") {
      removeClientFromRoom(ws);

      const code = String(data.code || "").trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        sendJson(ws, { type: "error", message: `No existe ninguna sala con el código ${code}.` });
        return;
      }
      if (room.started) {
        sendJson(ws, { type: "error", message: "La partida ya está en curso." });
        return;
      }
      if (room.peers.size >= MAX_PLAYERS_PER_ROOM) {
        sendJson(ws, { type: "error", message: "La sala está llena (máximo 5 jugadores)." });
        return;
      }

      const peerId = room.nextPeerId++;
      const playerName = String(data.player_name || `Jugador ${peerId}`).slice(0, 24);

      const existingPeers = [];
      for (const [id, peer] of room.peers.entries()) {
        existingPeers.push({ peer_id: id, name: peer.name });
      }

      room.peers.set(peerId, { peerId, name: playerName, ws });
      ws.roomCode = code;
      ws.peerId = peerId;

      sendJson(ws, {
        type: "room_joined",
        code,
        peer_id: peerId,
        room: serializeRoomSummary(room),
        existing_peers: existingPeers,
        players: getPlayersDictionary(room),
      });

      for (const [id, peer] of room.peers.entries()) {
        if (id !== peerId) {
          sendJson(peer.ws, {
            type: "peer_connected",
            peer_id: peerId,
            name: playerName,
          });
        }
      }

      broadcastRoomPlayers(room);
      broadcastRoomList();
      return;
    }

    if (type === "leave_room") {
      removeClientFromRoom(ws, true);
      return;
    }

    if (type === "start_game") {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.peerId !== room.hostId) {
        sendJson(ws, { type: "error", message: "Solo el anfitrión puede iniciar la partida." });
        return;
      }
      room.started = true;
      const scene = String(data.scene || "res://mundo/principal/PrincipalMultijugador.tscn");
      const mapName = String(data.map_name || room.mapName || "");
      const mapId = String(data.map_id || room.mapId || "");
      const mapPath = String(data.map_path || "");
      for (const peer of room.peers.values()) {
        sendJson(peer.ws, {
          type: "game_started",
          scene,
          map_name: mapName,
          map_id: mapId,
          map_path: mapPath,
        });
      }
      broadcastRoomList();
      return;
    }

    if (type === "offer" || type === "answer" || type === "candidate") {
      const room = rooms.get(ws.roomCode);
      if (!room || !ws.peerId) return;

      const targetId = Number(data.target_id);
      const targetPeer = room.peers.get(targetId);
      if (!targetPeer) return;

      sendJson(targetPeer.ws, {
        type,
        from_id: ws.peerId,
        sdp: data.sdp,
        media: data.media,
        index: data.index,
        name: data.name,
      });
      return;
    }

    // ── MODO EDITOR DE MAPAS COLABORATIVO ONLINE ───────────────────────
    if (type === "collab_list") {
      const list = [];
      for (const r of collabRooms.values()) {
        list.push(serializeCollabSummary(r));
      }
      sendJson(ws, { type: "collab_rooms", rooms: list });
      return;
    }

    if (type === "collab_create") {
      removeClientFromCollab(ws);
      const preferred = String(data.preferred_code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
      const userId = String(data.user_id || "").trim().slice(0, 64);
      const playerName = String(data.player_name || "Creador").slice(0, 28);
      const discord = String(data.discord || "").slice(0, 36);
      const avatarUrl = String(data.avatar_url || "").slice(0, 300);
      const projectName = String(data.project_name || "Proyecto Online").slice(0, 48);
      const snapshot = data.snapshot && typeof data.snapshot === "object" ? data.snapshot : {};

      // Si el host se reconecta durante el periodo de gracia, conservar la sala y sus editores
      if (preferred.length >= 4 && collabRooms.has(preferred)) {
        const existing = collabRooms.get(preferred);
        if (existing && existing.graceTimer) {
          clearTimeout(existing.graceTimer);
          existing.graceTimer = null;
          existing.peers.set(existing.hostId, {
            peerId: existing.hostId,
            userId,
            name: playerName,
            color: COLLAB_COLORS[0],
            discord,
            avatarUrl,
            ws,
          });
          ws.collabCode = preferred;
          ws.collabPeerId = existing.hostId;
          sendJson(ws, {
            type: "collab_created",
            code: preferred,
            peer_id: existing.hostId,
            project_name: existing.projectName,
            revision: existing.revision,
            peers: serializeCollabPeers(existing),
            chat_history: existing.chatHistory || [],
          });
          return;
        }
      }

      const code = (preferred.length >= 4 && !collabRooms.has(preferred) && !rooms.has(preferred))
        ? preferred
        : generateCollabCode();
      const room = {
        code,
        projectName,
        hostId: 1,
        nextPeerId: 2,
        revision: 1,
        locked: false,
        graceTimer: null,
        bannedKeys: new Set(),
        chatHistory: [],
        terrainPatches: [],
        snapshot,
        peers: new Map(),
      };
      room.peers.set(1, { peerId: 1, userId, name: playerName, color: COLLAB_COLORS[0], discord, avatarUrl, ws });
      collabRooms.set(code, room);
      ws.collabCode = code;
      ws.collabPeerId = 1;

      sendJson(ws, {
        type: "collab_created",
        code,
        peer_id: 1,
        project_name: projectName,
        revision: room.revision,
        peers: serializeCollabPeers(room),
        chat_history: room.chatHistory,
      });
      return;
    }

    if (type === "collab_join") {
      removeClientFromCollab(ws);
      const code = String(data.code || "").trim().toUpperCase();
      const room = collabRooms.get(code);
      if (!room) {
        sendJson(ws, { type: "collab_error", message: `No existe proyecto online con código ${code}.` });
        return;
      }
      const userId = String(data.user_id || "").trim().slice(0, 64);
      const playerNameCheck = String(data.player_name || "").trim().slice(0, 28);
      if (room.bannedKeys) {
        if ((userId && room.bannedKeys.has(userId.toLowerCase())) || (playerNameCheck && room.bannedKeys.has(playerNameCheck.toLowerCase()))) {
          sendJson(ws, { type: "collab_error", message: "Fuiste baneado de esta sala colaborativa." });
          return;
        }
      }
      if (room.peers.size >= MAX_EDITORS_PER_COLLAB) {
        sendJson(ws, { type: "collab_error", message: `Proyecto lleno (máximo ${MAX_EDITORS_PER_COLLAB} editores).` });
        return;
      }
      const peerId = room.nextPeerId++;
      const playerName = playerNameCheck || `Editor ${peerId}`;
      const discord = String(data.discord || "").slice(0, 36);
      const avatarUrl = String(data.avatar_url || "").slice(0, 300);
      const color = COLLAB_COLORS[(peerId - 1) % COLLAB_COLORS.length];
      room.peers.set(peerId, { peerId, userId, name: playerName, color, discord, avatarUrl, ws });
      ws.collabCode = code;
      ws.collabPeerId = peerId;

      const peersList = serializeCollabPeers(room);
      sendJson(ws, {
        type: "collab_joined",
        code,
        peer_id: peerId,
        project_name: room.projectName,
        revision: room.revision,
        snapshot: room.snapshot,
        terrain_patches: room.terrainPatches || [],
        chat_history: room.chatHistory || [],
        peers: peersList,
      });

      for (const [id, peer] of room.peers.entries()) {
        if (id !== peerId) {
          sendJson(peer.ws, {
            type: "collab_peer_joined",
            peer_id: peerId,
            name: playerName,
            color,
            peers: peersList,
          });
        }
      }
      return;
    }

    if (type === "collab_sync") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || !ws.collabPeerId) return;
      if (!data.snapshot || typeof data.snapshot !== "object") return;
      const sender = room.peers.get(ws.collabPeerId);
      room.snapshot = data.snapshot;
      room.revision += 1;
      const summary = String(data.summary || "Actualizó el mapa").slice(0, 64);

      for (const [id, peer] of room.peers.entries()) {
        if (id !== ws.collabPeerId) {
          sendJson(peer.ws, {
            type: "collab_state_updated",
            from_id: ws.collabPeerId,
            from_name: sender ? sender.name : "Editor",
            revision: room.revision,
            summary,
            snapshot: room.snapshot,
          });
        }
      }
      sendJson(ws, { type: "collab_sync_ack", revision: room.revision });
      return;
    }

    if (type === "collab_patch") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || !ws.collabPeerId) return;
      if (room.locked && ws.collabPeerId !== room.hostId) {
        sendJson(ws, { type: "collab_error", message: "El anfitrión pausó las ediciones temporalmente." });
        return;
      }
      const category = String(data.category || "").slice(0, 32);
      if (!category) return;
      const sender = room.peers.get(ws.collabPeerId);
      const summary = String(data.summary || "Editó el mapa").slice(0, 64);
      if (category === "vias" && data.payload && typeof data.payload === "object") {
        if (data.payload.vias !== undefined) room.snapshot.carreteras = data.payload.vias;
        if (data.payload.equip !== undefined) room.snapshot.equipamiento_vias = data.payload.equip;
      } else if (category === "terreno") {
        if (Array.isArray(data.payload)) {
          if (!room.terrainPatches) room.terrainPatches = [];
          room.terrainPatches.push(data.payload);
          if (room.terrainPatches.length > 40) room.terrainPatches.shift();
        }
      } else {
        room.snapshot[category] = data.payload;
      }
      room.revision += 1;
      for (const [id, peer] of room.peers.entries()) {
        if (id !== ws.collabPeerId) {
          sendJson(peer.ws, {
            type: "collab_patch_received",
            from_id: ws.collabPeerId,
            from_name: sender ? sender.name : "Editor",
            revision: room.revision,
            category,
            payload: data.payload,
            summary,
          });
        }
      }
      sendJson(ws, { type: "collab_sync_ack", revision: room.revision });
      return;
    }

    if (type === "collab_lock") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || ws.collabPeerId !== room.hostId) return;
      room.locked = Boolean(data.locked);
      for (const peer of room.peers.values()) {
        sendJson(peer.ws, { type: "collab_lock_changed", locked: room.locked });
      }
      return;
    }

    if (type === "collab_kick") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || ws.collabPeerId !== room.hostId) return;
      const targetId = Number(data.target_peer_id);
      if (!targetId || targetId === room.hostId) return;
      const target = room.peers.get(targetId);
      if (!target) return;
      sendJson(target.ws, { type: "collab_kicked", reason: "El anfitrión te retiró del proyecto." });
      removeClientFromCollab(target.ws, true);
      return;
    }

    if (type === "collab_ban") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || ws.collabPeerId !== room.hostId) return;
      const targetId = Number(data.target_peer_id);
      if (!targetId || targetId === room.hostId) return;
      const target = room.peers.get(targetId);
      if (!target) return;
      if (!room.bannedKeys) room.bannedKeys = new Set();
      if (target.userId) room.bannedKeys.add(String(target.userId).toLowerCase());
      if (target.name) room.bannedKeys.add(String(target.name).toLowerCase());
      sendJson(target.ws, { type: "collab_kicked", reason: "Fuiste baneado de esta sala por el anfitrión." });
      removeClientFromCollab(target.ws, true);
      sendJson(ws, { type: "collab_banned_list", count: room.bannedKeys.size, banned_name: target.name });
      return;
    }

    if (type === "collab_unban") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || ws.collabPeerId !== room.hostId) return;
      const key = String(data.key || "").trim().toLowerCase();
      if (key && room.bannedKeys) room.bannedKeys.delete(key);
      sendJson(ws, { type: "collab_banned_list", count: room.bannedKeys ? room.bannedKeys.size : 0 });
      return;
    }

    if (type === "collab_resync") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || !ws.collabPeerId) return;
      sendJson(ws, {
        type: "collab_state_updated",
        from_id: room.hostId,
        from_name: "Servidor",
        revision: room.revision,
        summary: "Resincronización",
        snapshot: room.snapshot,
        terrain_patches: room.terrainPatches || [],
      });
      return;
    }

    if (type === "collab_chat") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || !ws.collabPeerId) return;
      const now = Date.now();
      if (now - ws.lastChatAt < 600) {
        sendJson(ws, { type: "collab_error", message: "Espera un momento antes de enviar otro mensaje." });
        return;
      }
      const text = String(data.text || "").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX_LEN);
      if (!text) return;
      ws.lastChatAt = now;
      const sender = room.peers.get(ws.collabPeerId);
      const entry = {
        id: `${now}-${Math.floor(Math.random() * 10000)}`,
        peer_id: ws.collabPeerId,
        from_name: sender ? sender.name : "Editor",
        color: sender ? sender.color : COLLAB_COLORS[0],
        text,
        ts: now,
      };
      if (!room.chatHistory) room.chatHistory = [];
      room.chatHistory.push(entry);
      if (room.chatHistory.length > 35) room.chatHistory.shift();
      for (const peer of room.peers.values()) {
        sendJson(peer.ws, { type: "collab_chat_msg", message: entry });
      }
      return;
    }

    if (type === "collab_cursor") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || !ws.collabPeerId) return;
      const sender = room.peers.get(ws.collabPeerId);
      const payload = {
        type: "collab_cursor_updated",
        peer_id: ws.collabPeerId,
        name: sender ? sender.name : "Editor",
        color: sender ? sender.color : COLLAB_COLORS[0],
        x: Number(data.x || 0),
        y: Number(data.y || 0),
        z: Number(data.z || 0),
      };
      for (const [id, peer] of room.peers.entries()) {
        if (id !== ws.collabPeerId) sendJson(peer.ws, payload);
      }
      return;
    }

    if (type === "collab_ping") {
      sendJson(ws, { type: "collab_pong", t: Number(data.t || 0) });
      return;
    }

    if (type === "collab_ping_report") {
      const room = collabRooms.get(ws.collabCode);
      if (!room || !ws.collabPeerId) return;
      const peer = room.peers.get(ws.collabPeerId);
      if (!peer) return;
      peer.pingMs = Math.max(0, Math.min(9999, Math.round(Number(data.ping_ms || 0))));
      const peersList = serializeCollabPeers(room);
      for (const other of room.peers.values()) {
        sendJson(other.ws, { type: "collab_peers_updated", peers: peersList });
      }
      return;
    }

    if (type === "collab_leave") {
      removeClientFromCollab(ws, true);
      return;
    }

    // ── CHAT GLOBAL Y PRIVADO EN MEMORIA (CERO BASE DE DATOS) ───────────
    if (type === "chat_auth") {
      const userId = String(data.user_id || "").trim().slice(0, 64);
      const name = String(data.name || "Conductor").trim().slice(0, 32) || "Conductor";
      const numeroId = Math.max(0, Number(data.numero_id || 0));
      if (!userId) {
        sendJson(ws, { type: "chat_error", message: "ID de usuario requerido para el chat." });
        return;
      }

      if (ws.chatUserId && ws.chatUserId !== userId) {
        removeClientFromChat(ws);
      }

      const prevWs = chatClients.get(userId);
      if (prevWs && prevWs !== ws) {
        prevWs.chatUserId = null;
      }

      ws.chatUserId = userId;
      ws.chatUserName = name;
      ws.chatNumeroId = numeroId;
      if (typeof data.room_code === "string") {
        ws.chatRoomCode = data.room_code.trim().toUpperCase().slice(0, 16);
      }
      if (data.peer_id !== undefined) {
        ws.chatPeerId = Math.max(0, Number(data.peer_id || 0));
      }
      chatClients.set(userId, ws);

      onlinePlayers.set(userId, {
        id: userId,
        name,
        level: Math.max(0, Number(data.level || 0)),
        discord: String(data.discord || "").trim().slice(0, 36),
        provider: String(data.provider || "").trim().slice(0, 32),
        status: String(data.status || "En linea").trim().slice(0, 32),
        avatarUrl: String(data.avatar_url || "").trim().slice(0, 300),
        lastSeen: Date.now(),
      });

      sendJson(ws, {
        type: "chat_ready",
        user_id: userId,
        global_history: globalChatHistory,
        online_ids: Array.from(chatClients.keys()),
      });

      broadcastChat({
        type: "chat_user_online",
        user_id: userId,
        name,
        numero_id: numeroId,
      }, ws);
      return;
    }

    if (type === "chat_global_send") {
      if (!ws.chatUserId) {
        sendJson(ws, { type: "chat_error", message: "Debes iniciar sesión en el chat primero." });
        return;
      }
      const now = Date.now();
      if (now - ws.lastChatAt < CHAT_RATE_LIMIT_MS) {
        sendJson(ws, { type: "chat_rate_limited", message: "Espera un momento antes de enviar otro mensaje." });
        return;
      }
      const text = String(data.text || "").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX_LEN);
      if (!text) return;
      ws.lastChatAt = now;

      const msgEntry = {
        id: `${now}-${Math.floor(Math.random() * 10000)}`,
        from_id: ws.chatUserId,
        from_name: ws.chatUserName || "Conductor",
        from_numero_id: ws.chatNumeroId || 0,
        text,
        ts: now,
      };
      globalChatHistory.push(msgEntry);
      if (globalChatHistory.length > MAX_GLOBAL_CHAT_HISTORY) {
        globalChatHistory.shift();
      }
      broadcastChat({ type: "chat_global_msg", message: msgEntry });
      return;
    }

    if (type === "chat_private_send") {
      if (!ws.chatUserId) {
        sendJson(ws, { type: "chat_error", message: "Debes iniciar sesión en el chat primero." });
        return;
      }
      const now = Date.now();
      if (now - ws.lastChatAt < 800) {
        sendJson(ws, { type: "chat_rate_limited", message: "Espera un momento antes de enviar otro mensaje." });
        return;
      }
      const toId = String(data.to_id || "").trim().slice(0, 64);
      const text = String(data.text || "").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX_LEN);
      if (!toId || !text) return;

      const targetWs = chatClients.get(toId);
      if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
        sendJson(ws, {
          type: "chat_private_error",
          to_id: toId,
          message: "El jugador ya no está conectado.",
        });
        return;
      }
      ws.lastChatAt = now;

      const msgEntry = {
        id: `${now}-${Math.floor(Math.random() * 10000)}`,
        from_id: ws.chatUserId,
        from_name: ws.chatUserName || "Conductor",
        from_numero_id: ws.chatNumeroId || 0,
        to_id: toId,
        text,
        ts: now,
      };
      sendJson(targetWs, { type: "chat_private_msg", message: msgEntry });
      if (targetWs !== ws) {
        sendJson(ws, { type: "chat_private_msg", message: msgEntry });
      }
      return;
    }

    if (type === "chat_online_query") {
      sendJson(ws, {
        type: "chat_online_list",
        online_ids: Array.from(chatClients.keys()),
      });
      return;
    }

    if (type === "chat_room_join") {
      const code = String(data.room_code || "").trim().toUpperCase().slice(0, 16);
      ws.chatRoomCode = code;
      if (data.peer_id !== undefined) {
        ws.chatPeerId = Math.max(0, Number(data.peer_id || 0));
      }
      sendJson(ws, {
        type: "chat_room_ready",
        room_code: code,
        room_history: code ? (roomChatHistory.get(code) || []) : [],
      });
      return;
    }

    if (type === "chat_room_leave") {
      ws.chatRoomCode = "";
      ws.chatPeerId = 0;
      return;
    }

    if (type === "chat_room_send") {
      if (!ws.chatUserId) {
        sendJson(ws, { type: "chat_error", message: "Debes iniciar sesión en el chat primero." });
        return;
      }
      const code = String(data.room_code || ws.chatRoomCode || "").trim().toUpperCase().slice(0, 16);
      if (!code) {
        sendJson(ws, { type: "chat_error", message: "No estás dentro de una sala." });
        return;
      }
      ws.chatRoomCode = code;
      const now = Date.now();
      if (now - ws.lastChatAt < 700) {
        sendJson(ws, { type: "chat_rate_limited", message: "Espera un momento antes de enviar otro mensaje." });
        return;
      }
      const text = String(data.text || "").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX_LEN);
      if (!text) return;
      ws.lastChatAt = now;

      const peerId = data.from_peer_id !== undefined ? Math.max(0, Number(data.from_peer_id || 0)) : ws.chatPeerId;
      const msgId = String(data.id || `${now}-${Math.floor(Math.random() * 10000)}`).slice(0, 64);
      const msgEntry = {
        id: msgId,
        room_code: code,
        from_id: ws.chatUserId,
        from_name: ws.chatUserName || "Conductor",
        from_peer_id: peerId,
        text,
        ts: now,
      };
      let hist = roomChatHistory.get(code);
      if (!hist) {
        hist = [];
        roomChatHistory.set(code, hist);
      }
      hist.push(msgEntry);
      if (hist.length > MAX_ROOM_CHAT_HISTORY) {
        hist.shift();
      }
      broadcastRoomChat(code, { type: "chat_room_msg", message: msgEntry });
      return;
    }

    if (type === "friend_request_notify") {
      if (!ws.chatUserId) return;
      const toId = String(data.to_id || "").trim().slice(0, 64);
      const targetWs = chatClients.get(toId);
      if (targetWs && targetWs.readyState === WebSocket.OPEN) {
        sendJson(targetWs, {
          type: "friend_request_received",
          from_id: ws.chatUserId,
          from_name: ws.chatUserName || "Conductor",
        });
      }
      return;
    }
  });

  ws.on("close", () => {
    removeClientFromRoom(ws);
    removeClientFromCollab(ws);
    removeClientFromChat(ws);
  });

  ws.on("error", () => {
    removeClientFromRoom(ws);
    removeClientFromCollab(ws);
    removeClientFromChat(ws);
  });
});

// Keepalive para detectar conexiones caídas
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 45000);

wss.on("close", () => {
  clearInterval(heartbeat);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[Signaling WebRTC] Escuchando en puerto ${PORT}`);
});
