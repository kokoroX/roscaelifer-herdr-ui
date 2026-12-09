import * as fs from "fs/promises";
import { exec, focused, home, panes, readTextFile, spaces, checking } from "herdr";
import {
  matchActiveRunner,
  parseRunningRoscaeliferProcesses,
  parseTomlBdSection,
  parseTomlTopLevelDb,
  selectDetectedPaths,
  stateDbCandidates,
} from "./detect.js";

const HISTORY_KEY = "roscaelifer.repoHistory.v1";
const ACTIVE_REPO_KEY = "roscaelifer.activeRepo.v1";
const ACTIVE_PROJECT_KEY = "roscaelifer.activeProject.v1";
const PROJECTS_CONFIG_VERSION = 1;
export const PANEL_MODE_SINGLE = "single";
export const PANEL_MODE_MULTI = "multi";
export const DEFAULT_CLOSED_LIMIT = 80;
export const DEFAULT_TERMINAL_TASKS_LIMIT = 80;
const SNAPSHOT_BASE_CACHE = new WeakMap();
// Stable per-project accent colors for the multi-project panel. A color is
// derived from the project id so it never shifts when other projects come or go.
const PROJECT_COLORS = [
  "#5b9dff",
  "#f0a44a",
  "#5fd0a6",
  "#d879e3",
  "#f26d6d",
  "#4fc4d8",
  "#b7c95b",
  "#a991f7",
];
const SNAPSHOT_CACHE_PREFIX = "roscaelifer.snapshotCache.v1:";
const SNAPSHOT_CACHE_INDEX_KEY = "roscaelifer.snapshotCacheIndex.v1";
const MAX_HISTORY = 10;
const MAX_CACHED_REPOS = 6;
const MAX_CACHED_SNAPSHOT_CHARS = 512 * 1024;
// A cached snapshot older than this is dropped on read: showing a days-old board
// before the live fetch lands is worse than showing a skeleton.
export const MAX_CACHED_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
// Snapshot tasks kept in the cache for the board columns. Terminal tasks are the
// bulk of a long-lived DB, so they get the same budget as closed issues while
// active tasks are always preserved.
const MAX_CACHED_TERMINAL_TASKS = 20;
const MAX_CACHED_EVENTS = 30;
const REVIEW_LABEL = "roscaelifer-review";
const TERMINAL_TASK_STATUSES = new Set(["done", "failed", "cancelled"]);
const STEP_DROP_FIELDS = ["detail", "prompt", "reply"];
const ATTEMPT_DROP_FIELDS = ["reply", "output", "detail", "prompt"];
const ATTEMPT_SUMMARY_MAX_CHARS = 240;
const BEADS_ARTIFACTS = [
  "metadata.json",
  "dolt",
  "beads.db",
  "issues.jsonl",
  "redirect",
  "config.yaml",
];

const AGENT_RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

export function isDeferredItem(item) {
  return item?.bdStatus === "deferred" || item?.bdStatus === "backlog" || item?.beadColumn === "backlog";
}

