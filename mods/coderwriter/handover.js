// The Handover dialog (role "handover", props.tab): shown after the PM writes its
// report (or after approval in Pair mode), or anytime from the bar's Handover button.
// Defaults to the original checked-out branch (e.g. S261109) or lets you pick/type any
// other local branch, and either commits & merges locally or applies as uncommitted
// changes. Like Plan and Audit, it leaves the request in shared(HANDOVER_REQ) and sends
// "coderwriter.handover" to the bar.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextView } from "gpui-base";
import { theme, closeOverlay, props, run, setShared, readTextFile } from "herdr";
import * as P from "./pair.js";
import { I, ROLE_COLOR, tilde } from "./agents.js";

export const HANDOVER_REQ = "coderwriter.handoverRequest";
const join = (folder, rel) => (folder.endsWith("/") ? folder + rel : `${folder}/${rel}`);
const norm = (s) => (s ?? "").replace(/\/+$/, "");

export class Handover {
  init(_props, cx) {
    this.tab = props().tab;
    this.info = null;
    this.report = null;
    this.loaded = false;
    this.mode = "merge"; // "merge" | "apply"
    const p = P.pair(this.tab);
    this.targetInput = InputState.new({ placeholder: "Target branch (existing or new)" });
    this.targetInput.on("change", (_e, cx) => cx.notify());
    this.targetInput.on("submit", () => this.submit());
    this.messageInput = InputState.new({ placeholder: "Commit message" });
    this.messageInput.set_value((p?.task ?? "").split("\n")[0].trim() || "Handover from coderwriter");
    this.messageInput.on("change", (_e, cx) => cx.notify());
    this.messageInput.on("submit", () => this.submit());
    this.load(cx);
  }

  load(cx) {
    const p = P.pair(this.tab);
    if (!p) { this.loaded = true; return; }
    cx.spawn(async (cx) => {
      const [info, report] = await Promise.all([
        P.inspectHandover(p),
        readTextFile(join(p.folder, P.REPORT), p.machine ? { on: p.machine } : {}).catch(() => null),
      ]);
      this.info = info;
      this.report = report;
      this.loaded = true;
      if (!this.targetInput.value().trim() && info?.defaultTarget) {
        this.targetInput.set_value(info.defaultTarget);
      }
      cx.notify();
    });
  }

  evaluate() {
    const p = P.pair(this.tab);
    const info = this.info;
    const target = this.targetInput.value().trim();
    const cur = info?.currentBranch ?? p?.worktree?.branch ?? p?.baseBranch ?? null;
    const wt = target ? info?.worktrees?.[target] ?? null : null;
    const isSameWt = Boolean(wt && info?.top && norm(wt.path) === norm(info.top));
    const exists = Boolean(target && info?.branches?.includes(target));
    const canApply = Boolean(wt && !isSameWt);
    const dirtyCount = info?.status?.length ?? 0;
    const hasWork = dirtyCount > 0 || (info?.ahead ?? 0) > 0 || (target && target !== cur);

    if (!p) return { ok: false, warn: true, note: "This session is gone.", canApply: false, target, cur, isSameWt, exists, wt };
    if (!this.loaded) return { ok: false, warn: false, note: "Inspecting git branches and worktrees…", canApply: false, target, cur, isSameWt, exists, wt };
    if (!info?.repo) return { ok: false, warn: true, note: "Not a git repository: nothing to merge or apply.", canApply: false, target, cur, isSameWt, exists, wt };
    if (!target) return { ok: false, warn: true, note: "Choose or type a target branch.", canApply: false, target, cur, isSameWt, exists, wt };
    if (/\s/.test(target) || target.startsWith("-")) return { ok: false, warn: true, note: "Branch name cannot contain spaces or start with '-'.", canApply: false, target, cur, isSameWt, exists, wt };
    if (!hasWork) return { ok: false, warn: true, note: "Working copy is clean and has no new commits to hand over.", canApply, target, cur, isSameWt, exists, wt };

    if (this.mode === "apply") {
      if (isSameWt) return { ok: false, warn: false, note: `Changes are already uncommitted on ${target} in this folder.`, canApply, target, cur, isSameWt, exists, wt };
      if (!wt) return { ok: false, warn: true, note: `${target} is not checked out in a working copy — use Commit & merge instead.`, canApply, target, cur, isSameWt, exists, wt };
      const extra = wt.dirty > 0 ? ` (${wt.dirty} uncommitted change${wt.dirty === 1 ? "" : "s"} there; aborts safely on conflict)` : "";
      return { ok: true, warn: wt.dirty > 0, note: `Applies the diff as uncommitted changes onto ${target} in ${tilde(wt.path)}${extra}.`, canApply, target, cur, isSameWt, exists, wt };
    }

    if (dirtyCount > 0 && !this.messageInput.value().trim()) {
      return { ok: false, warn: true, note: "Enter a commit message.", canApply, target, cur, isSameWt, exists, wt };
    }
    if (wt && !isSameWt) {
      if (wt.dirty > 0) {
        return {
          ok: false, warn: true, canApply, target, cur, isSameWt, exists, wt,
          note: `${target} in ${tilde(wt.path)} has ${wt.dirty} uncommitted change${wt.dirty === 1 ? "" : "s"}: commit or stash them before merging, or switch to Apply uncommitted.`,
        };
      }
      return { ok: true, warn: false, note: `Commits on ${cur ?? "this branch"} and merges into ${target} in ${tilde(wt.path)} (clean).`, canApply, target, cur, isSameWt, exists, wt };
    }
    if (isSameWt || target === cur) {
      return { ok: dirtyCount > 0, warn: dirtyCount === 0, note: dirtyCount > 0 ? `Commits the ${dirtyCount} uncommitted change${dirtyCount === 1 ? "" : "s"} directly on ${target}.` : `Working copy on ${target} is already clean.`, canApply, target, cur, isSameWt, exists, wt };
    }
    if (exists) {
      return { ok: true, warn: false, note: `Merges into local branch ${target} without changing your main working copy.`, canApply, target, cur, isSameWt, exists, wt };
    }
    return { ok: true, warn: false, note: `Creates new local branch ${target} with these changes.`, canApply, target, cur, isSameWt, exists, wt };
  }

