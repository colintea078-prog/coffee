#!/usr/bin/env python3
"""
手冲日记 (Pour Over) — 双人联动打卡日历后端
零第三方依赖，仅使用 Python 3 标准库 + SQLite，本地预览和 Linux 服务器部署开箱即用。
"""

import json
import os
import sqlite3
import sys
import threading
from datetime import datetime, timedelta
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = Path(os.environ.get("POUR_DATA_DIR", BASE_DIR / "data"))
DB_PATH = DATA_DIR / "pourover.db"
HOST = os.environ.get("POUR_HOST", "127.0.0.1")
PORT = int(os.environ.get("POUR_PORT", "8765"))
# 部署到公网时可通过环境变量 POUR_ACCESS_KEY 设置访问口令；本地样板默认留空免密
ACCESS_KEY = os.environ.get("POUR_ACCESS_KEY", "").strip()
SEED_DEMO = os.environ.get("POUR_SEED_DEMO", "0").strip() == "1"

DB_LOCK = threading.Lock()


def get_conn() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with DB_LOCK:
        conn = get_conn()
        cur = conn.cursor()
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS profiles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                avatar TEXT DEFAULT '',
                badge TEXT DEFAULT ''
            )
            """
        )
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS checkins (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                happened_at TEXT NOT NULL,
                date_str TEXT NOT NULL,
                time_str TEXT NOT NULL,
                flavor TEXT DEFAULT '',
                rating INTEGER DEFAULT 0,
                note TEXT DEFAULT '',
                created_at TEXT NOT NULL
            )
            """
        )
        cur.execute("CREATE INDEX IF NOT EXISTS idx_checkins_date ON checkins(date_str)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_checkins_user ON checkins(user_id)")

        # 默认双人档案
        cur.execute("SELECT COUNT(*) AS cnt FROM profiles")
        if cur.fetchone()["cnt"] == 0:
            cur.executemany(
                "INSERT INTO profiles (id, name, color, avatar, badge) VALUES (?, ?, ?, ?, ?)",
                [
                    ("a", "小A", "#C4733B", "", "浅烘派"),
                    ("b", "小B", "#5B7F67", "", "冷萃派"),
                ],
            )

        # 默认站点设置
        defaults = {
            "app_title": "手冲日记",
            "app_subtitle": "每日风味萃取手账",
            "app_icon": "",
            "seeded": "0",
        }
        for k, v in defaults.items():
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v))

        # 首次启动塞入几条示例数据，方便预览效果（可在界面一键清空）
        cur.execute("SELECT value FROM settings WHERE key = 'seeded'")
        seeded = cur.fetchone()["value"]
        cur.execute("SELECT COUNT(*) AS cnt FROM checkins")
        cnt = cur.fetchone()["cnt"]
        if SEED_DEMO and seeded == "0" and cnt == 0:
            now = datetime.now()
            samples = [
                ("a", now - timedelta(days=3, hours=2), "中烘坚果", 4, "巴西日晒，90°C 闷蒸刚好"),
                ("b", now - timedelta(days=3, hours=1), "冰滴冷萃", 5, "耶加雪菲冷萃，花香很明显"),
                ("b", now - timedelta(days=1, hours=4), "深烘焦糖", 4, "曼特宁，浓郁可可尾韵"),
                ("a", now - timedelta(hours=5), "浅烘果酸", 5, "埃塞水洗，干净柑橘回甘"),
            ]
            for uid, dt, flavor, rating, note in samples:
                cur.execute(
                    """
                    INSERT INTO checkins (user_id, happened_at, date_str, time_str, flavor, rating, note, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        uid,
                        dt.strftime("%Y-%m-%d %H:%M:%S"),
                        dt.strftime("%Y-%m-%d"),
                        dt.strftime("%H:%M"),
                        flavor,
                        rating,
                        note,
                        dt.strftime("%Y-%m-%d %H:%M:%S"),
                    ),
                )
            cur.execute("UPDATE settings SET value = '1' WHERE key = 'seeded'")

        conn.commit()
        conn.close()


class PourOverHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def log_message(self, format, *args):
        # 简洁日志
        sys.stderr.write(f"[{datetime.now().strftime('%H:%M:%S')}] {self.address_string()} - {format % args}\n")

    def _send_json(self, data: dict, status: int = HTTPStatus.OK) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        if length > 3 * 1024 * 1024:  # 3MB 上限（足够头像 base64）
            raise ValueError("Payload too large")
        body = self.rfile.read(length).decode("utf-8")
        return json.loads(body)

    def _check_auth(self, parsed_url) -> bool:
        if not ACCESS_KEY:
            return True
        qs = parse_qs(parsed_url.query)
        key = self.headers.get("X-Access-Key") or (qs.get("k", [""])[0])
        return key == ACCESS_KEY

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            if not self._check_auth(parsed):
                self._send_json({"error": "口令不正确"}, HTTPStatus.UNAUTHORIZED)
                return
            if parsed.path == "/api/state":
                self._handle_get_state(parsed)
                return
            if parsed.path == "/api/health":
                self._send_json({"ok": True, "time": datetime.now().isoformat()})
                return
            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            return

        # 前端静态资源，根路径返回 index.html
        if parsed.path in ("", "/"):
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            return
        if not self._check_auth(parsed):
            self._send_json({"error": "口令不正确"}, HTTPStatus.UNAUTHORIZED)
            return

        try:
            payload = self._read_json()
        except Exception as e:
            self._send_json({"error": f"无效的请求数据: {e}"}, HTTPStatus.BAD_REQUEST)
            return

        if parsed.path == "/api/checkins":
            self._handle_create_checkin(payload)
        elif parsed.path == "/api/profile":
            self._handle_update_profile(payload)
        elif parsed.path == "/api/settings":
            self._handle_update_settings(payload)
        elif parsed.path == "/api/clear-all":
            self._handle_clear_all()
        else:
            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/api/checkins/"):
            self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            return
        if not self._check_auth(parsed):
            self._send_json({"error": "口令不正确"}, HTTPStatus.UNAUTHORIZED)
            return
        cid_str = parsed.path.rsplit("/", 1)[-1]
        if not cid_str.isdigit():
            self._send_json({"error": "无效的记录 ID"}, HTTPStatus.BAD_REQUEST)
            return
        cid = int(cid_str)
        with DB_LOCK:
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("DELETE FROM checkins WHERE id = ?", (cid,))
            deleted = cur.rowcount
            conn.commit()
            conn.close()
        if deleted == 0:
            self._send_json({"error": "记录不存在"}, HTTPStatus.NOT_FOUND)
        else:
            self._send_json({"ok": True, "deleted": cid})

    def _handle_get_state(self, parsed):
        qs = parse_qs(parsed.query)
        month = (qs.get("month", [""])[0]).strip()  # YYYY-MM，可选
        with DB_LOCK:
            conn = get_conn()
            cur = conn.cursor()
            profiles = [dict(r) for r in cur.execute("SELECT * FROM profiles ORDER BY id").fetchall()]
            settings = {r["key"]: r["value"] for r in cur.execute("SELECT key, value FROM settings").fetchall()}

            if month and len(month) == 7:
                checkins = [
                    dict(r)
                    for r in cur.execute(
                        "SELECT * FROM checkins WHERE date_str LIKE ? ORDER BY happened_at DESC, id DESC",
                        (f"{month}-%",),
                    ).fetchall()
                ]
            else:
                checkins = [
                    dict(r)
                    for r in cur.execute(
                        "SELECT * FROM checkins ORDER BY happened_at DESC, id DESC LIMIT 500"
                    ).fetchall()
                ]

            # 每个人最近一次打卡
            latest = {}
            for p in profiles:
                row = cur.execute(
                    "SELECT * FROM checkins WHERE user_id = ? ORDER BY happened_at DESC, id DESC LIMIT 1",
                    (p["id"],),
                ).fetchone()
                latest[p["id"]] = dict(row) if row else None

            conn.close()

        self._send_json(
            {
                "profiles": profiles,
                "settings": settings,
                "checkins": checkins,
                "latest": latest,
                "server_time": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "requires_key": bool(ACCESS_KEY),
            }
        )

    def _handle_create_checkin(self, payload: dict):
        user_id = str(payload.get("user_id", "")).strip()
        if user_id not in ("a", "b"):
            self._send_json({"error": "无效的成员 ID"}, HTTPStatus.BAD_REQUEST)
            return

        raw_time = str(payload.get("happened_at", "")).strip()
        if raw_time:
            try:
                # 支持 "YYYY-MM-DD HH:MM" 或 "YYYY-MM-DDTHH:MM"
                norm = raw_time.replace("T", " ")
                if len(norm) == 16:
                    norm += ":00"
                dt = datetime.strptime(norm[:19], "%Y-%m-%d %H:%M:%S")
            except ValueError:
                self._send_json({"error": "时间格式不正确"}, HTTPStatus.BAD_REQUEST)
                return
        else:
            dt = datetime.now()

        flavor = str(payload.get("flavor", "")).strip()[:40]
        try:
            rating = max(0, min(5, int(payload.get("rating", 0))))
        except (TypeError, ValueError):
            rating = 0
        note = str(payload.get("note", "")).strip()[:200]
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

        with DB_LOCK:
            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                """
                INSERT INTO checkins (user_id, happened_at, date_str, time_str, flavor, rating, note, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    user_id,
                    dt.strftime("%Y-%m-%d %H:%M:%S"),
                    dt.strftime("%Y-%m-%d"),
                    dt.strftime("%H:%M"),
                    flavor,
                    rating,
                    note,
                    now_str,
                ),
            )
            new_id = cur.lastrowid
            row = dict(cur.execute("SELECT * FROM checkins WHERE id = ?", (new_id,)).fetchone())
            conn.commit()
            conn.close()

        self._send_json({"ok": True, "checkin": row}, HTTPStatus.CREATED)

    def _handle_update_profile(self, payload: dict):
        user_id = str(payload.get("id", "")).strip()
        if user_id not in ("a", "b"):
            self._send_json({"error": "无效的成员 ID"}, HTTPStatus.BAD_REQUEST)
            return

        name = str(payload.get("name", "")).strip()[:20]
        color = str(payload.get("color", "")).strip()[:16]
        avatar = str(payload.get("avatar", ""))
        badge = str(payload.get("badge", "")).strip()[:16]

        if not name:
            self._send_json({"error": "昵称不能为空"}, HTTPStatus.BAD_REQUEST)
            return
        if len(avatar) > 600_000:
            self._send_json({"error": "头像图片过大，请换一张小一点的图"}, HTTPStatus.BAD_REQUEST)
            return

        with DB_LOCK:
            conn = get_conn()
            cur = conn.cursor()
            cur.execute(
                "UPDATE profiles SET name = ?, color = COALESCE(NULLIF(?, ''), color), avatar = ?, badge = ? WHERE id = ?",
                (name, color, avatar, badge, user_id),
            )
            conn.commit()
            row = dict(cur.execute("SELECT * FROM profiles WHERE id = ?", (user_id,)).fetchone())
            conn.close()

        self._send_json({"ok": True, "profile": row})

    def _handle_update_settings(self, payload: dict):
        allowed = {"app_title", "app_subtitle", "app_icon"}
        updates = {}
        for k in allowed:
            if k in payload:
                val = str(payload[k])
                if k == "app_icon" and len(val) > 600_000:
                    self._send_json({"error": "图标过大"}, HTTPStatus.BAD_REQUEST)
                    return
                if k != "app_icon":
                    val = val.strip()[:40]
                updates[k] = val

        if updates:
            with DB_LOCK:
                conn = get_conn()
                cur = conn.cursor()
                for k, v in updates.items():
                    cur.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (k, v))
                conn.commit()
                conn.close()

        self._send_json({"ok": True, "updated": list(updates.keys())})

    def _handle_clear_all(self):
        with DB_LOCK:
            conn = get_conn()
            cur = conn.cursor()
            cur.execute("DELETE FROM checkins")
            conn.commit()
            conn.close()
        self._send_json({"ok": True})


def main():
    init_db()
    server = ThreadingHTTPServer((HOST, PORT), PourOverHandler)
    print(f"Pour Over Calendar running at http://{HOST}:{PORT}")
    print(f"Database: {DB_PATH}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.server_close()


if __name__ == "__main__":
    main()
