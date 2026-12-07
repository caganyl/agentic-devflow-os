#!/usr/bin/env python3
"""
DevFlow kod haritası verisi: Graphify'ın graph.json'u + mimari tarayıcı ->
ofis hub'ındaki "Kod haritası" sekmesinin okuduğu tek JSON.

    python3 scripts/devflow_map_data.py --root PATH      # yükü stdout'a yazar (hata ayıklama)

Ne yapar (salt okunur; hiçbir dosya yazmaz):
- Düğümleri dosya, sembol, dış sembol ve namespace olarak ayırır; yapısal
  kenarları (contains/method/defines) hiyerarşiye çevirir, kalanları bağımlılık
  kenarı olarak verir.
- Topluluklara LLM'siz, klasör yolundan isim verir.
- Her dosyayı mimari katmana yerleştirir: .NET projeleri için
  devflow_arch_scan.py'nin katmanları ve onaylı profil
  (docs/architecture/profile/architecture-profile.json) varsa onun
  layer_by_project / allowed_references kuralları; frontend uygulamaları
  "frontend" bandına. Kurala aykırı bağımlılık kenarları işaretlenir.

Harita kanıttır, gerçeğin kaynağı değildir (.claude/rules/source-of-truth.md);
katman kuralları onaylı profil yoksa yalnızca öneridir ve öyle etiketlenir.
Yalnızca standart kütüphane.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import threading
from collections import Counter, defaultdict
from pathlib import Path, PurePosixPath

SCRIPTS = Path(__file__).resolve().parent
MAP_REL = Path(".devflow") / "cache" / "code-map"
PROFILE_REL = Path("docs") / "architecture" / "profile" / "architecture-profile.json"
SCHEMA_VERSION = 1

STRUCTURAL = frozenset({"contains", "method", "defines"})
# Dependency relations shown as edges, in a fixed order (index = code in the payload).
RELATIONS = ["calls", "references", "imports", "imports_from", "inherits", "implements",
             "dispatches_to", "re_exports", "uses"]
IMPORT_LIKE = frozenset({"imports", "imports_from", "references", "calls", "re_exports"})
# Interface method -> implementation: a runtime dispatch Graphify infers, not a
# compile-time reference, so it never counts against the layer rules.
NOT_A_DEPENDENCY = frozenset({"dispatches_to"})

LAYER_ORDER = ["presentation", "infrastructure", "application", "domain", "core", "shared",
               "frontend", "tests", "unknown", "other"]
LAYER_LABELS = {
    "presentation": "Sunum (API)", "infrastructure": "Altyapı", "application": "Uygulama",
    "domain": "Domain", "core": "Core", "shared": "Paylaşılan", "frontend": "Frontend",
    "tests": "Testler", "unknown": "Katmanı bilinmeyen", "other": "Diğer dosyalar",
}


def _load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_arch = None
_code_map = None


def arch_scan():
    global _arch
    if _arch is None:
        _arch = _load_module("devflow_arch_scan_for_map", "devflow_arch_scan.py")
    return _arch


def code_map():
    global _code_map
    if _code_map is None:
        _code_map = _load_module("devflow_code_map_for_map", "devflow_code_map.py")
    return _code_map


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def norm_path(value) -> str:
    if not isinstance(value, str) or not value.strip():
        return ""
    text = value.strip().replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return text.strip("/")


def is_file_node(label: str, source_file: str) -> bool:
    """Graphify labels file nodes with the file name or its last path parts."""
    if not label or not source_file or "." not in label:
        return False
    low_label, low_file = label.lower(), source_file.lower()
    base = PurePosixPath(low_file).name
    return low_label.endswith(base) and (low_file == low_label or low_file.endswith("/" + low_label))


def symbol_kind(node: dict) -> str:
    label = str(node.get("label") or "")
    if node.get("type") == "namespace" or (node.get("metadata") or {}).get("kind", "").endswith("namespace"):
        return "namespace"
    if node.get("_callable_class"):
        return "class"
    if label.endswith("()"):
        return "fn"
    if len(label) > 2 and label[0] == "I" and label[1].isupper() and label[2].islower():
        return "interface"
    if label[:1].isupper():
        return "type"
    return "member"


def _line(value) -> int:
    if isinstance(value, str) and value[:1] == "L" and value[1:].isdigit():
        return int(value[1:])
    return 0


def map_root_for(target: Path) -> Path:
    """Where the code map lives: the git top level (as devflow_code_map.py uses) or the target."""
    top = code_map().git(target, "rev-parse", "--show-toplevel").strip()
    return Path(top).resolve() if top else target.resolve()


# ---------------------------------------------------------------------------
# communities
# ---------------------------------------------------------------------------

def name_communities(members: dict[int, list[str]], graphify_names: dict[int, str]) -> list[dict]:
    """A readable name per community from its files' folders (no LLM)."""
    out, used = [], Counter()
    for cid in sorted(members):
        files = [f for f in members[cid] if f]
        dirs = Counter(str(PurePosixPath(f).parent) for f in files)
        name = ""
        if dirs:
            top, count = dirs.most_common(1)[0]
            parts = [p for p in PurePosixPath(top).parts if p not in (".", "")]
            name = "/".join(parts[-2:]) if parts else "(kök)"
            if count < 0.5 * sum(dirs.values()):
                name += " +"
        if not name:
            name = graphify_names.get(cid) or f"Topluluk {cid}"
        used[name] += 1
        if used[name] > 1:
            name = f"{name} #{used[name]}"
        out.append({"id": cid, "name": name, "graphify": graphify_names.get(cid, ""), "size": len(files)})
    return out


