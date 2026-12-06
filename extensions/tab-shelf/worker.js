import {createDropTargets, createEngine} from './engine.js';

const ALARM = 'tab-shelf-sweep';
const engine = createEngine(chrome);
const dropTargets = createDropTargets(chrome);
let queue = Promise.resolve();
let refreshQueued = false;

function schedule(action) {
  const result = queue.then(async () => {
    const response = await engine.run(action);
    if (action.type === 'sweep') await dropTargets.reconcile();
    return response;
  });
  queue = result.catch(() => console.warn('Tab Shelf could not complete a local update.'));
  return result;
}

function refresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  queue = queue.then(async () => {
    refreshQueued = false;
    await engine.run();
    await dropTargets.reconcile();
  }).catch(() => console.warn('Tab Shelf could not refresh local tab state.'));
}

chrome.tabs.onCreated.addListener(refresh);
chrome.tabs.onAttached.addListener(refresh);
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onHighlighted.addListener(refresh);
chrome.tabs.onUpdated.addListener((_id, changes) => {
  if (['groupId', 'url', 'pinned', 'status'].some(key => Object.hasOwn(changes, key))) refresh();
});
chrome.tabGroups.onCreated.addListener(refresh);
chrome.tabGroups.onUpdated.addListener(refresh);
chrome.tabGroups.onRemoved.addListener(refresh);
chrome.tabs.onRemoved.addListener((tabId, info) => {
  if (info.isWindowClosing) dropTargets.windowClosing(info.windowId);
  schedule({type: 'removed', tabId, windowClosing: info.isWindowClosing});
  if (!info.isWindowClosing) refresh();
});
chrome.tabs.onReplaced.addListener((addedId, removedId) => {
  schedule({type: 'replaced', addedId, removedId});
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) schedule({type: 'sweep'});
});
const menuTitles = new Map([
  ['tab-shelf-keep', '保存グループに移す'],
  ['tab-shelf-release', '一時タブに戻す']
]);
let installingMenus;
function initializeMenus() {
  if (installingMenus) return;
  installingMenus = chrome.contextMenus.removeAll().then(async () => {
    const contexts = ['page', 'action'];
    if (chrome.contextMenus.ContextType?.TAB === 'tab') contexts.push('tab');
    for (const [id, title] of menuTitles) {
      await new Promise((resolve, reject) => {
        chrome.contextMenus.create({
          id, title, contexts, documentUrlPatterns: ['http://*/*', 'https://*/*']
        }, () => chrome.runtime.lastError ? reject(new Error('Menu unavailable')) : resolve());
      });
    }
  }).catch(() => console.warn('Tab Shelf could not register its menus.')).finally(() => {
    installingMenus = undefined;
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  // The tab-strip event describes the last committed document. A new tab may
  // already be loading an eligible destination that has not committed yet.
  const clickedUrl = tab?.pendingUrl || tab?.url;
  if (!menuTitles.has(info.menuItemId) || !clickedUrl || tab.incognito || tab.pinned ||
      (info.frameId !== undefined && info.frameId !== 0) ||
      (info.pageUrl && info.pageUrl !== (tab.url || 'about:blank') && info.pageUrl !== clickedUrl)) return;
  schedule({
    type: 'menuKeep', tabId: tab.id, windowId: tab.windowId, groupId: tab.groupId,
    clickedUrl, keep: info.menuItemId === 'tab-shelf-keep'
  });
});

chrome.runtime.onStartup.addListener(initializeMenus);
chrome.runtime.onInstalled.addListener(initializeMenus);
chrome.runtime.onStartup.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);

const permitted = new Map([
  [chrome.runtime.getURL('popup.html'), ['getHours', 'setHours']],
  [chrome.runtime.getURL('options.html'), ['details', 'setKeep']]
]);
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab?.incognito || (sender.frameId ?? 0) !== 0 ||
      !permitted.get(sender.url?.split('#', 1)[0])?.includes(message?.type)) return false;
  schedule(message).then(respond, () => respond({ok: false, error: 'タブの状態を確認して、もう一度お試しください。'}));
  return true;
});

// Register listeners synchronously. Re-create the periodic alarm whenever the worker wakes.
queue = queue.then(async () => {
  await chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
  if (!await chrome.alarms.get(ALARM)) await chrome.alarms.create(ALARM, {periodInMinutes: 1});
  await engine.run({type: 'init'});
  await dropTargets.reconcile();
}).catch(() => console.warn('Tab Shelf could not initialize local tab management.'));
