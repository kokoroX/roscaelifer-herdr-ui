import { div, svg, list } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  Button,
  Switch,
  Tabs,
  Tab,
  Progress,
  ProgressTrack,
  ProgressIndicator,
  ScrollHandle,
  Scrollbar,
} from "gpui-base";
import { settings, theme, notify } from "herdr";
import { createColumnScrollLock } from "./scroll-lock.js";
import { isDeferredItem } from "./store.js";

const ROSCAELIFER_COLUMNS = [
  { key: "ready", label: "Ready", emptyText: "No ready beads" },
  { key: "queue", label: "Queue", emptyText: "No queued items" },
  { key: "running", label: "Running", emptyText: "No running tasks" },
  { key: "action", label: "Needs Action", emptyText: "Nothing waiting" },
  { key: "review", label: "Review", emptyText: "No items in review" },
  { key: "closed", label: "Closed", emptyText: "No recent closed items" },
];

const BEADS_COLUMNS = [
  { key: "backlog", label: "Backlog", emptyText: "No deferred beads" },
  { key: "ready", label: "Ready", emptyText: "No ready beads" },
  { key: "in_progress", label: "In Progress", emptyText: "No beads in progress" },
  { key: "blocked", label: "Blocked", emptyText: "No blocked beads" },
  { key: "closed", label: "Closed", emptyText: "No closed beads" },
];

function segmentTabs(id, t) {
  return Tabs.new(id)
    .flex()
    .items_center()
    .p(2)
    .gap(2)
    .rounded(7)
    .bg(t.background)
    .border_1()
    .border_color(t.border);
}

function segmentTab(id, label, active, extra, onClick, t) {
  return Tab.new(id)
    .selected(active)
    .h(22)
    .px(8)
    .rounded(5)
    .flex()
    .items_center()
    .gap(5)
    .text_size(11.5)
    .cursor_pointer()
    .bg(t.background)
    .text_color(active ? t.foreground : t.muted)
    .when(active, (el) => el.bg(t.selected).font_medium())
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => {
      onClick?.(cx);
      cx.notify();
    })
    .child(label)
    .when(Boolean(extra), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(extra)));
}

function priorityStyle(priority, t) {
  if (priority === 0) return { label: "P0", color: t.blocked || t.ansi1, bg: (t.blocked || t.ansi1) + "24" };
  if (priority === 1) return { label: "P1", color: t.ansi3 || t.blocked, bg: (t.ansi3 || t.blocked) + "22" };
  if (priority === 2) return { label: "P2", color: t.accent, bg: t.accent + "20" };
  if (priority === 3) return { label: "P3", color: t.muted, bg: t.raised };
  if (priority === 4) return { label: "P4", color: t.dim, bg: t.raised };
  return null;
}

function columnAccent(key, t) {
  switch (key) {
    case "queue":
      return t.accent;
    case "running":
    case "in_progress":
      return t.working || t.accent;
    case "action":
    case "blocked":
      return t.blocked || t.ansi1;
    case "backlog":
      return t.dim;
    case "review":
      return t.done || t.ansi2;
    case "closed":
      return t.dim;
    default:
      return t.muted;
  }
}

function actionReasonBadge(reason, t) {
  switch (reason) {
    case "waiting_approval":
      return { text: "Gate approval", color: t.blocked || t.ansi3 };
    case "needs_human":
      return { text: "Needs human", color: t.blocked || t.ansi1 };
    case "failed":
      return { text: "Failed", color: t.ansi1 || t.blocked };
    case "cancelled":
      return { text: "Cancelled", color: t.muted };
    case "invalid":
      return { text: "Invalid config", color: t.ansi1 || t.blocked };
    default:
      return null;
  }
}

/** Columns with more than this many cards are rendered as a virtual list. */
export const VIRTUALIZE_COLUMN_THRESHOLD = 20;

/**
 * A column is virtualized when it is the unbounded `closed` lane or when it
 * holds more cards than the threshold. Small columns keep the inline action
 * buttons that a virtual list's row renderer cannot own.
 */
export function shouldVirtualizeColumn(colKey, itemCount) {
  return colKey === "closed" || itemCount > VIRTUALIZE_COLUMN_THRESHOLD;
}

/**
 * Resolves running work-step and capacity counts for an env, scoped to
 * `projectFilter` when a specific project is selected in multi-project mode.
 */
export function resolveScopedEnvCounts(env, projectFilter = "all") {
  if (projectFilter && projectFilter !== "all" && env?.byProject) {
    return env.byProject[projectFilter] || { maxRunning: 0, runningWorkSteps: 0 };
  }
  return {
    maxRunning: env?.maxRunning ?? 0,
    runningWorkSteps: env?.runningWorkSteps ?? 0,
  };
}

/** Formats the running-only badge shown on a specific env filter tab. */
export function formatEnvTabRunningBadge(env, projectFilter = "all") {
  const { runningWorkSteps } = resolveScopedEnvCounts(env, projectFilter);
  return runningWorkSteps > 0 ? String(runningWorkSteps) : null;
}

/** Formats the running-only badge shown on the `All Envs` filter tab. */
export function formatAllEnvsRunningBadge(envs = [], projectFilter = "all") {
  const list = Array.isArray(envs) ? envs : [];
  let total = 0;
  for (const env of list) {
    total += resolveScopedEnvCounts(env, projectFilter).runningWorkSteps;
  }
  return total > 0 ? String(total) : null;
}

/**
 * Summarizes env concurrency limits (`max_running`) for the `Running` column
 * header according to the active env and project filters.
 */
export function formatRunningLimitMeta(envs = [], { envFilter = "all", projectFilter = "all" } = {}) {
  const list = Array.isArray(envs) ? envs : [];
  if (envFilter && envFilter !== "all") {
    const env = list.find((entry) => entry?.name === envFilter);
    if (!env) return null;
    const { maxRunning, runningWorkSteps } = resolveScopedEnvCounts(env, projectFilter);
    if (!(maxRunning > 0)) return null;
    return {
      text: `max ${maxRunning}`,
      tooltip: `${env.name}: ${runningWorkSteps}/${maxRunning} running`,
      atCapacity: runningWorkSteps >= maxRunning,
    };
  }

  const entries = [];
  for (const env of list) {
    if (!env?.name) continue;
    if (projectFilter && projectFilter !== "all" && env.byProject && !env.byProject[projectFilter]) {
      continue;
    }
    const counts = resolveScopedEnvCounts(env, projectFilter);
    entries.push({ name: env.name, ...counts });
  }

  const capped = entries.filter((entry) => entry.maxRunning > 0);
  if (capped.length === 0) return null;
  const uncapped = entries.filter((entry) => !(entry.maxRunning > 0));
  const totalMax = capped.reduce((sum, entry) => sum + entry.maxRunning, 0);
  const totalRunning = capped.reduce((sum, entry) => sum + entry.runningWorkSteps, 0);
  const hasUncapped = uncapped.length > 0;

  return {
    text: hasUncapped ? `max ${totalMax}+` : `max ${totalMax}`,
    tooltip:
      "Concurrency limit · " +
      entries
        .map((entry) =>
          entry.maxRunning > 0
            ? `${entry.name}: ${entry.runningWorkSteps}/${entry.maxRunning}`
            : `${entry.name}: ${entry.runningWorkSteps} (unlimited)`,
        )
        .join(" · "),
    atCapacity: !hasUncapped && totalRunning >= totalMax,
  };
}

function chip(text, color, bg, _borderColor = null) {
  return div()
    .px(7)
    .py(1)
    .rounded_full()
    .bg(bg)
    .text_size(10)
    .text_color(color)
    .whitespace_nowrap()
    .child(text);
}

const alpha = (c, aa) => (typeof c === "string" && c.length === 7 ? c + aa : c);

