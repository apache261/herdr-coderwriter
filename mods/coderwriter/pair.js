// The writer/reviewer engine: start a pair, send it to review, send feedback,
// run the auto loop. Everything talks to herdr-core through `hc`; state lives in
// shared("coderwriter.pairs") keyed by the pair's tab id, so the bar and the pane
// headers (and a reload) see the same thing.
import { RELAY_PY } from "./relay.js";
import { exec, shared, setShared, terminals, spaces, panes, run, notify, readTextFile, writeTextFile, home, appHome, openOverlay, window, settings } from "herdr";

// ---- platform, path & process helpers -------------------------------------------
export const isLocalWindows = () => window?.()?.platform === "windows" && !settings?.()?.wsl;
export function isWin(machine = null, folder = null) {
  if (folder && (/^[A-Za-z]:[\\/]/.test(folder) || folder.startsWith("\\\\"))) return true;
  if (machine) return false;
  return isLocalWindows();
}
export function joinPath(folder, rel) {
  if (!folder) return rel;
  return /[\\/]$/.test(folder) ? folder + rel : `${folder}/${rel}`;
}
export function normPath(s) {
  let p = (s ?? "").replace(/\\/g, "/");
  if (p.length > 1 && !/^[A-Za-z]:\/$/.test(p)) p = p.replace(/\/+$/, "");
  return p.replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase() + ":");
}
export function tildePath(path, userHome = home()) {
  if (!path) return "";
  const p = normPath(path), h = normPath(userHome);
  if (!h) return path;
  if (p === h) return "~";
  if (p.startsWith(h + "/")) return "~" + path.replace(/\\/g, "/").slice(h.length);
  return path;
}
const linesOf = (s) => (s ?? "").split(/\r?\n/);
// PowerShell treats curly single quotes as quotes too, so double all of them.
export const psQuote = (s) => "'" + String(s ?? "").replace(/['‘’‚‛]/g, "$&$&") + "'";
export function ps(script, args = [], opts = {}) {
  const tail = args.length ? " " + args.map(psQuote).join(" ") : "";
  const cmd = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { ${script} }${tail}`;
  return exec("powershell", ["-NoProfile", "-Command", cmd], opts);
}
const pythonCache = {};
export async function execPython(args, opts = {}) {
  const key = opts.on ?? "";
  let cmd = pythonCache[key];
  if (!cmd) {
    const candidates = isWin(opts.on ?? null) ? [["py", "-3"], ["python"], ["python3"]] : [["python3"]];
    for (const c of candidates) {
      try {
        const r = await exec(c[0], [...c.slice(1), "-c", "import sys; print(sys.version_info[0])"], { timeout: 5000, ...(opts.on ? { on: opts.on } : {}) });
        if (r.code === 0 && r.stdout.trim() === "3") { cmd = c; break; }
      } catch { /* try next */ }
    }
    if (!cmd && opts.on) {
      // Remote Windows fallback when python3 is absent on that machine.
      for (const c of [["py", "-3"], ["python"]]) {
        try {
          const r = await exec(c[0], [...c.slice(1), "-c", "import sys; print(sys.version_info[0])"], { timeout: 5000, on: opts.on });
          if (r.code === 0 && r.stdout.trim() === "3") { cmd = c; break; }
        } catch { /* try next */ }
      }
    }
    cmd = cmd ?? (isWin(opts.on ?? null) ? ["python"] : ["python3"]);
    pythonCache[key] = cmd;
  }
  return exec(cmd[0], [...cmd.slice(1), ...args], opts);
}
export async function listDir(dir, on = null) {
  const opts = { timeout: 5000, ...(on ? { on } : {}) };
  if (isWin(on, dir)) {
    const r = await ps('param($d) if (Test-Path -LiteralPath $d -PathType Container) { Get-ChildItem -LiteralPath $d -Force -Name }', [dir], opts);
    return r.code === 0 ? linesOf(r.stdout).map((l) => l.trim()).filter(Boolean) : [];
  }
  const r = await exec("ls", ["-1"], { cwd: dir, ...opts }).catch(() => null);
  return r?.code === 0 ? linesOf(r.stdout).map((l) => l.trim()).filter(Boolean) : [];
}

export const PAIRS = "coderwriter.pairs";
export const PREFS = "coderwriter.prefs";
export const AGENTS = ["claude", "codex", "gemini", "antigravity"]; // the agents with launch flags (the Launch popup)
// Each role's model and effort, added to its agent's launch: Claude Code and Antigravity
// take both (--model, --effort), Gemini takes --model, Codex takes effort
// (model_reasoning_effort). "" means the agent's own default.
// The recommended setup: Claude Code everywhere, the strongest model where judgment pays
// (planning, reviewing), lighter where the job is well specified (tests, docs).
export const RECOMMENDED = {
  pm: { agent: "claude", model: "opus", effort: "high" },
  writer: { agent: "claude", model: "opus", effort: "medium" },
  tester: { agent: "claude", model: "sonnet", effort: "medium" },
  reviewer: { agent: "claude", model: "opus", effort: "high" },
  reviewer2: { agent: "codex", model: "", effort: "high" },
  docs: { agent: "claude", model: "sonnet", effort: "low" },
};
export const MODEL_CATALOG = "coderwriter.modelCatalog";
// Minimal fallbacks used only before catalog.py finishes or for agents with no dynamic model list (e.g. Gemini CLI).
export const MODELS = {
  claude: ["", "opus", "sonnet", "haiku"],
  gemini: ["", "auto", "pro", "flash", "flash-lite"],
};
export const EFFORTS = {
  claude: ["", "low", "medium", "high", "xhigh", "max"],
  codex: ["", "low", "medium", "high"],
  antigravity: ["", "low", "medium", "high", "xhigh"],
};
export function modelCatalog(machine = null) { return shared(MODEL_CATALOG)?.[machine ?? ""] ?? {}; }
export function modelItemsFor(key, machine = null) {
  const cat = modelCatalog(machine)[key];
  if (cat?.models?.length) return [{ id: "", label: "default", efforts: cat.efforts ?? [] }, ...cat.models];
  const fb = MODELS[key];
  if (fb) return fb.map((id) => ({ id, label: id || "default", efforts: null }));
  return key === "antigravity" || key === "codex" ? [{ id: "", label: "default", efforts: null }] : null;
}
export function modelsFor(key, machine = null) {
  const items = modelItemsFor(key, machine);
  return items ? items.map((m) => m.id) : null;
}
export function modelLabelFor(key, model = "", machine = null) {
  if (!model) return "default";
  const found = modelItemsFor(key, machine)?.find((m) => m.id === model);
  return found?.label || model;
}
export function effortsFor(key, model = "", machine = null) {
  const cat = modelCatalog(machine)[key];
  if (cat?.models?.length) {
    if (model) {
      const item = cat.models.find((m) => m.id === model);
      if (item) return item.efforts?.length ? ["", ...item.efforts] : null;
    }
    return cat.efforts?.length ? ["", ...cat.efforts] : null;
  }
  return EFFORTS[key] ?? null;
}
const catalogLoads = {};
export function refreshModelCatalog(machine = null, { live = false } = {}) {
  const mk = machine ?? "";
  if (!live && catalogLoads[mk]) return catalogLoads[mk];
  const p = (async () => {
    try {
      const code = await readTextFile(`${appHome()}/mods/coderwriter/catalog.py`);
      if (!code) return modelCatalog(machine);
      const args = ["-c", code, ...(live ? ["live"] : [])];
      const r = await execPython(args, { timeout: 25000, ...(machine ? { on: machine } : {}) });
      if (r.code !== 0 || !r.stdout?.trim()) return modelCatalog(machine);
      const got = JSON.parse(r.stdout);
      const all = shared(MODEL_CATALOG) ?? {};
      const merged = { ...(all[mk] ?? {}), ...got };
      setShared(MODEL_CATALOG, { ...all, [mk]: merged });
      return merged;
    } catch {
      return modelCatalog(machine);
    } finally {
      if (catalogLoads[mk] === p) delete catalogLoads[mk];
    }
  })();
  catalogLoads[mk] = p;
  return p;
}
export function useRecommended() {
  const pr = prefs();
  setPrefs({ ...Object.fromEntries(Object.entries(RECOMMENDED).map(([role, d]) => [role, d.agent])),
    tune: Object.fromEntries(Object.entries(RECOMMENDED).map(([role, d]) => [role, { model: d.model, effort: d.effort }])), commands: pr.commands });
}
function flagValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1] ?? "";
      if (args[i].startsWith(n + "=")) return args[i].slice(n.length + 1);
    }
  }
  return null;
}
function tuneArgs(key, role, extraFlags = [], opts = {}) {
  const t = role ? prefs().tune[role] ?? {} : {};
  const machine = opts.machine ?? null;
  const models = modelsFor(key, machine);
  const model = models && models.includes(t.model) ? t.model : "";
  const efforts = effortsFor(key, model, machine);
  let effort = efforts && efforts.includes(t.effort) ? t.effort : "";
  // In one-shot mode, bump the writer to high effort when the agent supports it so it
  // plans and self-verifies thoroughly on the first turn.
  if (opts.oneShot && role === "writer" && efforts?.includes("high") && (!effort || effort === "low" || effort === "medium")) {
    effort = "high";
  }
  const userModel = flagValue(extraFlags, ["--model", "-m"]);
  const userEffort = flagValue(extraFlags, ["--effort"]);
  if (key === "claude") return [...(!userModel && model ? ["--model", model] : []), ...(!userEffort && effort ? ["--effort", effort] : [])];
  if (key === "codex") {
    const hasCodexEffort = extraFlags.some((a) => /^model_reasoning_effort\s*=/.test(a));
    return [...(!userModel && model ? ["-m", model] : []), ...(!hasCodexEffort && effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
  }
  if (key === "gemini") return !userModel && model ? ["--model", model] : [];
  if (key === "antigravity") {
    // agy rejects --effort when --model already includes an effort suffix (e.g. gemini-4-neon-high).
    const modelHasEffort = typeof userModel === "string" && /-(none|low|medium|high|xhigh|max)$/i.test(userModel);
    return [...(!userModel && model ? ["--model", model] : []), ...(!userEffort && !modelHasEffort && effort ? ["--effort", effort] : [])];
  }
  return [];
}
// A role's own command line (prefs.commands[role]) instead of an agent: agent key "cmd".
export const CMD = "cmd";
export const REVIEW_DIR = ".coderwriter";

export function prefs() {
  const raw = shared(PREFS) ?? {};
  const p = {
    writer: "claude", reviewer: "claude", reviewer2: "codex", max: 3, auto: true, oneShot: false, lens: false, team: false,
    tester: "claude", pm: "claude", docs: "claude", docsOn: true, worktree: true, turnLimit: 30,
    reviewDual: true, reviewQuality: true, reviewSecurity: true, reviewPonytail: false, reviewCloudflare: false,
    reviewQualityFocus: "", reviewSecurityFocus: "", reviewWorktree: true,
    reviewGhPush: "manual", reviewAutoApprove: false, reviewSuggestFixes: true,
    ...raw, ...(raw.autoDefault ? {} : { auto: true }),
  };
  p.flags = { claude: "", codex: "", gemini: "", antigravity: "", ...(p.flags ?? {}) };
  p.menu = { claude: false, codex: false, gemini: false, antigravity: false, ...(p.menu ?? {}) };
  p.models = Array.isArray(p.models) ? p.models : [];
  p.commands = { writer: "", reviewer: "", reviewer2: "", tester: "", pm: "", docs: "", ...(p.commands ?? {}) };
  p.tune = Object.fromEntries(Object.entries(RECOMMENDED).map(([role, d]) => [role, { model: d.model, effort: d.effort, ...(p.tune?.[role] ?? {}) }]));
  p.tests = p.tests && typeof p.tests === "object" ? p.tests : {};
  return p;
}

// ---- custom models (OpenAI-compatible, run through Codex) -------------------------
// A model: { id, name, base_url, model, key: "env" | "file" | "none", env }.
// Its agent key is "m:<id>"; Codex sees it as provider "cw_<id>". Codex only speaks
// the Responses API to providers (wire_api "chat" is gone), so the endpoint must
// serve <base_url>/responses.
export const isCustom = (key) => typeof key === "string" && key.startsWith("m:");
export function customModel(key) { return isCustom(key) ? prefs().models.find((m) => m.id === key.slice(2)) ?? null : null; }
export const providerId = (m) => `cw_${m.id}`;
export const keyEnvName = (m) => m.key === "env" ? m.env : `CODERWRITER_KEY_${m.id.toUpperCase()}`;
export const keyDir = () => `${home()}/.config/coderwriter/keys`;
export const keyFile = (m) => `${keyDir()}/${m.id}.key`;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const toml = (v) => JSON.stringify(String(v)); // a TOML basic string

// Detached child runner for Unix (Linux & macOS): runs a command in a new session
// (setsid) with a 5s hard timeout so an interactive shell probing PATH or an env var
// cannot touch /dev/tty or steal the terminal's foreground process group on macOS
// (which has no `setsid` CLI, but ships `/usr/bin/perl` with POSIX::setsid).
const DETACH_SH = String.raw`cw_mode=none; cw_r=; cw_t=
if command -v setsid >/dev/null 2>&1; then
  cw_mode=setsid
  cw_r=setsid; setsid -w true >/dev/null 2>&1 && cw_r="setsid -w"
  if command -v timeout >/dev/null 2>&1; then cw_t="timeout -k 1 5"
  elif command -v gtimeout >/dev/null 2>&1; then cw_t="gtimeout -k 1 5"; fi
elif command -v perl >/dev/null 2>&1 && perl -MPOSIX -e 1 >/dev/null 2>&1; then
  cw_mode=perl
elif command -v python3 >/dev/null 2>&1 && { [ "$(uname -s 2>/dev/null)" != Darwin ] || xcode-select -p >/dev/null 2>&1; }; then
  cw_mode=python
elif command -v timeout >/dev/null 2>&1 && timeout --foreground -k 1 5 true >/dev/null 2>&1; then
  cw_t="timeout --foreground -k 1 5"
fi
cw_run() {
  case "$cw_mode" in
    setsid) $cw_r $cw_t "$@" ;;
    perl) perl -MPOSIX -e 'my $p=fork; exit 1 if !defined $p; if(!$p){POSIX::setsid() or exit 1; exec @ARGV; exit 127} $SIG{ALRM}=sub{kill "KILL",-$p; exit 124}; alarm 5; waitpid($p,0); exit($?>>8)' -- "$@" ;;
    python) python3 -I -c 'import os,signal,subprocess,sys
p=subprocess.Popen(sys.argv[1:],start_new_session=True)
try: sys.exit(p.wait(5))
except subprocess.TimeoutExpired:
  try: os.killpg(p.pid,signal.SIGKILL)
  except OSError: pass
  sys.exit(124)' "$@" ;;
    *) $cw_t "$@" ;;
  esac
}`;

// Loads the key into the environment, starts the relay (relay.js) to the model's server,
// then runs Codex against the relay. The key itself never sits in argv: a file is read
// here, and an env var missing from herdr-core's environment is asked of the person's
// interactive shell (detached from /dev/tty so macOS keeps Codex in the foreground).
const KEY_LOADER = 'mode=$1; name=$2; file=$3; up=$4; conf=$5; relay=$6; shift 6; ' +
  'case "$mode" in ' +
  'file) if [ -r "$file" ]; then v=$(cat "$file"); export "$name=$v"; else echo "coderwriter: no saved API key ($file)" >&2; fi ;; ' +
  `env) eval "cur=\\\${$name:-}"; if [ -z "$cur" ] && [ -n "$SHELL" ]; then\n${DETACH_SH}\n` +
  'if [ "$cw_mode" = none ]; then case "$SHELL" in */csh|*/tcsh) ;; *) cur=$(cw_run "$SHELL" -lc "printf %s \\"\\$$name\\"" 2>/dev/null </dev/null) ;; esac; ' +
  'else cur=$(cw_run "$SHELL" -ic "printf %s \\"\\$$name\\"" 2>/dev/null </dev/null); fi; ' +
  'if [ -n "$cur" ]; then export "$name=$cur"; else echo "coderwriter: $name is not set" >&2; fi; fi ;; ' +
  'esac; ' +
  'pf=$(mktemp) || exit 1; python3 -I -c "$relay" "$up" "$pf" & rp=$!; ' +
  'trap \'kill $rp 2>/dev/null; rm -f "$pf"\' EXIT; trap \'exit 130\' INT TERM HUP; ' +
  'i=0; while [ ! -s "$pf" ] && [ $i -lt 100 ] && kill -0 $rp 2>/dev/null; do sleep 0.1; i=$((i+1)); done; ' +
  'port=$(cat "$pf" 2>/dev/null); ' +
  'if [ -z "$port" ]; then echo "coderwriter: the model relay did not start (is python3 installed?)" >&2; exit 1; fi; ' +
  '"$@" -c "$conf=\\"http://127.0.0.1:$port\\""';

function winCustomArgv(mode, name, file, up, conf, codexArgs) {
  const cfg = JSON.stringify({ mode, name, file, conf, argv: codexArgs });
  const script = [
    `$env:_CW_RUN = ${psQuote(cfg)}`,
    `$relay = ${psQuote(RELAY_PY)}`,
    `$up = ${psQuote(up)}`,
    `$py = $null`,
    `foreach ($c in @(@('py','-3'), @('python'), @('python3'))) {`,
    `  try { $v = (& $c[0] @($c[1..($c.Length-1)] + @('-c','import sys; print(sys.version_info[0])')) 2>$null); if ($LASTEXITCODE -eq 0 -and "$v".Trim() -eq '3') { $py = $c; break } } catch {}`,
    `}`,
    `if (-not $py) { [Console]::Error.WriteLine('coderwriter: python 3 is required for custom models'); exit 1 }`,
    `$a = @(); if ($py.Length -gt 1) { $a += $py[1..($py.Length-1)] }`,
    `$a += @('-I', '-c', $relay, $up, '--run')`,
    `& $py[0] @a; exit $LASTEXITCODE`,
  ].join("; ");
  return ["powershell", "-NoProfile", "-Command", script];
}

export function customArgv(m, extraCodexArgs = [], opts = {}) {
  const pid = providerId(m);
  const conf = [
    "-c", `model_providers.${pid}.name=${toml(m.name || m.model)}`,
    "-c", `model_providers.${pid}.wire_api="responses"`,
  ];
  if (m.key !== "none") conf.push("-c", `model_providers.${pid}.env_key=${toml(keyEnvName(m))}`);
  conf.push("-c", `model_provider=${toml(pid)}`, "-m", m.model);
  // ChatGPT app connectors (Canva, Drive, ...) add ~400 KB of tool schemas, far past a
  // local model's context, and memories need OpenAI's backend: neither applies here.
  conf.push("-c", "features.apps=false", "-c", "features.memories=false");
  // Codex's base_url is the relay's, known only once it listens: KEY_LOADER adds it.
  const mode = m.key === "none" || (m.key === "env" && !ENV_NAME.test(m.env ?? "")) ? "none" : m.key;
  const up = String(m.base_url).replace(/\/+$/, "");
  const confKey = `model_providers.${pid}.base_url`;
  const codexArgs = [...BASE_RUN.codex, ...conf, ...extraCodexArgs];
  if (opts.win) return winCustomArgv(mode, keyEnvName(m), keyFile(m), up, confKey, codexArgs);
  return ["sh", "-c", KEY_LOADER, "sh", mode, keyEnvName(m), keyFile(m), up, confKey, RELAY_PY, ...codexArgs];
}

// How each agent starts with no extra flags: Herdr's own commands for them.
export const BASE_RUN = { claude: ["claude"], codex: ["codex", "--no-daemon"], gemini: ["gemini"], antigravity: ["agy"] };

// Split a flags string like a shell would (quotes, backslashes), without running one.
export function splitArgs(text) {
  const out = [];
  let cur = null, quote = null;
  for (let i = 0; i < (text ?? "").length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < text.length) cur += text[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') { quote = ch; cur = cur ?? ""; }
    else if (ch === "\\" && i + 1 < text.length) { cur = (cur ?? "") + text[++i]; }
    else if (/\s/.test(ch)) { if (cur !== null) { out.push(cur); cur = null; } }
    else cur = (cur ?? "") + ch;
  }
  if (cur !== null) out.push(cur);
  return out;
}
export function joinArgs(args) {
  return args.map((a) => (a === "" ? "''" : /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}

// Herdr's own environment (started from a desktop launcher) lacks what the person's
// interactive shell adds to PATH, e.g. nvm's node. Agents' hooks and tools run via
// /bin/sh with the agent's PATH, so a Claude Code plugin hook calling `node` failed
// with "node: not found". This asks the person's shell for its PATH, merges it in front
// of ours (no duplicates, no empty entries), then execs the agent.
// - Login + interactive (-lic), so ~/.zprofile, ~/.bash_profile and rc files all count;
//   bash -lic skips ~/.bashrc when ~/.bash_profile doesn't source it, so bash also runs
//   -ic, and csh/tcsh (which take -l only alone) run -ic.
// - A POSIX `sh` child prints PATH, so fish's list-valued $PATH arrives colon-separated;
//   markers skip anything the rc files print.
// - Always detaches the interactive shell into a new session (setsid, or POSIX::setsid
//   via perl/python3 on macOS where `setsid` is absent) with a 5s SIGKILL timeout: an
//   interactive shell attached to the PTY calls tcsetpgrp() and steals the terminal's
//   foreground process group from `sh`, leaving the exec'd agent in the background. If no
//   detacher is available, fall back to non-interactive `-lc` so foreground is kept.
const PATH_LOADER = `
if [ -n "$SHELL" ]; then
  set -f
${DETACH_SH}
  _CW_PRINT='printf "\\n__CW_PATH__%s__CW_PATH__\\n" "$PATH"'; export _CW_PRINT
  cw_get() {
    cw_out=$(cw_run "$SHELL" "$1" 'sh -c "$_CW_PRINT"' 2>/dev/null </dev/null)
    printf '%s\\n' "$cw_out" | sed -n 's/^__CW_PATH__\\(.*\\)__CW_PATH__$/\\1/p' | tail -n 1
  }
  if [ "$cw_mode" = none ]; then
    case "$SHELL" in
      */csh|*/tcsh) cw_a=; cw_b= ;;
      *) cw_a=$(cw_get -lc); cw_b= ;;
    esac
  else
    case "$SHELL" in
      */bash) cw_a=$(cw_get -lic); cw_b=$(cw_get -ic) ;;
      */csh|*/tcsh) cw_a=$(cw_get -ic); cw_b= ;;
      *) cw_a=$(cw_get -lic); cw_b= ;;
    esac
  fi
  unset _CW_PRINT
  if [ -n "$cw_a$cw_b" ]; then
    cw_p=; cw_list=$(IFS=:; printf '%s\\n' $cw_a $cw_b $PATH)
    IFS='
'
    for cw_d in $cw_list; do
      case ":$cw_p:" in *":$cw_d:"*) ;; *) if [ -n "$cw_p" ]; then cw_p="$cw_p:$cw_d"; else cw_p=$cw_d; fi ;; esac
    done
    unset IFS
    PATH=$cw_p; export PATH
  fi
  set +f
fi
exec "$@"`;
export const withShellPath = (argv, opts = {}) => (!argv.length || isWin(opts.machine ?? null, opts.folder ?? null) ? argv : ["sh", "-c", PATH_LOADER, "sh", ...argv]);

// The argv a pair starts an agent with: its base command plus the person's flags, plus
// (with a role) that role's model and effort.
export function launchArgv(agent, role = null, opts = {}) {
  const extraAfter = opts.extra ?? [];
  if (agent.key === CMD) return [...splitArgs(agent.command ?? ""), ...extraAfter];
  const m = customModel(agent.key);
  // Custom models run Codex, so they take Codex's flags.
  if (m) return customArgv(m, [...splitArgs(prefs().flags.codex ?? ""), ...extraAfter], { win: Boolean(opts.win) });
  const base = BASE_RUN[agent.key] ?? agent.run;
  const extra = splitArgs(prefs().flags[agent.key] ?? "");
  return [...base, ...extra, ...tuneArgs(agent.key, role, extra, opts), ...extraAfter];
}
export function setPrefs(patch) { setShared(PREFS, { ...prefs(), autoDefault: 1, ...patch }); }

export function pairs() { return shared(PAIRS) ?? {}; }
export function pair(tab) { return pairs()[tab] ?? null; }
export function update(tab, patch) {
  const all = pairs();
  if (!all[tab] && !patch.tab) return;
  setShared(PAIRS, { ...all, [tab]: { ...(all[tab] ?? {}), ...patch } });
}
export function forget(tab) {
  const all = { ...pairs() };
  delete all[tab];
  setShared(PAIRS, all);
}

// One running job per pair; Stop bumps the generation so a job quits at its next step.
const gen = {};
const busy = {};
export function isBusy(tab) { return Boolean(busy[tab]); }
export function stop(tab) {
  gen[tab] = (gen[tab] ?? 0) + 1;
  busy[tab] = false;
  update(tab, { auto: false, phase: "stopped", pauseReason: null, note: "Stopped" });
}

class Cancelled extends Error {}

let sleepImpl = null;
export function setSleep(fn) { sleepImpl = fn; }
const sleep = (ms) => {
  if (sleepImpl) return Promise.resolve().then(() => sleepImpl(ms)).catch(() => fallbackSleep(ms));
  return fallbackSleep(ms);
};
const fallbackSleep = (ms) => {
  if (typeof setTimeout === "function") return new Promise((r) => setTimeout(r, ms));
  return isLocalWindows()
    ? exec("powershell", ["-NoProfile", "-Command", `Start-Sleep -Milliseconds ${Math.max(1, Math.round(ms))}`]).catch(() => null)
    : exec("sleep", [String(ms / 1000)]).catch(() => null);
};

function status(address) {
  const t = terminals().find((x) => x.address === address);
  if (!t) return { state: "gone", status: null };
  return { state: t.state, status: typeof t.status === "string" ? t.status : t.status?.state ?? null };
}

async function hcJson(args, timeout = 30000) {
  const r = await exec("hc", args, { timeout });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* text error */ }
  if (r.code !== 0 && !out) throw new Error((r.stderr || r.stdout || `hc ${args[0]} failed`).trim());
  return out ?? {};
}

// The agent has booted and is at its prompt (idle or done). A trust dialog or a
// login keeps it unreported: we keep waiting and say so, never press keys for it.
async function ready(tab, g, address, role) {
  let told = false;
  for (;;) {
    if (gen[tab] !== g) throw new Cancelled();
    const s = status(address);
    if (s.state === "gone" || s.state === "finished") throw new Error(`The ${role} (${address}) exited`);
    if (s.status === "idle" || s.status === "done" || s.status === "error") return;
    if (!told && (s.status === null || s.status === "blocked")) {
      told = true;
      update(tab, { note: `Waiting for the ${role} — answer its prompt if it shows one` });
    }
    await sleep(1000);
  }
}

// Wait until the agent stops working. Blocked means it needs the person: keep
// waiting (politely) until they answer. The turn counts as over only when the agent stays
// non-working for QUIET_TICKS consecutive 1 s checks, so brief dips between tool calls or
// sub-agent steps aren't mistaken for the end of its turn.
// The pair's time limit for one turn (p.turnLimit minutes, 0: none) counts working time
// only: while the agent waits for you ("blocked") the clock starts again. Over the limit,
// the job stops with a note; the agent itself goes on in its pane.
const QUIET_TICKS = 5;
async function settle(tab, g, address, role, since = Date.now()) {
  const limit = (pair(tab)?.turnLimit ?? 0) * 60000;
  let quiet = 0;
  for (;;) {
    if (gen[tab] !== g) throw new Cancelled();
    const s = status(address);
    if (s.state === "gone" || s.state === "finished") throw new Error(`The ${role} (${address}) exited`);
    if (s.status === "blocked") {
      update(tab, { note: `The ${role} needs you` });
      await sleep(2000);
      since = Date.now();
      quiet = 0;
      continue;
    }
    if (s.status !== "working") {
      quiet++;
      if (quiet >= QUIET_TICKS) return;
      await sleep(1000);
      continue;
    }
    quiet = 0;
    const left = limit ? limit - (Date.now() - since) : Infinity;
    if (left <= 0) {
      const mins = limit / 60000;
      notify({ title: `coderwriter: the ${role} is taking long`, body: `Over ${mins} min on one turn: paused. Its pane shows what it's doing.`,
        level: "warning", action: { name: "tab.select", args: { id: tab } } });
      const err = new Error(`The ${role} worked over ${mins} min on one turn: paused (it goes on in its pane; Review or Feedback carry on)`);
      err.pauseReason = `${mins}m turn limit`;
      throw err;
    }
    // `ended` means the wait ended; `reason: "exit"` means the program did.
    const secs = String(Math.max(5, Math.min(540, Math.ceil(left / 1000))));
    const w = await hcJson(["wait", "--json", "--timeout", secs, address], 600000);
    if (w.reason === "exit") throw new Error(`The ${role} (${address}) exited`);
  }
}

