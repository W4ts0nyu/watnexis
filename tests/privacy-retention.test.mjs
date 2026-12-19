import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createHash } from "node:crypto";

const root = new URL("../", import.meta.url);
const workerSource = fs.readFileSync(new URL("worker/index.js", root), "utf8")
  .replace('import { DurableObject } from "cloudflare:workers";', "");
globalThis.DurableObject = class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } };
const workerModule = await import(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`);

class FakeStorage {
  constructor() { this.data = new Map(); this.alarmAt = null; this.transactionQueue = Promise.resolve(); }
  async pause() { await new Promise((resolve) => setTimeout(resolve, 1)); }
  async get(key) { await this.pause(); const value = this.data.get(key); return value === undefined ? undefined : structuredClone(value); }
  async put(key, value) { await this.pause(); this.data.set(key, structuredClone(value)); }
  async delete(key) { await this.pause(); return this.data.delete(key); }
  async deleteAll() { await this.pause(); this.data.clear(); }
  async setAlarm(time) { await this.pause(); this.alarmAt = time; }
  async deleteAlarm() { await this.pause(); this.alarmAt = null; }
  transaction(operation) {
    const result = this.transactionQueue.then(() => operation(this), () => operation(this));
    this.transactionQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

function hashTicket(ticket) {
  return createHash("sha256").update(ticket).digest("hex");
}

function request(path, method = "POST") {
  return new Request(`https://local.test${path}`, { method });
}

test("RateLimiter keeps the earliest alarm across differently expiring counters and clears each expiry", async () => {
  const storage = new FakeStorage();
  const limiter = new workerModule.RateLimiter({ storage }, {});
  const now = Date.now();
  storage.data.set("limit", { fails: 2, lockUntil: 0, expiresAt: now + 1000 });
  storage.data.set("create-limit", { count: 2, windowStart: now - 600000 + 2000 });
  storage.data.set("turn-limit", { count: 2, windowStart: now - 600000 + 3000 });

  await limiter.cleanupExpired(now);
  assert.equal(storage.alarmAt, now + 1000);
  await limiter.cleanupExpired(now + 1500);
  assert.equal(storage.data.has("limit"), false);
  assert.equal(storage.alarmAt, now + 2000);
  await limiter.cleanupExpired(now + 2500);
  assert.equal(storage.data.has("create-limit"), false);
  assert.equal(storage.alarmAt, now + 3000);
  await limiter.cleanupExpired(now + 3500);
  assert.equal(storage.data.has("turn-limit"), false);
  assert.equal(storage.alarmAt, null);
});

test("parallel create requests and an interleaved alarm preserve counts and schedule", async () => {
  const storage = new FakeStorage();
  const limiter = new workerModule.RateLimiter({ storage }, {});
  const results = await Promise.all([
    ...Array.from({ length: 11 }, () => limiter.fetch(request("/create"))),
    limiter.alarm(),
  ]);
  const createResponses = results.filter((value) => value instanceof Response);
  assert.equal(createResponses.filter((response) => response.status === 200).length, 10);
  assert.equal(createResponses.filter((response) => response.status === 429).length, 1);
  assert.equal(storage.data.get("create-limit").count, 11);
  assert.ok(Number.isFinite(storage.alarmAt));

  await Promise.all(Array.from({ length: 5 }, () => limiter.fetch(request("/fail"))));
  const status = await (await limiter.fetch(request("/status", "GET"))).json();
  assert.equal(status.locked, true);
  assert.equal(status.attemptsLeft, 0);
});

test("RateLimiter caps and expires WebSocket upgrade attempts per IP record", async () => {
  const storage = new FakeStorage();
  const limiter = new workerModule.RateLimiter({ storage }, {});
  const responses = await Promise.all(Array.from({ length: 31 }, () => limiter.fetch(request("/ws"))));
  assert.equal(responses.filter((response) => response.status === 200).length, 30);
  assert.equal(responses.filter((response) => response.status === 429).length, 1);
  assert.equal(storage.data.get("ws-limit").count, 31);
  const expiredAt = Date.now() + 10 * 60 * 1000;
  await limiter.cleanupExpired(expiredAt);
  assert.equal(storage.data.has("ws-limit"), false);
});

