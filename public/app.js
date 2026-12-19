// 部署完成後，請將此網址改為你自己的 Cloudflare Worker 網址（本機測試為 "http://localhost:8787"）
const SIGNALING_BASE = "https://watnexis.watsonyu.workers.dev";

const FALLBACK_ICE_CONFIG = {
  iceServers: [
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.l.google.com:19302" },
  ],
};

async function getIceConfig() {
  try {
    const response = await fetch(`${SIGNALING_BASE}/api/turn-credentials`, { cache: "no-store" });
    if (!response.ok) throw new Error("TURN credentials unavailable");
    const config = await response.json();
    if (Array.isArray(config.iceServers) && config.iceServers.length) return config;
  } catch (error) {
    console.warn("Watnexis: using STUN fallback", error);
  }
  return FALLBACK_ICE_CONFIG;
}

const CHUNK_SIZE = 64 * 1024;            // 64 KB 分塊傳輸
const HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB 背壓控制
// ---------- Transfer Security Limits ----------
const MAX_FILES = 20;
const MAX_FILE_SIZE = 100 * 1024 * 1024;  // 100 MB
const MAX_TOTAL_SIZE = 200 * 1024 * 1024; // 200 MB
const MAX_TEXT_SIZE = 1 * 1024 * 1024;    // 1 MB
const MAX_SIGNALING_MESSAGE_BYTES = 256 * 1024;
const MAX_ICE_CANDIDATES = 128;
const MAX_CONTROL_MESSAGE_CHARS = MAX_TEXT_SIZE * 6 + 4096;

const $ = (id) => document.getElementById(id);

const state = {
  tab: "send",
  sendType: "file", // "file" | "text"
  files: [],
  activeCode: null,
  ws: null,
  pc: null,
  countdownTimer: null,
  lockTimer: null,
  receivedFiles: [],
  cleanupReceiverData: () => {},
  history: [],
  intentionalClose: false,
  signalingAuthenticated: false,
  cancelAfterAuth: false,
};

if (SIGNALING_BASE.includes("<你的帳號>")) {
  $("api-warning").classList.remove("hidden");
}

// ---------- Helpers ----------
function wsUrl(code, role) {
  const base = SIGNALING_BASE.replace(/^http/, "ws");
  return `${base}/ws?code=${encodeURIComponent(code)}&role=${role}`;
}

function sendWebSocketAuth(ws, ticket) {
  if (ws.readyState !== WebSocket.OPEN || typeof ticket !== "string" || !ticket) return false;
  ws.send(JSON.stringify({ type: "auth", ticket }));
  return true;
}

function isAuthOk(data) {
  if (typeof data !== "string" || data.length > 128) return false;
  try {
    const msg = JSON.parse(data);
    return hasExactKeys(msg, ["type"]) && msg.type === "auth-ok";
  } catch {
    return false;
  }
}

function isHttpUrl(value) {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:";
  } catch { return false; }
}

function flushIceQueue(ws, queue) {
  try {
    while (queue.length && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ice", candidate: queue.shift() }));
    }
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key));
}

function isValidIceCandidate(candidate) {
  return isPlainObject(candidate) &&
    Object.keys(candidate).every((key) => ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(key)) &&
    typeof candidate.candidate === "string" && candidate.candidate.length <= 2048 &&
    (candidate.sdpMid === undefined || candidate.sdpMid === null ||
      (typeof candidate.sdpMid === "string" && candidate.sdpMid.length <= 256)) &&
    (candidate.sdpMLineIndex === undefined || candidate.sdpMLineIndex === null ||
      (Number.isSafeInteger(candidate.sdpMLineIndex) && candidate.sdpMLineIndex >= 0 && candidate.sdpMLineIndex <= 65535)) &&
    (candidate.usernameFragment === undefined || candidate.usernameFragment === null ||
      (typeof candidate.usernameFragment === "string" && candidate.usernameFragment.length <= 256));
}

function parsePeerSignal(data, localRole) {
  if (typeof data !== "string" || data.length > MAX_SIGNALING_MESSAGE_BYTES) return null;
  if (new Blob([data]).size > MAX_SIGNALING_MESSAGE_BYTES) return null;

  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isPlainObject(msg) || typeof msg.type !== "string") return null;

  const peerRole = localRole === "sender" ? "receiver" : "sender";
  if (msg.type === "peer-joined" || msg.type === "peer-left") {
    return hasExactKeys(msg, ["type", "role"]) && msg.role === peerRole ? msg : null;
  }
  if (msg.type === "room-closed") {
    return (hasExactKeys(msg, ["type", "reason"]) && typeof msg.reason === "string" && msg.reason.length <= 512)
      ? msg : null;
  }
  if (msg.type === "transfer-completed") {
    return localRole === "sender" && hasExactKeys(msg, ["type"]) ? msg : null;
  }
  if (msg.type === "offer" || msg.type === "answer") {
    const expectedRole = msg.type === "offer" ? "receiver" : "sender";
    const sdp = msg.sdp;
    return localRole === expectedRole && hasExactKeys(msg, ["type", "sdp"]) &&
      hasExactKeys(sdp, ["type", "sdp"]) && sdp.type === msg.type &&
      typeof sdp.sdp === "string" && sdp.sdp.length > 0 ? msg : null;
  }
  if (msg.type === "ice") {
    return hasExactKeys(msg, ["type", "candidate"]) && isValidIceCandidate(msg.candidate) ? msg : null;
  }
  return null;
}

function formatBytes(n) {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function toast(msg, tone = "dark") {
  const colors = {
    dark: "bg-slate-800 text-slate-100",
    success: "bg-emerald-600 text-white",
    error: "bg-red-600 text-white",
    info: "bg-blue-600 text-white",
  };
  const node = document.createElement("div");
  node.className = `pointer-events-auto rounded-full px-4 py-2 text-xs font-medium shadow-lg animate-in ${colors[tone] || colors.dark}`;
  node.textContent = msg;
  $("toast-box").appendChild(node);
  setTimeout(() => {
    node.style.opacity = "0";
    node.style.transition = "opacity 0.2s";
    setTimeout(() => node.remove(), 220);
  }, 2400);
}

function copyText(text, label) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast(label, "success")).catch(() => fallbackCopy(text, label));
  } else {
    fallbackCopy(text, label);
  }
}

function fallbackCopy(text, label) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    toast(label, "success");
  } catch {
    toast("複製失敗，請手動選取", "error");
  }
  ta.remove();
}

function setBadge(id, text, style = "slate") {
  const map = {
    slate: "bg-slate-800 text-slate-300",
    blue: "bg-blue-950 text-blue-300",
    green: "bg-emerald-950 text-emerald-300",
    amber: "bg-amber-950 text-amber-300",
    red: "bg-red-950 text-red-300",
  };
  const el = $(id);
  el.className = `rounded-full px-2.5 py-0.5 text-[11px] font-medium ${map[style] || map.slate}`;
  el.textContent = text;
}

