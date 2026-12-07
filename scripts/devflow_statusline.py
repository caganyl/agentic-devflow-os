#!/usr/bin/env python3
"""
DevFlow durum satırı: Claude Code'un altında tek satır canlı özet.

    devflow_statusline.py settings   # ~/.devflow-office/statusline-settings.json yazar, yolunu basar
    devflow_statusline.py            # Claude Code'un statusLine komutu (JSON stdin'den gelir)

`claude-devflow` bu dosyayı `claude --settings <yol>` ile yükler; kullanıcının
~/.claude/settings.json'una dokunulmaz. Kullanıcının kendi statusLine komutu
varsa (yerel, proje veya kullanıcı ayarı) o da çalıştırılır ve çıktısı DevFlow
satırının altına eklenir. Kapatmak için DEVFLOW_STATUSLINE=0.

Gösterilen: çalışan ajanlar, run görev ilerlemesi, insan onayı / soru bekleme,
son hook engeli, kod haritası durumu ve ofis bağlantısı (tıklanabilir link,
OSC 8 destekleyen terminallerde). Yalnızca .devflow/ altındaki dosyaları okur;
hiçbir şey yazmaz (settings komutu hariç). Hata olursa sessizce boş döner.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
REFRESH_SECONDS = 3
CHAIN_TIMEOUT = 1.5
DENY_SHOW_SECONDS = 5 * 60

SHORT = {"backend-engineer": "backend", "frontend-engineer": "frontend", "database-engineer": "database",
         "ai-data-engineer": "ai-data", "qa-automation": "qa", "security-red-team": "security",
         "solution-architect": "architect", "architecture-analyst": "arch-analyst", "delivery-lead": "lead",
         "product-analyst": "product", "integration-release": "release", "docs-writer": "docs",
         "design-reviewer": "design", "adr-reviewer": "adr", "contract-broker": "contract",
         "evalops-reviewer": "evalops", "governance-operations-author": "governance"}

C = {"dim": "\033[2m", "reset": "\033[0m", "green": "\033[32m", "amber": "\033[33m", "red": "\033[31m",
     "cyan": "\033[36m", "blue": "\033[34m", "bold": "\033[1m"}


def office_home() -> Path:
    return Path(os.environ.get("DEVFLOW_OFFICE_HOME") or (Path.home() / ".devflow-office"))


def _office():
    spec = importlib.util.spec_from_file_location("devflow_office_for_statusline", SCRIPTS / "devflow_office.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def settings_path() -> Path:
    """Write the --settings file pointing Claude Code at this script and return its path."""
    # Forward slashes: on Windows Claude Code runs this through Git Bash (or PowerShell
    # without it). Quote only paths with spaces; a bare path works in both shells.
    def arg(path: Path) -> str:
        text = path.as_posix()
        return f'"{text}"' if any(ch.isspace() for ch in text) else text
    command = f"{arg(Path(sys.executable))} {arg(Path(__file__).resolve())}"
    data = {"statusLine": {"type": "command", "command": command, "padding": 0,
                           "refreshInterval": REFRESH_SECONDS}}
    path = office_home() / "statusline-settings.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=1)
    if not path.is_file() or path.read_text(encoding="utf-8") != text:
        tmp = path.with_name(f"statusline-settings.{os.getpid()}.tmp")
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(path)
    return path


def find_root(data: dict) -> Path | None:
    workspace = data.get("workspace") if isinstance(data.get("workspace"), dict) else {}
    starts = [workspace.get("project_dir"), workspace.get("current_dir"), data.get("cwd"), os.getcwd()]
    for start in starts:
        if not isinstance(start, str) or not start:
            continue
        path = Path(start)
        for candidate in [path, *list(path.parents)[:8]]:
            if (candidate / ".devflow").is_dir():
                return candidate
    return None


def short(name: str) -> str:
    return SHORT.get(name, name)


def map_state(root: Path) -> str:
    """'' (no map), 'kuruluyor', 'hata', 'eski' or 'güncel' without running git."""
    base = next((c for c in [root, *list(root.parents)[:6]] if (c / ".devflow" / "cache" / "code-map").is_dir()), None)
    if base is None:
        return ""
    folder = base / ".devflow" / "cache" / "code-map"
    try:
        status = json.loads((folder / "status.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        status = {}
    if status.get("state") == "building" and time.time() - float(status.get("started", 0) or 0) < 30 * 60:
        return "kuruluyor"
    graph = folder / "graph.json"
    if not graph.is_file():
        return "hata" if status.get("state") == "failed" else ""
    built = graph.stat().st_mtime
    git = base / ".git"
    try:
        head = (git / "HEAD").read_text(encoding="utf-8").strip()
        ref = git / head[5:].strip() if head.startswith("ref:") else git / "HEAD"
        if ref.is_file() and ref.stat().st_mtime > built + 1:
            return "eski"
    except OSError:
        pass
    return "güncel"


def hub_link() -> str:
    try:
        hub = json.loads((office_home() / "hub.json").read_text(encoding="utf-8"))
        port = int(hub.get("port") or 0)
    except (OSError, ValueError, TypeError):
        port = 0
    if port:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.05):
                url = f"http://127.0.0.1:{port}/"
                return f"\033]8;;{url}\033\\{C['blue']}ofis ↗{C['reset']}\033]8;;\033\\"
        except OSError:
            pass
    return f"{C['dim']}ofis kapalı{C['reset']}"


def devflow_line(root: Path) -> str:
    office = _office()
    devflow = root / ".devflow"
    now = time.time()
    events = office.resolve_events(office.read_office_events(devflow))
    agents = office.derive_agents(events, now)
    attention = office.derive_attention(events, now)
    run = office.read_run(devflow)
    sep = f" {C['dim']}│{C['reset']} "
    parts = [f"{C['bold']}DevFlow{C['reset']}"]

    working = [a for a, info in agents.items() if info.get("working") and a != office.MAIN]
    if working:
        names = ", ".join(short(a) for a in working[:3]) + (f" +{len(working) - 3}" if len(working) > 3 else "")
        parts.append(f"{C['green']}● {names}{C['reset']}")
    else:
        parts.append(f"{C['dim']}○ ekip boşta{C['reset']}")

    if run and run.get("tasks"):
        done = sum(1 for t in run["tasks"] if t.get("status") in ("completed", "verified"))
        parts.append(f"{run.get('req_id') or run.get('run_id') or 'run'} {done}/{len(run['tasks'])}")

    waiting_human = bool(run and any(t.get("status") == "awaiting_human_approval" for t in run.get("tasks") or []))
    if attention:
        reason = {"permission": "onay bekliyor", "question": "soru soruyor", "plan": "plan onayı bekliyor",
                  "idle": "yanıt bekliyor", "turn_end": "sıra sende"}.get(attention.get("reason"), "sıra sende")
        parts.append(f"{C['amber']}⏳ {reason}{C['reset']}")
    elif waiting_human:
        parts.append(f"{C['amber']}⏳ insan onayı{C['reset']}")

    denies = [e for e in events if e.get("kind") == "deny" and now - office._parse_ts(e.get("ts")) < DENY_SHOW_SECONDS]
    if denies:
        last = denies[-1]
        parts.append(f"{C['red']}⛔ {last.get('hook', 'hook')}: {short(last.get('agent') or 'ana oturum')}{C['reset']}")

    state = map_state(root)
    if state:
        color = {"güncel": "cyan", "eski": "amber", "hata": "red"}.get(state, "dim")
        parts.append(f"{C[color]}harita {state}{C['reset']}")
    parts.append(hub_link())
    return sep.join(parts)


def user_statusline(project: Path | None) -> str:
    """The statusLine command the user had before DevFlow's --settings replaced it."""
    candidates = []
    if project:
        candidates += [project / ".claude" / "settings.local.json", project / ".claude" / "settings.json"]
    candidates.append(Path.home() / ".claude" / "settings.json")
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        line = data.get("statusLine") if isinstance(data, dict) else None
        command = line.get("command") if isinstance(line, dict) else None
        if isinstance(command, str) and command.strip() and "devflow_statusline.py" not in command:
            return command
    return ""


