#!/usr/bin/env python3
"""
手冲日记 (Pour Over Diary) — 0 元一键部署到 Cloudflare Workers + KV
零第三方依赖（不需要装 Node.js / npm / wrangler），仅需 Python 3 标准库。

用法：
  方式 1（交互式引导，推荐）：
    python deploy.py

  方式 2（命令行一键更新）：
    python deploy.py <CF_API_TOKEN> [ACCESS_KEY] [WORKER_NAME]
"""

import base64
import json
import os
import secrets
import sys
import urllib.error
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
WORKER_TEMPLATE = BASE_DIR / "cf-worker" / "worker.js"
DEFAULT_WORKER_NAME = os.environ.get("POUR_WORKER_NAME", "pour-over-diary")
KV_TITLE = os.environ.get("POUR_KV_TITLE", "pour-over-kv")


def cf_req(token: str, method: str, path: str, body=None, content_type="application/json"):
    url = f"https://api.cloudflare.com/client/v4{path}"
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif isinstance(body, bytes):
            data = body
            headers["Content-Type"] = content_type
        else:
            data = str(body).encode("utf-8")
            headers["Content-Type"] = content_type

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_text = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Cloudflare API {method} {path} 失败 ({e.code}): {err_text}") from e


def detect_account_id(token: str) -> str:
    env_id = os.environ.get("CF_ACCOUNT_ID", "").strip()
    if env_id:
        return env_id
    res = cf_req(token, "GET", "/accounts")
    accounts = res.get("result") or []
    if not accounts:
        raise RuntimeError("未能从该 Token 获取到 Cloudflare 账号，请检查 Token 权限是否包含 Account 权限。")
    if len(accounts) == 1:
        return accounts[0]["id"]
    print("\n检测到多个 Cloudflare 账号，请选择编号：")
    for idx, acc in enumerate(accounts, 1):
        print(f"  [{idx}] {acc.get('name')} ({acc.get('id')})")
    choice = input("请输入编号（默认 1）：").strip() or "1"
    return accounts[int(choice) - 1]["id"]


def ensure_kv_namespace(token: str, account_id: str) -> str:
    res = cf_req(token, "GET", f"/accounts/{account_id}/storage/kv/namespaces")
    for item in res.get("result", []):
        if item.get("title") == KV_TITLE:
            return item["id"]
    created = cf_req(token, "POST", f"/accounts/{account_id}/storage/kv/namespaces", {"title": KV_TITLE})
    return created["result"]["id"]


def build_worker_script() -> str:
    files = {
        "/index.html": ("index.html", "text/html; charset=utf-8", False),
        "/style.css": ("style.css", "text/css; charset=utf-8", False),
        "/app.js": ("app.js", "application/javascript; charset=utf-8", False),
        "/manifest.json": ("manifest.json", "application/manifest+json; charset=utf-8", False),
        "/coffee-icon.png": ("coffee-icon.png", "image/png", True),
    }
    assets = {}
    for route, (filename, mime, is_bin) in files.items():
        p = STATIC_DIR / filename
        if is_bin:
            assets[route] = {
                "mime": mime,
                "encoding": "base64",
                "body": base64.b64encode(p.read_bytes()).decode("ascii"),
            }
        else:
            assets[route] = {
                "mime": mime,
                "encoding": "utf8",
                "body": p.read_text(encoding="utf-8"),
            }
    template = WORKER_TEMPLATE.read_text(encoding="utf-8")
    return template.replace("__STATIC_ASSETS__", json.dumps(assets, ensure_ascii=False))