// Paste a message, press Enter and wait for that turn to end. Some agents take a couple of
// seconds to report "working" after paste, so if hc reports started: false we watch briefly
// and retry once before giving up (avoiding false Auto drop-outs).
async function say(tab, g, address, role, text) {
  await ready(tab, g, address, role);
  const since = Date.now(), limit = (pair(tab)?.turnLimit ?? 0) * 60;
  const secs = String(limit ? Math.max(5, Math.min(540, limit)) : 540);
  let r = await hcJson(["send", "--wait", "--json", "--timeout", secs, address, text], 600000);
  if (gen[tab] !== g) throw new Cancelled();
  if (r.started === false) {
    let working = false;
    for (let i = 0; i < 6; i++) {
      await sleep(1000);
      if (gen[tab] !== g) throw new Cancelled();
      const s = status(address);
      if (s.state === "gone" || s.state === "finished") throw new Error(`The ${role} (${address}) exited`);
      if (s.status === "working" || s.status === "blocked") { working = true; break; }
    }
    if (!working) {
      r = await hcJson(["send", "--wait", "--json", "--timeout", secs, address, text], 600000);
      if (gen[tab] !== g) throw new Cancelled();
      if (r.started === false) {
        const s = status(address);
        if (s.status !== "working" && s.status !== "blocked") {
          const err = new Error(`The ${role} did not take the message: ${r.reason ?? "not started"}`);
          err.pauseReason = "Send failed";
          throw err;
        }
      }
    }
  }
  if (r.wait?.reason === "exit") throw new Error(`The ${role} (${address}) exited`);
  if (gen[tab] !== g) throw new Cancelled();
  await settle(tab, g, address, role, since);
}

// Every brief that hands work on ends with this: in a long session an agent may end its
// turn while its sub-agents or background commands still run, or stop to ask whether to go
// on, and coderwriter would read a file that isn't written yet.
const FINISH = " Finish the whole job in this turn: if you start sub-agents or background commands, wait for them" +
  " before you end it, and don't stop to ask whether to go on.";

// The agent's turn ended but its file is missing (or, with `verdict`, has no VERDICT line):
// remind it once, then read again. read() gives the result, bad(result) says it's missing.
async function remind(tab, g, address, role, file, read, bad, verdict = null) {
  const first = await read();
  if (!bad(first)) return first;
  if (gen[tab] !== g) throw new Cancelled();
  update(tab, { note: `The ${role} ended its turn without ${file}: reminding it once` });
  await say(tab, g, address, role, `Your turn ended, but ${file} is ${verdict ? "missing or has no VERDICT line" : "missing"}. ` +
    `If sub-agents or background commands of yours are still running, wait for them. Then write ${file} as asked` +
    (verdict ? `: the first line exactly "VERDICT: ${verdict[0]}" or "VERDICT: ${verdict[1]}", then the numbered findings` : "") +
    `. Then stop.`);
  return read();
}
async function exists(p, rel) {
  try { return (await readTextFile(join(p.folder, rel), where(p))) != null; } catch { return false; }
}

// A new conversation for an agent: /clear on Claude Code, Gemini CLI and Antigravity
// (agy). Codex keeps its conversation: its /new stops at a question in a git repo
// ("Where should the new conversation run?"), which the next brief would be typed into.
// Its brief and the files in .coderwriter/ carry what it needs, so each subtask of a
// long plan starts from a clean context rather than one compacted again and again. Not
// clearing is never fatal.
// hc wraps a message sent from inside a terminal as <hc from="…">…</hc>, which makes a slash
// command a plain prompt the agent answers, so the command goes as from no terminal. It
// starts no turn (hc reports started: false), so there is no turn to wait for: give the
// agent a moment, then wait until it's at its prompt again.
const CLEAR = { claude: "/clear", gemini: "/clear", antigravity: "/clear" };
const SEND_COMMAND = 'unset HC_TERMINAL_ID HC_SCOPE; exec hc send --json "$1" "$2"';
async function fresh(tab, g, who, role) {
  const cmd = CLEAR[who?.agent];
  if (!cmd || !who.t) return;
  await ready(tab, g, who.t, role);
  const r = isLocalWindows()
    ? await ps('param($t,$c) Remove-Item Env:HC_TERMINAL_ID,Env:HC_SCOPE -ErrorAction SilentlyContinue; & hc send --json $t $c; exit $LASTEXITCODE', [who.t, cmd], { timeout: 30000 }).catch(() => null)
    : await exec("sh", ["-c", SEND_COMMAND, "sh", who.t, cmd], { timeout: 30000 }).catch(() => null);
  if (gen[tab] !== g) throw new Cancelled();
  if (r?.code !== 0) { update(tab, { note: `Could not clear the ${role}'s conversation: it keeps it` }); return; }
  await sleep(2000);
  await ready(tab, g, who.t, role);
}

// ---- review skills ----------------------------------------------------------------
// The Ponytail review lens for every round, and two audits the reviewer can run once a
// round is approved. coderwriter installs nothing: it finds a skill's SKILL.md on the
// pair's machine (project, user or plugin folders of Claude Code, Codex and the skills
// CLI) and hands the reviewer its path, so it works whichever agent reviews.
const PONYTAIL = "Claude Code: /plugin marketplace add DietrichGebert/ponytail, then /plugin install ponytail@ponytail. " +
  "Codex: codex plugin marketplace add DietrichGebert/ponytail, then codex plugin add ponytail@ponytail";
export const SKILLS = {
  lens: { skill: "ponytail-review", name: "Ponytail review", install: PONYTAIL },
  security: { skill: "security-audit", name: "Security audit", by: "Cloudflare's security-audit skill",
    install: "npx skills add https://github.com/cloudflare/security-audit-skill --skill security-audit --global" },
  ponytail: { skill: "ponytail-audit", name: "Ponytail code audit", by: "Ponytail's ponytail-audit skill", install: PONYTAIL },
};
export const AUDITS = ["security", "ponytail"];
// shortcut: the first match wins, so of several cached plugin versions the lexically first is used.
const FIND_SKILL = 'for n in "$@"; do for f in ".claude/skills/$n/SKILL.md" ".agents/skills/$n/SKILL.md" ".agent/skills/$n/SKILL.md" ".codex/skills/$n/SKILL.md" ".gemini/skills/$n/SKILL.md" ' +
  '"$HOME/.claude/skills/$n/SKILL.md" "$HOME/.agents/skills/$n/SKILL.md" "$HOME/.codex/skills/$n/SKILL.md" "$HOME/.gemini/skills/$n/SKILL.md" "$HOME/.gemini/config/skills/$n/SKILL.md" ' +
  '"$HOME"/.claude/plugins/cache/*/*/*/skills/"$n"/SKILL.md "$HOME"/.codex/plugins/cache/*/*/*/skills/"$n"/SKILL.md; do ' +
  'if [ -f "$f" ]; then case "$f" in /*) ;; *) f="$PWD/$f" ;; esac; printf "%s\\t%s\\n" "$n" "$f"; break; fi; done; done';
const WIN_FIND_SKILL = '$cwd=(Get-Location).Path; foreach($n in $args){ $hit=$null; ' +
  'foreach($p in @((Join-Path $cwd ".claude/skills/$n/SKILL.md"),(Join-Path $cwd ".agents/skills/$n/SKILL.md"),(Join-Path $cwd ".agent/skills/$n/SKILL.md"),(Join-Path $cwd ".codex/skills/$n/SKILL.md"),(Join-Path $cwd ".gemini/skills/$n/SKILL.md"),' +
  '(Join-Path $HOME ".claude/skills/$n/SKILL.md"),(Join-Path $HOME ".agents/skills/$n/SKILL.md"),(Join-Path $HOME ".codex/skills/$n/SKILL.md"),(Join-Path $HOME ".gemini/skills/$n/SKILL.md"),(Join-Path $HOME ".gemini/config/skills/$n/SKILL.md"))){ ' +
  'if(Test-Path -LiteralPath $p -PathType Leaf){ $hit=$p; break } } ' +
  'if(-not $hit){ foreach($g in @((Join-Path $HOME ".claude/plugins/cache/*/*/*/skills/$n/SKILL.md"),(Join-Path $HOME ".codex/plugins/cache/*/*/*/skills/$n/SKILL.md"))){ ' +
  '$m=Get-ChildItem -Path $g -File -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -First 1; if($m){ $hit=$m.FullName; break } } } ' +
  'if($hit){ Write-Output "$n`t$hit" } }';
// { lens, security, ponytail }: each skill's SKILL.md path, or null.
export async function findSkills(folder, machine) {
  const names = Object.values(SKILLS).map((s) => s.skill);
  const opts = { cwd: folder, timeout: 10000, ...(machine ? { on: machine } : {}) };
  const r = isWin(machine, folder)
    ? await ps(WIN_FIND_SKILL, names, opts).catch(() => null)
    : await exec("sh", ["-c", FIND_SKILL, "sh", ...names], opts).catch(() => null);
  const at = Object.fromEntries(linesOf(r?.stdout).filter(Boolean).map((l) => { const i = l.indexOf("\t"); return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : null; }).filter(Boolean));
  return Object.fromEntries(Object.entries(SKILLS).map(([k, s]) => [k, at[s.skill] ?? null]));
}
// Ask (a dialog) whether to audit the pair now. The dialog sends the answer back to the
// bar as "coderwriter.audit", which calls audit().
export function askAudit(tab) {
  openOverlay({ mod: "coderwriter", kind: "dialog", width: 560, height: 440, props: { role: "audit", tab } });
}

export function writerBrief(task, teamOrOpts = false) {
  const opts = typeof teamOrOpts === "boolean" ? { team: teamOrOpts } : (teamOrOpts ?? {});
  const { team = false, testCmd = "", lens = false, oneShot = false, constraints = "" } = opts;
  const guard = ` Before ending your turn: keep edits strictly scoped to the task, inspect \`git status\` and \`git diff --stat\` to make sure nothing unrelated was modified or deleted, never run \`git commit\`, \`git push\`, or \`git reset --hard\`, and never delete or skip existing tests to make tests pass.`;
  const check = testCmd ? ` Run \`${testCmd}\` before finishing and make sure it passes.` : "";
  const extra = constraints ? ` Constraints / do not touch: ${constraints}.` : "";
  if (team) return `You are the CODER in a team: a tester and a reviewer check your work.\n\n${task}\n\n(Make the change in this folder and leave it uncommitted.${extra}` +
    ` When you finish, and after every fix, write what you changed and why, and how you checked it, to ${CODER_NOTES}.` +
    ` A tester writes and runs the tests: don't edit test files; if you think a test is wrong, say why in ${CODER_NOTES}.` +
    `${check}${guard} Then the team checks your work (tests, then review); everything that fails comes back to you in one note, ${REVIEW_DIR}/review-<n>.md.${FINISH})`;
  const mode = oneShot
    ? ` This is a ONE-SHOT run: read the relevant code and conventions first, plan the minimal complete change, handle edge cases, and self-verify everything in this single turn.`
    : "";
  const rubric = lens
    ? ` Your change will be reviewed for correctness, safety, edge cases, tests, performance, and lean minimal diff (Ponytail review): meet that bar on the first pass.`
    : "";
  return `${task}\n\n(You are the WRITER in a writer/reviewer pair. Make the change in this folder and leave it uncommitted.${extra}${mode}${rubric}${check}${guard}` +
    ` A reviewer agent reads your uncommitted changes; its reviews arrive as ${REVIEW_DIR}/review-<n>.md.${FINISH})`;
}
// out: where the review goes and its verdict words (a team stage writes PASS / FAIL).
export function reviewBrief(p, round, lens = null, out = { file: `${REVIEW_DIR}/review-${round}.md`, ok: "APPROVED", no: "CHANGES_REQUESTED" }) {
  const file = out.file;
  const cp = p.checkpoints ?? {}, base = cp[0], now = cp[round], prev = cp[round - 1];
  const sub = subtaskScope(p, round);
  const scope = !sub ? "" : ` ${doneBefore(sub)}: review only this subtask's change` +
    (sub.base && now ? `, \`git diff ${sub.base} ${now}\` (snapshots that include untracked files)` : "") + ".";
  const final = isFinal(p), body = out.criteria ? subtaskBody(p) : "";
  const crit = body ? ` Check the change against the subtask as the PM planned it, and that its "Done when:" holds:\n\n${quoted(body)}\n\n` : "";
  const constraints = p.constraints ? ` Respect these user constraints (flag any violation): ${p.constraints}.` : "";
  const snaps = !now || (final && firstRound(p, round)) ? "" : round > 1 && prev && !firstRound(p, round)
    ? ` Since your round ${round - 1} review the writer changed \`git diff ${prev} ${now}\`: start there and check the findings of ${REVIEW_DIR}/review-${round - 1}.md were addressed.` +
      (base && !final ? ` The whole change${sub ? " so far, earlier subtasks included," : ""} is \`git diff ${base} ${now}\`.` : "")
    : base ? ` The whole change${sub ? " so far, earlier subtasks included," : ""} is \`git diff ${base} ${now}\` (snapshots that include untracked files).` : "";
  const t = p.tests;
  const tests = t?.round !== round ? "" : t.state === "pass" ? ` The tests (\`${t.cmd}\`) pass.`
    : t.state === "fail" ? ` The tests (\`${t.cmd}\`) fail; that is reported to the writer already, so don't repeat it.` : "";
  const notes = p.kind === "team" ? ` The writer's own notes on the change: ${REVIEW_DIR}/round-${round}/coder.md (if it wrote them).` : "";
  const who = p.kind === "team" ? `You are the REVIEWER in a team (round ${round}).` : `You are the REVIEWER in a writer/reviewer pair (round ${round}).`;
  const verdictRule = ` Check for regressions, broken callers, and accidental deletions or weakened/skipped tests.` +
    ` Return "VERDICT: ${out.no}" ONLY for real defects (unmet requirements, bugs, regressions, broken existing behavior, missing error handling on real paths, or security issues);` +
    ` put minor style nits or optional refactors under a "Non-blocking notes:" section while still returning "VERDICT: ${out.ok}".`;
  return who + (out.focus ?? "") +
    (taskText(p) ? ` The writer's task: ${taskText(p)}.` : "") + constraints + crit +
    ` Review the writer's uncommitted changes in this folder (git status, git diff, untracked files; ignore ${REVIEW_DIR}/).` +
    (final ? finalFocus(p, round, out.check ?? "quality") : "") + scope + snaps + tests + notes +
    (lens ? ` Review with the ponytail-review skill: read ${lens} and follow its method, but write the file in the format below.` : "") +
    verdictRule +
    ` Do not edit project files. Write your review to ${file}: the first line exactly "VERDICT: ${out.ok}" or "VERDICT: ${out.no}",` +
    ` then numbered findings, most important first, each with the file and what to change.` + FINISH + ` Then stop.`;
}
// An audit round: the selected audit skills over the whole repository, one review file.
export function auditBrief(p, round, kinds, found) {
  const file = `${REVIEW_DIR}/review-${round}.md`;
  const steps = kinds.map((k) => k === "security"
    ? ` Security audit: read ${found.security} (Cloudflare's security-audit skill) and follow it on this repository;` +
      ` keep its working files in ${REVIEW_DIR}/security-audit/, not in your home folder, and if you cannot run sub-agents run its phases yourself.`
    : ` Code audit: read ${found.ponytail} (the ponytail-audit skill) and follow it on this repository.`).join("");
  const heads = kinds.map((k) => `"## ${SKILLS[k].name}"`).join(" and ");
  return `You are the REVIEWER in a writer/reviewer pair.` +
    (p.verdict === "approved" ? ` Your reviews approved the writer's change; now audit the code (round ${round}).` : ` Audit the code (round ${round}).`) +
    (p.task ? ` The writer's task was: ${p.task.replace(/\s+/g, " ")}.` : "") +
    ` Cover the whole repository, starting with the files the change touches (git status, git diff; ignore ${REVIEW_DIR}/).` + steps +
    ` Do not edit project files. Write the result to ${file}: the first line exactly "VERDICT: APPROVED" (nothing that must be fixed)` +
    ` or "VERDICT: CHANGES_REQUESTED", then a ${heads} section, each with numbered findings, most important first,` +
    ` each with the file and what to change.` + FINISH + ` Then stop.`;
}
export function feedbackBrief(p) {
  const round = p.round;
  const again = (p.repeats ?? []).length
    ? ` These were raised in round ${round - 1} too and are still open: ${p.repeats.map((f) => `"${short(f, 140)}"`).join("; ")}. ` +
      `Fix them properly this time, or explain why you won't.`
    : "";
  const extra = p.constraints ? ` Constraints / do not touch: ${p.constraints}.` : "";
  if (p.kind === "team") {
    const failed = Object.entries(p.stageResults ?? {}).filter(([, r]) => r === "fail").map(([id]) => STAGES[id]?.name ?? id);
    return restoredNote(p) + `You are the CODER in a team${taskText(p) ? `; your task: ${taskText(p)}` : ""}. ` +
      `Round ${round}: ${failed.length ? failed.join(", ") + " failed" : "changes requested"}.${extra} ` +
      `Everything to fix is in ${REVIEW_DIR}/review-${round}.md (each check's full report is in ${REVIEW_DIR}/round-${round}/). ` +
      `Address every finding (push back in your reply if you disagree with one).${again} ` +
      `Fix the code, not the tests: test files are the tester's; if a test is wrong, say why in ${CODER_NOTES}. ` +
      `Then update ${CODER_NOTES} with what you changed. Keep the changes uncommitted.${FINISH}`;
  }
  return restoredNote(p) + `You are the WRITER in a writer/reviewer pair${taskText(p) ? `; your task: ${taskText(p)}` : ""}.${extra} ` +
    `The reviewer's round ${round} review is in ${REVIEW_DIR}/review-${round}.md. Read it and address every finding ` +
    `(push back in your reply if you disagree with one).${again} Keep the changes uncommitted.${FINISH}`;
}

function where(p) { return p.machine ? { on: p.machine } : {}; }
const join = joinPath;
function gitExec(p, args, timeout = 30000) {
  return exec("git", args, { cwd: p.folder, timeout, ...where(p) });
}
const pairIsWin = (p) => isWin(p?.machine ?? null, p?.folder ?? null);

async function verdictOf(p, round) {
  const path = join(p.folder, `${REVIEW_DIR}/review-${round}.md`);
  let text = null;
  try { text = await readTextFile(path, where(p)); } catch { text = null; }
  if (text == null) return { verdict: "missing", summary: `No ${REVIEW_DIR}/review-${round}.md`, text: null };
  const m = /VERDICT:\s*(APPROVED|CHANGES[_ ]REQUESTED|INCOMPLETE)/i.exec(text);
  const verdict = !m ? "unknown" : /^APPROVED$/i.test(m[1]) ? "approved" : /^INCOMPLETE$/i.test(m[1]) ? "incomplete" : "changes";
  const findings = findingsOf(text).length;
  return { verdict, text, summary: verdict === "approved" ? "Pass (ready to approve)" : verdict === "incomplete" ? "Incomplete review" : verdict === "changes" ? `${findings} finding${findings === 1 ? "" : "s"}` : "No verdict line" };
}

// ---- team pipeline ----------------------------------------------------------------
// A team (p.kind === "team") checks a round with a pipeline of stages, run one after
// another and all of them even when one fails. Each stage reports PASS or FAIL with
// numbered findings in .coderwriter/round-<n>/<stage>.md; coderwriter folds the reports
// into .coderwriter/review-<n>.md (failures in full, passes as one line), so the Reviews
// panel, Feedback, repeat detection and snapshots work exactly as for a pair.
export const CODER_NOTES = `${REVIEW_DIR}/coder.md`;
export const STAGES = {
  tester: { name: "Tester", role: "tester", brief: testerBrief }, // writes and runs the tests
  tests: { name: "Tests", run: testsStage },          // the folder's test command (no agent)
  quality: { name: "Quality", role: "reviewer", brief: qualityBrief },   // Ponytail's review, PASS / FAIL
  security: { name: "Security", role: "reviewer", brief: securityBrief }, // this change only, PASS / FAIL
  review: { name: "Review", role: "reviewer", brief: (p, round, file, found) =>  // teams from before the split
    reviewBrief(p, round, p.lens ? found.lens : null, { file, ok: "PASS", no: "FAIL" }) },
  guard: { name: "Test files" },                      // the coder edited tests (computed, not run)
};
// Test files by their usual names: tests/, test/, __tests__/, spec/ folders, *.test.* / *.spec.*,
// *_test.go, test_*.py, *_test.py. shortcut: by name only; a project with other names isn't guarded.
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]*\.py$|_test\.(go|py)$/;
// Test files the coder changed since the tester's last run (its files were snapshotted then).
async function coderTouchedTests(p, round) {
  const from = p.tested?.[round - 1], to = p.checkpoints?.[round];
  if (!from || !to) return [];
  const r = await gitExec(p, ["diff", "--name-only", from, to]).catch(() => null);
  return linesOf(r?.stdout).filter((f) => f && TEST_PATH.test(f));
}
// The tester goes first so the test command, run next, includes the tests it wrote.
export const teamStageIds = (tester) => [...(tester ? ["tester"] : []), "tests", "quality", "security"];
const MAX_SECTION = 20000; // characters of a failed stage's report copied into review-<n>.md
export function teamStages(p) {
  return (p.stages ?? ["tests", "review"]).filter((id) => STAGES[id] && (id !== "tests" || pairTestCommand(p)));
}
// The agent playing a role: the pair's writer / reviewer, or one of p.roles (tester, pm…).
const roleOf = (p, role) => p.roles?.[role] ?? p[role] ?? null;

async function sh(p, script, args = [], timeout = 30000) {
  return exec("sh", ["-c", script, "sh", ...args], { cwd: p.folder, timeout, ...where(p) });
}
async function writeRepoFile(p, rel, content, { append = false } = {}) {
  if (!pairIsWin(p)) {
    const r = await sh(p, 'mkdir -p "$(dirname "$1")" && if [ "$3" = 1 ]; then printf "%s" "$2" >> "$1"; else printf "%s" "$2" > "$1"; fi',
      [rel, content, append ? "1" : "0"]);
    return r.code === 0 ? { ok: true } : { ok: false, err: (r.stderr || "").trim() };
  }
  const abs = join(p.folder, rel);
  const slash = abs.replace(/\\/g, "/").lastIndexOf("/");
  const parent = slash > 0 ? abs.slice(0, slash) : "";
  if (!p.machine) {
    try {
      if (parent) {
        const mk = await ps('param($d) [IO.Directory]::CreateDirectory($d) | Out-Null', [parent], { timeout: 10000 });
        if (mk.code !== 0) return { ok: false, err: (mk.stderr || "could not create folder").trim() };
      }
      const existing = await readTextFile(abs);
      await writeTextFile(abs, append && existing != null ? existing + content : content, existing);
      return { ok: true };
    } catch (e) {
      return { ok: false, err: String(e.message ?? e) };
    }
  }
  const r = await ps('param($f,$t,$a) $d=[IO.Path]::GetDirectoryName($f); if($d){[IO.Directory]::CreateDirectory($d)|Out-Null}; $enc=[Text.UTF8Encoding]::new($false); if($a -eq "1"){[IO.File]::AppendAllText($f,$t,$enc)}else{[IO.File]::WriteAllText($f,$t,$enc)}',
    [abs, content, append ? "1" : "0"], { cwd: p.folder, timeout: 30000, ...where(p) });
  return r.code === 0 ? { ok: true } : { ok: false, err: (r.stderr || "").trim() };
}
async function prepareRepoFile(p, rel) {
  if (!pairIsWin(p)) return sh(p, 'mkdir -p "$(dirname "$1")" && rm -f "$1"', [rel]);
  return ps('param($f) $d=[IO.Path]::GetDirectoryName($f); if($d){[IO.Directory]::CreateDirectory($d)|Out-Null}; Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue',
    [join(p.folder, rel)], { cwd: p.folder, timeout: 10000, ...where(p) });
}
async function copyRepoFile(p, srcRel, dstDirRel, dstName) {
  if (!pairIsWin(p)) return sh(p, 'mkdir -p "$1" && if [ -f "$2" ]; then cp "$2" "$1/$3"; fi', [dstDirRel, srcRel, dstName]);
  return ps('param($d,$s,$n) [IO.Directory]::CreateDirectory($d)|Out-Null; if(Test-Path -LiteralPath $s -PathType Leaf){ Copy-Item -LiteralPath $s -Destination (Join-Path $d $n) -Force }',
    [join(p.folder, dstDirRel), join(p.folder, srcRel), dstName], { cwd: p.folder, timeout: 10000, ...where(p) });
}
async function removeRepoFiles(p, rels) {
  if (!rels.length) return;
  if (!pairIsWin(p)) return sh(p, 'rm -f "$@"', rels);
  return ps('foreach($f in $args){ Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }',
    rels.map((r) => join(p.folder, r)), { cwd: p.folder, timeout: 10000, ...where(p) });
}
async function cleanRoundFiles(p) {
  if (!pairIsWin(p)) return sh(p, 'rm -rf "$1"/review-*.md "$1"/tests-*.txt "$1"/round-* "$1"/handover.md "$1"/commit.md 2>/dev/null || true', [REVIEW_DIR]);
  return ps('param($d) if(Test-Path -LiteralPath $d -PathType Container){ foreach($pat in @("review-*.md","tests-*.txt","round-*","handover.md","commit.md")){ Get-ChildItem -LiteralPath $d -Filter $pat -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue } }',
    [join(p.folder, REVIEW_DIR)], { cwd: p.folder, timeout: 15000, ...where(p) });
}
// A stage report: pass / fail, or missing / unknown (no file, no verdict line).
async function readStage(p, rel) {
  let text = null;
  try { text = await readTextFile(join(p.folder, rel), where(p)); } catch { text = null; }
  const m = /VERDICT:\s*(PASS|FAIL|APPROVED|CHANGES[_ ]REQUESTED)/i.exec(text ?? "");
  const state = text == null ? "missing" : !m ? "unknown" : /^(PASS|APPROVED)$/i.test(m[1]) ? "pass" : "fail";
  return { state, text, file: rel };
}

async function testsStage(tab, g, round) {
  const pass = await runTests(tab, round);
  const p = pair(tab), t = p.tests ?? {};
  if (pass) return { state: "pass", text: null, file: t.file };
  let text = null;
  try { text = await readTextFile(join(p.folder, t.file), where(p)); } catch { text = null; }
  const tail = text == null ? "" : linesOf(text.replace(/\s+$/, "")).slice(-60).join("\n").trimEnd();
  const why = t.error ?? `exit code ${t.code}`;
  return { state: "fail", file: t.file,
    text: `1. The test command \`${t.cmd}\` fails (${why}); full output in ${t.file}. Fix the code, not the tests.\n\n` +
      (tail.trim() ? "Last lines of the output:\n\n```\n" + tail + "\n```" : "It printed nothing.") };
}

// Quality and Security are the reviewer's two checks, one message each, in that order.
export function qualityBrief(p, round, file, found) {
  return reviewBrief(p, round, found.lens, { file, ok: "PASS", no: "FAIL", check: "quality", criteria: true,
    focus: " This is the QUALITY check: does the change do what the task asks, correctly (edge cases, errors, callers it breaks)," +
      " and is it clear, lean and in the style of the codebase? A security check follows and the tester owns the tests: leave those to them." });
}
export function securityBrief(p, round, file, found) {
  return reviewBrief(p, round, null, { file, ok: "PASS", no: "FAIL", check: "security",
    focus: " This is the SECURITY check, of this change only (the quality check is done): untrusted input reaching SQL, a shell," +
      " file paths, templates or HTML (injection, path traversal, XSS); authentication and authorization; secrets in code, logs or errors;" +
      " unsafe deserialization; SSRF; CSRF; weak or home-made crypto; new dependencies; data leaking to the wrong user." +
      " Report only real issues, each with a concrete way to exploit it; no style, no maybes. PASS when there is none." +
      (found.security ? ` Read ${found.security} (Cloudflare's security-audit skill) for its principles and anti-patterns, but don't run` +
        ` its phases: this is a review of the change, and the full audit is offered once the work is approved.` : "") });
}

