// 手冲日记 (Pour Over) — Cloudflare Workers + D1 强一致永久版后端
// 真正 0 延迟强一致，告别 KV 60 秒边缘读缓存！
const STATIC_ASSETS = __STATIC_ASSETS__;

const DEFAULT_PROFILES = {
  a: { id: "a", name: "小A", color: "#C4733B", avatar: "", badge: "浅烘派", push_url: "" },
  b: { id: "b", name: "小B", color: "#5B7F67", avatar: "", badge: "冷萃派", push_url: "" },
};

const DEFAULT_SETTINGS = {
  app_title: "手冲日记",
  app_subtitle: "每日风味萃取手账",
  app_icon: "",
};

const BREWING_TIMEOUT_MS = 3 * 3600 * 1000;

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function nowBeijingParts(dateObj = new Date()) {
  const bj = new Date(dateObj.getTime() + 8 * 3600 * 1000);
  const yyyy = bj.getUTCFullYear();
  const mm = String(bj.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(bj.getUTCDate()).padStart(2, "0");
  const hh = String(bj.getUTCHours()).padStart(2, "0");
  const mi = String(bj.getUTCMinutes()).padStart(2, "0");
  const ss = String(bj.getUTCSeconds()).padStart(2, "0");
  return {
    full: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`,
    date: `${yyyy}-${mm}-${dd}`,
    time: `${hh}:${mi}`,
  };
}

function parseBeijingToMs(fullStr) {
  if (!fullStr) return NaN;
  const iso = String(fullStr).replace(" ", "T") + "+08:00";
  return Date.parse(iso);
}

function isActiveBrewing(rec, nowMs = Date.now()) {
  if (!rec || rec.status !== "brewing") return false;
  const startMs = parseBeijingToMs(rec.happened_at);
  if (isNaN(startMs)) return false;
  return nowMs - startMs >= -60000 && nowMs - startMs <= BREWING_TIMEOUT_MS;
}

function calcDurationMin(startFull, endFull) {
  const s = parseBeijingToMs(startFull);
  const e = parseBeijingToMs(endFull);
  if (isNaN(s) || isNaN(e)) return 0;
  return Math.max(1, Math.round((e - s) / 60000));
}

function checkAuth(request, url, env) {
  const key = (env.ACCESS_KEY || "").trim();
  if (!key) return true;
  const given = request.headers.get("X-Access-Key") || url.searchParams.get("k") || "";
  return given === key;
}

function serveStatic(pathname) {
  const path = pathname === "/" ? "/index.html" : pathname;
  const asset = STATIC_ASSETS[path];
  if (!asset) return null;
  if (asset.encoding === "base64") {
    const bin = Uint8Array.from(atob(asset.body), (c) => c.charCodeAt(0));
    return new Response(bin, {
      headers: {
        "Content-Type": asset.mime,
        "Cache-Control": "public, max-age=3600",
      },
    });
  }
  return new Response(asset.body, {
    headers: {
      "Content-Type": asset.mime,
      "Cache-Control": "no-cache",
    },
  });
}

async function getProfiles(db) {
  const res = await db.prepare("SELECT id, name, color, avatar, badge, push_url FROM profiles ORDER BY id").all();
  const map = {};
  for (const r of res.results || []) map[r.id] = r;
  return [
    { ...DEFAULT_PROFILES.a, ...(map.a || {}), id: "a" },
    { ...DEFAULT_PROFILES.b, ...(map.b || {}), id: "b" },
  ];
}

async function getSettings(db) {
  const res = await db.prepare("SELECT key, value FROM settings").all();
  const out = { ...DEFAULT_SETTINGS };
  for (const r of res.results || []) out[r.key] = r.value;
  return out;
}

async function sendPushNotification(targetProfile, title, body, origin, accessKey) {
  const rawTarget = String(targetProfile?.push_url || "").trim();
  if (!rawTarget) return { sent: false, reason: "未配置推送" };

  const jumpUrl = accessKey
    ? `${origin}/?u=${targetProfile.id}&k=${encodeURIComponent(accessKey)}`
    : `${origin}/?u=${targetProfile.id}`;
  const iconUrl = `${origin}/coffee-icon.png`;

  if (/^https?:\/\//i.test(rawTarget)) {
    const clean = rawTarget.replace(/\/+$/, "");
    const m = clean.match(/^(https?:\/\/[^/]+)\/([^/]+)$/);
    if (m) {
      const barkOrigin = m[1];
      const deviceKey = m[2];
      const res = await fetch(`${barkOrigin}/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          device_key: deviceKey,
          title,
          body,
          icon: iconUrl,
          group: "pourover",
          url: jumpUrl,
        }),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`Bark 推送失败 (${res.status}): ${txt.slice(0, 120)}`);
      }
      return { sent: true, channel: "bark" };
    }
    const res = await fetch(clean, {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8", Title: title },
      body,
    });
    if (!res.ok) throw new Error(`Webhook 推送失败 (${res.status})`);
    return { sent: true, channel: "webhook" };
  }

  const res = await fetch("https://www.pushplus.plus/send", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      token: rawTarget,
      title,
      content: `${body}<br/><br/><a href="${jumpUrl}">点击打开手冲日记查看</a>`,
      template: "html",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.code && data.code !== 200)) {
    throw new Error(`微信推送失败: ${data.msg || res.status}`);
  }
  return { sent: true, channel: "pushplus" };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith("/api/")) {
      const staticRes = serveStatic(pathname);
      if (staticRes) return staticRes;
      return new Response("Not Found", { status: 404 });
    }

    if (!checkAuth(request, url, env)) {
      return jsonResp({ error: "口令不正确" }, 401);
    }

    const db = env.DB;

    try {
      if (request.method === "GET" && pathname === "/api/health") {
        return jsonResp({ ok: true, time: nowBeijingParts().full, storage: "d1-strong" });
      }

      if (request.method === "GET" && pathname === "/api/state") {
        const month = (url.searchParams.get("month") || "").trim();
        const [profiles, settings] = await Promise.all([getProfiles(db), getSettings(db)]);

        let checkinsRes;
        if (month.length === 7) {
          checkinsRes = await db
            .prepare("SELECT * FROM checkins WHERE date_str LIKE ? ORDER BY happened_at DESC, id DESC")
            .bind(`${month}-%`)
            .all();
        } else {
          checkinsRes = await db
            .prepare("SELECT * FROM checkins ORDER BY happened_at DESC, id DESC LIMIT 500")
            .all();
        }

        const latest = {};
        const active_brewing = {};
        const nowMs = Date.now();
        for (const p of profiles) {
          const lastRow = await db
            .prepare("SELECT * FROM checkins WHERE user_id = ? ORDER BY happened_at DESC, id DESC LIMIT 1")
            .bind(p.id)
            .first();
          latest[p.id] = lastRow || null;

          const brewRow = await db
            .prepare("SELECT * FROM checkins WHERE user_id = ? AND status = 'brewing' ORDER BY happened_at DESC, id DESC LIMIT 1")
            .bind(p.id)
            .first();
          active_brewing[p.id] = brewRow && isActiveBrewing(brewRow, nowMs) ? brewRow : null;
        }

        return jsonResp({
          profiles,
          settings,
          checkins: checkinsRes.results || [],
          latest,
          active_brewing,
          server_time: nowBeijingParts().full,
          requires_key: Boolean((env.ACCESS_KEY || "").trim()),
        });
      }

      if (request.method === "POST" && pathname === "/api/checkins") {
        const payload = await request.json().catch(() => ({}));
        const userId = String(payload.user_id || "").trim();
        if (userId !== "a" && userId !== "b") {
          return jsonResp({ error: "无效的成员 ID" }, 400);
        }

        const nowParts = nowBeijingParts();
        let full = nowParts.full;
        let dateStr = nowParts.date;
        let timeStr = nowParts.time;

        const rawTime = String(payload.happened_at || "").trim();
        if (rawTime) {
          const norm = rawTime.replace("T", " ");
          if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(norm)) {
            return jsonResp({ error: "时间格式不正确" }, 400);
          }
          full = norm.length === 16 ? `${norm}:00` : norm.slice(0, 19);
          dateStr = full.slice(0, 10);
          timeStr = full.slice(11, 16);
        }

        const flavor = String(payload.flavor || "").trim().slice(0, 40);
        const rating = Math.max(0, Math.min(5, parseInt(payload.rating || 0, 10) || 0));
        const note = String(payload.note || "").trim().slice(0, 200);
        const status = payload.status === "brewing" ? "brewing" : "done";

        if (status === "brewing") {
          const existing = await db
            .prepare("SELECT * FROM checkins WHERE user_id = ? AND status = 'brewing' ORDER BY happened_at DESC LIMIT 1")
            .bind(userId)
            .first();
          if (existing && isActiveBrewing(existing)) {
            return jsonResp({ ok: true, checkin: existing, already_brewing: true }, 200);
          }
        }

        const rand = Math.random().toString(36).slice(2, 8);
        const id = `${Date.now()}_${userId}_${rand}`;
        const record = {
          id,
          user_id: userId,
          status,
          happened_at: full,
          date_str: dateStr,
          time_str: timeStr,
          ended_at: "",
          end_time_str: "",
          duration_min: 0,
          flavor,
          rating,
          note,
          created_at: nowParts.full,
        };

        await db
          .prepare(
            `INSERT INTO checkins
              (id, user_id, status, happened_at, date_str, time_str, ended_at, end_time_str, duration_min, flavor, rating, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            record.id,
            record.user_id,
            record.status,
            record.happened_at,
            record.date_str,
            record.time_str,
            record.ended_at,
            record.end_time_str,
            record.duration_min,
            record.flavor,
            record.rating,
            record.note,
            record.created_at
          )
          .run();

        const profiles = await getProfiles(db);
        const sender = profiles.find((p) => p.id === userId);
        const receiver = profiles.find((p) => p.id !== userId);
        if (receiver && receiver.push_url) {
          const senderName = sender ? sender.name : "对方";
          let title = `☕ ${senderName} 刚喝完一杯`;
          let body = `${timeStr} 记录了一杯手冲咖啡，点击查看手账`;
          if (status === "brewing") {
            title = `☕ ${senderName} 开始喝咖啡了`;
            body = `${timeStr} 刚开喝，点开手账看看～`;
          } else {
            const parts = [];
            if (flavor) parts.push(`风味：${flavor}`);
            if (rating > 0) parts.push("☕".repeat(rating));
            if (note) parts.push(note);
            if (parts.length > 0) body = parts.join(" · ");
          }
          const pushPromise = sendPushNotification(
            receiver,
            title,
            body,
            url.origin,
            (env.ACCESS_KEY || "").trim()
          ).catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(pushPromise);
          } else {
            await pushPromise;
          }
        }

        return jsonResp({ ok: true, checkin: record }, 201);
      }

      if (request.method === "POST" && pathname === "/api/checkins/finish") {
        const payload = await request.json().catch(() => ({}));
        const id = String(payload.id || "").trim();
        if (!id) return jsonResp({ error: "缺少记录 ID" }, 400);

        const existing = await db.prepare("SELECT * FROM checkins WHERE id = ?").bind(id).first();
        if (!existing) return jsonResp({ error: "记录不存在" }, 404);

        const nowParts = nowBeijingParts();
        const flavor = String(payload.flavor || existing.flavor || "").trim().slice(0, 40);
        const rating = Math.max(0, Math.min(5, parseInt(payload.rating ?? existing.rating ?? 0, 10) || 0));
        const note = String(payload.note || existing.note || "").trim().slice(0, 200);
        const durationMin = calcDurationMin(existing.happened_at, nowParts.full);

        await db
          .prepare(
            `UPDATE checkins
             SET status = 'done', ended_at = ?, end_time_str = ?, duration_min = ?, flavor = ?, rating = ?, note = ?
             WHERE id = ?`
          )
          .bind(nowParts.full, nowParts.time, durationMin, flavor, rating, note, id)
          .run();

        const updated = await db.prepare("SELECT * FROM checkins WHERE id = ?").bind(id).first();

        const profiles = await getProfiles(db);
        const sender = profiles.find((p) => p.id === updated.user_id);
        const receiver = profiles.find((p) => p.id !== updated.user_id);
        if (receiver && receiver.push_url) {
          const senderName = sender ? sender.name : "对方";
          const title = `☕ ${senderName} 喝完了`;
          const parts = [`${updated.time_str}~${nowParts.time}（${durationMin} 分钟）`];
          if (flavor) parts.push(flavor);
          if (rating > 0) parts.push("☕".repeat(rating));
          if (note) parts.push(note);
          const pushPromise = sendPushNotification(
            receiver,
            title,
            parts.join(" · "),
            url.origin,
            (env.ACCESS_KEY || "").trim()
          ).catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(pushPromise);
          } else {
            await pushPromise;
          }
        }

        return jsonResp({ ok: true, checkin: updated });
      }

      if (request.method === "DELETE" && pathname.startsWith("/api/checkins/")) {
        const idStr = decodeURIComponent(pathname.slice("/api/checkins/".length)).trim();
        if (!idStr || idStr.includes("/")) {
          return jsonResp({ error: "无效的记录 ID" }, 400);
        }
        await db.prepare("DELETE FROM checkins WHERE id = ?").bind(idStr).run();
        return jsonResp({ ok: true, deleted: idStr });
      }

      if (request.method === "POST" && pathname === "/api/profile") {
        const payload = await request.json().catch(() => ({}));
        const id = String(payload.id || "").trim();
        if (id !== "a" && id !== "b") {
          return jsonResp({ error: "无效的成员 ID" }, 400);
        }
        const name = String(payload.name || "").trim().slice(0, 20);
        const color = String(payload.color || "").trim().slice(0, 16);
        const avatar = String(payload.avatar || "");
        const badge = String(payload.badge || "").trim().slice(0, 16);
        const pushUrl = String(payload.push_url || "").trim().slice(0, 300);

        if (!name) return jsonResp({ error: "昵称不能为空" }, 400);
        if (avatar.length > 600000) return jsonResp({ error: "头像图片过大" }, 400);

        const profiles = await getProfiles(db);
        const current = profiles.find((p) => p.id === id) || DEFAULT_PROFILES[id];
        const finalColor = color || current.color;

        await db
          .prepare(
            `INSERT OR REPLACE INTO profiles (id, name, color, avatar, badge, push_url)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(id, name, finalColor, avatar, badge, pushUrl)
          .run();

        const updated = await db.prepare("SELECT * FROM profiles WHERE id = ?").bind(id).first();
        return jsonResp({ ok: true, profile: updated });
      }

      if (request.method === "POST" && pathname === "/api/test-push") {
        const payload = await request.json().catch(() => ({}));
        const id = String(payload.id || "").trim();
        const pushUrl = String(payload.push_url || "").trim();
        if (id !== "a" && id !== "b") return jsonResp({ error: "无效的成员 ID" }, 400);
        const profiles = await getProfiles(db);
        const target = profiles.find((p) => p.id === id);
        if (!target) return jsonResp({ error: "成员不存在" }, 404);
        const testProfile = { ...target, push_url: pushUrl || target.push_url || "" };
        if (!testProfile.push_url) {
          return jsonResp({ error: "请先填入 Bark 链接或 PushPlus Token" }, 400);
        }
        const result = await sendPushNotification(
          testProfile,
          "☕ 手冲日记 · 推送测试成功",
          "以后对方刚喝完咖啡，你的手机就会立刻收到这样的提醒～",
          url.origin,
          (env.ACCESS_KEY || "").trim()
        );
        return jsonResp({ ok: true, result });
      }

      if (request.method === "POST" && pathname === "/api/settings") {
        const payload = await request.json().catch(() => ({}));
        const allowed = ["app_title", "app_subtitle", "app_icon"];
        const updated = [];
        for (const k of allowed) {
          if (Object.prototype.hasOwnProperty.call(payload, k)) {
            let val = String(payload[k] ?? "");
            if (k === "app_icon" && val.length > 600000) {
              return jsonResp({ error: "图标过大" }, 400);
            }
            if (k !== "app_icon") val = val.trim().slice(0, 40);
            await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, val).run();
            updated.push(k);
          }
        }
        return jsonResp({ ok: true, updated });
      }

      if (request.method === "POST" && pathname === "/api/clear-all") {
        await db.prepare("DELETE FROM checkins").run();
        return jsonResp({ ok: true });
      }

      return jsonResp({ error: "Not found" }, 404);
    } catch (err) {
      return jsonResp({ error: `服务器内部错误: ${err?.message || err}` }, 500);
    }
  },
};