export function safeStorageGet(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function safeStorageSet(key, value) {
  try {
    if (value === null || value === undefined) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // Ignore storage failures during headless check or restricted contexts.
  }
}

function normalizeMachine(machine) {
  return typeof machine === "string" ? machine.trim() : "";
}

function isBogusStoredContext(ctx) {
  if (!ctx || typeof ctx !== "object") return true;
  const rawRepo = typeof ctx.repo === "string" ? ctx.repo : "";
  if (!rawRepo) return !ctx.db && !ctx.bdDir;
  const repo = rawRepo.replace(/\/+$/, "") || "/";
  if (repo === "/") return true;
  if (!normalizeMachine(ctx.machine) && repo === normalizePath(home())) return true;
  return false;
}

function cleanRepoHistory(list) {
  const seen = new Set();
  return list
    .filter((item) => !isBogusStoredContext(item))
    .map((item) => ({ ...item, machine: normalizeMachine(item.machine) }))
    .filter((item) => {
      const key = repoIdentityKey(item);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function loadRepoHistory() {
  const raw = safeStorageGet(HISTORY_KEY, []);
  const list = Array.isArray(raw) ? raw : [];
  const cleaned = cleanRepoHistory(list);
  if (JSON.stringify(cleaned) !== JSON.stringify(list)) safeStorageSet(HISTORY_KEY, cleaned);
  return cleaned;
}

export function loadActiveRepo() {
  const item = safeStorageGet(ACTIVE_REPO_KEY, null);
  if (!item || typeof item !== "object" || isBogusStoredContext(item)) {
    if (item) safeStorageSet(ACTIVE_REPO_KEY, null);
    return null;
  }
  return { ...item, machine: normalizeMachine(item.machine) };
}

export function clearActiveRepo() {
  safeStorageSet(ACTIVE_REPO_KEY, null);
}

export function saveRepoContext(ctx) {
  if (!ctx || (!ctx.repo && !ctx.db && !ctx.bdDir)) return;
  const entry = {
    repo: ctx.repo || "",
    db: ctx.db || "",
    bdDir: ctx.bdDir || "",
    config: ctx.config || "",
    formulasDir: ctx.formulasDir || "",
    bin: ctx.bin || "",
    env: ctx.env || "",
    machine: normalizeMachine(ctx.machine),
    label: ctx.label || repoLabel(ctx),
    updatedAt: Date.now(),
  };
  safeStorageSet(ACTIVE_REPO_KEY, entry);
  const key = repoIdentityKey(entry);
  const next = [entry, ...loadRepoHistory().filter((x) => repoIdentityKey(x) !== key)].slice(0, MAX_HISTORY);
  safeStorageSet(HISTORY_KEY, next);
}

export function repoLabel(ctx) {
  if (!ctx) return "No project";
  if (ctx.name) return ctx.name;
  if (ctx.label) return ctx.label;
  const base = ctx.repo || ctx.bdDir || ctx.db || ctx.config || ctx.formulasDir || "";
  if (!base) return ctx.machine ? `Custom Project @${ctx.machine}` : "Custom Project";
  const parts = base.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || base;
}

export function contextKey(ctx) {
  if (!ctx) return "";
  return [
    normalizeMachine(ctx.machine),
    ctx.projectId || "",
    ctx.name || "",
    ctx.repo || "",
    ctx.db || "",
    ctx.bdDir || "",
    ctx.config || "",
    ctx.formulasDir || "",
    ctx.bin || "",
    ctx.env || "",
  ].join("|");
}

export function repoIdentityKey(ctx) {
  if (!ctx) return "";
  const machine = normalizeMachine(ctx.machine);
  const identity = ctx.repo || `${ctx.bdDir || ""}|${ctx.db || ""}|${ctx.config || ""}|${ctx.formulasDir || ""}`;
  return `${machine}|${identity}`;
}

function slimIssueForCache(issue) {
  if (!issue || typeof issue !== "object") return issue;
  const {
    description: _description,
    acceptance_criteria: _ac,
    notes: _notes,
    close_reason: _closeReason,
    ...rest
  } = issue;
  // `summary` is intentionally kept: it is short and the inspector drawer
  // needs it even when the lightweight list cache drops the long text fields.
  return rest;
}

function slimAttemptForCache(attempt) {
  if (!attempt || typeof attempt !== "object") return attempt;
  const out = { ...attempt };
  for (const field of ATTEMPT_DROP_FIELDS) delete out[field];
  if (typeof out.summary === "string" && out.summary.length > ATTEMPT_SUMMARY_MAX_CHARS) {
    out.summary = out.summary.slice(0, ATTEMPT_SUMMARY_MAX_CHARS);
  }
  return out;
}

/**
 * Drops the long free-text fields of a task (`body`, step `detail`/`prompt`/`reply`
 * and attempt `reply`/`output`) while keeping every field the board and the status
 * calculations read. Details are re-fetched on demand via `fetchTaskDetail`.
 */
export function slimTaskForCache(task) {
  if (!task || typeof task !== "object") return task;
  const out = { ...task };
  delete out.body;
  for (const field of ["current_attempt", "attempt"]) {
    if (out[field] && typeof out[field] === "object") out[field] = slimAttemptForCache(out[field]);
  }
  if (Array.isArray(task.steps)) {
    out.steps = task.steps.map((step) => {
      if (!step || typeof step !== "object") return step;
      const slim = { ...step };
      for (const field of STEP_DROP_FIELDS) delete slim[field];
      for (const field of ["current_attempt", "attempt"]) {
        if (slim[field] && typeof slim[field] === "object") slim[field] = slimAttemptForCache(slim[field]);
      }
      return slim;
    });
  }
  return out;
}

function isTerminalTask(task) {
  return TERMINAL_TASK_STATUSES.has(task?.status);
}

function issueHasReviewLabel(issue) {
  return Array.isArray(issue?.labels) && issue.labels.includes(REVIEW_LABEL);
}

function slimIssuesForCache(issues, maxClosed) {
  const droppedClosedIssueIds = new Set();
  // Every bead whose cards must stay on the board even when closed beads are
  // budgeted: non-closed beads plus review-labelled closed beads.
  const keptActiveIssueIds = new Set();
  if (!Array.isArray(issues)) return { issues, droppedClosedIssueIds, keptActiveIssueIds };
  for (const issue of issues) {
    if (issue?.status === "closed" && !issueHasReviewLabel(issue)) continue;
    if (issue?.id) keptActiveIssueIds.add(issue.id);
  }
  if (maxClosed === null) {
    return { issues: issues.map((issue) => slimIssueForCache(issue)), droppedClosedIssueIds, keptActiveIssueIds };
  }
  let closedCount = 0;
  const kept = [];
  for (const issue of issues) {
    if (issue?.status !== "closed") {
      kept.push(slimIssueForCache(issue));
      continue;
    }
    // Review cards live in the board's Review column, so never drop them.
    if (issueHasReviewLabel(issue)) {
      kept.push(slimIssueForCache(issue));
      continue;
    }
    if (closedCount >= maxClosed) {
      if (issue?.id) droppedClosedIssueIds.add(issue.id);
      continue;
    }
    closedCount += 1;
    kept.push(slimIssueForCache(issue));
  }
  return { issues: kept, droppedClosedIssueIds, keptActiveIssueIds };
}

/**
 * True when a terminal task still anchors a card outside the Closed column:
 * an open / in-progress / review bead or a standalone (bead-less) `failed` task,
 * which normalizeQueue renders in Needs Action.
 */
function isTerminalTaskKeptActive(task, keptActiveIssueIds) {
  if (task?.bead_id && keptActiveIssueIds.has(task.bead_id)) return true;
  // No bead means normalizeQueue has to report it from the task itself; only
  // `done` / `cancelled` are Closed, so a standalone `failed` is Needs Action.
  return !task?.bead_id && task?.status === "failed";
}

function slimTasksForCache(tasks, { droppedClosedIssueIds = new Set(), keptActiveIssueIds = new Set() } = {}, maxClosed) {
  if (!Array.isArray(tasks)) return tasks;
  if (maxClosed === null) return tasks.map(slimTaskForCache);
  const limit = Math.max(maxClosed, 0);
  const keptAsIs = new Set();
  // Terminal tasks that actually belong to the Closed column; only these are
  // subject to the maxClosed budget.
  const closedTerminal = [];
  for (const task of tasks) {
    // A terminal task whose closed bead is no longer in the cached issue list has
    // no anchor left; normalizeQueue would report it as a stale Needs Action card.
    if (isTerminalTask(task) && task?.bead_id && droppedClosedIssueIds.has(task.bead_id)) continue;
    if (!isTerminalTask(task) || isTerminalTaskKeptActive(task, keptActiveIssueIds)) {
      keptAsIs.add(task);
      continue;
    }
    closedTerminal.push(task);
  }
  // Keep the newest closed-column tasks (the snapshot lists them oldest first).
  const keptClosedTerminal = new Set(
    limit === 0 ? [] : closedTerminal.length > limit ? closedTerminal.slice(-limit) : closedTerminal,
  );
  const out = [];
  for (const task of tasks) {
    if (!keptAsIs.has(task) && !keptClosedTerminal.has(task)) continue;
    out.push(slimTaskForCache(task));
  }
  return out;
}

/**
 * Builds the localStorage-sized version of a snapshot.
 *
 * Issue trimming always runs; when `maxClosed` is set the closed issues beyond the
 * budget, their terminal tasks and the oldest standalone terminal tasks are dropped
 * so the cached board keeps the same active columns as the live snapshot.
 */
export function slimSnapshotForCache(snapshot, { maxEvents = null, maxClosed = null } = {}) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const out = { ...snapshot };
  if (Array.isArray(snapshot.events) && maxEvents !== null && snapshot.events.length > maxEvents) {
    out.events = snapshot.events.slice(-maxEvents);
  }
  let droppedClosedIssueIds = new Set();
  let keptActiveIssueIds = new Set();
  if (snapshot.bd && typeof snapshot.bd === "object") {
    const bd = { ...snapshot.bd };
    if (Array.isArray(snapshot.bd.issues)) {
      const slimmed = slimIssuesForCache(snapshot.bd.issues, maxClosed);
      bd.issues = slimmed.issues;
      droppedClosedIssueIds = slimmed.droppedClosedIssueIds;
      keptActiveIssueIds = slimmed.keptActiveIssueIds;
    }
    out.bd = bd;
  }
  if (Array.isArray(snapshot.tasks)) {
    out.tasks = slimTasksForCache(
      snapshot.tasks,
      { droppedClosedIssueIds, keptActiveIssueIds },
      maxClosed,
    );
  }
  return out;
}

function isValidCachedSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false;
  return (
    typeof snapshot.schema_version === "number" ||
    Array.isArray(snapshot.tasks) ||
    (snapshot.config && typeof snapshot.config === "object")
  );
}

function removeCachedSnapshotByKey(key) {
  if (!key) return;
  try {
    localStorage.removeItem(`${SNAPSHOT_CACHE_PREFIX}${key}`);
  } catch {
    // Ignore storage failures during headless check or restricted contexts.
  }
  try {
    const rawIdx = safeStorageGet(SNAPSHOT_CACHE_INDEX_KEY, []);
    const index = Array.isArray(rawIdx) ? rawIdx.filter((k) => typeof k === "string" && k !== key) : [];
    safeStorageSet(SNAPSHOT_CACHE_INDEX_KEY, index);
  } catch {
    // Ignore storage failures during headless check or restricted contexts.
  }
}

export function loadCachedSnapshot(ctx, { maxAgeMs = MAX_CACHED_SNAPSHOT_AGE_MS, now = Date.now() } = {}) {
  const key = repoIdentityKey(ctx);
  if (!key) return null;
  const entry = safeStorageGet(`${SNAPSHOT_CACHE_PREFIX}${key}`, null);
  if (!entry || typeof entry !== "object") return null;
  const cachedAt = entry.cachedAt;
  const hasValidCachedAt =
    typeof cachedAt === "number" && Number.isFinite(cachedAt) && cachedAt > 0;
  const stale = !hasValidCachedAt || (maxAgeMs > 0 && now - cachedAt > maxAgeMs);
  if (stale) {
    // Drop expired / legacy entries instead of leaving them frozen in storage.
    removeCachedSnapshotByKey(key);
    return null;
  }
  // Support both wrapped { v, cachedAt, snapshot } and legacy direct snapshot shapes.
  const snapshot = entry.snapshot && typeof entry.snapshot === "object" ? entry.snapshot : entry;
  if (!isValidCachedSnapshot(snapshot)) return null;
  return { snapshot, cachedAt };
}

export function saveCachedSnapshot(ctx, snapshot) {
  const key = repoIdentityKey(ctx);
  if (!key || !isValidCachedSnapshot(snapshot)) return;
  try {
    const issues = snapshot?.bd?.issues;
    const closedCount = Array.isArray(issues)
      ? issues.reduce((count, issue) => count + (issue?.status === "closed" ? 1 : 0), 0)
      : 0;
    const tasks = snapshot?.tasks;
    const shouldSlim =
      (Array.isArray(issues) && (issues.length > 120 || closedCount > 20)) ||
      (Array.isArray(tasks) && tasks.length > 30);
    const cachedAt = Date.now();
    const slimOpts = { maxEvents: MAX_CACHED_EVENTS, maxClosed: MAX_CACHED_TERMINAL_TASKS };
    let payload = {
      v: 1,
      cachedAt,
      snapshot: shouldSlim ? slimSnapshotForCache(snapshot, slimOpts) : slimSnapshotForCache(snapshot),
    };
    let serialized = JSON.stringify(payload);
    if (serialized.length > MAX_CACHED_SNAPSHOT_CHARS) {
      if (shouldSlim) {
        // Even the slimmed payload does not fit: never leave a stale entry behind.
        removeCachedSnapshotByKey(key);
        return;
      }
      payload = {
        v: 1,
        cachedAt,
        snapshot: slimSnapshotForCache(snapshot, slimOpts),
      };
      serialized = JSON.stringify(payload);
      if (serialized.length > MAX_CACHED_SNAPSHOT_CHARS) {
        removeCachedSnapshotByKey(key);
        return;
      }
    }

    const rawIdx = safeStorageGet(SNAPSHOT_CACHE_INDEX_KEY, []);
    const index = Array.isArray(rawIdx) ? rawIdx.filter((k) => typeof k === "string" && k !== key) : [];
    index.unshift(key);
    while (index.length > MAX_CACHED_REPOS) {
      const evicted = index.pop();
      if (evicted) {
        try {
          localStorage.removeItem(`${SNAPSHOT_CACHE_PREFIX}${evicted}`);
        } catch {
          // Ignore storage eviction failures.
        }
      }
    }

    const cacheKey = `${SNAPSHOT_CACHE_PREFIX}${key}`;
    try {
      localStorage.setItem(cacheKey, serialized);
    } catch {
      // Evict oldest cached snapshots and retry once on quota pressure.
      while (index.length > 1) {
        const oldest = index.pop();
        if (oldest) {
          try {
            localStorage.removeItem(`${SNAPSHOT_CACHE_PREFIX}${oldest}`);
          } catch {
            // Ignore storage eviction failures.
          }
        }
        try {
          localStorage.setItem(cacheKey, serialized);
          safeStorageSet(SNAPSHOT_CACHE_INDEX_KEY, index);
          return;
        } catch {
          // Keep evicting.
        }
      }
      // Give up on caching this snapshot, but clear any older value for this key so
      // the panel does not keep rendering a frozen board from a previous session.
      removeCachedSnapshotByKey(key);
      return;
    }
    safeStorageSet(SNAPSHOT_CACHE_INDEX_KEY, index);
  } catch {
    // Ignore storage failures during headless check or restricted contexts.
  }
}

function parentDir(dir) {
  const clean = dir.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return idx === 0 ? "/" : "";
  return clean.slice(0, idx);
}

function normalizePath(p, machine = "") {
  if (!p) return "";
  if (!machine && p.startsWith("~/")) return `${home()}${p.slice(1)}`;
  return p.replace(/\/+$/, "") || "/";
}

export function projectsConfigPath() {
  return `${normalizePath(home())}/.config/roscaelifer/projects.json`;
}

function projectBasename(project) {
  const base = project?.repo || project?.bdDir || project?.db || project?.config || project?.formulasDir || "";
  const parts = String(base).replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || "Project";
}

function projectIdBase(name) {
  const id = String(name || "project")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return id || "project";
}

function normalizeProject(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const fields = {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `project-${index + 1}`,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : projectBasename(raw),
    repo: typeof raw.repo === "string" ? raw.repo.trim() : "",
    machine: normalizeMachine(raw.machine),
    db: typeof raw.db === "string" ? raw.db.trim() : "",
    bdDir: typeof raw.bdDir === "string" ? raw.bdDir.trim() : "",
    config: typeof raw.config === "string" ? raw.config.trim() : "",
    formulasDir: typeof raw.formulasDir === "string" ? raw.formulasDir.trim() : "",
    bin: typeof raw.bin === "string" ? raw.bin.trim() : "",
    env: typeof raw.env === "string" ? raw.env.trim() : "",
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
  if (!fields.repo && !fields.db && !fields.bdDir && !fields.config && !fields.formulasDir) return null;
  return fields;
}

function projectFromLegacyContext(ctx, index = 0) {
  const normalized = normalizeProject({
    ...ctx,
    name: ctx?.name || ctx?.label || projectBasename(ctx),
    id: ctx?.id || projectIdBase(ctx?.name || ctx?.label || projectBasename(ctx)),
  }, index);
  return normalized;
}

function migrateLegacyProjects() {
  const history = loadRepoHistory();
  const active = loadActiveRepo();
  const entries = [];
  if (active) entries.push(active);
  entries.push(...history);
  const projects = [];
  const usedIds = new Set();
  for (const entry of entries) {
    const project = projectFromLegacyContext(entry, projects.length);
    if (!project) continue;
    const baseId = projectIdBase(project.name);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`;
    project.id = id;
    usedIds.add(id);
    if (projects.some((item) => repoIdentityKey(item) === repoIdentityKey(project))) continue;
    projects.push(project);
  }
  const activeProject = active
    ? projects.find((project) => repoIdentityKey(project) === repoIdentityKey(active))?.id || ""
    : "";
  const pinnedProjects = activeProject ? [activeProject] : [];
  return {
    version: PROJECTS_CONFIG_VERSION,
    activeProject,
    panelMode: PANEL_MODE_SINGLE,
    pinnedProjects,
    projects,
  };
}

function emptyProjectsConfig() {
  return {
    version: PROJECTS_CONFIG_VERSION,
    activeProject: "",
    panelMode: PANEL_MODE_SINGLE,
    pinnedProjects: [],
    projects: [],
  };
}

export function normalizePanelMode(value) {
  return value === PANEL_MODE_MULTI ? PANEL_MODE_MULTI : PANEL_MODE_SINGLE;
}

/**
 * Deterministic accent color for a project id, so a project keeps the same
 * color no matter which other projects are pinned into the panel.
 */
export function projectColorFor(projectId) {
  const id = String(projectId ?? "");
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) % 1000003;
  }
  return PROJECT_COLORS[hash % PROJECT_COLORS.length];
}

/**
 * Drops duplicates, blanks and ids that do not resolve to a saved project.
 * Pinning an unknown id would otherwise render a phantom panel entry.
 */
export function normalizePinnedProjects(rawPinned, projects = []) {
  const allowed = new Set(
    (Array.isArray(projects) ? projects : []).map((project) => project?.id).filter(Boolean),
  );
  const seen = new Set();
  const out = [];
  for (const value of Array.isArray(rawPinned) ? rawPinned : []) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    if (allowed.size > 0 && !allowed.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Normalizes a whole projects.json payload. `panelMode` / `pinnedProjects` are
 * optional and default to the legacy single-project behavior.
 */
export function normalizeProjectsConfig(raw) {
  const projects = Array.isArray(raw?.projects)
    ? raw.projects.map(normalizeProject).filter(Boolean)
    : [];
  const activeProject =
    typeof raw?.activeProject === "string" && projects.some((project) => project.id === raw.activeProject)
      ? raw.activeProject
      : "";
  return {
    version: PROJECTS_CONFIG_VERSION,
    activeProject,
    panelMode: normalizePanelMode(raw?.panelMode),
    pinnedProjects: normalizePinnedProjects(raw?.pinnedProjects, projects),
    projects,
  };
}

export async function loadGlobalProjectsConfig() {
  let raw;
  try {
    raw = await readTextFile(projectsConfigPath());
  } catch {
    raw = null;
  }
  if (raw === null || raw === undefined) {
    const migrated = migrateLegacyProjects();
    const active = migrated.projects.find((project) => project.id === migrated.activeProject);
    if (active) saveActiveProjectMirror(active);
    else clearActiveProjectMirror();
    return migrated;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.version !== PROJECTS_CONFIG_VERSION || !Array.isArray(parsed.projects)) {
      clearActiveProjectMirror();
      return emptyProjectsConfig();
    }
    const config = normalizeProjectsConfig(parsed);
    const active = config.projects.find((project) => project.id === config.activeProject);
    if (active) saveActiveProjectMirror(active);
    else clearActiveProjectMirror();
    return config;
  } catch {
    clearActiveProjectMirror();
    return emptyProjectsConfig();
  }
}

export async function saveGlobalProjectsConfig(config) {
  const normalized = normalizeProjectsConfig(config);
  if (checking()) return normalized;
  const jsonText = JSON.stringify(normalized, null, 2);
  const script = 'mkdir -p "$(dirname "$1")" && tmp=$(mktemp "${1}.tmp.XXXXXX") && printf \'%s\\n\' "$2" > "$tmp" && mv -f "$tmp" "$1"';
  const result = await exec("sh", ["-c", script, "roscaelifer-save-projects", projectsConfigPath(), jsonText]);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Unable to save projects.json").trim());
  return normalized;
}

/**
 * Persists the multi-project panel selection. Only the fields passed in the
 * patch are replaced; the rest of the config (including projects) is kept.
 */
export async function setPanelProjectsConfig(patch = {}) {
  const config = await loadGlobalProjectsConfig();
  const normalized = normalizeProjectsConfig({
    ...config,
    activeProject: patch.activeProject !== undefined ? patch.activeProject : config.activeProject,
    panelMode: patch.panelMode !== undefined ? patch.panelMode : config.panelMode,
    pinnedProjects: patch.pinnedProjects !== undefined ? patch.pinnedProjects : config.pinnedProjects,
  });
  if (checking()) return normalized;
  return saveGlobalProjectsConfig(normalized);
}

/**
 * Resolves which projects the panel should render.
 *
 * Precedence: block-level `props.projects` override > `pinnedProjects` in
 * multi mode > `activeProject` in single mode. Returns context objects built
 * exactly like `resolveContext` builds the single-project context.
 */
export function resolveWorkspaceProjects(config, rawProps = {}) {
  const normalized = normalizeProjectsConfig(config || {});
  const byId = new Map(normalized.projects.map((project) => [project.id, project]));
  let mode = normalized.panelMode;
  let selected = [];

  const propsProjects = Array.isArray(rawProps?.projects) ? rawProps.projects : null;
  if (propsProjects && propsProjects.length > 0) {
    selected = propsProjects.map(normalizeProject).filter(Boolean);
    if (selected.length > 0) mode = selected.length > 1 ? PANEL_MODE_MULTI : PANEL_MODE_SINGLE;
  }

  if (selected.length === 0) {
    if (mode === PANEL_MODE_MULTI) {
      selected = normalized.pinnedProjects.map((id) => byId.get(id)).filter(Boolean);
      if (selected.length === 0) {
        const active = byId.get(normalized.activeProject);
        selected = active ? [active] : normalized.projects[0] ? [normalized.projects[0]] : [];
      }
    } else {
      selected = [byId.get(normalized.activeProject)].filter(Boolean);
    }
  }

  const contexts = selected
    .map((project) =>
      buildContextFromProps(rawProps, {
        ...project,
        projectId: project.id,
        source: "project",
      }),
    )
    .filter(Boolean);

  return {
    mode: contexts.length > 1 ? PANEL_MODE_MULTI : PANEL_MODE_SINGLE,
    projects: contexts,
    activeProject: normalized.activeProject,
    pinnedProjects: normalized.pinnedProjects,
    config: normalized,
  };
}

export function saveActiveProjectMirror(project) {
  if (!project) {
    safeStorageSet(ACTIVE_PROJECT_KEY, null);
    return;
  }
  safeStorageSet(ACTIVE_PROJECT_KEY, { ...project, projectId: project.id });
}

export function loadActiveProjectMirror() {
  const mirror = safeStorageGet(ACTIVE_PROJECT_KEY, null);
  return mirror && typeof mirror === "object" ? mirror : null;
}

export function clearActiveProjectMirror() {
  safeStorageSet(ACTIVE_PROJECT_KEY, null);
}

export async function upsertGlobalProject(projectInput, editingProjectId = null) {
  const config = await loadGlobalProjectsConfig();
  const project = normalizeProject({ ...projectInput, id: editingProjectId || projectInput?.id || "project" });
  if (!project) throw new Error("Project Name is required, and at least one project path is required.");
  const existingIndex = editingProjectId ? config.projects.findIndex((item) => item.id === editingProjectId) : -1;
  if (existingIndex >= 0) {
    project.id = editingProjectId;
    config.projects[existingIndex] = project;
  } else {
    const usedIds = new Set(config.projects.map((item) => item.id));
    const baseId = projectIdBase(project.name);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`;
    project.id = id;
    config.projects.unshift(project);
  }
  config.activeProject = project.id;
  const saved = await saveGlobalProjectsConfig(config);
  saveActiveProjectMirror(project);
  return { config: saved, project };
}

export async function deleteGlobalProject(projectId) {
  const config = await loadGlobalProjectsConfig();
  const removed = config.projects.find((project) => project.id === projectId) || null;
  const wasActive = config.activeProject === projectId;
  config.projects = config.projects.filter((project) => project.id !== projectId);
  if (wasActive) config.activeProject = "";
  const saved = await saveGlobalProjectsConfig(config);
  if (saved.activeProject) {
    saveActiveProjectMirror(saved.projects.find((project) => project.id === saved.activeProject));
  } else {
    clearActiveProjectMirror();
  }
  return { config: saved, removed, wasActive };
}

export async function detectCurrentWorkspaceProject({ focusedInfo = focused(), spaceList = spaces(), paneList = panes() } = {}) {
  const activeSpace = (spaceList || []).find((space) => space.active);
  const candidates = [];
  if (focusedInfo?.cwd) candidates.push({ cwd: focusedInfo.cwd, machine: normalizeMachine(activeSpace?.machine) });
  if (activeSpace?.folder) candidates.push({ cwd: activeSpace.folder, machine: normalizeMachine(activeSpace.machine) });
  const tabToMachine = new Map();
  for (const space of spaceList || []) {
    const tabs = Array.isArray(space?.tabs) ? space.tabs : space?.tab ? [space.tab] : [];
    for (const tab of tabs) {
      const id = typeof tab === "object" ? tab?.id || tab?.tab : tab;
      if (id !== undefined && id !== null) tabToMachine.set(String(id), normalizeMachine(space.machine));
    }
  }
  for (const pane of paneList || []) {
    if (pane?.cwd) candidates.push({ cwd: pane.cwd, machine: normalizeMachine(pane.machine) || tabToMachine.get(String(pane.tab)) || "" });
  }
  const seen = new Set();
  for (const candidate of candidates) {
    const clean = normalizePath(candidate.cwd, candidate.machine);
    const key = `${candidate.machine}|${clean}`;
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    const found = await detectRepoFromPath(clean, candidate.machine);
    if (found) return found;
  }
  return null;
}

export async function pathExists(p) {
  try {
    return await fs.exists(p);
  } catch {
    return false;
  }
}

async function probeBeadsDirArtifacts(beadsDir) {
  if (!beadsDir) return false;
  const clean = String(beadsDir).replace(/\/+$/, "");
  if (!clean) return false;
  for (const name of BEADS_ARTIFACTS) {
    if (await pathExists(`${clean}/${name}`)) return true;
  }
  return false;
}

async function probeBeadsArtifacts(dir) {
  return probeBeadsDirArtifacts(`${dir}/.beads`);
}

export async function hasLiveBeadsDir(ctx) {
  const bdDir = typeof ctx?.bdDir === "string" ? ctx.bdDir.trim() : "";
  if (!bdDir) return false;
  if (normalizeMachine(ctx?.machine)) return true;
  return probeBeadsDirArtifacts(bdDir);
}

/**
 * @typedef {Object} RepoProbe
 * @property {string} clean
 * @property {boolean} hasRosc
 * @property {boolean} hasDb
 * @property {boolean} hasBeads
 * @property {boolean} hasToml
 * @property {boolean} hasFormulas
 * @property {string} source
 * @property {boolean} [hasRoscFormulas]
 * @property {string} [stateDb]
 * @property {string} [tomlFormulasDir]
 * @property {string} [tomlDb]
 * @property {string} [home]
 */

function parseRemoteProbe(stdout) {
  // Legacy scripts emitted only the first seven lines; missing extension lines
  // simply fall back to empty values.
  const lines = String(stdout || "").trim().split(/\r?\n/);
  if (lines.length < 7) return null;
  return {
    clean: lines[0],
    hasRosc: lines[1] === "1",
    hasDb: lines[2] === "1",
    hasBeads: lines[3] === "1",
    hasToml: lines[4] === "1",
    hasFormulas: lines[5] === "1",
    source: lines[6] || "detected",
    hasRoscFormulas: lines[7] === "1",
    stateDb: lines[8] || "",
    tomlFormulasDir: lines[9] || "",
    home: lines[10] || "",
    // 12th line: the top-level `db` of roscaelifer.toml (added after the
    // formulas_dir/home lines, so older scripts simply leave it empty).
    tomlDb: lines[11] || "",
  };
}

/**
 * @param {string} machine
 * @param {string} [homeHint]
 * @returns {Promise<{ processes: import("./detect.js").RunningRunner[], userHome: string }>}
 */
async function readRunningProcessesWithHome(machine, homeHint = "") {
  const owner = normalizeMachine(machine);
  try {
    if (owner && !homeHint) {
      // Resolve the remote HOME in the same shell as `ps`: exec() passes argv
      // verbatim, so a single -c command is needed to expand $HOME remotely.
      const res = await exec(
        "sh",
        ["-c", 'printf "%s\\n" "$HOME"; ps -eo pid=,args='],
        { on: owner, timeout: 3000 },
      );
      if (res && res.code === 0) {
        const text = String(res.stdout || "");
        const nl = text.indexOf("\n");
        const homeLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
        const psStdout = nl >= 0 ? text.slice(nl + 1) : "";
        const userHome = normalizePath(homeLine, owner);
        return { processes: parseRunningRoscaeliferProcesses(psStdout, userHome), userHome };
      }
      return { processes: [], userHome: "" };
    }
    const res = await exec("ps", ["-eo", "pid=,args="], {
      ...(owner ? { on: owner } : {}),
      timeout: 3000,
    });
    if (res && res.code === 0) {
      const userHome = owner ? normalizePath(homeHint, owner) : normalizePath(home());
      return { processes: parseRunningRoscaeliferProcesses(res.stdout, userHome), userHome };
    }
  } catch {
    // Runner probing is best effort: never block repo detection on `ps`.
  }
  return { processes: [], userHome: owner ? normalizePath(homeHint, owner) : "" };
}

/**
 * @param {string} machine
 * @param {string} [homeHint]
 * @returns {Promise<import("./detect.js").RunningRunner[]>}
 */
async function readRunningProcesses(machine, homeHint = "") {
  return (await readRunningProcessesWithHome(machine, homeHint)).processes;
}

/**
 * @param {string} repoDir
 * @param {string} stateBaseDir
 * @returns {Promise<string>}
 */
async function findStateDb(repoDir, stateBaseDir) {
  const candidates = stateDbCandidates(repoDir, stateBaseDir);
  if (!candidates.length) return "";
  const checked = await Promise.all(candidates.map(async (candidate) => ({
    candidate,
    db: await pathExists(candidate),
    runner: await pathExists(`${candidate}.runner.json`),
  })));
  const withRunner = checked.find((entry) => entry.db && entry.runner);
  return withRunner?.candidate || checked.find((entry) => entry.db)?.candidate || "";
}

/**
 * @param {RepoProbe} probe
 * @param {string} [machine]
 * @param {{ processes?: import("./detect.js").RunningRunner[], userHome?: string, tomlBd?: import("./detect.js").TomlBdSection, tomlDb?: string }} [options]
 */
function buildDetectedRepo(probe, machine = "", options = {}) {
  if (!probe) return null;
  const { clean: repo, hasRosc, hasDb, hasBeads, hasToml, hasFormulas, hasRoscFormulas, stateDb, source } = probe;
  const userHome = options.userHome || "";
  const tomlBd = options.tomlBd || { dir: "", formulasDir: probe.tomlFormulasDir || "" };
  const tomlDb = options.tomlDb !== undefined ? options.tomlDb : probe.tomlDb || "";
  const processes = options.processes || [];
  const flags = { repo, hasRosc, hasDb, hasBeads, hasToml, hasFormulas, hasRoscFormulas, userHome, tomlBd, tomlDb };
  const basePaths = selectDetectedPaths(flags);
  const activeRunner = matchActiveRunner(processes, {
    repo,
    bdDir: basePaths.bdDir,
    config: basePaths.config,
    formulasDir: basePaths.formulasDir,
    userHome,
    excludeWip: true,
  });
  if (!hasRosc && !hasDb && !hasBeads && !hasToml && !hasRoscFormulas && !stateDb && !activeRunner) {
    return null;
  }
  const paths = selectDetectedPaths({ ...flags, stateDb, activeRunner });
  return {
    repo,
    db: paths.db,
    bdDir: paths.bdDir,
    config: paths.config,
    formulasDir: paths.formulasDir,
    env: paths.env,
    machine: normalizeMachine(machine),
    hasBeads,
    label: repo.split("/").filter(Boolean).pop() || repo,
    source: source || "detected",
  };
}

/**
 * @param {string} dir
 * @param {{ processes?: import("./detect.js").RunningRunner[], userHome?: string }} [options]
 */
async function probeLocalRepoRoot(dir, options = {}) {
  const clean = normalizePath(dir, "");
  if (!clean) return null;
  const userHome = options.userHome || normalizePath(home());
  if (clean === "/" || clean === userHome) return null;
  const [hasRosc, hasDb, hasBeads, hasToml, hasFormulas, hasRoscFormulas] = await Promise.all([
    pathExists(`${clean}/.roscaelifer`),
    pathExists(`${clean}/.roscaelifer/roscaelifer.db`),
    probeBeadsArtifacts(clean),
    pathExists(`${clean}/roscaelifer.toml`),
    pathExists(`${clean}/formulas`),
    pathExists(`${clean}/.roscaelifer/formulas`),
  ]);
  let tomlText = "";
  if (hasToml) {
    try {
      tomlText = (await readTextFile(`${clean}/roscaelifer.toml`)) || "";
    } catch {
      // Keep filesystem-only detection when TOML cannot be read.
    }
  }
  const stateDb = await findStateDb(clean, `${userHome}/.local/state/roscaelifer`);
  const processes = options.processes || (await readRunningProcesses("", userHome));
  return buildDetectedRepo(
    { clean, hasRosc, hasDb, hasBeads, hasToml, hasFormulas, hasRoscFormulas, stateDb, source: "detected" },
    "",
    { processes, userHome, tomlBd: parseTomlBdSection(tomlText), tomlDb: parseTomlTopLevelDb(tomlText) },
  );
}

const REMOTE_DETECT_SCRIPT = `
start=$1
case "$start" in
  "~") start="$HOME" ;;
  "~"/*) start="$HOME/\${start#"~/"}" ;;
esac
start=\${start%/}
[ -z "$start" ] && start="/"
home_clean=\${HOME%/}
state_base=\${XDG_STATE_HOME:-$HOME/.local/state}/roscaelifer

probe_dir() {
  d=$1
  src=$2
  [ -z "$d" ] && return 1
  if [ "$d" = "/" ] || { [ -n "$home_clean" ] && [ "$d" = "$home_clean" ]; }; then
    return 1
  fi
  has_rosc=0; [ -e "$d/.roscaelifer" ] && has_rosc=1
  has_db=0; [ -e "$d/.roscaelifer/roscaelifer.db" ] && has_db=1
  has_beads=0
  for marker in ${BEADS_ARTIFACTS.map((name) => `"$d/.beads/${name}"`).join(" ")}; do
    if [ -e "$marker" ]; then has_beads=1; break; fi
  done
  has_toml=0; [ -e "$d/roscaelifer.toml" ] && has_toml=1
  has_formulas=0; [ -e "$d/formulas" ] && has_formulas=1
  has_rosc_formulas=0; [ -e "$d/.roscaelifer/formulas" ] && has_rosc_formulas=1
  state_db=""
  base=\${d##*/}
  lower=$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')
  slug=$(printf '%s' "$lower" | tr -cs 'a-z0-9' '-' | sed 's/^-*//; s/-*$//')
  for cand in "$state_base/$lower.db" "$state_base/$base.db" "$state_base/$slug.db"; do
    if [ -e "$cand" ]; then
      if [ -e "$cand.runner.json" ]; then state_db="$cand"; break; fi
      [ -z "$state_db" ] && state_db="$cand"
    fi
  done
  toml_formulas_dir=""
  toml_db=""
  if [ "$has_toml" = "1" ]; then
    toml_db=$(awk '
      /^[[:space:]]*#/ { next }
      substr($0, 1, 1) == "[" { exit }
      /^[[:space:]]*db[[:space:]]*=/ {
        sub(/^[^=]*=[[:space:]]*/, "")
        sub(/[[:space:]]+#.*$/, "")
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", $0)
        if (length($0) >= 2) {
          first=substr($0, 1, 1)
          last=substr($0, length($0), 1)
          if ((first == sprintf("%c", 34) || first == sprintf("%c", 39)) && first == last) {
            $0=substr($0, 2, length($0) - 2)
          }
        }
        print
        exit
      }
    ' "$d/roscaelifer.toml" 2>/dev/null)
    toml_formulas_dir=$(awk '
      /^[[:space:]]*#/ { next }
      substr($0, 1, 1) == "[" {
        header=$0
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", header)
        in_bd=(header == "[bd]")
        next
      }
      in_bd && /^[[:space:]]*formulas_dir[[:space:]]*=/ {
        sub(/^[^=]*=[[:space:]]*/, "")
        sub(/[[:space:]]+#.*$/, "")
        gsub(/^[[:space:]]+|[[:space:]]+$/, "")
        if (length($0) >= 2) {
          first=substr($0, 1, 1)
          last=substr($0, length($0), 1)
          if ((first == sprintf("%c", 34) || first == sprintf("%c", 39)) && first == last) {
            $0=substr($0, 2, length($0) - 2)
          }
        }
        print
        exit
      }
    ' "$d/roscaelifer.toml" 2>/dev/null)
  fi
  if [ "$has_rosc" = "1" ] || [ "$has_db" = "1" ] || [ "$has_beads" = "1" ] || [ "$has_toml" = "1" ] || [ "$has_rosc_formulas" = "1" ] || [ -n "$state_db" ]; then
    printf '%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n' "$d" "$has_rosc" "$has_db" "$has_beads" "$has_toml" "$has_formulas" "$src" "$has_rosc_formulas" "$state_db" "$toml_formulas_dir" "$home_clean" "$toml_db"
    return 0
  fi
  return 1
}

cur=$start
i=0
while [ "$i" -lt 12 ] && [ -n "$cur" ]; do
  if [ "$cur" = "/" ] || { [ -n "$home_clean" ] && [ "$cur" = "$home_clean" ]; }; then
    break
  fi
  if probe_dir "$cur" "detected"; then
    exit 0
  fi
  next=\${cur%/*}
  [ -z "$next" ] && next="/"
  if [ "$next" = "$cur" ]; then
    break
  fi
  cur=$next
  i=$((i + 1))
done

if [ -d "$start" ] && command -v git >/dev/null 2>&1; then
  common=$(cd "$start" 2>/dev/null && git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
  case "$common" in
    */.git)
      main_repo=\${common%/.git}
      if [ -n "$main_repo" ] && probe_dir "$main_repo" "git-common-dir"; then
        exit 0
      fi
      ;;
  esac
fi
exit 1
`;

export async function detectRepoFromPath(startPath, machine = "") {
  const owner = normalizeMachine(machine);
  let cur = normalizePath(startPath, owner);
  if (!cur) return null;

  if (owner) {
    try {
      const res = await exec("sh", ["-c", REMOTE_DETECT_SCRIPT, "roscaelifer-detect", cur], {
        on: owner,
        timeout: 6000,
      });
      if (res.code !== 0) return null;
      const probe = parseRemoteProbe(res.stdout);
      if (!probe) return null;
      const userHome = normalizePath(probe.home || "", owner);
      const processes = await readRunningProcesses(owner, userHome);
      return buildDetectedRepo(probe, owner, { processes, userHome });
    } catch {
      return null;
    }
  }

  const userHome = normalizePath(home());
  const processes = await readRunningProcesses("", userHome);
  for (let i = 0; i < 12 && cur; i++) {
    if (cur === "/" || cur === userHome) break;
    const found = await probeLocalRepoRoot(cur, { processes, userHome });
    if (found) return found;
    const next = parentDir(cur);
    if (!next || next === cur) break;
    cur = next;
  }

  // Linked git worktrees store .beads / .roscaelifer in the main checkout.
  try {
    const res = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: normalizePath(startPath, ""),
      timeout: 3000,
    });
    if (res.code === 0) {
      const common = res.stdout.trim();
      const mainRepo = common.endsWith("/.git") ? common.slice(0, -5) : "";
      if (mainRepo) {
        const found = await probeLocalRepoRoot(mainRepo, { processes, userHome });
        if (found) {
          found.source = "git-common-dir";
          return found;
        }
      }
    }
  } catch {
    // Ignore git detection errors.
  }
  return null;
}

/**
 * Detect a live `roscaelifer run` that uses a different DB than the current ctx.
 * @param {*} ctx
 * @returns {Promise<{pid: number, db: string, formulasDir: string, config: string, bdDir: string, env: string} | null>}
 */
export async function detectActiveRunnerMismatch(ctx) {
  if (!ctx || checking()) return null;
  const machine = normalizeMachine(ctx.machine);
  const repo = normalizePath(ctx.repo || "", machine);
  const bdDir = normalizePath(ctx.bdDir || (repo ? `${repo}/.beads` : ""), machine);
  const config = normalizePath(ctx.config || "", machine);
  const formulasDir = normalizePath(ctx.formulasDir || "", machine);
  if (!repo && !bdDir && !config) return null;

  const { processes, userHome } = await readRunningProcessesWithHome(machine);
  const activeRunner = matchActiveRunner(processes, {
    repo,
    bdDir,
    config,
    formulasDir,
    userHome,
    excludeWip: true,
  });
  if (!activeRunner?.db) return null;
  const currentDb = normalizePath(ctx.db || "", machine);
  if (!currentDb || normalizePath(activeRunner.db, machine) === currentDb) return null;
  return {
    pid: activeRunner.pid,
    db: activeRunner.db,
    formulasDir: activeRunner.formulasDir,
    config: activeRunner.config,
    bdDir: activeRunner.bdDir,
    env: activeRunner.env,
  };
}

export function buildContextFromProps(rawProps, overrideCtx = null) {
  const src = overrideCtx || rawProps || {};
  const machine = normalizeMachine(src.machine ?? rawProps?.machine);
  const repo = normalizePath(src.repo || "", machine);
  const db = src.db ? normalizePath(src.db, machine) : repo ? `${repo}/.roscaelifer/roscaelifer.db` : "";
  const bdDir = src.bdDir ? normalizePath(src.bdDir, machine) : repo ? `${repo}/.beads` : "";
  const config = src.config ? normalizePath(src.config, machine) : repo ? `${repo}/roscaelifer.toml` : "";
  // An explicit formulasDir is normalized like the other paths (legacy projects may
  // point at .roscaelifer/formulas or a custom TOML path); only fill the default when absent.
  const formulasDir = src.formulasDir ? normalizePath(src.formulasDir, machine) : repo ? `${repo}/formulas` : "";
  if (!repo && !db && !bdDir && !config && !formulasDir) return null;
  const ctx = {
    repo,
    db,
    bdDir,
    config,
    formulasDir,
    machine,
    bin: src.bin ?? rawProps?.bin ?? "",
    env: src.env ?? rawProps?.env ?? "",
    name: src.name || "",
    projectId: src.projectId || src.id || "",
    label: src.label || "",
    source: src.source || (overrideCtx ? "override" : "props"),
  };
  ctx.label = repoLabel(ctx);
  return ctx;
}

export async function resolveContext(rawProps, { focusedInfo, spaceList, paneList, sharedOverride } = {}) {
  const isAutoDetectSignal = Boolean(sharedOverride && sharedOverride.__autoDetect);

  // projects.json is the authoritative source: an explicit activeProject wins over any
  // stale shared.json override left behind by a previous session.
  const projectsConfig = await loadGlobalProjectsConfig();
  const activeProject = projectsConfig.projects.find((project) => project.id === projectsConfig.activeProject);
  if (activeProject) {
    saveActiveProjectMirror(activeProject);
    return buildContextFromProps(rawProps, { ...activeProject, source: "project", projectId: activeProject.id });
  }

  if (!isAutoDetectSignal) {
    const fromOverride = buildContextFromProps(rawProps, sharedOverride);
    if (fromOverride) return fromOverride;
  }

  const fromProps = buildContextFromProps(rawProps, null);
  if (fromProps) return fromProps;

  const detected = await detectCurrentWorkspaceProject({ focusedInfo, spaceList, paneList });
  if (detected) {
    if (rawProps?.bin) detected.bin = rawProps.bin;
    if (rawProps?.env) detected.env = rawProps.env;
    detected.name = repoLabel(detected);
    return detected;
  }
  return null;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function shellPart(value) {
  const text = String(value);
  if (text.startsWith("$HOME/")) {
    const suffix = text.slice("$HOME".length).replace(/["\\$`]/g, "\\$&");
    return `"$HOME${suffix}"`;
  }
  if (text === "~" || text.startsWith("~/")) {
    const suffix = text.slice(1).replace(/["\\$`]/g, "\\$&");
    return `"$HOME${suffix}"`;
  }
  return shellQuote(text);
}

const BINARY_CACHE = new Map();
const BINARY_INFLIGHT = new Map();

const REMOTE_BINARY_PROBE_SCRIPT = `
for cand in "$@"; do
  resolved=$cand
  case "$resolved" in
    "\\$HOME/"*) resolved="$HOME/\${resolved#\\$HOME/}" ;;
    "~/") resolved="$HOME/" ;;
    "~/"*) resolved="$HOME/\${resolved#~/}" ;;
  esac
  if out=$("$resolved" snapshot --help 2>&1); then
    printf '__ROSCAELIFER_BIN__=%s\\n%s\\n' "$cand" "$out"
    exit 0
  fi
done
exit 1
`;

function detectSnapshotFlags(stdout, stderr) {
  const text = `${stdout || ""}\n${stderr || ""}`;
  return {
    supportsCompact: /(?:^|[\s\[,|])--?compact(?:[\s\]=,|]|$)/m.test(text),
    supportsBrief: /(?:^|[\s\[,|])--?brief(?:[\s\]=,|]|$)/m.test(text),
    supportsIncludeEphemeral: /(?:^|[\s\[,|])--?include-ephemeral(?:[\s\]=,|]|$)/m.test(text),
    supportsAllClosed: /(?:^|[\s\[,|])--?all-closed(?:[\s\]=,|]|$)/m.test(text),
    supportsTerminalTasksLimit: /(?:^|[\s\[,|])--?terminal-tasks-limit(?:[\s\]=,|]|$)/m.test(text),
  };
}

function binaryCacheKey(ctx) {
  const machine = normalizeMachine(ctx?.machine);
  const rawBin = typeof ctx?.bin === "string" ? ctx.bin.trim() : "";
  const binHint = rawBin ? (machine ? rawBin : normalizePath(rawBin)) : "";
  return `${machine}|${binHint}`;
}

export function invalidateBinaryCache(ctx) {
  BINARY_CACHE.delete(binaryCacheKey(ctx));
}

function isCommandNotFoundFailure(errOrRes) {
  if (!errOrRes) return false;
  if (typeof errOrRes === "object" && "code" in errOrRes && errOrRes.code === 127) {
    return true;
  }
  const msg = String(
    errOrRes?.message || errOrRes?.stderr || errOrRes?.stdout || errOrRes || "",
  ).toLowerCase();
  return (
    msg.includes("enoent") ||
    msg.includes("command not found") ||
    msg.includes("no such file or directory") ||
    msg.includes("exited 127")
  );
}

async function probeBinary(ctx) {
  const machine = normalizeMachine(ctx?.machine);
  if (machine) {
    const candidates = [
      ctx?.bin,
      "roscaelifer",
      "$HOME/.local/bin/roscaelifer",
      "$HOME/go/bin/roscaelifer",
      "/opt/homebrew/bin/roscaelifer",
      "/usr/local/bin/roscaelifer",
    ].filter(Boolean);
    try {
      const res = await exec(
        "sh",
        ["-lc", REMOTE_BINARY_PROBE_SCRIPT, "roscaelifer-bin-probe", ...candidates],
        { on: machine, timeout: 6000 },
      );
      if (res.code === 0) {
        const text = String(res.stdout || "");
        const nl = text.indexOf("\n");
        const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
        const helpText = nl >= 0 ? text.slice(nl + 1) : "";
        if (firstLine.startsWith("__ROSCAELIFER_BIN__=")) {
          const bin = firstLine.slice("__ROSCAELIFER_BIN__=".length);
          const shellHomeRel = bin.startsWith("$HOME/") ? bin.slice("$HOME/".length) : "";
          return {
            cmd: bin,
            prefixArgs: [],
            shellHomeRel,
            label: bin,
            ...detectSnapshotFlags(helpText, res.stderr),
          };
        }
      }
    } catch {
      // Fall through to not found error.
    }
    throw new Error(`roscaelifer binary not found on machine ${machine}`);
  }

  const userHome = normalizePath(home());
  const candidates = [
    ctx?.bin ? normalizePath(ctx.bin) : "",
    "roscaelifer",
    `${userHome}/.local/bin/roscaelifer`,
    `${userHome}/go/bin/roscaelifer`,
    "/opt/homebrew/bin/roscaelifer",
    "/usr/local/bin/roscaelifer",
  ];

  for (const bin of candidates) {
    if (!bin) continue;
    try {
      // Probe with the snapshot subcommand so legacy roscaelifer builds that
      // lack it are not selected, and inspect --help for --compact / --brief.
      const res = await exec(bin, ["snapshot", "--help"], { timeout: 4000 });
      if (res.code === 0) {
        return {
          cmd: bin,
          prefixArgs: [],
          label: bin,
          ...detectSnapshotFlags(res.stdout, res.stderr),
        };
      }
    } catch {
      // Try next candidate.
    }
  }

  if (ctx?.repo && (await pathExists(`${ctx.repo}/cmd/roscaelifer/main.go`))) {
    try {
      const goCheck = await exec("go", ["version"], { timeout: 3000 });
      if (goCheck.code === 0) {
        let flags = { supportsCompact: false, supportsBrief: false };
        try {
          const helpRes = await exec("go", ["run", "./cmd/roscaelifer", "snapshot", "--help"], {
            cwd: ctx.repo,
            timeout: 8000,
          });
          if (helpRes.code === 0) {
            flags = detectSnapshotFlags(helpRes.stdout, helpRes.stderr);
          }
        } catch {
          // Keep default false flags if help probe fails.
        }
        return {
          cmd: "go",
          prefixArgs: ["run", "./cmd/roscaelifer"],
          label: "go run ./cmd/roscaelifer",
          isGoFallback: true,
          repo: ctx.repo,
          ...flags,
        };
      }
    } catch {
      // No go fallback available.
    }
  }

  throw new Error(
    "roscaelifer binary not found in props().bin, PATH, ~/.local/bin/roscaelifer, or ~/go/bin/roscaelifer",
  );
}

export async function resolveBinary(ctx, { force = false } = {}) {
  const key = binaryCacheKey(ctx);
  if (!force && BINARY_CACHE.has(key)) {
    const cached = BINARY_CACHE.get(key);
    if (!cached.isGoFallback || cached.repo === (ctx?.repo || "")) {
      return cached;
    }
  }

  if (!force && BINARY_INFLIGHT.has(key)) {
    return BINARY_INFLIGHT.get(key);
  }

  const promise = probeBinary(ctx)
    .then((runner) => {
      BINARY_CACHE.set(key, runner);
      return runner;
    })
    .finally(() => {
      if (BINARY_INFLIGHT.get(key) === promise) {
        BINARY_INFLIGHT.delete(key);
      }
    });

  BINARY_INFLIGHT.set(key, promise);
  return promise;
}

export async function execRoscaelifer(ctx, runner, args, opts = {}) {
  const resolved = runner || (await resolveBinary(ctx));
  const fullArgs = [...(resolved.prefixArgs || []), ...args];
  const cwd = ctx?.repo || undefined;
  const timeout = opts.timeout ?? 30000;
  const machine = normalizeMachine(ctx?.machine);
  try {
    let res;
    if (machine) {
      const command = resolved.shellHomeRel ? `$HOME/${resolved.shellHomeRel}` : resolved.cmd;
      const commandLine = [command, ...fullArgs].map(shellPart).join(" ");
      const remoteCwd = cwd?.startsWith("~");
      const remoteCommand = remoteCwd ? `cd ${shellPart(cwd)} && ${commandLine}` : commandLine;
      res = await exec("sh", ["-lc", remoteCommand], {
        ...(!remoteCwd && cwd ? { cwd } : {}),
        on: machine,
        timeout,
      });
    } else {
      res = await exec(resolved.cmd, fullArgs, { ...(cwd ? { cwd } : {}), timeout });
    }
    if (res && isCommandNotFoundFailure(res)) {
      invalidateBinaryCache(ctx);
    }
    return res;
  } catch (err) {
    if (isCommandNotFoundFailure(err)) {
      invalidateBinaryCache(ctx);
    }
    throw err;
  }
}

export function appendDbAndConfigFlags(args, ctx, { includeConfig = true, includeBd = false, includeFormulas = false } = {}) {
  const out = [...args];
  if (ctx?.db) out.push("--db", ctx.db);
  if (includeConfig && ctx?.config) out.push("--config", ctx.config);
  if (includeFormulas && ctx?.formulasDir) out.push("--formulas-dir", ctx.formulasDir);
  if (includeBd && ctx?.bdDir) {
    out.push("--bd", "--bd-dir", ctx.bdDir);
  }
  return out;
}

export async function fetchSnapshot(ctx, runner, opts = {}) {
  const resolved = runner || (await resolveBinary(ctx));
  const bdActive =
    opts.bd === true ? true : opts.bd === false ? false : await hasLiveBeadsDir(ctx);
  const args = ["snapshot", "--json"];
  if (resolved?.supportsCompact) args.push("--compact");
  if (resolved?.supportsBrief) args.push("--brief");
  if (
    bdActive &&
    opts.includeEphemeral &&
    resolved?.supportsIncludeEphemeral
  ) {
    args.push("--include-ephemeral");
  }
  if (ctx?.db) args.push("--db", ctx.db);
  if (ctx?.config) args.push("--config", ctx.config);
  if (ctx?.formulasDir) args.push("--formulas-dir", ctx.formulasDir);
  if (bdActive) {
    args.push("--bd");
    if (ctx?.bdDir) args.push("--bd-dir", ctx.bdDir);
  }
  if (opts.eventsLimit) args.push("--events-limit", String(opts.eventsLimit));
  const closedLimit = opts.closedLimit ?? "all";
  if (closedLimit === "all") {
    if (resolved?.supportsAllClosed) {
      args.push("--all-closed");
    } else {
      args.push("--closed-limit", "50000");
    }
  } else if (Number.isInteger(closedLimit) && closedLimit > 0) {
    args.push("--closed-limit", String(closedLimit));
  }
  const terminalTasksLimit = opts.terminalTasksLimit;
  if (
    closedLimit !== "all" &&
    resolved?.supportsTerminalTasksLimit &&
    Number.isInteger(terminalTasksLimit) &&
    terminalTasksLimit > 0
  ) {
    args.push("--terminal-tasks-limit", String(terminalTasksLimit));
  }

  let res;
  try {
    res = await execRoscaelifer(ctx, resolved, args, { timeout: opts.timeout ?? 25000 });
  } catch (err) {
    if (!opts._retried && isCommandNotFoundFailure(err)) {
      invalidateBinaryCache(ctx);
      const freshRunner = await resolveBinary(ctx, { force: true });
      opts.onRunnerResolved?.(freshRunner);
      return fetchSnapshot(ctx, freshRunner, { ...opts, _retried: true });
    }
    throw err;
  }
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || `snapshot exited ${res.code}`).trim();
    const flagRejected =
      (resolved?.supportsCompact ||
        resolved?.supportsBrief ||
        resolved?.supportsIncludeEphemeral ||
        resolved?.supportsAllClosed ||
        resolved?.supportsTerminalTasksLimit) &&
      /flag provided but not defined/i.test(errText);
    if (flagRejected) {
      if (resolved?.supportsCompact) resolved.supportsCompact = false;
      if (resolved?.supportsBrief) resolved.supportsBrief = false;
      if (resolved?.supportsIncludeEphemeral) resolved.supportsIncludeEphemeral = false;
      if (resolved?.supportsAllClosed) resolved.supportsAllClosed = false;
      if (resolved?.supportsTerminalTasksLimit) resolved.supportsTerminalTasksLimit = false;
    }
    if (!opts._retried && (isCommandNotFoundFailure(res) || flagRejected)) {
      invalidateBinaryCache(ctx);
      const freshRunner = await resolveBinary(ctx, { force: true });
      opts.onRunnerResolved?.(freshRunner);
      return fetchSnapshot(ctx, freshRunner, { ...opts, _retried: true });
    }
    throw new Error(errText);
  }
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(`Invalid snapshot JSON: ${err}`);
  }
}

export async function fetchTaskDetail(ctx, runner, taskId) {
  if (!taskId) return null;
  const args = ["show", "--json", String(taskId)];
  if (ctx?.db) args.push("--db", ctx.db);
  const res = await execRoscaelifer(ctx, runner, args, { timeout: 15000 });
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || `show ${taskId} exited ${res.code}`).trim());
  }
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(`Invalid show JSON: ${err}`);
  }
}