# ---------------------------------------------------------------------------
# layers
# ---------------------------------------------------------------------------

def load_layer_rules(root: Path) -> dict:
    """Units (.NET projects, frontend apps) with layers and the allowed-reference rules."""
    arch = arch_scan()
    try:
        scan = arch.scan(root)
    except Exception as exc:  # a broken csproj must not take the map down
        return {"units": [], "allowed": {}, "frontend_rules": [], "source": "yok", "status": "",
                "error": f"mimari tarama başarısız: {exc}"}
    profile_path = root / PROFILE_REL
    profile = arch.load_jsonc(profile_path) if profile_path.is_file() else None
    rules = (profile or {}).get("rules") if isinstance(profile, dict) else None
    rules = rules if isinstance(rules, dict) else {}
    d_rules = rules.get("dotnet") if isinstance(rules.get("dotnet"), dict) else {}
    overrides = d_rules.get("layer_by_project") if isinstance(d_rules.get("layer_by_project"), dict) else {}
    allowed = d_rules.get("allowed_references") if isinstance(d_rules.get("allowed_references"), dict) else None
    source = "profil" if profile else "öneri"
    if allowed is None:
        allowed = arch.PROPOSED_ALLOWED_REFERENCES
        if profile:
            source = "profil + öneri"

    units = []
    for pr in ((scan.get("dotnet") or {}).get("projects") or []):
        layer = overrides.get(pr["name"], pr["layer"])
        units.append({"name": pr["name"], "dir": norm_path(pr["dir"]) if pr["dir"] != "." else "",
                      "layer": layer if layer in LAYER_LABELS else "unknown", "kind": "dotnet"})
    for app in scan.get("frontend") or []:
        units.append({"name": app["path"] if app["path"] != "." else "frontend",
                      "dir": norm_path(app["path"]) if app["path"] != "." else "",
                      "layer": "frontend", "kind": "frontend",
                      "src": "src" if app.get("src_dir") else ""})
    f_rules = rules.get("frontend") if isinstance(rules.get("frontend"), list) else None
    if f_rules is None:
        f_rules = ((scan.get("proposed_rules") or {}).get("frontend")) or []
    return {"units": units, "allowed": allowed, "frontend_rules": f_rules, "source": source,
            "status": str((profile or {}).get("status") or "") if isinstance(profile, dict) else ""}


def unit_for(path: str, units: list[dict]) -> dict | None:
    best = None
    for unit in units:
        d = unit["dir"]
        if d == "" or path == d or path.startswith(d + "/"):
            if best is None or len(d) > len(best["dir"]):
                best = unit
    return best


def file_layer(path: str, units: list[dict]) -> tuple[str, str, str]:
    """(layer, unit name, lane) for one file."""
    unit = unit_for(path, units)
    if unit is None:
        top = path.split("/", 1)[0] if "/" in path else "(kök)"
        return "other", top, ""
    lane = ""
    if unit["kind"] == "frontend":
        rest = path[len(unit["dir"]) + 1:] if unit["dir"] else path
        if unit.get("src") and rest.startswith(unit["src"] + "/"):
            rest = rest[len(unit["src"]) + 1:]
        lane = rest.split("/", 1)[0] if "/" in rest else "(kök)"
    return unit["layer"], unit["name"], lane