function miniBtn(id, label, { bg, fg, border, icon = null, busy = false, disabled = false, onClick }) {
  return Button.new(id)
    .h(22)
    .px(8)
    .rounded(5)
    .flex()
    .items_center()
    .gap(4)
    .bg(bg)
    .shadow_2xs()
    .text_color(fg)
    .text_size(11)
    .font_medium()
    .when(Boolean(border), (el) => el.border_1().border_color(border))
    .disabled(disabled)
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.86)))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => {
      if (disabled) return;
      cx.stop_propagation();
      onClick?.(e, cx);
    })
    .when(busy, (el) =>
      el.child(svg("mods/roscaelifer-queue/icons/spinner.svg").size(10).flex_none().spin(900)),
    )
    .when(!busy && Boolean(icon), (el) =>
      el.child(svg(`mods/roscaelifer-queue/icons/${icon}.svg`).size(10.5).flex_none().text_color(fg)),
    )
    .child(label);
}

export function projectDisplayStats(project, { showEphemeral = true, showDeferred = true } = {}) {
  if (!project || typeof project !== "object") return null;
  if (!showDeferred) {
    const stats = showEphemeral ? project.nonDeferredStats : project.nonEphemeralNonDeferredStats;
    if (stats) return stats;
  }
  const total = showEphemeral ? project.itemCount : project.nonEphemeralItemCount;
  const open = showEphemeral ? project.openItemCount : project.nonEphemeralOpenItemCount;
  const closed = showEphemeral ? project.closedItemCount : project.nonEphemeralClosedItemCount;
  return {
    total: Number.isFinite(total) ? total : Number.isFinite(project.itemCount) ? project.itemCount : null,
    open: Number.isFinite(open) ? open : Number.isFinite(project.openItemCount) ? project.openItemCount : null,
    closed: Number.isFinite(closed) ? closed : Number.isFinite(project.closedItemCount) ? project.closedItemCount : null,
  };
}

export function projectDisplayCount(
  project,
  { excludeClosedStats = false, showEphemeral = true, showDeferred = true } = {},
) {
  const stats = projectDisplayStats(project, { showEphemeral, showDeferred });
  if (!stats) return null;
  if (excludeClosedStats && Number.isFinite(stats.open)) return stats.open;
  return stats.total;
}

export function totalProjectsDisplayCount(
  projects = [],
  { excludeClosedStats = false, showEphemeral = true, showDeferred = true } = {},
) {
  if (!Array.isArray(projects)) return 0;
  return projects.reduce((sum, project) => {
    const count = projectDisplayCount(project, { excludeClosedStats, showEphemeral, showDeferred });
    return sum + (Number.isFinite(count) ? count : 0);
  }, 0);
}