function renderQR(url) {
  const box = $("qr-container");
  if (typeof window.qrcode === "function") {
    try {
      const qr = window.qrcode(0, "M");
      qr.addData(url);
      qr.make();
      box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
      return;
    } catch {}
  }
  box.innerHTML = `<div class="h-28 w-28 flex items-center justify-center text-[11px] text-slate-400">QR 載入失敗</div>`;
}

function addHistory(role, code, label, size, status) {
  state.history.unshift({
    role,
    code,
    label,
    size,
    status,
    time: new Date().toLocaleTimeString("zh-TW", { hour12: false }),
  });
  $("history-count").textContent = `${state.history.length} 筆`;
  $("history-empty").classList.add("hidden");
  $("history-list").classList.remove("hidden");
  $("history-list").innerHTML = state.history.map((h) => `
    <li class="flex items-center justify-between gap-3 px-5 py-2.5 text-xs">
      <div class="min-w-0 flex items-center gap-2.5">
        <span class="rounded bg-slate-800 px-1.5 py-0.5 font-mono font-bold">${h.code}</span>
        <div class="min-w-0">
          <p class="font-medium truncate">${escapeHtml(h.label)}</p>
          <p class="text-[11px] text-slate-400 tabular-nums">${h.role} · ${formatBytes(h.size)} · ${h.time}</p>
        </div>
      </div>
      <span class="shrink-0 text-[11px] font-medium ${h.status ==="已完成" ? "text-emerald-400" : "text-slate-400"}">${h.status}</span>
    </li>
  `).join("");
}

function cleanupConnection() {
  state.intentionalClose = true;
  state.signalingAuthenticated = false;
  state.cancelAfterAuth = false;
  clearInterval(state.countdownTimer);
  try { state.ws?.close(); } catch {}
  try { state.pc?.close(); } catch {}
  state.ws = null;
  state.pc = null;
}

// ---------- Tabs ----------
function switchTab(tab) {
  state.tab = tab;
  const isSend = tab === "send";
  $("panel-send").classList.toggle("hidden", !isSend);
  $("panel-recv").classList.toggle("hidden", isSend);
  $("tab-send").className = `rounded-lg px-3 py-1.5 transition ${isSend ? "bg-slate-700 text-white shadow-sm" : "text-slate-400"}`;
  $("tab-recv").className = `rounded-lg px-3 py-1.5 transition ${!isSend ? "bg-slate-700 text-white shadow-sm" : "text-slate-400"}`;
}
$("tab-send").addEventListener("click", () => switchTab("send"));
$("tab-recv").addEventListener("click", () => switchTab("recv"));

// ---------- Send Type ----------
function updateCreateBtn() {
  const ready = state.sendType === "file"
    ? state.files.length > 0
    : $("text-input").value.trim().length > 0;
  $("btn-create-code").disabled = !ready;
}

function renderSendType() {
  const isFile = state.sendType === "file";
  $("sender-file-area").classList.toggle("hidden", !isFile);
  $("sender-text-area").classList.toggle("hidden", isFile);
  $("send-type-file").className = `rounded-lg py-2 transition ${isFile ? "bg-slate-700 text-white shadow-sm" : "text-slate-400"}`;
  $("send-type-text").className = `rounded-lg py-2 transition ${!isFile ? "bg-slate-700 text-white shadow-sm" : "text-slate-400"}`;
  updateCreateBtn();
}

$("send-type-file").addEventListener("click", () => { state.sendType = "file"; renderSendType(); });
$("send-type-text").addEventListener("click", () => { state.sendType = "text"; renderSendType(); });
$("text-input").addEventListener("input", () => {
  $("text-char-count").textContent = `${$("text-input").value.length} 字`;
  updateCreateBtn();
});

// ---------- Multi-File Management ----------
function renderFiles() {
  const total = state.files.reduce((s, f) => s + f.size, 0);
  $("file-count").textContent = state.files.length;
  $("file-total-size").textContent = formatBytes(total);
  $("file-list-wrap").classList.toggle("hidden", state.files.length === 0);

  $("file-list").innerHTML = state.files.map((f, idx) => `
    <li class="flex items-center justify-between gap-2 px-3.5 py-2 text-xs">
      <div class="min-w-0">
        <p class="font-medium truncate">${escapeHtml(f.name)}</p>
        <p class="text-[11px] text-slate-400 tabular-nums">${formatBytes(f.size)}</p>
      </div>
      <button type="button" data-rm="${idx}" class="text-slate-400 hover:text-red-500 px-1">移除</button>
    </li>
  `).join("");

  $("file-list").querySelectorAll("[data-rm]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.files.splice(Number(btn.dataset.rm), 1);
      renderFiles();
    });
  });
  updateCreateBtn();
}

function addFiles(list) {
  const incoming = Array.from(list);
  if (!incoming.length) return;

  if (state.files.length + incoming.length > MAX_FILES) {
    toast(`最多只能選擇 ${MAX_FILES} 個檔案。請移除部分檔案後再選。`, "error");
    return;
  }

  const oversized = incoming.find((file) => file.size > MAX_FILE_SIZE);
  if (oversized) {
    toast("單一檔案超過 100 MiB 上限，請改選較小檔案。", "error");
    return;
  }

  const totalSize = [...state.files, ...incoming]
    .reduce((sum, file) => sum + file.size, 0);

  if (totalSize > MAX_TOTAL_SIZE) {
    toast("單次傳輸總容量超過 200 MiB 上限，請移除部分檔案。", "error");
    return;
  }

  state.files.push(...incoming);
  renderFiles();
}
const dropZone = $("drop-zone");
const fileInput = $("file-input");
dropZone.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", (e) => {
  if (e.target.files.length) addFiles(e.target.files);
  fileInput.value = "";
});
["dragenter", "dragover"].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add("drop-active"); }));
["dragleave", "drop"].forEach((ev) => dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove("drop-active"); }));
dropZone.addEventListener("drop", (e) => { if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files); });
$("btn-clear-files").addEventListener("click", () => { state.files = []; renderFiles(); });

function renderCodeDigits(code) {
  $("sender-code-digits").innerHTML = code.split("").map((d, i) => `
    <span class="flex h-12 w-9 sm:h-14 sm:w-11 items-center justify-center rounded-xl border border-blue-800 bg-slate-900 font-mono text-xl sm:text-2xl font-bold text-blue-400 shadow-sm tabular-nums">${d}</span>
    ${i === 2 ? '<span class="text-blue-700 font-bold select-none">-</span>' : ""}
  `).join("");
}

