import { DurableObject } from "cloudflare:workers";

const DEFAULT_TTL_MS = 10 * 60 * 1000; // 預設 10 分鐘
const ALLOWED_TTLS = new Set([5 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000]);
const MAX_FAILS = 5;                   // 連續錯誤 5 次
const LOCK_MS = 30 * 1000;             // 鎖定 30 秒
const MAX_PENDING_AUTH_CONNECTIONS = 4;
const AUTH_TIMEOUT_MS = 5 * 1000;
const RECEIVER_TICKET_RESERVATION_MS = 10 * 1000;
const MAX_AUTH_MESSAGE_BYTES = 2048;
const MAX_WS_UPGRADES_PER_WINDOW = 30;
const WS_UPGRADE_WINDOW_MS = 10 * 60 * 1000;

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function randomToken(bytes = 24) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return btoa(String.fromCharCode(...value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hashTicket(ticket) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ticket));
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function generate6DigitCode() {
  // Rejection sampling avoids modulo bias across the 1,000,000 possible codes.
  const range = 0x100000000;
  const limit = Math.floor(range / 1000000) * 1000000;
  const buf = new Uint32Array(1);
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return String(buf[0] % 1000000).padStart(6, "0");
}

function isValidCode(code) {
  return /^\d{6}$/.test(code || "");
}

const MAX_SIGNALING_MESSAGE_BYTES = 256 * 1024;
const MAX_ICE_CANDIDATE_CHARS = 2048;
const MAX_ICE_MESSAGES_PER_WINDOW = 64;
const MAX_ICE_MESSAGES_PER_SESSION = 128;
const ICE_RATE_WINDOW_MS = 10 * 1000;

function hasOnlyKeys(value, allowedKeys) {
  return Object.keys(value).every((key) => allowedKeys.includes(key));
}

function parseSignalingMessage(data, role, iceStats, now = Date.now()) {
  if (typeof data !== "string" || data.length > MAX_SIGNALING_MESSAGE_BYTES) return null;
  if (new TextEncoder().encode(data).byteLength > MAX_SIGNALING_MESSAGE_BYTES) return null;

  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.type !== "string") return null;

  if (msg.type === "cancel") {
    return role === "sender" && hasOnlyKeys(msg, ["type"]) ? msg : null;
  }
  if (msg.type === "burn") {
    return role === "receiver" && hasOnlyKeys(msg, ["type"]) ? msg : null;
  }
  if (msg.type === "offer" || msg.type === "answer") {
    const expectedRole = msg.type === "offer" ? "sender" : "receiver";
    const sdp = msg.sdp;
    if (
      role !== expectedRole ||
      !hasOnlyKeys(msg, ["type", "sdp"]) ||
      !sdp || typeof sdp !== "object" || Array.isArray(sdp) ||
      !hasOnlyKeys(sdp, ["type", "sdp"]) ||
      sdp.type !== msg.type ||
      typeof sdp.sdp !== "string" ||
      sdp.sdp.length === 0 ||
      sdp.sdp.length > MAX_SIGNALING_MESSAGE_BYTES
    ) return null;
    return msg;
  }
  if (msg.type === "ice") {
    const candidate = msg.candidate;
    if (
      !hasOnlyKeys(msg, ["type", "candidate"]) ||
      !candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
      !hasOnlyKeys(candidate, ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"]) ||
      typeof candidate.candidate !== "string" ||
      candidate.candidate.length > MAX_ICE_CANDIDATE_CHARS ||
      (candidate.sdpMid !== undefined && candidate.sdpMid !== null &&
        (typeof candidate.sdpMid !== "string" || candidate.sdpMid.length > 256)) ||
      (candidate.sdpMLineIndex !== undefined && candidate.sdpMLineIndex !== null &&
        (!Number.isSafeInteger(candidate.sdpMLineIndex) || candidate.sdpMLineIndex < 0 || candidate.sdpMLineIndex > 65535)) ||
      (candidate.usernameFragment !== undefined && candidate.usernameFragment !== null &&
        (typeof candidate.usernameFragment !== "string" || candidate.usernameFragment.length > 256))
    ) return null;

    if (now - iceStats.windowStartedAt >= ICE_RATE_WINDOW_MS) {
      iceStats.windowStartedAt = now;
      iceStats.windowCount = 0;
    }
    if (
      iceStats.windowCount >= MAX_ICE_MESSAGES_PER_WINDOW ||
      iceStats.totalCount >= MAX_ICE_MESSAGES_PER_SESSION
    ) return null;
    iceStats.windowCount += 1;
    iceStats.totalCount += 1;
    return msg;
  }
  return null;
}

