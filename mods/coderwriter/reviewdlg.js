// The New review dialog (role "newreview") and the mid-session Focus / custom check
// dialog (role "reviewfocus", props.tab) for reviewing fellow devs' GitHub PRs,
// branches, commit ranges, or uncommitted diffs in Single or Dual reviewer mode.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme, spaces, panes, focused, openOverlay, closeOverlay, props, pickFolder, run, home, setShared } from "herdr";
import * as P from "./pair.js";
import { I, ROLE_COLOR, tilde, agentIcon, known, refreshKnown, agentFor, allAgents } from "./agents.js";

export const NEW_REVIEW = "coderwriter.newReviewRequest";
export const REVIEW_FOCUS_REQ = "coderwriter.reviewFocusRequest";

const QUALITY_PRESETS = ["Edge cases", "Breaking changes", "Error handling", "Perf / N+1", "Race conditions", "Test coverage"];
const SECURITY_PRESETS = ["Auth / RBAC", "Tenant isolation", "Input validation", "SQL / XSS / SSRF", "Secrets / PII", "Rate limits"];

const activeSpace = () => spaces().find((s) => s.active) ?? null;

export function openNewReview() {
  openOverlay({ mod: "coderwriter", kind: "dialog", width: 600, height: 740, props: { role: "newreview" } });
}

function appendPreset(input, item) {
  const cur = input.value().trim();
  if (cur.toLowerCase().includes(item.toLowerCase())) return;
  input.set_value(cur ? `${cur}, ${item}` : item);
}

function chipToggle(t, id, icon, label, on, onClick, { tip = "", muted = false } = {}) {
  return h_flex().id(id).h(27).px(9).gap(6).items_center().flex_none().rounded(7)
    .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
    .text_size(12).text_color(muted ? t.dim : t.foreground)
    .cursor_pointer().hover((s) => s.bg(t.hover))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .on_click(onClick)
    .child(svg(I(icon)).size(12).text_color(on ? t.accent : t.dim))
    .child(label)
    .when(on, (el) => el.child(svg(I("check")).size(11).text_color(t.accent)));
}

function presetRow(t, prefix, items, input, onPick) {
  return h_flex().flex_wrap().gap(4).children(items.map((item) => {
    const active = input.value().toLowerCase().includes(item.toLowerCase());
    return div().id(`${prefix}-${item.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`).h(20).px(7).flex().items_center().flex_none().rounded(5)
      .border_1().border_color(active ? t.accent : t.border).bg(active ? t.selected : t.background)
      .text_size(10.8).text_color(active ? t.foreground : t.dim)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { appendPreset(input, item); onPick?.(); cx.notify(); })
      .child(`+ ${item}`);
  }));
}

function dialogButton(t, id, label, onClick, { primary = false, enabled = true, icon = null } = {}) {
  return h_flex().id(id).h(30).px(12).gap(6).items_center().flex_none().rounded(7)
    .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium()
    .when(!enabled, (el) => el.opacity(0.45))
    .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)))
    .on_click((_e, cx) => { if (enabled) onClick(cx); })
    .when(Boolean(icon), (el) => el.child(svg(I(icon)).size(13)))
    .child(label);
}