function startCountdown(expiresAt) {
  clearInterval(state.countdownTimer);
  state.countdownTimer = setInterval(() => {
    const left = Math.ceil((expiresAt - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(state.countdownTimer);
      $("sender-countdown").textContent = "00:00";
      setBadge("sender-badge", "已過期", "amber");
      $("send-status").textContent = "代碼已過期並自動釋放";
      $("btn-sender-cancel").classList.add("hidden");
      $("btn-sender-new").classList.remove("hidden");
      return;
    }
    $("sender-countdown").textContent = formatDuration(left);
  }, 500);
}

// ---------- Sender Flow ----------
$("btn-create-code").addEventListener("click", async () => {
  const kind = state.sendType;
  const files = [...state.files];
  const textPayload = $("text-input").value;
  if (kind === "file" && files.length === 0) return;
  if (kind === "text" && !textPayload.trim()) return;
  if (kind === "text") {
    const textSize = new Blob([textPayload]).size;

    if (textSize > MAX_TEXT_SIZE) {
      toast("文字內容不能超過 1 MB", "error");
      return;
    }
  }

  $("btn-create-code").disabled = true;
  const ttlSec = Number($("ttl-select").value);
  const burnAfterRead = $("burn-toggle").checked;
  const pin = $("pin-input").value.trim();
  if (pin && (pin.length < 4 || pin.length > 12)) {
    toast("提取密碼需為 4 至 12 個字元", "error");
    $("btn-create-code").disabled = false;
    return;
  }

  let data;
  try {
    const res = await fetch(`${SIGNALING_BASE}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ttlSec, burnAfterRead, kind, pin }),
    });
    data = await res.json();
    if (!res.ok) throw new Error(data.error || "建立代碼失敗");
  } catch (err) {
    toast(err.message || "無法連線至信令伺服器", "error");
    $("btn-create-code").disabled = false;
    return;
  }

  state.activeCode = data.code;
  state.signalingAuthenticated = false;
  state.cancelAfterAuth = false;
  const totalSize = kind === "file"
    ? files.reduce((s, f) => s + f.size, 0)
    : new Blob([textPayload]).size;

  renderCodeDigits(data.code);
  const shareLink = `${location.origin}${location.pathname}?code=${data.code}`;
  renderQR(shareLink);

  $("sender-meta-pill").textContent = `${data.hasPin ? "已設密碼" : "免密碼"} · ${burnAfterRead ? "取後即焚" : "可重取"}`;
  $("active-summary").textContent = kind === "file"
    ? (files.length === 1 ? files[0].name : `${files[0].name} 等 ${files.length} 個檔案`)
    : "純文字／連結訊息";
  $("active-sub").textContent = kind === "file" ? `總大小 ${formatBytes(totalSize)}` : `${textPayload.length} 字元`;
  $("send-bar").style.width = "0%";
  $("send-pct").textContent = "0%";
  $("send-status").textContent = "等待接收端輸入代碼或掃碼…";
  $("send-speed").textContent = "—";
  $("btn-sender-cancel").classList.remove("hidden");
  $("btn-sender-new").classList.add("hidden");

  $("sender-setup").classList.add("hidden");
  $("sender-active").classList.remove("hidden");
  setBadge("sender-badge", "等待配對", "blue");
  startCountdown(Date.now() + data.expiresInSec * 1000);

  const iceConfig = await getIceConfig();
  state.intentionalClose = false;
  const senderTicket = data.senderTicket;
  const ws = new WebSocket(wsUrl(data.code, "sender"));
  let pc = null;
  let dc = null;
  let localIceQueue = [];
  let remoteIceQueue = [];
  let localIceCount = 0;
  let remoteIceCount = 0;
  let remoteDescriptionReady = false;
  let senderPeerJoined = false;
  let senderAnswerReceived = false;
  let senderRoomClosed = false;
  state.ws = ws;
  let senderTransferComplete = false;
  let senderInterrupted = false;
  let senderDisconnectTimer = null;
  let senderConnectTimeout = null;
  const startSenderConnectTimeout = () => {
    clearTimeout(senderConnectTimeout);
    senderConnectTimeout = setTimeout(() => {
    if (!senderTransferComplete && dc.readyState !== "open") {
      markSenderInterrupted("建立點對點連線逾時，請確認雙方網路後重新建立房間。");
    }
    }, 45000);
  };
  const markSenderInterrupted = (reason = "連線已中斷，檔案尚未完整送達。請重新建立房間後再傳一次。") => {
    if (senderTransferComplete || senderInterrupted || state.intentionalClose) return;
    senderInterrupted = true;
    state.intentionalClose = true;
    clearTimeout(senderDisconnectTimer);
    clearTimeout(senderConnectTimeout);
    setBadge("sender-badge", "傳輸中斷", "red");
    $("send-status").textContent = reason;
    $("send-speed").textContent = "—";
    $("btn-sender-cancel").classList.add("hidden");
    $("btn-sender-new").classList.remove("hidden");
    toast("傳輸已中斷，檔案未確認完整", "error");
    try { dc?.close(); } catch {}
    try { pc?.close(); } catch {}
    try { ws.close(); } catch {}
  };
  const watchSenderPeerState = () => {
    if (senderTransferComplete || senderInterrupted) return;
    if (pc.connectionState === "failed") {
      markSenderInterrupted("點對點連線失敗，檔案尚未完整送達。請重新建立房間後再傳一次。");
    } else if (pc.connectionState === "disconnected") {
      clearTimeout(senderDisconnectTimer);
      senderDisconnectTimer = setTimeout(() => {
        if (pc.connectionState === "disconnected") markSenderInterrupted();
      }, 8000);
    } else if (pc.connectionState === "connected") {
      clearTimeout(senderDisconnectTimer);
    }
  };
  function createSenderPeerConnection() {
    pc = new RTCPeerConnection(iceConfig);
    dc = pc.createDataChannel("watnexis", { ordered: true });
    dc.bufferedAmountLowThreshold = 512 * 1024;
    state.pc = pc;
    pc.onconnectionstatechange = watchSenderPeerState;
    pc.oniceconnectionstatechange = watchSenderPeerState;
    dc.onerror = () => markSenderInterrupted();
    dc.onclose = () => {
      if (!senderTransferComplete) markSenderInterrupted();
    };
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      if (++localIceCount > MAX_ICE_CANDIDATES) {
        markSenderInterrupted("ICE 候選超過限制或信令傳送失敗，請重新建立房間。");
        return;
      }
      try {
        if (ws.readyState === WebSocket.OPEN && state.signalingAuthenticated) ws.send(JSON.stringify({ type: "ice", candidate: e.candidate }));
        else {
          if (localIceQueue.length >= MAX_ICE_CANDIDATES) throw new Error("ICE queue limit exceeded");
          localIceQueue.push(e.candidate);
        }
      } catch {
        markSenderInterrupted("ICE 候選超過限制或信令傳送失敗，請重新建立房間。");
      }
    };
    dc.onopen = handleSenderDataChannelOpen;
    startSenderConnectTimeout();
  }
  ws.onerror = () => markSenderInterrupted("信令連線發生錯誤，請重新建立房間後再傳一次。");
  ws.onclose = () => {
    if (!senderTransferComplete && !state.intentionalClose) {
      markSenderInterrupted("信令連線已中斷，檔案尚未確認完整。請重新建立房間後再傳一次。");
    }
  };

  ws.onopen = () => {
    try {
      if (!sendWebSocketAuth(ws, senderTicket)) throw new Error("Unable to authenticate signaling socket");
    } catch {
      markSenderInterrupted("信令驗證失敗，請重新建立房間後再傳一次。");
    }
  };

  ws.onmessage = async (evt) => {
    try {
      if (!state.signalingAuthenticated) {
        if (!isAuthOk(evt.data)) throw new Error("Invalid WebSocket authentication response");
        state.signalingAuthenticated = true;
        if (state.cancelAfterAuth) {
          state.cancelAfterAuth = false;
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel" }));
          cleanupConnection();
          state.files = [];
          renderFiles();
          $("sender-active").classList.add("hidden");
          $("sender-setup").classList.remove("hidden");
          $("btn-sender-cancel").disabled = false;
          setBadge("sender-badge", "準備就緒", "slate");
          toast("已取消並釋放代碼", "dark");
          return;
        }
        if (!flushIceQueue(ws, localIceQueue)) throw new Error("ICE queue flush failed");
        return;
      }
      const msg = parsePeerSignal(evt.data, "sender");
      if (!msg) throw new Error("Invalid signaling message");
      if (senderRoomClosed) return;
      if (msg.type === "peer-joined") {
        if (senderPeerJoined) throw new Error("Duplicate peer join");
        if (senderTransferComplete) {
          senderTransferComplete = false;
          senderInterrupted = false;
          senderAnswerReceived = false;
          remoteDescriptionReady = false;
          localIceQueue = [];
          remoteIceQueue = [];
          localIceCount = 0;
          remoteIceCount = 0;
          try {
            if (dc) { dc.onclose = null; dc.onerror = null; dc.close(); }
            if (pc) { pc.onconnectionstatechange = null; pc.oniceconnectionstatechange = null; pc.onicecandidate = null; pc.close(); }
          } catch {}
          createSenderPeerConnection();
          setBadge("sender-badge", "等待接收", "blue");
          $("send-bar").style.width = "0%";
          $("send-pct").textContent = "0%";
        }
        senderPeerJoined = true;
        setBadge("sender-badge", "配對中", "blue");
        $("send-status").textContent = "接收端已連線，建立點對點通道…";
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (ws.readyState !== WebSocket.OPEN) throw new Error("Signaling socket closed");
        if (!state.signalingAuthenticated || ws.readyState !== WebSocket.OPEN) throw new Error("Signaling socket is not authenticated");
        ws.send(JSON.stringify({ type: "offer", sdp: offer }));
      } else if (msg.type === "answer") {
        if (!senderPeerJoined || senderAnswerReceived) throw new Error("Unexpected answer");
        senderAnswerReceived = true;
        await pc.setRemoteDescription(msg.sdp);
        remoteDescriptionReady = true;
        while (remoteIceQueue.length) await pc.addIceCandidate(remoteIceQueue.shift());
      } else if (msg.type === "ice") {
        if (++remoteIceCount > MAX_ICE_CANDIDATES) throw new Error("Too many ICE candidates");
        if (remoteDescriptionReady) await pc.addIceCandidate(msg.candidate);
        else {
          if (remoteIceQueue.length >= MAX_ICE_CANDIDATES) throw new Error("ICE queue limit exceeded");
          remoteIceQueue.push(msg.candidate);
        }
      } else if (msg.type === "peer-left") {
        if (senderTransferComplete && !burnAfterRead) {
          clearTimeout(senderConnectTimeout);
          clearTimeout(senderDisconnectTimer);
          if (dc) { dc.onclose = null; dc.onerror = null; try { dc.close(); } catch {} }
          if (pc) { pc.onconnectionstatechange = null; pc.oniceconnectionstatechange = null; pc.onicecandidate = null; try { pc.close(); } catch {} }
          dc = null;
          pc = null;
          state.pc = null;
          senderPeerJoined = false;
          senderAnswerReceived = false;
          remoteDescriptionReady = false;
          $("send-status").textContent = "本次接收完成；代碼效期內可由另一台裝置再次接收。";
        } else {
          markSenderInterrupted("接收端已離線，檔案尚未確認完整。請重新建立房間後再傳一次。");
        }
      } else if (msg.type === "room-closed") {
        senderRoomClosed = true;
        state.intentionalClose = true;
        clearTimeout(senderConnectTimeout);
        clearTimeout(senderDisconnectTimer);
        clearInterval(state.countdownTimer);
        $("sender-countdown").textContent = "已銷毀";
        if (String(msg.reason || "").includes("接收完成")) {
          senderTransferComplete = true;
          setBadge("sender-badge", "已接收", "green");
          try { dc?.close(); } catch {}
        } else {
          setBadge("sender-badge", "已結束", "amber");
        }
        if (dc) { dc.onclose = null; dc.onerror = null; try { dc.close(); } catch {} }
        if (pc) {
          pc.onconnectionstatechange = null;
          pc.oniceconnectionstatechange = null;
          pc.onicecandidate = null;
          try { pc.close(); } catch {}
        }
        dc = null;
        pc = null;
        state.pc = null;
        $("send-status").textContent = msg.reason || "代碼已銷毀";
        $("btn-sender-cancel").classList.add("hidden");
        $("btn-sender-new").classList.remove("hidden");
      } else if (msg.type === "transfer-completed") {
        senderTransferComplete = true;
        setBadge("sender-badge", "已接收", "green");
        $("send-status").textContent = "對方已完成接收（代碼效期內仍有效）";
        clearTimeout(senderConnectTimeout);
        try { dc?.close(); } catch {}
        try { pc?.close(); } catch {}
      }
    } catch {
      markSenderInterrupted("收到無效或無法處理的信令訊息，請重新建立房間。");
    }
  };

  async function handleSenderDataChannelOpen() {
    clearTimeout(senderConnectTimeout);
    setBadge("sender-badge", "傳輸中", "blue");

    if (kind === "text") {
      try {
        if (dc.readyState !== "open") throw new Error("DataChannel closed");
        if (isHttpUrl(textPayload.trim())) dc.send(JSON.stringify({ type: "link-payload", url: textPayload.trim() }));
        else dc.send(JSON.stringify({ type: "text-payload", text: textPayload }));
      } catch {
        markSenderInterrupted();
        return;
      }
      $("send-bar").style.width = "100%";
      $("send-pct").textContent = "100%";
      $("send-status").textContent = "文字已安全送達";
      $("send-speed").textContent = "完成";
      addHistory("傳送", data.code, "文字訊息", totalSize, "已完成");
      toast("文字訊息已送出！", "success");
      return;
    }

    // 多檔傳輸：先送整體檔案清單
    try {
      if (dc.readyState !== "open") throw new Error("DataChannel closed");
      dc.send(JSON.stringify({
        type: "manifest",
        totalSize,
        files: files.map((f) => ({ name: f.name, size: f.size, mime: f.type || "application/octet-stream" })),
      }));
    } catch {
      markSenderInterrupted();
      return;
    }

    const startTime = performance.now();
    let totalSent = 0;

    try {
    for (let i = 0; i < files.length; i++) {
      if (dc.readyState !== "open" || senderInterrupted) throw new Error("DataChannel closed");
      const file = files[i];
      dc.send(JSON.stringify({ type: "file-start", index: i, name: file.name, size: file.size, mime: file.type || "application/octet-stream" }));

      let offset = 0;
      while (offset < file.size) {
        if (dc.readyState !== "open" || senderInterrupted) throw new Error("DataChannel closed");
        if (dc.bufferedAmount > HIGH_WATER_MARK) {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => finish(new Error("傳輸等待逾時")), 30000);
            const onLow = () => finish();
            const onClose = () => finish(new Error("連線已中斷"));
            const onError = () => finish(new Error("資料通道發生錯誤"));
            function finish(error) {
              clearTimeout(timeout);
              dc.removeEventListener("bufferedamountlow", onLow);
              dc.removeEventListener("close", onClose);
              dc.removeEventListener("error", onError);
              if (error) reject(error); else resolve();
            }
            dc.addEventListener("bufferedamountlow", onLow, { once: true });
            dc.addEventListener("close", onClose, { once: true });
            dc.addEventListener("error", onError, { once: true });
            if (dc.readyState !== "open") finish(new Error("連線已中斷"));
          });
        }
        const chunk = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
        if (dc.readyState !== "open" || senderInterrupted) throw new Error("DataChannel closed");
        dc.send(chunk);
        offset += chunk.byteLength;
        totalSent += chunk.byteLength;

        const pct = totalSize > 0 ? Math.min(100, Math.round((totalSent / totalSize) * 100)) : 100;
        const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
        const speedMBs = (totalSent / 1024 / 1024 / elapsedSec).toFixed(1);
        $("send-bar").style.width = `${pct}%`;
        $("send-pct").textContent = `${pct}%`;
        $("send-status").textContent = `傳送 ${i + 1}/${files.length} · ${formatBytes(totalSent)} / ${formatBytes(totalSize)}`;
        $("send-speed").textContent = `${speedMBs} MB/s`;
      }

      dc.send(JSON.stringify({ type: "file-end", index: i }));
    }

    if (dc.readyState !== "open" || senderInterrupted) throw new Error("DataChannel closed");
    dc.send(JSON.stringify({ type: "all-done" }));
    $("send-bar").style.width = "100%";
    $("send-pct").textContent = "100%";
    $("send-status").textContent = "全數傳送完成，等待對方收件確認…";
    $("send-speed").textContent = "完成";
    addHistory("傳送", data.code, files.length === 1 ? files[0].name : `${files.length} 個檔案`, totalSize, "等待確認");
    toast("資料已送出，等待接收端確認", "info");
    } catch (error) {
      if (!senderInterrupted) markSenderInterrupted(error.message === "傳輸等待逾時" ? "傳輸等待逾時，連線可能已中斷。請重新建立房間後再傳一次。" : undefined);
    }
  }

  createSenderPeerConnection();
});

$("btn-copy-code").addEventListener("click", () => {
  if (state.activeCode) copyText(state.activeCode, `已複製代碼：${state.activeCode}`);
});

$("btn-copy-link").addEventListener("click", () => {
  if (state.activeCode) {
    copyText(`${location.origin}${location.pathname}?code=${state.activeCode}`, "已複製直達取件連結");
  }
});

$("btn-sender-cancel").addEventListener("click", () => {
  if (state.activeCode && !state.signalingAuthenticated) {
    state.cancelAfterAuth = true;
    $("btn-sender-cancel").disabled = true;
    toast("正在完成連線驗證後取消…", "info");
    return;
  }
  if (state.ws && state.ws.readyState === 1 && state.signalingAuthenticated) {
    state.ws.send(JSON.stringify({ type: "cancel" }));
  }
  cleanupConnection();
  state.files = [];
  renderFiles();
  $("sender-active").classList.add("hidden");
  $("sender-setup").classList.remove("hidden");
  $("btn-sender-cancel").disabled = false;
  setBadge("sender-badge", "準備就緒", "slate");
  toast("已取消並釋放代碼", "dark");
});

$("btn-sender-new").addEventListener("click", () => {
  cleanupConnection();
  state.files = [];
  $("text-input").value = "";
  $("text-char-count").textContent = "0 字";
  $("pin-input").value = "";
  renderFiles();
  $("sender-active").classList.add("hidden");
  $("sender-setup").classList.remove("hidden");
  setBadge("sender-badge", "準備就緒", "slate");
});

// ---------- Receiver OTP & Flow ----------
const otpInputs = Array.from(document.querySelectorAll(".otp-input"));
function getOtp() { return otpInputs.map((i) => i.value.trim()).join(""); }
function setOtp(code) { code.slice(0, 6).split("").forEach((ch, idx) => { if (otpInputs[idx]) otpInputs[idx].value = ch; }); }
function clearOtp() { otpInputs.forEach((i) => { i.value = ""; }); otpInputs[0].focus(); }

otpInputs.forEach((input, idx) => {
  input.addEventListener("input", (e) => {
    const clean = e.target.value.replace(/\D/g, "");
    e.target.value = clean.slice(-1);
    if (clean && idx < 5) otpInputs[idx + 1].focus();
    $("recv-error").classList.add("hidden");
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Backspace" && !input.value && idx > 0) otpInputs[idx - 1].focus();
    if (e.key === "Enter" && getOtp().length === 6) startReceive();
  });
  input.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData("text").replace(/\D/g, "").slice(0, 6);
    if (!text) return;
    setOtp(text);
    otpInputs[Math.min(text.length, 5)].focus();
  });
});

$("btn-clear-otp").addEventListener("click", () => {
  clearOtp();
  $("recv-pin-wrap").classList.add("hidden");
  $("recv-pin-input").value = "";
  $("recv-error").classList.add("hidden");
});

function showRecvError(msg) {
  $("recv-error").textContent = msg;
  $("recv-error").classList.remove("hidden");
}

function startLockCountdown(seconds) {
  let left = seconds;
  $("btn-recv-connect").disabled = true;
  otpInputs.forEach((i) => { i.disabled = true; });
  clearInterval(state.lockTimer);

  const tick = () => {
    if (left <= 0) {
      clearInterval(state.lockTimer);
      $("btn-recv-connect").disabled = false;
      otpInputs.forEach((i) => { i.disabled = false; });
      $("recv-error").classList.add("hidden");
      $("attempts-left").textContent = "5";
      setBadge("recv-badge", "輸入代碼", "slate");
      return;
    }
    showRecvError(`嘗試次數過多，請於 ${left} 秒後再試`);
    setBadge("recv-badge", `鎖定 ${left}s`, "red");
    left -= 1;
  };
  tick();
  state.lockTimer = setInterval(tick, 1000);
}

async function startReceive() {
  const code = getOtp();
  const pin = $("recv-pin-input").value.trim();
  if (!/^\d{6}$/.test(code)) {
    showRecvError("請完整輸入 6 位數字代碼");
    return;
  }

  $("btn-recv-connect").disabled = true;
  $("recv-error").classList.add("hidden");

  let data;
  try {
    const res = await fetch(`${SIGNALING_BASE}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, pin }),
    });
    data = await res.json();
    if (!res.ok || !data.ok) {
      if (data.needPin) $("recv-pin-wrap").classList.remove("hidden");
      if (typeof data.attemptsLeft === "number") $("attempts-left").textContent = String(data.attemptsLeft);
      if (res.status === 429 && data.retryAfterSec) {
        startLockCountdown(data.retryAfterSec);
        return;
      }
      showRecvError(data.error || "找不到此代碼或已失效");
      $("btn-recv-connect").disabled = false;
      return;
    }
  } catch {
    showRecvError("無法連線至信令伺服器，請確認 SIGNALING_BASE 設定");
    $("btn-recv-connect").disabled = false;
    return;
  }

  $("attempts-left").textContent = "5";
  $("recv-code-label").textContent = code;
  $("recv-type-badge").textContent = data.kind === "text" ? "文字訊息" : "檔案傳輸";
  $("recv-files-list").classList.add("hidden");
  $("recv-text-box").classList.add("hidden");
  $("recv-progress-card").classList.toggle("hidden", data.kind === "text");
  $("recv-bar").style.width = "0%";
  $("recv-pct").textContent = "0%";
  $("recv-bytes").textContent = "—";
  $("recv-speed").textContent = "—";
  $("recv-status").textContent = "建立點對點連線中…";
  $("recv-entry").classList.add("hidden");
  $("recv-active").classList.remove("hidden");
  setBadge("recv-badge", "連線中", "blue");

  const iceConfig = await getIceConfig();
  state.intentionalClose = false;
  const receiverTicket = data.receiverTicket;
  state.signalingAuthenticated = false;
  state.cancelAfterAuth = false;
  const ws = new WebSocket(wsUrl(code, "receiver"));
  const pc = new RTCPeerConnection(iceConfig);
  const localIceQueue = [];
  const remoteIceQueue = [];
  let localIceCount = 0;
  let remoteIceCount = 0;
  let remoteDescriptionReady = false;
  let receiverPeerJoined = false;
  let receiverOfferReceived = false;
  state.ws = ws;
  state.pc = pc;
  let receiverTransferComplete = false;
  let receiverInterrupted = false;
  let receiverDisconnectTimer = null;
  state.cleanupReceiverData = () => {};
  const receiverConnectTimeout = setTimeout(() => {
    if (!receiverTransferComplete && (!dc || dc.readyState !== "open")) {
      markReceiverInterrupted("建立點對點連線逾時，請確認雙方網路後重新加入房間。");
    }
  }, 45000);
  const markReceiverInterrupted = (reason = "連線已中斷，未完成的檔案無法使用。請重新加入房間並重新傳輸。") => {
    if (receiverTransferComplete || receiverInterrupted || state.intentionalClose) return;
    receiverInterrupted = true;
    state.cleanupReceiverData();
    state.intentionalClose = true;
    clearTimeout(receiverDisconnectTimer);
    clearTimeout(receiverConnectTimeout);
    setBadge("recv-badge", "傳輸中斷", "red");
    $("recv-status").textContent = reason;
    $("recv-speed").textContent = "—";
    toast("傳輸已中斷，未完成的檔案不會標示為成功", "error");
    try { dc?.close(); } catch {}
    try { pc.close(); } catch {}
    try { ws.close(); } catch {}
  };
  const watchReceiverPeerState = () => {
    if (receiverTransferComplete || receiverInterrupted) return;
    if (pc.connectionState === "failed") {
      markReceiverInterrupted("點對點連線失敗，未完成的檔案無法使用。請重新加入房間並重新傳輸。");
    } else if (pc.connectionState === "disconnected") {
      clearTimeout(receiverDisconnectTimer);
      receiverDisconnectTimer = setTimeout(() => {
        if (pc.connectionState === "disconnected") markReceiverInterrupted();
      }, 8000);
    } else if (pc.connectionState === "connected") {
      clearTimeout(receiverDisconnectTimer);
    }
  };
  pc.onconnectionstatechange = watchReceiverPeerState;
  pc.oniceconnectionstatechange = watchReceiverPeerState;
  ws.onerror = () => markReceiverInterrupted("信令連線發生錯誤，請重新加入房間並傳輸。");
  ws.onclose = () => {
    if (!receiverTransferComplete && !state.intentionalClose) {
      markReceiverInterrupted("信令連線已中斷，請重新加入房間並重新傳輸。");
    }
  };

  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    if (++localIceCount > MAX_ICE_CANDIDATES) {
      markReceiverInterrupted("ICE 候選超過限制或信令傳送失敗，請重新加入房間。");
      return;
    }
    try {
      if (ws.readyState === WebSocket.OPEN && state.signalingAuthenticated) ws.send(JSON.stringify({ type: "ice", candidate: e.candidate }));
      else {
        if (localIceQueue.length >= MAX_ICE_CANDIDATES) throw new Error("ICE queue limit exceeded");
        localIceQueue.push(e.candidate);
      }
    } catch {
      markReceiverInterrupted("ICE 候選超過限制或信令傳送失敗，請重新加入房間。");
    }
  };
  ws.onopen = () => {
    try {
      if (!sendWebSocketAuth(ws, receiverTicket)) throw new Error("Unable to authenticate signaling socket");
    } catch {
      markReceiverInterrupted("信令驗證失敗，請重新加入房間並重新傳輸。");
    }
  };

  ws.onmessage = async (evt) => {
    try {
      if (!state.signalingAuthenticated) {
        if (!isAuthOk(evt.data)) throw new Error("Invalid WebSocket authentication response");
        state.signalingAuthenticated = true;
        if (!flushIceQueue(ws, localIceQueue)) throw new Error("ICE queue flush failed");
        return;
      }
      const msg = parsePeerSignal(evt.data, "receiver");
      if (!msg) throw new Error("Invalid signaling message");
      if (receiverTransferComplete || receiverInterrupted) return;
      if (msg.type === "peer-joined") {
        if (receiverPeerJoined) throw new Error("Duplicate peer join");
        receiverPeerJoined = true;
      } else if (msg.type === "offer") {
        if (!receiverPeerJoined || receiverOfferReceived) throw new Error("Unexpected offer");
        receiverOfferReceived = true;
        await pc.setRemoteDescription(msg.sdp);
        remoteDescriptionReady = true;
        while (remoteIceQueue.length) await pc.addIceCandidate(remoteIceQueue.shift());
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (!state.signalingAuthenticated || ws.readyState !== WebSocket.OPEN) throw new Error("Signaling socket is not authenticated");
        ws.send(JSON.stringify({ type: "answer", sdp: answer }));
      } else if (msg.type === "ice") {
        if (++remoteIceCount > MAX_ICE_CANDIDATES) throw new Error("Too many ICE candidates");
        if (remoteDescriptionReady) await pc.addIceCandidate(msg.candidate);
        else {
          if (remoteIceQueue.length >= MAX_ICE_CANDIDATES) throw new Error("ICE queue limit exceeded");
          remoteIceQueue.push(msg.candidate);
        }
      } else if (msg.type === "peer-left") {
        markReceiverInterrupted("傳送端已離線，未完成的檔案無法使用。請重新加入房間並重新傳輸。");
      } else if (msg.type === "room-closed") {
        markReceiverInterrupted(msg.reason || "傳輸房間已關閉，請重新建立傳輸。");
      }
    } catch {
      markReceiverInterrupted("收到無效或無法處理的信令訊息，請重新加入房間。");
    }
  };

  let dc = null;
  pc.ondatachannel = (event) => {
    if (dc || receiverTransferComplete || receiverInterrupted) {
      try { event.channel.close(); } catch {}
      if (!receiverTransferComplete && !receiverInterrupted) markReceiverInterrupted("收到多個資料通道，已中止傳輸。");
      return;
    }
    clearTimeout(receiverConnectTimeout);
    dc = event.channel;
    dc.onerror = () => markReceiverInterrupted();
    dc.onclose = () => {
      if (!receiverTransferComplete) markReceiverInterrupted();
    };
    dc.binaryType = "arraybuffer";

    const expectedKind = data.kind === "text" ? "text" : "file";
    let transferState = expectedKind === "text" ? "awaiting-text" : "awaiting-manifest";
    let totalSize = 0;
    let totalReceived = 0;
    let startTime = 0;
    let currentMeta = null;
    let currentChunks = [];
    let currentFileReceived = 0;
    let manifestFiles = null;
    let completedFileIndexes = new Set();
    state.receivedFiles = [];

    state.cleanupReceiverData = () => {
      transferState = "interrupted";
      currentMeta = null;
      currentChunks = [];
      currentFileReceived = 0;
      manifestFiles = null;
      completedFileIndexes.clear();
      totalSize = 0;
      totalReceived = 0;
      state.receivedFiles.forEach((file) => {
        try { URL.revokeObjectURL(file.url); } catch {}
      });
      state.receivedFiles = [];
      $("recv-files-list").innerHTML = "";
      $("recv-files-list").classList.add("hidden");
    };

    const failDataChannel = (reason = "收到不合法的傳輸資料，已中止傳輸。") => {
      markReceiverInterrupted(reason);
    };

    dc.onmessage = (e) => {
      if (receiverInterrupted) return;
      if (receiverTransferComplete || transferState === "completed") {
        try { dc.close(); } catch {}
        return;
      }

      try {
        if (typeof e.data === "string") {
          if (e.data.length > MAX_CONTROL_MESSAGE_CHARS) {
            failDataChannel("收到超過大小限制的控制訊息，已中止傳輸。");
            return;
          }
          let msg;
          try {
            msg = JSON.parse(e.data);
          } catch {
            failDataChannel("收到無效訊息，已中止傳輸。");
            return;
          }
          if (!isPlainObject(msg) || typeof msg.type !== "string") {
            failDataChannel("收到不合法的訊息格式，已中止傳輸。");
            return;
          }

          if (msg.type === "text-payload" || msg.type === "link-payload") {
            const isLink = msg.type === "link-payload";
            const keys = isLink ? ["type", "url"] : ["type", "text"];
            const content = isLink ? msg.url : msg.text;
            const contentSize = typeof content === "string" ? new Blob([content]).size : -1;
            if (
              expectedKind !== "text" || transferState !== "awaiting-text" ||
              !hasExactKeys(msg, keys) || typeof content !== "string" ||
              contentSize > MAX_TEXT_SIZE ||
              (isLink && !isHttpUrl(content))
            ) {
              failDataChannel("收到不合法或不符合房間類型的文字訊息，已中止傳輸。");
              return;
            }
            transferState = "completed";
            receiverTransferComplete = true;
            $("recv-text-content").textContent = content;
            $("recv-text-box").querySelectorAll("a").forEach((a) => a.remove());
            $("recv-text-box").classList.remove("hidden");
            if (isLink) {
              const link = document.createElement("a");
              link.href = content;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = "開啟連結 ↗";
              link.className = "inline-flex rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white";
              $("recv-text-box").appendChild(link);
            }
            setBadge("recv-badge", isLink ? "已收到連結" : "已收到文字", "green");
            addHistory("接收", code, isLink ? "連結" : "文字訊息", contentSize, "已完成");
            toast(isLink ? "已收到連結！" : "已收到文字訊息！", "success");
            if (state.signalingAuthenticated && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "burn" }));
            return;
          }

          if (msg.type === "manifest") {
            if (
              expectedKind !== "file" || transferState !== "awaiting-manifest" ||
              !hasExactKeys(msg, ["type", "totalSize", "files"]) ||
              !Array.isArray(msg.files) || msg.files.length < 1 || msg.files.length > MAX_FILES ||
              !msg.files.every((file) =>
                isPlainObject(file) &&
                Object.keys(file).every((key) => ["name", "size", "mime"].includes(key)) &&
                typeof file.name === "string" && file.name.length > 0 && file.name.length <= 1024 &&
                Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= MAX_FILE_SIZE &&
                (file.mime === undefined || (typeof file.mime === "string" && file.mime.length <= 255))
              )
            ) {
              failDataChannel("接收到不合法或不符合房間類型的檔案清單，已中止傳輸。");
              return;
            }

            const declaredTotal = msg.files.reduce((sum, file) => sum + file.size, 0);
            if (
              !Number.isSafeInteger(msg.totalSize) || msg.totalSize < 0 ||
              declaredTotal > MAX_TOTAL_SIZE || msg.totalSize !== declaredTotal
            ) {
              failDataChannel("接收到不合法的檔案總容量，已中止傳輸。");
              return;
            }
            manifestFiles = msg.files;
            totalSize = msg.totalSize;
            transferState = "awaiting-file-start";
            startTime = performance.now();
            $("recv-type-badge").textContent = String(msg.files.length) + " 個檔案";
            $("recv-files-list").classList.remove("hidden");
            $("recv-files-list").innerHTML = msg.files.map((file, index) =>
              '<li id="rx-file-' + index + '" class="flex items-center justify-between gap-2 px-3.5 py-2 text-xs">' +
              '<span class="font-medium truncate">' + escapeHtml(file.name) + '</span>' +
              '<span class="shrink-0 text-slate-400 tabular-nums">' + formatBytes(file.size) + '</span></li>'
            ).join("");
            setBadge("recv-badge", "接收中", "blue");
            return;
          }

          if (msg.type === "file-start") {
            if (!hasExactKeys(msg, ["type", "index", "name", "size", "mime"]) ||
                transferState !== "awaiting-file-start" || !manifestFiles ||
                !Number.isInteger(msg.index) || msg.index < 0 || msg.index >= manifestFiles.length) {
              failDataChannel("收到不符合傳輸順序的檔案資訊，已中止傳輸。");
              return;
            }
            const expected = manifestFiles[msg.index];
            if (
              completedFileIndexes.has(msg.index) || !expected ||
              msg.name !== expected.name || !Number.isSafeInteger(msg.size) || msg.size !== expected.size ||
              typeof msg.mime !== "string" || msg.mime.length > 255 ||
              msg.mime !== (expected.mime || "application/octet-stream")
            ) {
              failDataChannel("收到不符合檔案清單的資訊，已中止傳輸。");
              return;
            }
            currentMeta = msg;
            currentChunks = [];
            currentFileReceived = 0;
            transferState = "receiving-file";
            $("recv-status").textContent = "接收中：" + msg.name;
            return;
          }

          if (msg.type === "file-end") {
            if (
              !hasExactKeys(msg, ["type", "index"]) || transferState !== "receiving-file" ||
              !currentMeta || msg.index !== currentMeta.index || currentFileReceived !== currentMeta.size
            ) {
              failDataChannel("檔案資料不完整、重複結束或索引不符，已中止傳輸。");
              return;
            }

            const completedName = currentMeta.name;
            const completedIndex = currentMeta.index;
            const blob = new Blob(currentChunks, { type: currentMeta.mime });
            const url = URL.createObjectURL(blob);
            state.receivedFiles.push({ name: completedName, url });
            completedFileIndexes.add(completedIndex);
            const row = $("rx-file-" + completedIndex);
            if (row) {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = "shrink-0 rounded bg-blue-950 px-2 py-0.5 text-[11px] font-medium text-blue-300";
              btn.textContent = "下載";
              btn.addEventListener("click", () => {
                const link = document.createElement("a");
                link.href = url;
                link.download = completedName;
                link.click();
              });
              row.appendChild(btn);
            }
            currentMeta = null;
            currentChunks = [];
            currentFileReceived = 0;
            transferState = "awaiting-file-start";
            return;
          }

          if (msg.type === "all-done") {
            if (
              !hasExactKeys(msg, ["type"]) || transferState !== "awaiting-file-start" || !manifestFiles ||
              completedFileIndexes.size !== manifestFiles.length || totalReceived !== totalSize
            ) {
              failDataChannel("檔案尚未全部完整接收，已中止傳輸。");
              return;
            }
            transferState = "completed";
            receiverTransferComplete = true;
            clearTimeout(receiverConnectTimeout);
            $("recv-bar").style.width = "100%";
            $("recv-pct").textContent = "100%";
            $("recv-status").textContent = "全部檔案接收完成！";
            $("recv-speed").textContent = "完成";
            setBadge("recv-badge", "已完成", "green");
            addHistory("接收", code, String(state.receivedFiles.length) + " 個檔案", totalSize, "已完成");
            toast("全部檔案接收完成！", "success");
            if (state.signalingAuthenticated && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "burn" }));
            return;
          }

          failDataChannel("收到未知或不符合目前狀態的訊息，已中止傳輸。");
          return;
        }

        if (
          transferState !== "receiving-file" || !currentMeta ||
          !(e.data instanceof ArrayBuffer) || e.data.byteLength === 0 || e.data.byteLength > CHUNK_SIZE ||
          currentFileReceived + e.data.byteLength > currentMeta.size ||
          totalReceived + e.data.byteLength > MAX_TOTAL_SIZE ||
          totalReceived + e.data.byteLength > totalSize
        ) {
          failDataChannel("收到超出限制或不符合傳輸狀態的資料，已中止傳輸。");
          return;
        }

        currentChunks.push(e.data);
        currentFileReceived += e.data.byteLength;
        totalReceived += e.data.byteLength;
        if (totalSize > 0) {
          const pct = Math.min(100, Math.round((totalReceived / totalSize) * 100));
          const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
          const speedMBs = (totalReceived / 1024 / 1024 / elapsedSec).toFixed(1);
          $("recv-bar").style.width = String(pct) + "%";
          $("recv-pct").textContent = String(pct) + "%";
          $("recv-bytes").textContent = formatBytes(totalReceived) + " / " + formatBytes(totalSize);
          $("recv-speed").textContent = speedMBs + " MB/s";
        }
      } catch {
        failDataChannel("處理傳輸資料時發生錯誤，已中止傳輸。");
      }
    };
  };
}

