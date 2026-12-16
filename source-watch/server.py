import fcntl
import hashlib
import json
import mimetypes
import os
import re
import threading
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from collectors import GROUPS, collect
from cardnews_storage import save_cardnews
from card_studio_local import serve as serve_card_studio
from editing import IMAGE_NAME, IMAGE_TYPES, MEDIA, cms_metadata, update_cms, resolve_clip, save_article, save_image
from planning import ARTICLES, enqueue, jobs, original_from, worker as planning_worker
from worker import (CRITERIA, DECISIONS, DRAFTS, PRACTICE_PATHS, REQUESTS, QUEUE, ROOT, canonical, process_queue,
                    read_json, records, save_json)

KST = ZoneInfo("Asia/Seoul")
STATE = ROOT / "source-state.json"
worker_error = ""


def next_check(current):
    upcoming = current.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    if upcoming.hour < 9:
        return upcoming.replace(hour=9)
    if upcoming.hour > 21:
        return (upcoming + timedelta(days=1)).replace(hour=9)
    return upcoming


def scan():
    with (ROOT / ".scan.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        old = read_json(STATE, {"sources": {}})["sources"]
        checked = datetime.now(KST).isoformat()
        emitted = {(item.get("source"), canonical(item["url"])) for item in records(QUEUE)}
        updated = {}
        readers = [(group, name, reader) for group, sources in GROUPS.items() for name, reader in sources.items()]
        with ThreadPoolExecutor(max_workers=len(readers)) as pool, QUEUE.open("a", encoding="utf-8") as queue:
            for (group, name, _), current in zip(readers, pool.map(collect, (r for _, _, r in readers))):
                previous = old.get(name, {})
                snapshot = {**previous, "group": group, "checked_at": checked, **current}
                if current["status"] == "확인 완료":
                    seen = set(previous.get("seen", []))
                    for item in current["items"]:
                        key = canonical(item["url"])
                        if "seen" in previous and key not in seen and (name, key) not in emitted:
                            entry = {"group": group, "source": name, "title": item["title"] or item.get("summary", ""),
                                     "published": item["published"], "url": item["url"], "found_at": checked}
                            queue.write(json.dumps(entry, ensure_ascii=False) + "\n")
                            emitted.add((name, key))
                        seen.add(key)
                    snapshot["seen"] = sorted(seen)
                    snapshot["last_success"] = checked
                    snapshot.pop("reason", None)
                updated[name] = snapshot
                print(name, current["status"], len(current.get("items", [])), current.get("reason", ""), flush=True)
            queue.flush()
            os.fsync(queue.fileno())
        save_json(STATE, {"checked_at": checked, "sources": updated})


def scheduler():
    current = datetime.now(KST)
    upcoming = next_check(current)
    if not STATE.exists():
        run_scan()
    while True:
        delay = (upcoming - datetime.now(KST)).total_seconds()
        if delay > 0:
            threading.Event().wait(min(delay, 60))
            continue
        run_scan()
        upcoming = next_check(datetime.now(KST))


def run_scan():
    try:
        scan()
    except Exception as error:
        print("출처 확인 작업 오류:", repr(error), flush=True)


def article_worker():
    global worker_error
    with (ROOT / ".worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("이미 기사 워커가 실행 중입니다.", flush=True)
            return
        while True:
            try:
                process_queue()
                worker_error = ""
            except Exception as error:
                print("기사 작업 오류:", repr(error), flush=True)
                worker_error = "기사 작업을 완료하지 못했습니다. 같은 항목을 다시 시도합니다."
                threading.Event().wait(30)
            threading.Event().wait(3)


def list_drafts():
    categories = read_json(ROOT / "article-categories.json", {})
    photos = read_json(ROOT / "article-photos.json", {})
    drafts = []
    for path in DRAFTS.glob("*.md"):
        if not re.fullmatch(r"[\w-]+\.md", path.name):
            continue
        with path.open(encoding="utf-8") as stream:
            draft = stream.read()
            title = draft.splitlines()[0].removeprefix("# ").strip() if draft.strip() else path.stem
        declared = re.search(r"^분류 [·:]\s*(정치|경제|사회|문화)\s*$", draft, re.M)
        metadata = cms_metadata("draft", path.name)
        category = metadata.get("category", declared[1] if declared else categories.get(path.name))
        drafts.append({"file": path.name, "title": title, "created": path.stat().st_mtime,
                       "original": original_from(draft), "category": category, "photo": photos.get(path.name),
                       "visible": metadata.get("visible", True), "managed": bool(metadata)})
    return sorted(drafts, key=lambda draft: draft["created"], reverse=True)


def find_source_item(url):
    known = {canonical(item["url"]): item for item in records()}
    for name, source in read_json(STATE, {"sources": {}})["sources"].items():
        for item in source.get("items", []):
            known.setdefault(canonical(item["url"]), {**item, "source": name})
    return known[canonical(url)]


class Newsroom(BaseHTTPRequestHandler):
    def send_data(self, data, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if serve_card_studio(self):
            return
        if self.path == "/cardnews/save" and self.headers.get("X-Newsroom-Action") == "cardnews":
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 100_000:
                    raise ValueError
                save_cardnews(json.loads(self.rfile.read(size)))
            except (ValueError, TypeError, OSError):
                self.send_error(400)
                return
            self.send_data(b'{"saved":true}', "application/json")
            return
        if self.path in ("/api/edit-article", "/api/article-image", "/api/youtube-clip", "/api/cms"):
            if self.headers.get("X-Newsroom-Action") != "edit":
                self.send_error(404)
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 7 * 1024 * 1024:
                    raise ValueError("요청 크기가 너무 큽니다.")
                payload = json.loads(self.rfile.read(size))
                if not isinstance(payload, dict):
                    raise ValueError("요청 형식을 확인해 주세요.")
                if self.path == "/api/edit-article":
                    save_article(payload)
                    result = {"saved": True}
                elif self.path == "/api/cms":
                    result = update_cms(payload)
                elif self.path == "/api/youtube-clip":
                    result = {"url": resolve_clip(payload.get("url"))}
                else:
                    result = {"url": save_image(payload)}
                self.send_data(json.dumps(result).encode(), "application/json")
            except (ValueError, TypeError) as error:
                self.send_response(400)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(error)}, ensure_ascii=False).encode())
            return
        if self.path == "/api/article" and self.headers.get("X-Newsroom-Action") == "article":
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 8192:
                    raise ValueError
                url = json.loads(self.rfile.read(size))["url"]
                key = canonical(url)
                item = find_source_item(url)
                REQUESTS.mkdir(exist_ok=True)
                path = REQUESTS / (hashlib.sha256(key.encode()).hexdigest() + ".json")
                previous = read_json(path, {})
                decision = read_json(DECISIONS, {}).get(key, {})
                if not previous or (decision.get("decision") in ("unavailable", "skip")
                                    and decision.get("request_id") == previous.get("request_id")):
                    with tempfile.NamedTemporaryFile(dir=REQUESTS, mode="w", encoding="utf-8", delete=False) as stream:
                        json.dump({**item, "requested": True, "request_id": uuid.uuid4().hex}, stream, ensure_ascii=False)
                    os.replace(stream.name, path)
                self.send_data(b"{}", "application/json")
            except (ValueError, KeyError, TypeError, AttributeError):
                self.send_error(400)
            return
        if self.path != "/api/planning" or self.headers.get("X-Newsroom-Action") != "planning":
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError("요청 크기가 올바르지 않습니다.")
            payload = json.loads(self.rfile.read(size))
            if "url" in payload:
                item = find_source_item(payload["url"])
                decision = read_json(DECISIONS, {}).get(canonical(item["url"]), {})
                result = enqueue(decision.get("file"), item)
            else:
                result = enqueue(payload.get("draft"))
            self.send_data(json.dumps(result, ensure_ascii=False).encode(), "application/json; charset=utf-8")
        except (ValueError, OSError, AttributeError, KeyError, TypeError):
            self.send_error(400, "Invalid draft or original link")

    def do_GET(self):
        if serve_card_studio(self):
            return
        path = urlsplit(self.path).path
        if path == "/api/status":
            state = read_json(STATE, {"sources": {}})
            for source in state["sources"].values():
                source.pop("seen", None)
            decisions = read_json(DECISIONS, {})
            unique = {canonical(item["url"]): item for item in records()}
            requested = {canonical(item["url"]): item.get("request_id") for path in REQUESTS.glob("*.json")
                         if (item := read_json(path, {})).get("url")}
            for item in [*unique.values(), *(item for source in state["sources"].values()
                          for item in source.get("items", []))]:
                key = canonical(item["url"])
                decision = decisions.get(key, {})
                if decision.get("file") or (decision.get("requested") and decision.get("request_id") == requested.get(key)):
                    item["article"] = decision
                elif key in requested:
                    item["article"] = {"decision": "pending"}
            drafts = list_drafts()
            draft_by_file = {draft["file"]: draft for draft in drafts}
            planning_jobs = jobs()
            for job in planning_jobs:
                if job.get("state") == "done":
                    metadata = cms_metadata("planning", job["id"])
                    draft = draft_by_file.get(job.get("draft"), {})
                    job["visible"] = metadata.get("visible", True)
                    job["category"] = metadata.get("category", draft.get("category"))
                    try:
                        with (ARTICLES / job["id"] / "article.md").open(encoding="utf-8") as stream:
                            title = stream.readline().removeprefix("# ").strip()
                            if title:
                                job["title"] = title
                    except FileNotFoundError:
                        pass
            payload = {**state, "next_check": next_check(datetime.now(KST)).isoformat(),
                       "groups": {key: list(value) for key, value in GROUPS.items()},
                       "new": list(unique.values())[-30:][::-1], "drafts": drafts,
                       "criteria": read_json(CRITERIA, {}), "worker_error": worker_error,
                       "planning": planning_jobs,
                       "decisions": list(decisions.values())[-10:][::-1]}
            self.send_data(json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8")
            return
        if path.startswith("/article-media/") and IMAGE_NAME.fullmatch(path.rsplit("/", 1)[-1]) and path.count("/") == 2:
            file = MEDIA / path.rsplit("/", 1)[-1]
            if not file.is_file():
                self.send_error(404)
                return
            self.send_data(file.read_bytes(), IMAGE_TYPES[file.suffix[1:]])
            return
        if re.fullmatch(r"/drafts/[\w-]+\.md", path):
            file = DRAFTS / path.rsplit("/", 1)[1]
            mime = "text/plain"
        elif re.fullmatch(r"/planning/[a-f0-9]{24}/(?:article\.md|chart\.svg|questions\.md)", path):
            _, _, identifier, name = path.split("/")
            file = ARTICLES / identifier / name
            mime = "image/svg+xml" if name == "chart.svg" else "text/plain"
        elif re.fullmatch(r"/fonts/(?:Paperlogy-(?:4Regular|6SemiBold|7Bold)\.woff2|OFL\.txt)", path):
            file = ROOT / path[1:]
            if not file.is_file():
                self.send_error(404)
                return
            self.send_data(file.read_bytes(), "font/woff2" if file.suffix == ".woff2" else "text/plain; charset=utf-8")
            return
        elif path in ("/cinematic", "/cinematic/") and (ROOT / "cinematic/dist/index.html").is_file():
            file = ROOT / "cinematic/dist/index.html"
            mime = "text/html"
        elif re.fullmatch(r"/cinematic/assets/[a-zA-Z0-9_-]+\.(?:js|css)", path):
            file = ROOT / "cinematic/dist/assets" / path.rsplit("/", 1)[1]
            mime = "application/javascript" if file.suffix == ".js" else "text/css"
        elif path in ("/cardnews", "/cardnews/"):
            file = ROOT / "cardnews" / "index.html"
            mime = "text/html"
        elif re.fullmatch(r"/cardnews/(?:style\.css|editor\.js|html-to-image\.js|(?:initial|edited)\.json|(?:cover|launch|reach|regions)\.png)", path):
            file = ROOT / path[1:]
            if file.suffix == ".png":
                if not file.is_file():
                    self.send_error(404)
                    return
                self.send_data(file.read_bytes(), "image/png")
                return
            mime = mimetypes.guess_type(file)[0] or "application/octet-stream"
        elif path in ("/install.html", "/images/install-qr.png"):
            file = ROOT.parent / "newsroom-public" / path.lstrip("/")
            if not file.is_file():
                self.send_error(404)
                return
            mime = "image/png" if file.suffix == ".png" else "text/html; charset=utf-8"
            self.send_data(file.read_bytes(), mime)
            return
        elif path == "/editorial/care-meeting.jpg":
            self.send_data((ROOT / path[1:]).read_bytes(), "image/jpeg")
            return
        elif path in ("/", "/reading", "/ceramic", "/ceramic/", "/ceramics"):
            file = ROOT / "home.html"
            mime = "text/html"
        elif path in ("/ceramics/", "/ceramics/inter.woff2", "/ceramics/geist.woff2", "/ceramics/tiles.webp"):
            file = ROOT / ("ceramics/index.html" if path == "/ceramics/" else path[1:])
            mime = mimetypes.guess_type(file)[0] or "application/octet-stream"
            if file.suffix != ".html":
                self.send_data(file.read_bytes(), mime)
                return
        elif path == "/newsroom" or path == "/newsroom/":
            file = ROOT / "index.html"
            mime = "text/html"
        elif path in ("/app.js", "/editor.js", "/cms.js", "/style.css", "/planning-ideas.md") or path in PRACTICE_PATHS:
            file = ROOT / (path[1:] or "index.html")
            mime = mimetypes.guess_type(file)[0] or "text/plain"
        else:
            self.send_error(404)
            return
        if not file.is_file():
            self.send_error(404)
            return
        self.send_data(file.read_bytes(), mime + "; charset=utf-8")


if __name__ == "__main__":
    import sys

    QUEUE.touch(exist_ok=True)
    if sys.argv[1:] == ["--once"]:
        scan()
    else:
        server = ThreadingHTTPServer(("0.0.0.0", 8080), Newsroom)
        threading.Thread(target=scheduler, daemon=True, name="source-watch").start()
        threading.Thread(target=article_worker, daemon=True, name="article-worker").start()
        threading.Thread(target=planning_worker, daemon=True, name="planning-worker").start()
        print("뉴스룸 http://0.0.0.0:8080", flush=True)
        server.serve_forever()