export class NewReview {
  init(_props, cx) {
    const space = activeSpace();
    this.machine = space?.machine ?? null;
    this.folder = focused()?.cwd || panes().find((p) => p.focused)?.cwd || space?.folder || home();
    const pr = P.prefs();
    this.targetInput = InputState.new({ placeholder: "PR # (e.g. #42), GitHub PR URL, branch, main...feat, or blank for uncommitted" });
    this.targetInput.on("change", (_e, cx) => { this.pickedPr = null; cx.notify(); });
    this.targetInput.on("submit", (_e, cx) => this.start(cx));
    this.baseInput = InputState.new({ placeholder: "Auto (PR base or main/master)" });
    this.baseInput.on("change", (_e, cx) => cx.notify());
    this.baseInput.on("submit", (_e, cx) => this.start(cx));
    this.qualityInput = InputState.new({ placeholder: "Optional: your own quality checks (e.g. N+1 queries, React re-renders, API compat…)" });
    this.qualityInput.set_value(pr.reviewQualityFocus ?? "");
    this.qualityInput.on("change", (_e, cx) => { P.setPrefs({ reviewQualityFocus: this.qualityInput.value() }); cx.notify(); });
    this.securityInput = InputState.new({ placeholder: "Optional: your own security checks (e.g. RBAC, tenant isolation, PII in logs…)" });
    this.securityInput.set_value(pr.reviewSecurityFocus ?? "");
    this.securityInput.on("change", (_e, cx) => { P.setPrefs({ reviewSecurityFocus: this.securityInput.value() }); cx.notify(); });
    this.cmds = {};
    for (const role of ["reviewer", "reviewer2"]) {
      const inp = InputState.new({ placeholder: "Command line, e.g. claude --model opus" });
      inp.set_value(pr.commands[role] ?? "");
      inp.on("change", (_e, cx) => { P.setPrefs({ commands: { ...P.prefs().commands, [role]: inp.value() } }); cx.notify(); });
      this.cmds[role] = inp;
    }
    this.git = null;
    this.prs = null; // { ok, prs, error }
    this.pickedPr = null;
    this.skills = null;
    this.loadFolder(cx);
    cx.spawn(async (cx) => {
      try {
        const list = await refreshKnown(this.machine);
        // If reviewer2's default agent isn't installed, fall back to an installed one automatically.
        const cur = P.prefs();
        const r2 = agentFor(cur.reviewer2, list, "reviewer2");
        if (r2.installed === false) {
          const installed = list.filter((a) => a.installed);
          const alt = installed.find((a) => a.key !== cur.reviewer) ?? installed[0];
          if (alt) P.setPrefs({ reviewer2: alt.key });
        }
      } catch { /* ignore */ }
      cx.notify();
    });
  }

  loadFolder(cx) {
    const folder = this.folder;
    this.git = null;
    this.prs = null;
    this.skills = null;
    cx.spawn(async (cx) => {
      const [g, prs, sk] = await Promise.all([
        P.gitState(folder, this.machine),
        P.listGitHubPrs(folder, this.machine),
        P.findSkills(folder, this.machine),
      ]);
      if (folder !== this.folder) return;
      this.git = g;
      this.prs = prs;
      this.skills = sk;
      cx.notify();
    });
  }

  pickPr(pr, cx) {
    this.pickedPr = pr;
    this.targetInput.set_value(`#${pr.number}`);
    if (pr.baseRefName) this.baseInput.set_value(pr.baseRefName);
    cx.notify();
  }

  chosen() {
    const pr = P.prefs(), list = known(this.machine);
    return {
      pr,
      r1: agentFor(pr.reviewer, list, "reviewer"),
      r2: pr.reviewDual ? agentFor(pr.reviewer2, list, "reviewer2") : null,
    };
  }

  problem() {
    const parsed = P.parsePrInput(this.targetInput.value());
    if (parsed.mode === "invalid") return parsed.error;
    const { pr, r1, r2 } = this.chosen();
    if (!pr.reviewQuality && !pr.reviewSecurity) return "Enable at least one check (Quality or Security)";
    for (const [role, a] of [["Reviewer 1", r1], ...(r2 ? [["Reviewer 2", r2]] : [])]) {
      if (a.installed === false) return a.cmd ? `Type ${role}'s command` : a.custom ? `${role}'s model runs through Codex, which is not installed` : `${role} (${a.name}) is not installed`;
    }
    return null;
  }

  start(cx) {
    if (this.problem()) { cx.notify(); return; }
    const pr = P.prefs();
    const targetRaw = this.targetInput.value().trim();
    const parsed = P.parsePrInput(targetRaw);
    const useWt = Boolean(pr.reviewWorktree && this.git?.repo && (parsed.mode === "pr" || parsed.mode === "branch"));
    setShared(NEW_REVIEW, {
      folder: this.folder,
      targetRaw,
      base: this.baseInput.value().trim(),
      pickedPr: this.pickedPr,
      worktree: useWt,
      dual: Boolean(pr.reviewDual),
      ghPublish: {
        mode: pr.reviewGhPush === "auto" ? "auto" : "manual",
        autoApprove: Boolean(pr.reviewAutoApprove),
      },
      checks: {
        quality: Boolean(pr.reviewQuality),
        security: Boolean(pr.reviewSecurity),
        ponytail: Boolean(pr.reviewPonytail),
        cloudflare: Boolean(pr.reviewCloudflare),
        suggestFixes: pr.reviewSuggestFixes !== false,
        qualityFocus: this.qualityInput.value().trim(),
        securityFocus: this.securityInput.value().trim(),
      },
      at: Date.now(),
    });
    run("coderwriter.newreview");
    closeOverlay(props().overlay);
  }