class FakeSocket {
  constructor() { this.readyState = 1; this.handlers = {}; this.sent = []; }
  accept() {}
  addEventListener(name, handler) { this.handlers[name] = handler; }
  send(data) { this.sent.push(data); }
  close(code = 1000, reason = "") { this.readyState = 3; this.closeCode = code; this.closeReason = reason; }
}
let lastSocketPair = null;
globalThis.WebSocketPair = class {
  constructor() { this[0] = new FakeSocket(); this[1] = new FakeSocket(); lastSocketPair = this; }
};

async function openRoomForRole({ burnAfterRead = true, role = "receiver" } = {}) {
  const storage = new FakeStorage();
  const ticket = "one-use-test-ticket";
  const ticketKey = role === "sender" ? "senderTicketHash" : "receiverTicketHash";
  storage.data.set("meta", {
    expiresAt: Date.now() + 60_000,
    burnAfterRead,
    [ticketKey]: hashTicket(ticket),
    senderTicketHash: role === "sender" ? hashTicket(ticket) : "",
    receiverTicketHash: role === "receiver" ? hashTicket(ticket) : "",
    receiverTicketExpiresAt: role === "receiver" ? Date.now() + 10_000 : 0,
  });
  await storage.setAlarm(Date.now() + 60_000);
  const room = new workerModule.TransferRoom({ storage }, {});
  const socket = await openPendingSocket(room, role);
  await socket.handlers.message({ data: JSON.stringify({ type: "auth", ticket }) });
  assert.ok(socket.sent.some((value) => JSON.parse(value).type === "auth-ok"));
  return { room, storage, socket, ticket };
}

async function openPendingSocket(room, role = "receiver") {
  try {
    await room.fetch(new Request(`https://room.test/ws?role=${role}`));
  } catch (error) {
    // Node rejects the Workers-specific HTTP 101 response after the handlers are installed.
    assert.match(String(error), /status/i);
  }
  return lastSocketPair[1];
}

test("TransferRoom cancel, burn, expiry and abnormal close clear alarm and room storage", async () => {
  const cancelled = await openRoomForRole({ role: "sender" });
  await cancelled.socket.handlers.message({ data: JSON.stringify({ type: "cancel" }) });
  assert.equal(cancelled.storage.data.size, 0);
  assert.equal(cancelled.storage.alarmAt, null);

  const burned = await openRoomForRole({ burnAfterRead: true });
  await burned.socket.handlers.message({ data: JSON.stringify({ type: "burn" }) });
  assert.equal(burned.storage.data.size, 0);
  assert.equal(burned.storage.alarmAt, null);

  const interrupted = await openRoomForRole({ burnAfterRead: true });
  await interrupted.socket.handlers.close({ wasClean: false });
  assert.equal(interrupted.storage.data.size, 0);
  assert.equal(interrupted.storage.alarmAt, null);

  const expiredStorage = new FakeStorage();
  expiredStorage.data.set("meta", { expiresAt: Date.now() - 1 });
  await expiredStorage.setAlarm(Date.now() - 1);
  await new workerModule.TransferRoom({ storage: expiredStorage }, {}).alarm();
  assert.equal(expiredStorage.data.size, 0);
  assert.equal(expiredStorage.alarmAt, null);
});

test("TransferRoom retains a completed room only for a clean no-burn close", async () => {
  const { room, storage, socket } = await openRoomForRole({ burnAfterRead: false });
  const activeIceStats = { windowStartedAt: 1, windowCount: 64, totalCount: 128 };
  room.iceStatsByRole.set("receiver", activeIceStats);
  await socket.handlers.message({ data: JSON.stringify({ type: "burn" }) });
  assert.equal(storage.data.get("meta").transferCompleted, true);
  assert.equal(socket.readyState, 3, "completed receiver socket is released");
  assert.ok(activeIceStats.windowStartedAt > 1);
  assert.equal(activeIceStats.windowCount, 0);
  assert.equal(activeIceStats.totalCount, 0);
  await socket.handlers.close({ wasClean: true });
  assert.ok(storage.data.has("meta"));
  assert.ok(Number.isFinite(storage.alarmAt));
  const ticketResponse = await room.fetch(new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ receiverTicketHash: hashTicket("second-test-ticket") }),
  }));
  assert.equal(ticketResponse.status, 200, "same room issues a fresh receiver ticket");
  const secondSocket = await openPendingSocket(room, "receiver");
  await secondSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket: "second-test-ticket" }) });
  assert.equal(room.sessions.has("receiver"), true, "second receiver is accepted");
});