export function testerBrief(p, round, file) {
  const touched = (p.touchedTests ?? []).length
    ? ` The coder changed test files since your last run (not allowed): ${p.touchedTests.join(", ")}. Check them: keep what is right, put back what isn't.` : "";
  const cp = p.checkpoints ?? {}, base = cp[0], now = cp[round], prev = cp[round - 1];
  const sub = subtaskScope(p, round);
  const scope = !sub ? "" : ` ${doneBefore(sub)}. Tests from earlier subtasks stay and must keep passing; write tests for this subtask's change` +
    (sub.base && now ? `, \`git diff ${sub.base} ${now}\`` : "") + ".";
  const final = isFinal(p), body = subtaskBody(p);
  const crit = body ? ` The subtask as the PM planned it; test what its "Tests:" asks for and that its "Done when:" holds:\n\n${quoted(body)}\n\n` : "";
  const since = round > 1 && prev && now && !firstRound(p, round) ? ` Since round ${round - 1} the coder changed \`git diff ${prev} ${now}\`.` : "";
  const whole = final && firstRound(p, round) ? "" : base && now ? ` The whole change${sub ? " so far, earlier subtasks included," : ""} is \`git diff ${base} ${now}\`.` : "";
  const cmd = pairTestCommand(p);
  return `You are the TESTER in a team (round ${round}).` +
    (taskText(p) ? ` The coder's task: ${taskText(p)}.` : "") + crit +
    ` The coder's uncommitted changes are in this folder (git status, git diff, untracked files; ignore ${REVIEW_DIR}/);` +
    ` its notes are in ${REVIEW_DIR}/round-${round}/coder.md (if it wrote them).` + (final ? finalFocus(p, round, "tester") : "") + scope + since + whole + touched +
    ` 1) Write or update unit tests and functional tests for what the change should do, in the project's own test framework and folders` +
    ` (none yet: use the usual one for the language and say so): the normal case, edge cases and the errors the task implies.` +
    (round > 1 && !firstRound(p, round) ? ` Keep your earlier tests; if the coder argues in its notes that one is wrong, check, and fix the test only if it is.` : "") +
    ` 2) Run your tests and the existing suite${cmd ? ` (the project's test command is \`${cmd}\`)` : ""}.` +
    ` Edit only test files, fixtures and test config; never change the code under test: when the code is wrong, that is a finding.` +
    ` Write your report to ${file}: the first line exactly "VERDICT: PASS" (every test passes and the change is covered) or "VERDICT: FAIL",` +
    ` then "Tests written:" and "Ran:" as bullet lists (commands and results), then numbered findings, most important first:` +
    ` for each failing test what it expects, what happens, and the file and line of the code at fault.` + FINISH + ` Then stop.`;
}

async function agentStage(tab, g, round, id, found) {
  const p = pair(tab), s = STAGES[id], who = roleOf(p, s.role);
  if (!who?.t) return { state: "missing", text: null, file: null, why: `no ${s.role} agent` };
  const file = `${REVIEW_DIR}/round-${round}/${id}.md`;
  await prepareRepoFile(p, file);
  const brief = s.brief(p, round, file, found);
  await say(tab, g, who.t, s.role, brief);
  return remind(tab, g, who.t, s.role, file, () => readStage(pair(tab), file),
    (r) => r.state === "missing" || r.state === "unknown", ["PASS", "FAIL"]);
}

function combine(round, results) {
  const bad = results.filter((r) => r.state === "missing" || r.state === "unknown");
  const failed = results.filter((r) => r.state === "fail");
  const head = bad.length ? "VERDICT: INCOMPLETE" : failed.length ? "VERDICT: CHANGES_REQUESTED" : "VERDICT: APPROVED";
  const mark = { pass: "✓", fail: "✗", missing: "?", unknown: "?" };
  const line = results.map((r) => `${STAGES[r.id].name} ${mark[r.state]}`).join(" · ");
  const parts = [head, "", `Round ${round}: ${line}`];
  for (const r of [...failed, ...bad, ...results.filter((x) => x.state === "pass")]) {
    const name = STAGES[r.id].name, at = r.file ? ` (${r.file})` : "";
    if (r.state === "pass") { parts.push("", `## ${name}: PASS${at}`); continue; }
    if (r.state !== "fail") { parts.push("", `## ${name}: no result${at}`, "", r.state === "missing" ? `No report${r.why ? `: ${r.why}` : ""}.` : "The report has no VERDICT line."); continue; }
    let body = (r.text ?? "").replace(/^.*VERDICT:.*$/m, "").trim();
    if (body.length > MAX_SECTION) body = body.slice(0, MAX_SECTION) + `\n\n… (cut here; the rest is in ${r.file})`;
    parts.push("", `## ${name}: FAIL${at}`, "", body);
  }
  return parts.join("\n") + "\n";
}

// One team round: snapshot, safety checks, the coder's notes, every stage, then review-<n>.md.
async function teamRound(tab, g) {
  let p = pair(tab);
  await settle(tab, g, p.writer.t, "writer");
  const gitCheck = await checkGitIntegrity(tab, "coder");
  if (gen[tab] !== g) throw new Cancelled();
  if (!gitCheck.ok) return pauseForSafety(tab, [gitCheck.reason], "git");
  const round = (p.round ?? 0) + 1;
  await checkpoint(tab, round);
  p = pair(tab);
  const safety = await checkDestruction(p, p.subtaskBase ?? p.checkpoints?.[0] ?? null, p.checkpoints?.[round] ?? null);
  if (gen[tab] !== g) throw new Cancelled();
  if (!safety.ok && safety.sig !== p.safetyAck) return pauseForSafety(tab, safety.issues, safety.sig);
  const ids = teamStages(p);
  await copyRepoFile(p, CODER_NOTES, `${REVIEW_DIR}/round-${round}`, "coder.md").catch(() => null);
  const touched = ids.includes("tester") ? await coderTouchedTests(p, round) : [];
  update(tab, { touchedTests: touched });
  const found = await findSkills(p.folder, p.machine);
  const wantsLens = ids.includes("quality") || (ids.includes("review") && p.lens);
  if (wantsLens && !found.lens && !p.lensWarned) {
    notify({ title: "coderwriter: Ponytail review not installed", body: `The quality check runs without it. ${SKILLS.lens.install}`, level: "warning" });
    update(tab, { lensWarned: true });
  }
  update(tab, { round, phase: "reviewing", verdict: null, repeats: [], stage: null, stageResults: touched.length ? { guard: "fail" } : {}, testFixes: 0,
    note: `Round ${round}: ${ids.map((id) => STAGES[id].name).join(" → ")}` });
  const results = touched.length ? [{ id: "guard", state: "fail", file: null,
    text: `1. You changed test files, which are the tester's: ${touched.join(", ")}. Put them back and fix the code instead; ` +
      `if a test is wrong, say why in ${CODER_NOTES} and the tester will look at it.` }] : [];
  let beforeReviewer = p.checkpoints?.[round] ?? null;
  for (const id of ids) {
    update(tab, { stage: id, note: `Round ${round}: ${STAGES[id].name}` });
    const r = STAGES[id].run ? await STAGES[id].run(tab, g, round) : await agentStage(tab, g, round, id, found);
    if (gen[tab] !== g) throw new Cancelled();
    if (STAGES[id].role === "reviewer") {
      const still = await guardReviewerEdits(tab, g, beforeReviewer, round);
      if (still.length) beforeReviewer = (await snapshot(pair(tab), `round-${round}-${id}-dirty`, `coderwriter: after ${id}`)) ?? beforeReviewer;
    }
    results.push({ id, ...r });
    update(tab, { stageResults: { ...(pair(tab).stageResults ?? {}), [id]: r.state } });
    if (id === "tester") {
      const sha = await snapshot(pair(tab), `round-${round}-tested`, `coderwriter: round ${round} after the tester`);
      if (sha) {
        update(tab, { tested: { ...(pair(tab).tested ?? {}), [round]: sha } });
        beforeReviewer = sha;
      }
    }
  }
  const postGit = await checkGitIntegrity(tab, "team");
  if (gen[tab] !== g) throw new Cancelled();
  if (!postGit.ok) return pauseForSafety(tab, [postGit.reason], "git");
  const file = `${REVIEW_DIR}/review-${round}.md`;
  const w = await writeRepoFile(pair(tab), file, combine(round, results));
  if (!w.ok) throw new Error(`Could not write ${file}: ${w.err}`);
  const v = await verdictOf(pair(tab), round);
  let repeats = [];
  if (v.verdict === "changes" && round - 1 > (p.taskStart ?? 0)) repeats = repeatedFindings((await verdictOf(pair(tab), round - 1)).text, v.text);
  const summary = results.map((r) => `${STAGES[r.id].name} ${r.state === "pass" ? "✓" : r.state === "fail" ? "✗" : "?"}`).join(" · ");
  const again = repeats.length ? ` · ${repeats.length} repeated from round ${round - 1}` : "";
  const unsure = v.verdict === "unknown" ? " · a check gave no result" : "";
  update(tab, { phase: "reviewed", stage: null, verdict: v.verdict, repeats, note: `Round ${round}: ${summary}${again}${unsure}` });
  return v.verdict;
}

// ---- the PM -----------------------------------------------------------------------
// A team with a PM: you give the PM the task, it writes .coderwriter/plan.md (subtasks as
// "## <n>. <title>"), you approve it in the Plan dialog, then coderwriter itself hands the
// subtasks to the coder one by one, each through the team's rounds until approved, and the
// PM writes .coderwriter/report.md at the end. The PM only plans and reports: the hand-offs
// are this code, so a confused agent can't derail them.
export const PLAN = `${REVIEW_DIR}/plan.md`, REPORT = `${REVIEW_DIR}/report.md`, DOCS = `${REVIEW_DIR}/docs.md`, HANDOVER = `${REVIEW_DIR}/handover.md`;
// What each approved subtask changed, and the coder's notes on it: written by coderwriter,
// read by agents whose conversation was cleared for the next subtask, and by the PM's report.
export const PROGRESS = `${REVIEW_DIR}/progress.md`;

// A team agent's standing role, given to Claude Code at launch (--append-system-prompt).
// It is part of the system prompt, so it outlasts the /clear before each subtask, which
// wipes every brief said in the conversation. Codex isn't cleared and keeps its briefs.
const TEAM = "a coderwriter team working in this folder: a PM plans, a CODER writes the code, a TESTER writes and runs the tests, " +
  "a REVIEWER checks quality and then security, and a DOCS WRITER may update the documentation at the end. " +
  "coderwriter, a program, hands the work around: each of its messages says what to do now and which files to read.";
const CLEARED = ` Your conversation is cleared before each new subtask of the PM's plan (${PLAN}). The subtasks approved before ` +
  `it are already in this folder, uncommitted, and ${PROGRESS} says what each one changed: read it when a message points you there.`;
const ALWAYS = " Always: finish the whole job in one turn (wait for your own sub-agents and background commands), write your file " +
  "where the message says, never run git commit, git push, or git reset --hard, never touch files outside this folder, and never wait for a person to tell you to go on.";
const PM_RULES = `You NEVER write code, edit project files, or spawn subagents, background agents, workflows, or swarms to execute work. ` +
  `You may only edit ${PLAN} (when planning) and ${REPORT} (when reporting). ` +
  `Your ONLY way to delegate work is writing ${PLAN} and stopping: coderwriter detects ${PLAN}, opens the Plan dialog for the user to approve, ` +
  `and hands each subtask to the separate CODER, TESTER, and REVIEWER panes. ` +
  `If the user says "go ahead", "start", "proceed", or "implement it" in your pane, do NOT implement anything or spawn agents—write or update ` +
  `${PLAN}, stop, and tell them to click "Approve & start" in the Plan dialog.`;
const PAIR = "a coderwriter writer/reviewer pair working in this folder: a WRITER makes the changes and leaves them uncommitted, " +
  `and a REVIEWER checks them each round and writes its verdict and findings to ${REVIEW_DIR}/review-<n>.md. ` +
  "coderwriter, a program, hands the work between you.";
export const PAIR_CHARTERS = {
  writer: `You are the WRITER in ${PAIR} You make the changes in this folder and leave them uncommitted. ` +
    `Keep edits strictly scoped to the task: never delete or rewrite unrelated files, and never delete or skip existing tests to make tests pass. ` +
    `After each review, read ${REVIEW_DIR}/review-<n>.md and address its findings.` + ALWAYS,
  reviewer: `You are the REVIEWER in ${PAIR} Each round you review the writer's uncommitted changes and write your verdict and ` +
    `numbered findings to ${REVIEW_DIR}/review-<n>.md. You NEVER edit project files (you may only write inside ${REVIEW_DIR}/).` + ALWAYS,
};
export const CHARTERS = {
  writer: `You are the CODER in ${TEAM} You make the changes in this folder and leave them uncommitted. Test files belong to the ` +
    `tester: never edit them; if one is wrong, say why in ${CODER_NOTES}. Keep edits strictly scoped and never delete or rewrite unrelated files. ` +
    `After every turn write to ${CODER_NOTES} what you changed and why, and how you checked it. Build on the earlier subtasks' work; don't redo or revert it.` + ALWAYS + CLEARED,
  tester: `You are the TESTER in ${TEAM} You write and run unit and functional tests for the coder's change. Edit only test ` +
    `files, fixtures and test config, never the code under test: a bug in it is a finding in your report. Tests from earlier ` +
    `subtasks stay and must keep passing.` + ALWAYS + CLEARED,
  reviewer: `You are the REVIEWER in ${TEAM} Each round you check the coder's uncommitted change, one message for quality and ` +
    `one for security. Never edit project files. Review the current subtask's change: earlier subtasks were approved already.` + ALWAYS + CLEARED,
  pm: `You are the PM in ${TEAM} You plan (${PLAN}) and, when everything is approved, report (${REPORT}). ${PM_RULES}`,
  docs: `You are the DOCS WRITER in ${TEAM} Once the work is approved you update the documentation to match it. ` +
    `Edit documentation only, never code or tests.` + ALWAYS,
};
// Antigravity (agy) loads custom agents from ~/.gemini/config/agents/<name>/agent.md.
// For the PM role, an explicit tool allowlist removes invoke_subagent / define_subagent /
// swarm / run_workflow while keeping file, command, web and question tools, and puts
// CHARTERS.pm in its persistent system prompt.
const AGY_PM_AGENT = "coderwriter-pm";
const AGY_PM_MD = [
  "---",
  `name: ${AGY_PM_AGENT}`,
  "description: Coderwriter team PM (planner and reporter only; never writes code or spawns subagents).",
  "tools:",
  "  - read_file",
  "  - write_file",
  "  - edit_file",
  "  - run_command",
  "  - search_web",
  "  - ask_question",
  "mainAgent: true",
  "subagent: false",
  "---",
  "",
  CHARTERS.pm,
  "",
].join("\n");
async function ensureAgyPmAgent(machine, folder = null) {
  if (isWin(machine, folder)) {
    if (!machine) {
      try {
        const dir = join(home(), `.gemini/config/agents/${AGY_PM_AGENT}`);
        const mk = await ps('param($d) [IO.Directory]::CreateDirectory($d) | Out-Null', [dir], { timeout: 10000 });
        if (mk.code !== 0) return false;
        const file = join(dir, "agent.md");
        const before = await readTextFile(file);
        await writeTextFile(file, AGY_PM_MD, before);
        return true;
      } catch { return false; }
    }
    const r = await ps('param($n,$c) $d=Join-Path $HOME ".gemini/config/agents/$n"; [IO.Directory]::CreateDirectory($d)|Out-Null; [IO.File]::WriteAllText((Join-Path $d "agent.md"),$c,[Text.UTF8Encoding]::new($false))',
      [AGY_PM_AGENT, AGY_PM_MD], { timeout: 10000, on: machine }).catch(() => null);
    return r?.code === 0;
  }
  const script = 'dir="$HOME/.gemini/config/agents/$1"; mkdir -p "$dir" && printf "%s" "$2" > "$dir/agent.md"';
  const r = await exec("sh", ["-c", script, "sh", AGY_PM_AGENT, AGY_PM_MD], { timeout: 10000, ...(machine ? { on: machine } : {}) }).catch(() => null);
  return r?.code === 0;
}
const REVIEW_CHARTER = `You are a CODE REVIEWER helping a developer review a teammate's pull request or branch in this folder. ` +
  `Inspect the requested git diff and verify callers, types, and existing behavior in the codebase before reporting issues. ` +
  `Write constructive, concrete, evidence-backed findings with exact file:line references suitable for sharing with a fellow developer. ` +
  `You NEVER edit project files (you may only write your review report inside ${REVIEW_DIR}/).` + ALWAYS;

export function charterArgs(key, role, opts = {}) {
  const team = opts.team ?? true;
  const charter = opts.review ? REVIEW_CHARTER : (team ? CHARTERS : PAIR_CHARTERS)[role];
  if (!charter) return [];
  if (key === "claude") {
    return ["--append-system-prompt", charter, ...(team && role === "pm" ? ["--disallowedTools", "Agent,Task"] : [])];
  }
  if (key === "codex" || isCustom(key)) {
    return ["-c", `developer_instructions=${toml(charter)}`, ...(team && role === "pm" ? ["-c", "features.multi_agent=false"] : [])];
  }
  if (team && key === "antigravity" && role === "pm" && opts.agyPmAgent && !flagValue(splitArgs(prefs().flags.antigravity ?? ""), ["--agent"])) {
    return ["--agent", AGY_PM_AGENT];
  }
  return [];
}

// The current subtask of a running plan after the first, for briefs to agents cleared
// before it: how many were done, the snapshot its change starts from, and whether this
// round is its first.
function subtaskScope(p, round) {
  if (!planRunning(p) || !p.plan.at || p.plan.final) return null;
  return { done: p.plan.at, base: p.subtaskBase ?? null, first: firstRound(p, round) };
}
// The first round of a subtask (or of the final check): the agents were cleared before it,
// and the round before belongs to another subtask, so "since round n-1" means nothing to them.
const firstRound = (p, round) => planRunning(p) && round === (p.taskStart ?? 0) + 1;

// The current subtask as the PM wrote it (Do / Done when / Tests), for the tester and the
// quality check, who otherwise get only its title.
const MAX_BODY = 4000;
function subtaskBody(p) {
  const s = planRunning(p) && !p.plan.final ? p.plan.tasks[p.plan.at] : null;
  const body = (s?.body ?? "").trim();
  return body.length > MAX_BODY ? body.slice(0, MAX_BODY) + `\n… (cut here; the rest is in ${PLAN})` : body;
}
const quoted = (text) => text.split("\n").map((l) => `> ${l}`).join("\n");

// The final check: once every subtask of a plan passed on its own, one more round of the
// team's checks over the whole change, for what only shows with the parts together.
const isFinal = (p) => Boolean(planRunning(p) && p.plan.final);
function finalFocus(p, round, who) {
  const cp = p.checkpoints ?? {}, base = cp[0], now = cp[round], n = p.plan.tasks.length;
  const diff = base && now ? `\`git diff ${base} ${now}\` (snapshots that include untracked files)` : "git status and git diff";
  return ` This is the FINAL CHECK of the whole plan: ${n === 2 ? "both" : `all ${n}`} subtasks of ${PLAN} were approved one by one (what each changed: ${PROGRESS}),` +
    ` and now they are checked together. The whole change is ${diff}.` + {
      tester: ` Run the whole test suite, and add tests where the subtasks meet (one subtask's code used by another) and for the plan's goal end to end.`,
      quality: ` Look for what only shows with the parts together: a later subtask breaking or bypassing an earlier one, the same thing done` +
        ` two ways, loose ends (unused code, TODOs, half-wired features), and whether the plan's goal is met as a whole.`,
      security: ` Look most at where the subtasks meet: input checked in one part and used unchecked in another, a check one subtask` +
        ` added that a later one goes around.`,
    }[who];
}
const doneBefore = (sub) => `Subtask${sub.done === 1 ? " 1 was" : `s 1–${sub.done} were`} approved already (see ${PROGRESS})`;

// A subtask was approved: add what it changed and the coder's notes to progress.md, then
// clear coder.md for the next one. Its snapshot is where the next subtask's change starts.
async function logProgress(tab) {
  const p = pair(tab), at = p.plan.at, s = p.plan.tasks[at];
  const sha = await snapshot(p, `subtask-${at + 1}`, `coderwriter: subtask ${at + 1} approved`);
  const from = at ? p.subtaskBase : p.checkpoints?.[0];
  const stat = from && sha ? await gitExec(p, ["diff", "--stat", from, sha, "--", ".", `:(exclude)${REVIEW_DIR}`]).catch(() => null) : null;
  let notes = null;
  try { notes = await readTextFile(join(p.folder, CODER_NOTES), where(p)); } catch { notes = null; }
  const head = at ? "" : `# Progress on ${PLAN}\n\nThe subtasks approved so far. Their changes are in the working tree, uncommitted.\n\n`;
  const entry = [`## ${at + 1}. ${s.title}`, "", `Approved in round ${p.round} (rounds ${(p.taskStart ?? 0) + 1}–${p.round}).`,
    ...((stat?.stdout ?? "").trim() ? ["", "Files changed:", "", "```", stat.stdout.trimEnd(), "```"] : []),
    "", "The coder's notes:", "", (notes ?? "").trim() || "(none)", "", ""].join("\n");
  await writeRepoFile(p, PROGRESS, head + entry, { append: Boolean(at) }).catch(() => null);
  await removeRepoFiles(p, [CODER_NOTES]).catch(() => null);
  update(tab, { subtaskBase: sha ?? null });
}
export function pmBrief(task, constraints = "") {
  const extra = constraints ? `Constraints / do not touch (carry these into the plan's subtasks): ${constraints}\n\n` : "";
  return `You are the PM (project manager) of a small team in this folder: a CODER writes the code, a TESTER writes and runs the tests, ` +
    `and a REVIEWER checks quality and security. You plan and report ONLY; ${PM_RULES} ` +
    (task ? `\n\nThe user's task: ${task}\n\n` : `\n\nThe user will give you the task here. `) + extra +
    `Read enough of the repository to plan it (README, layout, the code the task touches). If something important is unclear, ` +
    `ask the user here and wait for the answer—keep planning focused and write an initial ${PLAN} as soon as requirements are clear ` +
    `rather than letting the chat grow long. Write the plan to ${PLAN}: a one-line goal, then the subtasks in the order ` +
    `to do them, each as a heading "## <n>. <title>" followed by "Do:" (what to change, where), "Done when:" (what must be true) ` +
    `and "Tests:" (what the tester should check). Use as few subtasks as the task needs (one is fine for a small task), each small ` +
    `enough for one coder to finish and get reviewed. The user approves the plan before anyone starts. Then stop.`;
}
const reviseBrief = (text) => `The user wants changes to the plan: ${text}\n\nRewrite ${PLAN} in the same format ` +
  `(ask here first only if something important is still unclear). Reminder: you are the PM (planner only)—do NOT write code, ` +
  `edit project files, or spawn subagents/workers; writing ${PLAN} and stopping is the hand-off. Then stop.`;
const nudgePlanBrief = () => `Hand off the task now by writing ${PLAN} in the required format (a one-line goal, then ` +
  `"## <n>. <title>" subtasks with "Do:", "Done when:", and "Tests:"). Reminder: you are the PM (planner only)—do NOT write code, ` +
  `edit project files, or spawn subagents/workers. Writing ${PLAN} and stopping is how coderwriter delegates the subtasks to the ` +
  `separate CODER, TESTER, and REVIEWER panes once the user clicks "Approve & start". Write ${PLAN} now, then stop.`;
const pmGuardBrief = (files, reverted = false) => `STOP: You (or a subagent you spawned) modified project files outside ${REVIEW_DIR}/: ${files.join(", ")}. ` +
  (reverted ? `coderwriter has already reverted those project file edits automatically. ` : "") +
  `As the PM, you NEVER write code, edit project files, or spawn subagents/workers to implement work—the separate CODER pane does that ` +
  `after the user approves ${PLAN}. Cancel any subagents you started` +
  (reverted ? "" : `, revert those project file edits back to how they started (do not touch ${REVIEW_DIR}/)`) +
  `, then write only ${PLAN} (if ready) and stop.`;
function reportBrief(p) {
  const n = p.plan.tasks.length;
  const branchCtx = p.worktree
    ? ` This work is on worktree branch \`${p.worktree.branch}\`${p.sourceBranch ? ` (branched from \`${p.sourceBranch}\`)` : ""}; right after your report, coderwriter opens the Handover dialog so the user can merge or apply it to \`${p.sourceBranch ?? "their target branch"}\` or another branch.`
    : "";
  return `You are the PM (planner and reporter only; do NOT edit code or spawn subagents). ` +
    `All ${n} subtask${n === 1 ? "" : "s"} of ${PLAN} passed the team's checks (tester, test command, quality, security)` +
    (n > 1 ? `, one by one and then together in a final check of the whole change. ` : ". ") +
    (roleOf(p, "docs") ? `The docs writer updated the documentation (see ${DOCS}). ` : "") +
    `Write a concise client handover report to ${REPORT}: for each subtask what was done (see ${PROGRESS}, the reports in ` +
    `${REVIEW_DIR}/round-*/ and git diff), the tests added, anything still open or worth a second look, and what to check before ` +
    `merging.${branchCtx} Change no file except ${REPORT}.${FINISH} Then stop.`;
}
// The plan's subtasks: [{ title, body }] from its "## <n>. <title>" headings.
export function planTasks(text) {
  return (text ?? "").replace(/\r\n/g, "\n").split(/^##[ \t]+(?=\d+[.)])/m).slice(1).map((part) => {
    const [head, ...rest] = part.split("\n");
    return { title: head.replace(/^\d+[.)]\s*/, "").trim(), body: rest.join("\n").trim() };
  });
}
// The task a brief names: the current subtask once a plan runs, else the pair's task.
export function taskText(p) {
  const s = p.plan?.approved && !p.plan.done ? p.plan.tasks[p.plan.at] : null;
  const task = (p.task ?? "").replace(/\s+/g, " ").trim();
  if (s && p.plan.final) return `the whole plan in ${PLAN}, ${p.plan.tasks.length === 2 ? "both" : `all ${p.plan.tasks.length}`} subtasks together${task ? `; the whole task: ${task}` : ""}`;
  return s ? `${s.title} (subtask ${p.plan.at + 1} of ${p.plan.tasks.length} in ${PLAN}${task ? `; the whole task: ${task}` : ""})` : task;
}
export function askPlan(tab) {
  openOverlay({ mod: "coderwriter", kind: "dialog", width: 660, height: 640, props: { role: "plan", tab } });
}
async function readPlan(p) {
  try { return await readTextFile(join(p.folder, PLAN), where(p)); } catch { return null; }
}

// ---- deterministic safety guards ------------------------------------------------
// Files outside .coderwriter/ that differ from a snapshot sha (including untracked files),
// without touching the real git index or creating refs. Used to catch a PM, reviewer or
// docs writer that drifts into editing disallowed project files.
const DIFF_OUTSIDE = 'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0; ' +
  'idx=$(mktemp) || exit 1; trap \'rm -f "$idx"\' EXIT; ' +
  'real=$(git rev-parse --path-format=absolute --git-path index); [ -f "$real" ] && cp -p "$real" "$idx" || rm -f "$idx"; ' +
  'GIT_INDEX_FILE="$idx" git add -A :/ >/dev/null 2>&1 || exit 1; ' +
  'GIT_INDEX_FILE="$idx" git diff --cached --name-only "$1" -- . ":(exclude)$2"';
