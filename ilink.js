import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_API_BASE = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const CHANNEL_VERSION = "3.1.0";
export const BOT_TYPE = "3";
export const STALE_TOKEN_ERRCODE = -14;

const FIXED_LOGIN_BASE = "https://ilinkai.weixin.qq.com";
const QR_LONG_POLL_TIMEOUT_MS = 35_000;
const LONG_POLL_TIMEOUT_MS = 35_000;
const API_TIMEOUT_MS = 15_000;
const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

function randomWechatUin() {
  return Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), "utf-8").toString("base64");
}

function commonHeaders(common) {
  const headers = {
    "iLink-App-Id": common.appId,
    "iLink-App-ClientVersion": String(common.clientVersion),
  };
  if (common.routeTag) headers.SKRouteTag = common.routeTag;
  return headers;
}

function apiHeaders(common, token) {
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...commonHeaders(common),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export function parseWeixinApiJson(rawText) {
  if (!rawText || !rawText.trim()) throw new Error("iLink returned empty response body");
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

export function buildBaseInfo(botAgent = "OpenClaw") {
  return { channel_version: CHANNEL_VERSION, bot_agent: botAgent };
}

function appendRouteTag(url, routeTag) {
  if (routeTag) url.searchParams.set("_cradle_hostname", `g${routeTag}`);
  return url;
}

async function request({ baseUrl, endpoint, method, headers, body, timeoutMs, common, label }) {
  const url = appendRouteTag(new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`), common.routeTag);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (!res.ok) throw new Error(`${label} HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    return rawText;
  } catch (err) {
    if (err.name === "AbortError") {
      const e = new Error(`${label} timeout after ${timeoutMs}ms`);
      e.name = "AbortError";
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function postJson({ baseUrl, endpoint, payload, token, common, timeoutMs = API_TIMEOUT_MS, label }) {
  const rawText = await request({
    baseUrl,
    endpoint,
    method: "POST",
    headers: apiHeaders(common, token),
    body: JSON.stringify({ ...payload, base_info: buildBaseInfo() }),
    timeoutMs,
    common,
    label,
  });
  return rawText ? parseWeixinApiJson(rawText) : {};
}

/** 读取本地图片，AES-128-ECB + PKCS#7 加密后上传 iLink CDN，返回 image_item 供 sendImageMessage 使用。 */
export async function uploadImageForMessage(client, { toUserId, imagePath }) {
  const plain = fs.readFileSync(imagePath);
  const rawsize = plain.length;
  const rawfilemd5 = crypto.createHash("md5").update(plain).digest("hex");
  const aesKey = crypto.randomBytes(16);
  const filekey = crypto.randomBytes(16).toString("hex");
  const cipher = crypto.createCipheriv("aes-128-ecb", aesKey, null);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const filesize = ciphertext.length;
  const aesKeyHex = aesKey.toString("hex");

  const up = await client.getUploadUrl({
    filekey, mediaType: 1, toUserId, rawsize, rawfilemd5, filesize, aeskey: aesKeyHex,
  });
  const uploadParam = String(up.upload_param || "");
  const uploadUrl = String(up.upload_full_url || "") || (uploadParam &&
    `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`);
  if (!uploadUrl) throw new Error(`getUploadUrl 未返回上传地址: ${JSON.stringify(up).slice(0, 200)}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(120_000, Math.ceil(filesize / 100_000) * 1000));
  let upRes;
  try {
    upRes = await fetch(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: ciphertext,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const encryptParam = upRes.status === 200 ? upRes.headers.get("x-encrypted-param") : null;
  if (!encryptParam) {
    const body = await upRes.text().catch(() => "");
    throw new Error(`CDN 上传失败 HTTP ${upRes.status}: ${body.slice(0, 200)}`);
  }
  return {
    media: { encrypt_query_param: encryptParam, aes_key: Buffer.from(aesKeyHex, "utf-8").toString("base64"), encrypt_type: 1 },
    mid_size: filesize,
  };
}

export class ILinkClient {
  constructor({ token, baseUrl = DEFAULT_API_BASE, botAgent = "OpenClaw", routeTag = "" }) {
    this.token = token;
    this.baseUrl = baseUrl || DEFAULT_API_BASE;
    this.routeTag = routeTag;
    this.common = { appId: "bot", clientVersion: 0x030100, routeTag: routeTag || process.env.SK_ROUTE_TAG || "" };
  }

  async getUpdates(cursor) {
    try {
      return await postJson({
        baseUrl: this.baseUrl,
        endpoint: "ilink/bot/getupdates",
        payload: { get_updates_buf: cursor || "" },
        token: this.token,
        common: this.common,
        timeoutMs: LONG_POLL_TIMEOUT_MS,
        label: "getUpdates",
      });
    } catch (err) {
      if (err.name === "AbortError") return { ret: 0, msgs: [], get_updates_buf: cursor };
      throw err;
    }
  }

  async sendMessage({ toUserId, text, contextToken, clientId }) {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/sendmessage",
      payload: {
        msg: {
          from_user_id: "",
          to_user_id: toUserId,
          client_id: clientId || crypto.randomUUID(),
          message_type: 2,
          message_state: 2,
          context_token: contextToken || undefined,
          item_list: text ? [{ type: 1, text_item: { text } }] : [],
        },
      },
      token: this.token,
      common: this.common,
      label: "sendMessage",
    });
  }

  async getUploadUrl({ filekey, mediaType, toUserId, rawsize, rawfilemd5, filesize, aeskey }) {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/getuploadurl",
      payload: {
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey,
      },
      token: this.token,
      common: this.common,
      label: "getUploadUrl",
    });
  }

  async sendImageMessage({ toUserId, imageItem, contextToken, clientId }) {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/sendmessage",
      payload: {
        msg: {
          from_user_id: "",
          to_user_id: toUserId,
          client_id: clientId || crypto.randomUUID(),
          message_type: 2,
          message_state: 2,
          context_token: contextToken || undefined,
          item_list: [{ type: 2, image_item: imageItem }],
        },
      },
      token: this.token,
      common: this.common,
      label: "sendImageMessage",
    });
  }

  async getConfig(ilinkUserId, contextToken) {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/getconfig",
      payload: { ilink_user_id: ilinkUserId, context_token: contextToken || undefined },
      token: this.token,
      common: this.common,
      timeoutMs: 10_000,
      label: "getConfig",
    });
  }

  async sendTyping(ilinkUserId, typingTicket, status) {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/sendtyping",
      payload: { ilink_user_id: ilinkUserId, typing_ticket: typingTicket, status },
      token: this.token,
      common: this.common,
      timeoutMs: 10_000,
      label: "sendTyping",
    });
  }

  async notifyStart() {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/msg/notifystart",
      payload: {},
      token: this.token,
      common: this.common,
      label: "notifyStart",
    });
  }

  async notifyStop() {
    return postJson({
      baseUrl: this.baseUrl,
      endpoint: "ilink/bot/msg/notifystop",
      payload: {},
      token: this.token,
      common: this.common,
      label: "notifyStop",
    });
  }
}

/** 扫码登录：返回 { qrcode, qrcode_img_content }。 */
export async function fetchBotQrcode({ localTokenList = [], routeTag = "" } = {}) {
  const common = { appId: "bot", clientVersion: 0x030100, routeTag };
  const url = appendRouteTag(
    new URL(`ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, FIXED_LOGIN_BASE),
    routeTag,
  );
  const rawText = await request({
    baseUrl: FIXED_LOGIN_BASE,
    endpoint: url.pathname + url.search,
    method: "POST",
    headers: { "Content-Type": "application/json", ...commonHeaders(common) },
    body: JSON.stringify({ local_token_list: localTokenList }),
    timeoutMs: API_TIMEOUT_MS,
    common,
    label: "fetchBotQrcode",
  });
  return JSON.parse(rawText);
}

/** 长轮询扫码状态，35 秒超时或网络错误返回 { status: "wait" }。 */
export async function pollQrcodeStatus({ baseUrl = FIXED_LOGIN_BASE, qrcode, verifyCode, routeTag = "", timeoutMs = QR_LONG_POLL_TIMEOUT_MS }) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  const common = { appId: "bot", clientVersion: 0x030100, routeTag };
  try {
    const rawText = await request({
      baseUrl,
      endpoint,
      method: "GET",
      headers: commonHeaders(common),
      timeoutMs,
      common,
      label: "pollQrcodeStatus",
    });
    return JSON.parse(rawText);
  } catch (err) {
    if (err.name === "AbortError") return { status: "wait" };
    return { status: "wait", error: String(err) };
  }
}

export function extractText(msg) {
  const parts = [];
  for (const item of msg.item_list || []) {
    if (item.type === 1 && item.text_item?.text) parts.push(item.text_item.text);
    else if (item.type === 3 && item.voice_item?.text) parts.push(item.voice_item.text);
    else if (item.type === 2) parts.push("[图片]");
    else if (item.type === 4) parts.push("[文件]");
    else if (item.type === 5) parts.push("[视频]");
  }
  return parts.join("\n").trim();
}

export function loadAccount(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return data.bot_token && data.baseurl ? data : null;
  } catch {
    return null;
  }
}

export function saveAccount(filePath, account) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(account, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}
