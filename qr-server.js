#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";

export const QR_HTTP_PORT = Number(process.env.ILINK_QR_PORT || 18765);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = process.env.ILINK_STATE_DIR || path.join(HERE, "state");
const QR_FILE = path.join(STATE_DIR, "qr.json");
const QR_PNG_FILE = path.join(STATE_DIR, "qr.png");
const QR_REFRESH_FILE = path.join(STATE_DIR, "qr.refresh");
const ACCOUNT_FILE = path.join(STATE_DIR, "account.json");
const HTML_FILE = path.join(HERE, "qr.html");

function json(res, obj, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readQr() {
  try { return JSON.parse(fs.readFileSync(QR_FILE, "utf-8")); } catch { return {}; }
}

export function openBrowser(url) {
  const p = spawn("open", [url], { stdio: "ignore" });
  p.on("error", () => {});
}

export function startQrServer() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${QR_HTTP_PORT}`);
    if (u.pathname === "/" || u.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(HTML_FILE));
      return;
    }
    if (u.pathname === "/api/qr") {
      const d = readQr();
      const connected = fs.existsSync(ACCOUNT_FILE);
      return json(res, {
        qrcode: d.qrcode || "",
        qrcode_img_content: d.qrcode_img_content || "",
        status: connected ? "connected" : (d.status || "wait"),
        createdAt: d.createdAt || 0,
      });
    }
    if (u.pathname === "/api/qr-image") {
      const d = readQr();
      if (!d.qrcode_img_content) return json(res, { error: "no qrcode" }, 404);
      try {
        const png = await QRCode.toBuffer(d.qrcode_img_content, { width: 300, margin: 2 });
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        res.end(png);
      } catch (e) {
        json(res, { error: String(e) }, 500);
      }
      return;
    }
    if (u.pathname === "/api/refresh" && req.method === "POST") {
      fs.writeFileSync(QR_REFRESH_FILE, String(Date.now()));
      return json(res, { ok: true });
    }
    json(res, { error: "not found" }, 404);
  });
  server.listen(QR_HTTP_PORT, "127.0.0.1", () => {
    console.log(`[qr-ui] http://127.0.0.1:${QR_HTTP_PORT}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startQrServer();
  openBrowser(`http://127.0.0.1:${QR_HTTP_PORT}`);
}
