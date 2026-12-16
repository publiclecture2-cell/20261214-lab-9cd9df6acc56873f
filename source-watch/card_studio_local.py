import base64
import hmac
import json
import re
import uuid
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from editing import IMAGE_TYPES, atomic_write
from worker import ROOT

WORKSPACE = ROOT.parent
CLOUD = WORKSPACE / "newsroom-cloud"
ASSETS = WORKSPACE / "newsroom-public" / "card-studio"
FILES = ROOT / ".card-studio"
BASE = "/api/cms/card-studio"
KEY = re.compile(r"(?:original-(?:cover|launch|reach|regions)|[a-f0-9]{32})\.(?:png|jpg|webp)")


def serve(handler):
    url = urlsplit(handler.path)
    path = url.path
    if path in ("/card-studio/style.css", "/card-studio/studio.js", "/card-studio/html-to-image.js"):
        file = ASSETS / path.rsplit("/", 1)[1]
        handler.send_data(file.read_bytes(), "text/css" if file.suffix == ".css" else "application/javascript")
        return True
    if not (path in ("/admin", "/admin/card-studio", "/cardnews/save")
            or path == "/cardnews" or path.startswith(("/cardnews/", BASE))):
        return False
    password = (WORKSPACE / "dongne-cms-password.txt").read_text().strip()
    auth = "Basic " + base64.b64encode(("editor:" + password).encode()).decode()
    if not password or not hmac.compare_digest(auth.encode(), handler.headers.get("Authorization", "").encode()):
        handler.send_response(401)
        handler.send_header("WWW-Authenticate", 'Basic realm="Newsroom CMS", charset="UTF-8"')
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        return True
    if path.startswith("/cardnews") and not path.startswith(BASE):
        return False
    if path == "/admin" and handler.command == "GET":
        handler.send_data('<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>내손에복지 관리자</title><link rel="stylesheet" href="/style.css"><main class="shell"><h1>내손에복지 관리자</h1><p><a href="/admin/card-studio">카드뉴스 편집</a></p><p><a href="/newsroom#cms">기사 관리</a></p></main>'.encode(), "text/html; charset=utf-8")
        return True
    if path == "/admin/card-studio" and handler.command == "GET":
        handler.send_data((CLOUD / "card-studio.html").read_bytes(), "text/html; charset=utf-8")
        return True
    def respond(value):
        handler.send_data(json.dumps(value, ensure_ascii=False).encode(), "application/json")
    if path == BASE and handler.command == "GET":
        original = CLOUD / "card-original.json"
        saved = FILES / "deck.json"
        file = saved if saved.is_file() and "original" not in parse_qs(url.query) else original
        handler.send_data(file.read_bytes(), "application/json")
        return True
    if handler.command == "POST" and handler.headers.get("X-Newsroom-Action") == "card-studio":
        try:
            length = int(handler.headers.get("Content-Length", "0"))
            if not 0 < length <= 5 * 1024 * 1024:
                raise ValueError
            data = handler.rfile.read(length)
            FILES.mkdir(exist_ok=True)
            if path == BASE and length <= 300000:
                deck = json.loads(data)
                if not isinstance(deck, dict) or not isinstance(deck.get("cards"), list) or len(deck["cards"]) != 4:
                    raise ValueError
                atomic_write(FILES / "deck.json", data)
                respond({"saved": True})
                return True
            if path == BASE + "/upload":
                extension = ("png" if data.startswith(b"\x89PNG\r\n\x1a\n") else
                             "jpg" if data.startswith(b"\xff\xd8\xff") else
                             "webp" if data.startswith(b"RIFF") and data[8:12] == b"WEBP" else "")
                if not extension:
                    raise ValueError
                key = uuid.uuid4().hex + "." + extension
                atomic_write(FILES / key, data)
                respond({"key": key})
                return True
        except (ValueError, OSError):
            handler.send_error(400)
            return True
    key = path.removeprefix(BASE + "/files/")
    if handler.command == "GET" and KEY.fullmatch(key):
        file = (ROOT / "cardnews" / key.removeprefix("original-")) if key.startswith("original-") else FILES / key
        if file.is_file():
            handler.send_data(file.read_bytes(), IMAGE_TYPES[file.suffix[1:]])
            return True
    handler.send_error(404)
    return True
