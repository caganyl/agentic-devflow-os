"""
Tests for the single-command office hub: code map payload (devflow_map_data.py),
background map build status, hub endpoints (health, ui, map, history, shutdown,
Host check), `ensure`, the app window, the status line and the launcher wiring.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = REPO_ROOT / "scripts"
UI_DIR = SCRIPTS / "office_ui"


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


office = _load("devflow_office_hub_test", "devflow_office.py")
map_data = _load("devflow_map_data_test", "devflow_map_data.py")
code_map = _load("devflow_code_map_hub_test", "devflow_code_map.py")
statusline = _load("devflow_statusline_test", "devflow_statusline.py")

_HOME = tempfile.TemporaryDirectory()
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def setUpModule():
    os.environ["DEVFLOW_OFFICE_HOME"] = _HOME.name


def tearDownModule():
    os.environ.pop("DEVFLOW_OFFICE_HOME", None)
    _HOME.cleanup()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def csproj(*refs: str) -> str:
    items = "".join(f'<ProjectReference Include="..\\{r}\\{r}.csproj" />' for r in refs)
    return f'<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>{items}</ItemGroup></Project>'


def make_dotnet_project(root: Path) -> None:
    """Clean Architecture sample with one Domain -> Infrastructure violation."""
    write(root, "src/Shop.Domain/Shop.Domain.csproj", csproj("Shop.Infrastructure"))
    write(root, "src/Shop.Application/Shop.Application.csproj", csproj("Shop.Domain"))
    write(root, "src/Shop.Infrastructure/Shop.Infrastructure.csproj", csproj("Shop.Application"))
    write(root, "src/Shop.Domain/Product.cs", "class Product {}")
    write(root, "src/Shop.Application/IRepo.cs", "interface IRepo {}")
    write(root, "src/Shop.Infrastructure/Repo.cs", "class Repo {}")
    write(root, "src/Shop.Infrastructure/Clock.cs", "class Clock {}")
    write(root, "web/package.json", '{"dependencies": {"next": "15.0.0", "react": "19.0.0"}}')
    write(root, "web/src/features/a/use.ts", "export const a = 1;")
    write(root, "web/src/features/b/Card.tsx", "export const b = 1;")


def graph() -> dict:
    """A graph.json in Graphify 0.9.93's shape (nodes/links, file nodes, namespaces)."""
    def node(i, label, path, community=0, **extra):
        return dict({"id": i, "label": label, "source_file": path, "community": community,
                     "community_name": "Task", "file_type": "code", "source_location": "L3"}, **extra)
    return {
        "directed": True, "built_at_commit": "abc",
        "nodes": [
            node("f_product", "Product.cs", "src/Shop.Domain/Product.cs"),
            node("product", "Product", "src/Shop.Domain/Product.cs", _callable_class=True),
            node("rename", ".Rename()", "src/Shop.Domain/Product.cs"),
            node("irepo", "IRepo", "src/Shop.Application/IRepo.cs", community=1),
            node("irepo_get", ".Get()", "src/Shop.Application/IRepo.cs", community=1),
            node("repo", "Repo", "src/Shop.Infrastructure/Repo.cs", community=1, _callable_class=True),
            node("repo_get", ".Get()", "src/Shop.Infrastructure/Repo.cs", community=1),
            node("now", ".Now()", "src/Shop.Infrastructure/Clock.cs", community=1),
            node("ns", "Shop.Domain", "src/Shop.Domain/Product.cs", type="namespace",
                 metadata={"kind": "csharp_namespace"}),
            node("guid", "Guid", ""),
            node("use", "useA()", "web/src/features/a/use.ts", community=2),
            node("card", "Card()", "web/src/features/b/Card.tsx", community=2),
        ],
        "links": [
            {"source": "f_product", "target": "product", "relation": "contains", "confidence": "EXTRACTED"},
            {"source": "product", "target": "rename", "relation": "method", "confidence": "EXTRACTED"},
            {"source": "rename", "target": "now", "relation": "calls", "confidence": "EXTRACTED"},
            {"source": "repo", "target": "irepo", "relation": "implements", "confidence": "EXTRACTED"},
            {"source": "irepo_get", "target": "repo_get", "relation": "dispatches_to", "confidence": "INFERRED"},
            {"source": "f_product", "target": "ns", "relation": "contains", "confidence": "EXTRACTED"},
            {"source": "product", "target": "guid", "relation": "references", "confidence": "EXTRACTED"},
            {"source": "card", "target": "use", "relation": "calls", "confidence": "EXTRACTED"},
            {"source": "card", "target": "use", "relation": "calls", "confidence": "EXTRACTED"},
        ],
    }


class MapPayloadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve() / "shop"
        make_dotnet_project(self.root)
        self.layers = map_data.load_layer_rules(self.root)
        self.payload = map_data.build_payload(graph(), self.layers)

    def tearDown(self):
        self.tmp.cleanup()

    def test_files_symbols_and_structural_edges(self):
        p = self.payload
        paths = [f["path"] for f in p["files"]]
        self.assertIn("src/Shop.Domain/Product.cs", paths)
        labels = {n[1]: n for n in p["nodes"]}
        self.assertNotIn("Shop.Domain", labels, "namespace nodes are not drawn")
        self.assertEqual(labels["Guid"][2], "external")
        self.assertEqual(labels["Product"][2], "class")
        self.assertEqual(labels["IRepo"][2], "interface")
        self.assertEqual(labels[".Rename()"][2], "fn")
        self.assertEqual(labels["Product.cs"][2], "file")
        relations = {p["relations"][e[2]] for e in p["edges"]}
        self.assertFalse(relations & {"contains", "method", "defines"})
        self.assertEqual(sum(1 for e in p["edges"] if p["relations"][e[2]] == "calls"), 2, "duplicates collapse")

    def test_layers_and_violations(self):
        p = self.payload
        layer = {f["path"]: f["layer"] for f in p["files"]}
        self.assertEqual(layer["src/Shop.Domain/Product.cs"], "domain")
        self.assertEqual(layer["src/Shop.Infrastructure/Repo.cs"], "infrastructure")
        self.assertEqual(layer["web/src/features/a/use.ts"], "frontend")
        rules = {v["rule"]: v["count"] for v in p["layers"]["violations"]}
        self.assertEqual(rules.get("domain → infrastructure"), 1)
        self.assertIn("feature b → a iç dosyası", rules)
        self.assertNotIn("application → infrastructure", rules, "dispatches_to is not a dependency")
        self.assertEqual(p["layers"]["source"], "öneri")

    def test_approved_profile_rules_win(self):
        write(self.root, "docs/architecture/profile/architecture-profile.json", json.dumps({
            "status": "confirmed", "rules": {"dotnet": {"allowed_references": {"domain": ["infrastructure"]}}}}))
        layers = map_data.load_layer_rules(self.root)
        self.assertEqual(layers["source"], "profil")
        payload = map_data.build_payload(graph(), layers)
        self.assertNotIn("domain → infrastructure", {v["rule"] for v in payload["layers"]["violations"]})

    def test_community_names_come_from_folders(self):
        names = {c["id"]: c for c in self.payload["communities"]}
        self.assertEqual(names[0]["name"], "src/Shop.Domain")
        self.assertEqual(names[0]["graphify"], "Task")

    def test_cache_and_status(self):
        cache = map_data.MapCache()
        empty = cache.get(self.root)
        self.assertEqual(empty["status"]["state"], "missing")
        self.assertNotIn("files", empty)
        write(self.root, ".devflow/cache/code-map/graph.json", json.dumps(graph()))
        full = cache.get(self.root)
        self.assertEqual(full["status"]["state"], "ready")
        self.assertEqual(full["counts"]["violations"], 2)
        self.assertIs(cache.get(self.root)["files"], full["files"], "unchanged graph is not rebuilt")


class BuildStatusTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()

    def tearDown(self):
        self.tmp.cleanup()

    def test_status_roundtrip_and_stuck_build(self):
        code_map.write_status(self.root, state="building", started=time.time())
        self.assertEqual(code_map.read_status(self.root)["state"], "building")
        code_map.write_status(self.root, state="building", started=time.time() - code_map.BUILD_TIMEOUT - 5)
        self.assertEqual(code_map.read_status(self.root)["state"], "failed")

    def test_background_build_needs_graphify(self):
        env = dict(os.environ, DEVFLOW_GRAPHIFY_BIN=str(self.root / "missing"))
        with unittest.mock.patch.dict(os.environ, env):
            self.assertEqual(code_map.start_background_build(self.root), "no-graphify")

    def test_build_writes_ready_status_with_fake_graphify(self):
        fake = self.root / "graphify"
        fake.write_text("#!/bin/sh\nmkdir -p \"$GRAPHIFY_OUT\"\necho '{}' > \"$GRAPHIFY_OUT/graph.json\"\n"
                        "echo 'Rebuilt: 3 nodes'\n", encoding="utf-8")
        fake.chmod(0o755)
        project = self.root / "p"
        project.mkdir()
        result = subprocess.run([sys.executable, str(SCRIPTS / "devflow_code_map.py"), "build", "--root", str(project)],
                                capture_output=True, text=True, env=dict(os.environ, DEVFLOW_GRAPHIFY_BIN=str(fake)))
        self.assertEqual(result.returncode, 0, result.stderr)
        status = code_map.read_status(project)
        self.assertEqual((status["state"], status["summary"]), ("ready", "3 nodes"))


class HubServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.target = Path(self.tmp.name).resolve() / "shop"
        make_dotnet_project(self.target)
        write(self.target, ".devflow/office/events.jsonl",
              json.dumps({"ts": "2026-01-01T10:00:00.00Z", "kind": "agent_start", "agent": "backend-engineer"}) + "\n")
        self.multi = office.MultiOffice([self.target], use_registry=False, use_remotes=False)
        self.pid = self.multi.snapshot["projects"][0]["id"]
        self.server = office.OfficeServer(("127.0.0.1", 0), office.make_handler(self.multi), hub_token="hub-token-123")
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def get(self, path, headers=None):
        return _OPENER.open(urllib.request.Request(self.base + path, headers=headers or {}), timeout=10)

    def post(self, path, headers=None):
        return _OPENER.open(urllib.request.Request(self.base + path, data=b"{}", method="POST", headers=headers or {}), timeout=10)

    def test_health_identifies_the_hub(self):
        data = json.loads(self.get("/api/health").read())
        self.assertEqual((data["app"], data["version"]), (office.APP_ID, office.CODE_VERSION))

    def test_page_and_ui_files(self):
        page = self.get("/").read().decode("utf-8")
        for name in ("core.js", "office.js", "control.js", "map.js", "city.js", "app.css"):
            self.assertIn(f"ui/{name}", page)
            self.assertEqual(self.get(f"/ui/{name}").status, 200)
        for bad in ("/ui/../devflow_office.py", "/ui/%2e%2e%2fdevflow_office.py", "/ui/missing.js"):
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                self.get(bad)
            self.assertEqual(ctx.exception.code, 404)

    def test_foreign_host_header_is_refused(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.get("/api/snapshot", headers={"Host": "evil.example:4646"})
        self.assertEqual(ctx.exception.code, 403)
        self.assertEqual(self.get("/api/snapshot", headers={"Host": "localhost:4646"}).status, 200)

    def test_history_and_map(self):
        history = json.loads(self.get(f"/api/history?project={self.pid}").read())
        self.assertEqual([e["kind"] for e in history["events"]], ["agent_start"])
        status = json.loads(self.get(f"/api/map?project={self.pid}").read())["status"]
        self.assertEqual(status["state"], "missing")
        write(self.target, ".devflow/cache/code-map/graph.json", json.dumps(graph()))
        data = json.loads(self.get(f"/api/map?project={self.pid}").read())
        self.assertEqual(data["counts"]["violations"], 2)
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.get("/api/map?project=nope")
        self.assertEqual(ctx.exception.code, 404)

    def test_map_build_needs_page_header(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.post(f"/api/map/build?project={self.pid}")
        self.assertEqual(ctx.exception.code, 403)
        with unittest.mock.patch.dict(os.environ, {"DEVFLOW_GRAPHIFY_BIN": str(self.target / "none")}):
            data = json.loads(self.post(f"/api/map/build?project={self.pid}", {"X-DevFlow-Hub": "1"}).read())
        self.assertEqual(data["result"], "no-graphify")

    def test_shutdown_needs_hub_token(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.post("/api/shutdown", {"X-DevFlow-Hub-Token": "wrong"})
        self.assertEqual(ctx.exception.code, 403)
        self.assertTrue(json.loads(self.post("/api/shutdown", {"X-DevFlow-Hub-Token": "hub-token-123"}).read())["ok"])

    def test_stream_counts_clients(self):
        resp = self.get("/api/stream")
        self.assertTrue(resp.readline().startswith(b"data: {"))
        self.assertEqual(self.server.clients, 1)
        resp.close()

    def test_share_serves_map_and_history_with_token(self):
        server = office.OfficeServer(("127.0.0.1", 0), office.make_handler(self.multi, token="share-token-1234567"))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            base = f"http://127.0.0.1:{server.server_address[1]}{office.SHARE_PATH}"
            with self.assertRaises(urllib.error.HTTPError):
                _OPENER.open(f"{base}/history?id={self.pid}", timeout=5)
            req = urllib.request.Request(f"{base}/history?id={self.pid}", headers={"X-DevFlow-Token": "share-token-1234567"})
            self.assertEqual(len(json.loads(_OPENER.open(req, timeout=5).read())["events"]), 1)
            feed = office.RemoteFeed(f"127.0.0.1:{server.server_address[1]}", "share-token-1234567")
            self.assertEqual(feed.fetch("map", self.pid)["status"]["state"], "missing")
        finally:
            server.shutdown()
            server.server_close()


class EnsureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name).resolve() / "home"
        self.target = Path(self.tmp.name).resolve() / "proj"
        (self.target / ".devflow").mkdir(parents=True)
        self.port = free_port()
        self.env = {"DEVFLOW_OFFICE_HOME": str(self.home), "DEVFLOW_OFFICE_OPEN": "0", "DEVFLOW_MAP_AUTO": "0"}

    def tearDown(self):
        with unittest.mock.patch.dict(os.environ, self.env):
            if office.probe(self.port):
                office.request_shutdown(self.port)
        self.tmp.cleanup()

    def run_cli(self, *args, **extra):
        env = dict(os.environ, **self.env, **extra)
        return subprocess.run([sys.executable, str(SCRIPTS / "devflow_office.py"), *args], capture_output=True,
                              text=True, env=env, timeout=30)

    def test_ensure_starts_one_background_hub_and_stop_ends_it(self):
        first = self.run_cli("ensure", "--target", str(self.target), "--port", str(self.port))
        self.assertEqual(first.returncode, 0, first.stderr)
        with unittest.mock.patch.dict(os.environ, self.env):
            health = office.probe(self.port)
            self.assertTrue(health, f"hub did not start: {first.stderr}")
            self.assertEqual((health["app"], health["mode"]), (office.APP_ID, "background"))
            hub = office.read_hub_file()
            self.assertEqual((hub["port"], hub["version"]), (self.port, office.CODE_VERSION))
            registry = json.loads((self.home / "projects.json").read_text(encoding="utf-8"))
            self.assertIn(str(self.target), registry["projects"])
        second = self.run_cli("ensure", "--target", str(self.target), "--port", str(self.port))
        self.assertEqual(second.returncode, 0)
        with unittest.mock.patch.dict(os.environ, self.env):
            self.assertEqual(office.probe(self.port)["pid"], health["pid"], "the running hub is reused")
        stop = self.run_cli("stop", "--port", str(self.port))
        self.assertEqual(stop.returncode, 0, stop.stderr)
        with unittest.mock.patch.dict(os.environ, self.env):
            self.assertIsNone(office.probe(self.port))
            self.assertEqual(office.read_hub_file(), {})

    def test_office_from_before_the_hub_is_recognised(self):
        class Old(office.BaseHTTPRequestHandler):
            server_version = "DevFlowOffice/2"

            def log_message(self, *args):
                pass

            def do_GET(self):  # noqa: N802
                self.send_response(404)
                self.end_headers()

        server = office.ThreadingHTTPServer(("127.0.0.1", self.port), Old)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            result = self.run_cli("ensure", "--target", str(self.target), "--port", str(self.port))
            self.assertEqual(result.returncode, 0)
            self.assertIn("eski sürüm", result.stderr)
            self.assertFalse((self.home / "hub.json").exists(), "the old office is left alone")
        finally:
            server.shutdown()
            server.server_close()

    def test_disabled_and_foreign_port(self):
        self.assertEqual(self.run_cli("ensure", "--target", str(self.target), "--port", str(self.port),
                                      DEVFLOW_OFFICE="0").returncode, 0)
        self.assertFalse((self.home / "hub.json").exists())
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", self.port))
            busy.listen(1)
            result = self.run_cli("ensure", "--target", str(self.target), "--port", str(self.port))
            self.assertEqual(result.returncode, 0)
            self.assertIn("başka bir programda", result.stderr)


class WindowTest(unittest.TestCase):
    def test_app_window_uses_app_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "args"
            browser = Path(tmp) / "browser"
            browser.write_text(f'#!/bin/sh\necho "$@" > "{log}"\n', encoding="utf-8")
            browser.chmod(0o755)
            with unittest.mock.patch.dict(os.environ, {"DEVFLOW_OFFICE_BROWSER": str(browser), "DEVFLOW_OFFICE_HOME": tmp}):
                self.assertEqual(office.open_window("http://127.0.0.1:1/"), "app")
                self.assertTrue(office.opened_recently())
            for _ in range(50):
                if log.exists():
                    break
                time.sleep(0.05)
            self.assertIn("--app=http://127.0.0.1:1/", log.read_text(encoding="utf-8"))

    def test_tab_mode_uses_default_browser(self):
        with tempfile.TemporaryDirectory() as tmp, \
                unittest.mock.patch.dict(os.environ, {"DEVFLOW_OFFICE_WINDOW": "tab", "DEVFLOW_OFFICE_HOME": tmp}), \
                unittest.mock.patch.object(office.webbrowser, "open") as opened:
            self.assertEqual(office.open_window("http://127.0.0.1:2/"), "tab")
            opened.assert_called_once_with("http://127.0.0.1:2/")


class StatuslineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name).resolve()
        self.target = self.home / "proj"
        events = [
            {"ts": "2099-01-01T10:00:00.00Z", "kind": "agent_start", "agent": "backend-engineer", "agent_key": "k1"},
            {"ts": "2099-01-01T10:00:01.00Z", "kind": "attention", "reason": "permission", "tool": "Bash"},
        ]
        write(self.target, ".devflow/office/events.jsonl", "".join(json.dumps(e) + "\n" for e in events))

    def tearDown(self):
        self.tmp.cleanup()

    def render(self, payload: dict, **env) -> str:
        full = dict(os.environ, DEVFLOW_OFFICE_HOME=str(self.home / "office"), HOME=str(self.home), USERPROFILE=str(self.home), **env)
        result = subprocess.run([sys.executable, str(SCRIPTS / "devflow_statusline.py")], input=json.dumps(payload),
                                capture_output=True, text=True, env=full, timeout=20, cwd=str(self.home))
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_settings_file_points_at_this_script(self):
        with unittest.mock.patch.dict(os.environ, {"DEVFLOW_OFFICE_HOME": str(self.home)}):
            path = statusline.settings_path()
        line = json.loads(path.read_text(encoding="utf-8"))["statusLine"]
        self.assertEqual(line["type"], "command")
        self.assertIn("devflow_statusline.py", line["command"])
        self.assertNotIn("\\", line["command"], "Git Bash on Windows needs forward slashes")
        self.assertGreaterEqual(line["refreshInterval"], 1)

    def test_line_shows_team_attention_and_hub(self):
        out = self.render({"workspace": {"project_dir": str(self.target), "current_dir": str(self.target / "src")}})
        self.assertIn("DevFlow", out)
        self.assertIn("backend", out)
        self.assertIn("onay bekliyor", out)
        self.assertIn("ofis kapalı", out)

    def test_users_own_statusline_is_kept(self):
        write(self.home, ".claude/settings.json", json.dumps({"statusLine": {"type": "command", "command": "echo benim-satirim"}}))
        out = self.render({"workspace": {"project_dir": str(self.target)}})
        self.assertEqual(out.strip().splitlines()[-1], "benim-satirim")
        outside = self.render({"workspace": {"project_dir": str(self.home)}, "cwd": str(self.home)})
        self.assertEqual(outside.strip(), "benim-satirim")


class LauncherTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("jq") and shutil.which("git"), "needs jq and git")
    def test_claude_devflow_starts_hub_and_status_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            tools = base / "tools"
            tools.mkdir()
            (tools / "claude").write_text('#!/bin/sh\necho "FAKE-CLAUDE $*"\n', encoding="utf-8")
            (tools / "claude").chmod(0o755)
            project = base / "proj"
            project.mkdir()
            port = free_port()
            env = dict(os.environ, PATH=os.pathsep.join([str(tools), os.environ.get("PATH", "")]),
                       DEVFLOW_OFFICE_HOME=str(base / "home"), DEVFLOW_OFFICE_PORT=str(port), DEVFLOW_OFFICE_OPEN="0",
                       DEVFLOW_MAP_AUTO="0", DEVFLOW_PONYTAIL="0",
                       GIT_AUTHOR_NAME="T", GIT_AUTHOR_EMAIL="t@example.com", GIT_COMMITTER_NAME="T", GIT_COMMITTER_EMAIL="t@example.com")
            env.pop("DEVFLOW_HOME", None)
            try:
                result = subprocess.run(["sh", str(REPO_ROOT / "bin" / "claude-devflow"), "--model", "x"], cwd=project,
                                        capture_output=True, text=True, env=env, timeout=120)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                settings = base / "home" / "statusline-settings.json"
                self.assertIn(f"--settings {settings} --model x", result.stdout)
                with unittest.mock.patch.dict(os.environ, {"DEVFLOW_OFFICE_HOME": str(base / "home")}):
                    health = office.probe(port)
                    self.assertTrue(health, f"hub did not start: {result.stderr}")
                    self.assertEqual(health["mode"], "background")
                off = subprocess.run(["sh", str(REPO_ROOT / "bin" / "claude-devflow")], cwd=project, capture_output=True,
                                     text=True, env=dict(env, DEVFLOW_STATUSLINE="0"), timeout=120)
                self.assertNotIn("--settings", off.stdout)
            finally:
                with unittest.mock.patch.dict(os.environ, {"DEVFLOW_OFFICE_HOME": str(base / "home")}):
                    if office.probe(port):
                        office.request_shutdown(port)

    def test_windows_launcher_has_the_same_wiring(self):
        text = (SCRIPTS / "claude-devflow.ps1").read_text(encoding="ascii")
        for needle in ("devflow_office.py') ensure", "devflow_statusline.py') settings", "@SettingsArgs",
                       "DEVFLOW_OFFICE -ne '0'", "DEVFLOW_STATUSLINE -ne '0'", "'stop', 'open'"):
            self.assertIn(needle, text)


