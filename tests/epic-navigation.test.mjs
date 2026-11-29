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
          export const home = () => "/home/tester";
          export const focused = () => null;
          export const panes = () => [];
          export const spaces = () => [];
          export const readTextFile = async () => null;
          export const run = () => null;
          export const notify = () => null;
          export const agents = () => [];
          export const terminals = () => [];
          export const settings = () => ({});
          export const theme = () => ({});
        `,
        shortCircuit: true,
      };
    }
    if (url === "gpui-kit:mock" || url === "gpui-base:mock") {
      return {
        format: "module",
        source: `
          function stub() { return {}; }
          stub.new = () => ({ on() {}, value: () => "", set_value() {}, focus() {} });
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
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const store = await import("../mods/roscaelifer-queue/store.js");
const depsMod = await import("../mods/roscaelifer-queue/deps.js");

test("normalizeQueue sets epicId/epicTitle and hydrates epic entries in itemsById", () => {
  const queue = store.normalizeQueue({
    config: { default_env: "local", envs: [{ name: "local", kind: "local" }] },
    tasks: [],
    bd: {
      available: true,
      ready_ids: ["rsc-ep.1", "rsc-other"],
      issues: [
        {
          id: "rsc-ep",
          title: "Epic Title",
          description: "Epic desc",
          acceptance_criteria: "Epic ac",
          notes: "Epic notes",
          status: "open",
          priority: 1,
          issue_type: "epic",
          labels: ["focus"],
        },
        {
          id: "rsc-ep.1",
          title: "Child by dot prefix",
          status: "open",
          priority: 2,
          issue_type: "task",
        },
        {
          id: "rsc-other",
          title: "Child by parent field",
          parent: "rsc-ep",
          status: "closed",
          priority: 2,
          issue_type: "task",
        },
      ],
    },
  });

  const c1 = queue.itemsById.get("rsc-ep.1");
  const c2 = queue.itemsById.get("rsc-other");
  assert.equal(c1.epicId, "rsc-ep");
  assert.equal(c1.epicRawId, "rsc-ep");
  assert.equal(c1.epicTitle, "Epic Title");
  assert.equal(c2.epicId, "rsc-ep");
  assert.equal(c2.epicTitle, "Epic Title");
  assert.ok(c1._searchText.includes("rsc-ep"));

  const epicItem = queue.itemsById.get("rsc-ep");
  assert.equal(epicItem.issueType, "epic");
  assert.equal(epicItem.description, "Epic desc");
  assert.equal(epicItem.acceptanceCriteria, "Epic ac");
  assert.equal(epicItem.notes, "Epic notes");
  assert.equal(epicItem.children.length, 2);
  assert.equal(epicItem.epicCounts.total, 2);
});

test("buildMultiProjectBase namespaces epicId and DepsController matches children across projects", () => {
  const snapA = {
    config: { default_env: "local", envs: [{ name: "local", kind: "local" }] },
    tasks: [],
    bd: {
      available: true,
      ready_ids: ["alpha-1.1"],
      issues: [
        { id: "alpha-1", title: "Alpha Epic", description: "Alpha desc", status: "open", priority: 1, issue_type: "epic" },
        { id: "alpha-1.1", title: "Alpha Child", parent: "alpha-1", status: "open", priority: 2, issue_type: "task" },
      ],
    },
  };
  const snapB = {
    config: { default_env: "local", envs: [{ name: "local", kind: "local" }] },
    tasks: [],
    bd: {
      available: true,
      ready_ids: ["beta-1.1"],
      issues: [
        { id: "beta-1", title: "Beta Epic", description: "Beta desc", status: "open", priority: 1, issue_type: "epic" },
        { id: "beta-1.1", title: "Beta Child", parent: "beta-1", status: "open", priority: 2, issue_type: "task" },
      ],
    },
  };

  const base = store.buildMultiProjectBase([
    { projectId: "alpha", projectName: "Alpha", color: "#5b9dff", projectCtx: { projectId: "alpha" }, snapshot: snapA, runner: null, error: null },
    { projectId: "beta", projectName: "Beta", color: "#f0a44a", projectCtx: { projectId: "beta" }, snapshot: snapB, runner: null, error: null },
  ]);
  const multi = store.projectMultiProjectLive(base, {});

  const childA = multi.itemsById.get("alpha::alpha-1.1");
  assert.equal(childA.epicId, "alpha::alpha-1");
  assert.equal(childA.epicRawId, "alpha-1");
  assert.equal(childA.epicTitle, "Alpha Epic");

  const epicA = multi.itemsById.get("alpha::alpha-1");
  assert.equal(epicA.issueType, "epic");
  assert.equal(epicA.description, "Alpha desc");
  assert.equal(epicA.children.length, 1);

  const deps = new depsMod.DepsController(null);
  deps.selectedEpicId = "alpha::alpha-1";
  const waveData = deps.getWaveData(multi, multi.epics, multi.items);
  assert.equal(waveData.scopedItems.length, 1);
  assert.equal(waveData.scopedItems[0].id, "alpha::alpha-1.1");

  const selectedEpic = multi.epics.find((e) => e.id === "alpha::alpha-1");
  const scoped = deps.scopeItems(multi.items, multi.epics, selectedEpic);
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].id, "alpha::alpha-1.1");
});