function parseBdJsonOutput(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return null;
  const parse = (text) => {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed[0] || null : parsed;
  };
  try {
    return parse(trimmed);
  } catch {
    const arrStart = trimmed.indexOf("[");
    const objStart = trimmed.indexOf("{");
    const start =
      arrStart >= 0 && objStart >= 0
        ? Math.min(arrStart, objStart)
        : Math.max(arrStart, objStart);
    if (start > 0) {
      const end = trimmed[start] === "[" ? trimmed.lastIndexOf("]") : trimmed.lastIndexOf("}");
      if (end > start) {
        return parse(trimmed.slice(start, end + 1));
      }
    }
    throw new Error("Unexpected bd show --json output format");
  }
}

function isBdShowUnsupported(errOrRes) {
  const text = [errOrRes?.message, errOrRes?.stderr, errOrRes?.stdout, errOrRes]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return /unknown command[：: ]+["']?bd-show\b/.test(text) ||
    /unknown command.*\bbd-show\b/.test(text);
}

export async function fetchBeadDetail(ctx, runner, beadId, opts = {}) {
  if (!beadId) return null;
  const resolved = runner || (await resolveBinary(ctx));
  const bdFlags = [];
  if (ctx?.bdDir) bdFlags.push("--bd-dir", ctx.bdDir);
  if (ctx?.bdActor) bdFlags.push("--bd-actor", ctx.bdActor);

  let res;
  if (resolved?.supportsBdShow !== false) {
    const args = ["bd-show", "--json", ...bdFlags];
    if (opts.includeEphemeral && resolved?.supportsBdShowIncludeEphemeral !== false) {
      args.push("--include-ephemeral");
    }
    args.push(String(beadId));
    try {
      res = await execRoscaelifer(ctx, resolved, args, { timeout: 15000 });
    } catch (err) {
      const flagRejected =
        opts.includeEphemeral && /flag provided but not defined/i.test(String(err?.message || err));
      if (!isBdShowUnsupported(err) && !flagRejected) throw err;
      if (flagRejected) resolved.supportsBdShowIncludeEphemeral = false;
      if (isBdShowUnsupported(err)) resolved.supportsBdShow = false;
    }
    if (res && res.code !== 0) {
      const flagRejected =
        opts.includeEphemeral && /flag provided but not defined/i.test(res.stderr || res.stdout || "");
      if (!isBdShowUnsupported(res) && !flagRejected) {
        throw new Error((res.stderr || res.stdout || `bd-show ${beadId} exited ${res.code}`).trim());
      }
      if (flagRejected) resolved.supportsBdShowIncludeEphemeral = false;
      if (isBdShowUnsupported(res)) resolved.supportsBdShow = false;
    }
  }

  if (!res || res.code !== 0) {
    const args = ["bd-exec", ...bdFlags, "--", "show", "--json", String(beadId)];
    res = await execRoscaelifer(ctx, resolved, args, { timeout: 15000 });
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || `bd show ${beadId} exited ${res.code}`).trim());
    }
  }
  try {
    return parseBdJsonOutput(res.stdout);
  } catch (err) {
    throw new Error(`Invalid bd show JSON: ${err}`);
  }
}