async function derivePinHash(pin, salt) {
  const material = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 },
    material,
    256
  );
  return Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "*";

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(origin) });
    }

    // 1. 傳送端申請建立 6 位數房間代碼（支援效期、取後即焚、可選密碼雜湊）
    if (url.pathname === "/api/create" && request.method === "POST") {
      // Limit room creation per client IP before doing PBKDF2 work or allocating a room.
      const createIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const createLimiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(createIp));
      const createLimit = await createLimiter.fetch("https://limit/create", { method: "POST" });
      if (createLimit.status === 429) {
        return new Response(JSON.stringify({ error: "建立代碼次數過多，請稍後再試", retryAfterSec: 600 }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "600", ...corsHeaders(origin) },
        });
      }
      const body = await request.json().catch(() => ({}));
      const reqTtlMs = Number(body.ttlSec) * 1000;
      const ttlMs = ALLOWED_TTLS.has(reqTtlMs) ? reqTtlMs : DEFAULT_TTL_MS;
      const burnAfterRead = body.burnAfterRead !== false;
      const kind = body.kind === "text" ? "text" : "file";
      const rawPin = typeof body.pin === "string" ? body.pin.trim() : "";
      if (rawPin && (rawPin.length < 4 || rawPin.length > 12)) {
        return new Response(JSON.stringify({ error: "提取密碼需為 4 至 12 個字元" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
        });
      }
      const pinSalt = rawPin ? crypto.getRandomValues(new Uint8Array(16)) : null;
      const pinHash = rawPin ? await derivePinHash(rawPin, pinSalt) : "";
      const senderTicket = randomToken();
      const senderTicketHash = await hashTicket(senderTicket);

      for (let i = 0; i < 8; i++) {
        const code = generate6DigitCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const res = await stub.fetch("https://room/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, ttlMs, burnAfterRead, kind, pinHash, pinSalt: pinSalt ? Array.from(pinSalt) : null, senderTicketHash }),
        });
        if (res.status === 201) {
          return new Response(
            JSON.stringify({
              code,
              expiresInSec: ttlMs / 1000,
              burnAfterRead,
              hasPin: Boolean(pinHash),
              kind,
              senderTicket,
            }),
            {
              status: 201,
              headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
            }
          );
        }
      }
      return new Response(
        JSON.stringify({ error: "目前代碼忙碌，請稍後再試" }),
        {
          status: 503,
          headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
        }
      );
    }

    // 2. 接收端驗證 6 位數代碼與可選密碼（含 IP 限流）
    if (url.pathname === "/api/check" && request.method === "POST") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const limiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(ip));

      const limitStatus = await (await limiter.fetch("https://limit/status")).json();
      if (limitStatus.locked) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: `嘗試次數過多，請於 ${limitStatus.retryAfterSec} 秒後再試`,
            attemptsLeft: 0,
            retryAfterSec: limitStatus.retryAfterSec,
          }),
          {
            status: 429,
            headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
          }
        );
      }

      const body = await request.json().catch(() => ({}));
      const code = String(body.code || "").trim();
      const rawPin = typeof body.pin === "string" ? body.pin.trim() : "";

      if (!isValidCode(code)) {
        return new Response(
          JSON.stringify({ ok: false, error: "請輸入 6 位數字代碼" }),
          {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
          }
        );
      }

      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const roomRes = await stub.fetch("https://room/status");
      const roomData = await roomRes.json();

      if (!roomData.active || roomData.hasReceiver) {
        const failRes = await (await limiter.fetch("https://limit/fail", { method: "POST" })).json();
        return new Response(
          JSON.stringify({
            ok: false,
            error: roomData.hasReceiver ? "此代碼目前正由其他裝置接收中" : "找不到此代碼或已過期",
            attemptsLeft: failRes.attemptsLeft,
            retryAfterSec: failRes.retryAfterSec,
          }),
          {
            status: failRes.locked ? 429 : 404,
            headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
          }
        );
      }

      // 若房間設有提取密碼，先通知前端顯示密碼欄位，或驗證雜湊
      if (roomData.hasPin) {
        if (rawPin.length > 12) {
          return new Response(JSON.stringify({ ok: false, needPin: true, error: "提取密碼最多 12 個字元" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
          });
        }
        if (!rawPin) {
          return new Response(
            JSON.stringify({ ok: false, needPin: true, error: "此代碼已設密碼，請輸入提取密碼" }),
            {
              status: 401,
              headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
            }
          );
        }
        const providedHash = await derivePinHash(rawPin, new Uint8Array(roomData.pinSalt || []));
        if (!constantTimeEqual(providedHash, roomData.pinHash)) {
          const failRes = await (await limiter.fetch("https://limit/fail", { method: "POST" })).json();
          return new Response(
            JSON.stringify({
              ok: false,
              needPin: true,
              error: "提取密碼錯誤，請重新輸入",
              attemptsLeft: failRes.attemptsLeft,
              retryAfterSec: failRes.retryAfterSec,
            }),
            {
              status: failRes.locked ? 429 : 403,
              headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
            }
          );
        }
      }

      const receiverTicket = randomToken();
      const receiverTicketHash = await hashTicket(receiverTicket);
      const ticketRes = await stub.fetch("https://room/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receiverTicketHash }),
      });
      if (!ticketRes.ok) {
        return new Response(JSON.stringify({ ok: false, error: "房間已被其他裝置使用" }), {
          status: 409,
          headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
        });
      }
      await limiter.fetch("https://limit/reset", { method: "POST" });
      return new Response(
        JSON.stringify({
          ok: true,
          code,
          kind: roomData.kind,
          expiresAt: roomData.expiresAt,
          burnAfterRead: roomData.burnAfterRead,
          receiverTicket,
        }),
        {
          headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
        }
      );
    }

    // 3. 短效 TURN 憑證；長期 TURN 金鑰只保存在 Worker Secrets。
    if (url.pathname === "/api/turn-credentials" && request.method === "GET") {
      const fallback = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" }] };
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const turnLimiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(ip));
      const turnLimit = await turnLimiter.fetch("https://limit/turn", { method: "POST" });
      if (turnLimit.status === 429) {
        return Response.json(fallback, {
          headers: { ...corsHeaders(origin), "Cache-Control": "no-store", "X-Turn-Fallback": "rate-limited" },
        });
      }
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
        return Response.json(fallback, {
          headers: { ...corsHeaders(origin), "Cache-Control": "no-store" },
        });
      }
      try {
        const turnRes = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ttl: 3600 }),
          }
        );
        if (!turnRes.ok) throw new Error(`TURN API ${turnRes.status}`);
        const turnData = await turnRes.json();
        if (!Array.isArray(turnData.iceServers) || !turnData.iceServers.length) throw new Error("Invalid TURN response");
        return Response.json(turnData, {
          headers: { ...corsHeaders(origin), "Cache-Control": "no-store" },
        });
      } catch {
        return Response.json(fallback, {
          headers: { ...corsHeaders(origin), "Cache-Control": "no-store", "X-Turn-Fallback": "1" },
        });
      }
    }

    // 4. WebSocket 信令連線：/ws?code=123456&role=sender|receiver；Ticket 由首則訊息驗證。
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const code = url.searchParams.get("code") || "";
      const role = url.searchParams.get("role") || "";
      if (!isValidCode(code) || !["sender", "receiver"].includes(role) || url.searchParams.has("ticket")) {
        return new Response("Invalid code or role", { status: 400 });
      }

      const wsIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const wsLimiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(wsIp));
      const wsLimit = await wsLimiter.fetch("https://limit/ws", { method: "POST" });
      if (wsLimit.status === 429) {
        return new Response("Too many WebSocket connection attempts", {
          status: 429,
          headers: { "Retry-After": "600" },
        });
      }

      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    return new Response("Not Found", {
           status: 404,
      headers: corsHeaders(origin),
    });
  },
};

