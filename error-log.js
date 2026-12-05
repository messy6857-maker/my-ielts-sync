"use strict";
// 网站错误记录：前端（以及本服务自身）出错时把错误按“同一种错误”合并计数存进单独的 errors.db。
// 不放进 sync.db，避免错误日志把每日备份撑大，也不会和学习数据混在一起。
// 不存任何个人信息：不存 IP、账号、Cookie；网址只保留 # 后面的页面路径，去掉 ? 后的查询参数。

const crypto = require("crypto");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const TYPES = new Set(["error", "promise", "vue", "resource", "request", "server"]);
const MAX_EVENTS_PER_POST = 20;
const MAX_GROUPS = 2000; // 超过就删掉最久没再出现的
const LIMITS = { message: 500, stack: 4000, page: 200, release: 40, ua: 300, source: 300 };

function clip(value, max) {
  if (value === undefined || value === null) return "";
  return String(value).slice(0, max);
}

// 网址里可能带邮箱、token 一类查询参数：只留路径（hash 路由时只留 # 后的路径）
function cleanPage(value) {
  let s = clip(value, 1000);
  const hash = s.indexOf("#");
  if (hash >= 0) s = s.slice(hash + 1);
  else s = s.replace(/^https?:\/\/[^/]+/i, "");
  s = s.split("?")[0];
  return clip(s || "/", LIMITS.page);
}

// 错误文案里也可能夹带数据：把长数字、邮箱样式替换掉，顺便让“同一种错误”指纹更稳定
function scrub(text) {
  return String(text)
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
    .replace(/\b(eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "<jwt>")
    .replace(/([?&](?:token|key|password|api_key|apikey)=)[^&\s]+/gi, "$1<redacted>");
}

// 指纹：类型 + 去掉数字后的消息 + 栈第一帧（去掉构建哈希和行列号）
function fingerprint(type, message, stack) {
  const norm = (s) =>
    String(s)
      .replace(/-[A-Za-z0-9_]{8}\.js/g, ".js")
      .replace(/:\d+:\d+/g, "")
      .replace(/\d+/g, "N");
  const frame = String(stack || "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^at |@/.test(l)) || "";
  return crypto
    .createHash("sha256")
    .update(`${type}\n${norm(message)}\n${norm(frame)}`)
    .digest("hex")
    .slice(0, 16);
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const type = String(raw.type || "");
  if (!TYPES.has(type) || type === "server") return null; // server 只能由服务端自己写
  const message = scrub(clip(raw.message, LIMITS.message)).trim();
  if (!message) return null;
  const count = Math.min(Math.max(Math.floor(Number(raw.count) || 1), 1), 50);
  return {
    type,
    message,
    stack: scrub(clip(raw.stack, LIMITS.stack)),
    source: scrub(clip(raw.source, LIMITS.source).split("?")[0]),
    page: cleanPage(raw.page),
    release: clip(raw.release, LIMITS.release),
    ua: clip(raw.ua, LIMITS.ua),
    count,
  };
}

function openErrorLog(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, "errors.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS error_groups (
      fingerprint TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      stack TEXT NOT NULL,
      source TEXT NOT NULL,
      page TEXT NOT NULL,
      release TEXT NOT NULL,
      ua TEXT NOT NULL,
      count INTEGER NOT NULL,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS error_groups_last_seen ON error_groups(last_seen);
  `);
  // 已标记“已处理”的错误再次出现时重新打开（resolved_at 清空）
  const upsert = db.prepare(`
    INSERT INTO error_groups
      (fingerprint, type, message, stack, source, page, release, ua, count, first_seen, last_seen, resolved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(fingerprint) DO UPDATE SET
      count = count + excluded.count,
      last_seen = excluded.last_seen,
      stack = CASE WHEN excluded.stack <> '' THEN excluded.stack ELSE stack END,
      page = excluded.page,
      release = excluded.release,
      ua = excluded.ua,
      resolved_at = CASE WHEN resolved_at IS NOT NULL AND excluded.last_seen > resolved_at THEN NULL ELSE resolved_at END
  `);
  const countGroups = db.prepare("SELECT COUNT(*) AS n FROM error_groups");
  const trim = db.prepare(
    "DELETE FROM error_groups WHERE fingerprint IN (SELECT fingerprint FROM error_groups ORDER BY last_seen ASC LIMIT ?)",
  );

  function record(event, now = Date.now()) {
    const fp = fingerprint(event.type, event.message, event.stack || event.source);
    upsert.run(
      fp, event.type, event.message, event.stack || "", event.source || "", event.page || "",
      event.release || "", event.ua || "", event.count || 1, now, now,
    );
    return fp;
  }

  function recordBatch(rawEvents, now = Date.now()) {
    const list = Array.isArray(rawEvents) ? rawEvents.slice(0, MAX_EVENTS_PER_POST) : [];
    let accepted = 0;
    db.exec("BEGIN");
    try {
      for (const raw of list) {
        const ev = normalizeEvent(raw);
        if (!ev) continue;
        record(ev, now);
        accepted++;
      }
      const over = countGroups.get().n - MAX_GROUPS;
      if (over > 0) trim.run(over);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return accepted;
  }

  function recordServerError(error, route, now = Date.now()) {
    try {
      record(
        {
          type: "server",
          message: scrub(clip(error?.message || String(error), LIMITS.message)),
          stack: scrub(clip(error?.stack, LIMITS.stack)),
          source: "",
          page: clip(route, LIMITS.page),
          release: "",
          ua: "",
          count: 1,
        },
        now,
      );
    } catch (e) {
      console.error("error-log: failed to record server error:", e.message);
    }
  }

  function list({ includeResolved = false, limit = 200 } = {}) {
    const rows = db
      .prepare(
        `SELECT * FROM error_groups ${includeResolved ? "" : "WHERE resolved_at IS NULL"}
         ORDER BY last_seen DESC LIMIT ?`,
      )
      .all(Math.min(Math.max(Number(limit) || 200, 1), 1000));
    return rows.map((r) => ({ ...r }));
  }

  function resolve(fp, now = Date.now()) {
    if (fp === "*") return db.prepare("UPDATE error_groups SET resolved_at = ? WHERE resolved_at IS NULL").run(now).changes;
    return db.prepare("UPDATE error_groups SET resolved_at = ? WHERE fingerprint = ?").run(now, String(fp)).changes;
  }

  // 给 /api/health 用的汇总：只有数字，不含错误内容
  function summary(now = Date.now()) {
    const dayAgo = now - 24 * 3600 * 1000;
    const row = db
      .prepare(
        `SELECT
           SUM(CASE WHEN resolved_at IS NULL THEN 1 ELSE 0 END) AS open,
           SUM(CASE WHEN first_seen >= ? THEN 1 ELSE 0 END) AS new24h,
           SUM(CASE WHEN last_seen >= ? AND resolved_at IS NULL THEN 1 ELSE 0 END) AS active24h,
           MAX(last_seen) AS lastSeen
         FROM error_groups`,
      )
      .get(dayAgo, dayAgo);
    return {
      open: row.open || 0,
      new24h: row.new24h || 0,
      active24h: row.active24h || 0,
      lastSeen: row.lastSeen ? new Date(row.lastSeen).toISOString() : null,
    };
  }

  return { db, recordBatch, recordServerError, list, resolve, summary };
}

module.exports = { openErrorLog, normalizeEvent, fingerprint, cleanPage, scrub, MAX_EVENTS_PER_POST };