test("WebSocket URL excludes Ticket and requires auth-ok before signaling", async () => {
  const app = fs.readFileSync(new URL("public/app.js", root), "utf8");
  const worker = fs.readFileSync(new URL("worker/index.js", root), "utf8");
  assert.match(app, /function wsUrl\(code, role\)[\s\S]*?\/ws\?code=\$\{encodeURIComponent\(code\)\}&role=\$\{role\}/);
  assert.doesNotMatch(app, /wsUrl\([^\n]*Ticket\)/i);
  assert.match(worker, /url\.searchParams\.has\("ticket"\)/);
  assert.match(app, /sendWebSocketAuth\(ws, senderTicket\)/);
  assert.match(app, /sendWebSocketAuth\(ws, receiverTicket\)/);
  assert.match(app, /if \(!state\.signalingAuthenticated\) \{[\s\S]*?isAuthOk\(evt\.data\)/);

  const { room, socket, storage } = await openRoomForRole({ role: "sender" });
  assert.equal(room.sessions.get("sender"), socket);
  assert.equal(storage.data.get("meta").senderTicketHash, "", "successful auth consumes the stored hash");
});

test("unauthenticated signaling is rejected without affecting an authorized peer", async () => {
  const { room, storage, socket: sender } = await openRoomForRole({ role: "sender" });
  const receiverTicket = "unverified-receiver-ticket";
  storage.data.get("meta").receiverTicketHash = hashTicket(receiverTicket);
  storage.data.get("meta").receiverTicketExpiresAt = Date.now() + 10_000;
  await storage.put("meta", storage.data.get("meta"));
  const receiver = await openPendingSocket(room, "receiver");
  const senderMessagesBefore = sender.sent.length;

  await receiver.handlers.message({ data: JSON.stringify({ type: "offer", sdp: { type: "offer", sdp: "fake" } }) });
  assert.equal(receiver.closeCode, 1008, "non-auth first frame is closed immediately");
  assert.equal(room.sessions.get("sender"), sender, "authorized sender remains connected");
  assert.equal(sender.sent.length, senderMessagesBefore, "no peer-joined or signaling is sent to the sender");
  assert.ok(storage.data.has("meta"), "unverified close does not delete the room");
  assert.equal(storage.data.get("meta").receiverTicketHash, hashTicket(receiverTicket), "failure does not consume the valid ticket");

  const retry = await openPendingSocket(room, "receiver");
  await retry.handlers.message({ data: JSON.stringify({ type: "auth", ticket: receiverTicket }) });
  assert.equal(room.sessions.get("receiver"), retry, "valid ticket can still authorize after the failed attempt");
});

test("wrong Ticket is rejected and leaves the valid Ticket usable", async () => {
  const { room, storage } = await openRoomForRole({ role: "sender" });
  const validTicket = "correct-ticket-for-room";
  const meta = storage.data.get("meta");
  meta.receiverTicketHash = hashTicket(validTicket);
  meta.receiverTicketExpiresAt = Date.now() + 10_000;
  await storage.put("meta", meta);

  const wrongSocket = await openPendingSocket(room, "receiver");
  await wrongSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket: "incorrect-ticket-value" }) });
  assert.equal(wrongSocket.closeCode, 1008);
  assert.equal(room.sessions.has("receiver"), false);
  assert.ok(storage.data.has("meta"));
  assert.equal(storage.data.get("meta").receiverTicketHash, hashTicket(validTicket));
  const correctSocket = await openPendingSocket(room, "receiver");
  await correctSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket: validTicket }) });
  assert.equal(room.sessions.get("receiver"), correctSocket);
});

