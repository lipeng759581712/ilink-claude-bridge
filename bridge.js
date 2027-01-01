#!/usr/bin/env node
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import {
  ILinkClient,
  fetchBotQrcode,
  pollQrcodeStatus,
  extractText,
  uploadImageForMessage,
  loadAccount,
  saveAccount,
  STALE_TOKEN_ERRCODE,
} from "./ilink.js";
import {
  ClaudeSessionManager,
  describeToolUse,
  loadSessions,
  saveSessions,
} from "./claude-session.js";
import { startQrServer, openBrowser } from "./qr-server.js";
import { createDashboard } from "./dashboard.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = process.env.ILINK_STATE_DIR || path.join(HERE, "state");
const ACCOUNT_FILE = path.join(STATE_DIR, "account.json");
const SESSIONS_FILE = path.join(STATE_DIR, "sessions.json");
const CURSOR_FILE = path.join(STATE_DIR, "cursor.txt");
const CONTEXT_TOKEN_FILE = path.join(STATE_DIR, "context-token.txt");
const OUTBOX_FILE = path.join(STATE_DIR, "outbox.json");
const IMAGE_OUTBOX_DIR = path.join(STATE_DIR, "image-outbox");
const QR_FILE = path.join(STATE_DIR, "qr.json");
const QR_PNG_FILE = path.join(STATE_DIR, "qr.png");
const QR_REFRESH_FILE = path.join(STATE_DIR, "qr.refresh");
const LOG_FILE = path.join(STATE_DIR, "bridge.log");
const DEFAULT_CWD = process.env.ILINK_CLAUDE_CWD || process.env.HOME || HERE;
const MAX_SEND_CHARS = 1800;
const MAX_PROGRESS_CHARS = 300;
const PROGRESS_INTERVAL_MS = 3000;
const PROGRESS_MIN_GAP_MS = 15_000;
// 日志实测：iLink 云端出站会话窗口有限，收到入站消息后最多连续成功发送约 8~13 条，
// 用完即返回 ret=-2 prepare failed，直到用户再发新消息才恢复。
// 原来每 3 秒一条的进度消息几十秒就把窗口打爆，心跳和最终结果必然发不出去。
// 所以进度与心跳分别限速：进度距上次进度至少 15 秒一条；心跳在距上次成功发送 ≥45 秒时补位（进度在发时不发心跳），
// 心跳检查 3 秒一次，保证微信端 1 分钟内必有反馈。
const HEARTBEAT_IDLE_MS = 45_000;
const HEARTBEAT_REPEAT_MS = 45_000;
const HEARTBEAT_CHECK_MS = 3_000;
// 每次用户入站后 iLink 窗口内可成功发送约 8~13 条（且可能被时间提前关闭）。
// 给最终结果预留 2 条额度，其余（确认/进度/心跳）最多用到 6 条，保证最终结果尽量能发出去。
const OUTBOUND_WINDOW_BUDGET = 8;
const OUTBOUND_RESULT_RESERVE = 2;
const IDLE_SESSION_MS = 30 * 60 * 1000;
const MAX_SEND_ATTEMPTS = 2;
const PRIME_COOLDOWN_MS = 2000;
const HEARTBEAT_RETRY_COOLDOWN_MS = 20_000;
const RET2_BASE_COOLDOWN_MS = 75_000;   // ret=-2 后完全静默，让云端坏会话自然过期
const RET2_MAX_COOLDOWN_MS = 180_000;
const AUTH_WATCH_INTERVAL_MS = 10_000;
const AUTH_ALERT_COOLDOWN_MS = 60_000;
const SERVICE_STARTED_AT = Date.now();

fs.mkdirSync(STATE_DIR, { recursive: true });
const execFileAsync = promisify(execFile);

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + "\n");
}

