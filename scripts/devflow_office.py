#!/usr/bin/env python3
"""
DevFlow Ofis hub'ı — canlı ofis, kontrol odası ve kod haritası tek sayfada.

Bir veya daha fazla target projenin .devflow/ çalışma alanını okur ve yerel
bir sayfa sunar: izometrik ofis (kim çalışıyor, hangi skill'i aldı, handoff'lar,
hook engelleri), kontrol odası (ajan zaman çizelgesi, görev akışı, onay
kapıları, deny listesi) ve Graphify kod haritası (klasör/topluluk/katman/şehir).

    claude-devflow                                  # hub arka planda yoksa açar (ensure)
    python3 scripts/devflow_office.py ensure --target PATH   # hub'ı garanti et, gerekirse pencere aç
    python3 scripts/devflow_office.py stop          # arka plandaki hub'ı kapat
    python3 scripts/devflow_office.py open          # açık hub'a pencere aç
    python3 scripts/devflow_office.py [--target PATH] [--port 4646] [--no-open]   # önde çalıştır
    python3 scripts/devflow_office.py --demo        # örnek iki ofisi canlı oynatır (port 4747)
    claude-devflow office [--demo] [--port N]       # hub açıksa pencere açar, yoksa önde çalıştırır

Tek hub: 127.0.0.1:4646 (DEVFLOW_OFFICE_PORT) üzerinde tek süreç çalışır;
~/.devflow-office/hub.json pid, port, sürüm ve kapatma token'ını tutar.
`ensure` sürüm farkı görürse arka plandaki eski hub'ı kapatıp yenisini açar.
Arka plandaki hub, açık pencere yokken DEVFLOW_OFFICE_IDLE_HOURS (6) saat
hiçbir projede hareket görmezse kendini kapatır. Pencere Edge/Chrome'un
--app modunda (adres çubuksuz) açılır; DEVFLOW_OFFICE_WINDOW=tab normal sekme,
DEVFLOW_OFFICE_BROWSER tarayıcı yolu, DEVFLOW_OFFICE_OPEN=0 hiç açmama,
DEVFLOW_OFFICE=0 hub'ı tamamen kapatır.

Birden fazla ofis (sekmeler):
    Kayıt aracı her aktif projeyi ~/.devflow-office/projects.json'a not eder;
    ofis son 12 saatte aktif olan bütün projeleri ayrı sekmelerde gösterir.

Başka bir bilgisayarı izlemek (aynı yerel ağ):
    claude-devflow office --share                   # paylaşan (ör. Mac): token yazar
    claude-devflow office --remote mac.local --token <token>   # izleyen (ör. Windows)
    claude-devflow office --forget-remote mac.local

Veri kaynakları (yalnızca okunur, hiçbir şey yazılmaz):
    .devflow/project.json              current_run_id
    .devflow/runs/<RUN>.json           task'lar, approval_gates (imza doğrulanmaz;
                                       görünüm yalnızca gösterir, karar vermez)
    .devflow/office/events.jsonl       devflow_office_recorder.py telemetrisi
    .devflow/delegation-events/*.json  office telemetrisi yoksa start/stop yedeği

    .devflow/cache/code-map/graph.json Graphify kod haritası (devflow_map_data.py)

Sunucu varsayılan olarak yalnızca 127.0.0.1'e bağlanır ve Host başlığı yerel
olmayan istekleri reddeder (DNS rebinding). --share verilirse yerel ağa açılır
ama yerel olmayan isteklere yalnızca /api/share uçlarını, yalnızca özel ağ
adreslerinden ve yalnızca geçerli token'la, salt okunur olarak sunar. Sayfadan
gelen tek yazma isteği "haritayı kur" düğmesidir (X-DevFlow-Hub başlığı ister).
Yalnızca standart kütüphane kullanır.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import importlib.util
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
FRAMEWORK_ROOT = SCRIPTS_DIR.parent
UI_DIR = SCRIPTS_DIR / "office_ui"
UI_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}
APP_ID = "devflow-office"
MAX_EVENTS = 300
HISTORY_EVENTS = 6000
STALE_AGENT_SECONDS = 20 * 60
POLL_SECONDS = 0.5
MAIN = "@main"

_FRONTMATTER = re.compile(r"^---\s*\n(.*?)\n---", re.S)


# ---------------------------------------------------------------------------
# readers
# ---------------------------------------------------------------------------

def _read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


_FRACTION = re.compile(r"\.(\d+)")


def _parse_ts(value) -> float:
    if not isinstance(value, str):
        return 0.0
    # Python 3.9's fromisoformat takes only 3 or 6 fraction digits; the recorder writes 2.
    text = _FRACTION.sub(lambda m: "." + (m.group(1) + "000000")[:6], value.replace("Z", "+00:00"), count=1)
    try:
        return datetime.fromisoformat(text).timestamp()
    except ValueError:
        return 0.0


def read_roster(*agent_dirs: Path) -> list[dict]:
    """Agent name/model/color from frontmatter; later dirs override earlier ones."""
    roster: dict[str, dict] = {}
    for agent_dir in agent_dirs:
        if not agent_dir.is_dir():
            continue
        for md in sorted(agent_dir.glob("*.md")):
            match = _FRONTMATTER.match(md.read_text(encoding="utf-8", errors="replace"))
            if not match:
                continue
            fields, skills, in_skills = {}, [], False
            for line in match.group(1).splitlines():
                if ":" in line and not line.startswith((" ", "-")):
                    k, v = line.split(":", 1)
                    fields[k.strip()] = v.strip().strip("\"'")
                    in_skills = k.strip() == "skills"
                elif in_skills and line.strip().startswith("- "):
                    skills.append(line.strip()[2:].strip().strip("\"'"))
            name = fields.get("name") or md.stem
            roster[name] = {
                "id": name,
                "model": (fields.get("model") or "inherit").lower(),
                "color": (fields.get("color") or "").lower(),
                # Preloaded at subagent start; they never show up as Skill calls.
                "skills": [x for x in skills if x],
            }
    return list(roster.values())


def read_skills(*skill_dirs: Path) -> list[str]:
    names = set()
    for skill_dir in skill_dirs:
        if skill_dir.is_dir():
            names.update(p.parent.name for p in skill_dir.glob("*/SKILL.md"))
    return sorted(names)


def read_office_events(devflow: Path) -> list[dict]:
    log = devflow / "office" / "events.jsonl"
    if not log.is_file():
        return []
    try:
        lines = log.read_text(encoding="utf-8", errors="replace").splitlines()[-MAX_EVENTS:]
    except OSError:
        return []
    events = []
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and isinstance(event.get("kind"), str):
            event["id"] = hashlib.sha1(line.encode("utf-8")).hexdigest()[:12]
            events.append(event)
    return events


def read_history_events(devflow: Path, limit: int = HISTORY_EVENTS) -> list[dict]:
    """Like read_office_events but reaches into the rotated log for a longer timeline."""
    office = devflow / "office"
    lines: list[str] = []
    for name in ("events.1.jsonl", "events.jsonl"):
        log = office / name
        if log.is_file():
            try:
                lines += log.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                pass
    events = []
    for line in lines[-limit:]:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and isinstance(event.get("kind"), str):
            event["id"] = hashlib.sha1(line.encode("utf-8")).hexdigest()[:12]
            events.append(event)
    return events


def read_delegation_events(devflow: Path) -> list[dict]:
    events = []
    folder = devflow / "delegation-events"
    if not folder.is_dir():
        return events
    for path in sorted(folder.glob("*.json")):
        data = _read_json(path)
        if not isinstance(data, dict):
            continue
        state = data.get("lifecycle_state")
        kind = {"started": "agent_start", "stopped": "agent_stop"}.get(state)
        if not kind:
            continue
        events.append({
            "id": str(data.get("evidence_id", path.stem))[:12],
            "ts": data.get("timestamp", ""),
            "kind": kind,
            "agent": data.get("agent_type", "unknown"),
            "source": "delegation",
        })
    events.sort(key=lambda e: _parse_ts(e["ts"]))
    return events[-MAX_EVENTS:]


def read_run(devflow: Path) -> dict | None:
    project = _read_json(devflow / "project.json") or {}
    run_id = project.get("current_run_id")
    run_file = devflow / "runs" / f"{run_id}.json" if isinstance(run_id, str) and run_id else None
    if run_file is None or not run_file.is_file():
        runs = sorted((devflow / "runs").glob("RUN-*.json"), key=lambda p: p.stat().st_mtime) if (devflow / "runs").is_dir() else []
        run_file = runs[-1] if runs else None
    data = _read_json(run_file) if run_file else None
    if not isinstance(data, dict):
        return None
    tasks = []
    for task in data.get("tasks", []) or []:
        if isinstance(task, dict):
            tasks.append({k: task.get(k) for k in ("id", "title", "assigned_role", "status", "task_type")})
    gates = data.get("approval_gates") if isinstance(data.get("approval_gates"), dict) else {}
    return {
        "run_id": data.get("run_id"),
        "req_id": data.get("req_id") or "",
        "objective": (data.get("objective") or "")[:160],
        "status": data.get("status") or "",
        "created_at": data.get("created_at") or "",
        "tasks": tasks,
        "approval_gates": {k: bool(v) for k, v in gates.items()},
    }


# ---------------------------------------------------------------------------
# derived state
# ---------------------------------------------------------------------------

def normalize_name(value) -> str | None:
    """Plugin agents/skills arrive namespaced ("devflow-plugin:backend-engineer")."""
    if not isinstance(value, str) or not value.strip():
        return None
    name = value.strip().split(":")[-1]
    return None if name in ("", "unknown") else name


BACKGROUND_LAUNCH_SECONDS = 10


def resolve_events(events: list[dict]) -> list[dict]:
    """Normalize names and give every agent_stop the agent it closes.

    SubagentStop input carries no agent_type and arrives more often than
    SubagentStart (seen in pairs on a real Windows session), so a stop closes a
    start only when it matches by agent_key (hashed agent_id) or agent name;
    anonymous or unmatched stops are dropped. delegate_done (PostToolUse on the
    Agent tool, i.e. the subagent returned to the main session) closes the
    oldest open start of that agent type and is reported as an agent_stop,
    except a keyed start only seconds old: that is a background launch (the
    Agent tool returned at once) and its own SubagentStop will close it.
    """
    open_starts: list[dict] = []
    kept: list[dict] = []
    for event in events:
        for field in ("agent", "subagent", "skill", "role"):
            if field in event:
                name = normalize_name(event.get(field))
                if name:
                    event[field] = name
                else:
                    event.pop(field, None)
        kind = event.get("kind")
        if kind == "agent_start":
            event.setdefault("agent", "alt-ajan")
            open_starts.append(event)
        elif kind in ("agent_stop", "delegate_done"):
            match = None
            key = event.get("agent_key") if kind == "agent_stop" else None
            name = event.get("agent") if kind == "agent_stop" else event.get("subagent")
            if key:
                match = next((s for s in open_starts if s.get("agent_key") == key), None)
            if match is None and name:
                done_at = _parse_ts(event.get("ts")) if kind == "delegate_done" else 0.0
                match = next((s for s in open_starts if s["agent"] == name
                              and not (done_at and s.get("agent_key")
                                       and done_at - _parse_ts(s.get("ts")) < BACKGROUND_LAUNCH_SECONDS)), None)
            if match is None:
                continue
            open_starts.remove(match)
            event["kind"] = "agent_stop"
            event["agent"] = match["agent"]
            event.pop("subagent", None)
            if match.get("agent_key"):
                event["agent_key"] = match["agent_key"]
        kept.append(event)
    return kept


ATTENTION_CLEARS = frozenset({"resume", "tool", "skill", "delegate", "agent_start", "agent_stop", "deny"})
ATTENTION_MAX_AGE = 6 * 3600


def derive_attention(events: list[dict], now: float) -> dict | None:
    """The open request for the human, if Claude is waiting on them."""
    current = None
    for event in events:
        kind = event.get("kind")
        if kind == "attention":
            current = event
        elif kind in ATTENTION_CLEARS:
            current = None
    if current is None or now - _parse_ts(current.get("ts")) > ATTENTION_MAX_AGE:
        return None
    return {k: current.get(k) for k in ("id", "reason", "tool", "agent", "ts") if current.get(k)}


def derive_agents(events: list[dict], now: float) -> dict:
    """Per-agent live state from the ordered event stream."""
    active: dict[str, dict] = {}
    info: dict[str, dict] = {}

    def slot(name):
        return info.setdefault(name, {"working": False, "since": None, "last": None,
                                      "last_skill": None, "runs": 0, "last_ts": 0.0})

    for event in events:
        ts = _parse_ts(event.get("ts"))
        kind = event.get("kind")
        agent = event.get("agent") or MAIN
        key = event.get("agent_key") or agent
        if kind == "agent_start":
            active[key] = {"agent": agent, "since": event.get("ts"), "ts": ts}
        elif kind == "agent_stop":
            if key not in active:
                key = next((k for k, v in active.items() if v["agent"] == agent), key)
            active.pop(key, None)
            slot(agent)["runs"] += 1
        elif kind == "skill":
            slot(agent)["last_skill"] = event.get("skill")
        if kind in ("tool", "skill", "deny"):
            slot(agent)["last"] = {"kind": kind, "tool": event.get("tool"), "path": event.get("path"),
                                   "skill": event.get("skill"), "ts": event.get("ts")}
        if agent in active or kind in ("agent_start", "tool", "skill"):
            slot(agent)["last_ts"] = max(slot(agent)["last_ts"], ts)
        for entry in active.values():
            if entry["agent"] == agent:
                entry["ts"] = max(entry["ts"], ts)

    for entry in active.values():
        if now - entry["ts"] > STALE_AGENT_SECONDS:
            continue
        s = slot(entry["agent"])
        s["working"] = True
        s["since"] = s["since"] or entry["since"]
    for s in info.values():
        s.pop("last_ts", None)
    return info


class OfficeState:
    """Polls the target's .devflow/ and keeps a versioned snapshot."""

    def __init__(self, target: Path):
        self.target = target
        self.devflow = target / ".devflow"
        self.roster = read_roster(FRAMEWORK_ROOT / ".claude" / "agents", FRAMEWORK_ROOT / "agents",
                                  target / ".claude" / "agents")
        self.skills = read_skills(FRAMEWORK_ROOT / ".claude" / "skills", FRAMEWORK_ROOT / "skills",
                                  target / ".claude" / "skills")
        self.cond = threading.Condition()
        self.version = 0
        self.snapshot: dict = {}
        self._digest = ""
        self._prev_run: dict | None = None
        self._synthetic: list[dict] = []
        self.refresh()

    def _diff_run(self, run: dict | None) -> None:
        prev, now_iso = self._prev_run, datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-4] + "Z"
        if run and prev and prev.get("run_id") == run.get("run_id"):
            before = {t["id"]: t.get("status") for t in prev.get("tasks", [])}
            for task in run["tasks"]:
                if task["id"] in before and before[task["id"]] != task.get("status"):
                    self._synthetic.append({"ts": now_iso, "kind": "task", "task": task["id"],
                                            "title": task.get("title"), "role": task.get("assigned_role"),
                                            "status": task.get("status"), "from": before[task["id"]]})
            for gate, value in run["approval_gates"].items():
                if value and not prev["approval_gates"].get(gate):
                    self._synthetic.append({"ts": now_iso, "kind": "gate", "gate": gate})
        elif run and (prev is None or prev.get("run_id") != run.get("run_id")) and self.version > 0:
            self._synthetic.append({"ts": now_iso, "kind": "run", "run": run.get("run_id")})
        for i, event in enumerate(self._synthetic[-60:]):
            event.setdefault("id", hashlib.sha1(json.dumps(event, sort_keys=True).encode()).hexdigest()[:12])
        self._synthetic = self._synthetic[-60:]
        self._prev_run = run

    def refresh(self) -> bool:
        run = read_run(self.devflow)
        self._diff_run(run)
        office = read_office_events(self.devflow)
        has_lifecycle = any(e.get("kind") in ("agent_start", "agent_stop") for e in office)
        events = office + ([] if has_lifecycle else read_delegation_events(self.devflow)) + list(self._synthetic)
        events.sort(key=lambda e: _parse_ts(e.get("ts")))
        events = resolve_events(events)[-MAX_EVENTS:]
        body = {
            "target": self.target.name,
            "initialized": self.devflow.is_dir(),
            "telemetry": (self.devflow / "office" / "events.jsonl").is_file(),
            "run": run,
            "roster": self.roster,
            "skills": self.skills,
            "agents": derive_agents(events, time.time()),
            "attention": derive_attention(events, time.time()),
            "events": events[-120:],
        }
        digest = hashlib.sha1(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()
        if digest == self._digest:
            return False
        with self.cond:
            self._digest = digest
            self.version += 1
            self.snapshot = dict(body, version=self.version)
            self.cond.notify_all()
        return True

    def history(self, limit: int = HISTORY_EVENTS) -> dict:
        """The longer event timeline for the control room (same ids as the snapshot)."""
        office = read_history_events(self.devflow, limit)
        has_lifecycle = any(e.get("kind") in ("agent_start", "agent_stop") for e in office)
        events = office + ([] if has_lifecycle else read_delegation_events(self.devflow)) + list(self._synthetic)
        events.sort(key=lambda e: _parse_ts(e.get("ts")))
        return {"target": self.target.name, "run": self.snapshot.get("run"),
                "events": resolve_events(events)[-limit:]}

    def watch(self, stop: threading.Event) -> None:
        while not stop.is_set():
            try:
                self.refresh()
            except Exception as exc:  # keep serving the last good snapshot
                print(f"devflow-office: okuma hatası: {exc}", file=sys.stderr)
            stop.wait(POLL_SECONDS)


# ---------------------------------------------------------------------------
# several offices: local projects from the registry + remote shared offices
# ---------------------------------------------------------------------------

ACTIVE_SECONDS = 12 * 3600
REMOTE_POLL_SECONDS = 2.0
SHARE_PATH = "/api/share"
DEFAULT_PORT = 4646


def office_home() -> Path:
    return Path(os.environ.get("DEVFLOW_OFFICE_HOME") or (Path.home() / ".devflow-office"))


def _write_private_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.stem}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    tmp.replace(path)


