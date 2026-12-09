import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "herdr:mock", shortCircuit: true };
    if (specifier === "gpui-kit") return { url: "gpui-kit:mock", shortCircuit: true };
    if (specifier === "gpui-base") return { url: "gpui-base:mock", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr:mock") {
      return {
        format: "module",
        source: `
          export const exec = () => ({ code: 0, stdout: "", stderr: "" });
          export const checking = () => true;
          export const watch = () => ({ cancel() {} });
          export const home = () => "/tmp";
          export const cwd = () => "/tmp";
          export const setShared = () => {};
          export const shared = () => undefined;
          export const openOverlay = () => {};
          export const closeOverlay = () => {};
          export const focused = () => null;
          export const panes = () => [];
          export const readTextFile = async () => "";
          export const pickFolder = async () => null;
          export const props = () => ({});
          export const spaces = () => [];
          export const theme = () => ({});
        `,
        shortCircuit: true,
      };
    }
    if (url === "gpui-kit:mock" || url === "gpui-base:mock") {
      return { format: "module", source: "export const div = () => ({});", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { normalizeQueue, countPendingCleanups, normalizeCleanPreview } = await import(
  "../mods/roscaelifer-queue/store.js"
);

test("normalizeQueue treats authoritative task.pending_cleanups as truth over stale sidecars", () => {
  const queue = normalizeQueue({
    tasks: [
      {
        id: "task-act",
        title: "active task with stale sidecar",
        status: "active",
        pending_cleanups: [],
        steps: [{ step_id: "implement", kind: "work", status: "done" }],
      },
      {
        id: "task-leg",
        title: "legacy task without pending_cleanups field",
        status: "cancelled",
        steps: [{ step_id: "implement", kind: "work", status: "cancelled" }],
      },
    ],
    sidecars: [
      {
        marker: "[roscaelifer:task-act/implement#1]",
        pane_id: "t1",
        pending_cleanup: true,
      },
      {
        marker: "[roscaelifer:task-leg/implement#1]",
        pane_id: "t2",
        pending_cleanup: true,
      },
    ],
  });

  const activeItem = queue.items.find((i) => i.taskId === "task-act");
  const legacyItem = queue.items.find((i) => i.taskId === "task-leg");
  assert.equal(activeItem.pendingCleanup, false);
  assert.equal(activeItem.pendingCleanupCount, 0);
  assert.equal(legacyItem.pendingCleanup, true);
  assert.equal(legacyItem.pendingCleanupCount, 1);
});

test("countPendingCleanups scopes by projectFilter", () => {
  const items = [
    { id: "a", projectId: "proj-a", pendingCleanupCount: 2 },
    { id: "b", projectId: "proj-b", pendingCleanupCount: 3 },
  ];
  assert.equal(countPendingCleanups(items, "all"), 5);
  assert.equal(countPendingCleanups(items, "proj-a"), 2);
  assert.equal(countPendingCleanups(items, "proj-b"), 3);
  assert.equal(countPendingCleanups(items, "proj-c"), 0);
});

test("normalizeCleanPreview parses actions, skipped, and errors", () => {
  const empty = normalizeCleanPreview({ dry_run: true, all_pending: true, actions: [] });
  assert.equal(empty.empty, true);
  assert.deepEqual(empty.actions, []);
  assert.deepEqual(empty.skipped, []);

  const skippedOnly = normalizeCleanPreview({
    dry_run: true,
    all_pending: true,
    actions: [],
    skipped: [{ marker: "[roscaelifer:t1/impl#1]", pane_id: "t1", reason: "active" }],
  });
  assert.equal(skippedOnly.empty, false);
  assert.equal(skippedOnly.actions.length, 0);
  assert.equal(skippedOnly.skipped.length, 1);

  const withErrors = normalizeCleanPreview({ actions: [], error: "boom" });
  assert.equal(withErrors.empty, false);
  assert.deepEqual(withErrors.errors, ["boom"]);
});