def run_chained(command: str, raw: bytes) -> str:
    bash = shutil.which("bash")
    argv = [bash, "-c", command] if bash else command
    try:
        result = subprocess.run(argv, input=raw, capture_output=True, timeout=CHAIN_TIMEOUT, shell=not bash)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return result.stdout.decode("utf-8", errors="replace").rstrip("\n")


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["settings"]:
        print(settings_path())
        return 0
    raw = b"" if sys.stdin.isatty() else sys.stdin.buffer.read()
    try:
        data = json.loads(raw.decode("utf-8")) if raw.strip() else {}
    except ValueError:
        data = {}
    data = data if isinstance(data, dict) else {}
    lines = []
    root = find_root(data)
    if root is not None:
        try:
            lines.append(devflow_line(root))
        except Exception:
            pass
    workspace = data.get("workspace") if isinstance(data.get("workspace"), dict) else {}
    project = workspace.get("project_dir") or data.get("cwd")
    chained = user_statusline(Path(project) if isinstance(project, str) and project else root)
    if chained:
        text = run_chained(chained, raw)
        if text:
            lines.append(text)
    out = "\n".join(lines)
    sys.stdout.buffer.write((out + "\n").encode("utf-8") if out else b"")
    return 0


if __name__ == "__main__":
    sys.exit(main())
