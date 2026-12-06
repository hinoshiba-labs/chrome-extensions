import {createEngine} from './engine.js';

const ALARM = 'tab-shelf-sweep';
const engine = createEngine(chrome);
let queue = Promise.resolve();
let refreshQueued = false;

function schedule(action) {
  const result = queue.then(() => engine.run(action));
  queue = result.catch(() => console.warn('Tab Shelf could not complete a local update.'));
  return result;
}

function refresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  queue = queue.then(async () => {
    refreshQueued = false;
    await engine.run();
  }).catch(() => console.warn('Tab Shelf could not refresh local tab state.'));
}

chrome.tabs.onCreated.addListener(refresh);
chrome.tabs.onAttached.addListener(refresh);
chrome.tabs.onUpdated.addListener((_id, changes) => {
  if (['groupId', 'url', 'pinned', 'status'].some(key => Object.hasOwn(changes, key))) refresh();
});
chrome.tabGroups.onCreated.addListener(refresh);
chrome.tabGroups.onUpdated.addListener(refresh);
chrome.tabGroups.onRemoved.addListener(refresh);
chrome.tabs.onRemoved.addListener((tabId, info) => {
  schedule({type: 'removed', tabId, windowClosing: info.isWindowClosing});
});
chrome.tabs.onReplaced.addListener((addedId, removedId) => {
  schedule({type: 'replaced', addedId, removedId});
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) schedule({type: 'sweep'});
});
chrome.runtime.onStartup.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);

const uiPages = new Set(['popup.html', 'options.html'].map(path => chrome.runtime.getURL(path)));
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !uiPages.has(sender.url) || sender.tab?.incognito ||
      !['status', 'setHours', 'setKeep'].includes(message?.type)) return false;
  schedule(message).then(respond, () => respond({ok: false, error: 'タブの状態を確認して、もう一度お試しください。'}));
  return true;
});

// Register listeners synchronously. Re-create the periodic alarm whenever the worker wakes.
queue = queue.then(async () => {
  await chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
  if (!await chrome.alarms.get(ALARM)) await chrome.alarms.create(ALARM, {periodInMinutes: 1});
  await engine.run({type: 'init'});
}).catch(() => console.warn('Tab Shelf could not initialize local tab management.'));