const WIN_DIFF_OUTSIDE = 'param($base,$rev) git rev-parse --is-inside-work-tree *>$null; if($LASTEXITCODE -ne 0){exit 0}; ' +
  '$idx=[IO.Path]::GetTempFileName(); try { ' +
  '$real=(git rev-parse --path-format=absolute --git-path index 2>$null); $real=if($real){"$real".Trim()}else{""}; ' +
  'if($real -and (Test-Path -LiteralPath $real -PathType Leaf)){ Copy-Item -LiteralPath $real -Destination $idx -Force } else { Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue }; ' +
  '$env:GIT_INDEX_FILE=$idx; git add -A ":/" *>$null; if($LASTEXITCODE -ne 0){exit 1}; ' +
  'git diff --cached --name-only $base "--" . ":(exclude)$rev"; exit $LASTEXITCODE ' +
  '} finally { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue }';
async function touchedFiles(p, base) {
  if (!base) return [];
  const r = pairIsWin(p)
    ? await ps(WIN_DIFF_OUTSIDE, [base, REVIEW_DIR], { cwd: p.folder, timeout: 30000, ...where(p) }).catch(() => null)
    : await sh(p, DIFF_OUTSIDE, [base, REVIEW_DIR]).catch(() => null);
  return linesOf(r?.stdout).filter(Boolean);
}

// Deterministically revert only the named files back to how they were at `base` (restoring
// tracked files from `base`, deleting newly created files that did not exist in `base`).
// Never asks an LLM to run git checkout, which could wipe the writer's uncommitted work.
const REVERT_FILES = 'top=$(git rev-parse --show-toplevel) && cd "$top" || exit 1; ' +
  'base=$1; shift; ' +
  'for f in "$@"; do ' +
  '  [ -z "$f" ] && continue; ' +
  '  if git cat-file -e "$base:$f" 2>/dev/null; then ' +
  '    git restore --source="$base" --worktree -- "$f" || exit 1; ' +
  '  else ' +
  '    rm -f -- "$f" || exit 1; ' +
  '  fi; ' +
  'done';
const WIN_REVERT_FILES = '$base=$args[0]; $top=(git rev-parse --show-toplevel 2>$null); if($LASTEXITCODE -ne 0 -or -not $top){exit 1}; ' +
  'Set-Location -LiteralPath "$top".Trim(); ' +
  'for($i=1; $i -lt $args.Length; $i++){ $f=$args[$i]; if(-not $f){continue}; ' +
  'git cat-file -e "${base}:${f}" *>$null; if($LASTEXITCODE -eq 0){ git restore "--source=$base" --worktree "--" $f; if($LASTEXITCODE -ne 0){exit 1} } ' +
  'else { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }';
const isSafeRelPath = (f) => Boolean(f) && !f.startsWith("/") && !f.includes("\\") && !/^[A-Za-z]:/.test(f)
  && f !== ".." && !f.startsWith("../") && !f.includes("/../")
  && f !== ".git" && !f.startsWith(".git/") && f !== REVIEW_DIR && !f.startsWith(`${REVIEW_DIR}/`);
async function revertFiles(p, base, files) {
  const safe = (files ?? []).filter(isSafeRelPath);
  if (!base || !safe.length) return false;
  const r = pairIsWin(p)
    ? await ps(WIN_REVERT_FILES, [base, ...safe], { cwd: p.folder, timeout: 60000, ...where(p) }).catch(() => null)
    : await sh(p, REVERT_FILES, [base, ...safe], 60000).catch(() => null);
  return r?.code === 0;
}

// Verify git HEAD and branch did not move (catches accidental git commit / reset / checkout).
async function gitHeadInfo(p) {
  const inside = await gitExec(p, ["rev-parse", "--is-inside-work-tree"], 10000).catch(() => null);
  if (!inside || inside.code !== 0) return null;
  const [h, b] = await Promise.all([
    gitExec(p, ["rev-parse", "-q", "--verify", "HEAD"], 10000).catch(() => null),
    gitExec(p, ["rev-parse", "--abbrev-ref", "HEAD"], 10000).catch(() => null),
  ]);
  return { head: h?.code === 0 ? h.stdout.trim() || null : null, branch: b?.code === 0 ? b.stdout.trim() || null : null };
}
const shortSha = (s) => (s ? s.slice(0, 7) : "none");
async function checkGitIntegrity(tab, role = "writer") {
  const p = pair(tab);
  if (!p?.baseHead && !p?.baseBranch) return { ok: true };
  const cur = await gitHeadInfo(p);
  if (!cur) return { ok: true };
  const headMoved = Boolean(p.baseHead && cur.head !== p.baseHead);
  const branchMoved = Boolean(p.baseBranch && cur.branch !== p.baseBranch);
  if (!headMoved && !branchMoved) return { ok: true };
  const parts = [];
  if (branchMoved) parts.push(`branch ${p.baseBranch} → ${cur.branch || "detached"}`);
  if (headMoved) parts.push(`HEAD ${shortSha(p.baseHead)} → ${shortSha(cur.head)}`);
  return {
    ok: false,
    reason: `The ${role} changed git state (${parts.join(", ")} — e.g. ran git commit, reset, or checkout). Inspect git log or run \`git reset --soft ${shortSha(p.baseHead)}\` before continuing.`,
  };
}

// Blast-radius & test-tampering checks: catches mass deletions, deleted protected files,
// and (in pair mode) deleted tests or newly introduced test-skip markers.
export const PROTECTED_PATH = /(^|\/)(\.env(\..+)?|\.github\/workflows\/.+|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$/;
export const TEST_SKIP_RE = /\b(it|test|describe)\.(skip|only)\s*\(|\b(xit|xdescribe|xtest)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\(/;
export const SAFETY_LIMITS = { deletedFiles: 3, deletedLines: 300 };

export function analyzeSafety({ deletedFiles = [], numstat = [], skippedTestFiles = [], pairMode = true } = {}) {
  const issues = [];
  const del = deletedFiles.filter(Boolean);
  if (del.length >= SAFETY_LIMITS.deletedFiles) {
    const shown = del.slice(0, 4).join(", ") + (del.length > 4 ? `, +${del.length - 4} more` : "");
    issues.push(`Deleted ${del.length} tracked files (${shown})`);
  }
  const prot = del.filter((f) => PROTECTED_PATH.test(f));
  if (prot.length) issues.push(`Deleted protected file(s): ${prot.join(", ")}`);
  let added = 0, deleted = 0;
  for (const row of numstat) { added += row.added || 0; deleted += row.deleted || 0; }
  if (deleted >= SAFETY_LIMITS.deletedLines && deleted > added * 2) {
    issues.push(`Large deletion (-${deleted} / +${added} lines)`);
  }
  if (pairMode) {
    const delTests = del.filter((f) => TEST_PATH.test(f));
    if (delTests.length) issues.push(`Deleted test file(s): ${delTests.join(", ")}`);
    const skipped = [...new Set(skippedTestFiles.filter(Boolean))];
    if (skipped.length) issues.push(`Added test skip/only marker(s) in: ${skipped.join(", ")}`);
  }
  return { ok: issues.length === 0, issues, sig: issues.join(" | ") };
}

async function checkDestruction(p, fromSha, toSha) {
  if (!fromSha || !toSha || fromSha === toSha) return { ok: true, issues: [], sig: "" };
  const [delR, statR] = await Promise.all([
    gitExec(p, ["diff", "--name-only", "--diff-filter=D", fromSha, toSha, "--", ".", `:(exclude)${REVIEW_DIR}`]).catch(() => null),
    gitExec(p, ["diff", "--numstat", fromSha, toSha, "--", ".", `:(exclude)${REVIEW_DIR}`]).catch(() => null),
  ]);
  const deletedFiles = linesOf(delR?.stdout).filter(Boolean);
  const numstat = linesOf(statR?.stdout).filter(Boolean).map((line) => {
    const [a, d, ...rest] = line.split("\t");
    return { added: a === "-" ? 0 : Number(a) || 0, deleted: d === "-" ? 0 : Number(d) || 0, file: rest.join("\t") };
  });
  const skippedTestFiles = [];
  if (p.kind !== "team") {
    const changedTests = numstat.map((x) => x.file).filter((f) => f && TEST_PATH.test(f));
    if (changedTests.length) {
      const diffR = await gitExec(p, ["diff", "-U0", fromSha, toSha, "--", ...changedTests]).catch(() => null);
      let cur = null;
      for (const line of linesOf(diffR?.stdout)) {
        if (line.startsWith("+++ b/")) cur = line.slice(6);
        else if (line.startsWith("+") && !line.startsWith("+++") && cur && TEST_SKIP_RE.test(line.slice(1))) {
          skippedTestFiles.push(cur);
        }
      }
    }
  }
  return analyzeSafety({ deletedFiles, numstat, skippedTestFiles, pairMode: p.kind !== "team" });
}

function pauseForSafety(tab, issues, sig) {
  const summary = issues.join("; ");
  const isGit = sig === "git";
  update(tab, {
    auto: false,
    phase: "safety_paused",
    pauseReason: isGit ? "Git HEAD moved" : "Safety check",
    safetyAlert: isGit ? null : { sig, issues },
    note: `Safety pause: ${summary}`,
  });
  notify({
    title: "coderwriter: safety check paused run",
    body: isGit ? summary : `${summary}. Inspect the diff or restore a snapshot in Reviews; press Review or Auto again to continue anyway.`,
    level: "warning",
    action: { name: "tab.select", args: { id: tab } },
  });
  return "safety";
}

async function guardReviewerEdits(tab, g, before, round) {
  if (!before) return [];
  const p = pair(tab);
  const edited = await touchedFiles(p, before);
  if (gen[tab] !== g) throw new Cancelled();
  if (!edited.length) return [];
  const shown = edited.slice(0, 4).join(", ") + (edited.length > 4 ? `, +${edited.length - 4} more` : "");
  await revertFiles(p, before, edited);
  const still = await touchedFiles(pair(tab), before);
  if (gen[tab] !== g) throw new Cancelled();
  if (!still.length) {
    update(tab, { note: `Round ${round}: reviewer edited project files (${shown}) — reverted automatically` });
    notify({ title: "coderwriter: reverted reviewer edits",
      body: `The reviewer edited project files (${shown}); coderwriter restored them from round ${round}'s snapshot.`,
      level: "warning", action: { name: "tab.select", args: { id: tab } } });
    return [];
  }
  const left = still.slice(0, 4).join(", ") + (still.length > 4 ? `, +${still.length - 4} more` : "");
  notify({ title: "coderwriter: reviewer left project files changed",
    body: `Could not auto-revert: ${left}. Restore round ${round} in Reviews if needed.`,
    level: "warning", action: { name: "tab.select", args: { id: tab } } });
  return still;
}

// Wait until the PM has written (or rewritten) the plan and finished its turn. A turn that
// ends without one means it asked you something: say so, and keep waiting for your answer.
// Whenever the PM settles, also verify it didn't touch project files outside .coderwriter/.
async function waitPlan(tab, g, before) {
  let told = false, checkedIdle = false, corrections = 0, warnedSig = "";
  const base = pair(tab)?.checkpoints?.[0] ?? null;
  for (;;) {
    if (gen[tab] !== g) throw new Cancelled();
    const p = pair(tab), pm = roleOf(p, "pm");
    const s = status(pm.t);
    if (s.state === "gone" || s.state === "finished") throw new Error("The PM exited");
    if (s.status === "working") {
      checkedIdle = false;
      await sleep(2000);
      continue;
    }
    const text = await readPlan(p);
    const planChanged = text != null && text !== before;
    if ((!checkedIdle || planChanged) && base) {
      checkedIdle = true;
      const touched = await touchedFiles(p, base);
      if (gen[tab] !== g) throw new Cancelled();
      if (touched.length) {
        const sig = touched.join(",");
        const shown = touched.slice(0, 4).join(", ") + (touched.length > 4 ? `, +${touched.length - 4} more` : "");
        const reverted = await revertFiles(p, base, touched);
        const still = reverted ? await touchedFiles(pair(tab), base) : touched;
        if (gen[tab] !== g) throw new Cancelled();
        if (corrections < 2 && sig !== warnedSig) {
          corrections++;
          warnedSig = sig;
          update(tab, { note: `PM edited project files (${shown}): ${still.length ? "reminding it to revert and only plan" : "reverted automatically, reminding PM to only plan"}` });
          notify({ title: "coderwriter: the PM edited project files",
            body: still.length
              ? `The PM should only write ${PLAN}, not edit code (${shown}). Asking it to revert.`
              : `The PM edited project files (${shown}); coderwriter reverted them automatically.`,
            level: "warning", action: { name: "tab.select", args: { id: tab } } });
          await say(tab, g, pm.t, "pm", pmGuardBrief(touched, still.length === 0));
          checkedIdle = false;
          continue;
        } else if (still.length && sig !== warnedSig) {
          warnedSig = sig;
          notify({ title: "coderwriter: PM left project files changed",
            body: `Project files changed during planning (${shown}). Restore round 0 in Reviews before approving.`,
            level: "warning", action: { name: "tab.select", args: { id: tab } } });
        }
      }
    }
    if (planChanged) {
      const tasks = planTasks(text);
      update(tab, { phase: "plan_ready", plan: { tasks, at: 0, approved: false, done: false },
        note: tasks.length ? `Plan ready: ${tasks.length} subtask${tasks.length === 1 ? "" : "s"}, approve it to start` : "The plan has no \"## 1. Title\" subtasks: ask the PM to fix it" });
      notify({ title: "coderwriter: plan ready", body: "The PM's plan is ready for you to approve", level: "info", action: { name: "tab.select", args: { id: tab } } });
      askPlan(tab);
      return;
    }
    if (!told && ["idle", "done", "blocked", "error"].includes(s.status)) {
      told = true;
      update(tab, { note: "The PM is waiting in its pane (answer it, or open Plan to nudge hand-off)" });
      notify({ title: "coderwriter: the PM asks", body: "Answer the PM in its pane; the plan follows", level: "info", action: { name: "tab.select", args: { id: tab } } });
    }
    await sleep(2000);
  }
}

async function startSubtask(tab, g, at) {
  const p = pair(tab);
  if (at > 0) {
    update(tab, { note: `Subtask ${at + 1}/${p.plan.tasks.length}: clearing the agents' conversations` });
    for (const role of ["writer", "tester", "reviewer"]) await fresh(tab, g, roleOf(p, role), role);
  }
  update(tab, { plan: { ...p.plan, at }, taskStart: p.round ?? 0, phase: "writing", note: `Subtask ${at + 1}/${p.plan.tasks.length}: coder is working` });
  const q = pair(tab), s = q.plan.tasks[at];
  const earlier = at ? `\n\n${doneBefore({ done: at })}: their changes are already in this folder, uncommitted. ` +
    `Read ${PROGRESS} first, then build on that work; don't redo or revert it.` : "";
  const text = `Subtask ${at + 1} of ${q.plan.tasks.length} from the PM's plan (${PLAN})${q.task ? `; the whole task: ${q.task.replace(/\s+/g, " ")}` : ""}.` +
    `${earlier}\n\n## ${s.title}\n${s.body}`;
  await say(tab, g, q.writer.t, "writer", writerBrief(text, { team: true, testCmd: pairTestCommand(q), constraints: q.constraints }));
  update(tab, { phase: "written", note: `Subtask ${at + 1}/${q.plan.tasks.length}: written, ready for review` });
}

// ---- the docs writer ------------------------------------------------------------
// An optional fifth agent. Once every subtask has passed, it brings the documentation up
// to date (README, changelog, docs/, other Markdown) and says what it changed in
// .coderwriter/docs.md; then the PM reports. It may edit documentation only: any non-doc
// edits are automatically reverted from the snapshot taken before it ran.
const DOC_PATH = /(^|\/)(docs?|documentation)\/|\.(md|mdx|rst|adoc)$|(^|\/)(README|CHANGELOG|CHANGES|HISTORY|CONTRIBUTING|LICENSE)(\.[a-z]+)?$/i;
function docsBrief(p) {
  const base = p.checkpoints?.[0];
  return `You are the DOCS WRITER of a team in this folder. The coder's work on ${p.task ? `"${p.task.replace(/\s+/g, " ")}"` : "the task"} ` +
    `is done and passed the tests and the quality and security checks: the plan is ${PLAN}, what each subtask changed and the coder's notes ${PROGRESS}, ` +
    `and the whole change is ${base ? `\`git diff ${base}\` (plus untracked files)` : "git status and git diff"}; ignore ${REVIEW_DIR}/. ` +
    `Bring the documentation up to date with it: the README (what it does, how to install and use it), the changelog if the ` +
    `project keeps one, docs/ and other Markdown, and doc comments only where the project already has them. Match the existing ` +
    `style; add nothing the change doesn't need, and don't invent features. Edit documentation only, never code or tests. ` +
    `Then write to ${DOCS} what you updated and why, file by file (or that nothing needed changing).${FINISH} Then stop.`;
}
async function writeDocs(tab, g) {
  const p = pair(tab), docs = roleOf(p, "docs");
  if (!docs?.t) return;
  update(tab, { phase: "documenting", note: "All subtasks approved: the docs writer is updating the documentation" });
  const before = await snapshot(p, "before-docs", "coderwriter: before the docs writer");
  await say(tab, g, docs.t, "docs", docsBrief(pair(tab)));
  await remind(tab, g, docs.t, "docs", DOCS, () => exists(pair(tab), DOCS), (ok) => !ok);
  const after = await snapshot(pair(tab), "after-docs", "coderwriter: after the docs writer");
  if (!before || !after) return;
  const r = await gitExec(pair(tab), ["diff", "--name-only", before, after]).catch(() => null);
  const changed = linesOf(r?.stdout).filter(Boolean);
  const other = changed.filter((f) => !DOC_PATH.test(f) && !f.startsWith(`${REVIEW_DIR}/`));
  let still = other;
  if (other.length) {
    await revertFiles(pair(tab), before, other);
    const left = new Set(await touchedFiles(pair(tab), before));
    still = other.filter((f) => left.has(f));
    notify({
      title: still.length ? "coderwriter: the docs writer changed code" : "coderwriter: reverted docs writer code edits",
      body: still.length
        ? `Could not auto-revert non-documentation files: ${still.join(", ")}. Check them before you commit.`
        : `The docs writer edited non-documentation files (${other.join(", ")}); coderwriter reverted them automatically.`,
      level: "warning",
      action: { name: "tab.select", args: { id: tab } },
    });
  }
  update(tab, { docsChanged: changed.filter((f) => !f.startsWith(`${REVIEW_DIR}/`) && !other.includes(f)), docsOther: still });
}

// The final check begins: the agents are cleared, and the next round (the loop's, or
// Review's) checks the whole change. A plan of one subtask has none: that was the whole change.
async function startFinal(tab, g) {
  const p = pair(tab);
  update(tab, { note: "Every subtask approved: clearing the agents for the final check" });
  for (const role of ["writer", "tester", "reviewer"]) await fresh(tab, g, roleOf(p, role), role);
  update(tab, { plan: { ...pair(tab).plan, final: true }, taskStart: pair(tab).round ?? 0, phase: "written",
    note: "Final check: the whole change, every subtask together" });
}

// A subtask (or the final check) was approved: hand out the next subtask, start the final
// check, or have the docs writer and the PM finish. "next" or "done".
async function afterApproval(tab, g) {
  let p = pair(tab);
  const n = p.plan.tasks.length;
  if (!p.plan.final) {
    await logProgress(tab);
    p = pair(tab);
    if (p.plan.at < n - 1) {
      notify({ title: "coderwriter", body: `Subtask ${p.plan.at + 1}/${n} approved: on to ${p.plan.at + 2}`, level: "info" });
      await startSubtask(tab, g, p.plan.at + 1);
      return "next";
    }
    if (n > 1) {
      notify({ title: "coderwriter", body: `${n === 2 ? "Both" : `All ${n}`} subtasks approved: a final check of the whole change`, level: "info" });
      await startFinal(tab, g);
      return "next";
    }
  } else {
    await writeRepoFile(p, PROGRESS, `## Final check of the whole change\n\nApproved in round ${p.round} ` +
      `(rounds ${(p.taskStart ?? 0) + 1}–${p.round}).\n\n`, { append: true }).catch(() => null);
  }
  await writeDocs(tab, g);
  const pm = roleOf(pair(tab), "pm");
  const beforeReport = await snapshot(pair(tab), "before-report", "coderwriter: before the PM report");
  update(tab, { phase: "reporting", note: "All subtasks approved: clearing the PM for the final report" });
  await fresh(tab, g, pm, "pm");
  update(tab, { phase: "reporting", note: "All subtasks approved: the PM is writing the report" });
  await say(tab, g, pm.t, "pm", reportBrief(pair(tab)));
  await remind(tab, g, pm.t, "pm", REPORT, () => exists(pair(tab), REPORT), (ok) => !ok);
  const pmEdited = await touchedFiles(pair(tab), beforeReport);
  if (pmEdited.length) {
    await revertFiles(pair(tab), beforeReport, pmEdited);
    const still = await touchedFiles(pair(tab), beforeReport);
    notify({
      title: still.length ? "coderwriter: the PM edited project files" : "coderwriter: reverted PM edits",
      body: still.length
        ? `During reporting, the PM changed: ${still.join(", ")}. Check them before you commit.`
        : `During reporting, the PM edited project files (${pmEdited.join(", ")}); coderwriter reverted them automatically.`,
      level: "warning",
      action: { name: "tab.select", args: { id: tab } },
    });
  }
  update(tab, { plan: { ...pair(tab).plan, done: true }, auto: false, phase: "approved", note: `All ${n} subtasks done: report in ${REPORT}` });
  notify({ title: "coderwriter: done", body: `${p.task || "The plan"}: all ${n} subtasks approved. The PM's report is in ${REPORT}.${worktreeNote(p)}`,
    level: "success", action: { name: "tab.select", args: { id: tab } } });
  await finishApproval(tab, g);
  return "done";
}

// ---- handover (commit & merge, or apply uncommitted to target branch) -----------
// Once work is approved (and after the PM's report in Team mode), coderwriter opens the
// Handover dialog so the user can merge or apply the changes onto the original checked-out
// branch (e.g. S261109) or any other local branch, deterministically and locally only.
const INSPECT_HANDOVER = [
  'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 3',
  'top=$(git rev-parse --show-toplevel 2>/dev/null)',
  'cur=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || echo "")',
  'head=$(git rev-parse -q --verify HEAD 2>/dev/null || echo "")',
  'ahead=0',
  'if [ -n "$2" ] && [ -n "$head" ]; then',
  '  ahead=$(git rev-list --count "$2..HEAD" 2>/dev/null || echo 0)',
  'fi',
  'printf "TOP\\t%s\\nCUR\\t%s\\nHEAD\\t%s\\nAHEAD\\t%s\\n" "$top" "$cur" "$head" "$ahead"',
  'git for-each-ref --format="BR\t%(refname:short)" refs/heads',
  'wt=""',
  'git worktree list --porcelain | while IFS= read -r line; do',
  '  case "$line" in',
  '    "worktree "*) wt=${line#worktree } ;;',
  '    "branch refs/heads/"*)',
  '      br=${line#branch refs/heads/}',
  '      d=$(git -C "$wt" status --porcelain -- . ":(exclude)$1" 2>/dev/null | wc -l | tr -d " ")',
  '      printf "WT\\t%s\\t%s\\t%s\\n" "$br" "$d" "$wt"',
  '      ;;',
  '  esac',
  'done',
  'git -C "$top" status --porcelain -- . ":(exclude)$1" 2>/dev/null | while IFS= read -r s; do',
  '  [ -n "$s" ] && printf "ST\\t%s\\n" "$s"',
  'done',
].join("\n");

const HANDOVER_MERGE = [
  'set -e',
  'rev="$1"; target="$2"; msg="$3"; is_wt="$4"',
  'top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "Not a git repository" >&2; exit 1; }',
  'cd "$top"',
  'case "$target" in ""|-*) echo "Invalid branch name: $target" >&2; exit 1 ;; esac',
  'git check-ref-format --branch "$target" >/dev/null 2>&1 || { echo "Invalid branch name: $target" >&2; exit 1; }',
  'cur=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
  '[ -n "$cur" ] || { echo "Detached HEAD: checkout a branch before merging" >&2; exit 1; }',
  'target_exists=0',
  'if git show-ref --verify --quiet "refs/heads/$target"; then target_exists=1; fi',
  'target_wt=""; cur_wt=""',
  'while IFS= read -r line; do',
  '  case "$line" in',
  '    "worktree "*) cur_wt=${line#worktree } ;;',
  '    "branch refs/heads/$target") target_wt="$cur_wt" ;;',
  '  esac',
  'done <<EOF',
  '$(git worktree list --porcelain)',
  'EOF',
  'dirty=$(git status --porcelain -- . ":(exclude)$rev")',
  'ahead=0',
  'if [ "$target_exists" -eq 1 ]; then',
  '  ahead=$(git rev-list --count "$target..HEAD" 2>/dev/null || echo 0)',
  'fi',
  'if [ -z "$dirty" ] && [ "$target" = "$cur" ]; then',
  '  echo "Nothing to commit: working copy on $cur is already clean." >&2; exit 1',
  'fi',
  'if [ -z "$dirty" ] && [ "$target_exists" -eq 1 ] && [ "$ahead" -eq 0 ]; then',
  '  echo "Nothing to merge: $cur has no uncommitted changes or new commits ahead of $target." >&2; exit 1',
  'fi',
  'if [ -n "$target_wt" ] && [ "$target" != "$cur" ]; then',
  '  tw_dirty=$(git -C "$target_wt" status --porcelain -- . ":(exclude)$rev" 2>/dev/null)',
  '  if [ -n "$tw_dirty" ]; then',
  '    echo "Cannot merge into $target: its working copy ($target_wt) has uncommitted changes. Commit or stash them there first, then retry Handover." >&2; exit 1',
  '  fi',
  'fi',
  'if [ "$is_wt" != "1" ] && [ "$target" != "$cur" ] && [ "$target_exists" -eq 0 ]; then',
  '  git checkout -b "$target" >&2; cur="$target"; target_exists=1',
  'fi',
  'committed=0',
  'if [ -n "$dirty" ]; then',
  '  [ -n "$msg" ] || { echo "Commit message is required." >&2; exit 1; }',
  '  git add -A -- :/ >&2',
  '  git reset -q -- "$rev" >/dev/null 2>&1 || git rm -r -f -q --cached --ignore-unmatch -- "$rev" >/dev/null 2>&1 || true',
  '  if ! git diff --cached --quiet; then',
  '    git commit -m "$msg" >&2',
  '    committed=1',
  '  fi',
  'fi',
  'src_sha=$(git rev-parse HEAD)',
  'merged_into=""; merged_path="$top"',
  'if [ "$target" = "$cur" ]; then',
  '  merged_into="committed"',
  'elif [ "$target_exists" -eq 0 ]; then',
  '  git branch "$target" "$src_sha" >&2',
  '  merged_into="created"; merged_path=""',
  'elif [ -n "$target_wt" ]; then',
  '  if ! git -C "$target_wt" merge --no-edit "$cur" >&2; then',
  '    git -C "$target_wt" merge --abort >/dev/null 2>&1 || true',
  '    echo "Merge conflict merging $cur into $target ($target_wt). Aborted cleanly; your commit ($src_sha) is safely on $cur." >&2; exit 1',
  '  fi',
  '  merged_into="merged"; merged_path="$target_wt"',
  'else',
  '  tmpbase=$(mktemp -d); tmpwt="$tmpbase/wt"',
  '  cleanup() { git worktree remove --force "$tmpwt" >/dev/null 2>&1 || true; rm -rf "$tmpbase"; }',
  '  trap cleanup EXIT',
  '  git worktree add -q "$tmpwt" "$target" >&2',
  '  if ! git -C "$tmpwt" merge --no-edit "$cur" >&2; then',
  '    git -C "$tmpwt" merge --abort >/dev/null 2>&1 || true',
  '    echo "Merge conflict merging $cur into $target. Aborted cleanly; your commit ($src_sha) is safely on $cur." >&2; exit 1',
  '  fi',
  '  merged_into="merged"; merged_path=""',
  'fi',
  'target_sha=$(git rev-parse "refs/heads/$target")',
  'printf "ACTION\\t%s\\nTARGET\\t%s\\nSRC_BRANCH\\t%s\\nSRC_SHA\\t%s\\nTARGET_SHA\\t%s\\nCOMMITTED\\t%s\\nPATH\\t%s\\n" "$merged_into" "$target" "$cur" "$src_sha" "$target_sha" "$committed" "$merged_path"',
].join("\n");

