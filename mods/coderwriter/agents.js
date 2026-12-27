// Helpers the bar, the agent picker and the New pair dialog share: which agents a
// machine has, how to show them, and paths as ~/….
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { knownAgents, shared, setShared, home } from "herdr";
import * as P from "./pair.js";
import { modelLabel } from "./models.js";

export const I = (name) => `mods/coderwriter/icons/${name}.svg`;
const KNOWN = "coderwriter.agents";
export const ROLE_COLOR = { writer: "ansi4", reviewer: "ansi5", reviewer2: "ansi6", tester: "ansi3", pm: "ansi6", docs: "ansi2" };

export function tilde(path) { return P.tildePath(path, home()); }

export function agentIcon(a, size, color) {
  if (!a?.icon) return div().size(size);
  return a.tint ? svg(a.icon).size(size).flex_none().text_color(color) : image(a.icon).size(size).flex_none();
}

// The agents Herdr can start (knownAgents(): its program table's entries with a `run`),
// Claude and Codex first, cached per machine.
export function known(machine) { return shared(KNOWN)?.[machine ?? ""] ?? []; }
export async function refreshKnown(machine) {
  const list = await knownAgents({ on: machine });
  const rank = (a) => { const i = P.AGENTS.indexOf(a.key); return i < 0 ? P.AGENTS.length : i; };
  const ours = [...list].sort((a, b) => rank(a) - rank(b));
  setShared(KNOWN, { ...(shared(KNOWN) ?? {}), [machine ?? ""]: ours });
  return ours;
}

const FALLBACK = {
  claude: { name: "Claude Code", icon: "icons/claude.svg", tint: false },
  codex: { name: "Codex", icon: "icons/codex.svg", tint: false },
  gemini: { name: "Gemini", icon: "icons/gemini.svg", tint: true },
  antigravity: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
};

// An agent Herdr knows, a custom model (which runs Codex, so it's installed when Codex is),
// or (key "cmd") the role's own command line.
export function agentFor(key, list, role = null) {
  if (key === P.CMD) {
    const command = (P.prefs().commands[role] ?? "").trim();
    return { key, name: command ? command.split(/\s+/)[0] : "Command", command, icon: I("terminal"), tint: true, installed: Boolean(command), cmd: true };
  }
  const m = P.customModel(key);
  if (m) {
    const codex = list.find((a) => a.key === "codex");
    return { key, name: modelLabel(m), icon: I("cpu"), tint: true, installed: codex ? codex.installed : null, custom: m };
  }
  if (P.isCustom(key)) return { key, name: "Removed model", icon: I("cpu"), tint: true, installed: false };
  const fb = FALLBACK[key];
  return list.find((a) => a.key === key) ?? { key, name: fb?.name ?? key, icon: fb?.icon ?? `icons/${key}.svg`, tint: fb?.tint ?? false, installed: null };
}

// Every agent a role can use: the known agents (the built-in ones even before the list
// arrives), the custom models, then, with a role, its own command line.
export function allAgents(list, role = null) {
  const keys = [...new Set([...P.AGENTS, ...list.map((a) => a.key)])];
  return [...keys, ...P.prefs().models.map((m) => `m:${m.id}`), ...(role ? [P.CMD] : [])].map((key) => agentFor(key, list, role));
}
// A command line that skips the agent's permission prompts.
export const riskyCommand = (cmd) => /--dangerously|--yolo|(?:\s|^)-y(?:\s|$)|--approval-mode[=\s]+yolo|bypass|skip-permissions|--approve-for-me/i.test(cmd ?? "");