export class TransferRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sessions = new Map();
    this.pendingAuth = new Map();
    this.iceStatsByRole = new Map();
    this.serial = Promise.resolve();
    this.authTimeoutMs = AUTH_TIMEOUT_MS;
    this.closing = false;
  }

  runSerialized(operation) {
    const result = this.serial.then(operation, operation);
    this.serial = result.then(() => undefined, () => undefined);
    return result;
  }

  removePendingAuth(socket) {
    const pending = this.pendingAuth.get(socket);
    if (!pending) return false;
    clearTimeout(pending.timeout);
    this.pendingAuth.delete(socket);
    return true;
  }

  rejectPendingAuth(socket, code = 1008, reason = "Authentication required") {
    this.removePendingAuth(socket);
    try { socket.close(code, reason); } catch {}
  }

  async authenticateSocket(socket, pending, ticket) {
    if (Date.now() >= pending.deadline || socket.readyState !== 1 ||
        this.pendingAuth.get(socket) !== pending || this.sessions.has(pending.role)) {
      this.rejectPendingAuth(socket);
      return false;
    }

    const providedHash = await hashTicket(ticket);
    const ticketField = pending.role === "sender" ? "senderTicketHash" : "receiverTicketHash";
    const meta = await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get("meta");
      if (Date.now() >= pending.deadline || !current || current.expiresAt <= Date.now() || !current[ticketField] ||
          !constantTimeEqual(providedHash, current[ticketField])) return null;
      if (pending.role === "receiver" &&
          (!Number.isFinite(current.receiverTicketExpiresAt) || current.receiverTicketExpiresAt <= Date.now())) return null;
      current[ticketField] = "";
      if (pending.role === "receiver") current.receiverTicketExpiresAt = 0;
      await txn.put("meta", current);
      return current;
    });

    if (!meta || socket.readyState !== 1 || this.pendingAuth.get(socket) !== pending) {
      this.rejectPendingAuth(socket);
      return false;
    }

    this.removePendingAuth(socket);
    this.sessions.set(pending.role, socket);
    const iceStats = { windowStartedAt: Date.now(), windowCount: 0, totalCount: 0 };
    this.iceStatsByRole.set(pending.role, iceStats);
    socket.send(JSON.stringify({ type: "auth-ok" }));

    const peerRole = pending.role === "sender" ? "receiver" : "sender";
    const peer = this.sessions.get(peerRole);
    if (peer && peer.readyState === 1) {
      peer.send(JSON.stringify({ type: "peer-joined", role: pending.role }));
      socket.send(JSON.stringify({ type: "peer-joined", role: peerRole }));
    }
    return true;
  }

  async handleSocketMessage(socket, role, data) {
    const pending = this.pendingAuth.get(socket);
    if (pending) {
      if (typeof data !== "string" || data.length > MAX_AUTH_MESSAGE_BYTES ||
          new TextEncoder().encode(data).byteLength > MAX_AUTH_MESSAGE_BYTES) {
        this.rejectPendingAuth(socket);
        return;
      }
      let auth;
      try { auth = JSON.parse(data); } catch { this.rejectPendingAuth(socket); return; }
      if (!auth || typeof auth !== "object" || Array.isArray(auth) ||
          Object.keys(auth).length !== 2 || !Object.hasOwn(auth, "type") || !Object.hasOwn(auth, "ticket") ||
          auth.type !== "auth" || typeof auth.ticket !== "string" || auth.ticket.length < 16 || auth.ticket.length > 256) {
        this.rejectPendingAuth(socket);
        return;
      }
      await this.authenticateSocket(socket, pending, auth.ticket);
      return;
    }

    if (this.sessions.get(role) !== socket) {
      try { socket.close(1008, "Authentication required"); } catch {}
      return;
    }

    const iceStats = this.iceStatsByRole.get(role);
    const msg = parseSignalingMessage(data, role, iceStats);
    if (!msg) {
      try { socket.close(1008, "Invalid signaling message"); } catch {}
      return;
    }
    if (msg.type === "cancel") {
      await this.closeRoom("傳送端已取消並釋放代碼");
      return;
    }
    if (msg.type === "burn") {
      const current = await this.ctx.storage.get("meta");
      if (!current || current.burnAfterRead !== false) {
        await this.closeRoom("接收完成，代碼已自動銷毀");
      } else {
        current.transferCompleted = true;
        await this.ctx.storage.put("meta", current);
        const now = Date.now();
        for (const stats of this.iceStatsByRole.values()) {
          stats.windowStartedAt = now;
          stats.windowCount = 0;
          stats.totalCount = 0;
        }
        const target = this.sessions.get("sender");
        if (target && target.readyState === 1) {
          target.send(JSON.stringify({ type: "transfer-completed" }));
        }
        socket.close(1000, "Transfer complete");
      }
      return;
    }
    const peerRole = role === "sender" ? "receiver" : "sender";
    const target = this.sessions.get(peerRole);
    if (target && target.readyState === 1) target.send(data);
  }

  fetch(request) {
    return this.runSerialized(() => this.handleRequest(request));
  }

  async handleRequest(request) {
    const url = new URL(request.url);

    if (url.pathname === "/init" && request.method === "POST") {
      const existing = await this.ctx.storage.get("meta");
      const now = Date.now();
      if (existing && existing.expiresAt > now) {
        return new Response("Code already in use", { status: 409 });
      }
      const { code, ttlMs, burnAfterRead, kind, pinHash, pinSalt, senderTicketHash } = await request.json();
      const meta = {
        code,
        createdAt: now,
        expiresAt: now + ttlMs,
        burnAfterRead: burnAfterRead !== false,
        kind: kind === "text" ? "text" : "file",
        pinHash: pinHash || "",
        pinSalt: Array.isArray(pinSalt) ? pinSalt : [],
        senderTicketHash: senderTicketHash || "",
        receiverTicketHash: "",
        receiverTicketExpiresAt: 0,
      };
      this.closing = false;
      await this.ctx.storage.put("meta", meta);
      await this.ctx.storage.setAlarm(meta.expiresAt);
      return new Response(JSON.stringify({ ok: true, code, expiresAt: meta.expiresAt }), { status: 201 });
    }

    if (url.pathname === "/authorize" && request.method === "POST") {
      const receiverAuthPending = [...this.pendingAuth.values()].some((pending) => pending.role === "receiver");
      if (this.sessions.has("receiver") || receiverAuthPending) {
        return new Response("Room unavailable", { status: 409 });
      }
      const { receiverTicketHash } = await request.json();
      if (!receiverTicketHash || typeof receiverTicketHash !== "string" || !/^[a-f0-9]{64}$/.test(receiverTicketHash)) {
        return new Response("Invalid ticket", { status: 400 });
      }
      const now = Date.now();
      const reserved = await this.ctx.storage.transaction(async (txn) => {
        const meta = await txn.get("meta");
        if (!meta || meta.expiresAt <= now) return false;
        // A legacy hash without an expiry is not a valid reservation. Replacing it
        // lets an already-open room continue after an upgrade without accepting an
        // unbounded pre-upgrade ticket.
        if (meta.receiverTicketHash && Number.isFinite(meta.receiverTicketExpiresAt) &&
            meta.receiverTicketExpiresAt > now) return false;
        meta.receiverTicketHash = receiverTicketHash;
        meta.receiverTicketExpiresAt = Math.min(now + RECEIVER_TICKET_RESERVATION_MS, meta.expiresAt);
        await txn.put("meta", meta);
        return true;
      });
      if (!reserved) return new Response("Room unavailable", { status: 409 });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/status") {
      const meta = await this.ctx.storage.get("meta");
      const active = Boolean(meta && meta.expiresAt > Date.now());
      const hasReceiver = this.sessions.has("receiver");
      return Response.json({
        active,
        hasReceiver,
        expiresAt: meta?.expiresAt || 0,
        burnAfterRead: meta?.burnAfterRead !== false,
        kind: meta?.kind || "file",
        hasPin: Boolean(meta?.pinHash),
        pinHash: meta?.pinHash || "",
        pinSalt: Array.isArray(meta?.pinSalt) ? meta.pinSalt : [],
      });
    }

    const role = url.searchParams.get("role");
    const meta = await this.ctx.storage.get("meta");
    if (url.pathname !== "/ws" || !["sender", "receiver"].includes(role) || url.searchParams.has("ticket")) {
      return new Response("Invalid WebSocket route", { status: 400 });
    }
    if (!meta || meta.expiresAt <= Date.now()) {
      return new Response("Room expired", { status: 410 });
    }
    if (this.sessions.has(role)) {
      return new Response("Role already connected", { status: 409 });
    }
    if (this.pendingAuth.size >= MAX_PENDING_AUTH_CONNECTIONS) {
      return new Response("Too many pending connections", { status: 429 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const pending = { role, timeout: null, deadline: Date.now() + this.authTimeoutMs };
    this.pendingAuth.set(server, pending);
    pending.timeout = setTimeout(() => {
      this.runSerialized(() => {
        if (this.pendingAuth.get(server) === pending && Date.now() >= pending.deadline) {
          this.rejectPendingAuth(server, 1008, "Authentication timeout");
        }
      }).catch(() => this.rejectPendingAuth(server, 1011, "Authentication timeout"));
    }, this.authTimeoutMs);
    server.addEventListener("message", (evt) => {
      return this.runSerialized(() => this.handleSocketMessage(server, role, evt.data))
        .catch(() => this.rejectPendingAuth(server, 1011, "Signaling processing error"));
    });

    server.addEventListener("close", (event) => {
      return this.runSerialized(async () => {
      if (this.removePendingAuth(server)) return;
      if (this.closing || this.sessions.get(role) !== server) return;
      this.sessions.delete(role);
      this.iceStatsByRole.delete(role);
      const peerRole = role === "sender" ? "receiver" : "sender";
      const other = this.sessions.get(peerRole);
      if (other && other.readyState === 1) {
        other.send(JSON.stringify({ type: "peer-left", role }));
      }
      const current = await this.ctx.storage.get("meta");
      if (role === "receiver" && current?.burnAfterRead === false && current.transferCompleted && event?.wasClean) {
        return;
      }
      // Tickets are one-use, so a disconnected peer cannot safely resume this room.
      // Clear both roles' state immediately instead of leaving an unusable room until TTL.
      await this.closeRoom("連線中斷，代碼已清除");
      }).catch(() => {});
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async closeRoom(reason) {
    this.closing = true;
    for (const socket of this.pendingAuth.keys()) {
      this.rejectPendingAuth(socket, 1008, reason);
    }
    for (const ws of this.sessions.values()) {
      try {
        ws.send(JSON.stringify({ type: "room-closed", reason }));
        ws.close(1000, reason);
      } catch {}
    }
    this.sessions.clear();
    this.iceStatsByRole.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm() {
    await this.closeRoom("代碼已過期並自動釋放");
  }
}

export class RateLimiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.serial = Promise.resolve();
  }

  runSerialized(operation) {
    const result = this.serial.then(operation, operation);
    this.serial = result.then(() => undefined, () => undefined);
    return result;
  }

  async cleanupExpired(now = Date.now()) {
    let limit = await this.ctx.storage.get("limit");
    if (limit) {
      const expiresAt = limit.lockUntil > now ? limit.lockUntil : (limit.expiresAt || 0);
      if ((!limit.lockUntil && !limit.fails) || (expiresAt && expiresAt <= now)) {
        await this.ctx.storage.delete("limit");
      }
      else if (!limit.lockUntil && !limit.expiresAt && limit.fails > 0) {
        limit = { ...limit, expiresAt: now + 24 * 60 * 60 * 1000 };
        await this.ctx.storage.put("limit", limit);
      }
    }

    for (const [key, windowMs] of [["create-limit", 10 * 60 * 1000], ["turn-limit", 10 * 60 * 1000], ["ws-limit", WS_UPGRADE_WINDOW_MS]]) {
      const record = await this.ctx.storage.get(key);
      if (record && now - record.windowStart >= windowMs) await this.ctx.storage.delete(key);
    }

    const deadlines = [];
    const currentLimit = await this.ctx.storage.get("limit");
    if (currentLimit) deadlines.push(currentLimit.lockUntil > now ? currentLimit.lockUntil : currentLimit.expiresAt);
    for (const [key, windowMs] of [["create-limit", 10 * 60 * 1000], ["turn-limit", 10 * 60 * 1000], ["ws-limit", WS_UPGRADE_WINDOW_MS]]) {
      const record = await this.ctx.storage.get(key);
      if (record) deadlines.push(record.windowStart + windowMs);
    }
    const nextDeadline = deadlines.filter((value) => Number.isFinite(value) && value > now).sort((a, b) => a - b)[0];
    if (nextDeadline) await this.ctx.storage.setAlarm(nextDeadline);
    else await this.ctx.storage.deleteAlarm();
  }

  fetch(request) {
    return this.runSerialized(() => this.handleRequest(request));
  }

  async handleRequest(request) {
    const url = new URL(request.url);
    const now = Date.now();
    await this.cleanupExpired(now);
    let rec = (await this.ctx.storage.get("limit")) || { fails: 0, lockUntil: 0 };

    if (url.pathname === "/create") {
      const windowMs = 10 * 60 * 1000;
      const createRec = (await this.ctx.storage.get("create-limit")) || { count: 0, windowStart: now };
      if (now - createRec.windowStart >= windowMs) {
        createRec.windowStart = now;
        createRec.count = 0;
      }
      createRec.count += 1;
      await this.ctx.storage.put("create-limit", createRec);
      await this.cleanupExpired(now);
      if (createRec.count > 10) return new Response("Rate limited", { status: 429 });
      return Response.json({ ok: true, remaining: 10 - createRec.count });
    }

    if (url.pathname === "/turn") {
      const windowMs = 10 * 60 * 1000;
      const turnRec = (await this.ctx.storage.get("turn-limit")) || { count: 0, windowStart: now };
      if (now - turnRec.windowStart >= windowMs) {
        turnRec.windowStart = now;
        turnRec.count = 0;
      }
      turnRec.count += 1;
      await this.ctx.storage.put("turn-limit", turnRec);
      await this.cleanupExpired(now);
      if (turnRec.count > 20) return new Response("Rate limited", { status: 429 });
      return Response.json({ ok: true, remaining: 20 - turnRec.count });
    }

    if (url.pathname === "/ws") {
      const windowMs = WS_UPGRADE_WINDOW_MS;
      const wsRec = (await this.ctx.storage.get("ws-limit")) || { count: 0, windowStart: now };
      if (now - wsRec.windowStart >= windowMs) {
        wsRec.windowStart = now;
        wsRec.count = 0;
      }
      wsRec.count += 1;
      await this.ctx.storage.put("ws-limit", wsRec);
      await this.cleanupExpired(now);
      if (wsRec.count > MAX_WS_UPGRADES_PER_WINDOW) return new Response("Rate limited", { status: 429 });
      return Response.json({ ok: true, remaining: MAX_WS_UPGRADES_PER_WINDOW - wsRec.count });
    }

    if (url.pathname === "/status") {
      const locked = rec.lockUntil > now;
      return Response.json({
        locked,
        retryAfterSec: locked ? Math.ceil((rec.lockUntil - now) / 1000) : 0,
        attemptsLeft: Math.max(0, MAX_FAILS - rec.fails),
      });
    }

    if (url.pathname === "/fail") {
      rec.fails += 1;
      if (rec.fails >= MAX_FAILS) {
        rec.lockUntil = now + LOCK_MS;
      }
      rec.expiresAt = rec.lockUntil || now + 24 * 60 * 60 * 1000;
      await this.ctx.storage.put("limit", rec);
      await this.cleanupExpired(now);
      const locked = rec.lockUntil > now;
      return Response.json({
        locked,
        retryAfterSec: locked ? Math.ceil(LOCK_MS / 1000) : 0,
        attemptsLeft: Math.max(0, MAX_FAILS - rec.fails),
      });
    }

    if (url.pathname === "/reset") {
      await this.ctx.storage.delete("limit");
      await this.cleanupExpired(now);
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  alarm() {
    return this.runSerialized(() => this.cleanupExpired(Date.now()));
  }
}
