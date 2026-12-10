// A lazy file browser for the focused pane's folder, with bounded read-only previews.
// coderwriter-files (a clone of Herdr's `files`) adds New folder, New file and Rename,
// edited inline in the tree: Enter applies, Esc or clicking away cancels.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window } from "herdr";

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const ICON = (name) => `mods/coderwriter-files/${name}.svg`;
const isLocalWin = () => window()?.platform === "windows" && !settings()?.wsl;
const isWin = (on, path) => (path && (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\"))) || (!on && isLocalWin());
const join = (a, b) => (!a ? b : /[\\/]$/.test(a) ? a + b : `${a}/${b}`);
const norm = (s) => {
  let p = (s ?? "").replace(/\\/g, "/");
  if (p.length > 1 && !/^[A-Za-z]:\/$/.test(p)) p = p.replace(/\/+$/, "");
  return p.replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase() + ":");
};
const psQuote = (s) => "'" + String(s ?? "").replace(/['‘’‚‛]/g, "$&$&") + "'";

// Git states, most urgent first: a folder takes the most urgent state inside it.
// Clean committed files keep the normal color; ignored ones (and everything in an
// ignored folder) are dimmed.
const STATES = {
  conflict: { rank: 6, letter: "!", label: "Conflict", tip: "Merge conflict", color: (t) => t.blocked },
  modified: { rank: 5, letter: "M", label: "Modified", tip: "Uncommitted changes, not staged", color: (t) => t.ansi3 },
  deleted: { rank: 4, letter: "D", label: "Deleted", tip: "Deleted, not committed", color: (t) => t.ansi1 },
  staged: { rank: 3, letter: "S", label: "Staged", tip: "Staged, ready to commit", color: (t) => t.ansi2 },
  untracked: { rank: 2, letter: "N", label: "New", tip: "New file, not tracked by git", color: (t) => t.ansi6 },
  ahead: { rank: 1, letter: "↑", label: "Unpushed", tip: "Committed, not pushed yet", color: (t) => t.ansi5 },
  ignored: { rank: 0, letter: "", label: "Ignored", tip: "Ignored by git", color: (t) => t.dim },
};

// One `git status --porcelain=v1` XY code → a state.
function stateOf(xy) {
  if (xy === "??") return "untracked";
  if (xy === "!!") return "ignored";
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflict";
  if (xy.includes("D")) return "deleted";
  if (xy[1] !== " ") return "modified";
  return "staged";
}

// A name for a new or renamed entry: no empty parts, ".", ".." or NUL; "/" only where
// nested folders are allowed (New folder makes a/b/c at once).
function badName(name, nested, win = false) {
  if (!name) return "Enter a name";
  if (name.includes("\0")) return "Names can't contain NUL";
  if (!nested && (name.includes("/") || (win && name.includes("\\")))) return win ? "Names can't contain / or \\" : "Names can't contain /";
  const parts = (win ? name.replace(/\\/g, "/") : name).split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "Not a valid name";
  if (win && parts.some((part) => /[<>:"|?*]/.test(part))) return 'Names can\'t contain < > : " | ? *';
  return null;
}

// Each refuses to replace something that's already there.
const SCRIPTS = {
  mkdir: 'cd -- "$1" || exit 2; if [ -e "$2" ] || [ -L "$2" ]; then echo "$2 already exists" >&2; exit 3; fi; mkdir -p -- "$2"',
  touch: 'cd -- "$1" || exit 2; if [ -e "$2" ] || [ -L "$2" ]; then echo "$2 already exists" >&2; exit 3; fi; set -C; : > "$2"',
  rename: 'cd -- "$1" || exit 2; if [ -e "$3" ] || [ -L "$3" ]; then echo "$3 already exists" >&2; exit 3; fi; mv -- "$2" "$3"',
};
const WIN_SCRIPTS = {
  mkdir: 'param($dir,$name) $target=[IO.Path]::Combine($dir,$name); if(Test-Path -LiteralPath $target){[Console]::Error.WriteLine("$name already exists"); exit 3}; [IO.Directory]::CreateDirectory($target)|Out-Null',
  touch: 'param($dir,$name) $target=[IO.Path]::Combine($dir,$name); if(Test-Path -LiteralPath $target){[Console]::Error.WriteLine("$name already exists"); exit 3}; $fs=[IO.File]::Open($target,[IO.FileMode]::CreateNew); $fs.Close()',
  rename: 'param($dir,$from,$to) $src=[IO.Path]::Combine($dir,$from); $dst=[IO.Path]::Combine($dir,$to); if((Test-Path -LiteralPath $dst) -and -not ($from -ieq $to)){[Console]::Error.WriteLine("$to already exists"); exit 3}; Move-Item -LiteralPath $src -Destination $dst',
};

async function runFileOp(mode, args, on, root) {
  const runPs = () => exec("powershell", ["-NoProfile", "-Command",
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { ${WIN_SCRIPTS[mode]} } ${args.map(psQuote).join(" ")}`], { on });
  if (isWin(on, root)) return runPs();
  try { return await exec("sh", ["-c", SCRIPTS[mode], "files", ...args], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return runPs();
    throw e;
  }
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && isLocalWin()) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {}; this.folderMarks = {};
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? join(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.folderMarks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {}, folderMarks = {};
        if (top?.code === 0) {
          const base = norm(top.stdout.trim());
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const git = (args) => exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, on }).catch(() => null);
          // `matching` lists an ignored folder once (node_modules/), not every file in it.
          const [status, ahead] = await Promise.all([
            git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"]),
            git(["diff", "--name-only", "-z", "--no-renames", "@{upstream}...HEAD"]),
          ]);
          if (ahead?.code === 0) for (const path of ahead.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) marks[`${base}/${path}`] = "ahead";
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            marks[`${base}/${entry.slice(3).replace(/\/$/, "")}`] = stateOf(entry.slice(0, 2));
          }
          // Each folder shows the most urgent state inside it (ignored files don't count).
          for (const [path, state] of Object.entries(marks)) {
            if (state === "ignored") continue;
            for (let dir = path.slice(0, path.lastIndexOf("/")); dir.length > base.length; dir = dir.slice(0, dir.lastIndexOf("/"))) {
              if ((STATES[folderMarks[dir]]?.rank ?? -1) >= STATES[state].rank) break;
              folderMarks[dir] = state;
            }
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.folderMarks = folderMarks; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(join(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // ---- create and rename -----------------------------------------------------------
  startEdit(mode, parent, name, cx) {
    if (!this.root) return;
    const input = InputState.new({ value: mode === "rename" ? name : "", placeholder: mode === "mkdir" ? "Folder name (a/b for nested)" : "File name" });
    if (mode === "rename") {
      const dot = name.lastIndexOf(".");
      input.set_selected_range({ start: 0, end: dot > 0 ? dot : name.length });
    }
    const edit = { mode, parent, name, input, busy: false, error: null };
    input.on("submit", (_e, cx) => this.commitEdit(edit, cx));
    input.on("change", (_e, cx) => { if (edit.error) { edit.error = null; cx.notify(); } });
    input.on("blur", (_e, cx) => { if (this.edit === edit && !edit.busy) { this.edit = null; cx.notify(); } });
    this.edit = edit;
    if (parent && mode !== "rename" && !this.folders.has(parent)) this.toggle(parent, cx);
    input.focus();
    cx.timer.after(50, () => { if (this.edit === edit) input.focus(); });
    cx.notify();
  }

  cancelEdit(cx) { this.edit = null; cx.notify(); }

  commitEdit(edit, cx) {
    if (edit.busy || this.edit !== edit) return;
    const win = isWin(this.on, this.root);
    const raw = edit.input.value().trim();
    const name = (win ? raw.replace(/[\\/]+$/, "") : raw.replace(/\/+$/, ""));
    if (edit.mode === "rename" && name === edit.name) { this.cancelEdit(cx); return; }
    const problem = badName(name, edit.mode === "mkdir", win);
    if (problem) { edit.error = problem; cx.notify(); return; }
    edit.busy = true;
    const context = this.context, dir = edit.parent ? join(this.root, edit.parent) : this.root;
    const cleanName = win && edit.mode === "mkdir" ? name.replace(/\\/g, "/") : name;
    const args = edit.mode === "rename" ? [dir, edit.name, cleanName] : [dir, cleanName];
    cx.spawn(async (cx) => {
      try {
        const r = await runFileOp(edit.mode, args, this.on, this.root);
        if (r.code !== 0) throw new Error((r.stderr || "That didn't work").trim().split(/\r?\n/).pop().replace(/^((mv|mkdir|sh): |files: \d+: )/, ""));
        if (!this.current(context)) return;
        const rel = (n) => (edit.parent ? `${edit.parent}/${n}` : n);
        if (edit.parent) this.folders.add(edit.parent);
        if (edit.mode === "rename") {
          const from = rel(edit.name), to = rel(cleanName), move = (p) => (p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p);
          this.folders = new Set([...this.folders].map(move));
          for (const p of [...this.entries.keys()]) if (p === from || p.startsWith(from + "/")) this.entries.delete(p);
          if (this.file && move(this.file) !== this.file) this.file = move(this.file);
        }
        this.edit = null;
        this.afterChange(cx);
      } catch (e) {
        edit.busy = false;
        edit.error = String(e.message ?? e);
        edit.input.focus();
      }
      cx.notify();
    });
  }

  // Re-read now, or once the load in progress ends.
  afterChange(cx) {
    if (!this.loading) { this.refresh(cx); return; }
    cx.timer.after(400, (cx) => this.afterChange(cx));
  }

  editRow(depth, t, entry) {
    const edit = this.edit, dir = entry ? entry.dir : edit.mode === "mkdir";
    const rows = [h_flex().id(`edit-${edit.mode}-${edit.parent}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).bg(t.selected)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.cancelEdit(cx); } })
      .child(div().w(12).flex_none())
      .child(svg(ICON(dir ? "folder" : "file")).size(14).flex_none().text_color(t.muted))
      .child(Input.new(edit.input).flex_1().min_w(0).h(22).px(6).rounded(5).border_1().border_color(edit.error ? t.blocked : t.accent)
        .bg(t.background).text_size(12.5).text_color(t.foreground))];
    if (edit.error) rows.push(div().id(`edit-error`).flex_none().pl(8 + depth * 18 + 40).pr(8).pb(3).text_size(11).text_color(t.blocked).child(edit.error));
    return rows;
  }

  action(t, id, icon, title, onClick) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.dim)
      .hover((s) => s.bg(t.background).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .tooltip(title)
      .child(svg(ICON(icon)).size(13));
  }

  // The git state shown for a row: an ignored folder dims everything in it.
  stateFor(path, dir, ignored) {
    if (ignored) return "ignored";
    const abs = `${norm(this.root)}/${path}`, own = this.marks[abs];
    if (!dir) return own ?? null;
    const inside = this.folderMarks[abs];
    return own === "ignored" ? own : (STATES[inside]?.rank ?? -1) > (STATES[own]?.rank ?? -1) ? inside : own ?? null;
  }

  // The states present in the shown tree, as a key under it.
  legend(t) {
    const present = new Set([...Object.values(this.marks), ...Object.values(this.folderMarks)]);
    const shown = Object.keys(STATES).filter((s) => present.has(s));
    if (!shown.length) return null;
    return h_flex().id("files-legend").flex_none().flex_wrap().gap_x(10).gap_y(2).px(10).py(6).border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
      .children(shown.map((s) => h_flex().id(`legend-${s}`).gap(4).items_center().tooltip(STATES[s].tip)
        .child(div().size(7).rounded(4).bg(STATES[s].color(t)))
        .child(STATES[s].label)));
  }

  rows(prefix, depth, out, t, ignored = false) {
    if (out.length >= TOTAL || depth > 40) return out;
    const edit = this.edit;
    if (edit && edit.mode !== "rename" && edit.parent === prefix) out.push(...this.editRow(depth, t, null));
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      const state = this.stateFor(path, entry.dir, ignored), look = state ? STATES[state] : null, color = look?.color(t);
      if (edit?.mode === "rename" && edit.parent === prefix && edit.name === entry.name) {
        out.push(...this.editRow(depth, t, entry));
        if (entry.dir && open) this.rows(path, depth + 1, out, t, state === "ignored");
        continue;
      }
      const hovered = this.hover === path && !edit;
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .child(entry.dir ? svg(`mods/coderwriter-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/coderwriter-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(color ?? t.muted))
        .on_hover((h, cx) => { if (h) this.hover = path; else if (this.hover === path) this.hover = null; cx.notify(); })
        .child(div().flex_1().min_w(0).truncate().text_color(color ?? t.foreground).child(entry.name))
        .when(hovered && entry.dir, el => el
          .child(this.action(t, `nf-${path}`, "file-plus", "New file", (cx) => this.startEdit("touch", path, "", cx)))
          .child(this.action(t, `nd-${path}`, "folder-plus", "New folder", (cx) => this.startEdit("mkdir", path, "", cx))))
        .when(hovered, el => el.child(this.action(t, `rn-${path}`, "pencil", "Rename", (cx) => this.startEdit("rename", prefix, entry.name, cx))))
        .when(Boolean(look) && state !== "ignored" && !hovered, el => el.child(entry.dir
          ? div().id(`mark-${path}`).size(6).mr(3).flex_none().rounded(3).bg(color).tooltip(`Contains: ${look.tip.toLowerCase()}`)
          : div().id(`mark-${path}`).w(12).flex_none().text_center().text_size(11).font_semibold().text_color(color).tooltip(look.tip).child(look.letter))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t, state === "ignored");
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    const t = theme(), legend = this.file ? null : this.legend(t);
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!this.file && Boolean(this.root), el => el
          .child(this.action(t, "root-new-file", "file-plus", "New file here", (cx) => this.startEdit("touch", "", "", cx)))
          .child(this.action(t, "root-new-folder", "folder-plus", "New folder here", (cx) => this.startEdit("mkdir", "", "", cx)))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || (!this.entries.get("")?.length && !(this.edit && this.edit.parent === "")), el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))))
        .when(Boolean(legend), el => el.child(legend)))
      .when(Boolean(this.file), el => el.child(this.code ? Editor.new(this.code).flex_1().min_h(0) : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