test("parallel Ticket authentication consumes a Ticket at most once", async () => {
  const storage = new FakeStorage();
  const ticket = "same-ticket-used-concurrently";
  storage.data.set("meta", { expiresAt: Date.now() + 60_000, burnAfterRead: false, receiverTicketHash: hashTicket(ticket), receiverTicketExpiresAt: Date.now() + 10_000 });
  const room = new workerModule.TransferRoom({ storage }, {});
  const first = await openPendingSocket(room, "receiver");
  const second = await openPendingSocket(room, "receiver");

  await Promise.all([
    first.handlers.message({ data: JSON.stringify({ type: "auth", ticket }) }),
    second.handlers.message({ data: JSON.stringify({ type: "auth", ticket }) }),
  ]);
  assert.equal(room.sessions.has("receiver"), true);
  assert.equal([first, second].filter((socket) => socket.sent.some((value) => JSON.parse(value).type === "auth-ok")).length, 1);
  assert.equal([first, second].filter((socket) => socket.closeCode === 1008).length, 1);
  assert.equal(storage.data.get("meta").receiverTicketHash, "");
  assert.equal(storage.data.get("meta").receiverTicketExpiresAt, 0);
});

test("receiver Ticket reservation rejects concurrent issuances without replacing the first Ticket", async () => {
  const storage = new FakeStorage();
  storage.data.set("meta", { expiresAt: Date.now() + 60_000, burnAfterRead: false, receiverTicketHash: "", receiverTicketExpiresAt: 0 });
  const room = new workerModule.TransferRoom({ storage }, {});
  const firstHash = hashTicket("first-reserved-receiver-ticket");
  const secondHash = hashTicket("second-reserved-receiver-ticket");
  const makeRequest = (hash) => new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receiverTicketHash: hash }),
  });

  const [first, second] = await Promise.all([room.fetch(makeRequest(firstHash)), room.fetch(makeRequest(secondHash))]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 409);
  assert.equal(storage.data.get("meta").receiverTicketHash, firstHash);
  assert.ok(storage.data.get("meta").receiverTicketExpiresAt > Date.now());

  const blocked = await room.fetch(makeRequest(secondHash));
  assert.equal(blocked.status, 409, "a later requester cannot replace an unexpired reservation");
  assert.equal(storage.data.get("meta").receiverTicketHash, firstHash);
});

test("expired receiver reservation can be replaced and the expired Ticket is rejected", async () => {
  const storage = new FakeStorage();
  storage.data.set("meta", { expiresAt: Date.now() + 60_000, burnAfterRead: false, receiverTicketHash: "", receiverTicketExpiresAt: 0 });
  const room = new workerModule.TransferRoom({ storage }, {});
  const oldTicket = "old-expired-reservation-ticket";
  const newTicket = "new-replacement-reservation-ticket";
  const authorize = (ticket) => room.fetch(new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receiverTicketHash: hashTicket(ticket) }),
  }));

  assert.equal((await authorize(oldTicket)).status, 200);
  const expiredMeta = storage.data.get("meta");
  expiredMeta.receiverTicketExpiresAt = Date.now() - 1;
  await storage.put("meta", expiredMeta);
  assert.equal((await authorize(newTicket)).status, 200);
  assert.equal(storage.data.get("meta").receiverTicketHash, hashTicket(newTicket));

  const oldSocket = await openPendingSocket(room, "receiver");
  await oldSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket: oldTicket }) });
  assert.equal(oldSocket.closeCode, 1008);
  assert.equal(storage.data.get("meta").receiverTicketHash, hashTicket(newTicket));
  assert.equal(storage.data.get("meta").receiverTicketExpiresAt > Date.now(), true);

  const newSocket = await openPendingSocket(room, "receiver");
  await newSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket: newTicket }) });
  assert.equal(room.sessions.get("receiver"), newSocket);
  assert.equal(storage.data.get("meta").receiverTicketHash, "");
  assert.equal(storage.data.get("meta").receiverTicketExpiresAt, 0);
});

test("a successful Receiver auth releases reservation for the next reusable-room recipient", async () => {
  const { room, storage, socket } = await openRoomForRole({ burnAfterRead: false });
  await socket.handlers.message({ data: JSON.stringify({ type: "burn" }) });
  await socket.handlers.close({ wasClean: true });
  assert.equal(storage.data.get("meta").receiverTicketExpiresAt, 0);
  const nextHash = hashTicket("next-recipient-ticket");
  const response = await room.fetch(new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receiverTicketHash: nextHash }),
  }));
  assert.equal(response.status, 200);
  assert.equal(storage.data.get("meta").receiverTicketHash, nextHash);
});