function errLog(...args) {
  log("ERROR", ...args);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function trimText(text, limit) {
  const s = String(text || "").trim();
  return s.length <= limit ? s : `${s.slice(0, limit - 1)}…`;
}

function stampTime(text) {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss} ${text}`;
}

function splitText(text, limit = MAX_SEND_CHARS) {
  const chunks = [];
  let rest = String(text || "").trim();
  while (rest.length > 0) {
    if (rest.length <= limit) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return chunks;
}

function panicLog(msg) {
  errLog(msg);
  fs.writeFileSync(path.join(STATE_DIR, "last-error.txt"), `${new Date().toISOString()} ${msg}\n`);
}

/** 登录：申请二维码，画成 PNG 并写 qr.json，长轮询直到 confirmed。 */
async function login() {
  const existing = loadAccount(ACCOUNT_FILE);
  const localTokenList = existing?.bot_token ? [existing.bot_token] : [];
  const qr = await fetchBotQrcode({ localTokenList, routeTag: process.env.SK_ROUTE_TAG || "" });
  if (!qr.qrcode) throw new Error(`获取二维码失败: ${JSON.stringify(qr)}`);

  fs.writeFileSync(QR_FILE, JSON.stringify({ ...qr, createdAt: Date.now(), status: "wait" }, null, 2));
  await QRCode.toFile(QR_PNG_FILE, qr.qrcode_img_content, { width: 320, margin: 2 });
  log("二维码已生成:", QR_PNG_FILE);
  log("二维码链接:", qr.qrcode_img_content);
  startQrServer();
  if (process.env.ILINK_NO_BROWSER !== "1") {
    openBrowser(`http://127.0.0.1:${Number(process.env.ILINK_QR_PORT || 18765)}`);
  }
  log("已自动打开浏览器二维码页面，等待扫码确认…");

  let baseUrl = "https://ilinkai.weixin.qq.com";
  let pendingVerifyCode = "";
  let activeQr = qr;
  let verifyCodeBlockedCount = 0;
  let lastVerifyCodeStatus = "";

  async function refreshQr() {
    pendingVerifyCode = "";
    activeQr = await fetchBotQrcode({ localTokenList, routeTag: process.env.SK_ROUTE_TAG || "" });
    fs.writeFileSync(QR_FILE, JSON.stringify({ ...activeQr, createdAt: Date.now(), status: "wait" }, null, 2));
    await QRCode.toFile(QR_PNG_FILE, activeQr.qrcode_img_content, { width: 320, margin: 2 });
    log("二维码已刷新:", activeQr.qrcode_img_content);
  }

  for (;;) {
    const resp = await pollQrcodeStatus({
      baseUrl,
      qrcode: activeQr.qrcode,
      verifyCode: pendingVerifyCode || undefined,
      routeTag: process.env.SK_ROUTE_TAG || "",
      timeoutMs: 1500,
    });
    const status = resp.status || "wait";
    if (fs.existsSync(QR_REFRESH_FILE)) {
      try { fs.unlinkSync(QR_REFRESH_FILE); } catch {}
      log("收到手动刷新请求，生成新二维码…");
      await refreshQr();
      continue;
    }
    if (status === "need_verifycode" || status === "confirmed_but_need_verifycode") {
      if (status === lastVerifyCodeStatus) {
        verifyCodeBlockedCount += 1;
        if (verifyCodeBlockedCount >= 12) {
          verifyCodeBlockedCount = 0;
          await refreshQr();
        }
      }
      lastVerifyCodeStatus = status;
      const code = process.env.ILINK_VERIFY_CODE || "";
      if (code) {
        pendingVerifyCode = code;
      } else {
        fs.writeFileSync(QR_FILE, JSON.stringify({ ...activeQr, status, createdAt: Date.now() }, null, 2));
        log("需要手机验证码，可设置 ILINK_VERIFY_CODE 后重新运行本命令");
      }
      continue;
    }
    lastVerifyCodeStatus = "";
    if (status === "scaned") {
      pendingVerifyCode = "";
      log("已扫码，等待确认…");
    } else if (status === "scaned_but_redirect" && resp.redirect_host) {
      baseUrl = `https://${resp.redirect_host}`;
      log("切换到 redirect_host:", baseUrl);
    } else if (status === "expired" || status === "verify_code_blocked") {
      log(`二维码状态 ${status}，等待手动刷新`);
      fs.writeFileSync(QR_FILE, JSON.stringify({ ...activeQr, status, createdAt: Date.now() }, null, 2));
      while (!fs.existsSync(QR_REFRESH_FILE)) await sleep(500);
      try { fs.unlinkSync(QR_REFRESH_FILE); } catch {}
      log("收到手动刷新请求，生成新二维码…");
      await refreshQr();
    } else if (status === "binded_redirect") {
      throw new Error("该 Bot 已绑定，不再签发新凭证");
    } else if (status === "confirmed") {
      if (!resp.ilink_bot_id || !resp.bot_token) {
        throw new Error(`登录成功但缺少凭证: ${JSON.stringify(resp)}`);
      }
      const account = {
        bot_token: resp.bot_token,
        ilink_bot_id: resp.ilink_bot_id,
        baseurl: resp.baseurl || baseUrl,
        ilink_user_id: resp.ilink_user_id,
        loggedInAt: Date.now(),
      };
      saveAccount(ACCOUNT_FILE, account);
      fs.writeFileSync(QR_FILE, JSON.stringify({ ...activeQr, status: "connected", createdAt: Date.now() }, null, 2));
      log("✅ 登录成功:", account.ilink_bot_id, "owner:", account.ilink_user_id);
      return account;
    }
    await sleep(500);
  }
}