function stripTaskMetaPrefix(val) {
  if (!val) return "";
  const s = String(val).trim();
  return s.startsWith("task:") ? s.slice(5) : s;
}

function parseDepTarget(dep) {
  if (!dep) return "";
  if (dep.depends_on_id) return String(dep.depends_on_id);
  if (dep.issue_id && !dep.id) return String(dep.issue_id);
  return dep.id ? String(dep.id) : "";
}

function parseDepType(dep) {
  return dep?.dependency_type || dep?.type || "blocks";
}

function parseHcAddressFromThread(threadId) {
  if (!threadId || typeof threadId !== "string") return "";
  if (!threadId.startsWith("herdr:")) return "";
  const rest = threadId.slice("herdr:".length);
  const idx = rest.indexOf(":");
  return idx >= 0 ? rest.slice(idx + 1) : "";
}

// A real Herdr terminal address never starts with "worktree-"; those values are
// worktree placeholders written into pane_id/hc_address and must not be treated
// as attachable terminals.
function isTerminalAddress(addr) {
  if (typeof addr !== "string") return false;
  const value = addr.trim();
  return value.length > 0 && !value.startsWith("worktree-");
}

function normalizeAddress(addr, envObj) {
  if (!addr) return [];
  const value = String(addr);
  const out = [value];
  const machine = envObj?.machine;
  if (machine && !value.includes("/")) out.push(`${machine}/${value}`);
  if (value.includes("/")) out.push(value.split("/").slice(1).join("/"));
  return [...new Set(out.filter(Boolean))];
}