test("legacy room metadata without reservation fields can issue a bounded fresh Ticket", async () => {
  const storage = new FakeStorage();
  const legacyTicket = "legacy-unbounded-ticket";
  storage.data.set("meta", { expiresAt: Date.now() + 60_000, burnAfterRead: false, receiverTicketHash: hashTicket(legacyTicket) });
  const room = new workerModule.TransferRoom({ storage }, {});
  const nextHash = hashTicket("fresh-compatible-ticket");
  const response = await room.fetch(new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receiverTicketHash: nextHash }),
  }));
  assert.equal(response.status, 200);
  assert.equal(storage.data.get("meta").receiverTicketHash, nextHash);
  assert.ok(storage.data.get("meta").receiverTicketExpiresAt > Date.now());
  const staleSocket = await openPendingSocket(room, "receiver");
  await staleSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket: legacyTicket }) });
  assert.equal(staleSocket.closeCode, 1008);
});

test("consumed receiver Ticket cannot be replayed after a clean reusable-room transfer", async () => {
  const { room, storage, socket, ticket } = await openRoomForRole({ burnAfterRead: false });
  await socket.handlers.message({ data: JSON.stringify({ type: "burn" }) });
  await socket.handlers.close({ wasClean: true });
  const replay = await openPendingSocket(room, "receiver");
  await replay.handlers.message({ data: JSON.stringify({ type: "auth", ticket }) });
  assert.equal(replay.closeCode, 1008);
  assert.equal(room.sessions.has("receiver"), false);
  assert.ok(storage.data.has("meta"), "failed replay does not destroy the reusable room");
});

test("unauthenticated WebSockets time out without consuming tickets or clearing rooms", async () => {
  const storage = new FakeStorage();
  const ticket = "ticket-survives-auth-timeout";
  storage.data.set("meta", { expiresAt: Date.now() + 60_000, senderTicketHash: hashTicket(ticket) });
  const room = new workerModule.TransferRoom({ storage }, {});
  room.authTimeoutMs = 20;
  const socket = await openPendingSocket(room, "sender");
  await new Promise((resolve) => setTimeout(resolve, 40));
  await room.serial;
  assert.equal(socket.closeCode, 1008);
  assert.equal(room.pendingAuth.size, 0);
  assert.equal(room.sessions.size, 0);
  assert.equal(storage.data.get("meta").senderTicketHash, hashTicket(ticket));
});

test("pending WebSocket count is capped without replacing an authorized role", async () => {
  const storage = new FakeStorage();
  storage.data.set("meta", { expiresAt: Date.now() + 60_000, senderTicketHash: hashTicket("sender-token") });
  const room = new workerModule.TransferRoom({ storage }, {});
  room.authTimeoutMs = 10_000;
  const pending = [];
  for (let i = 0; i < 4; i += 1) pending.push(await openPendingSocket(room, "receiver"));
  const rejected = await room.fetch(new Request("https://room.test/ws?role=receiver"));
  assert.equal(rejected.status, 429);
  assert.equal(room.pendingAuth.size, 4);
  for (const socket of pending) room.rejectPendingAuth(socket);
  assert.equal(room.sessions.size, 0);
  assert.equal(storage.data.has("meta"), true);
});

test("burned and expired rooms reject another receiver", async () => {
  const burned = await openRoomForRole({ burnAfterRead: true });
  await burned.socket.handlers.message({ data: JSON.stringify({ type: "burn" }) });
  assert.equal(burned.storage.data.has("meta"), false);
  const burnedRoom = new workerModule.TransferRoom({ storage: burned.storage }, {});
  const denied = await burnedRoom.fetch(new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ receiverTicketHash: hashTicket("cannot-reuse") }),
  }));
  assert.equal(denied.status, 409);

  const expiredStorage = new FakeStorage();
  expiredStorage.data.set("meta", { expiresAt: Date.now() - 1, receiverTicket: "" });
  const expiredRoom = new workerModule.TransferRoom({ storage: expiredStorage }, {});
  const expired = await expiredRoom.fetch(new Request("https://room.test/authorize", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ receiverTicketHash: hashTicket("expired") }),
  }));
  assert.equal(expired.status, 409);
});

