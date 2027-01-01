import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describeToolUse } from "./claude-session.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(HERE, "dashboard.html");
const MAX_EVENTS = 500;
const MAX_EVENT_TEXT = 4000;
const MAX_RESULT_CHARS = 20000;
const MAX_HISTORY = 50;
const UI_HEARTBEAT_WINDOW_MS = 90_000;
const OPEN_THROTTLE_MS = 60_000;
const LOG_TAIL_LINES = 100;
const LOG_LINE_MAX_CHARS = 1000;
const LOG_TAIL_BYTES = 128 * 1024;

function clip(text, limit) {
  const s = String(text ?? "");
  return s.length <= limit ? s : `${s.slice(0, limit - 1)}…`;
}

function json(res, obj, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readLogTail(file, maxLines, maxLineChars) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (stat.size === 0) return [];
    const size = Math.min(stat.size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size);
    fd = fs.openSync(file, "r");
    fs.readSync(fd, buf, 0, size, stat.size - size);
    const lines = buf.toString("utf-8").split("\n");
    if (size < stat.size) lines.shift(); // 丢掉被截断的首行
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-maxLines).map((l) => clip(l, maxLineChars));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function createDashboard({ stateDir, port, getStatus, log } = {}) {
  const PORT = Number(port || process.env.ILINK_DASHBOARD_PORT || 18766);
  const HISTORY_FILE = path.join(stateDir || path.join(HERE, "state"), "dashboard-history.json");
  const LOG_FILE = path.join(stateDir || path.join(HERE, "state"), "bridge.log");
  const logLine = typeof log === "function" ? log : (...a) => console.log(...a);
  const statusFn = typeof getStatus === "function" ? getStatus : () => ({});

  const tasks = new Map();
  let history = [];
  let lastUiSeenAt = 0;
  let lastOpenAttemptAt = 0;
  let server = null;

  function loadHistory() {
    try {
      if (!fs.existsSync(HISTORY_FILE)) return;
      const data = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf-8"));
      if (!Array.isArray(data)) return;
      history = data
        .filter((it) => it && typeof it === "object")
        .map((it) => ({
          ...it,
          status: it.status === "running" ? "interrupted" : it.status,
        }))
        .slice(-MAX_HISTORY);
    } catch (e) {
      logLine("[dashboard] 读取历史记录失败:", String(e));
    }
  }

  function saveHistory() {
    try {
      fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
      const tmp = `${HISTORY_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(history, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, HISTORY_FILE);
    } catch (e) {
      logLine("[dashboard] 保存历史记录失败:", String(e));
    }
  }

  function taskStart(sessionId, { chatId, prompt } = {}) {
    try {
      tasks.set(sessionId, {
        sessionId,
        chatId: chatId || "",
        prompt: String(prompt ?? ""),
        startedAt: Date.now(),
        events: [],
        status: "running",
      });
    } catch (e) {
      logLine("[dashboard] taskStart 失败:", String(e));
    }
  }

  function taskEvent(sessionId, event) {
    try {
      const task = tasks.get(sessionId);
      if (!task || !event) return;
      let kind;
      let text;
      if (event.kind === "status") {
        kind = "status";
        text = event.text;
      } else if (event.kind === "text") {
        kind = "text";
        text = event.text;
      } else if (event.kind === "tool") {
        kind = "tool";
        text = describeToolUse(event.name, event.input);
      } else {
        return;
      }
      task.events.push({ t: Date.now(), kind, text: clip(text, MAX_EVENT_TEXT) });
      if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
    } catch (e) {
      logLine("[dashboard] taskEvent 失败:", String(e));
    }
  }

  function taskFinish(sessionId, { status = "done", result = "", durationMs } = {}) {
    try {
      const task = tasks.get(sessionId);
      if (!task) return;
      tasks.delete(sessionId);
      const endedAt = Date.now();
      const dur = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : endedAt - task.startedAt;
      history.push({
        id: crypto.randomUUID(),
        chatId: task.chatId,
        prompt: task.prompt,
        startedAt: task.startedAt,
        endedAt,
        durationMs: dur,
        status,
        result: clip(result, MAX_RESULT_CHARS),
        events: task.events,
      });
      if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
      saveHistory();
    } catch (e) {
      logLine("[dashboard] taskFinish 失败:", String(e));
    }
  }

  function ensureOpen() {
    try {
      if (process.env.ILINK_DASHBOARD_AUTO_OPEN === "0") return;
      const now = Date.now();
      if (now - lastUiSeenAt < UI_HEARTBEAT_WINDOW_MS) return;
      if (now - lastOpenAttemptAt < OPEN_THROTTLE_MS) return;
      lastOpenAttemptAt = now;
      logLine("[dashboard] 自动后台打开浏览器页面");
      execFile("/usr/bin/open", ["-g", `http://127.0.0.1:${PORT}/`], { timeout: 10_000 }, (err) => {
        if (err) logLine("[dashboard] 后台打开浏览器失败:", String(err));
      });
    } catch (e) {
      logLine("[dashboard] ensureOpen 失败:", String(e));
    }
  }

  function handle(req, res) {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (u.pathname === "/" || u.pathname === "/index.html") {
      try {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(fs.readFileSync(HTML_FILE));
      } catch (e) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`dashboard.html 读取失败: ${e}`);
      }
      return;
    }
    if (u.pathname === "/api/state") {
      // 只有页面可见时发的轮询才算「页面活着」；后台隐藏标签页只靠 /api/heartbeat 低频续命
      if (u.searchParams.get("bg") !== "1") lastUiSeenAt = Date.now();
      const s = statusFn() || {};
      return json(res, {
        now: Date.now(),
        service: s.service || {},
        tasks: [...tasks.values()],
        queue: s.queue || [],
        outbound: s.outbound || {},
        authAlert: s.authAlert || { active: false, lastDetectedAt: 0 },
        history,
      });
    }
    if (u.pathname === "/api/heartbeat") {
      // 页面存活心跳（含后台标签页），不刷新 lastUiSeenAt
      return json(res, { ok: true });
    }
    if (u.pathname === "/api/logs") {
      return json(res, { lines: readLogTail(LOG_FILE, LOG_TAIL_LINES, LOG_LINE_MAX_CHARS) });
    }
    return json(res, { error: "not found" }, 404);
  }

  function start() {
    if (server) return server;
    try {
      server = http.createServer((req, res) => {
        try {
          handle(req, res);
        } catch (e) {
          logLine("[dashboard] 请求处理异常:", String(e));
          try { json(res, { error: String(e) }, 500); } catch {}
        }
      });
      server.on("error", (e) => {
        logLine(`[dashboard] HTTP 服务异常（端口 ${PORT}）:`, String(e));
      });
      server.listen(PORT, "127.0.0.1", () => {
        logLine(`[dashboard] http://127.0.0.1:${PORT}`);
      });
    } catch (e) {
      logLine("[dashboard] 启动失败:", String(e));
    }
    return server;
  }

  loadHistory();

  return { start, taskStart, taskEvent, taskFinish, ensureOpen };
}