function addAddressIndex(index, address, value, machine = "") {
  for (const candidate of normalizeAddress(address, { machine })) {
    if (!index.has(candidate)) index.set(candidate, value);
  }
}

function spaceTabInfo(spaces, tabId) {
  if (tabId === undefined || tabId === null) return null;
  const wanted = String(tabId);
  for (const space of spaces || []) {
    const tabs = Array.isArray(space?.tabs) ? space.tabs : space?.tab ? [space.tab] : [];
    for (const rawTab of tabs) {
      const tab = rawTab && typeof rawTab === "object" ? rawTab : { id: rawTab };
      if (String(tab.id ?? tab.tab ?? "") !== wanted) continue;
      return { space, tab };
    }
  }
  return null;
}

function buildHerdrLookup(agents = [], terminals = [], spaces = [], panes = []) {
  const agentByAddr = new Map();
  for (const agent of agents || []) {
    if (agent?.address) addAddressIndex(agentByAddr, agent.address, agent, agent.machine);
  }
  const termByAddr = new Map();
  for (const terminal of terminals || []) {
    if (terminal?.address) addAddressIndex(termByAddr, terminal.address, terminal, terminal.machine);
  }
  const paneByAddr = new Map();
  for (const pane of panes || []) {
    const address = pane?.terminal || pane?.address || pane?.hc_address;
    if (address) addAddressIndex(paneByAddr, address, pane, pane.machine);
  }
  const tabById = new Map();
  for (const space of spaces || []) {
    const tabs = Array.isArray(space?.tabs) ? space.tabs : space?.tab ? [space.tab] : [];
    for (const rawTab of tabs) {
      const tab = rawTab && typeof rawTab === "object" ? rawTab : { id: rawTab };
      const key = String(tab.id ?? tab.tab ?? "");
      if (key && !tabById.has(key)) tabById.set(key, { space, tab });
    }
  }
  return {
    findAgent(hcAddress, envObj) {
      for (const candidate of normalizeAddress(hcAddress, envObj)) {
        if (agentByAddr.has(candidate)) return agentByAddr.get(candidate);
      }
      return null;
    },
    findTerminal(hcAddress, envObj) {
      for (const candidate of normalizeAddress(hcAddress, envObj)) {
        if (termByAddr.has(candidate)) return termByAddr.get(candidate);
      }
      return null;
    },
    findPane(hcAddress, envObj) {
      for (const candidate of normalizeAddress(hcAddress, envObj)) {
        if (paneByAddr.has(candidate)) return paneByAddr.get(candidate);
      }
      return null;
    },
    findSpaceTab(tabId) {
      if (tabId === undefined || tabId === null) return null;
      return tabById.get(String(tabId)) || null;
    },
  };
}

function resolveLiveStatus(agent, terminal) {
  if (agent?.status) return agent.status;
  if (terminal?.state === "live" && terminal?.status) {
    if (terminal.status === "error") return "blocked";
    if (["working", "blocked", "done", "idle"].includes(terminal.status)) {
      return terminal.status;
    }
  }
  return null;
}

function cleanModelField(val) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s || s.includes("{{")) return "";
  return s;
}

export function formatDispatchModel(provider, model) {
  const p = cleanModelField(provider);
  const m = cleanModelField(model);
  if (p && m) return `${p} · ${m}`;
  return p || m || "";
}

export function resolveDispatchModel({ steps = [], currentStep = null, task = null, issue = null, formula = null, formulasByName = null } = {}) {
  const attemptCandidates = [];
  if (currentStep?.currentAttempt) attemptCandidates.push(currentStep.currentAttempt);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const att = steps[i]?.currentAttempt || steps[i]?.current_attempt;
    if (att && att !== currentStep?.currentAttempt) attemptCandidates.push(att);
  }
  for (const att of attemptCandidates) {
    const provider = cleanModelField(att?.provider);
    const model = cleanModelField(att?.model);
    if (provider || model) {
      return { provider, model, label: formatDispatchModel(provider, model) };
    }
  }

  const taskVars = task?.vars || {};
  {
    const provider = cleanModelField(taskVars.provider);
    const model = cleanModelField(taskVars.model);
    if (provider || model) {
      return { provider, model, label: formatDispatchModel(provider, model) };
    }
  }

  const beadMeta = issue?.metadata || {};
  {
    const provider = cleanModelField(beadMeta["roscaelifer.var.provider"]);
    const model = cleanModelField(beadMeta["roscaelifer.var.model"]);
    if (provider || model) {
      return { provider, model, label: formatDispatchModel(provider, model) };
    }
  }

  const formulaDef = formula && formulasByName ? formulasByName.get(formula) : null;
  if (formulaDef) {
    const fSteps = Array.isArray(formulaDef.steps) ? formulaDef.steps : [];
    const curStepId = currentStep?.stepId || currentStep?.step_id || currentStep?.id || "";
    const targetFormulaStep =
      (curStepId && fSteps.find((fs) => fs.id === curStepId)) ||
      fSteps.find((fs) => (fs.kind || "work") === "work") ||
      null;
    if (targetFormulaStep) {
      const provider = cleanModelField(targetFormulaStep.provider);
      const model = cleanModelField(targetFormulaStep.model);
      if (provider || model) {
        return { provider, model, label: formatDispatchModel(provider, model) };
      }
    }
    const fVars = formulaDef.vars || {};
    const provider = cleanModelField(fVars.provider);
    const model = cleanModelField(fVars.model);
    if (provider || model) {
      return { provider, model, label: formatDispatchModel(provider, model) };
    }
  }

  return { provider: "", model: "", label: "" };
}

function pickCurrentStep(steps) {
  if (!steps.length) return null;
  return (
    steps.find((s) => s.status === "waiting_approval" || s.status === "needs_human") ||
    steps.find((s) => s.status === "running") ||
    steps.find((s) => s.status === "failed") ||
    steps.find((s) => s.status === "pending") ||
    steps[steps.length - 1]
  );
}

function pickBestTaskForBead(tasks, metaTaskId) {
  if (!tasks || !tasks.length) return null;
  if (metaTaskId) {
    const matched = tasks.find((t) => String(t.id) === metaTaskId);
    if (matched) return matched;
  }
  const active = tasks.find((t) => t.status === "active");
  if (active) return active;
  return [...tasks].sort((a, b) => {
    const ta = Date.parse(a.updated_at || a.created_at || "") || 0;
    const tb = Date.parse(b.updated_at || b.created_at || "") || 0;
    return tb - ta;
  })[0];
}

function normalizeClosedCounts(raw) {
  if (!raw || typeof raw !== "object") {
    return { omittedTotal: 0, omittedNonEphemeral: 0, truncated: false };
  }
  const omittedTotal = Math.max(0, Number(raw.omitted_total ?? raw.omittedTotal ?? 0) || 0);
  const omittedNonEphemeral = Math.max(
    0,
    Number(raw.omitted_non_ephemeral ?? raw.omittedNonEphemeral ?? 0) || 0,
  );
  const truncated = Boolean(raw.truncated || omittedTotal > 0);
  return { omittedTotal, omittedNonEphemeral, truncated };
}

function computeStatsSinglePass(items, closedCounts = null) {
  const all = { total: 0, open: 0, closed: 0 };
  const nonEphemeral = { total: 0, open: 0, closed: 0 };
  const nonDeferred = { total: 0, open: 0, closed: 0 };
  const nonEphemeralNonDeferred = { total: 0, open: 0, closed: 0 };
  for (const item of items || []) {
    const closed = isClosedQueueItem(item);
    const eph = Boolean(item?.ephemeral);
    const def = isDeferredItem(item);
    all.total += 1;
    if (closed) all.closed += 1;
    else all.open += 1;
    if (!eph) {
      nonEphemeral.total += 1;
      if (closed) nonEphemeral.closed += 1;
      else nonEphemeral.open += 1;
    }
    if (!def) {
      nonDeferred.total += 1;
      if (closed) nonDeferred.closed += 1;
      else nonDeferred.open += 1;
    }
    if (!eph && !def) {
      nonEphemeralNonDeferred.total += 1;
      if (closed) nonEphemeralNonDeferred.closed += 1;
      else nonEphemeralNonDeferred.open += 1;
    }
  }
  const omittedTotal = Math.max(0, Number(closedCounts?.omittedTotal || 0) || 0);
  const omittedNonEph = Math.max(0, Number(closedCounts?.omittedNonEphemeral || 0) || 0);
  if (omittedTotal > 0) {
    all.closed += omittedTotal;
    all.total += omittedTotal;
    nonDeferred.closed += omittedTotal;
    nonDeferred.total += omittedTotal;
  }
  if (omittedNonEph > 0) {
    nonEphemeral.closed += omittedNonEph;
    nonEphemeral.total += omittedNonEph;
    nonEphemeralNonDeferred.closed += omittedNonEph;
    nonEphemeralNonDeferred.total += omittedNonEph;
  }
  return { all, nonEphemeral, nonDeferred, nonEphemeralNonDeferred };
}

function normalizeStepsStatic(rawSteps) {
  const steps = Array.isArray(rawSteps) ? rawSteps : [];
  return steps.map((s) => {
    const attempt = s.current_attempt || s.attempt || null;
    const attemptAddress = attempt?.hc_address;
    const threadAddress = parseHcAddressFromThread(attempt?.thread_id);
    const hcAddress =
      (isTerminalAddress(attemptAddress) ? String(attemptAddress).trim() : null) ||
      (isTerminalAddress(threadAddress) ? String(threadAddress).trim() : null) ||
      null;
    return {
      stepId: s.step_id || s.id || "",
      ordinal: s.ordinal ?? 0,
      kind: s.kind || "work",
      status: s.status || "pending",
      maxAttempts: s.max_attempts ?? 1,
      maxRounds: s.max_rounds ?? 1,
      rounds: s.rounds ?? 0,
      retryGen: s.retry_gen ?? 0,
      dispatchFailures: s.dispatch_failures ?? 0,
      detail: s.detail || "",
      runningSince: s.running_since || null,
      createdAt: s.created_at || null,
      updatedAt: s.updated_at || null,
      currentAttempt: attempt
        ? {
            n: attempt.n ?? 1,
            status: attempt.status || "",
            threadId: attempt.thread_id || "",
            hcEnv: attempt.hc_env || "",
            hcAddress,
            marker: attempt.marker || "",
            provider: attempt.provider || "",
            model: attempt.model || "",
            worktree: attempt.worktree || "",
            branch: attempt.branch || "",
            link: attempt.effective_link || attempt.link || "",
            lastAgentStatus: attempt.last_agent_status || "",
            hasReply: Boolean(attempt.has_reply),
            hasSummary: Boolean(attempt.has_summary ?? attempt.hasSummary),
            summary: typeof attempt.summary === "string" ? attempt.summary : "",
          }
        : null,
      hcAddress,
      liveAgent: null,
      liveTerminal: null,
      livePane: null,
      agentStatus: null,
    };
  });
}