  label(t, text) { return div().text_size(11.5).font_medium().text_color(t.muted).child(text); }

  tune(t, role) {
    const pr = P.prefs(), key = pr[role], models = P.MODELS[key];
    const cur = pr.tune[role] ?? {};
    const curModel = models && models.includes(cur.model) ? cur.model : "";
    const efforts = P.effortsFor(key, curModel);
    if (!models && !efforts) return div();
    const chip = (id, label, list, field) => {
      const raw = cur[field] ?? "";
      const v = list.includes(raw) ? raw : "";
      const next = list[(list.indexOf(v) + 1) % list.length];
      return h_flex().id(`nr-${role}-${id}`).h(23).px(8).gap(5).items_center().flex_none().rounded(6).border_1().border_color(t.border).bg(t.background)
        .text_size(11.3).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { P.setPrefs({ tune: { ...pr.tune, [role]: { ...cur, [field]: next } } }); cx.notify(); })
        .child(div().text_color(t.dim).child(label)).child(div().text_color(v ? t.foreground : t.muted).font_medium().child(v || "default"));
    };
    return h_flex().gap(6).items_center()
      .when(Boolean(models), (el) => el.child(chip("model", "Model", models, "model")))
      .when(Boolean(efforts), (el) => el.child(chip("effort", "Effort", efforts, "effort")));
  }

  agents(t, role) {
    const chosen = P.prefs()[role];
    const list = allAgents(known(this.machine), role).filter((a) => a.cmd || a.installed !== false || a.key === chosen);
    const row = h_flex().flex_wrap().gap(6).children(list.map((a) => {
      const on = a.key === chosen, ok = a.cmd || a.installed !== false;
      return h_flex().id(`nr-${role}-${a.key}`).h(29).px(9).gap(6).items_center().flex_none().rounded(7)
        .border_1().border_color(on ? t[ROLE_COLOR[role]] : t.border).bg(on ? t.selected : t.background)
        .text_size(12).text_color(ok ? t.foreground : t.dim)
        .when(ok, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
        .when(!ok, (el) => el.tooltip(a.custom ? "Needs Codex" : "Not installed"))
        .on_click((_e, cx) => { if (ok) { P.setPrefs({ [role]: a.key }); cx.notify(); } })
        .child(agentIcon(a, 13, t.foreground))
        .child(a.cmd ? "Command" : a.name)
        .when(on, (el) => el.child(svg(I("check")).size(11).text_color(t[ROLE_COLOR[role]])));
    }));
    if (chosen !== P.CMD) return row;
    return v_flex().gap(5).child(row)
      .child(Input.new(this.cmds[role]).h(28).px(9).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12).text_color(t.foreground));
  }

  render() {
    const t = theme();
    const { pr } = this.chosen();
    const problem = this.problem();
    const dual = Boolean(pr.reviewDual);
    const parsed = P.parsePrInput(this.targetInput.value());
    const canWt = Boolean(this.git?.repo && (parsed.mode === "pr" || parsed.mode === "branch"));
    const wt = Boolean(pr.reviewWorktree && canWt);
    const prs = this.prs?.prs ?? [];

    return v_flex().size_full().bg(t.popover).text_size(12.3).text_color(t.foreground)
      .child(div().id("nr-body").flex_1().min_h(0).overflow_y_scrollbar().child(v_flex().gap(12).px(18).pt(15).pb(14)
        .child(v_flex().gap(3)
          .child(h_flex().gap(8).items_center()
            .child(svg(I("search")).size(15).text_color(t[ROLE_COLOR.reviewer]))
            .child(div().text_size(14).font_semibold().child("New code review"))
            .child(div().flex_1())
            .child(h_flex().id("nr-dual").h(26).px(9).gap(6).items_center().flex_none().rounded(7)
              .border_1().border_color(dual ? t.accent : t.border).bg(dual ? t.selected : t.background)
              .cursor_pointer().hover((s) => s.bg(t.hover))
              .tooltip("Run two reviewers independently in parallel and surface consensus findings")
              .on_click((_e, cx) => { P.setPrefs({ reviewDual: !dual }); cx.notify(); })
              .child(div().text_size(11.8).font_medium().child("Dual mode"))
              .child(div().w(24).h(14).rounded(7).p(2).flex().items_center().bg(dual ? t.accent : t.border).when(dual, (el) => el.justify_end())
                .child(div().size(10).rounded(5).bg(dual ? t.accent_foreground : t.background)))))
          .child(div().text_size(11.3).text_color(t.muted).px(9).py(6).rounded(6).bg(t.background).border_1().border_color(t.border)
            .child("Steps: 1. Pick local repo folder → 2. Click a PR below (or paste # / PR URL / branch) → 3. Set Quality / Security focus → 4. Start (detached worktree; your files stay untouched).")))

        // Folder + worktree
        .child(v_flex().gap(6)
          .child(h_flex().gap(8).items_center()
            .child(h_flex().id("nr-folder").flex_1().min_w(0).h(29).px(9).gap(7).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
              .cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => cx.spawn(async (cx) => {
                const picked = await pickFolder({ prompt: "Repository to review" });
                if (picked) { this.folder = picked; this.pickedPr = null; this.loadFolder(cx); cx.notify(); }
              }))
              .child(svg(I("folder")).size(13).text_color(t.dim))
              .child(div().flex_none().font_medium().child(this.folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || this.folder))
              .child(div().flex_1().min_w(0).truncate().text_size(11.3).text_color(t.dim).child(tilde(this.folder)))
              .child(div().flex_none().text_size(11.3).text_color(t.dim).child("Change…")))
            .child(h_flex().id("nr-wt").h(29).px(9).gap(6).items_center().flex_none().rounded(7)
              .border_1().border_color(wt ? t.accent : t.border).bg(wt ? t.selected : t.background)
              .when(canWt, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
              .when(!canWt, (el) => el.opacity(0.45))
              .tooltip("Check out the PR / branch in a detached worktree so your working copy is never touched")
              .on_click((_e, cx) => { if (canWt) { P.setPrefs({ reviewWorktree: !pr.reviewWorktree }); cx.notify(); } })
              .child(svg(I("branch")).size(12).text_color(wt ? t.accent : t.dim))
              .child(div().text_size(11.8).child("Worktree"))
              .when(wt, (el) => el.child(svg(I("check")).size(11).text_color(t.accent))))))

        // Open GitHub PRs list
        .child(v_flex().gap(5)
          .child(h_flex().gap(6).items_center()
            .child(svg(I("branch")).size(12).text_color(t.accent))
            .child(this.label(t, "GitHub PRs (click to pick)"))
            .child(div().flex_1())
            .child(div().id("nr-pr-refresh").size(20).flex().items_center().justify_center().rounded(5).text_color(t.muted)
              .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.loadFolder(cx))
              .child(svg(I("repeat")).size(11))))
          .child(this.prs === null
            ? div().px(10).py(7).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(11.3).text_color(t.dim).child("Loading open PRs via gh…")
            : !this.prs.ok
            ? div().px(10).py(7).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(11.3).text_color(t.dim)
                .child(`GitHub CLI unavailable (${this.prs.error}). Enter a branch or git range below.`)
            : prs.length === 0
            ? div().px(10).py(7).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(11.3).text_color(t.dim).child("No open PRs found. Enter a PR #, URL, or branch below.")
            : div().id("nr-pr-list").max_h(132).overflow_y_scrollbar().rounded(7).border_1().border_color(t.border).bg(t.background)
                .child(v_flex().p(4).gap(3).children(prs.map((item) => {
                  const on = this.pickedPr?.number === item.number || this.targetInput.value().trim() === `#${item.number}` || this.targetInput.value().trim() === String(item.number);
                  return h_flex().id(`nr-pr-${item.number}`).px(8).py(5).gap(8).items_center().rounded(6)
                    .bg(on ? t.selected : t.background).border_1().border_color(on ? t.accent : t.background)
                    .cursor_pointer().hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.pickPr(item, cx))
                    .child(div().flex_none().font_semibold().text_size(11.5).text_color(t.accent).child(`#${item.number}`))
                    .child(div().flex_1().min_w(0).truncate().text_size(11.8).text_color(t.foreground).child(item.title))
                    .when(Boolean(item.isDraft), (el) => el.child(div().px(5).h(16).flex().items_center().rounded(4).bg(t.border).text_size(10).text_color(t.dim).child("draft")))
                    .child(div().flex_none().text_size(11).text_color(t.dim).child(item.author?.login ? `@${item.author.login}` : ""))
                    .child(div().flex_none().text_size(10.8).text_color(t.muted).child(`${item.headRefName} → ${item.baseRefName}`));
                }))))
          .child(h_flex().gap(6)
            .child(v_flex().flex_1().min_w(0).gap(3)
              .child(this.label(t, "Target (PR # / URL / branch / range)"))
              .child(Input.new(this.targetInput).h(29).px(9).rounded(7).border_1().border_color(t.accent).bg(t.background).text_size(12).text_color(t.foreground)))
            .child(v_flex().w(145).flex_none().gap(3)
              .child(this.label(t, "Base (optional)"))
              .child(Input.new(this.baseInput).h(29).px(9).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12).text_color(t.foreground)))))

        // Quality & Security checks + custom focus
        .child(v_flex().gap(7).p(10).rounded(8).border_1().border_color(t.border).bg(t.background + "66")
          .child(h_flex().flex_wrap().gap(6).items_center()
            .child(this.label(t, "Checks"))
            .child(chipToggle(t, "nr-chk-q", "search", "Quality", Boolean(pr.reviewQuality),
              (_e, cx) => { P.setPrefs({ reviewQuality: !pr.reviewQuality }); cx.notify(); },
              { tip: "Built-in quality review: bugs, edge cases, regressions, callers, tests" }))
            .child(chipToggle(t, "nr-chk-s", "shield", "Security", Boolean(pr.reviewSecurity),
              (_e, cx) => { P.setPrefs({ reviewSecurity: !pr.reviewSecurity }); cx.notify(); },
              { tip: "Built-in security review: injection, auth/RBAC, XSS/SSRF, secrets, PII" }))
            .child(chipToggle(t, "nr-chk-fix", "pen", "Suggest fixes", pr.reviewSuggestFixes !== false,
              (_e, cx) => { P.setPrefs({ reviewSuggestFixes: pr.reviewSuggestFixes === false }); cx.notify(); },
              { tip: "Include short one-click GitHub ```suggestion code fixes in comments (off = plain feedback only)" }))
            .child(div().flex_1())
            .child(div().text_size(10.8).text_color(t.dim).child("Additional:"))
            .child(chipToggle(t, "nr-sk-pt", "glasses", "Ponytail", Boolean(pr.reviewPonytail),
              (_e, cx) => { const next = !pr.reviewPonytail; P.setPrefs({ reviewPonytail: next, ...(next ? { reviewQuality: true } : {}) }); cx.notify(); },
              { tip: this.skills?.lens ? `Additional ponytail-review skill (${tilde(this.skills.lens)})` : "Additional ponytail-review skill (not installed)", muted: this.skills !== null && !this.skills.lens }))
            .child(chipToggle(t, "nr-sk-cf", "shield", "Cloudflare", Boolean(pr.reviewCloudflare),
              (_e, cx) => { const next = !pr.reviewCloudflare; P.setPrefs({ reviewCloudflare: next, ...(next ? { reviewSecurity: true } : {}) }); cx.notify(); },
              { tip: this.skills?.security ? `Additional Cloudflare security-audit principles (${tilde(this.skills.security)})` : "Additional Cloudflare security-audit skill (not installed)", muted: this.skills !== null && !this.skills.security })))
          .when(Boolean(this.skills && pr.reviewCloudflare && !this.skills.security), (el) => el.child(div().text_size(10.8).text_color(t.blocked)
            .child(`Cloudflare skill not installed — run: ${P.SKILLS.security.install}`)))
          .when(Boolean(this.skills && pr.reviewPonytail && !this.skills.lens), (el) => el.child(div().text_size(10.8).text_color(t.blocked)
            .child(`Ponytail skill not installed — ${P.SKILLS.lens.install}`)))
          .child(v_flex().gap(4)
            .child(this.label(t, "Your Quality focus (optional)"))
            .child(Input.new(this.qualityInput).h(28).px(8).rounded(6).border_1().border_color(t.border).bg(t.background).text_size(11.8).text_color(t.foreground))
            .child(presetRow(t, "nr-qp", QUALITY_PRESETS, this.qualityInput, () => {
              P.setPrefs({ reviewQuality: true, reviewQualityFocus: this.qualityInput.value() });
            })))
          .child(v_flex().gap(4)
            .child(this.label(t, "Your Security focus (optional)"))
            .child(Input.new(this.securityInput).h(28).px(8).rounded(6).border_1().border_color(t.border).bg(t.background).text_size(11.8).text_color(t.foreground))
            .child(presetRow(t, "nr-sp", SECURITY_PRESETS, this.securityInput, () => {
              P.setPrefs({ reviewSecurity: true, reviewSecurityFocus: this.securityInput.value() });
            }))))

        // GitHub publishing options (Manual vs Auto-push, optional Auto-approve — never merges)
        .child(v_flex().gap(5).p(10).rounded(8).border_1().border_color(t.border).bg(t.background + "66")
          .child(h_flex().flex_wrap().gap(6).items_center()
            .child(this.label(t, "GitHub comments"))
            .child(chipToggle(t, "nr-gh-manual", "pen", "Manual push", (pr.reviewGhPush ?? "manual") !== "auto",
              (_e, cx) => { P.setPrefs({ reviewGhPush: "manual" }); cx.notify(); },
              { tip: "Review and pick inline comments in the Reviews panel before pushing to GitHub" }))
            .child(chipToggle(t, "nr-gh-auto", "arrow-right", "Auto-push", pr.reviewGhPush === "auto",
              (_e, cx) => { P.setPrefs({ reviewGhPush: "auto" }); cx.notify(); },
              { tip: "Automatically publish the consolidated review & inline comments to the PR when checks finish" }))
            .child(div().flex_1())
            .child(chipToggle(t, "nr-gh-approve", "check", "Auto-approve on pass", Boolean(pr.reviewAutoApprove),
              (_e, cx) => { P.setPrefs({ reviewAutoApprove: !pr.reviewAutoApprove }); cx.notify(); },
              { tip: "Only when complete and all checks pass: submit GitHub APPROVE (never merges to main). Off = COMMENT only." })))
          .child(div().text_size(10.8).text_color(t.dim)
            .child("Mentions @author naturally with inline code suggestions. Incomplete or failing reviews never approve — and never merge to main.")))

        // Reviewers (Single or Dual)
        .child(v_flex().gap(5)
          .child(h_flex().gap(6).items_center()
            .child(svg(I("search")).size(12).text_color(t[ROLE_COLOR.reviewer]))
            .child(this.label(t, dual ? "Reviewer 1" : "Reviewer")))
          .child(this.agents(t, "reviewer"))
          .child(this.tune(t, "reviewer")))
        .when(dual, (el) => el.child(v_flex().gap(5)
          .child(h_flex().gap(6).items_center()
            .child(svg(I("search")).size(12).text_color(t[ROLE_COLOR.reviewer2]))
            .child(this.label(t, "Reviewer 2 (runs in parallel for second opinion & consensus)")))
          .child(this.agents(t, "reviewer2"))
          .child(this.tune(t, "reviewer2"))))))
      .child(h_flex().flex_none().gap(8).px(18).py(12).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(problem ? t.blocked : t.dim)
          .child(problem ?? (parsed.mode === "pr" ? `Will review GitHub PR #${parsed.prNumber}${wt ? " in detached worktree" : ""}` : parsed.mode === "uncommitted" ? "Will review uncommitted changes" : `Will review ${parsed.range || parsed.ref}`)))
        .child(dialogButton(t, "nr-cancel", "Cancel", () => closeOverlay(props().overlay)))
        .child(dialogButton(t, "nr-start", dual ? "Start dual review" : "Start review", (cx) => this.start(cx), { primary: true, enabled: !problem, icon: "play" })));
  }
}