def feature_of(path: str, features_dir: str) -> tuple[str, str] | None:
    """(feature, file stem) when path is inside features_dir/<feature>/..."""
    fd = norm_path(features_dir)
    if not fd or not path.startswith(fd + "/"):
        return None
    rest = path[len(fd) + 1:].split("/")
    if len(rest) < 2:
        return None
    return rest[0], PurePosixPath(rest[-1]).stem


def edge_violation(src_file: dict, dst_file: dict, relation: str, layers: dict) -> str:
    """'' or a short reason when the dependency breaks a layer/frontend rule."""
    if relation in NOT_A_DEPENDENCY:
        return ""
    a, b = src_file["layer"], dst_file["layer"]
    if a != b and a not in ("unknown", "other", "frontend") and b not in ("unknown", "other", "frontend"):
        allowed = layers["allowed"].get(a)
        if isinstance(allowed, list) and "*" not in allowed and b not in allowed:
            return f"{a} → {b}"
    if relation in IMPORT_LIKE and a == "frontend" and b == "frontend":
        for rule in layers["frontend_rules"]:
            if not isinstance(rule, dict) or not rule.get("forbid_cross_feature_imports"):
                continue
            fa = feature_of(src_file["path"], rule.get("features_dir") or "")
            fb = feature_of(dst_file["path"], rule.get("features_dir") or "")
            if fa and fb and fa[0] != fb[0] and fb[1] != "index":
                return f"feature {fa[0]} → {fb[0]} iç dosyası"
    return ""


# ---------------------------------------------------------------------------
# payload
# ---------------------------------------------------------------------------

def build_payload(graph: dict, layers: dict) -> dict:
    nodes_in = graph.get("nodes") if isinstance(graph.get("nodes"), list) else []
    links_in = graph.get("links") if isinstance(graph.get("links"), list) else (graph.get("edges") or [])

    files: list[dict] = []
    file_index: dict[str, int] = {}

    def file_id(path: str) -> int:
        if path not in file_index:
            layer, unit, lane = file_layer(path, layers["units"])
            file_index[path] = len(files)
            files.append({"path": path, "layer": layer, "unit": unit, "lane": lane, "community": None,
                          "symbols": 0, "fan_in": 0, "fan_out": 0})
        return file_index[path]

    nodes: list[list] = []          # [file index | -1, label, kind, community, line]
    node_index: dict[str, int] = {}
    file_node: dict[str, int] = {}  # graphify file-node id -> file index
    skipped: set[str] = set()
    graphify_names: dict[int, str] = {}

    for node in nodes_in:
        if not isinstance(node, dict) or not isinstance(node.get("id"), str):
            continue
        nid, label = node["id"], str(node.get("label") or node["id"])[:120]
        path = norm_path(node.get("source_file"))
        cid = node.get("community") if isinstance(node.get("community"), int) else -1
        if cid >= 0 and isinstance(node.get("community_name"), str):
            graphify_names.setdefault(cid, node["community_name"])
        if path and is_file_node(label, path):
            file_node[nid] = file_id(path)
            continue
        kind = symbol_kind(node) if path else "external"
        if kind == "namespace":
            skipped.add(nid)
            continue
        fidx = file_id(path) if path else -1
        if fidx >= 0:
            files[fidx]["symbols"] += 1
        node_index[nid] = len(nodes)
        nodes.append([fidx, label, kind, cid, _line(node.get("source_location"))])

    # A file with no symbols still needs a community and a node to hang edges on.
    for nid, fidx in file_node.items():
        node_index[nid] = len(nodes)
        nodes.append([fidx, PurePosixPath(files[fidx]["path"]).name, "file", -1, 1])

    majority: dict[int, Counter] = defaultdict(Counter)
    for n in nodes:
        if n[0] >= 0 and n[3] >= 0:
            majority[n[0]][n[3]] += 1
    for fidx, counter in majority.items():
        files[fidx]["community"] = counter.most_common(1)[0][0]
    for n in nodes:
        if n[2] == "file" and n[3] < 0:
            n[3] = files[n[0]]["community"] if files[n[0]]["community"] is not None else -1

    rel_code = {r: i for i, r in enumerate(RELATIONS)}
    edges, seen = [], set()
    violations = Counter()
    for link in links_in:
        if not isinstance(link, dict):
            continue
        rel = link.get("relation")
        if rel in STRUCTURAL or not isinstance(rel, str):
            continue
        s, t = link.get("source"), link.get("target")
        if s in skipped or t in skipped or s not in node_index or t not in node_index:
            continue
        si, ti = node_index[s], node_index[t]
        if si == ti:
            continue
        code = rel_code.get(rel, rel_code["uses"])
        key = (si, ti, code)
        if key in seen:
            continue
        seen.add(key)
        inferred = 1 if str(link.get("confidence") or "").upper() not in ("", "EXTRACTED") else 0
        reason = ""
        fs, ft = nodes[si][0], nodes[ti][0]
        if fs >= 0 and ft >= 0 and fs != ft:
            files[fs]["fan_out"] += 1
            files[ft]["fan_in"] += 1
            reason = edge_violation(files[fs], files[ft], rel, layers)
        if reason:
            violations[reason] += 1
        edges.append([si, ti, code, inferred, reason])

    communities = name_communities({cid: [files[i]["path"] for i, f in enumerate(files)
                                          if f["community"] == cid] for cid in
                                    {f["community"] for f in files if f["community"] is not None}},
                                   graphify_names)
    present = sorted({f["layer"] for f in files}, key=LAYER_ORDER.index)
    return {
        "schema": SCHEMA_VERSION,
        "files": files,
        "nodes": nodes,
        "edges": edges,
        "relations": RELATIONS,
        "communities": communities,
        "layers": {
            "order": present,
            "labels": {k: LAYER_LABELS[k] for k in present},
            "allowed": layers["allowed"],
            "units": layers["units"],
            "source": layers["source"],
            "status": layers.get("status", ""),
            "error": layers.get("error", ""),
            "violations": [{"rule": k, "count": v} for k, v in violations.most_common()],
        },
        "counts": {"files": len(files), "symbols": sum(1 for n in nodes if n[2] not in ("file", "external")),
                   "edges": len(edges), "violations": sum(violations.values())},
        "built_at_commit": graph.get("built_at_commit") or "",
    }