def upload_worker(token: str, account_id: str, worker_name: str, kv_id: str, access_key: str, script_source: str) -> None:
    boundary = f"----PourOverBoundary{secrets.token_hex(8)}"
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2025-01-01",
        "bindings": [
            {"type": "kv_namespace", "name": "POUR_KV", "namespace_id": kv_id},
            {"type": "plain_text", "name": "ACCESS_KEY", "text": access_key},
        ],
    }

    parts = [
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="metadata"\r\n'
        f"Content-Type: application/json\r\n\r\n"
        f"{json.dumps(metadata)}\r\n",
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="worker.js"; filename="worker.js"\r\n'
        f"Content-Type: application/javascript+module\r\n\r\n"
        f"{script_source}\r\n",
        f"--{boundary}--\r\n",
    ]
    body = "".join(parts).encode("utf-8")
    cf_req(
        token,
        "PUT",
        f"/accounts/{account_id}/workers/scripts/{worker_name}",
        body=body,
        content_type=f"multipart/form-data; boundary={boundary}",
    )


def ensure_workers_subdomain(token: str, account_id: str, worker_name: str) -> str:
    # 先查是否已有 workers.dev 子域名
    try:
        sub = cf_req(token, "GET", f"/accounts/{account_id}/workers/subdomain")
        subdomain = sub["result"]["subdomain"]
    except RuntimeError:
        # 首次使用 Workers，自动注册一个干净子域名
        candidate = f"pourover-{secrets.token_hex(3)}"
        print(f"    首次使用 Workers，正在自动注册子域名 {candidate}.workers.dev ...")
        created = cf_req(token, "PUT", f"/accounts/{account_id}/workers/subdomain", {"subdomain": candidate})
        subdomain = created["result"]["subdomain"]

    cf_req(
        token,
        "POST",
        f"/accounts/{account_id}/workers/scripts/{worker_name}/subdomain",
        {"enabled": True},
    )
    return f"https://{worker_name}.{subdomain}.workers.dev"


def main():
    print("==========================================")
    print("  ☕ 手冲日记 (Pour Over Diary) 一键部署")
    print("==========================================\n")

    if len(sys.argv) >= 2:
        token = sys.argv[1].strip()
        access_key = sys.argv[2].strip() if len(sys.argv) >= 3 else secrets.token_urlsafe(8)
        worker_name = sys.argv[3].strip() if len(sys.argv) >= 4 else DEFAULT_WORKER_NAME
    else:
        token = os.environ.get("CF_API_TOKEN", "").strip()
        if not token:
            token = input("1) 粘贴你的 Cloudflare API Token：").strip()
        if not token:
            print("未输入 Token，已退出。")
            sys.exit(1)

        custom_key = input("2) 设置访问暗号（直接回车则自动生成随机暗号）：").strip()
        access_key = custom_key if custom_key else secrets.token_urlsafe(8)

        custom_name = input(f"3) Worker 名称（直接回车默认 {DEFAULT_WORKER_NAME}）：").strip()
        worker_name = custom_name if custom_name else DEFAULT_WORKER_NAME

    print("\n[1/4] 识别 Cloudflare 账号...")
    account_id = detect_account_id(token)
    print(f"      Account ID: {account_id}")

    print("[2/4] 创建/检查云端 KV 存储...")
    kv_id = ensure_kv_namespace(token, account_id)
    print(f"      KV Namespace ID: {kv_id}")

    print("[3/4] 打包手账前端并上传 Worker...")
    script = build_worker_script()
    upload_worker(token, account_id, worker_name, kv_id, access_key, script)

    print("[4/4] 启用永久 workers.dev 网址...")
    url = ensure_workers_subdomain(token, account_id, worker_name)

    print("\n🎉 部署成功！你们俩的永久专属链接如下：\n")
    print(f"  访问暗号 ：{access_key}")
    print(f"  成员 A   ：{url}/?u=a&k={access_key}")
    print(f"  成员 B   ：{url}/?u=b&k={access_key}")
    print("\n提示：")
    print("  - 首次开通 workers.dev 域名时，HTTPS 证书签发通常需要 1~3 分钟生效。")
    print("  - 手机浏览器打开后，点「分享 -> 添加到主屏幕」即可变身独立桌面 App。")
    print("  - 部署完成后，可以随时去 Cloudflare 删掉刚才生成的临时 API Token。")


if __name__ == "__main__":
    main()