def norm_key(path: Path) -> str:
    return os.path.normcase(os.path.normpath(str(path)))


def project_id(prefix: str, key: str) -> str:
    return prefix + hashlib.sha1(key.encode("utf-8")).hexdigest()[:10]


def read_registry_projects(now: float | None = None) -> list[dict]:
    """Projects the recorder noted as active in the last ACTIVE_SECONDS."""
    now = time.time() if now is None else now
    data = _read_json(office_home() / "projects.json")
    projects = data.get("projects") if isinstance(data, dict) and isinstance(data.get("projects"), dict) else {}
    found = []
    for key, entry in projects.items():
        if not isinstance(entry, dict):
            continue
        if now - float(entry.get("last", 0) or 0) > ACTIVE_SECONDS:
            continue
        path = Path(key)
        if (path / ".devflow").is_dir():
            found.append({"path": path, "name": entry.get("name") or path.name, "ide": entry.get("ide") or ""})
    return sorted(found, key=lambda e: e["name"].lower())


def read_remotes() -> list[dict]:
    data = _read_json(office_home() / "remotes.json")
    remotes = data.get("remotes") if isinstance(data, dict) else None
    return [r for r in remotes or [] if isinstance(r, dict) and r.get("host") and r.get("token")]


def save_remote(host: str, token: str) -> None:
    remotes = [r for r in read_remotes() if r["host"] != host] + [{"host": host, "token": token}]
    _write_private_json(office_home() / "remotes.json", {"remotes": remotes})