// Shared model + effort controls for a role (used by New pair and New review):
// Model opens a Popover listing the models retrieved dynamically for that agent
// (with a live Refresh button); Effort steps through the model's supported levels.
export function tuneRow(t, role, { machine = null, prefix = "cw", openKey = null, setOpen = () => {}, loading = false, onRefresh = null } = {}) {
  const pr = P.prefs(), key = pr[role];
  const items = P.modelItemsFor(key, machine);
  const cur = pr.tune[role] ?? {};
  const curModel = items && items.some((m) => m.id === cur.model) ? cur.model : "";
  const efforts = P.effortsFor(key, curModel, machine);
  if (!items && !efforts) return div();

  const modelPicker = () => {
    const popId = `${prefix}-${role}-model`;
    const isOpen = openKey === popId;
    const trigger = h_flex().id(`${popId}-btn`).h(24).px(8).gap(5).items_center().flex_none().rounded(6)
      .border_1().border_color(isOpen ? t.accent : t.border).bg(isOpen ? t.selected : t.background)
      .text_size(11.5).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(curModel ? `${P.modelLabelFor(key, curModel, machine)} (${curModel})` : "Pick from retrieved available models")
      .child(div().text_color(t.dim).child("Model"))
      .child(div().text_color(curModel ? t.foreground : t.muted).font_medium().child(P.modelLabelFor(key, curModel, machine)))
      .child(loading && items.length <= 1
        ? svg(I("spinner")).size(11).text_color(t.working).spin(900)
        : svg(I("chevron-down")).size(11).text_color(t.dim));

    const menu = v_flex().w(268).rounded(8).border_1().border_color(t.border).bg(t.popover).p(5).gap(4)
      .child(h_flex().px(6).py(2).gap(6).items_center()
        .child(div().flex_1().text_size(10.8).font_medium().text_color(t.dim)
          .child(loading ? "Fetching available models…" : `${Math.max(0, items.length - 1)} available model${items.length - 1 === 1 ? "" : "s"}`))
        .when(Boolean(onRefresh), (el) => el.child(h_flex().id(`${popId}-refresh`).h(20).px(6).gap(4).items_center().rounded(5)
          .text_size(10.8).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { if (!loading) onRefresh(cx); })
          .child(loading ? svg(I("spinner")).size(10).text_color(t.working).spin(900) : svg(I("repeat")).size(10))
          .child("Refresh"))))
      .child(div().id(`${popId}-scroll`).max_h(240).overflow_y_scrollbar().child(v_flex().gap(1).children(items.map((item, i) => {
        const on = item.id === curModel;
        const sub = item.id && item.label !== item.id ? item.id : null;
        return h_flex().id(`${popId}-opt-${i}`).px(8).py(5).gap(7).items_center().rounded(6)
          .bg(on ? t.selected : t.popover).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            const latest = P.prefs();
            P.setPrefs({ tune: { ...latest.tune, [role]: { ...(latest.tune[role] ?? {}), model: item.id } } });
            setOpen(null);
            cx.notify();
          })
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(11.8).text_color(item.id ? t.foreground : t.muted).when(on, (el) => el.font_medium()).child(item.label || "default"))
            .when(Boolean(sub), (el) => el.child(div().truncate().text_size(10.3).text_color(t.dim).child(sub))))
          .when(on, (el) => el.child(svg(I("check")).size(11).flex_none().text_color(t.accent)));
      }))));

    return Popover.new(popId)
      .open(isOpen)
      .on_open_change((open, cx) => { setOpen(open ? popId : null); cx.notify(); })
      .trigger(trigger)
      .content(menu);
  };

  const effortChip = () => {
    const raw = cur.effort ?? "";
    const v = efforts.includes(raw) ? raw : "";
    const next = efforts[(efforts.indexOf(v) + 1) % efforts.length];
    return h_flex().id(`${prefix}-${role}-effort`).h(24).px(8).gap(5).items_center().flex_none().rounded(6)
      .border_1().border_color(t.border).bg(t.background).text_size(11.5).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(`Click for the next one: ${efforts.map((x) => x || "default").join(", ")}`)
      .on_click((_e, cx) => {
        const latest = P.prefs();
        P.setPrefs({ tune: { ...latest.tune, [role]: { ...(latest.tune[role] ?? {}), effort: next } } });
        cx.notify();
      })
      .child(div().text_color(t.dim).child("Effort"))
      .child(div().text_color(v ? t.foreground : t.muted).font_medium().child(v || "default"));
  };

  return h_flex().gap(6).items_center()
    .when(Boolean(items), (el) => el.child(modelPicker()))
    .when(Boolean(efforts), (el) => el.child(effortChip()));
}