// Mid-session handy Focus / custom check dialog: lets you quickly request a custom
// Quality and/or Security check on the active review tab without starting over.
export class ReviewFocus {
  init(_props, cx) {
    this.tab = props().tab;
    const p = P.pair(this.tab);
    const c = p?.reviewChecks ?? {};
    this.quality = c.quality ?? true;
    this.security = c.security ?? true;
    this.ponytail = Boolean(c.ponytail);
    this.cloudflare = Boolean(c.cloudflare);
    this.suggestFixes = c.suggestFixes !== false;
    this.qualityInput = InputState.new({ placeholder: "Custom quality check for this round…" });
    this.qualityInput.set_value(c.qualityFocus ?? "");
    this.qualityInput.on("change", (_e, cx) => cx.notify());
    this.qualityInput.on("submit", () => this.runCheck());
    this.securityInput = InputState.new({ placeholder: "Custom security check for this round…" });
    this.securityInput.set_value(c.securityFocus ?? "");
    this.securityInput.on("change", (_e, cx) => cx.notify());
    this.securityInput.on("submit", () => this.runCheck());
    this.skills = null;
    if (p) cx.spawn(async (cx) => { this.skills = await P.findSkills(p.folder, p.machine); cx.notify(); });
  }

  runCheck() {
    if (!this.quality && !this.security) return;
    const checks = {
      quality: this.quality,
      security: this.security,
      ponytail: this.ponytail,
      cloudflare: this.cloudflare,
      suggestFixes: this.suggestFixes,
      qualityFocus: this.qualityInput.value().trim(),
      securityFocus: this.securityInput.value().trim(),
    };
    setShared(REVIEW_FOCUS_REQ, { tab: this.tab, checks, at: Date.now() });
    run("coderwriter.reviewfocus");
    closeOverlay(props().overlay);
  }