function projectPill(
  t,
  project,
  active,
  onClick,
  { excludeClosedStats = false, showEphemeral = true, showDeferred = true } = {},
) {
  const hasError = Boolean(project.error);
  const stats = projectDisplayStats(project, { showEphemeral, showDeferred });
  const displayCount = projectDisplayCount(project, { excludeClosedStats, showEphemeral, showDeferred });
  const openCount = stats?.open ?? null;
  const closedCount = stats?.closed ?? null;
  const countTip = !Number.isFinite(displayCount)
    ? ""
    : excludeClosedStats && closedCount !== null
      ? `${displayCount} active (${closedCount} closed excluded)`
      : !excludeClosedStats && openCount !== null && closedCount !== null
        ? `${displayCount} items (${openCount} active · ${closedCount} closed)`
        : `${displayCount} items`;

  return div()
    .id(`project-filter-${project.id}`)
    .h(22)
    .px(7)
    .gap(5)
    .flex()
    .items_center()
    .rounded(5)
    .bg(active ? t.selected : t.background)
    .when(active, (el) => el.border_1().border_color(t.border))
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .tooltip(
      [
        project.name || project.id,
        countTip,
        hasError ? `error: ${project.error}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    )
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onClick?.();
      cx.notify();
    })
    .child(div().size(7).rounded(4).bg(project.color || t.accent))
    .child(
      div()
        .text_size(11.5)
        .text_color(active ? t.foreground : t.muted)
        .when(active, (el) => el.font_medium())
        .child(project.name || project.id),
    )
    .when(Number.isFinite(displayCount), (el) =>
      el.child(div().text_size(10.5).text_color(t.dim).child(String(displayCount))),
    )
    .when(hasError, (el) =>
      el.child(
        div()
          .px(4)
          .rounded(3)
          .bg((t.ansi1 || t.blocked) + "28")
          .text_size(10)
          .font_semibold()
          .text_color(t.ansi1 || t.blocked)
          .child("!"),
      ),
    );
}

/** Shared `All Projects` + per-project filter pills for board and deps views. */
export function renderProjectFilterPills(
  t,
  {
    projects = [],
    projectFilter = "all",
    onSelectProjectFilter,
    countClosedStats = true,
    onToggleCountClosedStats,
    showEphemeral = true,
    showDeferred = true,
    idPrefix = "project",
  } = {},
) {
  if (!Array.isArray(projects) || projects.length < 2) return null;
  const excludeClosedStats = !countClosedStats;
  const totalCount = totalProjectsDisplayCount(projects, { excludeClosedStats, showEphemeral, showDeferred });
  const totals = projects.reduce(
    (sum, project) => {
      const stats = projectDisplayStats(project, { showEphemeral, showDeferred });
      return {
        open: sum.open + (Number.isFinite(stats?.open) ? stats.open : 0),
        closed: sum.closed + (Number.isFinite(stats?.closed) ? stats.closed : 0),
      };
    },
    { open: 0, closed: 0 },
  );
  const totalOpen = totals.open;
  const totalClosed = totals.closed;
  const hasBreakdown = projects.some((project) => {
    const stats = projectDisplayStats(project, { showEphemeral, showDeferred });
    return Number.isFinite(stats?.open) && Number.isFinite(stats?.closed);
  });
  const allProjectsTooltip = hasBreakdown
    ? excludeClosedStats
      ? `${totalCount} active across ${projects.length} projects (${totalClosed} closed excluded)`
      : `${totalCount} items across ${projects.length} projects (${totalOpen} active · ${totalClosed} closed)`
    : `${totalCount} items across ${projects.length} projects`;

  return h_flex()
    .gap(6)
    .flex_wrap()
    .items_center()
    .child(
      segmentTabs(`board-project-tabs-${idPrefix}`, t)
        .tooltip(allProjectsTooltip)
        .child(
          segmentTab(
            `all-project-tab-${idPrefix}`,
            "All Projects",
            projectFilter === "all",
            String(totalCount),
            () => onSelectProjectFilter?.("all"),
            t,
          ),
        ),
    )
    .child(
      segmentTabs(`board-project-list-${idPrefix}`, t).children(
        projects.map((project) =>
          projectPill(
            t,
            project,
            projectFilter === project.id,
            () => onSelectProjectFilter?.(projectFilter === project.id ? "all" : project.id),
            { excludeClosedStats, showEphemeral, showDeferred },
          ),
        ),
      ),
    )
    .when(typeof onToggleCountClosedStats === "function", (el) =>
      el.child(
        Switch.new(`project-count-closed-${idPrefix}`)
          .checked(countClosedStats)
          .on_change((_checked, clickCx) => {
            onToggleCountClosedStats?.(!countClosedStats, clickCx);
          })
          .tooltip(
            countClosedStats
              ? "Project badges include closed items. Turn off to exclude closed items from project counts without hiding the Closed column."
              : "Project badges exclude closed items. Turn on to include closed items in project counts.",
          )
          .flex()
          .items_center()
          .gap(7)
          .cursor_pointer()
          .child(
            h_flex()
              .w(28)
              .h(16)
              .p(2)
              .rounded(8)
              .items_center()
              .bg(countClosedStats ? t.accent : t.border)
              .when(countClosedStats, (sw) => sw.justify_end())
              .when(!countClosedStats, (sw) => sw.justify_start())
              .child(div().size(12).rounded(6).bg(countClosedStats ? t.accent_foreground : t.muted)),
          )
          .child(
            div()
              .text_size(11.5)
              .whitespace_nowrap()
              .text_color(countClosedStats ? t.foreground : t.muted)
              .child("Count closed"),
          ),
      ),
    );
}

export class BoardController {
  constructor(cx, { mode = "roscaelifer" } = {}) {
    this.mode = mode;
    this.envFilter = "all";
    this.priorityFilters = new Set();
    this.typeFilters = new Set();
    this.query = "";
    this.searchFocused = false;
    this.searchInput = InputState.new({ placeholder: "Search ID, title, label, formula…" });
    this.searchInput.on("change", (_e, cx) => {
      this.query = this.searchInput.value();
      cx.notify();
    });
    this.searchInput.on("focus", (_e, cx) => {
      this.searchFocused = true;
      cx.notify();
    });
    this.searchInput.on("blur", (_e, cx) => {
      this.searchFocused = false;
      cx.notify();
    });
    this._lastVisible = [];
    this._hiddenDeferredCache = {
      queue: null,
      mode: "",
      projectFilter: "all",
      envFilter: "all",
      showEphemeral: true,
      count: 0,
    };
    this._filterCache = {
      queue: null,
      envFilter: null,
      showEphemeral: null,
      query: null,
      columns: null,
      visibleAll: null,
      itemsByKeyByCol: null,
    };
    // The active columns and the horizontal row keep their scroll position by
    // name; a virtualized column (`closed`, or any past the threshold) is a
    // virtual `list()` and owns its own.
    this.colScrolls = {
      backlog: ScrollHandle.new(),
      ready: ScrollHandle.new(),
      queue: ScrollHandle.new(),
      in_progress: ScrollHandle.new(),
      blocked: ScrollHandle.new(),
      running: ScrollHandle.new(),
      action: ScrollHandle.new(),
      review: ScrollHandle.new(),
    };
    this.scrollX = 0;
    this._viewportRawW = 0;
    this.viewportW = 0;
    this.contentW = 0;
    this._minContentW = 0;
    this.bodyScrollLock = createColumnScrollLock({
      onHorizontalDelta: (rawDx, deltaCx) => this.scrollBy(rawDx, deltaCx),
    });
    this.outerScrollLock = createColumnScrollLock({
      onHorizontalDelta: (rawDx, deltaCx) => this.scrollBy(rawDx, deltaCx),
    });
    this._handleColumnScrollWheel = this.bodyScrollLock;
    this._handleOuterScrollWheel = this.outerScrollLock;
    void cx;
  }

  maxScrollX(contentW = this._minContentW > 0 ? this._minContentW : this.contentW) {
    if (!(this.viewportW > 0)) return 0;
    return Math.max(0, contentW - this.viewportW);
  }

  clampScrollX(contentW = this._minContentW > 0 ? this._minContentW : this.contentW) {
    const next = Math.max(0, Math.min(this.scrollX, this.maxScrollX(contentW)));
    const changed = next !== this.scrollX;
    this.scrollX = next;
    return changed;
  }

  // `scrollX` stays fractional so wheel deltas accumulate smoothly; only a
  // change of the rendered integer offset is worth a full view-tree rebuild.
  scrollBy(rawDx, cx) {
    if (!Number.isFinite(rawDx)) return;
    const prev = this.scrollX;
    const next = Math.max(0, Math.min(prev - rawDx, this.maxScrollX()));
    if (next === prev) return;
    this.scrollX = next;
    if (Math.round(next) !== Math.round(prev)) cx?.notify();
  }

  handleOuterScrollWheel(e, cx) {
    this._handleOuterScrollWheel(e, cx);
  }

  focusSearch() {
    this.searchInput.focus();
  }

  // A column scrolls vertically inside a horizontally scrolling row; the
  // gesture handling lives in `./scroll-lock.js` so the dependency-wave lanes
  // behave identically to the kanban board.
  handleColumnScrollWheel(e, cx) {
    this._handleColumnScrollWheel(e, cx);
  }

  getVisibleItems() {
    return this._lastVisible;
  }

  matchesFilter(item, { showEphemeral = true, showDeferred = true, projectFilter = "all" } = {}) {
    if (projectFilter && projectFilter !== "all" && item.projectId && item.projectId !== projectFilter) {
      return false;
    }
    if (item.ephemeral && !showEphemeral) {
      return false;
    }
    if (!showDeferred && isDeferredItem(item)) return false;
    if (this.priorityFilters.size && (item.priority === null || item.priority === undefined || !this.priorityFilters.has(Number(item.priority)))) return false;
    if (this.typeFilters.size && !this.typeFilters.has(String(item.issueType || "").toLowerCase())) return false;
    if (this.envFilter !== "all" && item.env !== this.envFilter) {
      return false;
    }
    const q = this.query.trim().toLowerCase();
    if (!q) return true;
    return (item._searchText || "").includes(q);
  }

  renderAgentStatus(item, t, { interactive = true } = {}) {
    const st = item.agentStatus;
    if (!st) return null;
    if (st === "working") {
      return h_flex()
        .gap(4)
        .items_center()
        .flex_none()
        .child(
          // A virtual list's row renderer may not retain state, so the
          // spinner becomes a plain dot there.
          interactive
            ? svg("mods/roscaelifer-queue/icons/spinner.svg")
                .size(11)
                .flex_none()
                .text_color(t.working || t.accent)
                .spin(900)
            : div().size(6).rounded(3).bg(t.working || t.accent),
        )
        .child(div().text_size(10.5).text_color(t.working || t.accent).child("working"));
    }
    if (st === "blocked") {
      return div()
        .px(5)
        .py(1)
        .rounded(4)
        .flex_none()
        .bg((t.blocked || t.ansi1) + "24")
        .text_size(10)
        .font_semibold()
        .text_color(t.blocked || t.ansi1)
        .child("Needs you");
    }
    if (st === "done") {
      return h_flex()
        .gap(4)
        .items_center()
        .flex_none()
        .child(div().size(6).rounded(3).bg(t.done || t.ansi2))
        .child(div().text_size(10.5).text_color(t.done || t.ansi2).child("done"));
    }
    return h_flex()
      .gap(4)
      .items_center()
      .flex_none()
      .child(div().size(6).rounded(3).border_1().border_color(t.idle || t.dim))
      .child(div().text_size(10.5).text_color(t.dim).child("idle"));
  }

  renderStepProgress(item, t, { interactive = true } = {}) {
    const steps = item.steps || [];
    if (!steps.length) return null;
    const total = steps.length;
    const done = steps.filter((s) => s.status === "done").length;
    const cur = item.currentStep;
    const pct = Math.round((done / total) * 100);
    const barColor =
      cur?.status === "failed"
        ? t.ansi1 || t.blocked
        : cur?.status === "waiting_approval" || cur?.status === "needs_human"
          ? t.blocked || t.ansi3
          : t.accent;
    // `Progress` is a component with an identity of its own, which a virtual
    // list's row renderer cannot hold; there the same bar is drawn plainly.
    const bar = interactive
      ? Progress.new(`prog-${item.id}`)
          .value(pct)
          .child(
            ProgressTrack.new()
              .w_full()
              .h(3)
              .rounded(2)
              .bg(t.raised)
              .overflow_hidden()
              .child(
                ProgressIndicator.new()
                  .h_full()
                  .w(`${pct}%`)
                  .rounded(2)
                  .bg(barColor),
              ),
          )
      : div()
          .w_full()
          .h(3)
          .rounded(2)
          .bg(t.raised)
          .overflow_hidden()
          .child(div().h_full().w(`${pct}%`).rounded(2).bg(barColor));
    return v_flex()
      .gap(3)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(6)
          .text_size(10.5)
          .text_color(t.muted)
          .child(
            div()
              .truncate()
              .child(cur ? `${cur.stepId} (${cur.status})` : "steps"),
          )
          .child(div().flex_none().text_color(t.dim).child(`${done}/${total}`)),
      )
      .child(bar);
  }

  renderCardActions(item, { actions, onOpenDialog }, t) {
    const roscaeliferBtns = [];
    const beadBtns = [];
    const beadArgs = (extra = {}) => ({
      env: item.env,
      formula: item.formula || undefined,
      currentLabels: item.labels,
      bdStatus: item.bdStatus,
      wakeDeferred: item.bdStatus === "deferred",
      maxRunning: item.maxRunning ?? undefined,
      ctx: item.projectCtx || undefined,
      ...extra,
    });
    const active = item.taskStatus === "active";
    const addSessionButtons = (prefix = "") => {
      if (!item.hcAddress) return;
      roscaeliferBtns.push(
        miniBtn(`act-open-${prefix}${item.id}`, "Open Session", {
          bg: t.raised,
          fg: t.foreground,
          border: t.border,
          onClick: () => actions.switchToSession(item),
        }),
        miniBtn(`act-peek-${prefix}${item.id}`, "Peek", {
          bg: t.raised,
          fg: t.foreground,
          border: t.border,
          onClick: () => actions.peekTerminal(item.hcAddress),
        }),
      );
    };
    const addGateButtons = ({ withSession = true } = {}) => {
      if (item.actionReason === "waiting_approval" && item.taskId && item.waitingStep) {
        roscaeliferBtns.push(miniBtn(`act-app-${item.id}`, "Approve", {
          bg: t.solid, fg: t.solid_foreground,
          busy: actions.isBusy(`approve:${item.taskId}:${item.waitingStep.stepId}`),
          onClick: (_e, cx) => actions.approveGate(item.taskId, item.waitingStep.stepId, cx, item.projectCtx),
        }));
      }
      if ((item.actionReason === "failed" || item.actionReason === "cancelled") && item.taskId && item.waitingStep) {
        roscaeliferBtns.push(miniBtn(`act-retry-${item.id}`, "Retry", {
          bg: t.solid, fg: t.solid_foreground,
          busy: actions.isBusy(`retry:${item.taskId}:${item.waitingStep.stepId}`),
          onClick: (_e, cx) => actions.retryTask(item.taskId, item.waitingStep.stepId, cx, item.projectCtx),
        }));
      }
      if (item.hasFailedLabel && item.beadId) {
        roscaeliferBtns.push(miniBtn(`act-requeue-${item.id}`, "Re-queue", {
          bg: t.raised, fg: t.foreground, border: t.border,
          busy: actions.isBusy(`enqueue:${item.beadId}`),
          onClick: (_e, cx) => actions.requeueBead(item.beadId, item.labels, cx, item.projectCtx),
        }));
      }
      if (withSession && item.hcAddress) addSessionButtons("action-");
    };

    if (this.mode === "beads" && item.beadId && item.bdStatus !== "closed") {
      if (active) {
        addSessionButtons("bead-");
        if (item.taskId) {
          roscaeliferBtns.push(miniBtn(`act-cancel-bead-${item.id}`, "Cancel", {
            bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
            busy: actions.isBusy(`cancel:${item.taskId}`),
            onClick: (_e, cx) => actions.cancelTask(item.taskId, cx, item.projectCtx),
          }));
        }
      } else if (!item.isOptedIn) {
        if (!item.isBlocked) {
          roscaeliferBtns.push(miniBtn(`act-dispatch-${item.id}`, "Dispatch", {
            bg: t.solid, fg: t.solid_foreground,
            busy: actions.isBusy(`dispatch:${item.beadId}`),
            onClick: (_e, cx) => item.formula
              ? actions.dispatchBead(item.beadId, beadArgs(), cx)
              : onOpenDialog("enqueue", { item }),
          }));
        }
        roscaeliferBtns.push(miniBtn(`act-queue-${item.id}`, "Queue", {
          bg: t.raised, fg: t.foreground, border: t.border,
          busy: actions.isBusy(`enqueue:${item.beadId}`),
          onClick: (_e, cx) => item.formula
            ? actions.enqueueBead(item.beadId, beadArgs(), cx)
            : onOpenDialog("enqueue", { item }),
        }));
      } else {
        if (!item.isBlocked) {
          roscaeliferBtns.push(miniBtn(`act-dispatch-opt-${item.id}`, "Dispatch", {
            bg: t.solid, fg: t.solid_foreground,
            busy: actions.isBusy(`dispatch:${item.beadId}`),
            onClick: (_e, cx) => actions.dispatchBead(item.beadId, beadArgs(), cx),
          }));
        }
        roscaeliferBtns.push(
          miniBtn(`act-options-${item.id}`, "Options", {
            bg: t.raised, fg: t.foreground, border: t.border,
            onClick: () => onOpenDialog("enqueue", { item }),
          }),
          miniBtn(`act-dequeue-${item.id}`, "Dequeue", {
            bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
            busy: actions.isBusy(`dequeue:${item.beadId}`),
            onClick: (_e, cx) => actions.dequeueBead(item.beadId, cx, item.projectCtx),
          }),
        );
      }
      if (item.column === "action") addGateButtons({ withSession: false });
    } else if (item.column === "queue") {
      if (item.taskId && item.taskStatus === "active") {
        // An active task whose steps are all pending: queued for a concurrency slot.
        if (item.beadId) roscaeliferBtns.push(miniBtn(`act-options-queue-${item.id}`, "Options", {
          bg: t.raised, fg: t.foreground, border: t.border,
          onClick: () => onOpenDialog("enqueue", { item }),
        }));
        roscaeliferBtns.push(miniBtn(`act-cancel-queue-${item.id}`, "Cancel", {
          bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
          busy: actions.isBusy(`cancel:${item.taskId}`),
          onClick: (_e, cx) => actions.cancelTask(item.taskId, cx, item.projectCtx),
        }));
      } else if (item.beadId) {
        // An opted-in bead that has no live task yet: ready to be dispatched.
        if (!item.isBlocked) {
          roscaeliferBtns.push(miniBtn(`act-dispatch-queue-${item.id}`, "Dispatch", {
            bg: t.solid, fg: t.solid_foreground,
            busy: actions.isBusy(`dispatch:${item.beadId}`),
            onClick: (_e, cx) => item.formula
              ? actions.dispatchBead(item.beadId, beadArgs(), cx)
              : onOpenDialog("enqueue", { item }),
          }));
        }
        roscaeliferBtns.push(miniBtn(`act-options-queue-${item.id}`, "Options", {
          bg: t.raised, fg: t.foreground, border: t.border,
          onClick: () => onOpenDialog("enqueue", { item }),
        }));
        if (item.isOptedIn) {
          roscaeliferBtns.push(miniBtn(`act-dequeue-queue-${item.id}`, "Dequeue", {
            bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
            busy: actions.isBusy(`dequeue:${item.beadId}`),
            onClick: (_e, cx) => actions.dequeueBead(item.beadId, cx, item.projectCtx),
          }));
        }
      }
    } else if (item.column === "ready") {
      if (item.beadId && !item.isOptedIn) {
        roscaeliferBtns.push(miniBtn(`act-q-${item.id}`, "Enqueue", {
          bg: t.solid, fg: t.solid_foreground,
          busy: actions.isBusy(`enqueue:${item.beadId}`),
          onClick: () => onOpenDialog("enqueue", { item }),
        }));
      } else if (item.beadId && item.isOptedIn) {
        roscaeliferBtns.push(miniBtn(`act-edit-${item.id}`, "Options", {
          bg: t.raised, fg: t.foreground, border: t.border,
          onClick: () => onOpenDialog("enqueue", { item }),
        }));
      }
      // An active task without a running step is waiting for a concurrency slot: allow cancelling it.
      if (item.taskId && item.taskStatus === "active") {
        roscaeliferBtns.push(miniBtn(`act-cancel-ready-${item.id}`, "Cancel", {
          bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
          busy: actions.isBusy(`cancel:${item.taskId}`),
          onClick: (_e, cx) => actions.cancelTask(item.taskId, cx, item.projectCtx),
        }));
      }
    } else if (item.column === "running") {
      addSessionButtons();
      if (item.taskId) roscaeliferBtns.push(miniBtn(`act-cancel-${item.id}`, "Cancel", {
        bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
        busy: actions.isBusy(`cancel:${item.taskId}`),
        onClick: (_e, cx) => actions.cancelTask(item.taskId, cx, item.projectCtx),
      }));
    } else if (item.column === "action") {
      addGateButtons();
    } else if (item.column === "review") {
      if (item.beadId) roscaeliferBtns.push(
        miniBtn(`act-pass-${item.id}`, "Pass", {
          bg: t.solid, fg: t.solid_foreground,
          busy: actions.isBusy(`approve-review:${item.beadId}`),
          onClick: (_e, cx) => actions.approveReview(item.beadId, cx, item.projectCtx),
        }),
        miniBtn(`act-reject-${item.id}`, "Reject", {
          bg: t.raised, fg: t.ansi1 || t.blocked, border: t.border,
          onClick: () => onOpenDialog("reject", { item }),
        }),
      );
    } else if (item.column === "closed") {
      if (item.pendingCleanup && item.taskId) roscaeliferBtns.push(miniBtn(`act-clean-${item.id}`, "Clean", {
        bg: t.raised, fg: t.blocked || t.ansi3, border: t.border,
        onClick: () => onOpenDialog("clean-preview", { item, target: { taskId: item.taskId } }),
      }));
      if (item.beadId) {
        const tone = t.ansi3 || t.blocked;
        beadBtns.push(miniBtn(`act-reopen-${item.id}`, "Reopen", {
          bg: alpha(tone, "16"), fg: tone, border: alpha(tone, "50"), icon: "reopen",
          busy: actions.isBusy(`reopen:${item.beadId}`),
          onClick: (_e, cx) => actions.reopenBead(item.beadId, cx, item.projectCtx),
        }));
      }
    }
    if (!roscaeliferBtns.length && !beadBtns.length) return null;
    return h_flex()
      .mt(2)
      .pt(6)
      .border_t_1()
      .border_color(t.border)
      .items_center()
      .justify_between()
      .gap(6)
      .flex_wrap()
      .when(roscaeliferBtns.length > 0, (el) =>
        el.child(h_flex().id(`card-acts-rsc-${item.id}`).gap(5).flex_wrap().children(roscaeliferBtns)),
      )
      .when(beadBtns.length > 0, (el) =>
        el.child(h_flex().id(`card-acts-bead-${item.id}`).gap(5).flex_wrap().children(beadBtns)),
      );
  }

  renderCard(item, { selectedId, onSelectItem, onOpenEpic, actions, onOpenDialog }, t, { interactive = true } = {}) {
    const selected = item.id === selectedId;
    const pStyle = priorityStyle(item.priority, t);
    const reason = actionReasonBadge(item.actionReason, t);
    const sessionLabel = item.sessionInfo?.spaceName || item.sessionInfo?.tabName
      ? [item.sessionInfo.spaceName, item.sessionInfo.tabName].filter(Boolean).join(" · ")
      : item.hcAddress;
    const activeLink = Boolean(item.isRunningTask || item.column === "running");
    const actionLink = item.column === "action" ? `action: ${item.actionReason || "needs action"}` : null;
    const actionRow = interactive
      ? this.renderCardActions(item, { actions, onOpenDialog }, t)
      : null;
    const cardIdText = item.beadId && item.taskId ? `${item.beadId} · #${item.taskId}` : item.rawId || item.id;
    const cardCopyText = [
      cardIdText,
      String(item.title || ""),
      item.agentStatus ? `status: ${item.agentStatus}` : item.taskStatus ? `status: ${item.taskStatus}` : item.bdStatus ? `status: ${item.bdStatus}` : "",
      item.actionReason ? `action: ${item.actionReason}` : "",
      item.error || item.lastError ? `error: ${item.error || item.lastError}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    return v_flex()
      .p(10)
      .gap(6)
      .rounded(8)
      .bg(selected ? t.selected : t.surface)
      .border_1()
      .border_color(selected ? t.accent : t.border)
      .cursor_pointer()
      .when(interactive, (el) =>
        el
          .id(`card-${item.id}`)
          .hover((s) => s.bg(selected ? t.selected : t.hover))
          .on_click((_e, cx) => {
            onSelectItem?.(item, cx);
          }),
      )
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .when(Boolean(item.ephemeral), (el) =>
            el.child(chip("ephemeral", t.ansi3 || t.accent, (t.ansi3 || t.accent) + "22")),
          )
          .when(Boolean(pStyle), (el) =>
            el.child(
              div()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(pStyle.bg)
                .text_size(10)
                .font_semibold()
                .text_color(pStyle.color)
                .child(pStyle.label),
            ),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11)
              .text_color(t.muted)
              .child(item.beadId && item.taskId ? `${item.beadId} · #${item.taskId}` : item.rawId || item.id),
          )
          .when(Boolean(item.agentStatus), (el) =>
            el.child(this.renderAgentStatus(item, t, { interactive })),
          )
          .when(Boolean(sessionLabel), (el) => el.child(chip(sessionLabel, t.accent, t.accent + "18")))
          .when(interactive, (el) =>
            el.child(
              miniBtn(`card-copy-${item.id}`, "Copy", {
                bg: t.raised,
                fg: t.muted,
                border: t.border,
                onClick: (_e, cx) => {
                  cx.write_to_clipboard(cardCopyText);
                  notify({ title: "Copied", body: cardIdText, level: "success", timeout: 1500 });
                },
              }),
            ),
          ),
      )
      .child(
        // A plain div: the card title is rebuilt for every visible row, and a
        // selectable TextView there is what made long columns scroll badly.
        // The Inspector still renders the title selectable.
        div().text_size(12.5).font_medium().text_color(t.foreground).child(item.title),
      )
      .child(
        h_flex()
          .flex_wrap()
          .gap(4)
          .when(Boolean(item.projectName), (el) =>
            el.child(
              chip(
                item.projectName,
                item.projectColor || t.accent,
                (item.projectColor || t.accent) + "22",
              ),
            ),
          )
          .when(Boolean(item.epicId), (el) => {
            const epicLabel = `epic:${item.epicRawId || item.epicId}`;
            const epicTip = `Open epic: ${item.epicRawId || item.epicId}${item.epicTitle ? ` · ${item.epicTitle}` : ""}`;
            if (!interactive) {
              return el.child(chip(epicLabel, t.accent, t.accent + "1a", t.accent + "44"));
            }
            return el.child(
              div()
                .id(`card-epic-${item.id}`)
                .px(7)
                .py(1)
                .rounded_full()
                .bg(t.accent + "16")
                .text_size(10)
                .font_medium()
                .text_color(t.accent)
                .whitespace_nowrap()
                .cursor_pointer()
                .tooltip(epicTip)
                .hover((s) => s.bg(t.accent + "28"))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  onOpenEpic?.(item.epicId, cx);
                })
                .child(epicLabel),
            );
          })
          .when(Boolean(item.formula), (el) =>
            el.child(chip(item.formula, t.foreground, t.raised, t.border)),
          )
          .when(Boolean(item.env), (el) =>
            el.child(chip(`env:${item.env}`, t.muted, t.raised)),
          )
          .when(Boolean(item.dispatchModelLabel), (el) =>
            el.child(chip(item.dispatchModelLabel, t.muted, t.raised, t.border)),
          )
          .when(this.mode === "beads" && item.bdStatus === "deferred", (el) =>
            el.child(chip("deferred", t.ansi3 || t.accent, (t.ansi3 || t.accent) + "22")),
          )
          .when(this.mode === "beads" && (item.isBlocked || item.bdStatus === "blocked"), (el) =>
            el.child(chip(`blocked (${item.blockedBy.length})`, t.ansi1 || t.blocked, (t.ansi1 || t.blocked) + "1f")),
          )
          .when(this.mode === "beads" && item.isOptedIn, (el) => el.child(chip("queued", t.accent, t.accent + "1f")))
          .when(this.mode === "beads" && activeLink, (el) => el.child(chip("running", t.working || t.accent, (t.working || t.accent) + "20")))
          .when(this.mode === "beads" && Boolean(actionLink), (el) => el.child(chip(actionLink, t.blocked || t.ansi1, (t.blocked || t.ansi1) + "20")))
          .when(this.mode === "beads" && (item.needsReview || item.column === "review"), (el) => el.child(chip("review", t.done || t.ansi2, (t.done || t.ansi2) + "20")))
          .when(this.mode !== "beads" && item.isOptedIn && item.column === "ready" && !(item.taskId && item.taskStatus === "active"), (el) =>
            el.child(chip("queued", t.accent, t.accent + "1f")),
          )
          .when(this.mode !== "beads" && item.column === "queue" && item.taskId && item.taskStatus === "active" && !item.hasRunningStep, (el) =>
            el.child(chip("queued · pending", t.accent, t.accent + "1f")),
          )
          .when(this.mode !== "beads" && item.column === "queue" && item.isOptedIn && !(item.taskId && item.taskStatus === "active"), (el) =>
            el.child(chip("queued", t.accent, t.accent + "1f")),
          )
          .when(this.mode !== "beads" && (item.column === "ready" || item.column === "queue") && item.bdStatus === "in_progress" && item.taskStatus !== "active", (el) =>
            el.child(chip("bd:in_progress", t.muted, t.raised)),
          )
          .when(this.mode !== "beads" && (item.column === "ready" || item.column === "queue") && item.isBlocked, (el) =>
            el.child(chip(`blocked (${item.blockedBy.length})`, t.ansi1 || t.blocked, (t.ansi1 || t.blocked) + "1f")),
          )
          .when(this.mode !== "beads" && (item.column === "ready" || item.column === "queue") && item.bdStatus === "deferred", (el) =>
            el.child(chip("deferred", t.ansi3 || t.accent, (t.ansi3 || t.accent) + "22")),
          )
          .when(Boolean(reason) && !(this.mode === "beads" && Boolean(actionLink)), (el) =>
            el.child(chip(reason.text, reason.color, reason.color + "22")),
          )
          // Cancelled tasks live in Closed when they have no bead, so mark them
          // softly to keep them distinguishable from finished `done` cards
          // without implying they need action.
          .when(
            item.column === "closed" && item.taskStatus === "cancelled" && !reason,
            (el) => el.child(chip("cancelled", t.muted, t.raised)),
          )
          .when(item.pendingCleanup, (el) =>
            el.child(
              chip(
                `cleanup (${item.pendingCleanupCount})`,
                t.blocked || t.ansi3,
                (t.blocked || t.ansi3) + "20",
              ),
            ),
          ),
      )
      .when(item.steps && item.steps.length > 0, (el) =>
        el.child(this.renderStepProgress(item, t, { interactive })),
      )
      .when(Boolean(actionRow), (el) => el.child(actionRow));
  }

  // Env tabs only ever list real envs from config. Keep a stale filter from
  // hiding every card (or matching a synthetic "auto" env) by resetting it.
  syncEnvFilter(queue) {
    if (this.envFilter === "all") return false;
    const envs = Array.isArray(queue?.envs) ? queue.envs : [];
    const names = new Set(
      envs.map((env) => (typeof env === "string" ? env : env?.name)).filter(Boolean),
    );
    if (names.has(this.envFilter)) return false;
    this.envFilter = "all";
    return true;
  }

  syncTypeFilter(queue, projectFilter = "all") {
    let cached = this._typeOptionsCache;
    if (!cached || cached.queue !== queue || cached.projectFilter !== projectFilter) {
      const preferred = ["bug", "feature", "task", "chore", "epic", "decision"];
      const types = new Set((queue?.items || [])
        .filter((item) => projectFilter === "all" || !item.projectId || item.projectId === projectFilter)
        .map((item) => String(item.issueType || "").toLowerCase()).filter(Boolean));
      const options = [...types].sort((a, b) => {
        const ai = preferred.indexOf(a), bi = preferred.indexOf(b);
        return (ai < 0 ? preferred.length : ai) - (bi < 0 ? preferred.length : bi) || a.localeCompare(b);
      });
      cached = this._typeOptionsCache = { queue, projectFilter, types, options };
    }
    for (const type of this.typeFilters) if (!cached.types.has(type)) this.typeFilters.delete(type);
    return cached.options;
  }

  renderFilterBar(queue, t, { showEphemeral = true, onToggleShowEphemeral, showDeferred = true, onToggleShowDeferred, projects = [], projectFilter = "all", onSelectProjectFilter, countClosedStats = true, onToggleCountClosedStats } = {}) {
    this.syncEnvFilter(queue);
    const types = this.syncTypeFilter(queue, projectFilter);
    let hiddenDeferred = 0;
    if (!showDeferred) {
      const hdc = this._hiddenDeferredCache;
      if (
        hdc &&
        hdc.queue === queue &&
        hdc.mode === this.mode &&
        hdc.projectFilter === projectFilter &&
        hdc.envFilter === this.envFilter &&
        hdc.showEphemeral === showEphemeral
      ) {
        hiddenDeferred = hdc.count;
      } else {
        for (const item of queue?.items || []) {
          if (
            isDeferredItem(item) &&
            (this.mode !== "beads" || item.beadId) &&
            (projectFilter === "all" || !item.projectId || item.projectId === projectFilter) &&
            (this.envFilter === "all" || item.env === this.envFilter) &&
            (showEphemeral || !item.ephemeral)
          ) {
            hiddenDeferred += 1;
          }
        }
        this._hiddenDeferredCache = {
          queue,
          mode: this.mode,
          projectFilter,
          envFilter: this.envFilter,
          showEphemeral,
          count: hiddenDeferred,
        };
      }
    }
    const envs = queue?.envs || [];
    const multiProject = Array.isArray(projects) && projects.length > 1;

    const envTab = (id, label, active, extra, onClick, envObj = null) => {
      const tab = segmentTab(id, label, active, extra, onClick, t);
      if (!envObj) return tab;
      const split = multiProject && envObj.byProject ? Object.entries(envObj.byProject) : [];
      if (split.length > 0) {
        const tip = split
          .map(([projectId, counts]) => {
            const name = projects.find((project) => project.id === projectId)?.name || projectId;
            const cap = counts.maxRunning > 0 ? ` (max ${counts.maxRunning})` : "";
            return `${name}: ${counts.runningWorkSteps} running${cap}`;
          })
          .join(" · ");
        return tip ? tab.tooltip(tip) : tab;
      }
      const scoped = resolveScopedEnvCounts(envObj, projectFilter);
      const cap = scoped.maxRunning > 0 ? ` (max ${scoped.maxRunning})` : "";
      return tab.tooltip(`${envObj.name}: ${scoped.runningWorkSteps} running${cap}`);
    };

    return v_flex()
      .flex_none()
      .px(12)
      .py(8)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .when(multiProject, (el) =>
        el.child(
          h_flex()
            .w_full()
            .items_center()
            .child(
              renderProjectFilterPills(t, {
                projects,
                projectFilter,
                onSelectProjectFilter,
                countClosedStats,
                onToggleCountClosedStats,
                showEphemeral,
                showDeferred,
                idPrefix: "board",
              }),
            ),
        ),
      )
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .flex_wrap()
              .items_center()
              .child(
                segmentTabs("board-env-tabs", t)
                  .child(
                    envTab(
                      "env-tab-all",
                      "All Envs",
                      this.envFilter === "all",
                      formatAllEnvsRunningBadge(envs, projectFilter),
                      () => {
                        this.envFilter = "all";
                      },
                    ),
                  )
                  .children(
                    envs.map((env) => {
                      const runningBadge = formatEnvTabRunningBadge(env, projectFilter);
                      return envTab(
                        `env-tab-${env.name}`,
                        env.name,
                        this.envFilter === env.name,
                        runningBadge,
                        () => {
                          this.envFilter = env.name;
                        },
                        env,
                      );
                    }),
                  ),
              )
              .child(div().w(1).h(16).bg(t.border).mx(2))
              .child(
                Switch.new("filter-ephemeral")
                  .checked(showEphemeral)
                  .on_change((checked, clickCx) => {
                    onToggleShowEphemeral?.(!showEphemeral, clickCx);
                  })
                  .flex()
                  .items_center()
                  .gap(7)
                  .cursor_pointer()
                  .child(
                    h_flex()
                      .w(28)
                      .h(16)
                      .p(2)
                      .rounded(8)
                      .items_center()
                      .bg(showEphemeral ? t.accent : t.border)
                      .when(showEphemeral, (el) => el.justify_end())
                      .when(!showEphemeral, (el) => el.justify_start())
                      .child(div().size(12).rounded(6).bg(showEphemeral ? t.accent_foreground : t.muted)),
                  )
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(showEphemeral ? t.foreground : t.muted)
                      .child("Ephemeral"),
                  ),
              )
              .child(
                Switch.new("filter-deferred")
                  .checked(showDeferred)
                  .on_change((_checked, clickCx) => onToggleShowDeferred?.(!showDeferred, clickCx))
                  .flex().items_center().gap(7).cursor_pointer()
                  .child(h_flex().w(28).h(16).p(2).rounded(8).items_center()
                    .bg(showDeferred ? t.accent : t.border)
                    .when(showDeferred, (el) => el.justify_end())
                    .when(!showDeferred, (el) => el.justify_start())
                    .child(div().size(12).rounded(6).bg(showDeferred ? t.accent_foreground : t.muted)))
                  .child(div().text_size(11.5).text_color(showDeferred ? t.foreground : t.muted)
                    .child(hiddenDeferred ? `Deferred (${hiddenDeferred})` : "Deferred")),
              ),
          )
          .child(
            h_flex()
              .w(240)
              .h(28)
              .px(8)
              .gap(6)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(this.searchFocused ? t.accent : t.input)
              .bg(t.background)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(svg("mods/roscaelifer-queue/icons/search.svg").size(13).flex_none().text_color(t.dim))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .child(Input.new(this.searchInput).h(24).text_size(12).text_color(t.foreground)),
              )
              .when(Boolean(this.query), (el) =>
                el.child(
                  div()
                    .id("clear-search")
                    .p(2)
                    .cursor_pointer()
                    .text_color(t.dim)
                    .hover((s) => s.text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.query = "";
                      this.searchInput.set_value("");
                      cx.notify();
                    })
                    .child(svg("mods/roscaelifer-queue/icons/close.svg").size(12)),
                ),
              ),
          ),
      )
      .child(
        h_flex().gap(6).items_center().flex_wrap()
          .child(div().text_size(11).text_color(t.muted).child("Priority"))
          .child(segmentTabs("priority-tabs", t).flex_wrap()
            .child(segmentTab("priority-all", "All", this.priorityFilters.size === 0, null, () => this.priorityFilters.clear(), t))
            .children([0, 1, 2, 3, 4].map((priority) => segmentTab(`priority-${priority}`, `P${priority}`, this.priorityFilters.has(priority), null, () => {
              if (this.priorityFilters.has(priority)) this.priorityFilters.delete(priority);
              else this.priorityFilters.add(priority);
            }, t))))
          .when(types.length > 0, (el) => el.child(div().w(1).h(16).bg(t.border).mx(2))
            .child(div().text_size(11).text_color(t.muted).child("Type"))
            .child(segmentTabs("type-tabs", t).flex_wrap()
              .child(segmentTab("type-all", "All", this.typeFilters.size === 0, null, () => this.typeFilters.clear(), t))
              .children(types.map((type) => segmentTab(`type-${type}`, type, this.typeFilters.has(type), null, () => {
                if (this.typeFilters.has(type)) this.typeFilters.delete(type);
                else this.typeFilters.add(type);
              }, t)))))
          .when(this.envFilter !== "all" || this.priorityFilters.size > 0 || this.typeFilters.size > 0 || Boolean(this.query.trim()), (el) =>
            el.child(miniBtn("filter-reset", "Reset", { bg: t.raised, fg: t.muted, onClick: (_e, cx) => {
              this.envFilter = "all";
              this.priorityFilters.clear();
              this.typeFilters.clear();
              this.query = "";
              this.searchInput.set_value("");
              cx.notify();
            } }))),
      );
  }

  renderActiveColumnBody(col, listItems, { selectedId, onSelectItem, onOpenEpic, actions, onOpenDialog }, t) {
    return div()
      .relative()
      .flex_1()
      .min_h(0)
      .on_scroll_wheel((_e, cx) => {
        if (!this.bodyScrollLock.isHorizontal()) cx?.stop_propagation();
      })
      .child(
        v_flex()
          .id(`col-scroll-${this.mode}-${col.key}`)
          .track_scroll(this.colScrolls[col.key])
          .size_full()
          .overflow_y_scroll()
          .p(8)
          .gap(8)
          .when(listItems.length === 0, (el) =>
            el.child(
              div()
                .py(16)
                .px(8)
                .text_size(12)
                .text_color(t.dim)
                .child(col.emptyText),
            ),
          )
          .children(
            listItems.map((item) =>
              this.renderCard(item, { selectedId, onSelectItem, onOpenEpic, actions, onOpenDialog }, t),
            ),
          ),
      )
      .child(
        div()
          .id(`col-wheel-guard-${this.mode}-${col.key}`)
          .absolute()
          .inset_0()
          .on_scroll_wheel(this._handleColumnScrollWheel),
      )
      .child(Scrollbar.vertical(`col-scroll-${this.mode}-${col.key}`).absolute().inset_0());
  }

  // `closed` (and any column past `VIRTUALIZE_COLUMN_THRESHOLD` cards) is a
  // virtual list: only what is on screen is laid out. A row may register no
  // handlers of its own, which is why the card inside it is drawn display-only
  // and the press is answered by `on_item_click` on the list (the Inspector
  // carries the real actions).
  renderVirtualizedColumnBody(col, listItems, { selectedId, onSelectItem, itemsByKey }, t) {
    if (listItems.length === 0) {
      return div()
        .flex_1()
        .min_h(0)
        .p(8)
        .child(
          div()
            .py(16)
            .px(8)
            .text_size(12)
            .text_color(t.dim)
            .child(col.emptyText),
        );
    }

    return v_flex()
      .relative()
      .flex_1()
      .min_h(0)
      .on_scroll_wheel((_e, cx) => {
        if (!this.bodyScrollLock.isHorizontal()) cx?.stop_propagation();
      })
      .child(
        list(
          `col-scroll-${this.mode}-${col.key}`,
          listItems.length,
          (i) => String(listItems[i].id),
          (i) => {
            const item = listItems[i];
            return div()
              .w_full()
              .px(8)
              .pt(i === 0 ? 8 : 0)
              .pb(8)
              .child(this.renderCard(item, { selectedId }, t, { interactive: false }));
          },
        )
          .size_full()
          .on_item_click((key, clickCx) => {
            const target = itemsByKey.get(key);
            if (target) onSelectItem?.(target, clickCx);
          }),
      )
      .child(
        div()
          .id(`col-wheel-guard-${this.mode}-${col.key}`)
          .absolute()
          .inset_0()
          .on_scroll_wheel(this._handleColumnScrollWheel),
      )
      .child(Scrollbar.vertical(`col-scroll-${this.mode}-${col.key}`).absolute().inset_0());
  }

  getFilteredColumns(queue, { showEphemeral = true, showDeferred = true, projectFilter = "all" } = {}) {
    this.syncEnvFilter(queue);
    this.syncTypeFilter(queue, projectFilter);
    const prioritySignature = JSON.stringify([...this.priorityFilters].sort());
    const typeSignature = JSON.stringify([...this.typeFilters].sort());
    const query = this.query.trim();
    const cached = this._filterCache;
    if (
      cached.queue === queue &&
      cached.envFilter === this.envFilter &&
      cached.showEphemeral === showEphemeral &&
      cached.showDeferred === showDeferred &&
      cached.prioritySignature === prioritySignature &&
      cached.typeSignature === typeSignature &&
      cached.projectFilter === projectFilter &&
      cached.query === query &&
      cached.mode === this.mode
    ) {
      return cached;
    }

    const cols = this.mode === "beads"
      ? queue?.beadColumns || { backlog: [], ready: [], in_progress: [], blocked: [], closed: [] }
      : queue?.columns || { ready: [], queue: [], running: [], action: [], review: [], closed: [] };
    const columns = {};
    const visibleAll = [];
    const boardColumns = this.getBoardColumns(showDeferred);
    for (const col of boardColumns) {
      const listItems = (cols[col.key] || []).filter((item) =>
        this.matchesFilter(item, { showEphemeral, showDeferred, projectFilter }),
      );
      columns[col.key] = listItems;
      visibleAll.push(...listItems);
    }
    const itemsByKeyByCol = new Map(
      Object.entries(columns).map(([key, list]) => [
        key,
        new Map(list.map((item) => [String(item.id), item])),
      ]),
    );
    this._filterCache = {
      queue,
      envFilter: this.envFilter,
      showEphemeral,
      showDeferred,
      prioritySignature,
      typeSignature,
      projectFilter,
      query,
      mode: this.mode,
      columns,
      visibleAll,
      itemsByKeyByCol,
    };
    return this._filterCache;
  }

  getBoardColumns(showDeferred = true) {
    return this.mode === "beads" ? BEADS_COLUMNS.filter((col) => showDeferred || col.key !== "backlog") : ROSCAELIFER_COLUMNS;
  }

  closedHeaderSummary(queue, { projectFilter = "all", showEphemeral = true } = {}) {
    let omitted = 0;
    let truncated = false;
    const projects = Array.isArray(queue?.projects) ? queue.projects : null;
    if (projects && projects.length > 0) {
      for (const p of projects) {
        if (projectFilter !== "all" && p.id !== projectFilter) continue;
        const cc = p.closedCounts;
        if (!cc) continue;
        if (cc.truncated) truncated = true;
        omitted += showEphemeral ? Number(cc.omittedTotal || 0) : Number(cc.omittedNonEphemeral || 0);
      }
    } else if (queue?.closedCounts) {
      const cc = queue.closedCounts;
      truncated = Boolean(cc.truncated);
      omitted = showEphemeral ? Number(cc.omittedTotal || 0) : Number(cc.omittedNonEphemeral || 0);
    }
    return { omitted, truncated: truncated || omitted > 0 };
  }

  render({ queue, selectedId, onSelectItem, onOpenEpic = null, actions, onOpenDialog, showEphemeral = true, onToggleShowEphemeral, showDeferred = true, onToggleShowDeferred, projects = [], projectFilter = "all", onSelectProjectFilter, countClosedStats = true, onToggleCountClosedStats, loadAllClosed = false, onToggleLoadAllClosed = null }, cx) {
    void cx;
    const t = theme();
    const { columns: cols, visibleAll, itemsByKeyByCol } = this.getFilteredColumns(queue, {
      showEphemeral,
      showDeferred,
      projectFilter,
    });
    const boardColumns = this.getBoardColumns(showDeferred);
    const closedMeta = this.closedHeaderSummary(queue, { projectFilter, showEphemeral });

    const colViews = boardColumns.map((col) => {
      const listItems = cols[col.key] || [];
      const accent = columnAccent(col.key, t);
      const virtual = shouldVirtualizeColumn(col.key, listItems.length);
      const runningLimit =
        this.mode !== "beads" && col.key === "running"
          ? formatRunningLimitMeta(queue?.envs || [], {
              envFilter: this.envFilter,
              projectFilter,
            })
          : null;
      const isClosedCol = col.key === "closed";
      const hasOmittedClosed = isClosedCol && (closedMeta.omitted > 0 || closedMeta.truncated);
      const closedCountText =
        hasOmittedClosed && closedMeta.omitted > 0
          ? `${listItems.length} / ${listItems.length + closedMeta.omitted}`
          : hasOmittedClosed
            ? `${listItems.length}+`
            : String(listItems.length);

      return v_flex()
        .id(`col-${this.mode}-${col.key}`)
        .flex_1()
        .min_w(300)
        .h_full()
        .min_h(0)
        .rounded(8)
        .bg(t.canvas || t.chrome)
        .border_1()
        .border_color(t.border)
        .overflow_hidden()
        .child(
          h_flex()
            .h(36)
            .flex_none()
            .px(10)
            .items_center()
            .justify_between()
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().size(7).rounded(4).bg(accent))
                .child(div().text_size(12).font_semibold().text_color(t.foreground).child(col.label)),
            )
            .child(
              h_flex()
                .gap(5)
                .items_center()
                .when(Boolean(runningLimit), (el) =>
                  el.child(
                    div()
                      .id(`col-limit-${this.mode}-${col.key}`)
                      .px(6)
                      .py(1)
                      .rounded(5)
                      .bg(runningLimit.atCapacity ? (t.blocked || t.ansi3) + "22" : t.background)
                      .border_1()
                      .border_color(runningLimit.atCapacity ? (t.blocked || t.ansi3) + "55" : t.border)
                      .text_size(10.5)
                      .text_color(runningLimit.atCapacity ? (t.blocked || t.ansi3) : t.dim)
                      .tooltip(runningLimit.tooltip)
                      .child(runningLimit.text),
                  ),
                )
                .when(hasOmittedClosed && typeof onToggleLoadAllClosed === "function", (el) =>
                  el.child(
                    miniBtn(`col-load-all-closed-${this.mode}`, "Load all", {
                      bg: t.raised,
                      fg: t.accent,
                      border: t.border,
                      onClick: (_e, clickCx) => onToggleLoadAllClosed(true, clickCx),
                    }),
                  ),
                )
                .when(isClosedCol && loadAllClosed && typeof onToggleLoadAllClosed === "function", (el) =>
                  el.child(
                    miniBtn(`col-recent-closed-${this.mode}`, "Recent", {
                      bg: t.raised,
                      fg: t.muted,
                      border: t.border,
                      onClick: (_e, clickCx) => onToggleLoadAllClosed(false, clickCx),
                    }),
                  ),
                )
                .child(
                  div()
                    .px(6)
                    .py(1)
                    .rounded(5)
                    .bg(t.raised)
                    .text_size(11)
                    .text_color(t.muted)
                    .when(hasOmittedClosed, (el) =>
                      el.tooltip("Showing recent closed items. Click Load all to view full history."),
                    )
                    .child(closedCountText),
                ),
            ),
        )
        .child(
          virtual
            ? this.renderVirtualizedColumnBody(
                col,
                listItems,
                {
                  selectedId,
                  onSelectItem,
                  itemsByKey: itemsByKeyByCol.get(col.key) ?? new Map(),
                },
                t,
              )
            : this.renderActiveColumnBody(
                col,
                listItems,
                { selectedId, onSelectItem, onOpenEpic, actions, onOpenDialog },
                t,
              ),
        );
    });

    this._lastVisible = visibleAll;
    const minContentW = boardColumns.length * 300 + (boardColumns.length - 1) * 10 + 20;
    const zoom = Number(settings()?.zoom) || 1;
    if (this._viewportRawW > 0) this.viewportW = this._viewportRawW / zoom;
    this._minContentW = minContentW;
    this.contentW = minContentW;
    this.clampScrollX(minContentW);
    const trackW = this.viewportW > 0 ? Math.max(this.viewportW, minContentW) : minContentW;

    return v_flex()
      .size_full()
      .min_h(0)
      .child(this.renderFilterBar(queue, t, { showEphemeral, onToggleShowEphemeral, showDeferred, onToggleShowDeferred, projects, projectFilter, onSelectProjectFilter, countClosedStats, onToggleCountClosedStats }))
      .when(Boolean(queue && !queue.bdAvailable && queue.bdError), (el) =>
        el.child(
          h_flex()
            .px(12)
            .py(6)
            .gap(8)
            .items_center()
            .bg((t.blocked || t.ansi1) + "1c")
            .border_b(1)
            .border_color(t.border)
            .text_size(11.5)
            .text_color(t.blocked || t.ansi1)
            .child(`bd unavailable: ${queue.bdError}`),
        ),
      )
      .child(
        div()
          .id(`kanban-cols-${this.mode}`)
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_hidden()
          .on_size_change((size, sizeCx) => {
            const curZoom = Number(settings()?.zoom) || 1;
            this._viewportRawW = size.width;
            this.viewportW = size.width / curZoom;
            if (this.clampScrollX()) sizeCx?.notify();
          })
          .on_scroll_wheel((e, scrollCx) => this.handleOuterScrollWheel(e, scrollCx))
          .child(
            h_flex()
              .id(`kanban-cols-track-${this.mode}`)
              .h_full()
              .min_h(0)
              .when(this.viewportW > 0, (el) => el.w(trackW))
              .when(!(this.viewportW > 0), (el) => el.w_full().min_w(minContentW))
              .ml(-Math.round(this.scrollX))
              .p(10)
              .gap(10)
              .children(colViews),
          ),
      );
  }
}