const HANDOVER_APPLY = [
  'set -e',
  'rev="$1"; target="$2"',
  'top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "Not a git repository" >&2; exit 1; }',
  'cd "$top"',
  'case "$target" in ""|-*) echo "Invalid branch name: $target" >&2; exit 1 ;; esac',
  'git check-ref-format --branch "$target" >/dev/null 2>&1 || { echo "Invalid branch name: $target" >&2; exit 1; }',
  'cur=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
  'target_wt=""; cur_wt=""',
  'while IFS= read -r line; do',
  '  case "$line" in',
  '    "worktree "*) cur_wt=${line#worktree } ;;',
  '    "branch refs/heads/$target") target_wt="$cur_wt" ;;',
  '  esac',
  'done <<EOF',
  '$(git worktree list --porcelain)',
  'EOF',
  '[ -n "$target_wt" ] || { echo "Branch $target is not checked out in any worktree. Use Commit & merge to deliver into $target." >&2; exit 1; }',
  'if [ "$target_wt" = "$top" ]; then',
  '  echo "Changes are already in the working copy of $target ($top)." >&2; exit 1',
  'fi',
  'idx=$(mktemp); patch=$(mktemp)',
  'cleanup() { rm -f "$idx" "$patch"; }',
  'trap cleanup EXIT',
  'real=$(git rev-parse --path-format=absolute --git-path index)',
  'if [ -f "$real" ]; then cp -p "$real" "$idx"; else rm -f "$idx"; fi',
  'GIT_INDEX_FILE="$idx" git add -A -- :/ >&2',
  'GIT_INDEX_FILE="$idx" git reset -q -- "$rev" >/dev/null 2>&1 || GIT_INDEX_FILE="$idx" git rm -r -f -q --cached --ignore-unmatch -- "$rev" >/dev/null 2>&1 || true',
  'tree=$(GIT_INDEX_FILE="$idx" git write-tree)',
  'base=$(git merge-base "$target" HEAD 2>/dev/null || git rev-parse HEAD)',
  'git diff --binary "$base" "$tree" -- . ":(exclude)$rev" > "$patch"',
  'if [ ! -s "$patch" ]; then',
  '  echo "Nothing to apply: no differences from $target." >&2; exit 1',
  'fi',
  'if ! git -C "$target_wt" apply --check "$patch" >&2; then',
  '  echo "Cannot apply cleanly onto $target ($target_wt): target has conflicting edits or files. Use Commit & merge or resolve manually." >&2; exit 1',
  'fi',
  'git -C "$target_wt" apply "$patch" >&2',
  'files=$(git diff --name-only "$base" "$tree" -- . ":(exclude)$rev" | wc -l | tr -d " ")',
  'printf "ACTION\\tapplied\\nTARGET\\t%s\\nSRC_BRANCH\\t%s\\nFILES\\t%s\\nPATH\\t%s\\n" "$target" "$cur" "$files" "$target_wt"',
].join("\n");

const WIN_HANDOVER_MERGE = [
  'param($rev, $target, $msg, $isWt)',
  '$top = (git rev-parse --show-toplevel 2>$null); if ($LASTEXITCODE -ne 0 -or -not $top) { [Console]::Error.WriteLine("Not a git repository"); exit 1 }',
  '$top = "$top".Trim(); Set-Location -LiteralPath $top',
  'if (-not $target -or $target.StartsWith("-")) { [Console]::Error.WriteLine("Invalid branch name: $target"); exit 1 }',
  'git check-ref-format --branch $target *>$null; if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("Invalid branch name: $target"); exit 1 }',
  '$cur = (git symbolic-ref --quiet --short HEAD 2>$null); $cur = if ($LASTEXITCODE -eq 0 -and $cur) { "$cur".Trim() } else { "" }',
  'if (-not $cur) { [Console]::Error.WriteLine("Detached HEAD: checkout a branch before merging"); exit 1 }',
  'git show-ref --verify --quiet "refs/heads/$target" *>$null; $targetExists = ($LASTEXITCODE -eq 0)',
  '$targetWt = ""; $curWt = ""',
  'foreach ($line in @(git worktree list --porcelain 2>$null)) {',
  '  if ($line -like "worktree *") { $curWt = $line.Substring(9).Trim() }',
  '  elseif ($line -eq "branch refs/heads/$target") { $targetWt = $curWt }',
  '}',
  '$dirty = @(git status --porcelain "--" . ":(exclude)$rev" 2>$null | Where-Object { $_ })',
  '$ahead = 0',
  'if ($targetExists) { $a = (git rev-list --count "$target..HEAD" 2>$null); if ($LASTEXITCODE -eq 0 -and $a) { $ahead = [int]"$a".Trim() } }',
  'if ($dirty.Count -eq 0 -and $target -eq $cur) { [Console]::Error.WriteLine("Nothing to commit: working copy on $cur is already clean."); exit 1 }',
  'if ($dirty.Count -eq 0 -and $targetExists -and $ahead -eq 0) { [Console]::Error.WriteLine("Nothing to merge: $cur has no uncommitted changes or new commits ahead of $target."); exit 1 }',
  'if ($targetWt -and $target -ne $cur) {',
  '  $twDirty = @(git -C $targetWt status --porcelain "--" . ":(exclude)$rev" 2>$null | Where-Object { $_ })',
  '  if ($twDirty.Count -gt 0) { [Console]::Error.WriteLine("Cannot merge into $target: its working copy ($targetWt) has uncommitted changes. Commit or stash them there first, then retry Handover."); exit 1 }',
  '}',
  'if ($isWt -ne "1" -and $target -ne $cur -and -not $targetExists) {',
  '  git checkout -b $target 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }; $cur = $target; $targetExists = $true',
  '}',
  '$committed = 0',
  'if ($dirty.Count -gt 0) {',
  '  if (-not $msg) { [Console]::Error.WriteLine("Commit message is required."); exit 1 }',
  '  git add -A "--" ":/" 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }',
  '  git reset -q "--" $rev *>$null; if ($LASTEXITCODE -ne 0) { git rm -r -f -q --cached --ignore-unmatch "--" $rev *>$null }',
  '  git diff --cached --quiet; if ($LASTEXITCODE -ne 0) { git commit -m $msg 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }; $committed = 1 }',
  '}',
  '$srcSha = (git rev-parse HEAD).Trim(); if ($LASTEXITCODE -ne 0) { exit 1 }',
  '$mergedInto = ""; $mergedPath = $top',
  'if ($target -eq $cur) { $mergedInto = "committed" }',
  'elseif (-not $targetExists) { git branch $target $srcSha 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }; $mergedInto = "created"; $mergedPath = "" }',
  'elseif ($targetWt) {',
  '  git -C $targetWt merge --no-edit $cur 1>&2',
  '  if ($LASTEXITCODE -ne 0) { git -C $targetWt merge --abort *>$null; [Console]::Error.WriteLine("Merge conflict merging $cur into $target ($targetWt). Aborted cleanly; your commit ($srcSha) is safely on $cur."); exit 1 }',
  '  $mergedInto = "merged"; $mergedPath = $targetWt',
  '} else {',
  '  $tmpbase = Join-Path ([IO.Path]::GetTempPath()) ("cw-ho-" + [guid]::NewGuid().ToString("N"))',
  '  [IO.Directory]::CreateDirectory($tmpbase) | Out-Null; $tmpwt = Join-Path $tmpbase "wt"',
  '  try {',
  '    git worktree add -q $tmpwt $target 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }',
  '    git -C $tmpwt merge --no-edit $cur 1>&2',
  '    if ($LASTEXITCODE -ne 0) { git -C $tmpwt merge --abort *>$null; [Console]::Error.WriteLine("Merge conflict merging $cur into $target. Aborted cleanly; your commit ($srcSha) is safely on $cur."); exit 1 }',
  '    $mergedInto = "merged"; $mergedPath = ""',
  '  } finally { git worktree remove --force $tmpwt *>$null; Remove-Item -LiteralPath $tmpbase -Recurse -Force -ErrorAction SilentlyContinue }',
  '}',
  '$targetSha = (git rev-parse "refs/heads/$target").Trim()',
  'Write-Output ("ACTION`t$mergedInto`nTARGET`t$target`nSRC_BRANCH`t$cur`nSRC_SHA`t$srcSha`nTARGET_SHA`t$targetSha`nCOMMITTED`t$committed`nPATH`t$mergedPath")',
].join("\n");

const WIN_HANDOVER_APPLY = [
  'param($rev, $target)',
  '$top = (git rev-parse --show-toplevel 2>$null); if ($LASTEXITCODE -ne 0 -or -not $top) { [Console]::Error.WriteLine("Not a git repository"); exit 1 }',
  '$top = "$top".Trim(); Set-Location -LiteralPath $top',
  'if (-not $target -or $target.StartsWith("-")) { [Console]::Error.WriteLine("Invalid branch name: $target"); exit 1 }',
  'git check-ref-format --branch $target *>$null; if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("Invalid branch name: $target"); exit 1 }',
  '$cur = (git symbolic-ref --quiet --short HEAD 2>$null); $cur = if ($LASTEXITCODE -eq 0 -and $cur) { "$cur".Trim() } else { "" }',
  '$targetWt = ""; $curWt = ""',
  'foreach ($line in @(git worktree list --porcelain 2>$null)) {',
  '  if ($line -like "worktree *") { $curWt = $line.Substring(9).Trim() }',
  '  elseif ($line -eq "branch refs/heads/$target") { $targetWt = $curWt }',
  '}',
  'if (-not $targetWt) { [Console]::Error.WriteLine("Branch $target is not checked out in any worktree. Use Commit & merge to deliver into $target."); exit 1 }',
  'if ([IO.Path]::GetFullPath($targetWt) -ieq [IO.Path]::GetFullPath($top)) { [Console]::Error.WriteLine("Changes are already in the working copy of $target ($top)."); exit 1 }',
  '$idx = [IO.Path]::GetTempFileName(); $patch = [IO.Path]::GetTempFileName()',
  'try {',
  '  $real = (git rev-parse --path-format=absolute --git-path index 2>$null); $real = if ($real) { "$real".Trim() } else { "" }',
  '  if ($real -and (Test-Path -LiteralPath $real -PathType Leaf)) { Copy-Item -LiteralPath $real -Destination $idx -Force } else { Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue }',
  '  $env:GIT_INDEX_FILE = $idx',
  '  git add -A "--" ":/" 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }',
  '  git reset -q "--" $rev *>$null; if ($LASTEXITCODE -ne 0) { git rm -r -f -q --cached --ignore-unmatch "--" $rev *>$null }',
  '  $tree = (git write-tree).Trim(); if ($LASTEXITCODE -ne 0 -or -not $tree) { exit 1 }',
  '  Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue',
  '  $base = (git merge-base $target HEAD 2>$null); if ($LASTEXITCODE -ne 0 -or -not $base) { $base = (git rev-parse HEAD).Trim() } else { $base = "$base".Trim() }',
  '  git diff --binary "--output=$patch" $base $tree "--" . ":(exclude)$rev"; if ($LASTEXITCODE -ne 0) { exit 1 }',
  '  if ((Get-Item -LiteralPath $patch).Length -eq 0) { [Console]::Error.WriteLine("Nothing to apply: no differences from $target."); exit 1 }',
  '  git -C $targetWt apply --check $patch 1>&2',
  '  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("Cannot apply cleanly onto $target ($targetWt): target has conflicting edits or files. Use Commit & merge or resolve manually."); exit 1 }',
  '  git -C $targetWt apply $patch 1>&2; if ($LASTEXITCODE -ne 0) { exit 1 }',
  '  $files = @(git diff --name-only $base $tree "--" . ":(exclude)$rev" 2>$null | Where-Object { $_ }).Count',
  '  Write-Output ("ACTION`tapplied`nTARGET`t$target`nSRC_BRANCH`t$cur`nFILES`t$files`nPATH`t$targetWt")',
  '} finally { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $idx,$patch -Force -ErrorAction SilentlyContinue }',
].join("\n");

export const HANDOVER_SCRIPTS = { inspect: INSPECT_HANDOVER, merge: HANDOVER_MERGE, apply: HANDOVER_APPLY };

export function parseHandoverInspect(stdout) {
  const info = { repo: true, top: "", currentBranch: null, head: null, ahead: 0, branches: [], worktrees: {}, status: [] };
  for (const line of linesOf(stdout)) {
    if (!line) continue;
    const [tag, ...rest] = line.split("\t");
    if (tag === "TOP") info.top = rest.join("\t").trim();
    else if (tag === "CUR") info.currentBranch = rest[0]?.trim() || null;
    else if (tag === "HEAD") info.head = rest[0]?.trim() || null;
    else if (tag === "AHEAD") info.ahead = Number(rest[0]) || 0;
    else if (tag === "BR" && rest[0]) info.branches.push(rest[0].trim());
    else if (tag === "WT" && rest[0]) info.worktrees[rest[0].trim()] = { dirty: Number(rest[1]) || 0, path: rest.slice(2).join("\t").trim() };
    else if (tag === "ST") info.status.push(rest.join("\t"));
  }
  return info;
}

export function pickDefaultTarget(info, p = null) {
  const branches = info?.branches ?? [];
  const cur = info?.currentBranch ?? null;
  if (p?.sourceBranch && branches.includes(p.sourceBranch)) return p.sourceBranch;
  if (p?.sourceFolder) {
    const found = Object.entries(info?.worktrees ?? {}).find(([, w]) => normPath(w.path) === normPath(p.sourceFolder));
    if (found?.[0]) return found[0];
  }
  const other = branches.find((b) => b !== cur && !b.startsWith("cw/"));
  return other ?? cur ?? branches[0] ?? "";
}