async function main() {
  const cmd = process.argv[2] || "serve";
  if (cmd !== "serve" && cmd !== "login") {
    console.error("用法: node bridge.js serve|login");
    process.exit(1);
  }

  let account = loadAccount(ACCOUNT_FILE);
  if (!account) {
    log("未找到登录凭证，开始扫码登录…");
    account = await login();
  }

  startQrServer();
  const dashboard = createDashboard({
    stateDir: STATE_DIR,
    port: process.env.ILINK_DASHBOARD_PORT,
    log,
    getStatus: () => ({
      service: {
        startedAt: SERVICE_STARTED_AT,
        cwd,
        ownerUserId,
        pausedUntil,
        pollFailures,
        lastPollOkAt,
      },
      queue: queue.map((q) => ({ key: q.key, prompt: q.prompt, queuedAt: q.queuedAt })),
      outbound: {
        ret2Until,
        ret2Streak,
        lastOutboundAt,
        sendsInWindow,
        budget: OUTBOUND_WINDOW_BUDGET,
        outboxCount: pendingOutbound.length,
        imageOutboxCount: listQueuedImages().length,
        lastHeartbeatAt,
      },
      authAlert: { active: authUiSeen && busy.size > 0, lastDetectedAt: lastAuthDetectedAt },
    }),
  });
  dashboard.start();
  const client = new ILinkClient({ token: account.bot_token, baseUrl: account.baseurl, routeTag: process.env.SK_ROUTE_TAG || "" });
  const sessions = loadSessions(SESSIONS_FILE);
  const chatMap = sessions.chatMap || {};
  const busy = new Set();
  const queue = [];
  const pendingProgress = new Map();
  const ownerUserId = account.ilink_user_id || "";
  const cwd = DEFAULT_CWD;
  let cursor = fs.existsSync(CURSOR_FILE) ? fs.readFileSync(CURSOR_FILE, "utf-8").trim() : "";
  let sessionMgr;
  let typingTicket = "";
  let pausedUntil = 0;
  let lastOutboundAt = Date.now();
  let lastProgressAt = 0;
  let sendsInWindow = 0;
  let lastContextToken = fs.existsSync(CONTEXT_TOKEN_FILE) ? fs.readFileSync(CONTEXT_TOKEN_FILE, "utf-8").trim() : "";
  let lastHeartbeatAt = 0;
  let lastAuthAlertAt = 0;
  let lastAuthDetectedAt = 0;
  let lastPollOkAt = 0;
  let pollFailures = 0;

  async function refreshTypingTicket() {
    const cfg = await client.getConfig(ownerUserId, lastContextToken || undefined);
    typingTicket = cfg.typing_ticket || typingTicket;
    return typingTicket;
  }

  async function setTyping(status) {
    if (Date.now() < ret2Until) return;
    try {
      if (!typingTicket) await refreshTypingTicket();
      if (Date.now() < ret2Until) return;
      if (typingTicket) await client.sendTyping(ownerUserId, typingTicket, status);
    } catch {
      try {
        await refreshTypingTicket();
        if (Date.now() < ret2Until) return;
        if (typingTicket) await client.sendTyping(ownerUserId, typingTicket, status);
      } catch (e) {
        errLog("[typing] 失败:", String(e));
      }
    }
  }

  function endTypingIfIdle() {
    if (busy.size === 0) setTyping(2).catch(() => {});
  }

  let primingPromise = null;
  let lastPrimedAt = 0;
  async function primeOutbound(force = false) {
    // ret=-2 静默期内严禁 sendTyping/getConfig，否则坏会话被续期永不恢复
    if (Date.now() < ret2Until) return;
    if (!force && Date.now() - lastPrimedAt < PRIME_COOLDOWN_MS) return;
    lastPrimedAt = Date.now();
    if (!primingPromise) {
      primingPromise = (async () => {
        try {
          await refreshTypingTicket();
          if (Date.now() < ret2Until) return;
          if (typingTicket) {
            await client.sendTyping(ownerUserId, typingTicket, 1);
            if (busy.size === 0) await client.sendTyping(ownerUserId, typingTicket, 2);
            log("已通过 sendTyping 重新激活 iLink 会话");
          }
        } catch (e) {
          errLog("[primeOutbound] 失败:", String(e));
        }
      })().finally(() => { primingPromise = null; });
    }
    return primingPromise;
  }

  // 出站退避状态：ret=-2 prepare failed 是云端会话未就绪。
  // 先按 Hermes 微信适配器的验证策略，用「不带 context_token」重试一次；
  // 若仍失败，则彻底静默等待云端会话过期，避免频繁请求续期坏会话。
  let ret2Until = 0;
  let ret2CooldownMs = RET2_BASE_COOLDOWN_MS;
  let ret2Streak = 0;
  let outboundSeq = 0;
  const pendingOutbound = [];
  let outboundFlushing = false;
  let outboundFlushTimer = null;

  function scheduleOutboundFlush() {
    if (outboundFlushTimer) return;
    if (pendingOutbound.length === 0 && listQueuedImages().length === 0) return;
    const wait = Math.max(0, ret2Until - Date.now());
    outboundFlushTimer = setTimeout(async () => {
      outboundFlushTimer = null;
      await flushPendingOutbound();
    }, wait + 200);
    outboundFlushTimer.unref();
  }

  function clearOutboundFlushTimer() {
    if (outboundFlushTimer) {
      clearTimeout(outboundFlushTimer);
      outboundFlushTimer = null;
    }
  }

  function saveOutbox() {
    try {
      const persistent = pendingOutbound.filter((x) => x.kind !== "progress" && x.kind !== "heartbeat");
      fs.writeFileSync(OUTBOX_FILE, JSON.stringify(persistent, null, 2));
    } catch (e) {
      errLog("[outbox] 保存失败:", String(e));
    }
  }

  function loadOutbox() {
    if (!fs.existsSync(OUTBOX_FILE)) return;
    try {
      const items = JSON.parse(fs.readFileSync(OUTBOX_FILE, "utf-8"));
      if (Array.isArray(items)) {
        for (const it of items) {
          if (!it || !it.text) continue;
          pendingOutbound.push({ ...it, seq: ++outboundSeq, queuedAt: it.queuedAt || Date.now() });
        }
      }
      if (pendingOutbound.length > 0) log(`[outbox] 从磁盘恢复 ${pendingOutbound.length} 条待发消息`);
    } catch (e) {
      errLog("[outbox] 读取失败:", String(e));
    }
  }

  function enqueueOutbound(text, contextToken, toUserId, kind) {
    const item = { seq: ++outboundSeq, text, contextToken, toUserId, kind, queuedAt: Date.now() };
    // 进度/心跳可丢弃，只保留最新一条；结果/确认/错误类必须保留，避免丢失最终回复
    const ephemeral = kind === "progress" || kind === "heartbeat";
    if (ephemeral) {
      for (let i = pendingOutbound.length - 1; i >= 0; i--) {
        if (pendingOutbound[i].kind === "progress" || pendingOutbound[i].kind === "heartbeat") {
          pendingOutbound.splice(i, 1);
        }
      }
    }
    pendingOutbound.push(item);
    saveOutbox();
    log(`[outbox] ret=-2 退避中，暂存第 ${item.seq} 条 [${kind}] (${trimText(text, 60)})，${Math.ceil((ret2Until - Date.now()) / 1000)}s 后重发`);
    scheduleOutboundFlush();
  }

  async function flushPendingOutbound() {
    if (outboundFlushing || ret2Until > Date.now()) return;
    if (pendingOutbound.length === 0 && listQueuedImages().length === 0) return;
    outboundFlushing = true;
    try {
      while (pendingOutbound.length > 0 && ret2Until <= Date.now()) {
        const item = pendingOutbound.shift();
        saveOutbox();
        try {
          await deliverText(item.text, item.contextToken, item.toUserId);
          ret2Streak = 0;
          ret2CooldownMs = RET2_BASE_COOLDOWN_MS;
        } catch (e) {
          // 把失败项放回队首；如果退避中已产生更新的进度，则丢掉旧进度
          const ephemeral = item.kind === "progress" || item.kind === "heartbeat";
          if (!ephemeral || !pendingOutbound.some((x) => x.kind === "progress" || x.kind === "heartbeat")) {
            pendingOutbound.unshift(item);
          }
          saveOutbox();
          errLog("[outbox] 重传仍失败:", String(e));
          break;
        }
      }
      if (ret2Until <= Date.now()) {
        await flushQueuedImages().catch((e) => errLog("[outbox] 图片队列处理失败:", String(e)));
      }
    } finally {
      outboundFlushing = false;
      if (pendingOutbound.length > 0 || listQueuedImages().length > 0) scheduleOutboundFlush();
    }
  }

  function parseImageDirectives(text) {
    // Claude 在最终回复里用单独一行 [[send-image: /绝对路径]] 指示桥接发送本地图片
    const images = [];
    const lines = String(text || "").split("\n");
    const kept = [];
    for (const line of lines) {
      const m = line.trim().match(/^\[\[send-image:\s*(.+?)\]\]$/);
      if (m) images.push(m[1].trim());
      else kept.push(line);
    }
    return { text: kept.join("\n").trim(), images };
  }

  function listQueuedImages() {
    try {
      if (!fs.existsSync(IMAGE_OUTBOX_DIR)) return [];
      return fs.readdirSync(IMAGE_OUTBOX_DIR).filter((f) => f.endsWith(".json")).sort()
        .map((f) => ({ file: path.join(IMAGE_OUTBOX_DIR, f), meta: f }));
    } catch { return []; }
  }

  async function flushQueuedImages() {
    for (const q of listQueuedImages()) {
      if (Date.now() < ret2Until) return;
      try {
        const meta = JSON.parse(fs.readFileSync(q.file, "utf-8"));
        await deliverImage(meta.file, meta.contextToken, meta.toUserId);
        fs.unlinkSync(q.file);
        log(`[outbox] 图片补发成功 ${path.basename(meta.file || q.file)}`);
        ret2Streak = 0;
        ret2CooldownMs = RET2_BASE_COOLDOWN_MS;
      } catch (e) {
        errLog("[outbox] 图片补发失败:", String(e));
        return;
      }
    }
  }

  function isRet2Unready(resp) {
    return resp && (resp.ret === -2 || resp.errcode === -2) &&
      ["prepare failed", "unknown error", ""].includes(String(resp.errmsg || resp.msg || "").toLowerCase());
  }

  async function deliverText(text, contextToken, toUserId) {
    const chunks = splitText(stampTime(text));
    const tokens = [...new Set([contextToken, lastContextToken].filter(Boolean))];
    for (const chunk of chunks) {
      let delivered = false;
      let lastErr;
      let staleToken = "";
      const candidates = [...tokens, ""];
      for (let attempt = 0; attempt < candidates.length; attempt++) {
        if (Date.now() < ret2Until) {
          lastErr = new Error(`ret=-2 静默退避中，剩余 ${Math.ceil((ret2Until - Date.now()) / 1000)}s`);
          break;
        }
        const token = candidates[attempt];
        const payload = { toUserId, text: chunk, contextToken: token, clientId: crypto.randomUUID() };
        let resp;
        try {
          resp = await client.sendMessage(payload);
        } catch (e) {
          lastErr = e;
          continue;
        }
        if (isRet2Unready(resp)) {
          // 第一个带 token 的请求被拒时，立刻尝试无 token 降级发送（云端会话未就绪的标准恢复手段）
          if (!staleToken && token) {
            staleToken = token;
            log(`[outbox] sendMessage ret=-2 ${resp.errmsg || ""}，改用无 context_token 重试`);
            continue;
          }
          ret2Streak += 1;
          ret2CooldownMs = Math.min(RET2_MAX_COOLDOWN_MS, RET2_BASE_COOLDOWN_MS * Math.pow(1.5, Math.min(ret2Streak - 1, 3)));
          ret2Until = Date.now() + ret2CooldownMs;
          lastErr = new Error(`sendMessage ret=-2 ${resp.errmsg || ""}，静默 ${Math.round(ret2CooldownMs / 1000)}s`);
          break;
        }
        if (resp.ret && resp.ret !== 0) {
          lastErr = new Error(`sendMessage ret=${resp.ret} ${resp.errmsg || ""}`);
          break;
        }
        if (staleToken && (staleToken === lastContextToken || staleToken === contextToken)) {
          log("[outbox] 无 context_token 发送成功，丢弃已被拒绝的坏 token");
          if (lastContextToken === staleToken) {
            lastContextToken = "";
            try { fs.unlinkSync(CONTEXT_TOKEN_FILE); } catch {}
          }
          if (contextToken === staleToken) contextToken = "";
        }
        lastOutboundAt = Date.now();
        sendsInWindow += 1;
        delivered = true;
        break;
      }
      if (!delivered) throw lastErr || new Error("sendMessage 发送失败");
    }
  }

  function send(text, contextToken, toUserId, kind = "msg") {
    if (Date.now() < ret2Until) {
      enqueueOutbound(text, contextToken, toUserId, kind);
      return Promise.resolve();
    }
    return deliverText(text, contextToken, toUserId).catch((e) => {
      // 首次发送就遇到 ret=-2 退避时不能直接丢消息（尤其是最终结果和心跳），转入待发队列等会话恢复后补发
      if (Date.now() < ret2Until) {
        enqueueOutbound(text, contextToken, toUserId, kind);
        return;
      }
      throw e;
    });
  }

  function safeSend(text, ctx, tag) {
    return send(text, ctx.context_token, ctx.from_user_id, tag).catch((e) => {
      errLog(`[${tag}] 发送失败:`, String(e));
    });
  }

  function enqueueImage(imagePath, contextToken, toUserId, kind) {
    // 图片先落盘到队列目录，ret=-2 静默后由 flush 重发，避免大文件放进 outbox.json
    try {
      fs.mkdirSync(IMAGE_OUTBOX_DIR, { recursive: true });
      const queued = path.join(IMAGE_OUTBOX_DIR, `${Date.now()}-${crypto.randomUUID()}.json`);
      fs.writeFileSync(queued, JSON.stringify({ file: imagePath, contextToken, toUserId, kind, queuedAt: Date.now() }));
      log(`[outbox] ret=-2 退避中，图片暂存 ${path.basename(queued)}，待会话恢复后补发`);
    } catch (e) {
      errLog("[outbox] 图片暂存失败:", String(e));
    }
  }

  async function deliverImage(imagePath, contextToken, toUserId) {
    if (!fs.existsSync(imagePath)) throw new Error(`图片不存在: ${imagePath}`);
    const imageItem = await uploadImageForMessage(client, { toUserId, imagePath });
    const tokens = [...new Set([contextToken, lastContextToken].filter(Boolean))];
    const candidates = [...tokens, ""];
    let lastErr;
    let ret2 = false;
    for (let attempt = 0; attempt < candidates.length; attempt++) {
      if (Date.now() < ret2Until) break;
      const resp = await client.sendImageMessage({
        toUserId, imageItem, contextToken: candidates[attempt], clientId: crypto.randomUUID(),
      });
      if (isRet2Unready(resp)) { ret2 = true; lastErr = new Error(`sendImage ret=-2 ${resp.errmsg || ""}`); continue; }
      if (resp.ret && resp.ret !== 0) { lastErr = new Error(`sendImage ret=${resp.ret} ${resp.errmsg || ""}`); break; }
      lastOutboundAt = Date.now();
      sendsInWindow += 1;
      return { ok: true };
    }
    if (ret2 && Date.now() >= ret2Until) {
      // 与文本发送同策略：累加退避，等用户下次入站再恢复会话窗口
      ret2Streak += 1;
      ret2CooldownMs = Math.min(RET2_MAX_COOLDOWN_MS, RET2_BASE_COOLDOWN_MS * Math.pow(1.5, Math.min(ret2Streak - 1, 3)));
      ret2Until = Date.now() + ret2CooldownMs;
    }
    throw lastErr || new Error("sendImage 发送失败");
  }

  function sendImage(imagePath, contextToken, toUserId, kind = "image") {
    if (Date.now() < ret2Until) {
      enqueueImage(imagePath, contextToken, toUserId, kind);
      return Promise.resolve({ ok: true, queued: true });
    }
    return deliverImage(imagePath, contextToken, toUserId).catch((e) => {
      if (Date.now() < ret2Until) {
        enqueueImage(imagePath, contextToken, toUserId, kind);
        return { ok: true, queued: true };
      }
      throw e;
    });
  }

  function flushProgress(sessionId, force = false) {
    const p = pendingProgress.get(sessionId);
    if (!p) return;
    // 统一限速：出站窗口有限，进度消息不能把窗口打爆，给心跳和最终结果留出额度
    // 进度与心跳各自按固定间隔限速，互不挤占（原来共用 lastOutboundAt + 45s 会导致进度/心跳互相吞掉）
    if (Date.now() - lastProgressAt < PROGRESS_MIN_GAP_MS) return;
    if (sendsInWindow >= OUTBOUND_WINDOW_BUDGET - OUTBOUND_RESULT_RESERVE) {
      if (p.lines.length > 50) p.lines.splice(0, p.lines.length - 50);
      return;
    }
    if (!force && Date.now() - p.updatedAt < PROGRESS_INTERVAL_MS) return;
    const text = p.lines.join(" · ");
    p.lines.length = 0;
    p.updatedAt = Date.now();
    p.count += 1;
    if (text) {
      lastProgressAt = Date.now();
      log(`已发送进度: ${trimText(text, 80)}`);
      safeSend(`⏳ ${trimText(text, MAX_PROGRESS_CHARS)}`, p.ctx, "progress");
    }
  }

  function onClaudeEvent(sessionId, event) {
    dashboard?.taskEvent(sessionId, event);
    const p = pendingProgress.get(sessionId);
    if (!p) return;
    if (event.kind === "status") {
      p.lines.push(event.text);
      flushProgress(sessionId, true);
    } else if (event.kind === "text") {
      p.lines.push(event.text);
      flushProgress(sessionId);
    } else if (event.kind === "tool") {
      p.lines.push(describeToolUse(event.name, event.input));
      flushProgress(sessionId);
    } else if (event.kind === "result") {
      if (p.timer) clearInterval(p.timer);
      pendingProgress.delete(sessionId);
      busy.delete(p.chatId);
      endTypingIfIdle();
      const duration = event.durationMs ? ` (${(event.durationMs / 1000).toFixed(1)}s)` : "";
      const parsed = event.error ? { text: "", images: [] } : parseImageDirectives(event.text);
      dashboard?.taskFinish(sessionId, {
        status: event.error ? "error" : "done",
        result: event.error ? String(event.error) : parsed.text,
        durationMs: event.durationMs,
      });
      const body = event.error
        ? `❌ Claude 执行失败: ${trimText(event.error, 600)}`
        : `✅ ${parsed.text || "（Claude 没有返回文本）"}`;
      const sendImages = async () => {
        for (const img of parsed.images) {
          try {
            const r = await sendImage(img, p.ctx.context_token, p.ctx.from_user_id, "image");
            log(r && r.queued ? `图片已进入待发队列: ${img}` : `图片消息已发送: ${img}`);
          } catch (e) {
            errLog("[image] 发送失败:", String(e));
            await safeSend(`❌ 图片发送失败: ${trimText(path.basename(img), 80)}`, p.ctx, "image-err").catch(() => {});
          }
        }
      };
      safeSend(`${body}${duration}`, p.ctx, "result").then(sendImages).finally(() => pumpQueue());
    }
  }

  function onClaudeExit(sessionId, reason) {
    dashboard?.taskFinish(sessionId, { status: "exited", result: reason });
    const p = pendingProgress.get(sessionId);
    if (p) {
      if (p.timer) clearInterval(p.timer);
      pendingProgress.delete(sessionId);
      busy.delete(p.chatId);
      endTypingIfIdle();
      safeSend(`❌ ${reason}`, p.ctx, "exit").finally(() => pumpQueue());
    } else {
      errLog(reason);
    }
  }

  sessionMgr = new ClaudeSessionManager({
    claudeBin: process.env.ILINK_CLAUDE_BIN || "claude",
    cwd,
    workDir: STATE_DIR,
    onEvent: onClaudeEvent,
    onExit: onClaudeExit,
  });

  function mapKey(msg) {
    return msg.group_id || msg.from_user_id;
  }

  function getClaudeSessionId(key) {
    return chatMap[key] || crypto.randomUUID();
  }

  function handleCommand(cmdText, msg, key) {
    const normalized = cmdText.trim().toLowerCase();
    if (normalized === "/help" || normalized === "帮助") {
      return "命令列表：\n/new 开启新会话\n/status 查看当前会话\n/stop 停止当前任务\n/clear 清除会话映射\n其他消息直接发给 Claude Code。";
    }
    if (normalized === "/new" || normalized === "/reset") {
      sessionMgr.stop(chatMap[key]);
      delete chatMap[key];
      saveSessions(SESSIONS_FILE, { chatMap });
      return "✅ 已开启新的 Claude Code 会话。";
    }
    if (normalized === "/status") {
      const running = busy.has(key) ? "运行中" : "空闲";
      const active = sessionMgr.getActiveIds().length;
      return `状态: ${running}\n会话: ${(chatMap[key] || "尚未创建").slice(0, 8)}\n活动会话数: ${active}\n工作目录: ${cwd}`;
    }
    if (normalized === "/stop") {
      const sid = chatMap[key];
      const stopped = sid ? sessionMgr.stop(sid) : false;
      if (stopped) {
        busy.delete(key);
        const p = [...pendingProgress.entries()].find(([, v]) => v.chatId === key);
        if (p) {
          if (p[1].timer) clearInterval(p[1].timer);
          pendingProgress.delete(p[0]);
        }
        return "🛑 已终止当前 Claude Code 进程，下一条消息会开启新会话。";
      }
      return "当前没有运行中的任务。";
    }
    if (normalized === "/clear") {
      delete chatMap[key];
      saveSessions(SESSIONS_FILE, { chatMap });
      return "✅ 已清除会话映射（不影响正在运行的任务）。";
    }
    return null;
  }

  function startTask(msg, prompt) {
    const key = mapKey(msg);
    const ctx = {
      from_user_id: msg.from_user_id,
      context_token: msg.context_token,
      run_id: msg.run_id,
    };
    const sid = getClaudeSessionId(key);
    chatMap[key] = sid;
    saveSessions(SESSIONS_FILE, { chatMap });
    busy.add(key);
    const p = {
      chatId: key,
      ctx,
      lines: [],
      updatedAt: Date.now(),
      count: 0,
      timer: null,
    };
    p.timer = setInterval(() => flushProgress(sid), PROGRESS_INTERVAL_MS);
    p.timer.unref();
    pendingProgress.set(sid, p);
    dashboard?.taskStart(sid, { chatId: key, prompt });
    dashboard?.ensureOpen();
    log(`任务开始 chat=${key} session=${sid.slice(0, 8)} prompt=${trimText(prompt, 80)}`);
    safeSend("已收到，开始执行", ctx, "ack");
    setTyping(1).catch(() => {});
    sessionMgr.send(sid, prompt);
  }

  function pumpQueue() {
    while (queue.length > 0) {
      const item = queue.shift();
      if (busy.has(item.key)) continue;
      startTask(item.msg, item.prompt);
      return;
    }
  }

  function onInbound(msg) {
    if (msg.message_type === 2) return;
    const text = extractText(msg);
    if (!text) return;
    if (ownerUserId && msg.from_user_id && msg.from_user_id !== ownerUserId) {
      log(`忽略非授权用户消息: ${msg.from_user_id}`);
      return;
    }
    if (msg.context_token) {
      lastContextToken = msg.context_token;
      fs.writeFileSync(CONTEXT_TOKEN_FILE, lastContextToken);
    }
    // 新入站消息会重新打开出站窗口，发送额度重新计算
    sendsInWindow = 0;
    // 有新入站消息 = 云端会话已就绪，立刻解除退避并补发积压消息
    if (Date.now() < ret2Until) {
      log("[outbox] 收到新入站消息，解除 ret=-2 静默退避并补发积压消息");
      ret2Until = 0;
      ret2Streak = 0;
      ret2CooldownMs = RET2_BASE_COOLDOWN_MS;
      clearOutboundFlushTimer();
      scheduleOutboundFlush();
    }
    const key = mapKey(msg);
    if (text.startsWith("/")) {
      const reply = handleCommand(text, msg, key);
      if (reply) {
        safeSend(reply, { from_user_id: msg.from_user_id, context_token: msg.context_token }, "cmd");
        return;
      }
    }
    if (busy.has(key)) {
      queue.push({ key, msg, prompt: text, queuedAt: Date.now() });
      safeSend(`已排队，等当前任务完成后执行（队列第 ${queue.filter((q) => q.key === key).length} 条）`, { from_user_id: msg.from_user_id, context_token: msg.context_token }, "queue");
      return;
    }
    startTask(msg, text);
  }

  async function keepTyping() {
    if (busy.size === 0) return;
    await setTyping(1);
  }
  const typingTimer = setInterval(() => { keepTyping().catch(() => {}); }, 15_000);
  typingTimer.unref();

  async function heartbeat() {
    if (busy.size === 0) return;
    const now = Date.now();
    if (now - lastOutboundAt < HEARTBEAT_IDLE_MS) return;
    if (now - lastHeartbeatAt < HEARTBEAT_REPEAT_MS) return;
    if (sendsInWindow >= OUTBOUND_WINDOW_BUDGET - OUTBOUND_RESULT_RESERVE) return;
    lastHeartbeatAt = now;
    await setTyping(1);
    log("已发送心跳");
    await safeSend("⏳ 仍在执行中…", { from_user_id: ownerUserId, context_token: lastContextToken }, "heartbeat");
  }
  const heartbeatTimer = setInterval(() => { heartbeat().catch((e) => errLog("[heartbeat]", String(e))); }, HEARTBEAT_CHECK_MS);
  heartbeatTimer.unref();

  let authWatchBusy = false;
  let authUiSeen = false;

  async function checkAuthUi() {
    if (busy.size === 0 || authWatchBusy) return;
    authWatchBusy = true;
    try {
      const { stdout } = await execFileAsync("/bin/ps", ["-Ao", "comm="], { timeout: 3000 });
      const names = new Set(stdout.split("\n").map((s) => s.trim().split("/").pop()).filter(Boolean));
      const authUi = names.has("SecurityAgent") || names.has("osascript");
      if (authUi && !authUiSeen) {
        authUiSeen = true;
        lastAuthDetectedAt = Date.now();
        if (Date.now() - lastAuthAlertAt < AUTH_ALERT_COOLDOWN_MS) return;
        lastAuthAlertAt = Date.now();
        log("检测到系统授权/密码弹窗");
        safeSend("⚠️ 电脑上弹出授权/密码窗口，任务已卡住，请回到电脑前输入密码或点击允许后继续", { from_user_id: ownerUserId, context_token: lastContextToken }, "auth-alert");
      } else if (!authUi) {
        authUiSeen = false;
      }
    } catch (e) {
      errLog("[auth-watch]", String(e));
    } finally {
      authWatchBusy = false;
    }
  }
  const authWatchTimer = setInterval(() => { checkAuthUi().catch(() => {}); }, AUTH_WATCH_INTERVAL_MS);
  authWatchTimer.unref();

  async function pollLoop() {
    log(`服务已启动 baseUrl=${account.baseurl} cwd=${cwd} owner=${ownerUserId || "any"}`);
    loadOutbox();
    if (pendingOutbound.length > 0) {
      // 服务重启前尚未发出去的最终结果/心跳，启动后立即补发
      ret2Until = 0;
      scheduleOutboundFlush();
    }
    try {
      await refreshTypingTicket();
    } catch (e) {
      errLog("getConfig 失败:", String(e));
    }
    try { await client.notifyStart(); } catch {}

    let failures = 0;
    while (true) {
      if (Date.now() < pausedUntil) {
        await sleep(Math.min(pausedUntil - Date.now(), 30_000));
        continue;
      }
      try {
        const resp = await client.getUpdates(cursor);
        const ret = resp.ret ?? resp.errcode ?? 0;
        if (ret !== 0 || resp.errcode) {
          if (ret === STALE_TOKEN_ERRCODE || resp.errcode === STALE_TOKEN_ERRCODE) {
            panicLog(`Bot token 已失效 (errcode -14)，请重新运行 node bridge.js login 扫码`);
            pausedUntil = Date.now() + 60 * 60 * 1000;
            continue;
          }
          throw new Error(`getUpdates ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg}`);
        }
        failures = 0;
        pollFailures = 0;
        lastPollOkAt = Date.now();
        if (resp.longpolling_timeout_ms > 0) {
          // 客户端超时设置固定，服务端建议值仅作参考
        }
        if (resp.get_updates_buf) {
          cursor = resp.get_updates_buf;
          fs.writeFileSync(CURSOR_FILE, cursor);
        }
        for (const msg of resp.msgs || []) onInbound(msg);
      } catch (e) {
        failures += 1;
        pollFailures = failures;
        errLog(`getUpdates 异常 (${failures}):`, String(e));
        await sleep(failures >= 3 ? 30_000 : 2_000);
      }
    }
  }

  function shutdown() {
    clearInterval(typingTimer);
    clearInterval(heartbeatTimer);
    clearInterval(authWatchTimer);
    clearOutboundFlushTimer();
    sessionMgr.stopAll();
    client.notifyStop().catch(() => {});
    log("服务已停止");
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await pollLoop();
}

main().catch((err) => {
  panicLog(err.stack || String(err));
  process.exit(1);
});