class UiStaticTest(unittest.TestCase):
    def test_ui_files_are_served_names_only(self):
        for path in UI_DIR.iterdir():
            self.assertRegex(path.name, r"^[a-z0-9_-]+\.(html|js|css|svg)$")
            self.assertIsNotNone(office.ui_file(path.name))
        self.assertIsNone(office.ui_file("../devflow_office.py"))

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_scripts_parse(self):
        for path in sorted(UI_DIR.glob("*.js")):
            result = subprocess.run(["node", "--check", str(path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, f"{path.name}: {result.stderr}")

    def test_map_overlay_style_does_not_leak(self):
        # The task strip's "Run bekleniyor" box shares the class name; an unscoped
        # overlay rule once covered the whole office when there was no run.
        css = (UI_DIR / "app.css").read_text(encoding="utf-8")
        self.assertNotRegex(css, r"(?m)^\.empty[\s{.:,]")
        self.assertIn(".map-stage .empty {", css)

    def test_no_remote_scripts_or_styles(self):
        # Corporate proxies and offline laptops: the hub never loads code from a CDN.
        for path in UI_DIR.iterdir():
            text = path.read_text(encoding="utf-8")
            self.assertNotRegex(text, r"""(src|href)=["']https?://""", path.name)
            self.assertNotIn("@import url(http", text)


if __name__ == "__main__":
    unittest.main()
