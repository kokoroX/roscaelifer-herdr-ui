import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const execCalls = [];
const notifications = [];

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "herdr:defer-mock", shortCircuit: true };
    if (specifier === "gpui-kit") return { url: "gpui-kit:defer-mock", shortCircuit: true };
    if (specifier === "gpui-base") return { url: "gpui-base:defer-mock", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr:defer-mock") {
      return {
        format: "module",
        source: `
          export const exec = async (cmd, args, opts) => {
            globalThis.__deferTestExecCalls.push({ cmd, args, opts });
            return { code: 0, stdout: "", stderr: "" };
          };
          export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
          export const checking = () => true;
          export const home = () => "/home/tester";
          export const focused = () => null;
          export const panes = () => [];
          export const spaces = () => [];
          export const readTextFile = async () => null;
          export const run = () => null;
          export const notify = (msg) => { globalThis.__deferTestNotifications.push(msg); };
          export const agents = () => [];
          export const terminals = () => [];
          export const settings = () => ({});
          export const theme = () => ({
            background: "#111111",
            surface: "#181818",
            chrome: "#1a1a1a",
            raised: "#222222",
            selected: "#282828",
            hover: "#2c2c2c",
            border: "#333333",
            input: "#444444",
            foreground: "#eeeeee",
            muted: "#aaaaaa",
            dim: "#777777",
            accent: "#5599ff",
            accent_foreground: "#ffffff",
            solid: "#ffffff",
            solid_foreground: "#000000",
            working: "#22aa66",
            blocked: "#ee6644",
            done: "#33bb77",
            idle: "#888888",
            ansi1: "#ee4444",
            ansi2: "#33bb77",
            ansi3: "#eebb44",
            ansi5: "#8b7cf6",
          });
        `,
        shortCircuit: true,
      };
    }
    if (url === "gpui-kit:defer-mock" || url === "gpui-base:defer-mock") {
      return {
        format: "module",
        source: `
          function makeEl(kind, initialId = null) {
            const node = {
              kind,
              _id: initialId,
              _children: [],
              _onClick: null,
              _isDisabled: false,
              _textColor: null,
              _bg: null,
              _borderColor: null,
              _opacity: null,
            };
            const proxy = new Proxy(node, {
              get(target, prop) {
                if (prop in target) return target[prop];
                if (prop === "child") {
                  return (c) => {
                    if (c !== null && c !== undefined) target._children.push(c);
                    return proxy;
                  };
                }
                if (prop === "children") {
                  return (arr) => {
                    if (Array.isArray(arr)) {
                      for (const c of arr) {
                        if (c !== null && c !== undefined) target._children.push(c);
                      }
                    }
                    return proxy;
                  };
                }
                if (prop === "when") {
                  return (cond, fn) => {
                    if (cond && typeof fn === "function") fn(proxy);
                    return proxy;
                  };
                }
                if (prop === "on_click") {
                  return (fn) => {
                    target._onClick = fn;
                    return proxy;
                  };
                }
                if (prop === "disabled") {
                  return (v) => {
                    target._isDisabled = Boolean(v);
                    return proxy;
                  };
                }
                if (prop === "id") {
                  return (v) => {
                    target._id = v;
                    return proxy;
                  };
                }
                if (prop === "text_color") {
                  return (v) => {
                    target._textColor = v;
                    return proxy;
                  };
                }
                if (prop === "bg") {
                  return (v) => {
                    target._bg = v;
                    return proxy;
                  };
                }
                if (prop === "border_color") {
                  return (v) => {
                    target._borderColor = v;
                    return proxy;
                  };
                }
                if (prop === "opacity") {
                  return (v) => {
                    target._opacity = v;
                    return proxy;
                  };
                }
                return () => proxy;
              },
            });
            return proxy;
          }
          function stub(arg) {
            return makeEl("el", typeof arg === "string" ? arg : null);
          }
          stub.new = (arg) => makeEl("widget", typeof arg === "string" ? arg : null);
          stub.html = (arg) => makeEl("widget", typeof arg === "string" ? arg : null);
          stub.markdown = (arg) => makeEl("widget", typeof arg === "string" ? arg : null);
          stub.vertical = (arg) => makeEl("widget", typeof arg === "string" ? arg : null);
          stub.horizontal = (arg) => makeEl("widget", typeof arg === "string" ? arg : null);
          export const div = stub;
          export const svg = stub;
          export const list = stub;
          export const v_flex = stub;
          export const h_flex = stub;
          export const Checkbox = stub;
          export const InputState = stub;
          export const Input = stub;
          export const Button = stub;
          export const Switch = stub;
          export const Tabs = stub;
          export const Tab = stub;
          export const Progress = stub;
          export const ProgressTrack = stub;
          export const ProgressIndicator = stub;
          export const ScrollHandle = stub;
          export const Scrollbar = stub;
          export const TextView = stub;
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

globalThis.__deferTestExecCalls = execCalls;
globalThis.__deferTestNotifications = notifications;

const { createActions } = await import("../mods/roscaelifer-queue/actions.js");
const { InspectorController } = await import("../mods/roscaelifer-queue/inspector.js");
const { BoardController } = await import("../mods/roscaelifer-queue/board.js");

function collectElementsById(root, out = new Map()) {
  if (!root || typeof root !== "object") return out;
  if (root._id) out.set(root._id, root);
  if (Array.isArray(root._children)) {
    for (const child of root._children) {
      collectElementsById(child, out);
    }
  }
  return out;
}

const dummyCx = {
  notify() {},
  stop_propagation() {},
};

test("actions.deferBead and undeferBead invoke bd-exec with expected arguments and refresh", async () => {
  execCalls.length = 0;
  notifications.length = 0;
  let refreshed = 0;

  const ctx = {
    repo: "/tmp/test-repo",
    bdDir: "/tmp/test-repo/.beads",
  };
  const actions = createActions({
    getCtx: () => ctx,
    onRefresh: async () => {
      refreshed += 1;
    },
  });

  await actions.deferBead("jkr-lysl.13", null, ctx);
  await actions.undeferBead("jkr-lysl.13", null, ctx);

  const bdExecCalls = execCalls.filter((c) => Array.isArray(c.args) && c.args[0] === "bd-exec");
  assert.equal(bdExecCalls.length, 2);
  assert.deepEqual(bdExecCalls[0].args, [
    "bd-exec",
    "--bd-dir",
    "/tmp/test-repo/.beads",
    "--",
    "update",
    "jkr-lysl.13",
    "--status",
    "deferred",
  ]);
  assert.deepEqual(bdExecCalls[1].args, [
    "bd-exec",
    "--bd-dir",
    "/tmp/test-repo/.beads",
    "--",
    "update",
    "jkr-lysl.13",
    "--status",
    "open",
    "--defer",
    "",
  ]);
  assert.equal(refreshed, 2);
});

test("InspectorController renders Defer / Undefer / Close / Reopen according to bead status and task activity", () => {
  const inspector = new InspectorController(dummyCx);
  const deferredCalls = [];
  const undeferCalls = [];
  const actions = {
    isBusy: () => false,
    deferBead: (id, _cx, ctx) => deferredCalls.push({ id, ctx }),
    undeferBead: (id, _cx, ctx) => undeferCalls.push({ id, ctx }),
    closeBead: () => {},
    reopenBead: () => {},
  };

  // 1. Open non-active bead
  const openTree = inspector.render(
    {
      item: {
        id: "jkr-lysl.13",
        beadId: "jkr-lysl.13",
        title: "Open bead",
        bdStatus: "open",
        labels: ["architecture", "backend"],
      },
      actions,
      ctx: { repo: "/tmp/repo" },
    },
    dummyCx,
  );
  const openIds = collectElementsById(openTree);
  assert.ok(openIds.has("insp-act-defer-bead"), "open bead should show Defer");
  assert.ok(openIds.get("insp-act-defer-bead")._children.includes("Defer"));
  assert.ok(openIds.has("insp-act-close-bead"), "open bead should show Close");
  assert.ok(openIds.get("insp-act-close-bead")._children.includes("Close"));
  assert.equal(openIds.get("insp-act-close-bead")._textColor, "#8b7cf6");
  assert.equal(openIds.get("insp-act-close-bead")._bg, "#8b7cf618");
  assert.equal(openIds.get("insp-act-close-bead")._borderColor, "#8b7cf655");
  assert.ok(!openIds.has("insp-act-undefer-bead"), "open bead should not show Undefer");
  const inspRscGroup = collectElementsById(openIds.get("insp-actions-roscaelifer"));
  assert.ok(inspRscGroup.has("insp-act-enqueue"));
  assert.ok(inspRscGroup.has("insp-act-dispatch"));
  assert.ok(!inspRscGroup.has("insp-act-defer-bead"));
  assert.ok(!inspRscGroup.has("insp-act-close-bead"));
  const inspBeadGroup = collectElementsById(openIds.get("insp-actions-bead"));
  assert.ok(inspBeadGroup.has("insp-act-defer-bead"));
  assert.ok(inspBeadGroup.has("insp-act-close-bead"));
  assert.ok(!inspBeadGroup.has("insp-act-enqueue"));
  assert.ok(!inspBeadGroup.has("insp-act-dispatch"));
  openIds.get("insp-act-defer-bead")._onClick({}, dummyCx);
  assert.equal(deferredCalls.length, 1);
  assert.equal(deferredCalls[0].id, "jkr-lysl.13");

  // 2. Deferred bead
  const deferredTree = inspector.render(
    {
      item: {
        id: "jkr-lysl.13",
        beadId: "jkr-lysl.13",
        title: "Deferred bead",
        bdStatus: "deferred",
        beadColumn: "backlog",
        labels: [],
      },
      actions,
      ctx: { repo: "/tmp/repo" },
    },
    dummyCx,
  );
  const deferredIds = collectElementsById(deferredTree);
  assert.ok(deferredIds.has("insp-act-undefer-bead"), "deferred bead should show Undefer");
  assert.ok(deferredIds.get("insp-act-undefer-bead")._children.includes("Undefer"));
  assert.ok(deferredIds.has("insp-act-close-bead"), "deferred bead should show Close");
  assert.ok(deferredIds.get("insp-act-close-bead")._children.includes("Close"));
  assert.ok(!deferredIds.has("insp-act-defer-bead"), "deferred bead should not show Defer");
  deferredIds.get("insp-act-undefer-bead")._onClick({}, dummyCx);
  assert.equal(undeferCalls.length, 1);
  assert.equal(undeferCalls[0].id, "jkr-lysl.13");

  // 3. Closed bead
  const closedTree = inspector.render(
    {
      item: {
        id: "jkr-lysl.13",
        beadId: "jkr-lysl.13",
        title: "Closed bead",
        bdStatus: "closed",
        labels: [],
      },
      actions,
      ctx: { repo: "/tmp/repo" },
    },
    dummyCx,
  );
  const closedIds = collectElementsById(closedTree);
  assert.ok(closedIds.has("insp-act-reopen-bead"), "closed bead should show Reopen");
  assert.ok(closedIds.get("insp-act-reopen-bead")._children.includes("Reopen"));
  assert.ok(!closedIds.has("insp-act-defer-bead"), "closed bead should not show Defer");
  assert.ok(!closedIds.has("insp-act-undefer-bead"), "closed bead should not show Undefer");

  // 4. Active-task bead
  const activeTree = inspector.render(
    {
      item: {
        id: "jkr-lysl.13",
        beadId: "jkr-lysl.13",
        taskId: "t-1",
        taskStatus: "active",
        title: "Active bead",
        bdStatus: "in_progress",
        labels: ["roscaelifer"],
      },
      actions,
      ctx: { repo: "/tmp/repo" },
    },
    dummyCx,
  );
  const activeIds = collectElementsById(activeTree);
  assert.ok(!activeIds.has("insp-act-defer-bead"), "active-task bead should not show Defer");
});

test("BoardController.renderCardActions omits Defer / Undefer from outer cards and keeps Reopen on closed cards", () => {
  const board = new BoardController(dummyCx);
  const t = {
    raised: "#222",
    foreground: "#eee",
    muted: "#aaa",
    border: "#333",
    solid: "#fff",
    solid_foreground: "#000",
    accent: "#59f",
    ansi1: "#e44",
    ansi3: "#eb4",
    blocked: "#e64",
  };
  const actions = {
    isBusy: () => false,
    deferBead: () => {},
    undeferBead: () => {},
    reopenBead: () => {},
  };

  // Beads mode
  board.mode = "beads";
  const beadsOpen = collectElementsById(
    board.renderCardActions(
      { id: "b-1", beadId: "b-1", bdStatus: "open", labels: [] },
      { actions, onOpenDialog: () => {} },
      t,
    ),
  );
  assert.ok(!beadsOpen.has("act-defer-b-1"));
  assert.ok(!beadsOpen.has("act-undefer-b-1"));
  const beadsOpenRsc = collectElementsById(beadsOpen.get("card-acts-rsc-b-1"));
  assert.ok(beadsOpenRsc.has("act-queue-b-1"));

  const beadsDeferred = collectElementsById(
    board.renderCardActions(
      { id: "b-2", beadId: "b-2", bdStatus: "deferred", beadColumn: "backlog", labels: [] },
      { actions, onOpenDialog: () => {} },
      t,
    ),
  );
  assert.ok(!beadsDeferred.has("act-undefer-b-2"));
  assert.ok(!beadsDeferred.has("act-defer-b-2"));

  // Roscaelifer mode (ready & closed columns)
  board.mode = "roscaelifer";
  const rscOpen = collectElementsById(
    board.renderCardActions(
      { id: "r-1", beadId: "r-1", column: "ready", bdStatus: "open", labels: [] },
      { actions, onOpenDialog: () => {} },
      t,
    ),
  );
  assert.ok(!rscOpen.has("act-defer-ready-r-1"));
  assert.ok(!rscOpen.has("act-undefer-ready-r-1"));
  const rscOpenRsc = collectElementsById(rscOpen.get("card-acts-rsc-r-1"));
  assert.ok(rscOpenRsc.has("act-q-r-1"));

  const rscDeferred = collectElementsById(
    board.renderCardActions(
      { id: "r-2", beadId: "r-2", column: "ready", bdStatus: "deferred", labels: [] },
      { actions, onOpenDialog: () => {} },
      t,
    ),
  );
  assert.ok(!rscDeferred.has("act-undefer-ready-r-2"));
  assert.ok(!rscDeferred.has("act-defer-ready-r-2"));

  const rscClosed = collectElementsById(
    board.renderCardActions(
      { id: "r-3", beadId: "r-3", column: "closed", bdStatus: "closed", labels: [] },
      { actions, onOpenDialog: () => {} },
      t,
    ),
  );
  const rscClosedBead = collectElementsById(rscClosed.get("card-acts-bead-r-3"));
  assert.ok(rscClosedBead.has("act-reopen-r-3"));
});

test("InspectorController grays out closed epic children and closed status badge", () => {
  const inspector = new InspectorController(dummyCx);
  const tree = inspector.render(
    {
      item: {
        id: "jkr-0u49",
        beadId: "jkr-0u49",
        issueType: "epic",
        title: "Epic item",
        bdStatus: "open",
        labels: [],
        children: [
          {
            id: "jkr-0u49.1",
            rawId: "jkr-0u49.1",
            beadId: "jkr-0u49.1",
            priority: 0,
            title: "Closed child",
            bdStatus: "closed",
            status: "closed",
          },
          {
            id: "jkr-0u49.8",
            rawId: "jkr-0u49.8",
            beadId: "jkr-0u49.8",
            priority: 1,
            title: "Open child",
            bdStatus: "open",
            status: "open",
          },
        ],
      },
      actions: { isBusy: () => false },
      ctx: { repo: "/tmp/repo" },
    },
    dummyCx,
  );
  const ids = collectElementsById(tree);
  const closedRow = ids.get("insp-epic-child-jkr-0u49.1");
  assert.ok(closedRow, "closed child row should render");
  assert.equal(closedRow._opacity, 0.68);
  const [closedPrio, closedId, closedTitle, closedStatus] = closedRow._children;
  assert.equal(closedPrio._textColor, "#777777");
  assert.equal(closedId._textColor, "#aaaaaa");
  assert.equal(closedTitle._textColor, "#aaaaaa");
  assert.equal(closedStatus._textColor, "#777777");
  assert.notEqual(closedStatus._textColor, "#33bb77");

  const openRow = ids.get("insp-epic-child-jkr-0u49.8");
  assert.ok(openRow, "open child row should render");
  assert.equal(openRow._opacity, null);
  const [openPrio, openId, openTitle, openStatus] = openRow._children;
  assert.equal(openPrio._textColor, "#ee4444");
  assert.equal(openId._textColor, "#5599ff");
  assert.equal(openTitle._textColor, "#eeeeee");
  assert.equal(openStatus._textColor, "#33bb77");
});