function parseKeyVal(stdout) {
  const out = {};
  for (const line of linesOf(stdout)) {
    if (!line) continue;
    const i = line.indexOf("\t");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

export function askHandover(tab) {
  openOverlay({ mod: "coderwriter", kind: "dialog", width: 640, height: 640, props: { role: "handover", tab } });
}

export async function inspectHandover(p) {
  if (!p?.folder) return { repo: false };
  const inside = await gitExec(p, ["rev-parse", "--is-inside-work-tree"], 15000).catch(() => null);
  if (!inside || inside.code !== 0) return { repo: false };
  const [topR, curR, headR, brR, wtR] = await Promise.all([
    gitExec(p, ["rev-parse", "--show-toplevel"], 15000).catch(() => null),
    gitExec(p, ["symbolic-ref", "--quiet", "--short", "HEAD"], 15000).catch(() => null),
    gitExec(p, ["rev-parse", "-q", "--verify", "HEAD"], 15000).catch(() => null),
    gitExec(p, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], 15000).catch(() => null),
    gitExec(p, ["worktree", "list", "--porcelain"], 15000).catch(() => null),
  ]);
  const top = topR?.code === 0 ? topR.stdout.trim() : "";
  const head = headR?.code === 0 ? headR.stdout.trim() || null : null;
  const info = {
    repo: true,
    top,
    currentBranch: curR?.code === 0 ? curR.stdout.trim() || null : null,
    head,
    ahead: 0,
    branches: linesOf(brR?.stdout).map((l) => l.trim()).filter(Boolean),
    worktrees: {},
    status: [],
  };
  const wtEntries = [];
  let wtPath = "";
  for (const line of linesOf(wtR?.stdout)) {
    if (line.startsWith("worktree ")) wtPath = line.slice(9).trim();
    else if (line.startsWith("branch refs/heads/") && wtPath) wtEntries.push([line.slice("branch refs/heads/".length).trim(), wtPath]);
  }
  const [aheadR, statusR, ...wtDirty] = await Promise.all([
    p.baseHead && head ? gitExec(p, ["rev-list", "--count", `${p.baseHead}..HEAD`], 15000).catch(() => null) : null,
    top ? gitExec(p, ["-C", top, "status", "--porcelain", "--", ".", `:(exclude)${REVIEW_DIR}`], 15000).catch(() => null) : null,
    ...wtEntries.map(([, path]) => gitExec(p, ["-C", path, "status", "--porcelain", "--", ".", `:(exclude)${REVIEW_DIR}`], 15000).catch(() => null)),
  ]);
  if (aheadR?.code === 0) info.ahead = Number(aheadR.stdout.trim()) || 0;
  if (statusR?.code === 0) info.status = linesOf(statusR.stdout).filter(Boolean);
  wtEntries.forEach(([br, path], i) => {
    const dirty = wtDirty[i]?.code === 0 ? linesOf(wtDirty[i].stdout).filter(Boolean).length : 0;
    info.worktrees[br] = { dirty, path };
  });
  info.defaultTarget = pickDefaultTarget(info, p);
  return info;
}

async function syncGitHead(tab) {
  const p = pair(tab);
  if (!p) return null;
  const cur = await gitHeadInfo(p);
  if (!cur) return null;
  const wt = p.worktree && cur.branch && cur.branch !== "HEAD" ? { ...p.worktree, branch: cur.branch } : p.worktree;
  update(tab, { baseHead: cur.head, baseBranch: cur.branch, ...(p.worktree ? { worktree: wt } : {}) });
  return cur;
}

export function handover(tab, { targetBranch, mode = "merge", message = "" } = {}) {
  if (busy[tab]) { notify({ title: "coderwriter", body: "The session is busy: retry Handover when it finishes", level: "warning" }); return; }
  return job(tab, async (g) => {
    const p = pair(tab);
    if (!p) throw new Error("This pair is gone");
    const target = (targetBranch ?? "").trim();
    if (!target) throw new Error("Choose a target branch");
    const msg = (message ?? "").trim() || (p.task ?? "").split("\n")[0].trim() || "Handover from coderwriter";
    update(tab, { auto: false, phase: "handing_over", pauseReason: null,
      note: mode === "apply" ? `Applying changes to ${target}…` : `Committing & merging into ${target}…` });
    const win = pairIsWin(p);
    const r = mode === "apply"
      ? (win ? await ps(WIN_HANDOVER_APPLY, [REVIEW_DIR, target], { cwd: p.folder, timeout: 120000, ...where(p) }) : await sh(p, HANDOVER_APPLY, [REVIEW_DIR, target], 120000))
      : (win ? await ps(WIN_HANDOVER_MERGE, [REVIEW_DIR, target, msg, p.worktree ? "1" : "0"], { cwd: p.folder, timeout: 120000, ...where(p) }) : await sh(p, HANDOVER_MERGE, [REVIEW_DIR, target, msg, p.worktree ? "1" : "0"], 120000));
    if (gen[tab] !== g) throw new Cancelled();
    if (r.code !== 0) {
      const lines = linesOf((r.stderr || r.stdout || "Handover failed").trim()).map((l) => l.trim()).filter(Boolean);
      const err = lines.filter((l) => !l.startsWith("hint:")).pop() || lines.pop();
      throw new Error(err || "Handover failed");
    }
    const kv = parseKeyVal(r.stdout);
    const action = kv.ACTION || (mode === "apply" ? "applied" : "merged");
    const sha = shortSha(kv.TARGET_SHA || kv.SRC_SHA);
    const summaryLine = action === "applied"
      ? `Applied ${kv.FILES || "?"} file(s) as uncommitted changes onto ${kv.TARGET || target}`
      : action === "created"
      ? `Created branch ${kv.TARGET || target} at ${sha}`
      : action === "committed"
      ? `Committed on ${kv.TARGET || target} (${sha})`
      : `Merged ${kv.SRC_BRANCH || p.worktree?.branch || "changes"} into ${kv.TARGET || target} (${sha})`;
    const doc = [
      "# Handover",
      "",
      `- **Mode:** ${mode === "apply" ? "Apply uncommitted" : "Commit & merge"}`,
      `- **Source branch:** \`${kv.SRC_BRANCH || p.worktree?.branch || p.baseBranch || "unknown"}\``,
      `- **Target branch:** \`${kv.TARGET || target}\``,
      `- **Result:** ${summaryLine}`,
      ...(kv.PATH ? [`- **Working copy:** \`${kv.PATH}\``] : []),
      ...(mode !== "apply" ? [`- **Commit message:** ${msg}`] : []),
      "",
    ].join("\n");
    await writeRepoFile(p, HANDOVER, doc).catch(() => null);
    await syncGitHead(tab);
    update(tab, { phase: "handed_over", pauseReason: null, handover: { action, mode, target: kv.TARGET || target, sha: kv.TARGET_SHA || kv.SRC_SHA || null, path: kv.PATH || null, at: Date.now() }, note: summaryLine });
    notify({ title: "coderwriter: handed over", body: summaryLine, level: "success", action: { name: "tab.select", args: { id: tab } } });
  });
}

async function finishApproval(tab) {
  const p = pair(tab);
  if (p && await gitHeadInfo(p)) {
    const target = p.sourceBranch || p.baseBranch || "your target branch";
    update(tab, { phase: "handover", note: `Ready for handover — merge or apply to ${target}` });
    askHandover(tab);
  } else {
    askAudit(tab);
  }
}
const planRunning = (p) => Boolean(p?.plan?.approved && !p.plan.done);
// Where the work is, for the "done" toasts of a pair in its own worktree.
const worktreeNote = (p) => (p.worktree ? ` It's on branch ${p.worktree.branch}, in ${p.worktree.path}.` : "");

// The Plan dialog's answers (through the bar). A job still waiting for the plan gives way.
function interruptWait(tab) {
  if (busy[tab] && ["planning", "plan_ready"].includes(pair(tab)?.phase)) { gen[tab] = (gen[tab] ?? 0) + 1; busy[tab] = false; }
}
export function approvePlan(tab) {
  interruptWait(tab);
  return job(tab, async (g) => {
    const p = pair(tab);
    if (planRunning(p)) throw new Error("The plan is already running");
    const tasks = planTasks(await readPlan(p));
    if (!tasks.length) throw new Error(`No subtasks in ${PLAN} (they are "## 1. Title" headings)`);
    update(tab, { plan: { tasks, at: 0, approved: true, done: false }, auto: true });
    await startSubtask(tab, g, 0);
    await loop(tab, g);
  });
}
export function revisePlan(tab, text) {
  interruptWait(tab);
  return job(tab, async (g) => {
    const p = pair(tab);
    if (planRunning(p)) throw new Error("The plan is already running");
    const before = await readPlan(p);
    update(tab, { phase: "planning", note: "The PM is changing the plan" });
    await say(tab, g, roleOf(p, "pm").t, "pm", reviseBrief(text));
    await waitPlan(tab, g, before);
  });
}
export function nudgePlan(tab) {
  interruptWait(tab);
  return job(tab, async (g) => {
    const p = pair(tab);
    if (planRunning(p)) throw new Error("The plan is already running");
    const before = await readPlan(p);
    update(tab, { phase: "planning", note: "Reminding the PM to write the plan and hand off" });
    await say(tab, g, roleOf(p, "pm").t, "pm", nudgePlanBrief());
    await waitPlan(tab, g, before);
  });
}

// ---- repeated findings ----------------------------------------------------------
// A review's numbered findings, and which of them came back from the round before:
// same words (Jaccard >= 0.6), or the same file named and much the same words (>= 0.45).
export function findingsOf(text) {
  return linesOf(text).map((l) => /^\s*\d+[.)]\s+(.+)/.exec(l)?.[1]?.trim()).filter(Boolean);
}
const STOP = new Set("the and for that this with from should into when then than are was were has have not but its it's use uses used also only just which there their them they will would could can".split(" "));
function words(f) {
  return new Set(f.toLowerCase().replace(/[`*_"'()[\]{},;:!?]/g, " ").split(/\s+/).map((w) => w.replace(/\.$/, "")).filter((w) => w.length > 2 && !STOP.has(w)));
}
const filesIn = (f) => new Set((f.match(/[\w./-]+\.[a-z][\w]{0,5}\b/gi) ?? []).map((x) => x.toLowerCase()));
function similar(a, b) {
  const wa = words(a), wb = words(b);
  if (!wa.size || !wb.size) return false;
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  const jaccard = both / (wa.size + wb.size - both);
  const fa = filesIn(a), sameFile = [...filesIn(b)].some((f) => fa.has(f));
  return jaccard >= 0.6 || (sameFile && jaccard >= 0.45);
}
export function repeatedFindings(before, now) {
  const old = findingsOf(before);
  return findingsOf(now).filter((f) => old.some((o) => similar(o, f)));
}
const short = (f, n = 90) => (f.length > n ? f.slice(0, n - 1) + "…" : f);

// ---- test gate ------------------------------------------------------------------
// A per-folder test command, run before each review. Its output goes to
// .coderwriter/tests-<round>.txt; a failure goes back to the writer, not the reviewer.
// When working in a git worktree, falls back to the source repo folder's test command.
export const TEST_FIX_MAX = 3; // writer attempts at failing tests per round (auto loop)
export function testCommand(folder, fallback = null) {
  const t = prefs().tests;
  return (t[folder] ?? (fallback ? t[fallback] : null) ?? "").trim();
}
export function pairTestCommand(p) { return testCommand(p?.folder, p?.sourceFolder ?? null); }
export function setTestCommand(folder, cmd, sourceFolder = null) {
  const tests = { ...prefs().tests };
  const val = cmd.trim();
  for (const dir of [folder, ...(sourceFolder && sourceFolder !== folder ? [sourceFolder] : [])]) {
    if (val) tests[dir] = val; else delete tests[dir];
  }
  setPrefs({ tests });
}

async function runTests(tab, round) {
  const p = pair(tab);
  const cmd = pairTestCommand(p);
  if (!cmd) return null;
  const file = `${REVIEW_DIR}/tests-${round}.txt`;
  update(tab, { tests: { state: "running", round, cmd, file }, note: `Round ${round}: running tests` });
  let code = 1, crashed = null;
  try {
    if (pairIsWin(p)) {
      const r = await exec("cmd", ["/d", "/c", cmd], { cwd: p.folder, timeout: 600000, ...where(p) });
      code = r.code;
      const out = (r.stdout ?? "") + (r.stderr ? ((r.stdout && !r.stdout.endsWith("\n") ? "\n" : "") + r.stderr) : "");
      await writeRepoFile(p, file, out).catch(() => null);
    } else {
      const r = await exec("sh", ["-c", 'mkdir -p "$1" && sh -c "$3" > "$2" 2>&1 </dev/null', "sh", REVIEW_DIR, file, cmd],
        { cwd: p.folder, timeout: 600000, ...where(p) });
      code = r.code;
    }
  } catch (e) { crashed = String(e.message ?? e); }
  const pass = code === 0 && !crashed;
  update(tab, { tests: { state: pass ? "pass" : "fail", round, cmd, file, code, error: crashed, at: Date.now() } });
  return pass;
}

export function testsBrief(p) {
  const t = p.tests ?? {};
  const role = p.kind === "team" ? "CODER in a team" : "WRITER in a writer/reviewer pair";
  return restoredNote(p) + `You are the ${role}${taskText(p) ? `; your task: ${taskText(p)}` : ""}. ` +
    `The test command \`${t.cmd}\` fails${t.error ? ` (${t.error})` : ` with exit code ${t.code}`}. ` +
    `Its output is in ${t.file}. Fix the code so the tests pass. Don't skip or weaken tests to get there; ` +
    `if a test itself is wrong, fix it and say why. Keep the changes uncommitted.${FINISH}`;
}

// ---- checkpoints ----------------------------------------------------------------
// Each round's files, as a commit under refs/coderwriter/<pair>/ (never on a branch):
// the real index is copied so untracked files are in it too and the user's staging is
// left alone. Round 0 is the folder before the writer started.
const SNAP = 'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 3; ' +
  'idx=$(mktemp) || exit 1; trap \'rm -f "$idx"\' EXIT; ' +
  'real=$(git rev-parse --path-format=absolute --git-path index); [ -f "$real" ] && cp -p "$real" "$idx" || rm -f "$idx"; ' +
  'GIT_INDEX_FILE="$idx" git add -A :/ >/dev/null 2>&1 || exit 1; ' +
  'tree=$(GIT_INDEX_FILE="$idx" git write-tree) || exit 1; ' +
  'parent=$(git rev-parse -q --verify HEAD); ' +
  'c=$(git -c user.name=coderwriter -c user.email=coderwriter@localhost commit-tree "$tree" ${parent:+-p "$parent"} -m "$2") || exit 1; ' +
  'git update-ref "$1" "$c" && echo "$c"';
const WIN_SNAP = 'param($ref,$msg) git rev-parse --is-inside-work-tree *>$null; if($LASTEXITCODE -ne 0){exit 3}; ' +
  '$idx=[IO.Path]::GetTempFileName(); try { ' +
  '$real=(git rev-parse --path-format=absolute --git-path index 2>$null); $real=if($real){"$real".Trim()}else{""}; ' +
  'if($real -and (Test-Path -LiteralPath $real -PathType Leaf)){ Copy-Item -LiteralPath $real -Destination $idx -Force } else { Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue }; ' +
  '$env:GIT_INDEX_FILE=$idx; git add -A ":/" *>$null; if($LASTEXITCODE -ne 0){exit 1}; ' +
  '$tree=(git write-tree).Trim(); if($LASTEXITCODE -ne 0 -or -not $tree){exit 1}; ' +
  'Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue; ' +
  '$parent=(git rev-parse -q --verify HEAD 2>$null); $parent=if($LASTEXITCODE -eq 0 -and $parent){"$parent".Trim()}else{""}; ' +
  '$ct=@("-c","user.name=coderwriter","-c","user.email=coderwriter@localhost","commit-tree",$tree); if($parent){$ct+=@("-p",$parent)}; $ct+=@("-m",$msg); ' +
  '$c=(& git @ct).Trim(); if($LASTEXITCODE -ne 0 -or -not $c){exit 1}; ' +
  'git update-ref $ref $c; if($LASTEXITCODE -ne 0){exit 1}; Write-Output $c ' +
  '} finally { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue }';
const refBase = (p) => `refs/coderwriter/${p.tab.replace(/[^\w-]/g, "-")}`;

async function snapshot(p, name, message) {
  try {
    const opts = { cwd: p.folder, timeout: 120000, ...where(p) };
    const r = pairIsWin(p)
      ? await ps(WIN_SNAP, [`${refBase(p)}/${name}`, message], opts)
      : await exec("sh", ["-c", SNAP, "sh", `${refBase(p)}/${name}`, message], opts);
    return r.code === 0 ? r.stdout.trim() || null : null;
  } catch { return null; }
}
async function checkpoint(tab, round) {
  const p = pair(tab);
  const sha = await snapshot(p, `round-${round}`, `coderwriter: round ${round}`);
  if (sha) update(tab, { checkpoints: { ...(pair(tab).checkpoints ?? {}), [round]: sha } });
  return sha;
}

// Put the files back as they were in a checkpoint (or any snapshot sha). What is there
// now is kept first as "before-restore", so the restore itself can be undone.
// Always excludes .coderwriter/ so reviews, plans and reports are preserved.
// Avoid GNU-only `xargs -r` so older macOS BSD xargs works too (`rm -f --` exits 0 with no args).
const RESTORE = 'top=$(git rev-parse --show-toplevel) && cd "$top" || exit 1; ' +
  'git diff --name-only -z --diff-filter=A "$1" "$2" -- . ":(exclude)$3" | xargs -0 rm -f -- ; ' +
  'git restore --source="$1" --worktree -- . ":(exclude)$3"';
const WIN_RESTORE = 'param($sha,$undo,$rev) $top=(git rev-parse --show-toplevel 2>$null); if($LASTEXITCODE -ne 0 -or -not $top){exit 1}; ' +
  'Set-Location -LiteralPath "$top".Trim(); ' +
  '$raw=(git diff --name-only -z --diff-filter=A $sha $undo "--" . ":(exclude)$rev" | Out-String).TrimEnd("`r","`n"); ' +
  'foreach($f in ($raw -split "`0")){ if($f){ Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }; ' +
  'git restore "--source=$sha" --worktree "--" . ":(exclude)$rev"; exit $LASTEXITCODE';
async function restoreTo(tab, sha, label) {
  const p = pair(tab);
  const undo = await snapshot(p, "before-restore", `coderwriter: before restoring ${label}`);
  if (!undo) throw new Error("Could not save the current files first, so nothing was restored");
  const opts = { cwd: p.folder, timeout: 120000, ...where(p) };
  const r = pairIsWin(p)
    ? await ps(WIN_RESTORE, [sha, undo, REVIEW_DIR], opts)
    : await exec("sh", ["-c", RESTORE, "sh", sha, undo, REVIEW_DIR], opts);
  if (r.code !== 0) throw new Error(`Restore failed: ${linesOf((r.stderr || r.stdout).trim()).pop()}`);
  update(tab, { undo: { sha: undo, round: p.round ?? 0, verdict: p.verdict ?? null } });
  return undo;
}
export function restore(tab, round) {
  return job(tab, async () => {
    const p = pair(tab);
    const sha = p.checkpoints?.[round];
    if (!sha) throw new Error(`No snapshot for round ${round}`);
    const label = round === 0 ? "the start" : `round ${round}`;
    await restoreTo(tab, sha, label);
    update(tab, { round, verdict: null, phase: "restored", restored: label, repeats: [], tests: null,
      note: `Files restored to ${label}${round === 0 ? "" : "'s review"}` });
  });
}
export function undoRestore(tab) {
  return job(tab, async () => {
    const u = pair(tab)?.undo;
    if (!u) throw new Error("Nothing to undo");
    await restoreTo(tab, u.sha, "the undo");
    update(tab, { round: u.round, verdict: u.verdict, undo: null, restored: null, phase: "idle", note: "Restore undone" });
  });
}
function restoredNote(p) {
  return p.restored ? `(Note: the files were reset to how they were at ${p.restored}; your later edits are gone.) ` : "";
}

// Run one job for a pair. `fn(p, g)` does the work; errors become a note + toast.
async function job(tab, fn) {
  if (busy[tab]) return;
  busy[tab] = true;
  const g = (gen[tab] = (gen[tab] ?? 0) + 1);
  try { await fn(g); }
  catch (e) {
    if (!(e instanceof Cancelled)) {
      const msg = String(e.message ?? e);
      update(tab, { phase: "error", auto: false, pauseReason: e.pauseReason ?? "Error", note: msg });
      notify({ title: "coderwriter", body: msg, level: "error" });
    }
  }
  finally { if (gen[tab] === g) busy[tab] = false; }
}

// One review round: tests first (a failure stops here and returns "tests"), then a
// checkpoint of the files, then the reviewer. With `kinds` (["security", "ponytail"])
// it is an audit round instead; a plain round that approves asks about an audit.
async function reviewRound(tab, g, kinds = null) {
  let p = pair(tab);
  const found = kinds || p.lens ? await findSkills(p.folder, p.machine) : {};
  if (kinds) {
    const missing = kinds.filter((k) => !found[k]);
    if (missing.length) throw new Error(`Not installed: ${missing.map((k) => SKILLS[k].skill).join(", ")} (install: ${SKILLS[missing[0]].install})`);
  }
  const lens = !kinds && p.lens ? found.lens : null;
  if (!kinds && p.lens && !lens) {
    notify({ title: "coderwriter: Ponytail review not installed", body: `Reviewing without it. ${SKILLS.lens.install}`, level: "warning" });
  }
  if (p.writer?.t) await settle(tab, g, p.writer.t, "writer");
  if (p.kind !== "review") {
    const gitCheck = await checkGitIntegrity(tab, "writer");
    if (gen[tab] !== g) throw new Cancelled();
    if (!gitCheck.ok) return pauseForSafety(tab, [gitCheck.reason], "git");
  }
  const round = (p.round ?? 0) + 1;
  await checkpoint(tab, round);
  p = pair(tab);
  if (!kinds && p.kind !== "review") {
    const safety = await checkDestruction(p, p.checkpoints?.[0] ?? null, p.checkpoints?.[round] ?? null);
    if (gen[tab] !== g) throw new Cancelled();
    if (!safety.ok && safety.sig !== p.safetyAck) return pauseForSafety(tab, safety.issues, safety.sig);
  }
  const passed = p.kind === "review" ? null : await runTests(tab, round);
  if (gen[tab] !== g) throw new Cancelled();
  if (passed === false) {
    update(tab, { phase: "tests_failed", note: `Tests failed before round ${round}: Feedback sends them to the writer` });
    return "tests";
  }
  const what = kinds ? kinds.map((k) => SKILLS[k].name.toLowerCase()).join(" + ") : "reviewing";
  update(tab, { round, phase: kinds ? "auditing" : "reviewing", verdict: null, repeats: [], testFixes: 0, safetyAlert: null, note: `Round ${round}: ${what}`,
    ...(kinds ? { audits: { ...(p.audits ?? {}), [round]: kinds } } : {}) });
  await say(tab, g, p.reviewer.t, "reviewer", kinds ? auditBrief(p, round, kinds, found) : reviewBrief(p, round, lens));
  const v = await remind(tab, g, p.reviewer.t, "reviewer", `${REVIEW_DIR}/review-${round}.md`, () => verdictOf(pair(tab), round),
    (r) => r.verdict === "missing" || r.verdict === "unknown", ["APPROVED", "CHANGES_REQUESTED"]);
  await guardReviewerEdits(tab, g, p.checkpoints?.[round] ?? null, round);
  const postGit = await checkGitIntegrity(tab, "reviewer");
  if (gen[tab] !== g) throw new Cancelled();
  if (!postGit.ok) return pauseForSafety(tab, [postGit.reason], "git");
  let repeats = [];
  if (v.verdict === "changes" && round > 1) {
    const before = await verdictOf(pair(tab), round - 1);
    repeats = repeatedFindings(before.text, v.text);
  }
  const again = repeats.length ? ` · ${repeats.length} repeated from round ${round - 1}` : "";
  update(tab, { phase: "reviewed", verdict: v.verdict, repeats, note: `Round ${round}${kinds ? " audit" : ""}: ${v.summary}${again}` });
  return v.verdict;
}

async function fixRound(tab, g) {
  const p = pair(tab);
  update(tab, { phase: "fixing", note: `Round ${p.round}: writer is fixing` });
  await say(tab, g, p.writer.t, "writer", feedbackBrief(p));
  update(tab, { phase: "written", restored: null, note: `Round ${p.round}: fixed, ready for review` });
}

async function fixTests(tab, g) {
  const p = pair(tab);
  const tries = (p.testFixes ?? 0) + 1;
  update(tab, { phase: "fixing", testFixes: tries, note: `Writer is fixing the failing tests (try ${tries})` });
  await say(tab, g, p.writer.t, "writer", testsBrief(p));
  update(tab, { phase: "written", restored: null, note: "Tests fixed? Send to review to check" });
}

async function loop(tab, g) {
  for (;;) {
    let p = pair(tab);
    if (!p?.auto || gen[tab] !== g) return;
    const verdict = p.kind === "team" ? await teamRound(tab, g) : await reviewRound(tab, g);
    p = pair(tab);
    if (verdict === "safety") return;
    if (verdict === "tests") {
      if ((p.testFixes ?? 0) >= TEST_FIX_MAX) {
        update(tab, { auto: false, pauseReason: "Tests failed", note: `Tests still fail after ${p.testFixes} tries: loop paused` });
        notify({ title: "coderwriter: tests fail", body: `${p.tests?.cmd} still fails after ${p.testFixes} tries`, level: "warning", action: { name: "tab.select", args: { id: tab } } });
        return;
      }
      await fixTests(tab, g);
      continue;
    }
    if (verdict === "approved" && planRunning(p)) {
      update(tab, { repeatStreak: 0, pauseReason: null });
      if ((await afterApproval(tab, g)) === "next") continue;
      return;
    }
    if (verdict === "approved") {
      update(tab, { auto: false, phase: "approved", repeatStreak: 0, pauseReason: null, note: `Approved in round ${p.round}` });
      notify({ title: "coderwriter: approved", body: `${p.task || "The change"} — approved in round ${p.round}.${worktreeNote(p)}`, level: "success", action: { name: "tab.select", args: { id: tab } } });
      await finishApproval(tab, g);
      return;
    }
    if (verdict !== "changes") {
      update(tab, { auto: false, pauseReason: "No verdict", note: p.kind === "team" ? `${p.note}; loop paused` : `Round ${p.round}: the review has no verdict line; loop paused` });
      notify({ title: "coderwriter", body: `Round ${p.round}: no VERDICT line in the review, loop paused`, level: "warning" });
      return;
    }
    if ((p.repeats ?? []).length) {
      const streak = (p.repeatStreak ?? 0) + 1;
      const f = short(p.repeats[0]);
      if (streak >= 2) {
        update(tab, { auto: false, repeatStreak: streak, pauseReason: "Repeated finding", note: `Round ${p.round}: "${f}" repeated again: loop paused` });
        notify({ title: "coderwriter: stuck", body: `Round ${p.round} still repeats "${f}" after a nudge. Loop paused; Feedback sends it back manually.`,
          level: "warning", action: { name: "tab.select", args: { id: tab } } });
        return;
      }
      // First repeat: nudge the writer automatically instead of killing Auto right away.
      update(tab, { repeatStreak: streak, note: `Round ${p.round}: "${f}" repeated — nudging writer to fix it` });
    } else if (p.repeatStreak) {
      update(tab, { repeatStreak: 0 });
    }
    if (p.round - (p.taskStart ?? 0) >= p.max) {
      update(tab, { auto: false, phase: "limit", pauseReason: "Round limit", note: `Stopped after ${p.round} rounds without approval` });
      notify({ title: "coderwriter: round limit", body: `${p.round} rounds without approval`, level: "warning", action: { name: "tab.select", args: { id: tab } } });
      return;
    }
    await fixRound(tab, g);
  }
}

export function review(tab) {
  const alert = pair(tab)?.safetyAlert;
  update(tab, { pauseReason: null, ...(alert?.sig ? { safetyAck: alert.sig, safetyAlert: null } : {}) });
  return job(tab, async (g) => {
    const cur = pair(tab);
    if (cur?.kind === "review") return prReviewRound(tab, g);
    if (cur?.kind !== "team") {
      const v = await reviewRound(tab, g);
      if (v === "approved") await finishApproval(tab);
      return v;
    }
    const v = await teamRound(tab, g);
    if (v === "approved") {
      if (planRunning(pair(tab))) await afterApproval(tab, g);
      else await finishApproval(tab);
    }
  });
}
export function audit(tab, kinds) {
  const ok = (kinds ?? []).filter((k) => AUDITS.includes(k));
  if (!ok.length) return;
  if (busy[tab]) { notify({ title: "coderwriter", body: "The pair is busy: press Audit again when it's done", level: "warning" }); return; }
  return job(tab, async (g) => reviewRound(tab, g, ok));
}
export function feedback(tab) {
  update(tab, { pauseReason: null });
  return job(tab, async (g) => {
    const p = pair(tab);
    if (p?.phase === "tests_failed") return fixTests(tab, g);
    return p?.round ? fixRound(tab, g) : Promise.reject(new Error("No review yet: send to review first"));
  });
}
// Run the test command now, outside a round (to check the command itself).
export function testNow(tab) {
  return job(tab, async () => {
    const p = pair(tab);
    const pass = await runTests(tab, (p.round ?? 0) + 1);
    if (pass === null) throw new Error("No test command for this folder");
    update(tab, { note: pass ? "Tests pass" : "Tests fail: Feedback sends them to the writer", ...(pass ? {} : { phase: "tests_failed" }) });
  });
}
export function setAuto(tab, on) {
  const alert = on ? pair(tab)?.safetyAlert : null;
  update(tab, { auto: on, ...(on ? { pauseReason: null, repeatStreak: 0 } : {}), ...(alert?.sig ? { safetyAck: alert.sig, safetyAlert: null } : {}) });
  if (on && !busy[tab]) job(tab, (g) => loop(tab, g));
  if (!on) update(tab, { pauseReason: null, note: "Auto loop off" });
}

function newTabId() {
  let s = "tbcw";
  for (let i = 0; i < 28; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)];
  return s;
}

// Keep the reviews out of git status (and out of the reviewer's diff).
async function excludeReviews(folder, machine) {
  const opts = { cwd: folder, ...(machine ? { on: machine } : {}) };
  if (isWin(machine, folder)) {
    const p = await exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { ...opts, timeout: 10000 }).catch(() => null);
    if (!p || p.code !== 0 || !p.stdout.trim()) return;
    const f = p.stdout.trim();
    await ps('param($f,$entry) $d=[IO.Path]::GetDirectoryName($f); if($d){[IO.Directory]::CreateDirectory($d)|Out-Null}; $lines=if(Test-Path -LiteralPath $f -PathType Leaf){Get-Content -LiteralPath $f -ErrorAction SilentlyContinue}else{@()}; if(-not ($lines -contains $entry)){ [IO.File]::AppendAllText($f, "$entry`n", [Text.UTF8Encoding]::new($false)) }',
      [f, `${REVIEW_DIR}/`], { ...opts, timeout: 10000 }).catch(() => null);
    return;
  }
  const script = `f="$(git rev-parse --git-path info/exclude 2>/dev/null)" || exit 0; mkdir -p "$(dirname "$f")"; grep -qxF '${REVIEW_DIR}/' "$f" 2>/dev/null || echo '${REVIEW_DIR}/' >> "$f"`;
  await exec("sh", ["-c", script], opts).catch(() => null);
}

// ---- worktrees -------------------------------------------------------------------
// A pair or team can work in its own git worktree, so your working copy is never touched:
// a new branch cw/<task>-<id> from the last commit, checked out where Herdr's own New
// worktree puts them, <worktrees.directory>/<repo>/<branch> (settings.json; default
// ~/.herdr/worktrees), on the pair's machine. coderwriter never removes one: the work in it
// is uncommitted. Herdr's Remove worktree does that once you've taken what you want.
const ADD_WORKTREE = 'dir="$1"; case "$dir" in "~") dir="$HOME" ;; "~/"*) dir="$HOME/${dir#"~/"}" ;; esac; ' +
  'top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "not a git repository" >&2; exit 3; }; ' +
  'orig=$(git -C "$top" symbolic-ref --quiet --short HEAD 2>/dev/null || true); ' +
  'path="$dir/$(basename "$top")/$2"; git -C "$top" worktree add -q -b "$3" "$path" HEAD >&2 || exit 1; printf "%s\\n%s" "$orig" "$path"';
const WIN_ADD_WORKTREE = 'param($dir,$slug,$branch) ' +
  '$dir=$dir -replace "\\\\","/"; if($dir -eq "~"){$dir=$HOME} elseif($dir -like "~/*"){$dir=($HOME -replace "\\\\","/").TrimEnd("/") + $dir.Substring(1)}; ' +
  '$top=(git rev-parse --show-toplevel 2>$null); if($LASTEXITCODE -ne 0 -or -not $top){[Console]::Error.WriteLine("not a git repository"); exit 3}; $top="$top".Trim(); ' +
  '$orig=(git -C $top symbolic-ref --quiet --short HEAD 2>$null); $orig=if($LASTEXITCODE -eq 0 -and $orig){"$orig".Trim()}else{""}; ' +
  '$name=Split-Path -Leaf $top; $path="$($dir.TrimEnd(\'/\'))/$name/$slug"; ' +
  'git -C $top worktree add -q -b $branch $path HEAD 1>&2; if($LASTEXITCODE -ne 0){exit 1}; Write-Output "$orig`n$path"';
export async function makeWorktree(folder, machine, task) {
  let dir = "~/.herdr/worktrees";
  try { dir = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}")?.worktrees?.directory || dir; } catch { /* default */ }
  const words = (task ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 4).join("-") || "work";
  const branch = `cw/${words}-${Math.random().toString(16).slice(2, 6)}`;
  const opts = { cwd: folder, timeout: 600000, ...(machine ? { on: machine } : {}) };
  const r = isWin(machine, folder)
    ? await ps(WIN_ADD_WORKTREE, [dir, branch.replace(/\//g, "-"), branch], opts)
    : await exec("sh", ["-c", ADD_WORKTREE, "sh", dir, branch.replace(/\//g, "-"), branch], opts);
  if (r.code !== 0) throw new Error(`Could not make a worktree: ${linesOf((r.stderr || r.stdout || "").trim()).pop()}`);
  const [origLine = "", pathLine = ""] = linesOf(r.stdout);
  const orig = origLine.trim() || null;
  const path = (pathLine || origLine).trim();
  return { path, branch, sourceBranch: orig };
}
// What the dialog shows about a folder: a git repo or not, its branch, uncommitted files.
export async function gitState(folder, machine) {
  const opts = { cwd: folder, timeout: 10000, ...(machine ? { on: machine } : {}) };
  const br = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts).catch(() => null);
  if (!br || br.code !== 0) return { repo: false, branch: null, dirty: 0 };
  const st = await exec("git", ["status", "--porcelain"], opts).catch(() => null);
  const dirty = st?.code === 0 ? linesOf(st.stdout).filter(Boolean).length : 0;
  return { repo: true, branch: br.stdout.trim(), dirty };
}

// No space open: make one in `folder` and wait for it to show up.
export async function openSpace(folder, machine = null) {
  const before = new Set(spaces().map((s) => s.id));
  run("space.new", { folder, ...(machine ? { machine } : {}) });
  for (let i = 0; i < 40; i++) {
    const made = spaces().find((s) => !before.has(s.id));
    if (made) return made;
    await sleep(250);
  }
  throw new Error(`Could not open a space in ${folder}`);
}

// A team's panes as a 2×2 grid in the order the work flows: PM over Coder on the left,
// Tester over Reviewer on the right. The writer's pane comes from the tab; each other
// agent is given a pane right of / below one, then swapped up. Whatever can't be placed
// still gets a pane, so no agent is left invisible.
const hasPane = (t) => panes().some((p) => p.terminal === t);
async function waitPane(t) { for (let i = 0; i < 30 && !hasPane(t); i++) await sleep(150); return hasPane(t); }
async function placePane(t, beside, place, up) {
  run("pane.focus", { terminal: beside });
  run("terminal.keep", { terminal: t, place });
  if (!(await waitPane(t)) || !up) return;
  run("pane.focus", { terminal: t });
  run("pane.swap", { direction: "up" });
}
async function arrangeTeam(w, r, tt, pm, docs = null) {
  try {
    if (await waitPane(w)) {
      await placePane(r, w, "right", false);
      if (pm) await placePane(pm, w, "down", true);
      if (tt && hasPane(r)) await placePane(tt, r, "down", true);
      if (docs && hasPane(r)) await placePane(docs, r, "down", false); // under the reviewer
    }
  } catch { /* placed below */ }
  for (const t of [r, tt, pm, docs]) if (t && !hasPane(t)) { run("terminal.keep", { terminal: t, place: "right" }); await waitPane(t); }
  run("pane.focus", { terminal: pm ?? w }); // you talk to the PM first
}

async function launchRole({ spaceId, rawTab, machine, folder, role, agent, inTab = true, team = false, review = false, oneShot = false, agyPmAgent = false }) {
  const args = ["run", "--bg", "--keep", "--json", "--no-parent", "--cwd", folder];
  if (machine) args.push("--on", machine);
  if (inTab) args.push("--label", `herdr.space=${spaceId}`, "--label", `herdr.tab=${rawTab}`);
  const win = isWin(machine, folder);
  const argv = withShellPath(
    launchArgv(agent, role, { oneShot, machine, extra: charterArgs(agent.key, role, { team, review, agyPmAgent }), win }),
    { machine, folder },
  );
  args.push("--label", `coderwriter.role=${role}`, "--label", `coderwriter.pair=${rawTab}`, "--", ...argv);
  const r = await hcJson(args);
  if (!r.address) throw new Error(`Could not start the ${role} (${agent.name})`);
  return r.address;
}

// ---- GitHub PR & branch review mode (single or dual reviewers) ------------------
// A standalone review session (kind: "review") for reviewing fellow developers' GitHub
// PRs, branches, commit ranges, or uncommitted diffs. Supports Single or Dual reviewers
// (running in parallel), built-in + custom Quality and Security checks, and optional
// Ponytail / Cloudflare skills.

export function parsePrInput(raw) {
  const s = (raw ?? "").trim();
  if (!s) return { mode: "uncommitted" };
  if (s.startsWith("-")) return { mode: "invalid", error: "Target cannot start with '-'" };
  const url = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)(?:\/.*)?$/i.exec(s);
  if (url) return { mode: "pr", prNumber: url[1], prRef: s.replace(/\/(files|commits|checks).*$/i, "") };
  const num = /^#?(\d+)$/.exec(s);
  if (num) return { mode: "pr", prNumber: num[1], prRef: num[1] };
  if (/\s/.test(s)) return { mode: "invalid", error: "Branch, ref, or PR cannot contain spaces" };
  if (s.includes("..")) return { mode: "range", range: s };
  return { mode: "branch", ref: s };
}

export async function listGitHubPrs(folder, machine = null) {
  const opts = { cwd: folder, timeout: 15000, ...(machine ? { on: machine } : {}) };
  try {
    const r = await exec("gh", ["pr", "list", "--limit", "20", "--json", "number,title,author,headRefName,baseRefName,headRefOid,url,isDraft,updatedAt"], opts);
    if (r.code !== 0) {
      const msg = linesOf((r.stderr || r.stdout || "").trim()).filter(Boolean)[0] || "gh pr list failed";
      return { ok: false, prs: [], error: msg };
    }
    const prs = JSON.parse(r.stdout || "[]");
    return { ok: true, prs: Array.isArray(prs) ? prs : [], error: null };
  } catch (e) {
    return { ok: false, prs: [], error: String(e.message ?? e) };
  }
}

export async function fetchGitHubPr(folder, machine, prRef) {
  const ref = String(prRef ?? "").trim();
  if (!ref || ref.startsWith("-")) throw new Error("Invalid PR reference");
  const opts = { cwd: folder, timeout: 20000, ...(machine ? { on: machine } : {}) };
  const r = await exec("gh", ["pr", "view", ref, "--json", "number,title,body,author,headRefName,baseRefName,headRefOid,baseRefOid,url,state,isDraft"], opts);
  if (r.code !== 0) {
    throw new Error(linesOf((r.stderr || r.stdout || "").trim()).filter(Boolean).pop() || `Could not load PR ${ref} via gh`);
  }
  const pr = JSON.parse(r.stdout || "{}");
  if (!pr?.number) throw new Error(`PR ${ref} not found`);
  return pr;
}

const ADD_REVIEW_WT = [
  'set -e',
  'dir="$1"; slug="$2"; prnum="$3"; ref="$4"; base="$5"',
  'case "$dir" in "~") dir="$HOME" ;; "~/"*) dir="$HOME/${dir#"~/"}" ;; esac',
  'top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "not a git repository" >&2; exit 3; }',
  'path="$dir/$(basename "$top")/$slug"',
  'if [ -n "$prnum" ]; then',
  '  [ -n "$base" ] && git -C "$top" fetch -q origin "$base" >/dev/null 2>&1 || true',
  '  git -C "$top" fetch -q origin "pull/$prnum/head" >&2',
  '  git -C "$top" worktree add -q --detach "$path" FETCH_HEAD >&2',
  'else',
  '  git -C "$top" worktree add -q --detach "$path" "$ref" >&2',
  'fi',
  'head_sha=$(git -C "$path" rev-parse HEAD)',
  'base_sha=""',
  'for cand in ${base:+"origin/$base" "$base"} "origin/HEAD" "origin/main" "main" "origin/master" "master"; do',
  '  if mb=$(git -C "$path" merge-base "$cand" HEAD 2>/dev/null); then base_sha="$mb"; break; fi',
  'done',
  'printf "%s\\n%s\\n%s\\n" "$path" "$head_sha" "$base_sha"',
].join("\n");

const WIN_ADD_REVIEW_WT = [
  'param($dir,$slug,$prnum,$ref,$base)',
  '$dir=$dir -replace "\\\\","/"; if($dir -eq "~"){$dir=$HOME} elseif($dir -like "~/*"){$dir=($HOME -replace "\\\\","/").TrimEnd("/") + $dir.Substring(1)}',
  '$top=(git rev-parse --show-toplevel 2>$null); if($LASTEXITCODE -ne 0 -or -not $top){[Console]::Error.WriteLine("not a git repository"); exit 3}; $top="$top".Trim()',
  '$name=Split-Path -Leaf $top; $path="$($dir.TrimEnd(\'/\'))/$name/$slug"',
  'if($prnum){',
  '  if($base){ git -C $top fetch -q origin $base *>$null }',
  '  git -C $top fetch -q origin "pull/$prnum/head" 1>&2; if($LASTEXITCODE -ne 0){exit 1}',
  '  git -C $top worktree add -q --detach $path FETCH_HEAD 1>&2; if($LASTEXITCODE -ne 0){exit 1}',
  '} else {',
  '  git -C $top worktree add -q --detach $path $ref 1>&2; if($LASTEXITCODE -ne 0){exit 1}',
  '}',
  '$headSha=(git -C $path rev-parse HEAD).Trim(); if($LASTEXITCODE -ne 0){exit 1}',
  '$baseSha=""; $cands=@(); if($base){$cands+=@("origin/$base",$base)}; $cands+=@("origin/HEAD","origin/main","main","origin/master","master")',
  'foreach($c in $cands){ $mb=(git -C $path merge-base $c HEAD 2>$null); if($LASTEXITCODE -eq 0 -and $mb){ $baseSha="$mb".Trim(); break } }',
  'Write-Output "$path`n$headSha`n$baseSha"',
].join("\n");

export async function makeReviewWorktree(folder, machine, { pr = null, ref = "", base = "" } = {}) {
  let dir = "~/.herdr/worktrees";
  try { dir = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}")?.worktrees?.directory || dir; } catch { /* default */ }
  const id = Math.random().toString(16).slice(2, 6);
  const label = pr ? `cw-pr-${pr.number}-${id}` : `cw-rev-${(ref || "head").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "ref"}-${id}`;
  const prNum = pr ? String(pr.number) : "";
  const baseName = (base || pr?.baseRefName || "").trim();
  const targetRef = ref || "HEAD";
  if (targetRef.startsWith("-") || baseName.startsWith("-")) throw new Error("Invalid git ref");
  const opts = { cwd: folder, timeout: 600000, ...(machine ? { on: machine } : {}) };
  const r = isWin(machine, folder)
    ? await ps(WIN_ADD_REVIEW_WT, [dir, label, prNum, targetRef, baseName], opts)
    : await exec("sh", ["-c", ADD_REVIEW_WT, "sh", dir, label, prNum, targetRef, baseName], opts);
  if (r.code !== 0) throw new Error(`Could not prepare review worktree: ${linesOf((r.stderr || r.stdout || "").trim()).pop()}`);
  const [path = "", headSha = "", baseSha = ""] = linesOf(r.stdout).map((l) => l.trim());
  return { path, headSha: headSha || pr?.headRefOid || null, baseSha: baseSha || pr?.baseRefOid || null, branch: pr ? `PR #${pr.number}` : targetRef };
}

// Resolve head/base SHAs without creating a worktree (leaves the user's working copy untouched).
export async function resolveReviewRefs(folder, machine, { pr = null, ref = "", base = "" } = {}) {
  const opts = { cwd: folder, timeout: 60000, ...(machine ? { on: machine } : {}) };
  const baseName = (base || pr?.baseRefName || "").trim();
  const targetRef = (ref || "").trim();
  if (targetRef.startsWith("-") || baseName.startsWith("-")) throw new Error("Invalid git ref");
  let headSha = null;
  if (pr?.number) {
    if (baseName) await exec("git", ["fetch", "-q", "origin", baseName], opts).catch(() => null);
    const fr = await exec("git", ["fetch", "-q", "origin", `pull/${pr.number}/head`], opts);
    if (fr.code !== 0) throw new Error(`Could not fetch PR #${pr.number}: ${linesOf((fr.stderr || fr.stdout || "").trim()).pop()}`);
    const fh = await exec("git", ["rev-parse", "FETCH_HEAD"], opts);
    headSha = fh.code === 0 ? fh.stdout.trim() : pr.headRefOid ?? null;
  } else if (targetRef) {
    const rh = await exec("git", ["rev-parse", "--verify", targetRef], opts);
    if (rh.code !== 0) throw new Error(`Could not resolve ref "${targetRef}"`);
    headSha = rh.stdout.trim();
  }
  let baseSha = null;
  if (headSha) {
    for (const cand of [...(baseName ? [`origin/${baseName}`, baseName] : []), "origin/HEAD", "origin/main", "main", "origin/master", "master"]) {
      const mb = await exec("git", ["merge-base", cand, headSha], opts).catch(() => null);
      if (mb?.code === 0 && mb.stdout.trim()) { baseSha = mb.stdout.trim(); break; }
    }
    baseSha = baseSha || pr?.baseRefOid || null;
  }
  return { headSha, baseSha };
}

export function askReviewFocus(tab) {
  openOverlay({ mod: "coderwriter", kind: "dialog", width: 540, height: 500, props: { role: "reviewfocus", tab } });
}

function prDiffScope(p, incremental = null) {
  const t = p.reviewTarget ?? {};
  const pr = t.pr ?? null;
  const parts = [];
  if (pr) {
    const author = pr.author?.login ? ` by @${pr.author.login}` : "";
    parts.push(`GitHub PR #${pr.number}${author}: "${pr.title}" (${pr.headRefName} → ${pr.baseRefName}${pr.url ? `, ${pr.url}` : ""}).`);
    const body = (pr.body ?? "").trim();
    if (body) {
      const clipped = body.length > 2500 ? body.slice(0, 2500) + "\n… (PR description truncated)" : body;
      parts.push(`PR description:\n${quoted(clipped)}`);
    }
  }
  if (incremental?.fromSha && incremental?.toSha) {
    parts.push(`INCREMENTAL RE-REVIEW: the author pushed new commits since your previous review. Start with \`git diff ${incremental.fromSha}..${incremental.toSha}\` and check whether findings from ${REVIEW_DIR}/review-${(p.round ?? 1) - 1}.md were resolved and whether any new issues were introduced.`);
    if (t.baseSha) parts.push(`The full PR diff is \`git diff ${t.baseSha}..${incremental.toSha}\`.`);
  } else if (t.mode === "range" && t.range) {
    parts.push(`Review the git diff \`git diff ${t.range}\` (and \`git log --oneline ${t.range}\` for commit context).`);
  } else if (t.baseSha && t.headSha) {
    parts.push(`Review the diff \`git diff ${t.baseSha}..${t.headSha}\` (and \`git log --oneline ${t.baseSha}..${t.headSha}\` for commit context; ignore ${REVIEW_DIR}/).`);
  } else if (t.base) {
    parts.push(`Review the diff \`git diff ${t.base}...HEAD\` (and \`git log --oneline ${t.base}..HEAD\`; ignore ${REVIEW_DIR}/).`);
  } else {
    parts.push(`Review the uncommitted changes in this folder (\`git status\`, \`git diff\`, untracked files; ignore ${REVIEW_DIR}/).`);
  }
  return parts.join("\n\n");
}

export function prCheckBrief(p, round, kind, file, found, checks, incremental = null) {
  const qFocus = (checks.qualityFocus ?? "").trim();
  const sFocus = (checks.securityFocus ?? "").trim();
  const suggestFixes = checks.suggestFixes !== false;
  const scope = prDiffScope(p, incremental);
  const author = p.reviewTarget?.pr?.author?.login ? `@${p.reviewTarget.pr.author.login}` : "the author";
  const t = p.tests;
  const testsNote = t?.round === round
    ? (t.state === "pass" ? ` The test command (\`${t.cmd}\`) passed.` : ` The test command (\`${t.cmd}\`) failed (output in ${t.file}); factor that into your review.`)
    : "";
  const suggestRule = suggestFixes
    ? ` Suggest fixes (ON): whenever there's a clean, verified fix on the diff lines, drop in a short GitHub suggested-change block (\`\`\`suggestion\\n...\\n\`\`\`) with the exact replacement lines for the cited line or range so ${author} can commit it in one click — only when you've verified syntax and surrounding code.`
    : ` Suggest fixes (OFF): do NOT include \`\`\`suggestion code blocks; just point out the issue and suggest the fix briefly in plain words.`;
  const format = ` Verify every finding against the actual code in this repo (check callers, types, and existing tests — no guesswork or unverified nits).` +
    ` Voice & style: write in a clear, professional QA tone while still sounding like a collaborative colleague — direct, objective, respectful, and constructive, never stiff, robotic, or condescending.` +
    ` Speak plainly in the first person ("I checked...", "When I trace...", "This can fail if...", "Could we..."). Avoid filler praise, forced compliments, and AI clichés ("delve", "robust", "comprehensive", "it is worth noting"), and never write long essays.` +
    ` Keep every inline comment SHORT and focused (1–3 crisp sentences max): state what breaks or looks off, the impact or repro path, and the expected fix — skip trivial style nits unless asked.` +
    suggestRule +
    ` Write your review to ${file}:` +
    ` first line exactly "VERDICT: PASS" (complete and ready to approve, or only minor non-blocking nits/questions) or "VERDICT: FAIL" (has critical or important issues to fix before merge);` +
    ` then a brief 1–2 sentence summary of the review outcome, followed by numbered findings, most important first, each starting with a severity label [Critical], [Important], [Question], or [Nit] and the exact \`path/to/file:line\` or \`path/to/file:start-end\` on the NEW (right-hand) side of the diff (or \`commit <sha>\`), followed by " — " and your concise comment.` +
    ` Do not edit project files, push commits, or merge the PR.` + FINISH + ` Then stop.`;

  if (kind === "security") {
    const custom = sFocus ? `\n\nUSER'S CUSTOM SECURITY FOCUS (check every item explicitly and report findings or confirm checked):\n${quoted(sFocus)}` : "";
    const cfHost = found?.security ? found.security.replace(/SKILL\.md$/, "diff-review/instructions.host.md") : "";
    const skill = checks.cloudflare && found?.security
      ? ` Also read Cloudflare's diff-review security method (${cfHost}, or ${found.security} if absent) and apply its introduced/reopened/exposed security rules to this diff while keeping the output format below (do not run a full-repo audit).`
      : "";
    return `You are conducting a SECURITY code review (round ${round}) for ${author}.\n\n${scope}${custom}\n\n` +
      `Check this change for real security vulnerabilities: injection (SQL, shell, template, SSRF), XSS/CSRF, authentication and authorization (RBAC, IDOR, tenant isolation), path traversal, secrets or PII in code/logs/errors, unsafe deserialization, weak crypto, risky new dependencies, and privilege escalation.` +
      ` Report only real, plausible issues with a concrete attack scenario or failure path — no generic paranoia.` +
      skill + testsNote + format;
  }

  const custom = qFocus ? `\n\nUSER'S CUSTOM QUALITY FOCUS (check every item explicitly and report findings or confirm checked):\n${quoted(qFocus)}` : "";
  const skill = checks.ponytail && found?.lens
    ? ` Also read ${found.lens} (the ponytail-review skill) and follow its review lens while keeping the output format below.`
    : "";
  return `You are conducting a QUALITY code review (round ${round}) for ${author}.\n\n${scope}${custom}\n\n` +
    `Check this change for correctness, bugs, edge cases, regressions, broken callers, error handling, concurrency/race conditions, performance pitfalls, missing or weakened tests, API/schema compatibility, and code clarity.` +
    skill + testsNote + format;
}

function summarizeWhoState(results, who) {
  const list = results.filter((r) => r.who === who);
  if (!list.length) return null;
  if (list.some((r) => r.state === "missing" || r.state === "unknown")) return "incomplete";
  if (list.some((r) => r.state === "fail")) return "fail";
  return "pass";
}

export function consolidateReviewDecision(round, p, results, combinedText = "") {
  const bad = results.filter((r) => r.state === "missing" || r.state === "unknown");
  const complete = results.length > 0 && bad.length === 0;
  const testsFailed = results.some((r) => r.who === "tests" && r.state === "fail");
  const r1State = summarizeWhoState(results, "r1");
  const r2State = p?.dual ? summarizeWhoState(results, "r2") : null;
  const comments = combinedText ? extractReviewComments(combinedText) : [];
  const counts = {
    critical: comments.filter((c) => c.severity === "critical" || c.severity === "blocker").length,
    blocker: comments.filter((c) => c.severity === "critical" || c.severity === "blocker").length,
    important: comments.filter((c) => c.severity === "important").length,
    question: comments.filter((c) => c.severity === "question").length,
    nit: comments.filter((c) => c.severity === "nit").length,
    total: comments.length,
    consensus: comments.filter((c) => c.both).length,
    suggestions: comments.filter((c) => c.hasSuggestion).length,
  };
  const anyFail = testsFailed || results.some((r) => r.state === "fail") || counts.critical > 0 || counts.important > 0;
  const status = !complete ? "incomplete" : anyFail ? "fail" : "pass";
  const passed = status === "pass";
  const canApprove = complete && passed;

  const r1Name = p?.reviewer?.name || "Reviewer 1";
  const r2Name = p?.reviewer2?.name || "Reviewer 2";
  const glyph = { pass: "✓", fail: "✗", incomplete: "?" };
  let agreement = null;
  if (p?.dual) {
    if (!complete) agreement = `Incomplete (${r1Name} ${glyph[r1State] ?? "?"} · ${r2Name} ${glyph[r2State] ?? "?"})`;
    else if (r1State === "pass" && r2State === "pass") agreement = `Unanimous pass (${r1Name} ✓ · ${r2Name} ✓)`;
    else if (r1State === "fail" && r2State === "fail") agreement = `Unanimous changes requested (${r1Name} ✗ · ${r2Name} ✗)`;
    else agreement = `Split (${r1Name} ${glyph[r1State] ?? "?"} · ${r2Name} ${glyph[r2State] ?? "?"} → consolidated as changes requested)`;
  }

  const recommendedEvent = canApprove ? "APPROVE" : status === "fail" ? "REQUEST_CHANGES" : "COMMENT";
  const issueBits = [
    ...(counts.critical ? [`${counts.critical} critical`] : []),
    ...(counts.important ? [`${counts.important} important`] : []),
    ...(counts.question ? [`${counts.question} question${counts.question === 1 ? "" : "s"}`] : []),
    ...(counts.nit ? [`${counts.nit} nit${counts.nit === 1 ? "" : "s"}`] : []),
  ];
  const summaryLine = status === "pass"
    ? `PASS${agreement ? ` · ${agreement}` : ""}${issueBits.length ? ` · ${issueBits.join(", ")}` : ""}`
    : status === "fail"
    ? `FAIL${issueBits.length ? ` · ${issueBits.join(", ")}` : ""}${agreement ? ` · ${agreement}` : ""}`
    : `INCOMPLETE${agreement ? ` · ${agreement}` : " · one or more checks did not finish"}`;

  return {
    round,
    dual: Boolean(p?.dual),
    complete,
    status,
    passed,
    canApprove,
    testsFailed,
    r1State,
    r2State,
    agreement,
    counts,
    recommendedEvent,
    summaryLine,
  };
}

export function combineReviewRound(round, p, results, checks = {}, incremental = null) {
  const bad = results.filter((r) => r.state === "missing" || r.state === "unknown");
  const failed = results.filter((r) => r.state === "fail");
  const mark = { pass: "✓", fail: "✗", missing: "?", unknown: "?" };
  const strip = results.map((r) => `${r.label} ${mark[r.state] ?? "?"}`).join(" · ");
  const pr = p.reviewTarget?.pr;
  const titleLine = pr ? `PR #${pr.number}: ${pr.title}` : p.reviewTarget?.range || p.reviewTarget?.ref || "Uncommitted changes";
  const focusTags = [
    ...(checks.qualityFocus?.trim() ? [`Quality focus: ${short(checks.qualityFocus.trim(), 80)}`] : []),
    ...(checks.securityFocus?.trim() ? [`Security focus: ${short(checks.securityFocus.trim(), 80)}`] : []),
    ...(checks.ponytail ? ["+Ponytail"] : []),
    ...(checks.cloudflare ? ["+Cloudflare"] : []),
    ...(checks.suggestFixes === false ? ["No code suggestions"] : ["Suggest fixes"]),
    ...(incremental ? [`Incremental ${shortSha(incremental.fromSha)}..${shortSha(incremental.toSha)}`] : []),
  ];

  // Build stage sections first so consolidated decision sees all deduplicated findings/severities.
  const stageSections = [];
  if (p.dual) {
    const r1Findings = results.filter((r) => r.who === "r1" && r.text).flatMap((r) => findingsOf(r.text));
    const r2Findings = results.filter((r) => r.who === "r2" && r.text).flatMap((r) => findingsOf(r.text));
    const agreed = [];
    for (const f1 of r1Findings) {
      if (r2Findings.some((f2) => similar(f1, f2)) && !agreed.some((a) => similar(a, f1))) agreed.push(f1);
    }
    if (agreed.length) {
      stageSections.push("", `## Consensus (flagged by both ${p.reviewer?.name ?? "Reviewer 1"} and ${p.reviewer2?.name ?? "Reviewer 2"})`, "");
      agreed.forEach((f, i) => stageSections.push(`${i + 1}. ${f}`));
    }
  }

  for (const r of [...failed, ...bad, ...results.filter((x) => x.state === "pass")]) {
    const at = r.file ? ` (${r.file})` : "";
    const statusLabel = r.state === "pass" ? "PASS" : r.state === "fail" ? "CHANGES REQUESTED" : "NO RESULT";
    const whoTag = p.dual && (r.who === "r1" || r.who === "r2") ? `[${r.who.toUpperCase()}] ` : "";
    if (r.state === "missing" || r.state === "unknown") {
      stageSections.push("", `## ${whoTag}${r.label}: ${statusLabel}${at}`, "", r.state === "missing" ? `No report${r.why ? `: ${r.why}` : ""}.` : "The report has no VERDICT line.");
      continue;
    }
    let body = (r.text ?? "").replace(/^.*VERDICT:.*$/m, "").trim();
    if (!body && r.state === "pass") {
      stageSections.push("", `## ${whoTag}${r.label}: PASS${at}`);
      continue;
    }
    if (body.length > MAX_SECTION) body = body.slice(0, MAX_SECTION) + `\n\n… (cut here; the rest is in ${r.file})`;
    stageSections.push("", `## ${whoTag}${r.label}: ${statusLabel}${at}`, "", body);
  }

  const decision = consolidateReviewDecision(round, p, results, stageSections.join("\n"));
  const head = decision.status === "incomplete" ? "VERDICT: INCOMPLETE" : decision.status === "fail" ? "VERDICT: CHANGES_REQUESTED" : "VERDICT: APPROVED";
  const parts = [head, "", `Round ${round} (${titleLine}): ${strip}`];
  if (focusTags.length) parts.push("", `> ${focusTags.join(" · ")}`);
  parts.push(
    "",
    "## Consolidated Decision",
    "",
    `- **Status:** ${decision.status === "pass" ? "PASS (ready to approve)" : decision.status === "fail" ? "FAIL (changes requested)" : "INCOMPLETE (do not approve)"}`,
    ...(decision.agreement ? [`- **Dual consolidation:** ${decision.agreement}`] : []),
    `- **Findings:** ${decision.counts.total} total (${decision.counts.critical} critical, ${decision.counts.important} important, ${decision.counts.question} question, ${decision.counts.nit} nit${decision.dual && decision.counts.consensus ? `, ${decision.counts.consensus} consensus` : ""}${decision.counts.suggestions ? `, ${decision.counts.suggestions} with code suggestions` : ""})`,
    `- **Recommended GitHub action:** \`${decision.recommendedEvent}\` _(never merges to main)_`,
  );

  return [...parts, ...stageSections].join("\n") + "\n";
}

function parseNumberedBlocks(section) {
  const blocks = [];
  let cur = null, inFence = false;
  for (const rawLine of linesOf(section)) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) inFence = !inFence;
    const m = !inFence && /^\s*\d+[.)]\s+(.+)/.exec(rawLine);
    if (m) {
      if (cur) blocks.push(cur.join("\n").trim());
      cur = [m[1]];
    } else if (cur) {
      // Stop a block if a new markdown heading starts outside a fence.
      if (!inFence && /^#{1,6}\s+/.test(trimmed)) { blocks.push(cur.join("\n").trim()); cur = null; }
      else cur.push(rawLine.replace(/^ {2,4}/, ""));
    }
  }
  if (cur) blocks.push(cur.join("\n").trim());
  return blocks.filter(Boolean);
}

const SEV_RANK = { critical: 0, blocker: 0, important: 1, question: 2, nit: 3 };

export function parseLocationRef(location) {
  if (!location || /^commit\s+/i.test(location)) return null;
  const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(location.trim());
  if (!m) return null;
  const path = m[1].replace(/^\.\//, "");
  const a = Number(m[2]);
  const b = m[3] ? Number(m[3]) : a;
  if (!path || !Number.isInteger(a) || a <= 0 || !Number.isInteger(b) || b <= 0) return null;
  const startLine = Math.min(a, b);
  const line = Math.max(a, b);
  return { path, startLine: startLine < line ? startLine : null, line };
}

export function parseDiffRightLines(diffText) {
  const map = new Map();
  let curPath = null;
  let curEntry = null;
  for (const line of linesOf(diffText ?? "")) {
    const diffHead = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (diffHead) {
      curPath = diffHead[1].trim().replace(/^"(.*)"$/, "$1");
      curEntry = map.get(curPath) ?? { lines: new Set(), hunks: [] };
      map.set(curPath, curEntry);
      continue;
    }
    const plusPath = /^\+\+\+ b\/(.+)$/.exec(line);
    if (plusPath) {
      curPath = plusPath[1].trim().replace(/^"(.*)"$/, "$1");
      curEntry = map.get(curPath) ?? { lines: new Set(), hunks: [] };
      map.set(curPath, curEntry);
      continue;
    }
    if (/^\+\+\+ \/dev\/null$/.test(line)) {
      curPath = null;
      curEntry = null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && curEntry) {
      const start = Number(hunk[1]);
      const count = hunk[2] !== undefined ? Number(hunk[2]) : 1;
      if (count > 0) {
        const end = start + count - 1;
        curEntry.hunks.push([start, end]);
        for (let n = start; n <= end; n++) curEntry.lines.add(n);
      }
    }
  }
  return map;
}

function isLineRefInDiff(diffMap, ref) {
  if (!diffMap || !ref) return false;
  const entry = diffMap.get(ref.path);
  if (!entry) return false;
  if (ref.startLine == null) return entry.lines.has(ref.line);
  return entry.hunks.some(([s, e]) => ref.startLine >= s && ref.line <= e);
}

function parseCommentBlock(raw, id, both = false, source = "single") {
  let rest = raw.trim();
  let severity = null;
  const sm = /^(?:\*\*|__)?\[(Critical|Blocker|Important|Question|Nit)\](?:\*\*|__)?\s*[:—–-]?\s*/i.exec(rest);
  if (sm) { severity = sm[1].toLowerCase() === "blocker" ? "critical" : sm[1].toLowerCase(); rest = rest.slice(sm[0].length); }

  // Leading location: `path/file.ext:42`, `path/file.ext:42-48`, `commit abc1234`, or bare path/file.ext:42
  let location = null;
  const leadLoc = /^(?:\*\*|__)?`?((?:commit\s+[0-9a-f]{7,40})|(?:[\w./-]+\.[a-z][\w]{0,6}(?::\d+(?:-\d+)?)?))`?(?:\*\*|__)?\s*(?:[:—–-]+\s*|\n)/i.exec(rest);
  if (leadLoc) {
    location = leadLoc[1];
    rest = rest.slice(leadLoc[0].length).trim();
  } else {
    const firstLine = rest.split("\n")[0];
    const inlineLoc = /`((?:commit\s+[0-9a-f]{7,40})|(?:[\w./-]+\.[a-z][\w]{0,6}:\d+(?:-\d+)?))`/i.exec(firstLine)
      ?? /\b([\w./-]+\.[a-z][\w]{0,6}:\d+(?:-\d+)?)\b/i.exec(firstLine);
    if (inlineLoc) location = inlineLoc[1];
  }
  const inlineMd = (rest || raw).trim();
  const prMd = location ? `**\`${location}\`** — ${inlineMd}` : inlineMd;
  const hasSuggestion = /```suggestion\b/i.test(inlineMd);
  return { id, severity, location, inlineMd, prMd, both, source: both ? "both" : source, hasSuggestion, raw };
}

// Extract deduplicated, ready-to-paste conversational comments from a review-<n>.md file.
export function extractReviewComments(text) {
  const src = (text ?? "").replace(/\r\n/g, "\n");
  const sections = src.split(/^##[ \t]+/m);
  const consensus = [];
  const rawItems = [];
  if (sections.length === 1) {
    for (const b of parseNumberedBlocks(src)) rawItems.push({ block: b, sec: 0, who: "single" });
  } else {
    for (let i = 1; i < sections.length; i++) {
      const nl = sections[i].indexOf("\n");
      const head = (nl < 0 ? sections[i] : sections[i].slice(0, nl)).trim();
      const body = nl < 0 ? "" : sections[i].slice(nl + 1);
      if (/^Consolidated Decision\b/i.test(head)) continue;
      const blocks = parseNumberedBlocks(body);
      if (/^Consensus\b/i.test(head)) { consensus.push(...blocks); continue; }
      const wm = /^\[(R1|R2)\]\s+/i.exec(head);
      const who = wm ? wm[1].toLowerCase() : "single";
      for (const b of blocks) rawItems.push({ block: b, sec: i, who });
    }
  }
  const sameComment = (a, b, secA, secB) => {
    if (similar(a.raw, b.raw)) return true;
    if (secA !== secB && a.location && b.location && a.location.toLowerCase() === b.location.toLowerCase()) {
      const wa = words(a.inlineMd), wb = words(b.inlineMd);
      let hit = 0;
      for (const w of wa) if (wb.has(w)) hit++;
      return hit >= 2;
    }
    return false;
  };
  const deduped = [];
  for (const { block, sec, who } of rawItems) {
    const parsed = parseCommentBlock(block, `c${deduped.length}`, consensus.some((c) => similar(c, block)), who);
    const dup = deduped.find((x) => sameComment(x, parsed, x.sec, sec));
    if (dup) {
      if (dup.sec !== sec && (dup.who !== who || dup.who === "single")) { dup.both = true; dup.source = "both"; }
      // Prefer the version with a ```suggestion block or richer code snippet.
      const curHasSug = /```suggestion\b/i.test(dup.raw);
      const newHasSug = /```suggestion\b/i.test(block);
      if ((!curHasSug && newHasSug) || (!dup.raw.includes("```") && block.includes("```"))) {
        Object.assign(dup, parsed, { id: dup.id, both: dup.both, source: dup.source, sec: dup.sec, who: dup.who });
      }
      continue;
    }
    deduped.push({ ...parsed, sec, who });
  }
  deduped.sort((a, b) => {
    const ra = SEV_RANK[a.severity] ?? 2, rb = SEV_RANK[b.severity] ?? 2;
    if (ra !== rb) return ra - rb;
    return Number(b.both) - Number(a.both);
  });
  return deduped.map(({ sec, who, ...rest }) => rest);
}

function decisionFromText(text, p = null, round = null) {
  const saved = round != null ? p?.reviewDecisions?.[round] : p?.reviewDecision;
  if (saved) return saved;
  const comments = extractReviewComments(text);
  const incomplete = /VERDICT:\s*INCOMPLETE/i.test(text ?? "");
  const approved = !incomplete && /VERDICT:\s*(APPROVED|PASS)/i.test(text ?? "");
  const counts = {
    critical: comments.filter((c) => c.severity === "critical" || c.severity === "blocker").length,
    blocker: comments.filter((c) => c.severity === "critical" || c.severity === "blocker").length,
    important: comments.filter((c) => c.severity === "important").length,
    question: comments.filter((c) => c.severity === "question").length,
    nit: comments.filter((c) => c.severity === "nit").length,
    total: comments.length,
    consensus: comments.filter((c) => c.both).length,
    suggestions: comments.filter((c) => c.hasSuggestion).length,
  };
  const complete = !incomplete && (/VERDICT:\s*(APPROVED|CHANGES[_ ]REQUESTED|PASS|FAIL)/i.test(text ?? ""));
  const status = !complete ? "incomplete" : (approved && counts.critical === 0 && counts.important === 0) ? "pass" : "fail";
  return {
    round,
    dual: Boolean(p?.dual),
    complete,
    status,
    passed: status === "pass",
    canApprove: complete && status === "pass",
    counts,
    recommendedEvent: complete && status === "pass" ? "APPROVE" : status === "fail" ? "REQUEST_CHANGES" : "COMMENT",
    summaryLine: status === "pass" ? "PASS" : status === "fail" ? "FAIL" : "INCOMPLETE",
  };
}

function formatInlineBody(c, { stripSuggestions = false } = {}) {
  const tag = (c.severity === "critical" || c.severity === "blocker") ? "**[Critical]** "
    : c.severity === "important" ? "**[Important]** "
    : c.severity === "question" ? "**[Question]** "
    : c.severity === "nit" ? "**[Nit]** "
    : "";
  let body = c.inlineMd;
  if (stripSuggestions) {
    body = body.replace(/\n*```suggestion\b[\s\S]*?```\n*/gi, "\n").trim();
  }
  return `${tag}${body}`.trim();
}

function authorGreeting(author, status, event, { hasInline = false, hasFolded = false } = {}) {
  const hi = author ? `Hi @${author}, ` : "";
  if (status === "incomplete") {
    return `${hi}${hi ? "sharing" : "Sharing"} my review notes so far — one of the checks didn't finish cleanly, so I'll hold off on sign-off until the full run completes.`;
  }
  if (event === "APPROVE" || status === "pass") {
    if (hasInline || hasFolded) {
      return `${hi}I reviewed the changes and everything checks out. I left a few minor non-blocking notes below.`;
    }
    return `${hi}I reviewed the changes and everything looks good from my side — no issues found.`;
  }
  if (hasInline && !hasFolded) {
    return `${hi}I reviewed the changes and found a few items to address before merge (details in the inline comments below). Let me know once updated and I'll take another look.`;
  }
  if (hasInline && hasFolded) {
    return `${hi}I reviewed the changes and found a few items to address before merge (inline comments on the diff, plus a few notes below):`;
  }
  return `${hi}I reviewed the changes and found a few items to address before merge:`;
}

export function buildGitHubReviewPayload(text, p = null, round = null, selectedIds = null, { event = null, diffMap = null, autoApprove = false, decision = null } = {}) {
  const dec = decision ?? decisionFromText(text, p, round);
  const allComments = extractReviewComments(text);
  const hasNonNit = allComments.some((c) => c.severity !== "nit");
  const picked = selectedIds
    ? allComments.filter((c) => selectedIds.has(c.id))
    : allComments.filter((c) => !hasNonNit || c.severity !== "nit");
  const stripSuggestions = p?.reviewChecks?.suggestFixes === false;

  let resolvedEvent = event;
  if (!resolvedEvent) {
    if (dec.canApprove) resolvedEvent = autoApprove ? "APPROVE" : "COMMENT";
    else if (dec.status === "fail") resolvedEvent = "REQUEST_CHANGES";
    else resolvedEvent = "COMMENT";
  }
  // Hard invariant: never approve an incomplete or failing review.
  if (resolvedEvent === "APPROVE" && !dec.canApprove) {
    resolvedEvent = "COMMENT";
  }

  const inlineComments = [];
  const folded = [];
  for (const c of picked) {
    const ref = parseLocationRef(c.location);
    if (diffMap && ref && isLineRefInDiff(diffMap, ref)) {
      const item = { path: ref.path, line: ref.line, side: "RIGHT", body: formatInlineBody(c, { stripSuggestions }) };
      if (ref.startLine != null) {
        item.start_line = ref.startLine;
        item.start_side = "RIGHT";
      }
      inlineComments.push(item);
    } else {
      folded.push(c);
    }
  }

  const author = p?.reviewTarget?.pr?.author?.login ?? null;
  const intro = authorGreeting(author, dec.status, resolvedEvent, {
    hasInline: inlineComments.length > 0,
    hasFolded: folded.length > 0,
  });

  const bodyParts = [intro];
  if (folded.length > 0) {
    const list = folded.map((c) => {
      const head = c.location ? `**\`${c.location}\`** — ${formatInlineBody(c, { stripSuggestions })}` : formatInlineBody(c, { stripSuggestions });
      const lines = head.split("\n");
      return `- ${lines[0]}${lines.length > 1 ? "\n" + lines.slice(1).map((l) => `  ${l}`).join("\n") : ""}`;
    }).join("\n\n");
    bodyParts.push(list);
  }
  const payload = {
    body: bodyParts.join("\n\n").trim(),
    event: resolvedEvent,
    comments: inlineComments,
  };
  const commitId = p?.reviewTarget?.headSha || p?.reviewTarget?.pr?.headRefOid || null;
  if (commitId) payload.commit_id = commitId;

  return {
    payload,
    decision: dec,
    author,
    inlineCount: inlineComments.length,
    foldedCount: folded.length,
    totalCount: picked.length,
  };
}

// Human-friendly Markdown for pasting into GitHub (addresses @author naturally; no robotic VERDICT boilerplate).
export function formatForGitHub(text, p = null, round = null, selectedIds = null) {
  const { payload } = buildGitHubReviewPayload(text, p, round, selectedIds, { diffMap: null });
  return payload.body + "\n";
}

function parseRepoFromPrUrl(url) {
  const m = /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/i.exec(url ?? "");
  if (!m) return null;
  return { host: m[1], owner: m[2], repo: m[3] };
}

export function setReviewGhPublish(tab, patch) {
  const p = pair(tab);
  if (!p) return;
  const next = { mode: "manual", autoApprove: false, ...(p.ghPublish ?? {}), ...patch };
  update(tab, { ghPublish: next });
}

export function setReviewSuggestFixes(tab, on) {
  const val = Boolean(on);
  setPrefs({ reviewSuggestFixes: val });
  const p = pair(tab);
  if (!p) return;
  update(tab, { reviewChecks: { ...(p.reviewChecks ?? {}), suggestFixes: val } });
}

export async function publishPrReview(tab, round, { selectedIds = null, event = null, auto = false } = {}) {
  const p = pair(tab);
  if (!p || p.kind !== "review") throw new Error("Not a review tab");
  const pr = p.reviewTarget?.pr;
  if (!pr?.number) throw new Error("This review is not linked to a GitHub PR");

  const rNum = round ?? p.round;
  if (!rNum) throw new Error("No completed review round yet");
  const file = join(p.folder, `${REVIEW_DIR}/review-${rNum}.md`);
  let text = null;
  try { text = await readTextFile(file, where(p)); } catch { text = null; }
  if (!text) throw new Error(`Could not read ${REVIEW_DIR}/review-${rNum}.md`);

  const dec = p.reviewDecisions?.[rNum] ?? decisionFromText(text, p, rNum);
  if (event === "APPROVE" && !dec.canApprove) {
    throw new Error("Cannot approve an incomplete or failing review");
  }

  // Fetch diff hunks so inline comments only target valid RIGHT-side diff lines.
  const t = p.reviewTarget ?? {};
  let diffText = "";
  if (t.baseSha && t.headSha) {
    const dr = await gitExec(p, ["diff", "-U0", `${t.baseSha}..${t.headSha}`], 30000).catch(() => null);
    if (dr?.code === 0) diffText = dr.stdout ?? "";
  }
  const ghOpts = { cwd: p.sourceFolder || p.folder, timeout: 30000, ...where(p) };
  if (!diffText) {
    const gd = await exec("gh", ["pr", "diff", String(pr.number)], ghOpts).catch(() => null);
    if (gd?.code === 0) diffText = gd.stdout ?? "";
  }
  const diffMap = parseDiffRightLines(diffText);

  const built = buildGitHubReviewPayload(text, p, rNum, selectedIds, {
    event,
    diffMap,
    autoApprove: Boolean(p.ghPublish?.autoApprove),
    decision: dec,
  });

  const parsedRepo = parseRepoFromPrUrl(pr.url);
  const endpoint = parsedRepo
    ? `repos/${parsedRepo.owner}/${parsedRepo.repo}/pulls/${pr.number}/reviews`
    : `repos/{owner}/{repo}/pulls/${pr.number}/reviews`;
  const hostArgs = parsedRepo && parsedRepo.host.toLowerCase() !== "github.com" ? ["--hostname", parsedRepo.host] : [];

  const submitPayload = async (bodyObj) => {
    const rel = `${REVIEW_DIR}/gh-review-${rNum}.json`;
    const w = await writeRepoFile(p, rel, JSON.stringify(bodyObj, null, 2));
    if (!w.ok) throw new Error(`Could not write GitHub payload: ${w.err}`);
    const abs = join(p.folder, rel);
    try {
      return await exec("gh", ["api", ...hostArgs, "--method", "POST", endpoint, "--input", abs], ghOpts);
    } finally {
      await removeRepoFiles(p, [rel]).catch(() => null);
    }
  };

  let usedEvent = built.payload.event;
  let inlineCount = built.inlineCount;
  let fallbackNote = null;
  let res = await submitPayload(built.payload);

  // Fallback 1: GitHub forbids APPROVE / REQUEST_CHANGES on your own pull request.
  const errText = () => `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  if (res.code !== 0 && usedEvent !== "COMMENT" && /own pull request|cannot approve|can not approve|can not request changes/i.test(errText())) {
    usedEvent = "COMMENT";
    fallbackNote = "own PR — posted as COMMENT";
    res = await submitPayload({ ...built.payload, event: "COMMENT" });
  }

  // Fallback 2: If GitHub rejects any inline diff line (e.g. stale SHA/hunk), fold into top-level body.
  if (res.code !== 0 && built.payload.comments.length > 0 && /422|line|path|pull_request_review_thread|unprocessable/i.test(errText())) {
    const folded = buildGitHubReviewPayload(text, p, rNum, selectedIds, {
      event: usedEvent,
      diffMap: null,
      autoApprove: Boolean(p.ghPublish?.autoApprove),
      decision: dec,
    });
    inlineCount = 0;
    fallbackNote = fallbackNote ? `${fallbackNote}; comments folded into body` : "inline lines folded into summary";
    res = await submitPayload({ ...folded.payload, event: usedEvent });
  }

  if (res.code !== 0) {
    const msg = linesOf(errText().trim()).filter(Boolean).pop() || "gh api review submission failed";
    throw new Error(msg);
  }

  let reviewUrl = pr.url || null;
  try {
    const json = JSON.parse(res.stdout || "{}");
    if (json?.html_url) reviewUrl = json.html_url;
  } catch { /* ignore */ }

  const record = {
    round: rNum,
    event: usedEvent,
    inlineCount,
    totalCount: built.totalCount,
    url: reviewUrl,
    auto,
    fallbackNote,
    at: Date.now(),
  };
  const cur = pair(tab);
  update(tab, {
    ghPublished: { ...(cur?.ghPublished ?? {}), [rNum]: record },
    note: `Round ${rNum}: pushed to PR #${pr.number} (${usedEvent}${inlineCount ? `, ${inlineCount} inline` : ""})`,
  });
  notify({
    title: `coderwriter: pushed review to PR #${pr.number}`,
    body: `${usedEvent}${inlineCount ? ` · ${inlineCount} inline comment${inlineCount === 1 ? "" : "s"}` : ""}${fallbackNote ? ` (${fallbackNote})` : ""}`,
    level: usedEvent === "APPROVE" ? "success" : "info",
    action: { name: "tab.select", args: { id: tab } },
  });
  return record;
}