function staticSessionInfo(hcAddress, envObj) {
  if (!hcAddress) return null;
  return {
    terminal: hcAddress,
    spaceId: null,
    spaceName: null,
    tabId: null,
    tabName: null,
    paneId: null,
    hasAgent: false,
    hasPane: false,
    isLive: false,
    machine: envObj?.machine || null,
    envSpace: envObj?.space || null,
  };
}

function buildStaticLiveSig(item) {
  const stepSig = (item.steps || [])
    .map((s) => `${s.stepId}:${s.agentStatus || ""}:::`)
    .join(";");
  const si = item.sessionInfo;
  return `${item.hcAddress || ""}|${item.agentStatus || ""}|${si?.spaceId || ""}|${si?.tabId || ""}|${si?.paneId || ""}|0|0|0|${stepSig}`;
}

function computeLiveItemOverlay(baseItem, envObj, lookup) {
  const rawSteps = Array.isArray(baseItem.steps) ? baseItem.steps : [];
  let steps = rawSteps;
  let anyStepLive = false;
  for (let i = 0; i < rawSteps.length; i += 1) {
    const s = rawSteps[i];
    if (!s.hcAddress) continue;
    const liveAgent = lookup.findAgent(s.hcAddress, envObj);
    const liveTerminal = lookup.findTerminal(s.hcAddress, envObj);
    const livePane = lookup.findPane(s.hcAddress, envObj);
    const agentStatus = resolveLiveStatus(liveAgent, liveTerminal);
    if (liveAgent || liveTerminal || livePane || agentStatus) {
      if (steps === rawSteps) steps = rawSteps.slice();
      steps[i] = { ...s, liveAgent, liveTerminal, livePane, agentStatus };
      anyStepLive = true;
    }
  }
  const currentStep = pickCurrentStep(steps);
  const liveStep = anyStepLive
    ? steps.find((step) => step.liveAgent || step.liveTerminal || step.livePane) || null
    : null;
  let sessionStep = liveStep || currentStep;
  if (!sessionStep) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].hcAddress) {
        sessionStep = steps[i];
        break;
      }
    }
  }
  const hcAddress = sessionStep?.hcAddress || baseItem._fallbackHcAddress || baseItem.hcAddress || null;
  const liveAgent =
    sessionStep?.liveAgent || (hcAddress ? lookup.findAgent(hcAddress, envObj) : null);
  const liveTerminal =
    sessionStep?.liveTerminal || (hcAddress ? lookup.findTerminal(hcAddress, envObj) : null);
  const livePane =
    sessionStep?.livePane || (hcAddress ? lookup.findPane(hcAddress, envObj) : null);
  const canonicalAddress =
    liveAgent?.address || liveTerminal?.address || livePane?.terminal || hcAddress || null;
  const tabRef = liveAgent?.tab || livePane?.tab;
  const tabInfo = tabRef !== undefined && tabRef !== null ? lookup.findSpaceTab(tabRef) : null;
  const sessionInfo = canonicalAddress
    ? {
        terminal: canonicalAddress,
        spaceId: liveAgent?.space || tabInfo?.space?.id || null,
        spaceName: tabInfo?.space?.name || tabInfo?.space?.label || null,
        tabId: liveAgent?.tab || livePane?.tab || tabInfo?.tab?.id || null,
        tabName: tabInfo?.tab?.name || tabInfo?.tab?.title || tabInfo?.tab?.label || null,
        paneId: livePane?.pane || livePane?.id || null,
        hasAgent: Boolean(liveAgent),
        hasPane: Boolean(livePane || liveAgent?.pane),
        isLive: Boolean(liveAgent || liveTerminal || livePane),
        machine: envObj?.machine ?? baseItem.machine ?? null,
        envSpace: envObj?.space ?? baseItem.sessionInfo?.envSpace ?? null,
      }
    : null;
  const agentStatus =
    sessionStep?.agentStatus || resolveLiveStatus(liveAgent, liveTerminal);

  const stepSig = steps
    .map(
      (s) =>
        `${s.stepId}:${s.agentStatus || ""}:${s.liveAgent?.address || ""}:${s.liveTerminal?.status || ""}:${s.livePane?.pane || s.livePane?.id || ""}`,
    )
    .join(";");
  const sig = `${canonicalAddress || ""}|${agentStatus || ""}|${sessionInfo?.spaceId || ""}|${sessionInfo?.tabId || ""}|${sessionInfo?.paneId || ""}|${sessionInfo?.hasAgent ? 1 : 0}|${sessionInfo?.hasPane ? 1 : 0}|${sessionInfo?.isLive ? 1 : 0}|${stepSig}`;

  return {
    sig,
    steps,
    currentStep,
    waitingStep:
      steps.find((s) => s.status === "waiting_approval") ||
      steps.find((s) => s.status === "needs_human") ||
      steps.find((s) => s.status === "failed") ||
      null,
    hcAddress: canonicalAddress,
    sessionInfo,
    liveAgent,
    liveTerminal,
    agentStatus,
  };
}

export function normalizeSnapshotBase(snapshot) {
  if (snapshot && typeof snapshot === "object" && SNAPSHOT_BASE_CACHE.has(snapshot)) {
    return SNAPSHOT_BASE_CACHE.get(snapshot);
  }
  const snap = snapshot || {};
  const cfg = snap.config || {};
  const defaultEnv = cfg.default_env || "local";
  const rawEnvs = Array.isArray(cfg.envs) ? cfg.envs : [];
  const envsByName = new Map();
  const envs = rawEnvs.map((e) => {
    const obj = {
      name: e.name,
      kind: e.kind || "local",
      session: e.session || "",
      machine: e.machine || null,
      space: e.space || null,
      maxRunning: e.max_running ?? 0,
      runningWorkSteps: e.running_work_steps ?? 0,
      projects: e.projects || {},
    };
    envsByName.set(obj.name, obj);
    return obj;
  });
  if (defaultEnv !== "auto" && !envsByName.has(defaultEnv)) {
    const fallback = {
      name: defaultEnv,
      kind: "local",
      session: "",
      machine: null,
      space: null,
      maxRunning: 0,
      runningWorkSteps: 0,
      projects: {},
    };
    envs.unshift(fallback);
    envsByName.set(defaultEnv, fallback);
  }

  const formulas = Array.isArray(cfg.formulas) ? cfg.formulas : [];
  const formulasByName = new Map();
  for (const f of formulas) {
    if (f?.name) formulasByName.set(f.name, f);
  }

  const rawTasks = Array.isArray(snap.tasks) ? snap.tasks : [];
  const tasksById = new Map();
  const tasksByBead = new Map();
  const standaloneTasks = [];
  for (const t of rawTasks) {
    tasksById.set(String(t.id), t);
    if (t.bead_id) {
      if (!tasksByBead.has(t.bead_id)) tasksByBead.set(t.bead_id, []);
      tasksByBead.get(t.bead_id).push(t);
    } else {
      standaloneTasks.push(t);
    }
  }

  const rawSidecars = Array.isArray(snap.sidecars) ? snap.sidecars : [];
  const sidecarsByTaskPrefix = new Map();
  for (const sc of rawSidecars) {
    const marker = sc.marker || "";
    const match = /\[(?:[^:\]]+:)?([^\]#/:]+)/.exec(marker);
    const tid = match ? match[1] : "";
    if (tid) {
      if (!sidecarsByTaskPrefix.has(tid)) sidecarsByTaskPrefix.set(tid, []);
      sidecarsByTaskPrefix.get(tid).push(sc);
    }
  }

  const bd = snap.bd || {};
  const bdAvailable = Boolean(bd.available);
  const bdError = bd.error || null;
  const readySet = new Set(Array.isArray(bd.ready_ids) ? bd.ready_ids : []);
  const intakeList = Array.isArray(bd.intake_preview) ? bd.intake_preview : [];
  const intakeByBead = new Map();
  for (const plan of intakeList) {
    if (plan?.bead_id) intakeByBead.set(plan.bead_id, plan);
  }

  const rawIssues = Array.isArray(bd.issues) ? bd.issues : [];
  const issueMap = new Map();
  const epicsRaw = [];
  const workIssues = [];
  for (const issue of rawIssues) {
    issueMap.set(issue.id, issue);
    if (issue.issue_type === "epic") {
      epicsRaw.push(issue);
    } else {
      workIssues.push(issue);
    }
  }

  const blocksOut = new Map();
  for (const issue of rawIssues) {
    for (const dep of issue.dependencies || []) {
      if (parseDepType(dep) !== "blocks") continue;
      const target = parseDepTarget(dep);
      if (!target) continue;
      if (!blocksOut.has(target)) blocksOut.set(target, []);
      blocksOut.get(target).push(issue.id);
    }
  }

  const items = [];
  const itemsById = new Map();
  const itemEnvObjs = [];
  const itemStaticSigs = [];
  const liveCandidateIndices = [];

  function buildItem({ issue = null, task = null }) {
    const beadId = issue ? issue.id : task?.bead_id || null;
    const taskId = task ? String(task.id) : null;
    const id = beadId || `task:${taskId}`;
    const labels = Array.isArray(issue?.labels) ? issue.labels : [];
    let envLabel = null;
    let formulaLabel = null;
    let isOptedIn = false;
    let hasWipLabel = false;
    let needsReview = false;
    let hasFailedLabel = false;
    let isCancelledLabel = false;
    let isInvalidLabel = false;
    for (const label of labels) {
      if (typeof label !== "string") continue;
      if (label.startsWith("env:") && envLabel === null) envLabel = label.slice(4);
      if (label.startsWith("formula:") && formulaLabel === null) formulaLabel = label.slice(8);
      if (label === "roscaelifer") isOptedIn = true;
      if (label === "wip") hasWipLabel = true;
      if (label === "roscaelifer-review") needsReview = true;
      if (label === "roscaelifer-failed") hasFailedLabel = true;
      if (label === "roscaelifer-cancelled") {
        hasFailedLabel = true;
        isCancelledLabel = true;
      }
      if (label === "roscaelifer-invalid") {
        hasFailedLabel = true;
        isInvalidLabel = true;
      }
    }
    const intakePlan = beadId ? intakeByBead.get(beadId) || null : null;

    const rawEnv =
      task?.resolved_env ||
      intakePlan?.env ||
      envLabel ||
      defaultEnv;
    // `auto` means "no concrete env yet": either the config leaves placement to the
    // scheduler, or the task has not been locked to a resolved_env. Such items must
    // not claim an env chip or an env that does not exist in config.envs.
    const envPendingAuto = rawEnv === "auto";
    const envName = envPendingAuto ? null : rawEnv;
    const envObj = envName ? envsByName.get(envName) || null : null;
    const formula =
      task?.formula_name ||
      intakePlan?.formula ||
      formulaLabel ||
      null;
    const isStandaloneWip =
      !issue && typeof formula === "string" && formula.startsWith("worker-");
    const isEphemeralWisp = !issue && typeof beadId === "string" && beadId.includes("-wisp-");
    const ephemeral = Boolean(issue?.ephemeral || hasWipLabel || isStandaloneWip || isEphemeralWisp);
    const project =
      task?.project ||
      intakePlan?.project ||
      issue?.metadata?.["roscaelifer.project"] ||
      null;

    const steps = normalizeStepsStatic(task?.steps);
    const currentStep = pickCurrentStep(steps);
    const sidecars = taskId ? sidecarsByTaskPrefix.get(taskId) || [] : [];
    const hasAuthoritativePendingCleanups = Array.isArray(task?.pending_cleanups);
    const taskPendingCleanups = hasAuthoritativePendingCleanups
      ? task.pending_cleanups
      : [];
    const pendingCleanupCount = hasAuthoritativePendingCleanups
      ? taskPendingCleanups.length
      : sidecars.filter((s) => s.pending_cleanup).length;
    const pendingCleanup = pendingCleanupCount > 0;

    let lastStepWithAddress = null;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].hcAddress) {
        lastStepWithAddress = steps[i];
        break;
      }
    }
    const sessionStep = currentStep || lastStepWithAddress || null;
    let hcAddress = sessionStep?.hcAddress || null;
    let fallbackHcAddress = null;
    if (!hcAddress && taskPendingCleanups.length > 0) {
      const candidate = taskPendingCleanups[0].hc_address || taskPendingCleanups[0].pane_id || null;
      fallbackHcAddress = isTerminalAddress(candidate) ? String(candidate).trim() : null;
      hcAddress = fallbackHcAddress;
    }
    if (!hcAddress && sidecars.length > 0) {
      const candidate = sidecars[0].pane_id || null;
      fallbackHcAddress = isTerminalAddress(candidate) ? String(candidate).trim() : null;
      hcAddress = fallbackHcAddress;
    }

    const sessionInfo = staticSessionInfo(hcAddress, envObj);
    const attempt = currentStep?.currentAttempt || null;
    const stepSummary =
      steps
        .map((step) => step.currentAttempt?.summary)
        .find((value) => typeof value === "string" && value.trim()) || "";
    const taskSummary =
      typeof task?.summary === "string" && task.summary.trim() ? task.summary : stepSummary;
    const worktree =
      attempt?.worktree ||
      taskPendingCleanups[0]?.worktree ||
      sidecars[0]?.worktree ||
      null;
    const branch =
      attempt?.branch ||
      taskPendingCleanups[0]?.branch ||
      sidecars[0]?.branch ||
      null;
    const link = attempt?.link || null;

    const bdStatus = issue?.status || null;
    const taskStatus = task?.status || null;
    const isReady = beadId ? readySet.has(beadId) : false;

    const blockedBy = [];
    for (const dep of issue?.dependencies || []) {
      if (parseDepType(dep) !== "blocks") continue;
      const target = parseDepTarget(dep);
      if (target) blockedBy.push(target);
    }
    const isBlocked =
      bdStatus === "closed"
        ? false
        : blockedBy.some((depId) => {
            const target = issueMap.get(depId);
            return target ? target.status !== "closed" : true;
          });
    const beadColumn =
      !issue
        ? null
        : bdStatus === "closed"
          ? "closed"
          : bdStatus === "deferred" || bdStatus === "backlog"
            ? "backlog"
            : bdStatus === "in_progress"
              ? "in_progress"
              : bdStatus === "blocked" || isBlocked
                ? "blocked"
                : "ready";

    const waitingApprovalStep = steps.find((s) => s.status === "waiting_approval");
    const needsHumanStep = steps.find((s) => s.status === "needs_human");
    const failedStep = steps.find((s) => s.status === "failed");
    // Only a roscaelifer task whose step is actually executing counts as running.
    const hasRunningStep = steps.some((s) => s.status === "running");
    const isRunningTask = taskStatus === "active" && hasRunningStep;

    let column = "ready";
    let actionReason = null;

    if (bdStatus === "closed") {
      if (needsReview) {
        column = "review";
      } else if (taskStatus === "active") {
        column = waitingApprovalStep || needsHumanStep
          ? "action"
          : hasRunningStep
            ? "running"
            : "closed";
      } else {
        column = "closed";
      }
    } else if (!issue && (taskStatus === "done" || taskStatus === "cancelled")) {
      // A task without a bead has nowhere else to report: both terminal states
      // belong in Closed. Cancelled items keep `actionReason === null` so they
      // are not advertised as Needs Action; pending cleanups still surface the
      // `cleanup (N)` chip and the Clean action in the Closed column.
      column = "closed";
    } else if (waitingApprovalStep) {
      column = "action";
      actionReason = "waiting_approval";
    } else if (needsHumanStep) {
      column = "action";
      actionReason = "needs_human";
    } else if (hasFailedLabel) {
      column = "action";
      actionReason = isInvalidLabel ? "invalid" : isCancelledLabel ? "cancelled" : "failed";
    } else if (
      (taskStatus === "failed" || taskStatus === "cancelled") &&
      !(isOptedIn && isReady && intakePlan?.action === "create")
    ) {
      column = "action";
      actionReason = taskStatus;
    } else if (isRunningTask) {
      // Only an active task with a step actually executing is running.
      column = "running";
    } else if (taskStatus === "active" || isOptedIn) {
      // Already queued for work: an active task whose steps are all pending is
      // waiting for a concurrency slot, and an opted-in (`roscaelifer` label)
      // bead is waiting for intake/dependencies/a tick.
      column = "queue";
    } else {
      // A plain bead nobody has queued yet.
      column = "ready";
    }

    const dispatchModelInfo = resolveDispatchModel({
      steps,
      currentStep,
      task,
      issue,
      formula,
      formulasByName,
    });

    const item = {
      id,
      beadId,
      taskId,
      title: issue?.title || task?.title || id,
      ephemeral,
      body: issue?.description || task?.body || "",
      description: issue?.description || "",
      acceptanceCriteria: issue?.acceptance_criteria || "",
      notes: issue?.notes || "",
      summary: taskSummary,
      closeReason: issue?.close_reason || "",
      priority: issue ? issue.priority ?? 2 : null,
      issueType: issue?.issue_type || "task",
      status: bdStatus || taskStatus || "open",
      bdStatus,
      taskStatus,
      column,
      beadColumn,
      actionReason,
      labels,
      formula,
      dispatchProvider: dispatchModelInfo.provider,
      dispatchModel: dispatchModelInfo.model,
      dispatchModelLabel: dispatchModelInfo.label,
      env: envName,
      envPendingAuto,
      maxRunning: envObj?.maxRunning ?? null,
      machine: envObj?.machine || null,
      project,
      assignee: issue?.assignee || "",
      parent: issue?.parent || null,
      blockedBy,
      blocks: blocksOut.get(id) || [],
      steps,
      currentStep,
      waitingStep: waitingApprovalStep || needsHumanStep || failedStep || null,
      hcAddress,
      sessionInfo,
      worktree,
      branch,
      link,
      liveAgent: null,
      liveTerminal: null,
      agentStatus: null,
      pendingCleanup,
      pendingCleanupCount,
      pendingCleanups: taskPendingCleanups,
      sidecars,
      intakePlan,
      isReady,
      isOptedIn,
      needsReview,
      hasFailedLabel,
      hasRunningStep,
      isRunningTask,
      isBlocked,
      createdAt: issue?.created_at || task?.created_at || null,
      updatedAt: task?.updated_at || issue?.created_at || null,
      issue,
      task,
    };
    if (fallbackHcAddress) item._fallbackHcAddress = fallbackHcAddress;
    item._searchText = [
      item.id,
      item.beadId,
      item.taskId,
      item.title,
      item.env,
      item.branch,
      ...item.labels,
      item.ephemeral ? "ephemeral wip" : "",
      item.bdStatus,
      item.issueType,
      item.priority !== null && item.priority !== undefined ? `p${item.priority}` : "",
      isDeferredItem(item) ? "deferred backlog" : "",
      item.formula,
      item.dispatchProvider,
      item.dispatchModel,
      item.project,
      item.assignee,
      item.parent,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return { item, envObj };
  }

  const pushBuilt = ({ item, envObj }) => {
    const idx = items.length;
    items.push(item);
    itemsById.set(item.id, item);
    itemEnvObjs.push(envObj);
    const sig = buildStaticLiveSig(item);
    itemStaticSigs.push(sig);
    if (item.hcAddress || item.steps.some((s) => Boolean(s.hcAddress))) {
      liveCandidateIndices.push(idx);
    }
  };

  const seenWorkBeadIds = new Set();
  for (const issue of workIssues) {
    seenWorkBeadIds.add(issue.id);
    const metaTaskId = stripTaskMetaPrefix(issue?.metadata?.["roscaelifer.task"]);
    const matchingTasks = tasksByBead.get(issue.id) || [];
    const task = pickBestTaskForBead(matchingTasks, metaTaskId);
    pushBuilt(buildItem({ issue, task }));
  }

  for (const [beadIdKey, matchingTasks] of tasksByBead.entries()) {
    if (seenWorkBeadIds.has(beadIdKey)) continue;
    const task = pickBestTaskForBead(matchingTasks, null);
    if (!task) continue;
    pushBuilt(buildItem({ issue: null, task }));
  }

  for (const task of standaloneTasks) {
    pushBuilt(buildItem({ issue: null, task }));
  }

  const columns = {
    ready: [],
    queue: [],
    running: [],
    action: [],
    review: [],
    closed: [],
  };
  const beadColumns = {
    backlog: [],
    ready: [],
    in_progress: [],
    blocked: [],
    closed: [],
  };
  for (const item of items) {
    if (columns[item.column]) columns[item.column].push(item);
    if (item.beadId && item.beadColumn && beadColumns[item.beadColumn]) {
      beadColumns[item.beadColumn].push(item);
    }
  }
  for (const key of Object.keys(columns)) columns[key].sort(compareQueueItems);
  for (const key of Object.keys(beadColumns)) beadColumns[key].sort(compareQueueItems);

  const epicIdSet = new Set(epicsRaw.map((epic) => epic.id));
  const epicById = new Map(epicsRaw.map((epic) => [epic.id, epic]));
  const childrenByEpic = new Map();
  for (const item of items) {
    const matched = new Set();
    let primaryEpicId = null;
    if (item.parent && epicIdSet.has(item.parent)) {
      matched.add(item.parent);
      primaryEpicId = item.parent;
    }
    if (item.beadId) {
      const parts = String(item.beadId).split(".");
      const prefixes = [];
      let prefix = parts[0];
      for (let i = 1; i < parts.length; i += 1) {
        if (epicIdSet.has(prefix)) {
          matched.add(prefix);
          prefixes.push(prefix);
        }
        prefix += `.${parts[i]}`;
      }
      if (!primaryEpicId && prefixes.length > 0) {
        primaryEpicId = prefixes[prefixes.length - 1];
      }
    }
    if (primaryEpicId) {
      const parentEpic = epicById.get(primaryEpicId);
      item.epicId = primaryEpicId;
      item.epicRawId = primaryEpicId;
      item.epicTitle = parentEpic?.title || "";
      if (item._searchText && !item._searchText.includes(primaryEpicId.toLowerCase())) {
        item._searchText = `${item._searchText} ${primaryEpicId.toLowerCase()}`;
      }
    } else {
      item.epicId = null;
      item.epicRawId = null;
      item.epicTitle = "";
    }
    for (const epicId of matched) {
      if (!childrenByEpic.has(epicId)) childrenByEpic.set(epicId, []);
      childrenByEpic.get(epicId).push(item);
    }
  }
  const epics = epicsRaw.map((epic) => {
    const children = childrenByEpic.get(epic.id) || [];
    const counts = { ready: 0, queue: 0, running: 0, action: 0, review: 0, closed: 0, total: children.length };
    for (const c of children) counts[c.column] = (counts[c.column] || 0) + 1;
    const doneCount = counts.closed + counts.review;
    const progress = counts.total > 0 ? doneCount / counts.total : epic.status === "closed" ? 1 : 0;
    return {
      id: epic.id,
      title: epic.title,
      status: epic.status,
      priority: epic.priority ?? 2,
      description: epic.description || "",
      acceptanceCriteria: epic.acceptance_criteria || "",
      labels: epic.labels || [],
      children: [...children].sort(compareQueueItems),
      counts,
      progress,
      issue: epic,
    };
  });

  for (const e of epics) {
    if (!itemsById.has(e.id)) {
      itemsById.set(e.id, {
        id: e.id,
        beadId: e.id,
        rawId: e.id,
        taskId: null,
        title: e.title,
        body: e.description || "",
        description: e.description || "",
        acceptanceCriteria: e.acceptanceCriteria || "",
        notes: e.issue?.notes || "",
        closeReason: e.issue?.close_reason || "",
        priority: e.priority,
        issueType: "epic",
        status: e.status,
        bdStatus: e.status,
        column: e.status === "closed" ? "closed" : "ready",
        labels: e.labels,
        parent: e.issue?.parent || null,
        blockedBy: [],
        blocks: blocksOut.get(e.id) || [],
        children: e.children,
        epicCounts: e.counts,
        epicProgress: e.progress,
        issue: e.issue,
      });
    }
  }

  const closedCounts = normalizeClosedCounts(snap.closed_counts);
  const staticStats = computeStatsSinglePass(items, closedCounts);

  const base = {
    items,
    itemsById,
    columns,
    beadColumns,
    epics,
    envs,
    envsByName,
    defaultEnv,
    formulas,
    mirror: cfg.mirror || {},
    mirrorIntegrations: Array.isArray(snap.mirror_integrations) ? snap.mirror_integrations : [],
    events: Array.isArray(snap.events) ? snap.events : [],
    intakePreview: intakeList,
    bdAvailable,
    bdError,
    runner: snap.runner || { lock_path: "", lock_held: false, active: false },
    paths: snap.paths || {},
    generatedAt: snap.generated_at || null,
    closedCounts,
    staticStats,
    _itemEnvObjs: itemEnvObjs,
    _itemStaticSigs: itemStaticSigs,
    _liveCandidateIndices: liveCandidateIndices,
  };
  if (snapshot && typeof snapshot === "object") {
    SNAPSHOT_BASE_CACHE.set(snapshot, base);
  }
  return base;
}