function createServiceWorkerHarness() {
  let now = Date.now();
  const handlers = new Map();
  const cachesByName = new Map();
  class MemoryCache {
    constructor() { this.values = new Map(); }
    async put(key, value) { this.values.set(String(key), value.clone()); }
    async match(key) { return this.values.get(String(key))?.clone(); }
    async delete(key) { return this.values.delete(String(key)); }
    async keys() { return [...this.values.keys()]; }
  }
  const caches = {
    async open(name) { if (!cachesByName.has(name)) cachesByName.set(name, new MemoryCache()); return cachesByName.get(name); },
    async keys() { return [...cachesByName.keys()]; },
    async delete(name) { return cachesByName.delete(name); },
  };
  const self = {
    addEventListener(name, handler) { handlers.set(name, handler); },
    skipWaiting: async () => {},
    clients: { matchAll: async () => [], claim: async () => {} },
  };
  class RedirectResponse extends Response {
    static redirect(target, status = 302) {
      return new Response(null, { status, headers: { Location: new URL(target, "https://local.test").href } });
    }
  }
  class ClockDate extends Date { static now() { return now; } }
  vm.runInNewContext(fs.readFileSync(new URL("public/sw.js", root), "utf8"), {
    self, caches, Response: RedirectResponse, URL, Date: ClockDate,
    fetch: async () => new Response("ok"),
  });
  return {
    handlers, cachesByName,
    setNow(value) { now = value; },
    async fireFetch(requestObject) {
      const event = { request: requestObject, waitUntil(promise) { this.pending = promise; }, respondWith(promise) { this.response = promise; } };
      handlers.get("fetch")(event);
      if (event.pending) await event.pending;
      return event.response ? event.response : undefined;
    },
    async activate() {
      const event = { waitUntil(promise) { this.pending = promise; } };
      handlers.get("activate")(event);
      await event.pending;
    },
  };
}

test("Share Target is disabled and worker update deletes its legacy cache", async () => {
  const harness = createServiceWorkerHarness();
  harness.cachesByName.set("watnexis-share", new Map());
  const manifest = JSON.parse(fs.readFileSync(new URL("public/manifest.json", root), "utf8"));
  const sw = fs.readFileSync(new URL("public/sw.js", root), "utf8");
  const app = fs.readFileSync(new URL("public/app.js", root), "utf8");
  assert.equal("share_target" in manifest, false);
  assert.doesNotMatch(sw, /formData\(|share-target|SHARE_CACHE/);
  assert.doesNotMatch(app, /checkSharedFile|shared-file-ready|watnexis-share/);
  assert.match(sw, /caches\.delete\("watnexis-share"\)/);
  await harness.activate();
  assert.equal(harness.cachesByName.has("watnexis-share"), false);
  assert.match(fs.readFileSync(new URL("public/index.html", root), "utf8"), /id="file-input"/);
  assert.match(manifest.start_url, /^\/$/);
});

test("Share Target POST has no Worker route", async () => {
  const response = await workerModule.default.fetch(
    new Request("https://local.test/share-target", { method: "POST" }),
    {}
  );
  assert.equal(response.status, 404);
});

test("GitHub deployment workflow is manual, uses final config, and has no Pages target", () => {
  const workflow = fs.readFileSync(new URL(".github/workflows/deploy.yml", root), "utf8");
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s+push:/m);
  assert.match(workflow, /deploy --config wrangler-final\.toml/);
  assert.doesNotMatch(workflow, /pages deploy|quickpass-6/);
});

test("PWA install and normal file selection remain available", () => {
  const app = fs.readFileSync(new URL("public/app.js", root), "utf8");
  const html = fs.readFileSync(new URL("public/index.html", root), "utf8");
  assert.match(app, /beforeinstallprompt/);
  assert.match(app, /serviceWorker\.register/);
  assert.match(html, /id="file-input"/);
  assert.match(html, /id="btn-install-pwa"/);
});

test("file limits are visible and picker and drop use the same validation", () => {
  const app = fs.readFileSync(new URL("public/app.js", root), "utf8");
  const html = fs.readFileSync(new URL("public/index.html", root), "utf8");
  assert.match(html, /單一檔案最大 100 MiB · 單次傳輸總容量最大 200 MiB · 最多選擇 20 個檔案/);
  assert.match(app, /const MAX_FILES = 20;/);
  assert.match(app, /const MAX_FILE_SIZE = 100 \* 1024 \* 1024;/);
  assert.match(app, /const MAX_TOTAL_SIZE = 200 \* 1024 \* 1024;/);
  assert.match(app, /if \(state\.files\.length \+ incoming\.length > MAX_FILES\)[\s\S]*?最多只能選擇 \$\{MAX_FILES\} 個檔案/);
  assert.match(app, /單一檔案超過 100 MiB 上限/);
  assert.match(app, /單次傳輸總容量超過 200 MiB 上限/);
  assert.match(app, /if \(e\.target\.files\.length\) addFiles\(e\.target\.files\)/);
  assert.match(app, /if \(e\.dataTransfer\?\.files\.length\) addFiles\(e\.dataTransfer\.files\)/);
});

