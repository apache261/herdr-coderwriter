# Discovers each installed agent's available models and supported effort levels, as JSON on stdout.
# Run via `python3 -c <this file> [live]`, so it also works on Windows and remote machines.
#   Antigravity: `agy models` (live from agy), grouped by base model + effort suffixes.
#   Claude Code: `~/.claude/cache/model-catalog/*-cc.json` (plus `/v1/models` if ANTHROPIC_API_KEY and no cache).
#   Codex:       `~/.codex/models_cache.json`, or `codex app-server` `model/list` when `live` or cache is absent.
#   Gemini CLI:  `~/.gemini/settings.json` configured model (merged with built-in aliases in JS).
import concurrent.futures, glob, json, os, queue, re, shutil, subprocess, sys, threading, time, urllib.request

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

LIVE = len(sys.argv) > 1 and sys.argv[1] == "live"
HOME = os.path.expanduser("~")
EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"]
EFFORT_RANK = {e: i for i, e in enumerate(EFFORT_ORDER)}
EFFORT_SUFFIX_RE = re.compile(r"^(.+)-(none|low|medium|high|xhigh|max)$", re.IGNORECASE)
EFFORT_LABEL_RE = re.compile(r"\s*\((?:None|Low|Medium|High|XHigh|Max)\)\s*$", re.IGNORECASE)
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$")


def sort_efforts(levels):
    seen = []
    for e in levels or []:
        if not isinstance(e, str):
            continue
        k = e.strip().lower()
        if k and k not in seen:
            seen.append(k)
    seen.sort(key=lambda x: (EFFORT_RANK.get(x, 99), x))
    return seen