function applyLiveProjection(base, herdrLive = {}, sharedLookup = null, prevProjected = null) {
  const spacesCount = Array.isArray(herdrLive?.spaces) ? herdrLive.spaces.length : 0;
  const panesCount = Array.isArray(herdrLive?.panes) ? herdrLive.panes.length : 0;
  const canReusePrev = Boolean(prevProjected && prevProjected._base === base);
  const candidateIndices = base._liveCandidateIndices || [];

  if (candidateIndices.length === 0) {
    if (canReusePrev) return prevProjected;
    return {
      ...base,
      spacesCount,
      panesCount,
      _base: base,
    };
  }

  const lookup =
    sharedLookup ||
    buildHerdrLookup(herdrLive?.agents, herdrLive?.terminals, herdrLive?.spaces, herdrLive?.panes);
  const changed = [];
  for (let c = 0; c < candidateIndices.length; c += 1) {
    const idx = candidateIndices[c];
    const baseItem = base.items[idx];
    const envObj = base._itemEnvObjs[idx] || null;
    const prevItem = canReusePrev ? prevProjected.items[idx] : baseItem;
    const prevSig = prevItem?._liveSig ?? base._itemStaticSigs[idx];
    const overlay = computeLiveItemOverlay(baseItem, envObj, lookup);
    if (overlay.sig !== prevSig) {
      changed.push([
        idx,
        {
          ...baseItem,
          steps: overlay.steps,
          currentStep: overlay.currentStep,
          waitingStep: overlay.waitingStep,
          hcAddress: overlay.hcAddress,
          sessionInfo: overlay.sessionInfo,
          liveAgent: overlay.liveAgent,
          liveTerminal: overlay.liveTerminal,
          agentStatus: overlay.agentStatus,
          _liveSig: overlay.sig,
        },
      ]);
    }
  }

  if (changed.length === 0) {
    if (canReusePrev) return prevProjected;
    return {
      ...base,
      spacesCount,
      panesCount,
      _base: base,
    };
  }

  const src = canReusePrev ? prevProjected : base;
  const nextItems = src.items.slice();
  const nextItemsById = new Map(src.itemsById);
  const changedById = new Map();
  const touchedCols = new Set();
  const touchedBeadCols = new Set();
  for (let i = 0; i < changed.length; i += 1) {
    const [idx, nextItem] = changed[i];
    nextItems[idx] = nextItem;
    nextItemsById.set(nextItem.id, nextItem);
    changedById.set(nextItem.id, nextItem);
    if (nextItem.column) touchedCols.add(nextItem.column);
    if (nextItem.beadId && nextItem.beadColumn) touchedBeadCols.add(nextItem.beadColumn);
  }

  const nextColumns = { ...src.columns };
  for (const colKey of touchedCols) {
    const arr = (src.columns[colKey] || []).map((it) => changedById.get(it.id) || it);
    arr.sort(compareQueueItems);
    nextColumns[colKey] = arr;
  }
  const nextBeadColumns = { ...src.beadColumns };
  for (const bColKey of touchedBeadCols) {
    const arr = (src.beadColumns[bColKey] || []).map((it) => changedById.get(it.id) || it);
    arr.sort(compareQueueItems);
    nextBeadColumns[bColKey] = arr;
  }

  let nextEpics = src.epics;
  if (Array.isArray(src.epics) && src.epics.length > 0) {
    for (let i = 0; i < src.epics.length; i += 1) {
      const ep = src.epics[i];
      if (!Array.isArray(ep.children) || ep.children.length === 0) continue;
      let hit = false;
      for (let j = 0; j < ep.children.length; j += 1) {
        if (changedById.has(ep.children[j].id)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        if (nextEpics === src.epics) nextEpics = src.epics.slice();
        const nextChildren = ep.children.map((ch) => changedById.get(ch.id) || ch);
        nextChildren.sort(compareQueueItems);
        nextEpics[i] = { ...ep, children: nextChildren };
        const existingEpicItem = nextItemsById.get(ep.id);
        if (existingEpicItem) {
          nextItemsById.set(ep.id, { ...existingEpicItem, children: nextChildren });
        }
      }
    }
  }

  return {
    ...base,
    items: nextItems,
    itemsById: nextItemsById,
    columns: nextColumns,
    beadColumns: nextBeadColumns,
    epics: nextEpics,
    spacesCount,
    panesCount,
    _base: base,
  };
}

export function projectLiveQueue(base, herdrLive = {}, prevProjected = null) {
  if (!base) return null;
  return applyLiveProjection(base, herdrLive, null, prevProjected);
}

export function normalizeQueue(snapshot, { agents = [], terminals = [], spaces = [], panes = [] } = {}) {
  const base = normalizeSnapshotBase(snapshot);
  return applyLiveProjection(base, { agents, terminals, spaces, panes }, null, null);
}

function compareQueueItems(a, b) {
  const pa = a.priority ?? 99;
  const pb = b.priority ?? 99;
  if (pa !== pb) return pa - pb;
  if (a.isOptedIn !== b.isOptedIn) return a.isOptedIn ? -1 : 1;
  if (a.isReady !== b.isReady) return a.isReady ? -1 : 1;
  const ar = a.agentStatus ? AGENT_RANK[a.agentStatus] ?? 0 : 0;
  const br = b.agentStatus ? AGENT_RANK[b.agentStatus] ?? 0 : 0;
  if (ar !== br) return br - ar;
  const ap = a.projectName || "";
  const bp = b.projectName || "";
  if (ap !== bp) return ap < bp ? -1 : 1;
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
}

function eventSortMs(ev) {
  const raw = ev?.created_at ?? ev?.CreatedAt ?? ev?.timestamp ?? ev?.ts ?? 0;
  if (typeof raw === "number") return raw > 1e12 ? raw : raw * 1000;
  const ms = Date.parse(String(raw || ""));
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Unwraps a Promise.allSettled-style entry or a plain project result. A plain
 * result carries either a normalized `queue`, a raw `snapshot`, or an error.
 */
function normalizeProjectResultBase(entry, index) {
  const raw = entry && typeof entry === "object" ? entry : {};
  let source = raw;
  let error = raw.error ?? null;
  if (raw.status === "fulfilled") {
    source = raw.value && typeof raw.value === "object" ? raw.value : {};
    error = source.error ?? raw.error ?? null;
  } else if (raw.status === "rejected") {
    source = raw.value && typeof raw.value === "object" ? raw.value : {};
    error = raw.reason ?? source.error ?? raw.error ?? "Unknown error";
  }
  const projectId = String(source.projectId || raw.projectId || `project-${index + 1}`);
  const projectName = source.projectName || raw.projectName || projectId;
  const projectCtx = source.projectCtx || raw.projectCtx || null;
  let queue = source.queue && typeof source.queue === "object" ? source.queue : null;
  if (!queue && source.snapshot && typeof source.snapshot === "object") {
    try {
      queue = normalizeSnapshotBase(source.snapshot);
    } catch (err) {
      queue = null;
      if (!error) error = err?.message || String(err);
    }
  }
  const queueRunner = queue?.runner || null;
  // A fetched binary runner does not carry live state; only a snapshot runner does.
  const sourceRunner =
    source.runner && typeof source.runner === "object" && ("active" in source.runner || "lock_held" in source.runner)
      ? source.runner
      : null;
  return {
    projectId,
    projectName,
    projectCtx,
    color: source.color || raw.color || projectColorFor(projectId),
    queue,
    runner: queueRunner || sourceRunner || null,
    envs: Array.isArray(source.envs) ? source.envs : queue?.envs,
    formulas: Array.isArray(source.formulas) ? source.formulas : queue?.formulas,
    error: error ? String(error?.message ?? error) : null,
  };
}

/**
 * Merges per-project normalized queues into the single queue shape the panel
 * already renders.
 *
 * Every item gets a namespaced `id`/`uid` of `${projectId}::${rawId}` so two
 * projects that both have `rsc-1` cannot collide in `selectedId`, list keys or
 * the Inspector. `rawId`, `beadId` and `taskId` stay untouched, and each item
 * carries `projectId` / `projectName` / `projectColor` / `projectCtx` so actions
 * and detail fetches route to the owning project's DB and config.
 *
 * `projectResults` accepts either plain entries (`{ projectId, projectName,
 * projectCtx, queue | snapshot, error }`) or Promise.allSettled results.
 */
export function isClosedQueueItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.column === "closed") return true;
  return !item.column && (item.bdStatus === "closed" || item.status === "closed");
}

