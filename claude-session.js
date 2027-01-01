import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAX_STDERR = 4000;

/**
 * 通过 Claude Code CLI 的 stream-json 双向流维持一个持续会话。
 * 每个 sessionId 对应一个常驻 `claude -p --input-format=stream-json --output-format=stream-json` 进程。
 */
export class ClaudeSessionManager {
  constructor({ claudeBin, cwd, workDir, onEvent, onExit }) {
    this.claudeBin = claudeBin || "claude";
    this.cwd = cwd;
    this.workDir = workDir;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});
    this.sessions = new Map();
  }

  getActiveIds() {
    return [...this.sessions.keys()];
  }

  send(sessionId, prompt) {
    let entry = this.sessions.get(sessionId);
    if (!entry || entry.child.exitCode !== null || entry.child.killed) {
      entry = this._start(sessionId);
    }
    const line = JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n";
    entry.child.stdin.write(line);
  }

  stop(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    this.sessions.delete(sessionId);
    try { entry.child.stdin.end(); } catch {}
    entry.child.kill("SIGTERM");
    setTimeout(() => {
      if (entry.child.exitCode === null) entry.child.kill("SIGKILL");
    }, 3000).unref();
    return true;
  }

  stopAll() {
    for (const id of [...this.sessions.keys()]) this.stop(id);
  }

  _start(sessionId) {
    const child = spawn(
      this.claudeBin,
      [
        "-p",
        "--input-format=stream-json",
        "--output-format=stream-json",
        "--verbose",
        "--bare",
        "--permission-mode=bypassPermissions",
        "--append-system-prompt",
        "你在微信个人机器人里与用户对话。回复要简洁、清晰，适合手机阅读，不要使用复杂的 Markdown 表格或过长的代码块。进度可以简短汇报，完成后给出最终结果。需要给用户发送本地图片（如截图）时，在最终回复里单独一行写 [[send-image: 图片绝对路径]]，桥接服务会把它作为微信图片消息发出，不要用文本描述图片内容代替。",
      ],
      {
        cwd: this.cwd,
        env: { ...process.env, CLAUDE_CODE_SESSION_SOURCE: "ilink-bridge" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const entry = { child, key: sessionId, stderr: "" };
    this.sessions.set(sessionId, entry);

    let stdoutBuf = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        this._handleEvent(entry, evt);
      }
    });

    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk) => {
      entry.stderr = (entry.stderr + chunk).slice(-MAX_STDERR);
      if (process.env.ILINK_DEBUG === "1") process.stderr.write(`[claude ${sessionId.slice(0, 8)}] ${chunk}`);
    });

    child.on("error", (err) => {
      this.sessions.delete(sessionId);
      this.onExit(sessionId, `启动 claude 失败: ${err.message}`);
    });
    child.on("close", (code, signal) => {
      if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
      this.onExit(sessionId, `claude 进程退出 (code=${code}, signal=${signal})${entry.stderr ? `: ${entry.stderr.slice(-300)}` : ""}`);
    });
    return entry;
  }

  _handleEvent(entry, evt) {
    if (evt.type === "system" && evt.subtype === "init" && evt.session_id) {
      return;
    }
    if (evt.type === "system" && evt.subtype === "status" && evt.status === "compacting") {
      this.onEvent(entry.key, { kind: "status", text: "上下文压缩中…" });
      return;
    }
    if (evt.type === "assistant" && evt.message?.content) {
      for (const block of evt.message.content) {
        if (block.type === "text" && block.text?.trim()) {
          this.onEvent(entry.key, { kind: "text", text: block.text.trim() });
        } else if (block.type === "tool_use") {
          this.onEvent(entry.key, { kind: "tool", name: block.name, input: block.input });
        }
      }
      return;
    }
    if (evt.type === "result") {
      const text = typeof evt.result === "string" ? evt.result.trim() : "";
      const errMsg = evt.is_error ? (evt.result || evt.api_error_status || "执行失败") : null;
      this.onEvent(entry.key, {
        kind: "result",
        text,
        error: errMsg,
        durationMs: evt.duration_ms,
        costUsd: evt.total_cost_usd,
        numTurns: evt.num_turns,
      });
    }
  }
}

export function describeToolUse(name, input = {}) {
  if (name === "Bash") {
    const cmd = String(input.command || "").replace(/\s+/g, " ").slice(0, 90);
    return `执行命令: ${cmd}`;
  }
  if (name === "Read") return `读取文件: ${input.file_path || ""}`;
  if (name === "Edit") return `修改文件: ${input.file_path || ""}`;
  if (name === "Write") return `写入文件: ${input.file_path || ""}`;
  if (name === "Glob") return `搜索文件: ${input.pattern || ""}`;
  if (name === "Grep") return `搜索内容: ${input.pattern || ""}`;
  if (name === "WebFetch") return `访问网页: ${input.url || ""}`;
  if (name === "WebSearch") return `搜索网络: ${input.query || ""}`;
  if (name === "Agent") return `启动子任务: ${input.description || input.subagent_type || ""}`;
  if (name === "Skill") return `调用技能: ${input.skill || ""}`;
  return `调用工具: ${name}`;
}

export function loadSessions(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try { return JSON.parse(fs.readFileSync(filePath, "utf-8")); } catch { return {}; }
}

export function saveSessions(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}
