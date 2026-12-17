# coderwriter: coding agents that work as a pair or a team, in Herdr

A layout and mods for [Herdr](https://herdr.dev) that make coding agents check each other's
work before you see it.

- **Review**: review a fellow developer's **GitHub PR** (via `gh`), branch, commit range, or
  uncommitted diff in **Single** or **Dual** mode (two reviewers running in parallel with
  consensus findings), built-in + custom **Quality** and **Security** checks, and optional
  **Ponytail** / **Cloudflare** skills as additions.
- **Pair**: a **writer** makes the change, a **reviewer** reviews the uncommitted diff, and
  they loop until the reviewer approves or a round limit is reached.
- **Team** (preview): you give the task to a **PM**, which plans it with you. Then, subtask by
  subtask, a **Coder** writes, a **Tester** writes and runs the tests, and a **Reviewer** checks
  quality and security, round after round, until every check passes. At the end an optional
  **Docs writer** brings the documentation up to date, and the PM writes a report.

Nothing is committed by the writer, tester, reviewer, PM, or docs writer: the work stays
uncommitted through every review round. Once the work is approved (and after the PM's report
in Team mode)—or whenever you press **Handover**—a **Handover** dialog opens, pre-targeted to
the branch you originally started from (e.g. `S261109`) or any other local/new branch you pick,
and deterministically either **commits & merges** locally or **applies the diff as uncommitted
changes** onto that branch (never `git push`). By default work happens in a **git worktree of
its own** (a new branch from your last commit), so your working copy is never touched until you
hand over.

![coderwriter](preview.png)

## Review (GitHub PR / branch, Single or Dual)

Built for reviewing fellow developers' code without spinning up a writer agent:

- **GitHub PRs & git diffs**: **New review…** (in the bar or the `+` menu) loads open PRs via
  `gh pr list`, or accepts any PR `#`, GitHub PR URL, local branch, git range (`main...feat`,
  `HEAD~3..HEAD`), or uncommitted diff. With **Worktree** on, PRs and branches are checked out
  detached in a worktree so your own working copy is never touched.
- **Single or Dual mode (consolidated decision)**: toggle **Dual mode** to run two reviewers
  (e.g., Claude Opus + Codex) side by side in parallel on the same diff. Their verdicts and
  findings are **consolidated** into a single **PASS / FAIL / INCOMPLETE** indicator, Dual
  agreement status (unanimous vs split), deduplicated inline comments with consensus/reviewer
  badges, and GitHub `suggestion` code fixes.
- **Custom Quality & Security focus**: toggle built-in **Quality** and **Security** checks, type
  your own Quality / Security instructions (or click quick preset chips like *Edge cases*,
  *Breaking changes*, *Auth / RBAC*, *Tenant isolation*, *Perf / N+1*), and optionally add
  **Ponytail** (`ponytail-review`) and/or **Cloudflare** (`security-audit`) skills on top.
  Click **Focus…** in the bar anytime to run another targeted Quality or Security round without
  starting over.
- **Manual or Auto GitHub push (never merges to main)**: choose **Manual push** (check/uncheck
  individual inline comments, pick `Comment` / `Request changes` / `Approve`, and click **Push to
  GH**) or **Auto-push** (publishes the consolidated review + inline diff comments automatically
  when a round finishes). Reviews address the PR author (`@author`) in a short, natural
  first-person tone with `[Critical]` / `[Important]` / `[Question]` / `[Nit]` severity labels,
  sandwich framing, and a **Suggest fixes** toggle for one-click GitHub `suggestion` code blocks.
  Optional **Auto-approve on pass** submits `APPROVE` only when all checks are complete and
  pass—incomplete or failing reviews can never approve, and `coderwriter` **never merges to main**.
  **Re-review PR** fetches new commits for incremental review (`lastReviewedSha..newHeadSha`), and
  **Copy MD** copies clean Markdown.

## Pair

- Writer and reviewer side by side, each pane marked `WRITER` / `REVIEWER` with a live status.
- **Review →**, **← Feedback**, or **Auto** (on by default) for hands-off rounds (1–10, default 3).
- **One-shot mode & constraints**: toggle **One-shot** in the New pair dialog for a single
  high-confidence pass (bumps the writer to `high` effort where supported, injects the test
  command and review rubric up front, self-verifies before finishing, and stops after 1 strict
  review round where minor style nits stay non-blocking). Add optional **Constraints / do not
  touch** rules to carry through writer, PM, and reviewer briefs.
- **Test gate**: a test command per folder (`npm test`, `pytest -q`, …) runs before every
  review (inherited automatically when working in a git worktree). A failure goes back to the
  writer instead of the reviewer; Auto tries 3 times, then pauses.
- **Ponytail review** (optional): the reviewer follows
  [Ponytail](https://github.com/DietrichGebert/ponytail)'s `ponytail-review` skill each round
  (correct, safe, holds under load, tested, fast, lean), keeping the verdict format.
- **Role persistence & deterministic safety guards**: writer and reviewer keep their role in a
  persistent system prompt where supported (Claude Code `--append-system-prompt`, Codex and
  custom models `-c developer_instructions=…`), every feedback and test-fix brief restates the
  role, and coderwriter enforces deterministic guards in git:
  - **Auto-revert stray edits**: project-file edits outside `.coderwriter/` by the reviewer or
    PM (or non-doc edits by the docs writer) are automatically restored from the pre-turn
    snapshot instead of asking the LLM to run `git checkout`.
  - **Git integrity guard**: verifies `HEAD` and branch did not move (catches accidental
    `git commit`, `git reset`, or `git checkout`) and pauses Auto before review.
  - **Destruction & test-tampering circuit breaker**: pauses Auto if a round deletes ≥ 3
    tracked files, deletes protected files (`.env*`, lockfiles, `.github/workflows/*`), makes a
    large net deletion (`≥ 300` lines and `> 2×` lines added), or (in Pair mode) deletes test
    files or adds test `.skip`/`.only` markers. Press **Review** or **Auto** again to
    acknowledge and continue if intentional.

## Team (preview)

```
You ─task─▶ PM ─(asks you if unclear)─▶ plan ─▶ you approve
              for each subtask:  Coder ─▶ Tester ─▶ Tests ─▶ Quality ─▶ Security
                                   ▲                                       │
                                   └────── every failure, in one note ◀────┘
              all subtasks pass ─▶ final check of the whole change (same checks, same loop)
                                ─▶ Docs writer ─▶ PM's report ─▶ Handover dialog
```

- **PM** reads the repository, asks you what's unclear in its pane, and writes
  `.coderwriter/plan.md`: subtasks with *Do*, *Done when* and *Tests*. The Plan dialog shows
  it: ask the PM for changes, nudge it to write the plan if a long discussion hasn't produced
  one yet, or **Approve & start**. The PM plans and reports; coderwriter itself does the
  hand-offs, disables subagent spawning on the PM where the agent supports it (Claude Code
  `--disallowedTools Agent,Task`, Codex `-c features.multi_agent=false`, Antigravity's
  `coderwriter-pm` agent tool allowlist), watches for stray edits outside `.coderwriter/` and
  tells the PM to revert them, and clears the PM's conversation before the final report.
- **Checked against the plan**: the tester and the quality check get the subtask as the PM
  wrote it, so the tester covers its *Tests* and both check that its *Done when* holds.
- **Every check runs every round**, even when one fails, and all failures go to the coder in
  one note (`.coderwriter/review-<n>.md`):
  - **Tester**: writes or updates unit and functional tests in the project's own framework,
    runs them and the suite, and reports what it wrote, what it ran, and each failure.
  - **Tests**: your test command, if set (it includes the tester's new tests).
  - **Quality**: the reviewer, following Ponytail's review when installed.
  - **Security**: the reviewer, on this change only (injection, path traversal, XSS, auth,
    secrets, SSRF, CSRF, crypto, dependencies, data exposure), real issues only, using the
    principles of Cloudflare's skill when installed.
- **A final check of the whole change**: each subtask is checked on its own diff, so once the
  last one passes, the coder, tester and reviewer start fresh and run one more round over the
  whole change: the full suite and tests where the subtasks meet, then quality and security
  looking for what only shows with the parts together (a later subtask breaking or going
  around an earlier one, the same thing done two ways, loose ends, whether the goal is met).
  Failures go back to the coder as in any round. A plan of one subtask skips it.
- **Docs writer** (optional, on by default; a switch in its row): once every subtask has
  passed (and the final check), it updates the README, the changelog, `docs/` and other Markdown to match the change,
  in the project's style, and says what it changed in `.coderwriter/docs.md`. It edits
  documentation only: anything else it changes is named in a warning before you commit.
- **Test files are the tester's**: files are snapshotted after the tester runs, and a coder
  that edits a test gets it back as a finding (the tester is told to check it).
- **A fresh conversation per subtask**: before each subtask after the first, the coder,
  tester and reviewer that run Claude Code, Gemini CLI or Antigravity (`agy`) start a new
  conversation (`/clear`; Codex and custom models keep theirs, since Codex's `/new` stops at
  a question in a git repo), so a long plan doesn't run on a context compacted again and again.
  What survives the clear:
  - **their role**: each team agent keeps its role and standing rules in its system prompt
    where supported: Claude Code (`--append-system-prompt`, which `/clear` doesn't touch),
    Codex and custom models (`-c developer_instructions=…`), and Antigravity's PM
    (`--agent coderwriter-pm`); Gemini CLI and other Antigravity roles receive their role in
    each subtask brief;
  - **the earlier subtasks**: when one is approved, coderwriter adds what it changed and the
    coder's notes to `.coderwriter/progress.md`, and the next subtask's briefs point there and
    scope the tester and reviewer to that subtask's own diff.
- **On screen**: the team's tab is a 2×2 grid in the order the work flows (PM over Coder,
  Tester over Reviewer); the bar shows the flow as a strip (`2/3 PM › Coder › Tester › Tests ›
  Quality › Security`, or `final` during the final check: working, passed, failed or waiting on you); the Reviews panel shows
  each round's summary, the coder's notes, every check's own report, and the PM's plan and
  report.

## Both

- **Starting**: in a tab without a pair, the bar shows **New pair…** and **New team…**; the tab
  bar's **+** menu has them too, plus **Terminal** and Herdr's own menu. One dialog holds
  every setting: the task, an agent per role, the folder, rounds, Team, Ponytail, Auto,
  **Launch flags…** and **Custom models…**.
- **Own git worktree** (on by default in a git repo): the pair or team works on a new branch
  `cw/<task>-<id>` from the last commit, checked out where Herdr's own New worktree puts them
  (`<worktrees.directory>/<repo>/<branch>`, default `~/.herdr/worktrees`), in a space of its
  own that the sidebar nests under the repo. Your working copy, and its uncommitted changes,
  are never touched. When it's done, merge the branch (or take what you want) and remove the
  worktree with Herdr's Remove worktree; coderwriter never deletes one. Turned off, the dialog
  warns in red when the agents would work on top of uncommitted changes.
- **Turn limit** (default 30 min, or none): when one agent works longer than that on one turn,
  the run pauses with a toast (time it waits for you doesn't count); the agent goes on in its
  pane, and Review or Feedback carry on.
- **Hand-offs that don't get dropped**: a turn counts as over only when the agent stays quiet
  for 3 s; every brief tells the agent to finish in its turn (wait for its own sub-agents and
  background commands, don't stop to ask whether to go on); and an agent whose turn ends
  without its file (a review or check with no `VERDICT` line, the PM's report, the docs
  writer's notes) is reminded once before the round counts it as missing.
- **The bar follows the shown tab**: in a pair's or team's tab it shows only that one's
  status and **Review**, **Feedback**, **Plan**, **Audit**, **Handover**, **Auto**, **Stop**.
- **Handover** (both Pair and Team): opens automatically once the work is approved (and after
  the PM's report in Team mode), or anytime from **Handover** in the bar. Shows the PM's report
  (or changed files), remembers the original branch you checked out from (e.g. `S261109`) as
  the default target, lets you pick another local branch or type a new one, and runs local git
  deterministically (never `git push`):
  - **Commit & merge**: commits the changes (excluding `.coderwriter/`) and merges them into
    the target branch (into the main repo's worktree if checked out there and clean, via a
    temporary worktree if unchecked-out, or creates a new local branch; aborts cleanly on any
    conflict).
  - **Apply uncommitted**: applies the binary-safe diff (including new and deleted files) as
    uncommitted changes onto a target branch's working copy after an atomic `git apply --check`.
  Writes a summary to `.coderwriter/handover.md` (shown under **Handover** in the Reviews
  panel) and syncs coderwriter's git integrity baseline afterward.
- **Any agent per role, with its own model and effort**: any agent Herdr knows and finds
  installed (Claude Code, Codex, Gemini CLI, Antigravity `agy`, Copilot, …), a custom model,
  or **Command** (a command line of your own). Each role has per-agent tuning added to its
  launch with your launch flags: Claude Code and Antigravity (`agy`) take **Model** and
  **Effort**, Gemini CLI takes **Model**, and Codex takes **Effort**. The default, and
  **Recommended setup** in the dialog, is Claude Code everywhere:

  | Role | Model | Effort | Why |
  |---|---|---|---|
  | PM | opus | high | planning, asking the right questions |
  | Coder / writer | opus | medium | strong code, quicker turns (it works every round) |
  | Tester | sonnet | medium | writing tests is well specified |
  | Reviewer | opus | high | finding bugs and security holes pays off most |
  | Docs writer | sonnet | low | prose from a known change |

  A Command replaces the launch flags, so add the ones you want. Use agents Herdr shows a
  status for: coderwriter waits for each turn to end by it.
- **Audits after approval**: when the work is approved, a dialog asks whether the reviewer
  should also run Cloudflare's [security audit](https://github.com/cloudflare/security-audit-skill)
  and/or Ponytail's code audit (`ponytail-audit`) over the repository; nothing is checked by
  default. The audit is one more round, so Feedback sends its findings to the writer.
  **Audit** in the bar asks again any time. A skill that isn't installed is shown with its
  install command; coderwriter installs nothing.
- **Round snapshots**: the files are saved at the start and at every review, so the reviewer
  can check just what changed since its last round, and the Reviews panel can put the files
  back to any round (undoable).
- **Stuck-loop detection**: a finding that comes back unchanged from the round before pauses
  Auto, and Feedback sends it back with a nudge.
- **Launch flags** per agent: skip permissions, permission modes, sandbox, web search or any
  flags of your own; empty means each agent's default. Optionally also used by the + menu.
- **Custom models**: any OpenAI-compatible endpoint that serves the Responses API
  (OpenRouter, OpenAI, Ollama, LM Studio, vLLM, llama.cpp, LiteLLM, …) in any role, run
  through Codex via a small local relay that folds Codex's several system messages into one
  (some chat templates, such as Gemma's in llama.cpp, accept only one). A Test button checks
  the endpoint before you use it.
- **Reviews** panel: every round's verdict and findings, rendered (and a team's per-check
  reports, plan and report).
- **Usage** panel: tokens per session and per day from the agents' local logs (custom models
  counted separately), plus each plan's limits where they apply: Claude's current session and
  weekly limits (all models and per model) as `/usage` shows them, and Codex's 5h and weekly
  limits as `/status` shows them.
- **Files** panel with **New folder** (nested `a/b/c` too), **New file** and **Rename**, inline in
  the tree; it never overwrites an existing name. Files and folders are colored by git
  state: modified, staged, new, deleted, conflicted, committed but not pushed, and ignored
  (dimmed), with a key under the tree.
- Herdr's spaces and agents sidebar, Changes panel and status bar.

## Install

Needs Herdr on Linux, macOS, or Windows (native or WSL) with Claude Code and/or Codex (or
another agent Herdr knows) installed, and Python 3 (`python3`, or `py -3` / `python` on Windows)
for the Usage panel and custom models. Optional: [Ponytail](https://github.com/DietrichGebert/ponytail)
for the quality review and code audit, and Cloudflare's
[security-audit skill](https://github.com/cloudflare/security-audit-skill) for the security
audit.

**From Herdr**: ask an agent in Herdr (Claude Code, Codex, …):

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/apache261/herdr-coderwriter/tree/main
```

or open the gallery at [herdr.dev/gallery](https://herdr.dev/gallery/) and search **apache261**.

**By hand**:

```sh
git clone https://github.com/apache261/herdr-coderwriter
cd herdr-coderwriter
cp layouts/coderwriter.json layouts/coderwriter.svg ~/.config/herdr-app/layouts/
cp -r mods/coderwriter mods/coderwriter-tabs mods/coderwriter-pane mods/coderwriter-files ~/.config/herdr-app/mods/
herdr-app do layout.switch '{"name":"coderwriter"}'
```

If any of these names is already taken in your Herdr folder, rename the new one (its file or
folder, the `mod` names in the layout, and the `mods/<name>/` paths inside it) instead of
overwriting. `ctrl-shift-l` switches back to your previous layout; deleting the files
removes it.

Keys (optional, in `~/.config/herdr-app/keys.json`): `coderwriter.new` (the dialog),
`coderwriter.review-new` (the New review dialog), `coderwriter.rereview` (re-review latest PR
commits), `coderwriter.team` (Team on or off for the next one), `coderwriter.review`,
`coderwriter.feedback`, `coderwriter.show-handover`, `coderwriter.auto`, `coderwriter.stop`,
`coderwriter.show-plan`, `coderwriter.show-audit`.

## What it writes

Everything goes in `.coderwriter/` in the pair's folder, which is added to the repo's
`.git/info/exclude` so it stays out of the diff:

| File | What |
|---|---|
| `review-<n>.md` | round n: the verdict and findings (for a team, every check's failures in one note) |
| `tests-<n>.txt` | the test command's output in round n |
| `round-<n>/<check>.md` | a team's per-check reports: `tester`, `quality`, `security`, and the coder's notes `coder.md` |
| `coder.md` | the team coder's notes on the current subtask |
| `progress.md` | each approved subtask: its files changed and the coder's notes |
| `plan.md`, `report.md` | the team PM's plan and final report |
| `docs.md` | what the docs writer updated |
| `handover.md` | what Handover merged or applied locally |
| `security-audit/` | the security audit's working files |

## What it runs and reads

- Starts the agents and sends them messages with Herdr's `hc` (`hc run`, `hc send`, `hc wait`),
  and places a team's panes with Herdr's `terminal.keep` and `pane.swap`. On Linux and macOS, each
  agent starts through `sh`, which first asks your shell for its `PATH` (`$SHELL -lic`, plus `-ic`
  for bash; `-ic` for csh/tcsh; detached from the terminal in a new session via `setsid` on Linux
  or `POSIX::setsid` via `perl`/`python3` on macOS so the interactive shell never steals the
  terminal's foreground process group, killed after 5 seconds each) and puts those entries ahead of
  Herdr's, so tools your shell profile or rc sets up (nvm's `node`, for plugin hooks) are found. On
  native Windows, agents start directly with Windows' inherited environment.
- Own git worktree: `git worktree add -b cw/<task>-<id> <path> HEAD` in the folder's repo
  (reading `worktrees.directory` from Herdr's `settings.json`), then `space.new` there. The
  dialog runs `git rev-parse` and `git status --porcelain` in the folder to say what will happen.
- Runs `sh` on Linux/macOS (PowerShell on native Windows) in the pair folder to list
  `.coderwriter/`, add `.coderwriter/` to `.git/info/exclude`, and write a team round's combined
  `review-<n>.md`.
- The Usage panel runs Python 3 (`python3` on Linux/macOS, `py -3`/`python` on Windows) to read `~/.claude/projects/**/*.jsonl`,
  `~/.codex/sessions/**/*.jsonl`, `~/.gemini/tmp/*/chats/session-*.json(l)` and
  `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` (read only,
  files changed today or since the pair started),
  and, at most every 2 minutes, reads the live plan limits the way the agents do: Claude Code's
  `/usage` endpoint (`api.anthropic.com/api/oauth/usage`) with Claude Code's own sign-in from
  `~/.claude/.credentials.json` (macOS: the keychain), read only and never refreshed or sent
  anywhere else; and `codex app-server`, which contacts OpenAI as Codex's `/status` does.
  Each is skipped when that agent isn't installed or isn't signed in with a plan.
- Test gate: runs your test command with `sh -c` on Linux/macOS (`cmd /d /c` on native Windows) in
  the pair folder before each review (10 minute limit), output to `.coderwriter/tests-<round>.txt`.
- Round snapshots: commits made with `git commit-tree` from a temporary index (your staging is
  untouched), kept only under `refs/coderwriter/<pair>/`, never on a branch, and deleted when
  the pair's tab closes. Restoring rewrites the working tree from one (after saving the current
  files as `before-restore`, for Undo); outside a git repo there are no snapshots.
- Ponytail and Cloudflare skills: runs `sh` (PowerShell on native Windows) to look for each skill's
  `SKILL.md` in the pair folder's `.claude/skills`, `.agents/skills`, `.agent/skills`,
  `.codex/skills`, `.gemini/skills`, the same under your home folder (`~/.gemini/config/skills`
  too), and Claude Code's and Codex's plugin caches; the reviewer is told that file's path.
- The Files panel runs `sh` (PowerShell on native Windows) only when you create or rename
  something, in the folder you're browsing.
- Writes `~/.config/herdr-app/programs.json` only if you check "Also use these flags for the
  tab bar's + menu", and `~/.gemini/config/agents/coderwriter-pm/agent.md` when starting a
  team with Antigravity (`agy`) as PM.
- Custom models: **Test** sends `GET <base>/models` and one tiny `POST <base>/responses`
  (and `/chat/completions` if that fails) to the endpoint you enter. A pasted API key is
  saved only in `~/.config/coderwriter/keys/<id>.key` (user-only permissions: 700/600 on Unix,
  `icacls` on Windows), never in Herdr's shared state, the layout or a command line; an
  environment-variable key is read from Herdr's environment or, if missing there on Unix, from your
  interactive shell (detached from the terminal). Each custom-model agent runs Python 3 as a relay
  on `127.0.0.1` (a free port) that lives as long as the agent.

See [RECIPE.md](RECIPE.md) for the full description, the build notes and what "done" looks like.
