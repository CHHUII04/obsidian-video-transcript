const assert = require("assert");

function normalizeItemKey(item) {
  const type = item?.type || "";
  const id = String(item?.id || "").trim();
  const url = String(item?.url || "").trim();
  return `${type}:${id || url}`;
}

function reconcileQueueWithSource(queue, sourceId, items) {
  const liveKeys = new Set(items.map(i => i._key || normalizeItemKey(i)));
  for (const q of queue) {
    if (q.sourceId !== sourceId) continue;
    const key = q._key || normalizeItemKey(q);
    if (!liveKeys.has(key)) {
      q.selected = false;
      q.orphaned = true;
    } else if (q.orphaned) {
      q.orphaned = false;
    }
  }
}

function selectedForTranscription(queue) {
  const seen = new Set();
  const sel = [];
  for (const q of queue) {
    const key = q._key || normalizeItemKey(q);
    if (q.selected === false || q.orphaned || seen.has(key)) continue;
    seen.add(key);
    sel.push(q);
  }
  return sel;
}

function filterDashboardItems(items, completed, filter) {
  const doneKeys = new Set(completed.map(c => c._key || normalizeItemKey(c)));
  return items.filter(item => {
    const done = doneKeys.has(item._key || normalizeItemKey(item));
    if (filter === "completed") return done;
    if (filter === "pending") return !done;
    return true;
  });
}

function selectVisibleItems(queue, completed, visibleItems, sourceId, selected) {
  const doneKeys = new Set(completed.map(c => c._key || normalizeItemKey(c)));
  const queueByKey = new Map(queue.map(q => [q._key || normalizeItemKey(q), q]));
  for (const item of visibleItems) {
    const key = item._key || normalizeItemKey(item);
    if (doneKeys.has(key)) continue;
    const existing = queueByKey.get(key);
    if (existing) {
      existing.selected = selected;
      existing.orphaned = false;
    } else if (selected) {
      const q = { ...item, _key: key, sourceId, selected: true };
      queue.push(q);
      queueByKey.set(key, q);
    }
  }
}

const sourceId = "bili-fav";
const queue = [
  { type: "bilibili", id: "live-1", sourceId, selected: true, _key: "bilibili:live-1" },
  { type: "bilibili", id: "removed-1", sourceId, selected: true, _key: "bilibili:removed-1" },
  { type: "bilibili", id: "manual-1", selected: true, _key: "bilibili:manual-1" }
];

reconcileQueueWithSource(queue, sourceId, [
  { type: "bilibili", id: "live-1", _key: "bilibili:live-1" }
]);

assert.strictEqual(queue[1].selected, false, "removed favorite should be deselected");
assert.strictEqual(queue[1].orphaned, true, "removed favorite should be marked orphaned");
assert.deepStrictEqual(
  selectedForTranscription(queue).map(q => q.id),
  ["live-1", "manual-1"],
  "orphaned queue items must not be transcribed"
);

const completed = [{ type: "bilibili", id: "done-1", _key: "bilibili:done-1" }];
const dashboardItems = [
  { type: "bilibili", id: "live-1", _key: "bilibili:live-1" },
  { type: "bilibili", id: "new-1", _key: "bilibili:new-1" },
  { type: "bilibili", id: "done-1", _key: "bilibili:done-1" }
];

assert.deepStrictEqual(
  filterDashboardItems(dashboardItems, completed, "pending").map(i => i.id),
  ["live-1", "new-1"],
  "pending filter should hide completed items"
);
assert.deepStrictEqual(
  filterDashboardItems(dashboardItems, completed, "completed").map(i => i.id),
  ["done-1"],
  "completed filter should only show completed items"
);

selectVisibleItems(queue, completed, filterDashboardItems(dashboardItems, completed, "pending"), sourceId, true);
assert.strictEqual(queue.find(q => q.id === "new-1").selected, true, "select all should enqueue visible pending items");

selectVisibleItems(queue, completed, filterDashboardItems(dashboardItems, completed, "pending"), sourceId, false);
assert.deepStrictEqual(
  queue.filter(q => q.sourceId === sourceId && ["live-1", "new-1"].includes(q.id)).map(q => q.selected),
  [false, false],
  "clear all should deselect visible pending queue items"
);

console.log("queue selection tests passed");