def forget_remote(host: str) -> bool:
    remotes = read_remotes()
    kept = [r for r in remotes if r["host"] != host]
    _write_private_json(office_home() / "remotes.json", {"remotes": kept})
    return len(kept) != len(remotes)


def share_token(new: bool = False) -> str:
    path = office_home() / "share.json"
    data = _read_json(path)
    token = data.get("token") if isinstance(data, dict) else None
    if new or not isinstance(token, str) or len(token) < 16:
        token = secrets.token_urlsafe(18)
        _write_private_json(path, {"token": token})
    return token


def is_lan_client(address: str) -> bool:
    """Loopback or a private (RFC 1918 / link-local / ULA) address."""
    try:
        ip = ipaddress.ip_address(address.split("%")[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_loopback or ip.is_private or ip.is_link_local


def is_loopback_client(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address.split("%")[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def remote_url(host: str) -> str:
    host = host.strip().removeprefix("http://").rstrip("/")
    has_port = host.rsplit("]", 1)[-1].count(":") == 1
    return f"http://{host if has_port else f'{host}:{DEFAULT_PORT}'}{SHARE_PATH}"


class RemoteFeed:
    """Polls another computer's shared office over the local network."""

    def __init__(self, host: str, token: str):
        self.host, self.token = host, token
        self.url = remote_url(host)
        # LAN request: never through a corporate proxy from HTTP(S)_PROXY.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.data: dict | None = None
        self.ok = False
        self.error = "bağlanıyor"
        self.digest = ""

    def poll(self) -> None:
        request = urllib.request.Request(self.url, headers={"X-DevFlow-Token": self.token})
        try:
            with self.opener.open(request, timeout=3) as response:
                body = response.read()
            data = json.loads(body.decode("utf-8"))
            if not isinstance(data, dict) or not isinstance(data.get("offices"), list):
                raise ValueError("bad share payload")
            self.data, self.ok, self.error = data, True, ""
            self.digest = hashlib.sha1(body).hexdigest()
        except urllib.error.HTTPError as exc:
            self.ok, self.error = False, "token geçersiz" if exc.code == 401 else f"HTTP {exc.code}"
        except Exception:
            self.ok, self.error = False, "ulaşılamıyor"

    def run(self, stop: threading.Event) -> None:
        while not stop.is_set():
            self.poll()
            stop.wait(REMOTE_POLL_SECONDS)

    def fetch(self, kind: str, office_id: str) -> dict:
        """Map or history of one shared office, on demand (proxied for the local page)."""
        url = f"{self.url}/{kind}?" + urllib.parse.urlencode({"id": office_id})
        request = urllib.request.Request(url, headers={"X-DevFlow-Token": self.token})
        with self.opener.open(request, timeout=15) as response:
            data = json.loads(response.read().decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("bad share payload")
        return data


def office_summary(snap: dict) -> dict:
    agents = snap.get("agents") or {}
    return {"working": sum(1 for v in agents.values() if isinstance(v, dict) and v.get("working")),
            "attention": snap.get("attention")}


class MultiOffice:
    """All offices shown as tabs: pinned targets, recently active projects, remotes."""

    def __init__(self, pinned: list[Path], use_registry: bool = True, use_remotes: bool = True):
        self.pinned = [Path(p) for p in pinned]
        self.use_registry = use_registry
        self.use_remotes = use_remotes
        self.states: dict[str, OfficeState] = {}
        self.meta: dict[str, dict] = {}
        self.feeds: dict[str, RemoteFeed] = {}
        self.remote_index: dict[str, tuple[str, str]] = {}
        self._feed_stop: threading.Event | None = None
        self.cond = threading.Condition()
        self.version = 0
        self.snapshot: dict = {}
        self._digest = ""
        self.refresh()

    def _local_entries(self) -> list[dict]:
        entries, seen = [], set()
        for path in self.pinned:
            seen.add(norm_key(path))
            entries.append({"path": path, "name": path.name, "ide": ""})
        if self.use_registry:
            for entry in read_registry_projects():
                key = norm_key(entry["path"])
                if key in seen:
                    for e in entries:
                        if norm_key(e["path"]) == key and entry["ide"]:
                            e["ide"] = entry["ide"]
                    continue
                seen.add(key)
                entries.append(entry)
        return entries

    def _sync_feeds(self) -> None:
        if not self.use_remotes:
            return
        wanted = {r["host"]: r["token"] for r in read_remotes()}
        for host in list(self.feeds):
            if host not in wanted or self.feeds[host].token != wanted[host]:
                self.feeds.pop(host)
        for host, token in wanted.items():
            if host not in self.feeds:
                feed = RemoteFeed(host, token)
                self.feeds[host] = feed
                if self._feed_stop is not None:
                    threading.Thread(target=feed.run, args=(self._feed_stop,), daemon=True).start()

    def local_offices(self) -> list[dict]:
        return [dict(self.meta[i], id=i, snapshot=self.states[i].snapshot) for i in self.meta if i in self.states]

    def refresh(self) -> bool:
        entries = self._local_entries()
        live = set()
        for entry in entries:
            oid = project_id("p-", norm_key(entry["path"]))
            live.add(oid)
            if oid not in self.states:
                self.states[oid] = OfficeState(entry["path"])
            else:
                self.states[oid].refresh()
            self.meta[oid] = {"name": entry["name"], "ide": entry["ide"], "host": "", "remote": False}
        for oid in list(self.states):
            if oid not in live:
                self.states.pop(oid)
                self.meta.pop(oid, None)
        self._sync_feeds()

        projects, offices, parts, remote_index = [], {}, [], {}
        for oid in [i for i in self.meta if i in self.states]:
            snap = self.states[oid].snapshot
            offices[oid] = snap
            projects.append(dict(self.meta[oid], id=oid, reachable=True, error="", **office_summary(snap)))
            parts.append((oid, snap.get("version")))
        for host, feed in self.feeds.items():
            remote_offices = (feed.data or {}).get("offices") or []
            label = (feed.data or {}).get("host") or host
            if not remote_offices:
                rid = project_id("r-", host)
                projects.append({"id": rid, "name": host, "ide": "", "host": label, "remote": True,
                                 "reachable": feed.ok, "error": feed.error or "aktif proje yok",
                                 "working": 0, "attention": None})
            for office in remote_offices:
                if not isinstance(office, dict) or not isinstance(office.get("snapshot"), dict):
                    continue
                rid = project_id("r-", f"{host}|{office.get('id')}")
                remote_index[rid] = (host, str(office.get("id") or ""))
                snap = office["snapshot"]
                offices[rid] = snap
                summary = office_summary(snap) if feed.ok else {"working": 0, "attention": None}
                projects.append({"id": rid, "name": str(office.get("name") or "?")[:64],
                                 "ide": str(office.get("ide") or "")[:16], "host": str(label)[:64],
                                 "remote": True, "reachable": feed.ok, "error": feed.error, **summary})
            parts.append((host, feed.ok, feed.error, feed.digest))
        self.remote_index = remote_index
        digest = hashlib.sha1(json.dumps([parts, projects], sort_keys=True, default=str).encode()).hexdigest()
        if digest == self._digest:
            return False
        with self.cond:
            self._digest = digest
            self.version += 1
            self.snapshot = {"version": self.version, "projects": projects, "offices": offices}
            self.cond.notify_all()
        return True

    def resolve(self, office_id: str):
        """("local", OfficeState) | ("remote", RemoteFeed, remote office id) | None."""
        if office_id in self.states:
            return ("local", self.states[office_id])
        if office_id in self.remote_index:
            host, rid = self.remote_index[office_id]
            feed = self.feeds.get(host)
            if feed is not None:
                return ("remote", feed, rid)
        return None

    def share_payload(self) -> dict:
        return {"host": socket.gethostname().split(".")[0][:64],
                "offices": [{"id": o["id"], "name": o["name"], "ide": o["ide"], "snapshot": o["snapshot"]}
                            for o in self.local_offices()]}

    def watch(self, stop: threading.Event) -> None:
        self._feed_stop = stop
        for feed in self.feeds.values():
            threading.Thread(target=feed.run, args=(stop,), daemon=True).start()
        while not stop.is_set():
            try:
                self.refresh()
            except Exception as exc:  # keep serving the last good snapshot
                print(f"devflow-office: okuma hatası: {exc}", file=sys.stderr)
            stop.wait(POLL_SECONDS)


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------


class OfficeServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, handler, mode: str = "foreground", hub_token: str = ""):
        super().__init__(address, handler)
        self.mode = mode
        self.hub_token = hub_token
        self.started = time.time()
        self.clients = 0
        self.last_client = time.time()
        self.client_lock = threading.Lock()

    def server_bind(self):
        # HTTPServer.server_bind calls socket.getfqdn(host): a reverse DNS lookup that can
        # take many seconds on macOS. The hub only ever needs the address it bound.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name, self.server_port = str(host), port

    def client_delta(self, delta: int) -> None:
        with self.client_lock:
            self.clients = max(0, self.clients + delta)
            self.last_client = time.time()

    def handle_error(self, request, client_address):
        # A browser that reloads or closes mid-response is not an error worth a traceback.
        if isinstance(sys.exc_info()[1], ConnectionError):
            return
        super().handle_error(request, client_address)


_map_data = None


def map_data():
    """devflow_map_data.py, loaded on first map request (it pulls in the arch scanner)."""
    global _map_data
    if _map_data is None:
        spec = importlib.util.spec_from_file_location("devflow_map_data_for_office", SCRIPTS_DIR / "devflow_map_data.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _map_data = mod
    return _map_data


_MAP_CACHE = None


def map_cache():
    global _MAP_CACHE
    if _MAP_CACHE is None:
        _MAP_CACHE = map_data().MapCache()
    return _MAP_CACHE


def ui_file(name: str) -> Path | None:
    """Only plain file names inside office_ui/ with a known type are served."""
    if not re.fullmatch(r"[a-z0-9_-]+\.(html|js|css|svg)", name):
        return None
    path = UI_DIR / name
    return path if path.is_file() else None


def make_handler(office: MultiOffice, token: str | None = None):
    class Handler(BaseHTTPRequestHandler):
        server_version = "DevFlowOffice/3"

        def log_message(self, *args):  # quiet
            pass

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            try:
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(body)
            except ConnectionError:
                pass

        def _json(self, data: dict, code: int = 200) -> None:
            self._send(code, json.dumps(data, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _token_ok(self) -> bool:
            given = self.headers.get("X-DevFlow-Token", "")
            return bool(token) and hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8"))

        def _host_ok(self) -> bool:
            # DNS rebinding: a page on another name must not read the local API.
            host = (self.headers.get("Host") or "").strip().lower()
            if not host:
                return True
            name = host.rsplit(":", 1)[0] if not host.endswith("]") else host
            return name in ("127.0.0.1", "localhost", "[::1]")

        def _query(self) -> dict:
            query = urllib.parse.urlparse(self.path).query
            return {k: v[-1] for k, v in urllib.parse.parse_qs(query).items()}

        def do_GET(self):  # noqa: N802
            path = urllib.parse.urlparse(self.path).path
            client = self.client_address[0]
            if path == SHARE_PATH or path.startswith(SHARE_PATH + "/"):
                return self._share(path, client)
            if not is_loopback_client(client) or not self._host_ok():
                # Shared mode exposes the read-only share endpoints only.
                return self._send(403, b"forbidden", "text/plain")
            if path in ("/", "/index.html"):
                index = ui_file("index.html")
                if index is None:
                    return self._send(500, b"office_ui/index.html missing", "text/plain")
                self._send(200, index.read_bytes(), UI_TYPES[".html"])
            elif path.startswith("/ui/"):
                found = ui_file(path[4:])
                if found is None:
                    return self._send(404, b"not found", "text/plain")
                self._send(200, found.read_bytes(), UI_TYPES[found.suffix])
            elif path == "/api/health":
                srv = self.server
                self._json({"app": APP_ID, "version": CODE_VERSION, "pid": os.getpid(),
                            "mode": getattr(srv, "mode", "foreground"), "clients": getattr(srv, "clients", 0),
                            "started": getattr(srv, "started", 0), "projects": len(office.snapshot.get("projects", []))})
            elif path == "/api/snapshot":
                with office.cond:
                    snap = office.snapshot
                self._json(snap)
            elif path == "/api/stream":
                self._stream()
            elif path == "/api/history":
                self._project_data("history")
            elif path == "/api/map":
                self._project_data("map")
            else:
                self._send(404, b"not found", "text/plain")

        def do_POST(self):  # noqa: N802
            path = urllib.parse.urlparse(self.path).path
            if not is_loopback_client(self.client_address[0]) or not self._host_ok():
                return self._send(403, b"forbidden", "text/plain")
            if path == "/api/shutdown":
                hub_token = getattr(self.server, "hub_token", "")
                given = self.headers.get("X-DevFlow-Hub-Token", "")
                if not hub_token or not hmac.compare_digest(given.encode("utf-8"), hub_token.encode("utf-8")):
                    return self._send(403, b"forbidden", "text/plain")
                self._json({"ok": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return None
            if path == "/api/map/build":
                # A cross-site form cannot set this header; only the hub page does.
                if self.headers.get("X-DevFlow-Hub") != "1":
                    return self._send(403, b"forbidden", "text/plain")
                found = office.resolve(self._query().get("project", ""))
                if not found or found[0] != "local":
                    return self._json({"ok": False, "error": "yalnızca bu bilgisayardaki projeler"}, 400)
                state = found[1]
                try:
                    root = map_data().map_root_for(state.target)
                    result = map_data().code_map().start_background_build(root)
                except Exception as exc:
                    return self._json({"ok": False, "error": str(exc)[:200]}, 500)
                return self._json({"ok": result in ("started", "building", "current"), "result": result})
            return self._send(404, b"not found", "text/plain")

        def _project_data(self, kind: str) -> None:
            found = office.resolve(self._query().get("project", ""))
            if not found:
                return self._json({"error": "proje bulunamadı"}, 404)
            try:
                if found[0] == "remote":
                    data = found[1].fetch(kind, found[2])
                elif kind == "history":
                    data = found[1].history()
                else:
                    data = map_cache().get(found[1].target)
            except Exception as exc:
                return self._json({"error": f"{kind} okunamadı: {exc}"[:240]}, 502)
            self._json(data)

        def _share(self, path: str, client: str) -> None:
            if not token or not is_lan_client(client):
                return self._send(403, b"forbidden", "text/plain")
            if not self._token_ok():
                return self._send(401, b"token required", "text/plain")
            if path == SHARE_PATH:
                return self._json(office.share_payload())
            kind = path[len(SHARE_PATH) + 1:]
            state = office.states.get(self._query().get("id", ""))
            if kind not in ("history", "map") or state is None:
                return self._send(404, b"not found", "text/plain")
            try:
                self._json(state.history() if kind == "history" else map_cache().get(state.target))
            except Exception as exc:
                self._json({"error": str(exc)[:200]}, 500)

        def _stream(self) -> None:
            srv = self.server
            counted = hasattr(srv, "client_delta")
            if counted:
                srv.client_delta(+1)
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                seen = -1
                while True:
                    with office.cond:
                        if office.version == seen:
                            office.cond.wait(timeout=10)
                        version, snap = office.version, office.snapshot
                    if version != seen:
                        seen = version
                        payload = json.dumps(snap, ensure_ascii=False)
                        self.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
                    else:
                        self.wfile.write(b"event: ping\ndata: {}\n\n")
                    self.wfile.flush()
            except (ConnectionError, OSError):
                return
            finally:
                if counted:
                    srv.client_delta(-1)

    return Handler


# ---------------------------------------------------------------------------
# hub: one background server for every project, started by claude-devflow
# ---------------------------------------------------------------------------

DEFAULT_IDLE_HOURS = 6.0
START_TIMEOUT = 15.0
DEMO_PORT = 4747
OPEN_DEBOUNCE_SECONDS = 30


def code_version() -> str:
    """Changes whenever the server or the page changes, so `ensure` can replace an old hub."""
    digest = hashlib.sha1()
    files = [Path(__file__).resolve(), SCRIPTS_DIR / "devflow_map_data.py", SCRIPTS_DIR / "devflow_code_map.py",
             SCRIPTS_DIR / "devflow_arch_scan.py"]
    if UI_DIR.is_dir():
        files += sorted(UI_DIR.iterdir())
    for path in files:
        try:
            digest.update(path.name.encode("utf-8") + path.read_bytes())
        except OSError:
            continue
    return digest.hexdigest()[:12]


CODE_VERSION = code_version()


def hub_port(value=None) -> int:
    if value:
        return int(value)
    env = os.environ.get("DEVFLOW_OFFICE_PORT", "")
    return int(env) if env.isdigit() else DEFAULT_PORT


def hub_url(port: int) -> str:
    return f"http://127.0.0.1:{port}/"


def _local_opener():
    # 127.0.0.1 must never go through a corporate proxy from HTTP(S)_PROXY.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def probe(port: int, timeout: float = 0.8) -> dict | None:
    """Our hub's /api/health, {"foreign": True} when another program holds the port, or None."""
    # TCP first: a listener that never answers HTTP (or a full accept queue) is still "taken".
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            pass
    except OSError:
        return None
    try:
        with _local_opener().open(f"http://127.0.0.1:{port}/api/health", timeout=max(timeout, 1.0)) as response:
            data = json.loads(response.read().decode("utf-8"))
        if isinstance(data, dict) and data.get("app") == APP_ID:
            return data
        return {"foreign": True}
    except urllib.error.HTTPError as exc:
        # An office from before the hub (no /api/health) still says who it is.
        if (exc.headers.get("Server") or "").startswith("DevFlowOffice/"):
            return {"app": APP_ID, "version": "eski", "mode": "foreground", "clients": 0}
        return {"foreign": True}
    except (urllib.error.URLError, OSError, ValueError):
        return {"foreign": True}


def read_hub_file() -> dict:
    data = _read_json(office_home() / "hub.json")
    return data if isinstance(data, dict) else {}


def write_hub_file(port: int, mode: str, hub_token: str) -> None:
    _write_private_json(office_home() / "hub.json", {"pid": os.getpid(), "port": port, "mode": mode,
                                                     "version": CODE_VERSION, "token": hub_token,
                                                     "started": round(time.time(), 1)})


def clear_hub_file() -> None:
    path = office_home() / "hub.json"
    if read_hub_file().get("pid") == os.getpid():
        try:
            path.unlink()
        except OSError:
            pass


def request_shutdown(port: int, wait: float = 4.0) -> bool:
    hub_token = read_hub_file().get("token") or ""
    if not hub_token:
        return False
    request = urllib.request.Request(f"http://127.0.0.1:{port}/api/shutdown", data=b"{}", method="POST",
                                     headers={"X-DevFlow-Hub-Token": hub_token})
    try:
        _local_opener().open(request, timeout=2).read()
    except (urllib.error.URLError, OSError):
        return False
    deadline = time.time() + wait
    while time.time() < deadline:
        if probe(port, timeout=0.3) is None:
            return True
        time.sleep(0.1)
    return False


def _detached_kwargs() -> dict:
    kwargs = {"stdin": subprocess.DEVNULL, "cwd": str(Path.home())}
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED | NEW_GROUP | NO_WINDOW
    else:
        kwargs["start_new_session"] = True
    return kwargs


def spawn_hub(port: int) -> None:
    home = office_home()
    home.mkdir(parents=True, exist_ok=True)
    with open(home / "hub.log", "a", encoding="utf-8") as log:
        subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--background", "--port", str(port)],
                         stdout=log, stderr=subprocess.STDOUT, **_detached_kwargs())


def app_browser() -> str | None:
    """A Chromium browser that supports --app (a window without the address bar)."""
    override = os.environ.get("DEVFLOW_OFFICE_BROWSER")
    if override:
        return override if Path(override).is_file() else shutil.which(override)
    candidates: list[str] = []
    if sys.platform == "darwin":
        for base in ("/Applications", str(Path.home() / "Applications")):
            candidates += [f"{base}/Google Chrome.app/Contents/MacOS/Google Chrome",
                           f"{base}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                           f"{base}/Brave Browser.app/Contents/MacOS/Brave Browser",
                           f"{base}/Chromium.app/Contents/MacOS/Chromium"]
    elif os.name == "nt":
        pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
        pf = os.environ.get("ProgramFiles", r"C:\Program Files")
        local = os.environ.get("LOCALAPPDATA", "")
        candidates += [rf"{pf86}\Microsoft\Edge\Application\msedge.exe", rf"{pf}\Microsoft\Edge\Application\msedge.exe",
                       rf"{pf}\Google\Chrome\Application\chrome.exe", rf"{pf86}\Google\Chrome\Application\chrome.exe"]
        if local:
            candidates.append(rf"{local}\Google\Chrome\Application\chrome.exe")
    else:
        for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge",
                     "brave-browser"):
            found = shutil.which(name)
            if found:
                candidates.append(found)
    return next((c for c in candidates if Path(c).is_file()), None)


def open_window(url: str) -> str:
    """Open the hub as an app window (Edge/Chrome --app) or, failing that, a browser tab."""
    _write_private_json(office_home() / "opened.json", {"at": time.time()})
    browser = app_browser() if os.environ.get("DEVFLOW_OFFICE_WINDOW", "app") != "tab" else None
    if browser:
        try:
            subprocess.Popen([browser, f"--app={url}", "--window-size=1480,920"], stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, **_detached_kwargs())
            return "app"
        except OSError:
            pass
    webbrowser.open(url)
    return "tab"


def opened_recently() -> bool:
    data = _read_json(office_home() / "opened.json")
    return isinstance(data, dict) and time.time() - float(data.get("at", 0) or 0) < OPEN_DEBOUNCE_SECONDS


def _note_project(target: Path) -> None:
    """Make the project a tab right away, before its first telemetry event."""
    if not (target / ".devflow").is_dir():
        return
    spec = importlib.util.spec_from_file_location("devflow_office_recorder_for_hub",
                                                  SCRIPTS_DIR / "devflow_office_recorder.py")
    recorder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(recorder)
    recorder.note_project(target)


def ensure(target: Path, port: int, open_view: bool = True) -> int:
    """Make sure one hub runs (start or replace it in the background), then show it.

    Never fails the caller: claude-devflow must start Claude even if the hub cannot.
    """
    if os.environ.get("DEVFLOW_OFFICE", "1") == "0":
        return 0
    try:
        _note_project(target)
    except Exception as exc:
        print(f"devflow-office: proje kaydedilemedi: {exc}", file=sys.stderr)
    if os.environ.get("DEVFLOW_MAP_AUTO", "1") != "0" and (target / ".devflow").is_dir():
        try:
            md = map_data()
            md.code_map().start_background_build(md.map_root_for(target))
        except Exception as exc:
            print(f"devflow-office: kod haritası başlatılamadı: {exc}", file=sys.stderr)

    health = probe(port)
    if health and health.get("foreign"):
        print(f"devflow-office: {port} portu başka bir programda; ofis açılmadı "
              "(DEVFLOW_OFFICE_PORT ile başka port seçin).", file=sys.stderr)
        return 0
    if health and health.get("version") != CODE_VERSION:
        if health.get("mode") == "background" and request_shutdown(port):
            health = None
        else:
            print("devflow-office: açık ofis eski sürüm; yenisi için o pencereyi kapatıp "
                  "`claude-devflow office` ile yeniden açın.", file=sys.stderr)
    started = False
    if health is None:
        spawn_hub(port)
        # Slow or busy machines (and CI runners) can take seconds to start Python.
        deadline = time.time() + START_TIMEOUT
        while time.time() < deadline and health is None:
            time.sleep(0.15)
            health = probe(port, timeout=0.5)
            health = None if health and health.get("foreign") else health
        if health is None:
            log = office_home() / "hub.log"
            try:
                tail = log.read_text(encoding="utf-8", errors="replace").strip().splitlines()[-5:]
            except OSError:
                tail = []
            print(f"devflow-office: ofis başlatılamadı; ayrıntı: {log}", file=sys.stderr)
            for line in tail:
                print(f"  {line}", file=sys.stderr)
            return 0
        started = True
    url = hub_url(port)
    if (open_view and os.environ.get("DEVFLOW_OFFICE_OPEN", "1") != "0"
            and not health.get("clients") and not opened_recently()):
        how = open_window(url)
        print(f"DevFlow Ofis: {url} ({'uygulama penceresi' if how == 'app' else 'tarayıcı'})", file=sys.stderr)
    elif started:
        print(f"DevFlow Ofis arka planda: {url}", file=sys.stderr)
    return 0


def idle_watch(server: OfficeServer, stop: threading.Event, idle_seconds: float) -> None:
    """Background hub: exit when no window is open and no project moved for a long time."""
    while not stop.wait(60):
        if server.clients:
            continue
        last_project = max([float(e.get("last", 0) or 0) for e in
                            ((_read_json(office_home() / "projects.json") or {}).get("projects") or {}).values()
                            if isinstance(e, dict)] or [0.0])
        if time.time() - max(server.last_client, last_project, server.started) > idle_seconds:
            print("devflow-office: uzun süre hareket yok, hub kapanıyor.", file=sys.stderr)
            server.shutdown()
            return


# ---------------------------------------------------------------------------
# demo
# ---------------------------------------------------------------------------

DEMO_TASKS = [
    ("001", "Delivery Planning", "planning", "delivery-lead"),
    ("002", "Acceptance Criteria Review", "planning", "product-analyst"),
    ("004", "Contract Definition", "contract_definition", "contract-broker"),
    ("005", "Backend Implementation", "implementation", "backend-engineer"),
    ("006", "Frontend Implementation", "implementation", "frontend-engineer"),
    ("007", "QA Test Suite", "qa", "qa-automation"),
    ("008", "Security Review", "security_review", "security-red-team"),
    ("010", "Documentation", "documentation", "docs-writer"),
    ("009", "Integration and Release Scorecard", "release", "integration-release"),
]

# (seconds, action, args...) — the same flow the sample video showed.
DEMO_SCRIPT = [
    (1.0, "task", "001", "in_progress"), (1.2, "delegate", "delivery-lead"), (1.6, "start", "delivery-lead"),
    (2.6, "skill", "delivery-lead", "task-routing"), (4.0, "tool", "delivery-lead", "Read", "docs/product/requirements/REQ-042.md"),
    (6.0, "stop", "delivery-lead"), (6.3, "task", "001", "completed"),
    (7.0, "task", "002", "in_progress"), (7.2, "delegate", "product-analyst"), (7.6, "start", "product-analyst"),
    (8.4, "skill", "product-analyst", "requirement-grilling"), (10.0, "tool", "product-analyst", "Write", "docs/product/acceptance-criteria/AC-042.md"),
    (12.0, "stop", "product-analyst"), (12.3, "task", "002", "completed"),
    (13.0, "task", "004", "in_progress"), (13.2, "delegate", "contract-broker"), (13.6, "start", "contract-broker"),
    (14.4, "skill", "contract-broker", "api-contract-design"), (16.0, "tool", "contract-broker", "Write", "docs/contracts/openapi/profile.yaml"),
    (17.6, "stop", "contract-broker"), (17.8, "task", "004", "completed"), (18.0, "gate", "contract_approved"),
    (18.6, "task", "005", "in_progress"), (18.6, "task", "006", "in_progress"),
    (18.8, "delegate", "backend-engineer"), (19.0, "start", "backend-engineer"),
    (19.2, "delegate", "frontend-engineer"), (19.4, "start", "frontend-engineer"),
    (20.0, "skill", "backend-engineer", "tdd-vertical-slice"), (20.4, "skill", "frontend-engineer", "tdd-vertical-slice"),
    (22.0, "tool", "backend-engineer", "Write", "src/Api/Profile/ProfileController.cs"),
    (22.6, "tool", "frontend-engineer", "Write", "web/app/profile/page.tsx"),
    (24.0, "deny", "frontend-engineer", "enforce-role-boundaries", "src/Api/Profile/ProfileDto.cs",
     "Ownership-manifest protection: path is outside frontend-engineer's write paths"),
    (25.0, "attention", "permission", "Bash"), (28.6, "resume"),
    (25.4, "tool", "backend-engineer", "Bash", ""), (26.4, "tool", "frontend-engineer", "Edit", "web/app/profile/ProfileForm.tsx"),
    (28.0, "stop", "backend-engineer"), (28.2, "task", "005", "completed"),
    (29.0, "stop", "frontend-engineer"), (29.2, "task", "006", "completed"), (29.4, "gate", "tests_passing"),
    (30.0, "task", "007", "in_progress"), (30.2, "delegate", "qa-automation"), (30.6, "start", "qa-automation"),
    (31.4, "skill", "qa-automation", "qa-acceptance-verification"), (32.6, "tool", "qa-automation", "Bash", ""),
    (34.6, "stop", "qa-automation"), (34.8, "task", "007", "completed"), (35.0, "gate", "qa_sign_off"),
    (35.6, "task", "008", "in_progress"), (35.8, "delegate", "security-red-team"), (36.2, "start", "security-red-team"),
    (37.0, "skill", "security-red-team", "adversarial-security-review"), (38.4, "tool", "security-red-team", "Grep", ""),
    (40.0, "stop", "security-red-team"), (40.2, "task", "008", "completed"), (40.4, "gate", "security_review_complete"),
    (41.0, "task", "010", "in_progress"), (41.2, "delegate", "docs-writer"), (41.6, "start", "docs-writer"),
    (42.4, "skill", "docs-writer", "documentation-sync"), (43.6, "tool", "docs-writer", "Edit", "README.md"),
    (45.0, "stop", "docs-writer"), (45.2, "task", "010", "completed"),
    (46.0, "task", "009", "in_progress"), (46.2, "delegate", "integration-release"), (46.6, "start", "integration-release"),
    (47.4, "skill", "integration-release", "release-scorecard"), (48.6, "tool", "integration-release", "Write", ".devflow/reports/RUN-042-scorecard.md"),
    (50.6, "stop", "integration-release"), (50.8, "task", "009", "awaiting_human_approval"),
    (51.0, "attention", "turn_end", ""), (54.8, "resume"),
    (55.0, "gate", "human_approval"), (55.2, "task", "009", "verified"),
]
DEMO_LOOP_SECONDS = 64.0


class Demo:
    def __init__(self, name: str = "ornek-proje", offset: float = 0.0):
        self.root = Path(tempfile.mkdtemp(prefix="devflow-office-demo-"))
        self.target = self.root / name
        self.offset = offset
        self.devflow = self.target / ".devflow"
        self._keys: dict[str, str] = {}

    def _now(self) -> str:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-4] + "Z"

    def reset(self) -> None:
        shutil.rmtree(self.devflow, ignore_errors=True)
        (self.devflow / "runs").mkdir(parents=True)
        (self.devflow / "office").mkdir()
        (self.devflow / "project.json").write_text(json.dumps({"current_run_id": "RUN-042"}), encoding="utf-8")
        self.run = {
            "run_id": "RUN-042", "req_id": "REQ-042", "objective": "REQ-042: Kullanıcı profil sayfası",
            "status": "in_progress", "created_at": self._now(),
            "tasks": [{"id": f"RUN-042-TASK-{s}", "title": t, "task_type": tt, "assigned_role": r, "status": "planned"}
                      for s, t, tt, r in DEMO_TASKS],
            "approval_gates": {g: False for g in ("contract_approved", "tests_passing", "security_review_complete",
                                                  "qa_sign_off", "human_approval")},
        }
        self._write_run()

    def _write_run(self) -> None:
        path = self.devflow / "runs" / "RUN-042.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.run, ensure_ascii=False), encoding="utf-8")
        tmp.replace(path)

    def _event(self, **fields) -> None:
        with (self.devflow / "office" / "events.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(dict(ts=self._now(), **fields), ensure_ascii=False) + "\n")

    def _key(self, agent: str, new: bool = False) -> str:
        if new or agent not in self._keys:
            self._keys[agent] = hashlib.sha256(f"{agent}{time.time()}".encode()).hexdigest()[:10]
        return self._keys[agent]

    def apply(self, step: tuple) -> None:
        action, args = step[1], step[2:]
        if action == "task":
            for task in self.run["tasks"]:
                if task["id"].endswith(args[0]):
                    task["status"] = args[1]
            self._write_run()
        elif action == "gate":
            self.run["approval_gates"][args[0]] = True
            if args[0] == "human_approval":
                self.run["status"] = "completed"
            self._write_run()
        elif action == "delegate":
            self._event(kind="delegate", subagent=args[0])
        elif action == "start":
            self._event(kind="agent_start", agent=args[0], agent_key=self._key(args[0], new=True))
        elif action == "stop":
            self._event(kind="agent_stop", agent=args[0], agent_key=self._key(args[0]))
        elif action == "skill":
            self._event(kind="skill", agent=args[0], agent_key=self._key(args[0]), skill=args[1])
        elif action == "tool":
            fields = dict(kind="tool", agent=args[0], agent_key=self._key(args[0]), tool=args[1])
            if args[2]:
                fields["path"] = args[2]
            self._event(**fields)
        elif action == "attention":
            fields = dict(kind="attention", reason=args[0])
            if args[1]:
                fields["tool"] = args[1]
            self._event(**fields)
        elif action == "resume":
            self._event(kind="resume")
        elif action == "deny":
            self._event(kind="deny", agent=args[0], agent_key=self._key(args[0]), hook=args[1],
                        tool="Write", path=args[2], reason=args[3])

    def run_forever(self, stop: threading.Event) -> None:
        if stop.wait(self.offset):
            return
        while not stop.is_set():
            self.reset()
            start = time.time()
            for step in DEMO_SCRIPT:
                if stop.wait(max(0.0, start + step[0] - time.time())):
                    return
                self.apply(step)
            stop.wait(max(0.0, start + DEMO_LOOP_SECONDS - time.time()))

    def cleanup(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def lan_addresses() -> list[str]:
    found = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe_socket:
            probe_socket.connect(("192.0.2.1", 9))  # no packet is sent; picks the LAN interface
            found.add(probe_socket.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in found if is_lan_client(a) and not a.startswith("127."))


def hub_command(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="devflow_office.py " + argv[0])
    parser.add_argument("--target", default=".")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--no-open", action="store_true")
    args = parser.parse_args(argv[1:])
    port = hub_port(args.port)
    if argv[0] == "ensure":
        return ensure(Path(args.target).resolve(), port, open_view=not args.no_open)
    health = probe(port)
    if argv[0] == "doctor":
        if health and health.get("foreign"):
            print(f"  [uyarı]  ofis     {port} portu başka bir programda (DEVFLOW_OFFICE_PORT)")
        elif health:
            print(f"  [ok]     ofis     {hub_url(port)} ({health.get('mode')}, sürüm {health.get('version')}"
                  f"{'' if health.get('version') == CODE_VERSION else ', eski — claude-devflow yeniler'})")
        else:
            print("  [kapalı] ofis     claude-devflow ile arka planda açılır")
        browser = app_browser()
        print(f"  [ok]     pencere {browser}" if browser else
              "  [uyarı]  pencere Chrome/Edge bulunamadı; ofis normal tarayıcı sekmesinde açılır")
        return 0
    if argv[0] == "stop":
        if not health or health.get("foreign"):
            print("Açık bir DevFlow ofisi yok.")
            return 0
        if request_shutdown(port):
            print("DevFlow ofisi kapatıldı.")
            return 0
        print("devflow-office: ofis kapatılamadı (önde çalışıyorsa o terminalde Ctrl+C).", file=sys.stderr)
        return 1
    if not health or health.get("foreign"):
        print("Açık bir DevFlow ofisi yok; `claude-devflow` veya `claude-devflow office` ile açın.", file=sys.stderr)
        return 1
    open_window(hub_url(port))
    return 0


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] and argv[0] in ("ensure", "stop", "open", "doctor"):
        return hub_command(argv)
    parser = argparse.ArgumentParser(description="DevFlow Ofis — canlı ofis görünümü")
    parser.add_argument("--target", default=None, help="Her zaman gösterilecek proje (varsayılan: bulunulan klasör)")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--demo", action="store_true", help="Örnek iki ofisi canlı oynat")
    parser.add_argument("--no-open", action="store_true", help="Pencere açma")
    parser.add_argument("--share", action="store_true",
                        help="Bu bilgisayarın ofislerini yerel ağda salt okunur, token'la paylaş")
    parser.add_argument("--new-token", action="store_true", help="--share için yeni token üret (eskisi geçersiz)")
    parser.add_argument("--remote", metavar="HOST[:PORT]", help="Paylaşılan bir ofisi uzak sekme olarak ekle")
    parser.add_argument("--token", help="--remote için paylaşan bilgisayarın token'ı")
    parser.add_argument("--forget-remote", metavar="HOST", help="Kayıtlı uzak ofisi kaldır ve çık")
    parser.add_argument("--background", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    # The demo gets its own port so it never collides with the real hub.
    port = args.port or (DEMO_PORT if args.demo else hub_port())

    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("devflow-office: --host yalnızca yerel adres olabilir; ağa açmak için --share kullanın.", file=sys.stderr)
        return 2
    if args.forget_remote:
        removed = forget_remote(args.forget_remote)
        print(f"Uzak ofis {'kaldırıldı' if removed else 'kayıtlı değildi'}: {args.forget_remote}")
        return 0
    if args.remote:
        if not args.token:
            print("devflow-office: --remote için --token gerekli (paylaşan bilgisayarda --share çıktısında).",
                  file=sys.stderr)
            return 2
        save_remote(args.remote, args.token)
        print(f"Uzak ofis kaydedildi: {args.remote}. Bundan sonra her açılışta sekme olarak gelir.")

    target = Path(args.target or ".").resolve()
    if not args.demo and not args.background:
        health = probe(port)
        if health and not health.get("foreign"):
            if args.share and health.get("mode") == "background":
                # Restart in the foreground with sharing on; claude-devflow will reuse it.
                request_shutdown(port)
            elif args.share:
                print("devflow-office: ofis zaten önde açık; paylaşım için onu kapatıp --share ile açın.",
                      file=sys.stderr)
                return 1
            else:
                try:
                    _note_project(target)
                except Exception:
                    pass
                if not args.no_open:
                    open_window(hub_url(port))
                print(f"DevFlow Ofis zaten açık: {hub_url(port)}")
                return 0

    if args.background:
        print(f"{datetime.now().isoformat(timespec='seconds')} hub başlıyor (pid {os.getpid()}, port {port})", flush=True)
    stop = threading.Event()
    demos: list[Demo] = []
    if args.demo:
        demos = [Demo("ornek-proje"), Demo("ikinci-proje", offset=24.0)]
        for demo in demos:
            demo.reset()
            threading.Thread(target=demo.run_forever, args=(stop,), daemon=True).start()
        office = MultiOffice([d.target for d in demos], use_registry=False)
    elif args.background:
        office = MultiOffice([])
    else:
        # claude-devflow always passes --target $PWD; pin it only when it is a DevFlow project.
        pinned = [target] if (target / ".devflow").is_dir() else []
        office = MultiOffice(pinned)
        if not office.snapshot.get("projects"):
            print(f"Uyarı: aktif DevFlow projesi bulunamadı ({target}). claude-devflow ile bir oturum "
                  "başlatınca ofis kendiliğinden gelir.", file=sys.stderr)
            office = MultiOffice([target])

    token = share_token(new=args.new_token) if args.share else None
    bind = "0.0.0.0" if args.share else args.host
    mode = "background" if args.background else ("demo" if args.demo else "foreground")
    hub_token = secrets.token_urlsafe(18)
    threading.Thread(target=office.watch, args=(stop,), daemon=True).start()
    try:
        server = OfficeServer((bind, port), make_handler(office, token), mode=mode, hub_token=hub_token)
    except OSError as exc:
        print(f"devflow-office: {bind}:{port} açılamadı ({exc}). --port ile başka port deneyin.",
              file=sys.stderr)
        return 1
    if not args.demo:
        write_hub_file(port, mode, hub_token)
    url = hub_url(port)
    if args.background:
        idle = float(os.environ.get("DEVFLOW_OFFICE_IDLE_HOURS", DEFAULT_IDLE_HOURS) or DEFAULT_IDLE_HOURS) * 3600
        threading.Thread(target=idle_watch, args=(server, stop, idle), daemon=True).start()
        print(f"{datetime.now().isoformat(timespec='seconds')} DevFlow Ofis hub {url} (pid {os.getpid()}, "
              f"sürüm {CODE_VERSION})", flush=True)
    else:
        print(f"DevFlow Ofis: {url}  — durdurmak için Ctrl+C")
    if token:
        name = socket.gethostname().split(".")[0]
        print("Paylaşım açık (salt okunur, yalnızca yerel ağ). İzleyen bilgisayarda şunu çalıştırın:")
        print(f"  claude-devflow office --remote {name}.local --token {token}")
        for address in lan_addresses():
            print(f"  (ad çözülmezse: --remote {address}:{port})")
    if not args.no_open and not args.background:
        threading.Timer(0.6, lambda: open_window(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.server_close()
        if not args.demo:
            clear_hub_file()
        for demo in demos:
            demo.cleanup()
    return 0


if __name__ == "__main__":
    sys.exit(main())
