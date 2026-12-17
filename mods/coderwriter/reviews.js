// The Reviews side panel: the reviewer's rounds (.coderwriter/review-<n>.md) for
// the shown pair, or for the focused pane's folder when the tab isn't a pair. For a team
// it is the team's panel: per round the summary, the coder's notes and each check's own
// report, and the PM's plan and report.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { theme, spaces, panes, focused, readTextFile, home, notify } from "herdr";
import * as P from "./pair.js";

const I = (name) => `mods/coderwriter/icons/${name}.svg`;
const tilde = (path) => P.tildePath(path, home());
const join = P.joinPath;

function verdictOf(text) {
  const m = /VERDICT:\s*(APPROVED|CHANGES[_ ]REQUESTED|INCOMPLETE)/i.exec(text ?? "");
  return !m ? "unknown" : /^APPROVED$/i.test(m[1]) ? "approved" : /^INCOMPLETE$/i.test(m[1]) ? "incomplete" : "changes";
}

export class Reviews {
  init(_props, cx) {
    this.key = null;      // which folder/machine the list is for
    this.rounds = [];     // [{ n, text, verdict }]
    this.selected = null; // round number, null: the latest
    this.confirm = null;  // the restore asked for once (a second click does it)
    this.loading = false;
    this.view = "summary"; // a team's view: summary, coder, a stage id, plan or report (or "comments" in review mode)
    this.extra = {};       // "<round>:<view>" → that file's text (null: not written)
    this.names = new Set(); // what .coderwriter/ holds
    this.toggled = {};     // "<round>:<commentId>" → boolean override for Copy MD / GitHub push selection
    this.ghEvent = {};     // "<round>" → "COMMENT" | "REQUEST_CHANGES" | "APPROVE"
    this.pushing = false;  // true while pushing a review to GitHub
    this.refresh(cx);
    cx.timer.every(5000, (cx) => this.refresh(cx));
  }

  where() {
    const space = spaces().find((s) => s.active);
    const f = focused();
    const tab = f?.tab ?? space?.tabs.find((x) => x.active)?.id;
    const pair = tab ? P.pair(tab) : null;
    if (pair) return { pair, folder: pair.folder, on: pair.machine ?? null };
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    return { pair: null, folder: pane?.cwd || f?.cwd || space?.folder || null, on: space?.machine ?? null };
  }