export function buildMultiProjectBase(projectResults) {
  const results = (Array.isArray(projectResults) ? projectResults : []).map((entry, index) =>
    normalizeProjectResultBase(entry, index),
  );

  let omittedTotalSum = 0;
  let omittedNonEphSum = 0;
  let anyTruncated = false;

  const projects = results.map((result) => {
    const projectItems = Array.isArray(result.queue?.items) ? result.queue.items : [];
    const closedCounts = normalizeClosedCounts(result.queue?.closedCounts);
    omittedTotalSum += closedCounts.omittedTotal;
    omittedNonEphSum += closedCounts.omittedNonEphemeral;
    if (closedCounts.truncated) anyTruncated = true;

    const stats =
      result.queue?.staticStats || computeStatsSinglePass(projectItems, closedCounts);
    const { all, nonEphemeral, nonDeferred, nonEphemeralNonDeferred } = stats;
    return {
      id: result.projectId,
      name: result.projectName,
      color: result.color,
      ctx: result.projectCtx,
      runner:
        result.runner ||
        result.queue?.runner || { lock_path: "", lock_held: false, active: false },
      envs: Array.isArray(result.envs) ? result.envs : [],
      formulas: Array.isArray(result.formulas) ? result.formulas : [],
      error: result.error,
      closedCounts,
      // Keep the original fields as the all-items view used by older callers.
      itemCount: all.total,
      openItemCount: all.open,
      closedItemCount: all.closed,
      nonEphemeralItemCount: nonEphemeral.total,
      nonEphemeralOpenItemCount: nonEphemeral.open,
      nonEphemeralClosedItemCount: nonEphemeral.closed,
      nonDeferredStats: nonDeferred,
      nonEphemeralNonDeferredStats: nonEphemeralNonDeferred,
    };
  });

  const itemsWithEnv = [];
  const itemsByRaw = new Map();
  const epics = [];

  for (const result of results) {
    const queue = result.queue;
    if (!queue) continue;
    const base = {
      projectId: result.projectId,
      projectName: result.projectName,
      projectColor: result.color,
      projectCtx: result.projectCtx || null,
    };
    const projectNameLower = String(result.projectName || "").toLowerCase();
    const queueItems = queue.items || [];
    const queueEnvObjs = queue._itemEnvObjs || queue._base?._itemEnvObjs || null;
    const queueStaticSigs = queue._itemStaticSigs || queue._base?._itemStaticSigs || null;
    const byRaw = new Map();
    for (let i = 0; i < queueItems.length; i += 1) {
      const item = queueItems[i];
      const rawId = item.id;
      const uid = `${result.projectId}::${rawId}`;
      const merged = {
        ...item,
        ...base,
        id: uid,
        uid,
        rawId,
        epicId: item.epicId ? `${result.projectId}::${item.epicId}` : null,
        epicRawId: item.epicRawId || item.epicId || null,
        epicTitle: item.epicTitle || "",
      };
      if (item._searchText && projectNameLower) {
        merged._searchText = `${item._searchText} ${projectNameLower}`;
      } else {
        merged._searchText = (item._searchText || projectNameLower || "").toLowerCase();
      }
      const envObj = queueEnvObjs ? queueEnvObjs[i] || null : null;
      const staticSig =
        queueStaticSigs && queueStaticSigs[i] ? queueStaticSigs[i] : buildStaticLiveSig(merged);
      itemsWithEnv.push({ item: merged, envObj, staticSig });
      byRaw.set(rawId, merged);
      itemsByRaw.set(uid, merged);
    }
    for (const epic of queue.epics || []) {
      const rawEpicId = epic.id;
      const uid = `${result.projectId}::${rawEpicId}`;
      const mergedEpic = {
        ...epic,
        ...base,
        id: uid,
        uid,
        rawId: rawEpicId,
        children: (epic.children || []).map((child) => byRaw.get(child.id) || child),
      };
      epics.push(mergedEpic);
      if (!itemsByRaw.has(uid)) {
        itemsByRaw.set(uid, {
          ...base,
          id: uid,
          uid,
          rawId: rawEpicId,
          beadId: rawEpicId,
          taskId: null,
          title: mergedEpic.title,
          body: mergedEpic.description || "",
          description: mergedEpic.description || "",
          acceptanceCriteria: mergedEpic.acceptanceCriteria || "",
          notes: mergedEpic.issue?.notes || "",
          closeReason: mergedEpic.issue?.close_reason || "",
          priority: mergedEpic.priority,
          issueType: "epic",
          status: mergedEpic.status,
          bdStatus: mergedEpic.status,
          column: mergedEpic.status === "closed" ? "closed" : "ready",
          labels: mergedEpic.labels || [],
          parent: mergedEpic.issue?.parent || null,
          blockedBy: [],
          blocks: [],
          children: mergedEpic.children,
          epicCounts: mergedEpic.counts,
          epicProgress: mergedEpic.progress,
          issue: mergedEpic.issue,
        });
      }
    }
  }

  itemsWithEnv.sort((a, b) => compareQueueItems(a.item, b.item));
  const sorted = new Array(itemsWithEnv.length);
  const itemEnvObjs = new Array(itemsWithEnv.length);
  const itemStaticSigs = new Array(itemsWithEnv.length);
  const liveCandidateIndices = [];
  const columns = {
    ready: [],
    queue: [],
    running: [],
    action: [],
    review: [],
    closed: [],
  };
  const beadColumns = {
    backlog: [],
    ready: [],
    in_progress: [],
    blocked: [],
    closed: [],
  };
  for (let i = 0; i < itemsWithEnv.length; i += 1) {
    const entry = itemsWithEnv[i];
    const item = entry.item;
    sorted[i] = item;
    itemEnvObjs[i] = entry.envObj;
    itemStaticSigs[i] = entry.staticSig;
    if (item.hcAddress || (Array.isArray(item.steps) && item.steps.some((s) => Boolean(s.hcAddress)))) {
      liveCandidateIndices.push(i);
    }
    if (columns[item.column]) columns[item.column].push(item);
    if (item.beadId && item.beadColumn && beadColumns[item.beadColumn]) {
      beadColumns[item.beadColumn].push(item);
    }
  }

  // Environments merge by name; capacity is summed across projects and the
  // per-project split stays available for tooltips.
  const envsByName = new Map();
  for (const result of results) {
    for (const env of result.queue?.envs || []) {
      if (!env?.name) continue;
      const counts = {
        maxRunning: env.maxRunning ?? 0,
        runningWorkSteps: env.runningWorkSteps ?? 0,
      };
      const existing = envsByName.get(env.name);
      if (!existing) {
        envsByName.set(env.name, {
          ...env,
          byProject: { [result.projectId]: counts },
        });
      } else {
        existing.runningWorkSteps += counts.runningWorkSteps;
        existing.maxRunning = Math.max(existing.maxRunning || 0, counts.maxRunning || 0);
        existing.byProject[result.projectId] = counts;
      }
    }
  }
  const envs = [...envsByName.values()];

  const formulasSeen = new Set();
  const formulas = [];
  for (const result of results) {
    for (const formula of result.queue?.formulas || []) {
      const name = typeof formula === "string" ? formula : formula?.name;
      if (!name || formulasSeen.has(name)) continue;
      formulasSeen.add(name);
      formulas.push(formula);
    }
  }

  const tagProject = (result, payload) => ({
    ...payload,
    projectId: result.projectId,
    projectName: result.projectName,
    projectColor: result.color,
  });
  const events = [];
  const mirrorIntegrations = [];
  const intakePreview = [];
  for (const result of results) {
    for (const ev of result.queue?.events || []) events.push(tagProject(result, ev));
    for (const mi of result.queue?.mirrorIntegrations || []) {
      mirrorIntegrations.push(tagProject(result, mi));
    }
    for (const plan of result.queue?.intakePreview || []) {
      intakePreview.push(tagProject(result, plan));
    }
  }
  events.sort((a, b) => eventSortMs(b) - eventSortMs(a));
  mirrorIntegrations.sort((a, b) => eventSortMs(b) - eventSortMs(a));

  const runnerPerProject = results.map((result) => {
    const runner = result.runner || result.queue?.runner || {};
    return {
      projectId: result.projectId,
      projectName: result.projectName,
      color: result.color,
      active: Boolean(runner.active ?? runner.lock_held),
      lockHeld: Boolean(runner.lock_held),
      pid: runner.pid ?? null,
      mode: runner.mode || "",
      db: runner.db || result.projectCtx?.db || "",
      logPath: runner.log_path || "",
      error: result.error,
    };
  });
  const activeCount = runnerPerProject.filter((entry) => entry.active).length;
  const activeRunner = runnerPerProject.find((entry) => entry.active) || null;
  const runner =
    results.length > 1
      ? {
          active: activeCount > 0,
          lock_held: runnerPerProject.some((entry) => entry.lockHeld),
          activeCount,
          total: runnerPerProject.length,
          perProject: runnerPerProject,
          db: activeRunner?.db || runnerPerProject[0]?.db || "",
          pid: activeRunner?.pid ?? null,
          mode: activeRunner?.mode || "",
          log_path: activeRunner?.logPath || "",
        }
      : firstRunner(results[0]);

  const generatedAt =
    results
      .map((result) => result.queue?.generatedAt)
      .filter(Boolean)
      .sort()
      .pop() || null;
  const errors = results.map((result) => result.error).filter(Boolean);
  const bdErrors = results
    .map((result) =>
      result.queue?.bdError ? `${result.projectName}: ${result.queue.bdError}` : null,
    )
    .filter(Boolean);
  const mirror =
    results
      .map((result) => result.queue?.mirror)
      .find((value) => value && Object.keys(value).length > 0) || {};

  return {
    items: sorted,
    itemsById: itemsByRaw,
    columns,
    beadColumns,
    epics,
    envs,
    envsByName,
    defaultEnv: results.map((result) => result.queue?.defaultEnv).find(Boolean) || "local",
    formulas,
    mirror,
    mirrorIntegrations,
    events,
    intakePreview,
    bdAvailable: results.some((result) => Boolean(result.queue?.bdAvailable)),
    bdError: bdErrors.length > 0 ? bdErrors.join(" · ") : null,
    runner,
    paths: {},
    generatedAt,
    projects,
    closedCounts: {
      omittedTotal: omittedTotalSum,
      omittedNonEphemeral: omittedNonEphSum,
      truncated: anyTruncated,
    },
    panelMode: results.length > 1 ? PANEL_MODE_MULTI : PANEL_MODE_SINGLE,
    error:
      errors.length > 0 && results.every((result) => !result.queue) ? errors.join(" | ") : null,
    _itemEnvObjs: itemEnvObjs,
    _itemStaticSigs: itemStaticSigs,
    _liveCandidateIndices: liveCandidateIndices,
  };
}

export function projectMultiProjectLive(multiBase, herdrLive = {}, prevQueue = null) {
  if (!multiBase) return null;
  return applyLiveProjection(multiBase, herdrLive, null, prevQueue);
}

export function mergeNormalizedQueues(projectResults, herdrLive = {}) {
  const base = buildMultiProjectBase(projectResults);
  return projectMultiProjectLive(base, herdrLive, null);
}

function firstRunner(result) {
  if (!result) return { lock_path: "", lock_held: false, active: false };
  if (result.runner) return result.runner;
  return result.queue?.runner || { lock_path: "", lock_held: false, active: false };
}

export function countPendingCleanups(items = [], projectFilter = "all") {
  let total = 0;
  for (const item of items || []) {
    if (projectFilter && projectFilter !== "all" && item?.projectId && item.projectId !== projectFilter) {
      continue;
    }
    total += item?.pendingCleanupCount || 0;
  }
  return total;
}

export function normalizeCleanPreview(raw) {
  if (!raw) return { actions: [], skipped: [], errors: [], empty: true };
  if (Array.isArray(raw)) {
    return { actions: raw, skipped: [], errors: [], empty: raw.length === 0 };
  }
  const actions = [];
  if (Array.isArray(raw.actions)) {
    actions.push(...raw.actions);
  } else {
    for (const term of raw.terminals ?? []) {
      actions.push({ kind: "kill_terminal", ...term });
    }
    for (const wt of raw.worktrees ?? []) {
      actions.push({ kind: "remove_worktree", ...wt });
    }
    for (const sc of raw.sidecars ?? []) {
      actions.push({ kind: "delete_sidecar", ...sc });
    }
  }
  const skipped = Array.isArray(raw.skipped) ? raw.skipped : [];
  const errors = Array.isArray(raw.errors) ? raw.errors : raw.error ? [raw.error] : [];
  return {
    actions,
    skipped,
    errors,
    empty: actions.length === 0 && skipped.length === 0 && errors.length === 0,
    raw,
  };
}