def find_exe(name):
    found = shutil.which(name)
    if found:
        return found
    extra = [
        os.path.join(HOME, ".local", "bin"),
        os.path.join(HOME, "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        os.path.join(HOME, ".npm-global", "bin"),
    ]
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            extra.append(os.path.join(appdata, "npm"))
        exts = [".exe", ".cmd", ".bat", ""]
    else:
        exts = [""]
    for d in extra:
        for ext in exts:
            p = os.path.join(d, name + ext)
            if os.path.isfile(p) and os.access(p, os.X_OK):
                return p
    return None


def pack(models, source):
    if not models:
        return None
    all_efforts = sort_efforts([e for m in models for e in m.get("efforts", [])])
    return {"models": models, "efforts": all_efforts, "source": source}


def parse_agy_output(text):
    grouped = {}
    order = []
    for raw in (text or "").splitlines():
        line = raw.split("\r")[-1].strip()
        if not line or "Fetching available models" in line:
            continue
        parts = re.split(r"\s{2,}", line, maxsplit=1)
        if len(parts) == 1:
            parts = line.split(None, 1)
        raw_id = parts[0].strip()
        label = parts[1].strip() if len(parts) > 1 else raw_id
        if not ID_RE.match(raw_id):
            continue
        m = EFFORT_SUFFIX_RE.match(raw_id)
        if m:
            base, eff = m.group(1), m.group(2).lower()
            clean_label = EFFORT_LABEL_RE.sub("", label).strip() or base
            if base not in grouped:
                grouped[base] = {"id": base, "label": clean_label, "efforts": []}
                order.append(base)
            if eff not in grouped[base]["efforts"]:
                grouped[base]["efforts"].append(eff)
        else:
            if raw_id not in grouped:
                grouped[raw_id] = {"id": raw_id, "label": label, "efforts": []}
                order.append(raw_id)
    models = []
    for key in order:
        item = grouped[key]
        item["efforts"] = sort_efforts(item["efforts"])
        models.append(item)
    return models


def fetch_antigravity():
    exe = find_exe("agy")
    if not exe:
        return None
    try:
        r = subprocess.run(
            [exe, "models"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=12,
        )
    except Exception:
        return None
    if r.returncode != 0 and not r.stdout:
        return None
    return pack(parse_agy_output(r.stdout), "cli")


def parse_claude_catalog(doc):
    entries = ((doc or {}).get("catalog") or {}).get("config", {}).get("models") or []
    if not isinstance(entries, list):
        return []
    main = [m for m in entries if isinstance(m, dict) and m.get("id") and m.get("section") == "main"]
    chosen = main if main else [m for m in entries if isinstance(m, dict) and m.get("id")]
    # Derive family aliases (opus, sonnet, fable, haiku, ...) dynamically from the catalog
    # so aliases like RECOMMENDED ("opus"/"sonnet") and newly added families stay selectable.
    families = {}
    fam_order = []
    concrete = []
    for m in chosen:
        mid = str(m["id"]).strip()
        if not mid:
            continue
        rt = m.get("runtime") or {}
        effs = sort_efforts(rt.get("effort_levels") if isinstance(rt.get("effort_levels"), list) else [])
        label = str(m.get("name") or mid).strip()
        concrete.append({"id": mid, "label": label, "efforts": effs})
        fam = rt.get("family")
        if isinstance(fam, str) and fam.strip():
            f = fam.strip().lower()
            if f not in families:
                families[f] = []
                fam_order.append(f)
            families[f].extend(effs)
    aliases = [{"id": f, "label": f"{f} (latest)", "efforts": sort_efforts(families[f])} for f in fam_order]
    seen = {a["id"] for a in aliases}
    return aliases + [c for c in concrete if c["id"] not in seen]


def fetch_claude():
    cfg = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
    cat_dir = os.path.join(cfg, "cache", "model-catalog")
    if os.path.isdir(cat_dir):
        candidates = []
        for path in glob.glob(os.path.join(cat_dir, "*.json")):
            if path.endswith(".badges.json"):
                continue
            try:
                with open(path, "r", encoding="utf-8", errors="replace") as f:
                    doc = json.load(f)
                ts = doc.get("fetchedAt") or int(os.path.getmtime(path) * 1000)
                candidates.append((ts, doc))
            except (OSError, ValueError):
                pass
        candidates.sort(key=lambda x: x[0], reverse=True)
        for _ts, doc in candidates:
            models = parse_claude_catalog(doc)
            if models:
                return pack(models, "cache")
    # Fallback when Claude Code has no local catalog cache yet but ANTHROPIC_API_KEY is set.
    api_key = os.environ.get("ANTHROPIC_API_KEY")
    if api_key:
        try:
            req = urllib.request.Request(
                "https://api.anthropic.com/v1/models?limit=40",
                headers={
                    "x-api-key": api_key,
                    "anthropic-version": "2023-06-01",
                    "User-Agent": "coderwriter-catalog",
                },
            )
            with urllib.request.urlopen(req, timeout=8) as r:
                data = json.load(r).get("data") or []
            effs = ["low", "medium", "high", "xhigh", "max"]
            models = [
                {"id": m["id"], "label": m.get("display_name") or m["id"], "efforts": effs}
                for m in data
                if isinstance(m, dict) and m.get("id")
            ]
            if models:
                return pack(models, "api")
        except Exception:
            pass
    return None


def parse_codex_cache(doc):
    raw = (doc or {}).get("models") or []
    if not isinstance(raw, list):
        return []
    listed = [m for m in raw if isinstance(m, dict) and m.get("slug") and m.get("visibility") == "list"]
    if not listed:
        listed = [m for m in raw if isinstance(m, dict) and m.get("slug") and m.get("visibility") != "hide"]
    listed.sort(key=lambda m: m.get("priority", 999))
    out = []
    for m in listed:
        slug = str(m["slug"]).strip()
        effs = sort_efforts([e.get("effort") for e in (m.get("supported_reasoning_levels") or []) if isinstance(e, dict)])
        out.append({"id": slug, "label": str(m.get("display_name") or slug).strip(), "efforts": effs})
    return out


def fetch_codex_live():
    exe = find_exe("codex")
    if not exe:
        return None
    try:
        p = subprocess.Popen(
            [exe, "app-server"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except Exception:
        return None
    q = queue.Queue()

    def reader():
        try:
            for line in p.stdout:
                q.put(line)
        except Exception:
            pass
        finally:
            q.put(None)

    threading.Thread(target=reader, daemon=True).start()
    try:
        def send(o):
            p.stdin.write(json.dumps(o) + "\n")
            p.stdin.flush()

        send({"jsonrpc": "2.0", "id": 0, "method": "initialize",
              "params": {"clientInfo": {"name": "coderwriter", "version": "1"}, "capabilities": None}})
        send({"jsonrpc": "2.0", "method": "initialized"})
        send({"jsonrpc": "2.0", "id": 1, "method": "model/list", "params": {}})
        end = time.time() + 8
        while time.time() < end:
            try:
                line = q.get(timeout=min(0.4, max(0.05, end - time.time())))
            except queue.Empty:
                continue
            if line is None:
                return None
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("id") == 1:
                data = (msg.get("result") or {}).get("data") or []
                models = []
                for m in data:
                    if not isinstance(m, dict) or m.get("hidden"):
                        continue
                    mid = str(m.get("model") or m.get("id") or "").strip()
                    if not mid:
                        continue
                    effs = sort_efforts([
                        e.get("reasoningEffort")
                        for e in (m.get("supportedReasoningEfforts") or [])
                        if isinstance(e, dict)
                    ])
                    models.append({"id": mid, "label": str(m.get("displayName") or mid).strip(), "efforts": effs})
                return pack(models, "cli")
        return None
    except Exception:
        return None
    finally:
        try:
            p.kill()
        except Exception:
            pass


def fetch_codex():
    if LIVE:
        live = fetch_codex_live()
        if live:
            return live
    codex_home = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")
    cache_path = os.path.join(codex_home, "models_cache.json")
    if os.path.isfile(cache_path):
        try:
            with open(cache_path, "r", encoding="utf-8", errors="replace") as f:
                models = parse_codex_cache(json.load(f))
            if models:
                return pack(models, "cache")
        except (OSError, ValueError):
            pass
    if not LIVE:
        return fetch_codex_live()
    return None


def fetch_gemini():
    # Gemini CLI has no model-list command; pick up any custom model saved in ~/.gemini/settings.json
    # alongside its standard routing aliases.
    settings_path = os.path.join(HOME, ".gemini", "settings.json")
    extra = None
    if os.path.isfile(settings_path):
        try:
            with open(settings_path, "r", encoding="utf-8", errors="replace") as f:
                doc = json.load(f)
            m = doc.get("model")
            if isinstance(m, dict):
                m = m.get("name")
            if isinstance(m, str) and m.strip():
                extra = m.strip()
        except (OSError, ValueError):
            pass
    if not extra or extra in ("auto", "pro", "flash", "flash-lite"):
        return None
    base = [{"id": k, "label": k, "efforts": []} for k in ("auto", "pro", "flash", "flash-lite")]
    base.append({"id": extra, "label": extra, "efforts": []})
    return pack(base, "settings")


def main():
    tasks = {
        "antigravity": fetch_antigravity,
        "claude": fetch_claude,
        "codex": fetch_codex,
        "gemini": fetch_gemini,
    }
    out = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(tasks)) as ex:
        futs = {k: ex.submit(fn) for k, fn in tasks.items()}
        for k, fut in futs.items():
            try:
                res = fut.result()
                if res:
                    out[k] = res
            except Exception:
                pass
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