  refresh(cx) {
    if (this.loading) return;
    const { folder, on } = this.where();
    const key = JSON.stringify([folder, on]);
    if (key !== this.key) { this.key = key; this.rounds = []; this.selected = null; this.view = "summary"; this.extra = {}; this.toggled = {}; this.ghEvent = {}; }
    if (!folder) { cx.notify(); return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const opts = on ? { on } : {};
        const entries = await P.listDir(join(folder, P.REVIEW_DIR), on);
        const nums = entries.map((l) => /^review-(\d+)\.md$/.exec(l)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
        const rounds = [];
        for (const n of nums) {
          let text = null;
          try { text = await readTextFile(join(folder, `${P.REVIEW_DIR}/review-${n}.md`), opts); } catch { text = null; }
          if (text != null) rounds.push({ n, text, verdict: verdictOf(text) });
        }
        if (this.key === key) {
          this.rounds = rounds;
          this.names = new Set(entries);
          if (!rounds.length && this.view === "summary" && this.names.has("plan.md")) this.view = "plan"; // a team before its first round
          if (this.view !== "summary" && this.view !== "comments") await this.loadView(folder, opts);
        }
      } catch { /* folder gone or machine away: keep what we had */ }
      this.loading = false;
      cx.notify();
    });
  }

  // The file a team view shows for round n.
  fileFor(view, n) {
    if (view === "plan") return P.PLAN;
    if (view === "report") return P.REPORT;
    if (view === "docs") return P.DOCS;
    if (view === "handover") return P.HANDOVER;
    if (view === "tests") return `${P.REVIEW_DIR}/tests-${n}.txt`;
    return `${P.REVIEW_DIR}/round-${n}/${view}.md`;
  }
  viewKey(view, n) { return ["plan", "report", "docs", "handover"].includes(view) ? view : `${n}:${view}`; }
  async loadView(folder, opts) {
    const n = this.selected ?? this.rounds[this.rounds.length - 1]?.n ?? 0;
    let text = null;
    try { text = await readTextFile(join(folder, this.fileFor(this.view, n)), opts); } catch { text = null; }
    this.extra[this.viewKey(this.view, n)] = text;
  }
  show(view, cx) {
    this.view = view;
    const { folder, on } = this.where();
    if (view !== "summary" && view !== "comments" && folder) cx.spawn(async (cx) => { await this.loadView(folder, on ? { on } : {}); cx.notify(); });
    cx.notify();
  }

  render(cx) {
    const t = theme();
    const { pair, folder } = this.where();
    const key = JSON.stringify([folder, pair?.machine ?? spaces().find((s) => s.active)?.machine ?? null]);
    if (key !== this.key && !this.loading) this.refresh(cx);
    const color = { approved: t.done ?? t.ansi2, changes: t.blocked, incomplete: t.working, unknown: t.dim };
    const label = { approved: "PASS", changes: "FAIL · Changes requested", incomplete: "INCOMPLETE", unknown: "No verdict" };
    const current = this.rounds.find((r) => r.n === this.selected) ?? this.rounds[this.rounds.length - 1] ?? null;

    const isReview = pair?.kind === "review";
    const prObj = isReview ? pair.reviewTarget?.pr : null;
    const decision = isReview && current ? (pair.reviewDecisions?.[current.n] ?? (current.n === pair.round ? pair.reviewDecision : null)) : null;
    const decStatus = decision?.status ?? (current?.verdict === "approved" ? "pass" : current?.verdict === "incomplete" ? "incomplete" : current?.verdict === "changes" ? "fail" : "unknown");
    const canApprove = decision ? Boolean(decision.canApprove) : current?.verdict === "approved";
    const ghPub = isReview && current ? pair.ghPublished?.[current.n] : null;
    const defaultGhEvent = canApprove
      ? (pair?.ghPublish?.autoApprove ? "APPROVE" : "COMMENT")
      : decStatus === "fail" ? "REQUEST_CHANGES" : "COMMENT";
    let chosenEvent = current ? (this.ghEvent[current.n] ?? defaultGhEvent) : "COMMENT";
    if (chosenEvent === "APPROVE" && !canApprove) chosenEvent = "COMMENT";

    const subline = !pair ? tilde(folder ?? "No folder")
      : isReview ? `${pair.dual ? `${pair.reviewer?.name ?? "R1"} + ${pair.reviewer2?.name ?? "R2"}` : (pair.reviewer?.name ?? "Reviewer")} · ${prObj ? `PR #${prObj.number}${prObj.author?.login ? ` (@${prObj.author.login})` : ""}` : (pair.reviewTarget?.range || pair.reviewTarget?.ref || "uncommitted")} · round ${pair.round ?? 0}`
      : `${pair.writer?.name ?? "Writer"} → ${pair.reviewer?.name ?? "Reviewer"} · round ${pair.round ?? 0}/${pair.max}`;
    const comments = isReview && current ? P.extractReviewComments(current.text) : [];
    const hasNonNit = comments.some((c) => c.severity !== "nit");
    const isChecked = (c) => {
      const k = `${current?.n}:${c.id}`;
      return k in this.toggled ? this.toggled[k] : (!hasNonNit || c.severity !== "nit");
    };
    const checkedIds = new Set(comments.filter(isChecked).map((c) => c.id));
    const copyLabel = isReview && comments.length ? `Copy MD (${checkedIds.size})` : "Copy MD";
    const copyText = () => {
      const v = this.view || (isReview ? "comments" : "summary");
      if (isReview && (v === "comments" || v === "summary")) {
        if (!current?.text) return null;
        return P.formatForGitHub(current.text, pair, current.n, comments.length ? checkedIds : null);
      }
      const raw = v === "summary" ? current?.text : (this.extra[this.viewKey(v, current?.n ?? 0)] ?? current?.text);
      return raw || null;
    };
    const pushToGitHub = (cx) => {
      if (!prObj || !current || this.pushing || busy) return;
      this.pushing = true;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          await P.publishPrReview(pair.tab, current.n, {
            selectedIds: comments.length ? checkedIds : null,
            event: chosenEvent,
            auto: false,
          });
        } catch (e) {
          notify({ title: `coderwriter: push to PR #${prObj.number} failed`, body: String(e.message ?? e), level: "error" });
        }
        this.pushing = false;
        cx.notify();
      });
    };

    const header = v_flex().flex_none().gap(4).px(12).pt(10).pb(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(7).items_center()
        .child(svg(I("search")).size(14).text_color(t.ansi5))
        .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child("Reviews"))
        .when(Boolean(current), (el) => el.child(h_flex().id("rv-copy").h(22).px(7).gap(4).items_center().rounded(5)
          .border_1().border_color(t.border).bg(t.background).text_size(11).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .tooltip("Copy clean conversational Markdown (checked items) to paste into GitHub")
          .on_click((_e, cx) => {
            const md = copyText();
            if (!md) return;
            cx.write_to_clipboard(md);
            notify({ title: "coderwriter", body: "Copied clean Markdown to clipboard", level: "info" });
          })
          .child(copyLabel)))
        .child(div().id("rv-refresh").size(22).flex().items_center().justify_center().rounded(5).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.refresh(cx))
          .child(svg(I("repeat")).size(12))))
      .child(div().text_size(11.3).text_color(t.dim).truncate().child(subline))
      .when(Boolean(pair?.note), (el) => el.child(h_flex().gap(6).items_center().text_size(11.3).text_color(t.muted)
        .when(P.isBusy(pair.tab), (el) => el.child(svg(I("spinner")).size(11).flex_none().text_color(t.working).spin(900)))
        .child(div().truncate().child(pair.note))));

    const chips = this.rounds.length < 2 ? null : h_flex().id("rv-rounds").flex_none().flex_wrap().gap(4).px(10).py(7).border_b(1).border_color(t.border)
      .children(this.rounds.map((r) => {
        const on = current?.n === r.n;
        return h_flex().id(`rv-${r.n}`).h(24).px(8).gap(5).flex_none().items_center().rounded(6).text_size(11.8)
          .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
          .text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { this.selected = r.n; this.confirm = null; this.show(this.view, cx); })
          .child(div().size(6).rounded(3).bg(color[r.verdict]))
          .child(`Round ${r.n}`)
          .when(Boolean(pair?.audits?.[r.n]), (el) => el.child(svg(I("shield")).size(11).text_color(t.dim)));
      }));

    const empty = (title, body) => v_flex().flex_1().items_center().justify_center().gap(6).px(24).text_center()
      .child(svg(I("search")).size(22).text_color(t.border))
      .child(div().text_size(12.8).text_color(t.muted).child(title))
      .child(div().text_size(11.5).text_color(t.dim).child(body));

    // Restore: back to the files this round reviewed (or the start), undoable.
    const busy = pair ? P.isBusy(pair.tab) : false;
    const restoreButton = (n, label) => {
      const asked = this.confirm === n;
      return h_flex().id(`rv-restore-${n}`).h(22).px(7).gap(5).flex_none().items_center().rounded(6).text_size(11.3)
        .border_1().border_color(asked ? t.blocked : t.border).bg(asked ? t.blocked + "1f" : t.background)
        .text_color(asked ? t.blocked : t.muted)
        .when(busy, (el) => el.opacity(0.45))
        .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(asked ? t.blocked : t.foreground)))
        .on_click((_e, cx) => {
          if (busy) return;
          if (!asked) { this.confirm = n; cx.notify(); return; }
          this.confirm = null;
          P.restore(pair.tab, n);
          cx.notify();
        })
        .child(svg(I("restore")).size(11))
        .child(asked ? "Click again: replaces the files" : label);
    };
    const undoBar = !pair?.undo ? null : h_flex().flex_none().gap(8).px(12).py(6).items_center().border_b(1).border_color(t.border)
      .bg(t.selected).text_size(11.5).text_color(t.muted)
      .child(svg(I("restore")).size(12).flex_none().text_color(t.accent))
      .child(div().flex_1().min_w(0).truncate().child(`Files restored to ${pair.restored ?? "a snapshot"}`))
      .child(div().id("rv-undo").text_color(busy ? t.dim : t.accent).when(!busy, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)))
        .on_click(() => { if (!busy) P.undoRestore(pair.tab); }).child("Undo"));
    const cps = pair?.checkpoints ?? {};
    const prev = current ? this.rounds.find((r) => r.n === current.n - 1) : null;
    const repeats = current && prev && current.verdict === "changes" ? P.repeatedFindings(prev.text, current.text) : [];

    // A team or review tab: which report of the round to show, and the PM's plan and report.
    const team = pair?.kind === "team";
    const stageIds = (pair?.stages ?? []).filter((id) => id !== "tests" || (current && this.names.has(`tests-${current.n}.txt`)));
    const reviewStageLabel = (id) => {
      if (id === "tests") return "Tests";
      const [who, kind] = id.split("-");
      const k = kind === "security" ? "Security" : "Quality";
      return pair?.dual ? `${who.toUpperCase()} ${k}` : k;
    };
    const revStageIds = isReview ? ((current && pair?.reviewStagesByRound?.[current.n]) ?? pair?.reviewStages ?? []).filter((id) => id !== "tests" || (current && this.names.has(`tests-${current.n}.txt`))) : [];
    const views = isReview ? (current ? [["comments", `Comments (${comments.length})`], ["summary", "Full"], ...revStageIds.map((id) => [id, reviewStageLabel(id)])] : [])
      : !team ? (this.names.has("handover.md") ? [...(current ? [["summary", "Summary"]] : []), ["handover", "Handover"]] : []) : [
      ...(current ? [["summary", "Summary"], ["coder", "Coder notes"], ...stageIds.map((id) => [id, P.STAGES[id]?.name ?? id])] : []),
      ...(this.names.has("plan.md") ? [["plan", "Plan"]] : []), ...(this.names.has("docs.md") ? [["docs", "Docs"]] : []),
      ...(this.names.has("report.md") ? [["report", "Report"]] : []), ...(this.names.has("handover.md") ? [["handover", "Handover"]] : []),
    ];
    const defaultView = isReview ? "comments" : "summary";
    const view = views.some(([v]) => v === this.view) && !(isReview && this.view === "summary" && !this._pickedSummary) ? this.view : defaultView;
    const viewChips = views.length < (current ? 2 : 1) ? null : h_flex().id("rv-views").flex_none().flex_wrap().gap(4).px(10).py(6).border_b(1).border_color(t.border)
      .children(views.map(([v, name]) => {
        const on = v === view;
        return div().id(`rv-view-${v}`).h(22).px(7).flex().items_center().flex_none().rounded(5).text_size(11.5)
          .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
          .when(on, (el) => el.font_medium())
          .hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { this._pickedSummary = v === "summary"; this.show(v, cx); })
          .child(name);
      }));
    const other = view !== "summary" && view !== "comments" ? this.extra[this.viewKey(view, current?.n ?? 0)] : undefined;
    const otherText = other === undefined ? "Loading…" : other === null ? `Not written yet (${this.fileFor(view, current?.n ?? 0)}).`
      : view === "tests" ? "```text\n" + other.trimEnd() + "\n```" : other;

    const sevColor = { critical: t.blocked, blocker: t.blocked, important: t.working, question: t.accent, nit: t.dim };
    const commentsBody = () => {
      if (!comments.length) {
        return v_flex().gap(8).px(12).py(14)
          .child(div().text_size(12.3).text_color(t.muted).child(decStatus === "incomplete"
            ? "No inline findings extracted, but the review is incomplete."
            : "No inline findings — looks clean and ready to go."))
          .child(h_flex().id("rv-copy-lgtm").h(26).px(9).gap(5).items_center().flex_none().rounded(6)
            .border_1().border_color(t.border).bg(t.raised).text_size(11.5).text_color(t.foreground)
            .cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              const md = P.formatForGitHub(current.text, pair, current.n, new Set());
              cx.write_to_clipboard(md);
              notify({ title: "coderwriter", body: "Copied approval note to clipboard", level: "info" });
            })
            .child("Copy note"));
      }
      return v_flex().gap(8).px(10).py(8)
        .child(div().px(2).text_size(11).text_color(t.dim).child(prObj
          ? "Check the comments to include, then Push to GH (posts inline line comments & suggestions) or Copy MD."
          : "Click Copy on any card to paste onto that line/commit in GitHub, or check items + Copy MD."))
        .children(comments.map((c) => {
          const on = isChecked(c);
          const sc = sevColor[c.severity] ?? t.dim;
          return v_flex().id(`rv-c-${current.n}-${c.id}`).gap(6).p(9).rounded(7)
            .border_1().border_color(on ? t.border : t.border + "66").bg(on ? t.background : t.background + "66")
            .when(!on, (el) => el.opacity(0.55))
            .child(h_flex().gap(6).items_center()
              .child(div().id(`rv-chk-${current.n}-${c.id}`).size(15).flex_none().flex().items_center().justify_center().rounded(4)
                .border_1().border_color(on ? t.accent : t.input).bg(on ? t.accent : t.background).cursor_pointer()
                .on_click((_e, cx) => { this.toggled[`${current.n}:${c.id}`] = !on; cx.notify(); })
                .when(on, (el) => el.child(svg(I("check")).size(10).text_color(t.accent_foreground))))
              .when(Boolean(c.location), (el) => div().min_w(0).truncate().px(6).h(18).flex().items_center().rounded(4)
                .bg(t.selected).text_size(11).font_family("JetBrains Mono").text_color(t.foreground).child(c.location))
              .when(Boolean(c.severity), (el) => div().flex_none().px(5).h(17).flex().items_center().rounded(4)
                .bg(sc + "22").text_size(10.2).font_semibold().text_color(sc).child(c.severity))
              .when(Boolean(c.both), (el) => div().flex_none().px(5).h(17).flex().items_center().rounded(4)
                .bg((t.done ?? t.ansi2) + "22").text_size(10.2).font_semibold().text_color(t.done ?? t.ansi2).child("both"))
              .when(Boolean(pair?.dual && !c.both && (c.source === "r1" || c.source === "r2")), (el) => div().flex_none().px(5).h(17).flex().items_center().rounded(4)
                .bg(t.border + "66").text_size(10).text_color(t.muted).child(c.source.toUpperCase()))
              .when(Boolean(c.hasSuggestion), (el) => div().flex_none().px(5).h(17).flex().items_center().rounded(4)
                .bg(t.accent + "22").text_size(10).font_semibold().text_color(t.accent).child("suggestion"))
              .child(div().flex_1())
              .child(h_flex().id(`rv-copy-${current.n}-${c.id}`).h(21).px(7).items_center().flex_none().rounded(5)
                .border_1().border_color(t.border).bg(t.raised).text_size(10.8).text_color(t.foreground)
                .cursor_pointer().hover((s) => s.bg(t.hover))
                .tooltip("Copy conversational Markdown to paste on this line or commit in GitHub")
                .on_click((_e, cx) => {
                  cx.write_to_clipboard(c.inlineMd + "\n");
                  notify({ title: "coderwriter", body: c.location ? `Copied comment for ${c.location}` : "Copied inline comment", level: "info" });
                })
                .child("Copy")))
            .child(div().text_size(12).text_color(t.foreground)
              .child(TextView.markdown(`rv-cm-${current.n}-${c.id}`, c.inlineMd).selectable(true)));
        }));
    };

    // Consolidated decision & GitHub publish bar (review mode only, never merges to main).
    const ghMode = pair?.ghPublish?.mode === "auto" ? "auto" : "manual";
    const ghAutoApprove = Boolean(pair?.ghPublish?.autoApprove);
    const eventPill = (ev, lbl, enabled = true, tip = "") => {
      const on = chosenEvent === ev;
      return div().id(`rv-ghev-${ev.toLowerCase()}`).h(21).px(7).flex().items_center().flex_none().rounded(5).text_size(10.8)
        .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
        .text_color(enabled ? (on ? t.foreground : t.muted) : t.dim)
        .when(on, (el) => el.font_semibold())
        .when(!enabled, (el) => el.opacity(0.45))
        .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
        .when(Boolean(tip), (el) => el.tooltip(tip))
        .on_click((_e, cx) => { if (enabled && current) { this.ghEvent[current.n] = ev; cx.notify(); } })
        .child(lbl);
    };
    const decisionBanner = !(isReview && current) ? null : v_flex().flex_none().mx(10).mt(7).mb(2).p(8).gap(6).rounded(7)
      .border_1().border_color(color[current.verdict] + "66").bg(color[current.verdict] + "12")
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(h_flex().px(7).h(19).gap(4).items_center().flex_none().rounded(5)
          .bg(color[current.verdict] + "28").text_color(color[current.verdict]).text_size(11).font_semibold()
          .child(svg(I(decStatus === "pass" ? "check" : decStatus === "fail" ? "x" : "alert")).size(11))
          .child(decStatus === "pass" ? "PASS" : decStatus === "fail" ? "FAIL" : decStatus === "incomplete" ? "INCOMPLETE" : "NO VERDICT"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.3).text_color(t.foreground)
          .child(decision?.agreement
            ? decision.agreement
            : decStatus === "pass" ? "All checks passed — ready to approve"
            : decStatus === "fail" ? "Blocking or important findings to address"
            : "Checks incomplete — approval disabled"))
        .when(Boolean(ghPub), (el) => h_flex().id("rv-gh-open-pub").px(6).h(18).gap(4).items_center().flex_none().rounded(4)
          .bg((t.done ?? t.ansi2) + "24").text_color(t.done ?? t.ansi2).text_size(10.5).font_semibold()
          .cursor_pointer().hover((s) => s.opacity(0.85))
          .tooltip(`Posted to GitHub (${ghPub.event}${ghPub.inlineCount ? `, ${ghPub.inlineCount} inline` : ""}${ghPub.fallbackNote ? ` · ${ghPub.fallbackNote}` : ""}). Click to open.`)
          .on_click((_e, cx) => { if (ghPub.url) cx.open_url(ghPub.url); })
          .child(svg(I("check")).size(10))
          .child(`Pushed (${ghPub.event})`)))
      .when(Boolean(prObj), (el) => el.child(v_flex().gap(5).pt(4).border_t(1).border_color(t.border + "88")
        .child(h_flex().gap(4).items_center().flex_wrap()
          .child(eventPill("COMMENT", "Comment", true, "Post conversational summary + checked inline comments without formal approval/block"))
          .child(eventPill("REQUEST_CHANGES", "Request changes", true, "Request changes on GitHub with checked inline comments"))
          .child(eventPill("APPROVE", "Approve", canApprove, canApprove ? "Approve this PR on GitHub (never merges to main)" : "Disabled: review must be complete and PASS to approve"))
          .child(div().flex_1())
          .child(h_flex().id("rv-gh-push").h(23).px(9).gap(5).items_center().flex_none().rounded(6)
            .border_1().border_color(t.solid).bg(t.solid).text_color(t.solid_foreground).text_size(11.2).font_semibold()
            .when(this.pushing || busy, (el) => el.opacity(0.5))
            .when(!this.pushing && !busy, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)))
            .tooltip(`Push ${chosenEvent} review to PR #${prObj.number}${comments.length ? ` with ${checkedIds.size} selected comment(s)` : ""} (never merges to main)`)
            .on_click((_e, cx) => pushToGitHub(cx))
            .when(this.pushing, (el) => el.child(svg(I("spinner")).size(11).spin(900)))
            .child(this.pushing ? "Pushing…" : ghPub ? "Push again" : `Push to GH${comments.length ? ` (${checkedIds.size})` : ""}`)))
        .child(h_flex().gap(8).items_center().text_size(10.5).text_color(t.dim)
          .child(div().flex_1().truncate().child(`Mode: ${ghMode === "auto" ? "Auto-push" : "Manual"} · Auto-approve: ${ghAutoApprove ? "on" : "off"} · Never merges`))
          .child(div().id("rv-gh-autoapprove").text_color(ghAutoApprove ? t.accent : t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .tooltip("Toggle automatic GitHub APPROVE when a round is complete & passes (never merges)")
            .on_click(() => P.setReviewGhPublish(pair.tab, { autoApprove: !ghAutoApprove }))
            .child(ghAutoApprove ? "Auto-approve: ON" : "Auto-approve: OFF")))));

    let content;
    if (!folder) content = empty("No folder", "Focus a terminal to see its reviews.");
    else if (["plan", "report", "docs", "handover"].includes(view)) content = div().id("rv-body").flex_1().min_h(0).overflow_y_scrollbar()
      .child(div().px(12).py(10).text_size(12.5).text_color(t.foreground).child(TextView.markdown(`rv-${view}`, otherText).selectable(true)));
    else if (!current) content = empty(this.loading ? "Looking for reviews…" : "No reviews yet",
      isReview ? "Reviewers are checking the diff. Use Focus… or Re-review in the bar above anytime."
        : pair ? "Press Review in the bar above once the writer is done."
        : "Start a review, pair, or team from the bar above; each review round shows here.");
    else content = v_flex().flex_1().min_h(0)
      .when(Boolean(decisionBanner), (el) => el.child(decisionBanner))
      .when(!isReview, (el) => el.child(h_flex().flex_none().px(12).pt(9).pb(3).gap(8).items_center()
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Round ${current.n}${pair?.audits?.[current.n] ? " · audit" : ""}`))
        .child(div().px(7).h(18).flex().items_center().rounded(5).bg(color[current.verdict] + "26").text_color(color[current.verdict]).text_size(11).font_semibold().child(label[current.verdict]))
        .child(div().flex_1())
        .when(Boolean(cps[current.n]), (el) => el.child(restoreButton(current.n, `Restore round ${current.n}`)))))
      .when(repeats.length > 0, (el) => el.child(v_flex().flex_none().mx(12).mt(5).mb(2).px(9).py(6).gap(3).rounded(6)
        .bg(t.blocked + "14").border_1().border_color(t.blocked + "55").text_size(11.5)
        .child(h_flex().gap(6).items_center().text_color(t.blocked).font_semibold()
          .child(svg(I("alert")).size(12))
          .child(`${repeats.length} finding${repeats.length === 1 ? "" : "s"} repeated from round ${current.n - 1}`))
        .children(repeats.map((f) => div().text_color(t.muted).truncate().child(`• ${f}`)))))
      .child(div().id("rv-body").flex_1().min_h(0).overflow_y_scrollbar()
        .child(view === "comments" ? commentsBody()
          : div().px(12).pb(12).text_size(12.5).text_color(t.foreground)
              .child(TextView.markdown(`rv-md-${current.n}-${view}`, view === "summary" ? current.text : otherText).selectable(true))));

    return v_flex().size_full().min_w(0).bg(t.background).rounded(10).border_1().border_color(t.border).overflow_hidden()
      .child(header)
      .when(Boolean(undoBar), (el) => el.child(undoBar))
      .when(Boolean(chips), (el) => el.child(chips))
      .when(Boolean(viewChips), (el) => el.child(viewChips))
      .when(Boolean(cps[0]) && !pair?.undo && !isReview, (el) => el.child(h_flex().flex_none().px(10).pt(7).gap(6).items_center()
        .child(div().flex_1().text_size(11.3).text_color(t.dim).child("Snapshots are kept each round"))
        .child(restoreButton(0, "Restore the start"))))
      .child(content);
  }
}