$("btn-recv-connect").addEventListener("click", startReceive);
$("btn-copy-recv-text").addEventListener("click", () => {
  copyText($("recv-text-content").textContent, "已複製全部文字");
});

$("btn-recv-reset").addEventListener("click", () => {
  state.cleanupReceiverData();
  state.cleanupReceiverData = () => {};
  cleanupConnection();
  state.receivedFiles = [];
  $("recv-active").classList.add("hidden");
  $("recv-entry").classList.remove("hidden");
  $("recv-pin-wrap").classList.add("hidden");
  $("recv-pin-input").value = "";
  $("btn-recv-connect").disabled = false;
  clearOtp();
  setBadge("recv-badge", "輸入代碼", "slate");
});

// ---------- FAQ dialog ----------
const faqDialog = $("faq-modal");
const faqOpenButton = $("btn-open-faq");
const faqCloseButton = $("btn-close-faq");
let faqReturnFocus = null;

faqOpenButton.addEventListener("click", () => {
  faqReturnFocus = document.activeElement;
  if (typeof faqDialog.showModal === "function") {
    faqDialog.showModal();
  } else {
    faqDialog.setAttribute("open", "");
    faqDialog.setAttribute("aria-modal", "true");
    faqCloseButton.focus();
  }
});

faqCloseButton.addEventListener("click", () => {
  if (typeof faqDialog.close === "function") {
    faqDialog.close();
  } else {
    faqDialog.removeAttribute("open");
    faqDialog.removeAttribute("aria-modal");
    faqReturnFocus?.focus();
  }
});

faqDialog.addEventListener("click", (event) => {
  if (event.target === faqDialog) faqDialog.close();
});

faqDialog.addEventListener("close", () => {
  if (faqReturnFocus instanceof HTMLElement && faqReturnFocus.isConnected) {
    faqReturnFocus.focus();
  }
  faqReturnFocus = null;
});
// ---------- Auto-fill from ?code=123456 ----------
const urlCode = new URLSearchParams(location.search).get("code");
if (urlCode && /^\d{6}$/.test(urlCode)) {
  switchTab("recv");
  setOtp(urlCode);
} else {
  switchTab("send");
}
renderSendType();

// ---------- PWA Install & Service Worker ----------
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

let deferredInstallPrompt = null;
const installBtn = $("btn-install-pwa");
const showPwaInstallWhenControlled = () => {
  if (deferredInstallPrompt && installBtn) installBtn.classList.remove("hidden");
};
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  showPwaInstallWhenControlled();
});
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("controllerchange", showPwaInstallWhenControlled);
}
if (installBtn) {
  installBtn.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    if (outcome === "accepted") {
      installBtn.classList.add("hidden");
      toast("已安裝 Watnexis 至主畫面", "success");
    }
    deferredInstallPrompt = null;
  });
}