def map_status(root: Path) -> dict:
    """Is there a map, is it being built, is it stale? Cheap enough per request."""
    cm = code_map()
    graph = root / MAP_REL / "graph.json"
    status = cm.read_status(root)
    state = status.get("state") or ("ready" if graph.is_file() else "missing")
    out = {"state": state, "graphify": bool(cm.find_graphify()), "built": 0.0, "stale": "",
           "error": status.get("error") or "", "install_hint": cm.INSTALL_HINT}
    if graph.is_file():
        out["built"] = graph.stat().st_mtime
        if state != "building":
            out["state"] = "ready"
            try:
                out["stale"] = cm.staleness(root) or ""
            except Exception:
                out["stale"] = ""
    elif state == "ready":
        out["state"] = "missing"
    return out


class MapCache:
    """Payload per project, rebuilt only when graph.json or the profile changes."""

    def __init__(self):
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[tuple, dict]] = {}

    def get(self, target: Path) -> dict:
        root = map_root_for(target)
        prefix = ""
        try:
            rel = target.resolve().relative_to(root)
            prefix = "" if str(rel) == "." else rel.as_posix()
        except ValueError:
            pass
        status = map_status(root)
        graph_path = root / MAP_REL / "graph.json"
        if not graph_path.is_file():
            return {"status": status, "path_prefix": prefix, "project": target.name}
        profile = root / PROFILE_REL
        key = (graph_path.stat().st_mtime_ns, profile.stat().st_mtime_ns if profile.is_file() else 0)
        with self._lock:
            hit = self._cache.get(str(root))
        if hit and hit[0] == key:
            payload = hit[1]
        else:
            try:
                graph = json.loads(graph_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                status = dict(status, state="failed", error=f"graph.json okunamadı: {exc}")
                return {"status": status, "path_prefix": prefix, "project": target.name}
            payload = build_payload(graph, load_layer_rules(root))
            with self._lock:
                self._cache[str(root)] = (key, payload)
        return dict(payload, status=status, path_prefix=prefix, project=target.name)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="DevFlow kod haritası yükü (salt okunur)")
    parser.add_argument("--root", default=".")
    parser.add_argument("--summary", action="store_true", help="Yalnızca sayıları ve kural ihlallerini yaz")
    args = parser.parse_args(argv)
    payload = MapCache().get(Path(args.root).resolve())
    if args.summary:
        payload = {k: payload.get(k) for k in ("status", "counts", "communities")} | {
            "layers": {k: (payload.get("layers") or {}).get(k) for k in ("order", "source", "violations")}}
    json.dump(payload, sys.stdout, ensure_ascii=False, indent=1 if args.summary else None)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
