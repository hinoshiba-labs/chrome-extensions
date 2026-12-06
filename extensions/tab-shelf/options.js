const list = document.querySelector("#tab-list");
const template = document.querySelector("#tab-template");
const feedback = document.querySelector("#feedback");
const pending = new Set();
let rows = new Map();
let requestId = 0;
let refreshTimer;

function duration(milliseconds) {
  if (milliseconds < 60_000) return "1 分未満";
  const minutes = Math.floor(milliseconds / 60_000);
  const hours = Math.floor(minutes / 60);
  if (!hours) return `${minutes} 分`;
  return minutes % 60 ? `${hours} 時間 ${minutes % 60} 分` : `${hours} 時間`;
}

function remaining(row) {
  if (row.current === "keep") return "期限なし・保存中";
  if (row.current === "protected") return "自動整理の対象外";
  if (!Number.isFinite(row.deadline)) return "期限を確認中";
  const difference = row.deadline - Date.now();
  return difference > 0 ? `残り ${duration(difference)}` : `期限超過 · ${duration(-difference)}`;
}

function render(tabs) {
  rows = new Map(tabs.map(row => [row.id, row]));
  const windows = new Map();
  const nodes = new Map(Array.from(list.children, node => [Number(node.dataset.tabId), node]));
  for (const [index, row] of tabs.entries()) {
    if (!windows.has(row.windowId)) windows.set(row.windowId, windows.size + 1);
    const node = nodes.get(row.id) || template.content.firstElementChild.cloneNode(true);
    nodes.delete(row.id);
    node.dataset.tabId = row.id;
    node.dataset.mode = row.current;
    const overdue = row.current === "temporary" && Number.isFinite(row.deadline) && row.deadline <= Date.now();
    node.classList.toggle("overdue", overdue);
    const title = node.querySelector(".tab-title");
    title.id = "title-" + row.id;
    title.textContent = row.title || "無題のタブ";
    const windowName = `ウィンドウ ${windows.get(row.windowId)}`;
    node.querySelector(".tab-context").textContent = row.groupTitle ? `${windowName} · ${row.groupTitle}` : windowName;
    node.querySelector(".remaining").textContent = remaining(row);
    let reason = row.holdReason || "";
    if (overdue) reason = reason ? `保留（${reason}）` : "次の整理で閉じます。";
    node.querySelector(".reason").textContent = reason;
    const button = node.querySelector("button");
    button.hidden = !row.canMove;
    button.setAttribute("aria-describedby", title.id);
    button.setAttribute("aria-disabled", String(pending.has(row.id)));
    button.textContent = row.current === "keep" ? "一時タブに戻す" : "保存グループに移す";
    if (node !== list.children[index]) list.insertBefore(node, list.children[index] || null);
  }
  for (const node of nodes.values()) node.remove();
}

async function refresh() {
  clearTimeout(refreshTimer);
  const id = ++requestId;
  try {
    const result = await chrome.runtime.sendMessage({ type: "details" });
    if (id !== requestId) return;
    if (!result?.ok || !Array.isArray(result.tabs)) throw new Error();
    render(result.tabs);
    if (!result.tabs.length) feedback.textContent = "通常のウィンドウに開いているタブはありません。";
    else if (!feedback.dataset.action) feedback.textContent = "";
  } catch {
    if (id !== requestId) return;
    render([]);
    delete feedback.dataset.action;
    feedback.textContent = "タブを読み込めませんでした。ページを再読み込みしてください。";
  }
}

function refreshSoon() {
  if (document.hidden) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 200);
}

list.addEventListener("click", async event => {
  const button = event.target.closest(".toggle-keep");
  if (!button || button.hidden) return;
  const row = rows.get(Number(button.closest(".tab-row").dataset.tabId));
  if (!row?.canMove || pending.has(row.id)) return;
  const keep = row.current === "temporary";
  pending.add(row.id);
  button.setAttribute("aria-disabled", "true");
  feedback.dataset.action = "true";
  feedback.textContent = "";
  try {
    const result = await chrome.runtime.sendMessage({
      type: "setKeep", tabId: row.id, keep, identity: row.identity,
    });
    if (!result?.ok) throw new Error();
    feedback.textContent = keep ? "保存グループに移しました。" : "一時タブに戻しました。";
  } catch {
    feedback.textContent = "タブを移動できませんでした。最新の状態を確認して、もう一度お試しください。";
  } finally {
    pending.delete(row.id);
    await refresh();
  }
});

for (const event of [
  chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onActivated, chrome.tabs.onAttached,
  chrome.tabs.onMoved, chrome.tabs.onHighlighted, chrome.tabGroups.onUpdated,
]) event.addListener(refreshSoon);
chrome.tabs.onUpdated.addListener((_id, changes) => {
  if (["title", "url", "pinned", "groupId", "audible", "status", "autoDiscardable"].some(key => key in changes)) {
    refreshSoon();
  }
});
document.addEventListener("visibilitychange", refreshSoon);
window.addEventListener("focus", refreshSoon);
setInterval(() => {
  if (!document.hidden) refresh();
}, 30_000);
refresh();