async function runReviewerChecks(tab, g, round, whoKey, who, checkKinds, found, checks, incremental) {
  const out = [];
  for (const kind of checkKinds) {
    const id = `${whoKey}-${kind}`;
    const file = `${REVIEW_DIR}/round-${round}/${id}.md`;
    const p = pair(tab);
    await prepareRepoFile(p, file);
    const brief = prCheckBrief(p, round, kind, file, found, checks, incremental);
    const roleLabel = whoKey === "r2" ? "reviewer 2" : "reviewer";
    await say(tab, g, who.t, roleLabel, brief);
    const res = await remind(tab, g, who.t, roleLabel, file, () => readStage(pair(tab), file),
      (r) => r.state === "missing" || r.state === "unknown", ["PASS", "FAIL"]);
    const label = p.dual
      ? `${who.name || (whoKey === "r2" ? "Reviewer 2" : "Reviewer 1")} · ${kind === "security" ? "Security" : "Quality"}`
      : (kind === "security" ? "Security" : "Quality");
    out.push({ id, who: whoKey, kind, label, ...res });
    update(tab, { stageResults: { ...(pair(tab).stageResults ?? {}), [id]: res.state } });
  }
  return out;
}

async function prReviewRound(tab, g, overrideChecks = null, incremental = null) {
  let p = pair(tab);
  const checks = { ...(p.reviewChecks ?? { quality: true, security: true, ponytail: false, cloudflare: false, suggestFixes: true, qualityFocus: "", securityFocus: "" }), ...(overrideChecks ?? {}) };
  const checkKinds = [...(checks.quality ? ["quality"] : []), ...(checks.security ? ["security"] : [])];
  if (!checkKinds.length) checkKinds.push("quality");
  const needSkills = checks.ponytail || checks.cloudflare;
  const found = needSkills ? await findSkills(p.folder, p.machine) : {};
  if (checks.ponytail && !found.lens) {
    notify({ title: "coderwriter: Ponytail review not installed", body: `Continuing with built-in Quality review. ${SKILLS.lens.install}`, level: "warning" });
  }
  if (checks.cloudflare && !found.security) {
    notify({ title: "coderwriter: Cloudflare security skill not installed", body: `Continuing with built-in Security review. ${SKILLS.security.install}`, level: "warning" });
  }
  const round = (p.round ?? 0) + 1;
  await checkpoint(tab, round);
  p = pair(tab);
  const stageIds = [];
  if (pairTestCommand(p)) stageIds.push("tests");
  for (const kind of checkKinds) stageIds.push(`r1-${kind}`);
  if (p.dual && p.reviewer2?.t) {
    for (const kind of checkKinds) stageIds.push(`r2-${kind}`);
  }
  const activeDesc = `${p.dual ? "Dual review" : "Review"} (${checkKinds.join(" + ")})`;
  update(tab, {
    round, phase: "reviewing", verdict: null, repeats: [], stageResults: {},
    reviewChecks: checks, reviewStages: stageIds,
    reviewStagesByRound: { ...(p.reviewStagesByRound ?? {}), [round]: stageIds },
    note: `Round ${round}: ${activeDesc}${incremental ? " · new commits" : ""}`,
  });

  const results = [];
  if (pairTestCommand(p)) {
    const tr = await testsStage(tab, g, round);
    if (gen[tab] !== g) throw new Cancelled();
    results.push({ id: "tests", who: "tests", kind: "tests", label: "Tests", ...tr });
    update(tab, { stageResults: { ...(pair(tab).stageResults ?? {}), tests: tr.state } });
  }

  const runners = [runReviewerChecks(tab, g, round, "r1", p.reviewer, checkKinds, found, checks, incremental)];
  if (p.dual && p.reviewer2?.t) {
    runners.push(runReviewerChecks(tab, g, round, "r2", p.reviewer2, checkKinds, found, checks, incremental));
  }
  const batches = await Promise.all(runners);
  if (gen[tab] !== g) throw new Cancelled();
  for (const batch of batches) results.push(...batch);

  await guardReviewerEdits(tab, g, pair(tab)?.checkpoints?.[round] ?? null, round);
  const file = `${REVIEW_DIR}/review-${round}.md`;
  const combined = combineReviewRound(round, pair(tab), results, checks, incremental);
  const w = await writeRepoFile(pair(tab), file, combined);
  if (!w.ok) throw new Error(`Could not write ${file}: ${w.err}`);
  const decision = consolidateReviewDecision(round, pair(tab), results, combined);
  const v = await verdictOf(pair(tab), round);
  const summary = results.map((r) => `${r.label} ${r.state === "pass" ? "✓" : r.state === "fail" ? "✗" : "?"}`).join(" · ");
  const curTab = pair(tab);
  const curTarget = curTab?.reviewTarget ?? {};
  const headNow = curTarget.headSha ?? (await gitHeadInfo(curTab))?.head ?? null;
  update(tab, {
    phase: "reviewed", verdict: v.verdict,
    reviewDecision: decision,
    reviewDecisions: { ...(curTab?.reviewDecisions ?? {}), [round]: decision },
    reviewTarget: { ...curTarget, lastReviewedSha: headNow },
    note: `Round ${round}: ${decision.summaryLine}`,
  });
  notify({
    title: `coderwriter: review round ${round} ready`,
    body: `${decision.summaryLine} · ${summary}`,
    level: decision.passed ? "success" : "info",
    action: { name: "tab.select", args: { id: tab } },
  });

  // Optional automatic GitHub push (never merges to main; never approves incomplete/failing reviews).
  const latest = pair(tab);
  if (latest?.reviewTarget?.pr?.number && latest?.ghPublish?.mode === "auto") {
    try {
      await publishPrReview(tab, round, { auto: true });
    } catch (e) {
      notify({
        title: `coderwriter: auto-push to PR #${latest.reviewTarget.pr.number} failed`,
        body: String(e.message ?? e),
        level: "error",
        action: { name: "tab.select", args: { id: tab } },
      });
    }
  }
  return v.verdict;
}