  render() {
    const t = theme();
    const p = P.pair(this.tab);
    const valid = Boolean(p && (this.quality || this.security));
    return v_flex().size_full().bg(t.popover).text_size(12.3).text_color(t.foreground)
      .child(v_flex().flex_1().min_h(0).gap(12).px(18).pt(16).pb(12)
        .child(v_flex().gap(3)
          .child(h_flex().gap(8).items_center()
            .child(svg(I("shield")).size(15).text_color(t.accent))
            .child(div().text_size(14).font_semibold().child("Request custom Quality & Security check")))
          .child(div().text_size(11.5).text_color(t.dim)
            .child(p?.dual ? "Runs a new round across both reviewers in parallel with your focus below." : "Runs a new review round with your custom Quality & Security focus.")))
        .child(h_flex().flex_wrap().gap(6).items_center()
          .child(chipToggle(t, "rf-q", "search", "Quality", this.quality, (_e, cx) => { this.quality = !this.quality; cx.notify(); }))
          .child(chipToggle(t, "rf-s", "shield", "Security", this.security, (_e, cx) => { this.security = !this.security; cx.notify(); }))
          .child(chipToggle(t, "rf-fix", "pen", "Suggest fixes", this.suggestFixes, (_e, cx) => { this.suggestFixes = !this.suggestFixes; cx.notify(); },
            { tip: "Include short one-click GitHub ```suggestion code fixes in comments" }))
          .child(div().flex_1())
          .child(div().text_size(10.8).text_color(t.dim).child("Additional:"))
          .child(chipToggle(t, "rf-pt", "glasses", "Ponytail", this.ponytail, (_e, cx) => { this.ponytail = !this.ponytail; if (this.ponytail) this.quality = true; cx.notify(); },
            { muted: this.skills !== null && !this.skills.lens }))
          .child(chipToggle(t, "rf-cf", "shield", "Cloudflare", this.cloudflare, (_e, cx) => { this.cloudflare = !this.cloudflare; if (this.cloudflare) this.security = true; cx.notify(); },
            { muted: this.skills !== null && !this.skills.security })))
        .when(Boolean(this.skills && this.cloudflare && !this.skills.security), (el) => el.child(div().text_size(10.8).text_color(t.blocked)
          .child(`Cloudflare skill not installed — run: ${P.SKILLS.security.install}`)))
        .child(v_flex().gap(5)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Your Quality focus"))
          .child(Input.new(this.qualityInput).h(29).px(9).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12).text_color(t.foreground))
          .child(presetRow(t, "rf-qp", QUALITY_PRESETS, this.qualityInput, () => { this.quality = true; })))
        .child(v_flex().gap(5)
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Your Security focus"))
          .child(Input.new(this.securityInput).h(29).px(9).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12).text_color(t.foreground))
          .child(presetRow(t, "rf-sp", SECURITY_PRESETS, this.securityInput, () => { this.security = true; }))))
      .child(h_flex().flex_none().gap(8).px(18).py(12).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().text_size(11.5).text_color(valid ? t.dim : t.blocked)
          .child(valid ? "Esc closes" : "Select Quality or Security"))
        .child(dialogButton(t, "rf-cancel", "Cancel", () => closeOverlay(props().overlay)))
        .child(dialogButton(t, "rf-go", p?.dual ? "Run dual check" : "Run check", () => this.runCheck(), { primary: true, enabled: valid, icon: "play" })));
  }
}