test("sender builds a fresh peer connection for each completed no-burn receiver", () => {
  const app = fs.readFileSync(new URL("public/app.js", root), "utf8");
  assert.match(app, /function createSenderPeerConnection\(\)[\s\S]*?new RTCPeerConnection\(iceConfig\)[\s\S]*?createDataChannel/);
  assert.match(app, /if \(senderTransferComplete\) \{[\s\S]*?createSenderPeerConnection\(\);/);
  assert.match(app, /if \(senderTransferComplete && !burnAfterRead\)[\s\S]*?dc = null;[\s\S]*?pc = null;/);
  assert.match(app, /receiver can|可由另一台裝置再次接收/);
});

test("PIN-protected no-burn room issues fresh tickets for a second receiver", async () => {
  const roomStorage = new FakeStorage();
  const transferRoom = new workerModule.TransferRoom({ storage: roomStorage }, {});
  const limiter = {
    async fetch(url) {
      if (new URL(url).pathname === "/status") return Response.json({ locked: false, attemptsLeft: 5 });
      if (new URL(url).pathname === "/fail") return Response.json({ locked: false, attemptsLeft: 4 });
      return Response.json({ ok: true });
    },
  };
  const roomStub = {
    fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      return transferRoom.fetch(req);
    },
  };
  const env = {
    ROOMS: { idFromName: (name) => name, get: () => roomStub },
    RATE_LIMITER: { idFromName: (name) => name, get: () => limiter },
  };
  const createResponse = await workerModule.default.fetch(new Request("https://local.test/api/create", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ttlSec: 300, burnAfterRead: false, kind: "file", pin: "1234" }),
  }), env);
  assert.equal(createResponse.status, 201);
  const { code } = await createResponse.json();
  const initialMeta = roomStorage.data.get("meta");
  assert.match(initialMeta.senderTicketHash, /^[a-f0-9]{64}$/);
  assert.equal("senderTicket" in initialMeta, false, "room storage keeps no raw sender ticket");

  const wrongPinResponse = await workerModule.default.fetch(new Request("https://local.test/api/check", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, pin: "wrong-pin" }),
  }), env);
  assert.equal(wrongPinResponse.status, 403, "wrong PIN is rejected before a receiver Ticket is issued");
  assert.equal(roomStorage.data.get("meta").receiverTicketHash, "");

  async function joinUsingPin() {
    const response = await workerModule.default.fetch(new Request("https://local.test/api/check", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, pin: "1234" }),
    }), env);
    assert.equal(response.status, 200);
    const ticket = (await response.json()).receiverTicket;
    assert.match(roomStorage.data.get("meta").receiverTicketHash, /^[a-f0-9]{64}$/);
    const pendingSocket = await openPendingSocket(transferRoom, "receiver");
    assert.equal(new URL("https://room.test/ws?role=receiver").searchParams.has("ticket"), false);
    await pendingSocket.handlers.message({ data: JSON.stringify({ type: "auth", ticket }) });
    assert.equal("receiverTicket" in roomStorage.data.get("meta"), false, "room storage keeps no raw receiver ticket");
    return pendingSocket;
  }

  let previousSocket = await joinUsingPin();
  for (let cycle = 0; cycle < 4; cycle += 1) {
    await previousSocket.handlers.message({ data: JSON.stringify({ type: "burn" }) });
    await previousSocket.handlers.close({ wasClean: true });
    assert.equal(transferRoom.sessions.has("receiver"), false, "completed receiver slot is released");
    const nextSocket = await joinUsingPin();
    assert.notEqual(nextSocket, previousSocket, "each receiver gets a new WebSocket session");
    assert.equal(transferRoom.sessions.size, 1, "no old receiver socket remains in the room");
    previousSocket = nextSocket;
  }
  assert.equal(transferRoom.sessions.has("receiver"), true);
});