export function reviewWithFocus(tab, checks) {
  update(tab, { pauseReason: null });
  return job(tab, async (g) => {
    const p = pair(tab);
    if (!p || p.kind !== "review") throw new Error("Not a review tab");
    return prReviewRound(tab, g, checks);
  });
}

export function rereviewPr(tab) {
  update(tab, { pauseReason: null });
  return job(tab, async (g) => {
    const p = pair(tab);
    if (!p || p.kind !== "review") throw new Error("Not a review tab");
    const t = p.reviewTarget ?? {};
    let incremental = null;
    if (t.pr?.number) {
      update(tab, { phase: "reviewing", note: `Fetching latest commits for PR #${t.pr.number}…` });
      const prevSha = t.lastReviewedSha || t.headSha || (await gitHeadInfo(p))?.head || null;
      const fr = await gitExec(p, ["fetch", "-q", "origin", `pull/${t.pr.number}/head`], 60000);
      if (gen[tab] !== g) throw new Cancelled();
      if (fr.code !== 0) throw new Error(`Could not fetch PR #${t.pr.number}: ${linesOf((fr.stderr || fr.stdout || "").trim()).pop()}`);
      const fh = await gitExec(p, ["rev-parse", "FETCH_HEAD"], 10000);
      const newSha = fh.code === 0 ? fh.stdout.trim() : null;
      if (newSha && prevSha && newSha !== prevSha) {
        if (p.worktree) {
          const co = await gitExec(p, ["checkout", "-q", "--detach", "FETCH_HEAD"], 30000);
          if (co.code !== 0) throw new Error(`Could not check out new PR head: ${linesOf((co.stderr || co.stdout || "").trim()).pop()}`);
        }
        update(tab, { reviewTarget: { ...t, headSha: newSha } });
        incremental = { fromSha: prevSha, toSha: newSha };
      } else {
        notify({ title: "coderwriter", body: `PR #${t.pr.number} has no new commits since last review — re-running full review`, level: "info" });
      }
    }
    return prReviewRound(tab, g, null, incremental);
  });
}

export async function startReview({ space, folder, sourceFolder = null, reviewer, reviewer2 = null, dual = false, reviewTarget, reviewChecks, ghPublish = null, worktree = null, turnLimit = 30 }) {
  const machine = space.machine ?? null;
  const strip = (id) => (machine && id.startsWith(machine + "/") ? id.slice(machine.length + 1) : id);
  const raw = newTabId();
  const tab = machine ? `${machine}/${raw}` : raw;
  folder = folder || space.folder || home();
  sourceFolder = sourceFolder || folder;
  await excludeReviews(folder, machine);
  const launch = (role, agent) => launchRole({ spaceId: strip(space.id), rawTab: raw, machine, folder, role, agent, inTab: true, team: false, review: true });
  const r1 = await launch("reviewer", reviewer);
  const r2 = dual && reviewer2 ? await launch("reviewer2", reviewer2) : null;
  const pr = reviewTarget?.pr ?? null;
  const taskLabel = pr ? `PR #${pr.number}: ${pr.title}` : reviewTarget?.range || reviewTarget?.ref || "Uncommitted changes";
  update(tab, {
    tab, space: space.id, machine, folder, sourceFolder, task: taskLabel,
    kind: "review", dual: Boolean(dual && r2),
    reviewer: { agent: reviewer.key, name: reviewer.name, t: r1 },
    reviewer2: r2 ? { agent: reviewer2.key, name: reviewer2.name, t: r2 } : null,
    reviewTarget, reviewChecks, reviewStages: [],
    reviewDecision: null, reviewDecisions: {}, ghPublished: {},
    ghPublish: {
      mode: ghPublish?.mode === "auto" ? "auto" : "manual",
      autoApprove: Boolean(ghPublish?.autoApprove),
    },
    round: 0, max: 10, auto: false, worktree, turnLimit, verdict: null, phase: "starting", note: "Starting reviewer(s)…", started: Date.now(),
  });
  await cleanRoundFiles(pair(tab)).catch(() => null);
  const headInfo = await gitHeadInfo(pair(tab));
  if (headInfo) update(tab, { baseHead: headInfo.head, baseBranch: headInfo.branch });
  await checkpoint(tab, 0);
  for (let i = 0; i < 40; i++) {
    if (spaces().some((s) => s.tabs.some((x) => x.id === tab))) break;
    await sleep(250);
  }
  const shortTitle = pr ? `PR #${pr.number} · ${pr.title.slice(0, 20)}` : taskLabel.slice(0, 28);
  run("tab.rename", { id: tab, name: `review · ${shortTitle}` });
  run("tab.select", { id: tab });
  await job(tab, (g) => prReviewRound(tab, g));
  return tab;
}

// Start a pair: two agents in a new tab of `space`, writer left, reviewer right.
export async function start({ space, folder, sourceFolder = null, task, constraints = "", writer, reviewer, tester = null, pm = null, docs = null, max, auto, oneShot = false, lens = false, team = false, worktree = null, turnLimit = 30 }) {
  const machine = space.machine ?? null;
  const strip = (id) => (machine && id.startsWith(machine + "/") ? id.slice(machine.length + 1) : id);
  const raw = newTabId();
  const tab = machine ? `${machine}/${raw}` : raw;
  folder = folder || space.folder || home();
  sourceFolder = sourceFolder || folder;
  await excludeReviews(folder, machine);
  const agyPmAgent = team && pm?.key === "antigravity" ? await ensureAgyPmAgent(machine, folder) : false;
  // inTab: labelled into the new tab, which the app lays out side by side; a team's other
  // agents start without a pane and arrangeTeam() places them.
  const launch = (role, agent, inTab = true) => launchRole({ spaceId: strip(space.id), rawTab: raw, machine, folder, role, agent, inTab, team, oneShot, agyPmAgent });
  const w = await launch("writer", writer);
  const r = await launch("reviewer", reviewer, !team);
  const tt = team && tester ? await launch("tester", tester, false) : null;
  const pmT = team && pm ? await launch("pm", pm, false) : null;
  const dT = team && docs ? await launch("docs", docs, false) : null;
  const role = (a, t) => (t ? { agent: a.key, name: a.name, t } : null);
  const roles = Object.fromEntries(Object.entries({ tester: role(tester, tt), pm: role(pm, pmT), docs: role(docs, dT) }).filter(([, v]) => v));
  update(tab, {
    tab, space: space.id, machine, folder, sourceFolder, sourceBranch: worktree?.sourceBranch ?? null, task, constraints,
    writer: { agent: writer.key, name: writer.name, t: w },
    reviewer: { agent: reviewer.key, name: reviewer.name, t: r },
    ...(team ? { stages: teamStageIds(tt), roles } : {}),
    round: 0, max, auto, oneShot, lens, kind: team ? "team" : "pair", worktree, turnLimit, verdict: null, phase: "starting", note: "Starting agents", started: Date.now(),
  });
  // Clear stale top-level round files from earlier pairs in the same folder so Reviews and
  // repeat detection start clean (leaves custom subdirs/files inside .coderwriter/ alone).
  await cleanRoundFiles(pair(tab)).catch(() => null);
  // Round 0: the files and HEAD before the writer touches them (no-op outside a git repo).
  const headInfo = await gitHeadInfo(pair(tab));
  if (headInfo) update(tab, { baseHead: headInfo.head, baseBranch: headInfo.branch, ...(!worktree?.sourceBranch && headInfo.branch && headInfo.branch !== "HEAD" ? { sourceBranch: headInfo.branch } : {}) });
  await checkpoint(tab, 0);
  // The tab appears once the app adopts the labelled terminals.
  for (let i = 0; i < 40; i++) {
    if (spaces().some((s) => s.tabs.some((x) => x.id === tab))) break;
    await sleep(250);
  }
  const title = task ? `cw · ${task.replace(/\s+/g, " ").slice(0, 28)}` : "coderwriter";
  run("tab.rename", { id: tab, name: title });
  run("tab.select", { id: tab });
  if (team) await arrangeTeam(w, r, tt, pmT, dT);
  await job(tab, async (g) => {
    if (pmT) {
      // A plan from an earlier team in this folder must not pass for the new one.
      await removeRepoFiles(pair(tab), [PLAN, REPORT, PROGRESS]).catch(() => null);
      update(tab, { phase: "planning", note: task ? "The PM is planning" : "Give the PM your task in its pane" });
      await say(tab, g, pmT, "pm", pmBrief(task, constraints));
      await waitPlan(tab, g, null);
    } else if (task) {
      update(tab, { phase: "writing", note: oneShot ? "One-shot: writer is working" : "Writer is working" });
      await say(tab, g, w, "writer", writerBrief(task, { team, testCmd: pairTestCommand(pair(tab)), lens, oneShot, constraints }));
      update(tab, { phase: "written", note: "Writer finished: send to review" });
    } else {
      update(tab, { phase: "idle", note: "Type the task into the writer" });
    }
  });
  if (pair(tab)?.auto && !pmT) setAuto(tab, true); // with a PM, approving the plan starts the loop
  return tab;
}

// On load, re-attach any live Auto pair whose in-memory job was lost on reload (when the
// writer is mid-turn or waiting for review) instead of silently disabling Auto. Active jobs
// still running in memory (busy[tab]) are never interrupted.
export function resumeNote() {
  const live = new Set(terminals().filter((t) => t.state === "live").map((t) => t.address));
  const all = pairs();
  const reattach = [];
  let changed = false;
  for (const [tab, p] of Object.entries(all)) {
    if (busy[tab]) continue;
    if (all[tab].tests?.state === "running") {
      all[tab] = { ...all[tab], tests: null };
      changed = true;
    }
    const bothLive = live.has(p.writer?.t) && live.has(p.reviewer?.t);
    if (p.kind !== "review" && p.auto && bothLive && ["writing", "written", "fixing"].includes(p.phase)) {
      all[tab] = { ...all[tab], pauseReason: null, note: "Re-attached after reload: waiting for turn to finish" };
      reattach.push(tab);
      changed = true;
    } else if (["starting", "writing", "reviewing", "auditing", "fixing", "planning", "documenting", "reporting", "handing_over"].includes(p.phase) || p.auto) {
      all[tab] = { ...all[tab], auto: false, phase: "paused", pauseReason: "Herdr reloaded",
        note: p.kind === "review" ? "Paused (Herdr reloaded): press Re-review or Focus… to continue" : "Paused (Herdr reloaded): press Review, Handover or Auto to go on" };
      changed = true;
    }
  }
  if (changed) setShared(PAIRS, all);
  for (const tab of reattach) setAuto(tab, true);
}

// Drop pairs/reviews whose agents are all gone (tab closed).
export function prune() {
  const live = new Set(terminals().filter((t) => t.state === "live").map((t) => t.address));
  const all = pairs();
  const keep = Object.fromEntries(Object.entries(all).filter(([, p]) => live.has(p.writer?.t) || live.has(p.reviewer?.t) || live.has(p.reviewer2?.t)));
  if (Object.keys(keep).length === Object.keys(all).length) return;
  setShared(PAIRS, keep);
  // The pair's round snapshots go with it.
  for (const [tab, p] of Object.entries(all)) {
    if (keep[tab] || !p.folder || !p.tab) continue;
    gitExec(p, ["for-each-ref", "--format=%(refname)", `${refBase(p)}/`]).then((r) => {
      if (r.code !== 0) return;
      for (const ref of linesOf(r.stdout).filter(Boolean)) gitExec(p, ["update-ref", "-d", ref]).catch(() => null);
    }).catch(() => null);
  }
}