  submit() {
    const state = this.evaluate();
    if (!state.ok) return;
    setShared(HANDOVER_REQ, {
      tab: this.tab,
      targetBranch: state.target,
      mode: this.mode,
      message: this.messageInput.value().trim(),
      at: Date.now(),
    });
    run("coderwriter.handover");
    closeOverlay(props().overlay);
  }

  branchChoices(p, cur) {
    const all = this.info?.branches ?? [];
    const seen = new Set();
    const out = [];
    const add = (b, tag = null) => {
      if (!b || seen.has(b) || !all.includes(b)) return;
      seen.add(b);
      out.push({ name: b, tag });
    };
    if (p?.sourceBranch) add(p.sourceBranch, "origin");
    if (this.info?.defaultTarget) add(this.info.defaultTarget, p?.sourceBranch ? null : "current");
    for (const b of all) {
      if (out.length >= 8) break;
      if (b === cur && p?.worktree) continue;
      if (b.startsWith("cw/")) continue;
      add(b, null);
    }
    if (!out.length && cur) add(cur, "current");
    return out;
  }

  button(t, id, label, onClick, { primary = false, enabled = true, icon = null } = {}) {
    return h_flex().id(id).h(30).px(12).gap(6).items_center().flex_none().rounded(7)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium()
      .when(!enabled, (el) => el.opacity(0.45))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)))
      .on_click(() => { if (enabled) onClick(); })
      .when(Boolean(icon), (el) => el.child(svg(I(icon)).size(13)))
      .child(label);
  }

  modeCard(t, id, icon, title, desc, enabled = true) {
    const on = this.mode === id;
    return h_flex().id(`ho-mode-${id}`).flex_1().min_w(0).gap(9).px(10).py(8).items_start().rounded(8)
      .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
      .when(!enabled, (el) => el.opacity(0.5))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { if (enabled) { this.mode = id; cx.notify(); } })
      .child(svg(I(icon)).size(14).mt(1).flex_none().text_color(on ? t.accent : t.dim))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(6).items_center()
          .child(div().font_medium().text_color(t.foreground).child(title))
          .when(on, (el) => el.child(svg(I("check")).size(12).text_color(t.accent))))
        .child(div().text_size(11.3).text_color(t.dim).child(desc)));
  }

  render() {
    const t = theme();
    const p = P.pair(this.tab);
    const state = this.evaluate();
    const busy = p ? P.isBusy(p.tab) : false;
    const isTeam = p?.kind === "team";
    const dirtyCount = this.info?.status?.length ?? 0;
    const choices = this.branchChoices(p, state.cur);
    const subtitle = !p ? "This session is gone."
      : p.worktree ? `Worktree branch ${state.cur ?? p.worktree.branch} · ${dirtyCount} uncommitted file${dirtyCount === 1 ? "" : "s"}${this.info?.ahead ? ` · ${this.info.ahead} commit${this.info.ahead === 1 ? "" : "s"} ahead` : ""}`
      : `Branch ${state.cur ?? p.baseBranch ?? "unknown"} · ${dirtyCount} uncommitted file${dirtyCount === 1 ? "" : "s"}`;
    const primaryLabel = !state.target ? "Hand over"
      : this.mode === "apply" ? `Apply to ${state.target}`
      : state.target === state.cur ? `Commit on ${state.target}`
      : !state.exists ? `Create ${state.target}`
      : `Merge into ${state.target}`;

    return v_flex().size_full().bg(t.popover).text_size(12.5).text_color(t.foreground)
      .child(v_flex().flex_none().gap(4).px(18).pt(16).pb(10).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(svg(I("branch")).size(15).text_color(t[isTeam ? ROLE_COLOR.pm : ROLE_COLOR.writer]))
          .child(div().text_size(14).font_semibold().child(isTeam ? "PM Handover" : "Handover")))
        .child(div().text_size(11.8).text_color(t.dim).truncate().child(subtitle)))
      .child(div().id("ho-body").flex_1().min_h(0).overflow_y_scrollbar().child(v_flex().gap(12).px(18).py(12)
        .when(this.report != null, (el) => el.child(v_flex().gap(5)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("PM report"))
          .child(div().id("ho-report-box").max_h(190).overflow_y_scrollbar().rounded(7).border_1().border_color(t.border).bg(t.background).px(11).py(8)
            .child(TextView.markdown("ho-report", this.report).selectable(true)))))
        .when(this.report == null && dirtyCount > 0, (el) => el.child(v_flex().gap(4)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child(`Changed files (${dirtyCount})`))
          .child(v_flex().gap(2).rounded(7).border_1().border_color(t.border).bg(t.background).px(10).py(7).text_size(11.5).font_family("JetBrains Mono").text_color(t.muted)
            .children(this.info.status.slice(0, 8).map((line) => div().truncate().child(line)))
            .when(dirtyCount > 8, (e2) => e2.child(div().text_color(t.dim).child(`… +${dirtyCount - 8} more`))))))
        .child(v_flex().gap(6)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Target branch"))
          .when(choices.length > 0, (el) => el.child(h_flex().flex_wrap().gap(5).children(choices.map((b) => {
            const on = b.name === state.target;
            return h_flex().id(`ho-br-${b.name}`).h(25).px(9).gap(5).items_center().flex_none().rounded(6).text_size(11.8)
              .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
              .text_color(on ? t.foreground : t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { this.targetInput.set_value(b.name); cx.notify(); })
              .child(svg(I("branch")).size(11).text_color(on ? t.accent : t.dim))
              .child(b.name)
              .when(Boolean(b.tag), (e2) => e2.child(div().text_size(10.5).text_color(t.dim).child(`(${b.tag})`)));
          }))))
          .child(Input.new(this.targetInput).h(30).px(9).rounded(7).border_1().border_color(t.accent).bg(t.background).text_size(12.5).text_color(t.foreground))
          .child(h_flex().gap(6).items_start().text_size(11.3).text_color(state.warn ? t.blocked : t.dim)
            .when(state.warn, (el) => el.child(svg(I("alert")).size(12).flex_none().mt(1)))
            .child(div().flex_1().min_w(0).child(state.note))))
        .child(v_flex().gap(6)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("How to hand over"))
          .child(h_flex().gap(8)
            .child(this.modeCard(t, "merge", "branch", "Commit & merge", "Commit locally and merge into target branch", true))
            .child(this.modeCard(t, "apply", "pen", "Apply uncommitted", state.canApply ? "Apply diff to target working copy (no commit)" : "Needs target checked out in a working copy", state.canApply || this.mode === "apply"))))
        .when(this.mode === "merge", (el) => el.child(v_flex().gap(5)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Commit message"))
          .child(Input.new(this.messageInput).h(30).px(9).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12.3).text_color(t.foreground))
          .when(dirtyCount === 0 && this.loaded, (e2) => e2.child(div().text_size(11).text_color(t.dim).child("No uncommitted changes to commit — will merge existing commits.")))))))
      .child(h_flex().flex_none().gap(8).px(18).py(12).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child("Local git only (never pushes) · Esc closes"))
        .child(this.button(t, "ho-cancel", p?.worktree ? "Keep in worktree" : "Not now", () => closeOverlay(props().overlay)))
        .child(this.button(t, "ho-go", primaryLabel, () => this.submit(), { primary: true, enabled: state.ok && !busy, icon: this.mode === "apply" ? "pen" : "branch" })));
  }
}
