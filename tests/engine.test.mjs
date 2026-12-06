import assert from 'node:assert/strict';
import test from 'node:test';
import {createDropTargets, createEngine, KEEP_TITLE} from '../extensions/tab-shelf/engine.js';

const HOUR = 3_600_000;
const clone = structuredClone;

function storage() {
  return {
    values: {},
    async get(key) { return {[key]: clone(this.values[key])}; },
    async set(values) { Object.assign(this.values, clone(values)); }
  };
}

function fixture() {
  const f = {now: 1_800_000_000_000, tabs: new Map(), groups: new Map(), removed: []};
  let nextTab = 1;
  let nextGroup = 1;
  f.tab = (attrs = {}) => {
    const tab = {id: nextTab++, index: f.tabs.size, windowId: 1, url: 'https://example.test/', groupId: -1,
      lastAccessed: f.now, active: false, highlighted: false, status: 'complete', ...attrs};
    f.tabs.set(tab.id, tab);
    return tab;
  };
  f.group = (title = KEEP_TITLE, attrs = {}) => {
    const group = {id: nextGroup++, title, shared: false, windowId: 1, ...attrs};
    f.groups.set(group.id, group);
    return group;
  };
  f.api = {
    runtime: {getURL: path => 'chrome-extension://test/' + path},
    storage: {local: storage(), session: storage()},
    tabs: {
      async query({active, windowType, groupId, windowId}) {
        assert.equal(windowType, 'normal');
        return clone([...f.tabs.values()].filter(tab => !tab.popup && (!active || tab.active) &&
          (windowId === undefined || tab.windowId === windowId) && (groupId === undefined || tab.groupId === groupId)));
      },
      async get(id) { return clone(f.tabs.get(id)); },
      async remove(id) { f.removed.push(id); f.tabs.delete(id); },
      async create(props) { return clone(f.tab(props)); },
      async update(id, changes) { return clone(Object.assign(f.tabs.get(id), changes)); },
      async group({groupId, tabIds, createProperties}) {
        const target = groupId ?? f.group('', {windowId: createProperties.windowId}).id;
        for (const id of tabIds) f.tabs.get(id).groupId = target;
        return target;
      },
      async ungroup(ids) { for (const id of ids) f.tabs.get(id).groupId = -1; }
    },
    tabGroups: {
      async query({windowId}) {
        return clone([...f.groups.values()].filter(group => windowId === undefined || group.windowId === windowId));
      },
      async get(id) { return clone(f.groups.get(id)); },
      async update(id, changes) { return clone(Object.assign(f.groups.get(id), changes)); }
    }
  };
  f.run = createEngine(f.api, () => f.now).run;
  f.detail = async tab => (await f.run({type: 'details'})).tabs.find(row => row.id === tab.id);
  f.move = async (tab, keep) => {
    const {identity} = await f.detail(tab);
    return f.run({type: 'setKeep', tabId: tab.id, keep, identity});
  };
  f.state = () => f.api.storage.local.values.shelf;
  f.close = async (tab, windowClosing = false) => {
    f.tabs.delete(tab.id);
    await f.run({type: 'removed', tabId: tab.id, windowClosing});
  };
  f.restart = () => {
    f.api.storage.session.values = {};
    f.tabs.clear();
    f.groups.clear();
    f.run = createEngine(f.api, () => f.now).run;
  };
  return f;
}

test('ordinary lifetimes start on creation and continue through navigation and grouping', async () => {
  const f = fixture();
  const first = f.tab({url: 'chrome://newtab/'});
  const second = f.tab({url: 'https://example.test/secret?token=private', groupId: f.group('Work').id});
  await f.run({type: 'init'});
  const createdAt = f.now;
  f.now += HOUR;
  first.url = 'https://example.test/from-new-tab';
  second.url = 'https://example.test/second';
  await f.run();
  for (const row of f.state().live) assert.equal(row.startedAt, createdAt);
  assert.doesNotMatch(JSON.stringify(f.state()), /example\.test|secret|private/);
  f.now += 7 * HOUR - 1;
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, []);
  f.now++;
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, [first.id, second.id]);
});

test('moving tabs in either direction updates native membership and restarts the ordinary lifetime', async () => {
  const f = fixture();
  const tab = f.tab({active: true, groupId: f.group('Work').id});
  const first = await f.detail(tab);
  assert.equal(first.deadline, f.now + 8 * HOUR);
  await f.move(tab, true);
  assert.equal((await f.detail(tab)).current, 'keep');
  assert.equal(f.groups.get(tab.groupId).title, KEEP_TITLE);
  f.now += 10 * HOUR;
  tab.active = false;
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, []);
  tab.groupId = -1; // Native drag.
  await f.run();
  assert.equal(f.state().live[0].startedAt, f.now);
  assert.doesNotMatch(JSON.stringify(f.state()), /example\.test/);
  tab.active = true;
  await f.move(tab, true);
  await f.move(tab, false);
  const returned = await f.detail(tab);
  assert.equal(tab.groupId, -1);
  assert.equal(returned.deadline, f.now + 8 * HOUR);
});

test('pinned, private, shared, special and non-normal tabs are excluded, and active work is deferred', async () => {
  const f = fixture();
  const privateGroup = f.group(KEEP_TITLE, {shared: true});
  for (const attrs of [{pinned: true}, {incognito: true}, {groupId: privateGroup.id},
    {url: 'https://name:secret@example.test/'}, {url: 'file:///local'}, {url: 'chrome://settings/'},
    {popup: true}]) f.tab(attrs);
  const deferred = [];
  for (const attrs of [{active: true}, {audible: true}, {highlighted: true}, {status: 'loading'},
    {autoDiscardable: false}, {pendingUrl: 'https://example.test/pending'}]) deferred.push(f.tab(attrs));
  const result = await f.run({type: 'setHours', hours: 1});
  assert.deepEqual(result, {ok: true, hours: 1});
  const {tabs} = await f.run({type: 'details'});
  assert.equal(tabs.filter(tab => tab.current === 'temporary').length, 6);
  f.now += HOUR;
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, []);
  for (const tab of deferred) Object.assign(tab, {active: false, audible: false, highlighted: false,
    status: 'complete', autoDiscardable: true, pendingUrl: undefined});
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, deferred.map(tab => tab.id));
});

test('cold restart matches unique older observations, protects new same-URL tabs and restores exact Keep multiplicity', async () => {
  const f = fixture();
  const priorGroup = f.group();
  const keptUrl = 'https://example.test/keep';
  f.tab({url: keptUrl, groupId: priorGroup.id});
  f.tab({url: keptUrl, groupId: priorGroup.id});
  const old = f.tab({url: 'https://example.test/old'});
  const newTwin = f.tab({url: 'https://example.test/reopened'});
  const duplicate = f.tab({url: 'https://example.test/duplicate'});
  f.tab({url: duplicate.url});
  await f.run({type: 'init'});
  f.now += 9 * HOUR;
  f.restart();
  f.tab({url: keptUrl, groupId: f.group().id});
  const restoredOld = f.tab({url: old.url, lastAccessed: old.lastAccessed});
  const fresh = f.tab({url: newTwin.url});
  const ambiguous = f.tab({url: duplicate.url, lastAccessed: duplicate.lastAccessed});
  await f.run({type: 'init'});
  await f.run({type: 'sweep'});
  assert.equal(f.tabs.size, 4);
  f.now += 60_001;
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, [restoredOld.id]);
  assert.equal([...f.tabs.values()].filter(t => t.url === keptUrl && f.groups.get(t.groupId)?.title === KEEP_TITLE).length, 2);
  assert.ok(f.tabs.has(fresh.id) && f.tabs.has(ambiguous.id));
  await f.run({type: 'sweep'});
  assert.equal([...f.tabs.values()].filter(t => t.url === keptUrl).length, 2);
});

test('individual closes are forgotten, window closure survives, native reopened copies do not accumulate', async () => {
  const f = fixture();
  const first = f.tab({url: 'https://example.test/real-close', groupId: f.group().id});
  const windowTab = f.tab({url: 'https://example.test/window', groupId: first.groupId});
  await f.run({type: 'init'});
  await f.close(first);
  await f.close(windowTab, true);
  assert.equal(f.state().closed.length, 1);
  const reopened = f.tab({url: windowTab.url, groupId: f.group().id});
  await f.run();
  assert.equal(f.state().closed.length, 0);
  await f.close(reopened);
  const saved = f.tab({url: 'https://example.test/saved', groupId: f.group().id});
  await f.run();
  await f.close(saved, true);
  f.restart();
  f.tab({url: 'chrome://newtab/', active: true});
  await f.run({type: 'init'});
  f.now += 60_000;
  await f.run({type: 'sweep'});
  assert.deepEqual([...f.tabs.values()].map(tab => tab.url), ['chrome://newtab/', saved.url]);
});

test('restoration retries grouping failures without spawning an extra copy', async () => {
  const f = fixture();
  const prior = f.tab({groupId: f.group().id});
  await f.run({type: 'init'});
  f.restart();
  f.tab({url: 'chrome://newtab/'});
  await f.run({type: 'init'});
  f.now += 60_000;
  const normalGroup = f.api.tabs.group;
  f.api.tabs.group = async () => { throw new Error('Dragging'); };
  await assert.rejects(f.run({type: 'sweep'}));
  f.api.tabs.group = normalGroup;
  await f.run({type: 'sweep'});
  const copies = [...f.tabs.values()].filter(tab => tab.url === prior.url);
  assert.equal(copies.length, 1);
  assert.equal(f.groups.get(copies[0].groupId).title, KEEP_TITLE);
});

test('a failed group rename resumes on the same tab after the worker restarts', async () => {
  const f = fixture();
  const saved = f.tab({groupId: f.group().id});
  await f.run({type: 'init'});
  f.restart();
  f.tab({url: 'chrome://newtab/'});
  await f.run({type: 'init'});
  f.now += 60_000;
  const rename = f.api.tabGroups.update;
  f.api.tabGroups.update = async () => { throw new Error('Window busy'); };
  await assert.rejects(f.run({type: 'sweep'}));
  const pending = f.state().previous[0];
  assert.equal(f.tabs.get(pending.restoringId).groupId, pending.createdGroup);
  f.api.tabGroups.update = rename;
  f.run = createEngine(f.api, () => f.now).run;
  await f.run({type: 'init'});
  assert.equal([...f.tabs.values()].filter(tab => tab.url === saved.url).length, 1);
  assert.equal(f.groups.get(pending.createdGroup).title, KEEP_TITLE);
  assert.equal(f.state().previous.length, 0);
});

test('if recording a new restoration fails, its saved URL has never opened and retry creates one copy', async () => {
  const f = fixture();
  const kept = f.tab({groupId: f.group().id});
  await f.run({type: 'init'});
  f.restart();
  const startupTab = f.tab({url: 'chrome://newtab/', active: true});
  await f.run({type: 'init'});
  f.now += 60_000;
  const storage = f.api.storage.local;
  const write = storage.set;
  storage.set = async values => {
    if (values.shelf.previous.some(row => row.restoringId !== undefined)) throw new Error('Quota');
    await write.call(storage, values);
  };
  await assert.rejects(f.run({type: 'sweep'}));
  assert.deepEqual([...f.tabs.keys()], [startupTab.id]);
  assert.deepEqual(f.state().previous.map(row => row.url), [kept.url]);
  storage.set = write;
  await f.run({type: 'sweep'});
  const copies = [...f.tabs.values()].filter(tab => tab.url === kept.url);
  assert.equal(copies.length, 1);
  assert.equal(f.groups.get(copies[0].groupId).title, KEEP_TITLE);
});

test('a failed group journal write resumes from the durable blank tab without losing the URL', async () => {
  const f = fixture();
  const kept = f.tab({groupId: f.group().id});
  await f.run({type: 'init'});
  f.restart();
  f.tab({url: 'chrome://newtab/'});
  await f.run({type: 'init'});
  f.now += 60_000;
  const storage = f.api.storage.local;
  const write = storage.set;
  storage.set = async values => {
    if (values.shelf.previous.some(row => row.createdGroup !== undefined)) throw new Error('Quota');
    await write.call(storage, values);
  };
  await assert.rejects(f.run({type: 'sweep'}));
  const pending = f.state().previous[0];
  const blank = f.tabs.get(pending.restoringId);
  assert.equal(pending.url, kept.url);
  assert.equal(blank.url, 'about:blank');
  assert.equal(f.groups.get(blank.groupId).title, KEEP_TITLE);
  storage.set = write;
  f.run = createEngine(f.api, () => f.now).run;
  await f.run({type: 'init'});
  assert.equal(blank.url, kept.url);
  assert.equal(f.tabs.size, 2);
  assert.equal(f.state().previous.length, 0);
});

test('a target group becoming shared is rejected before assignment', async () => {
  const f = fixture();
  const group = f.group();
  const tab = f.tab({active: true});
  f.api.tabGroups.get = async () => ({...group, shared: true});
  await assert.rejects(f.move(tab, true));
  assert.equal(tab.groupId, -1);
});

test('final close check protects a just-activated or newly grouped tab', async () => {
  const f = fixture();
  const active = f.tab();
  const moved = f.tab({groupId: f.group('Work').id});
  await f.run({type: 'init'});
  f.now += 9 * HOUR;
  f.api.tabs.get = async id => ({...f.tabs.get(id), active: id === active.id});
  f.api.tabGroups.get = async id => ({...f.groups.get(id), title: KEEP_TITLE});
  await f.run({type: 'sweep'});
  assert.deepEqual(f.removed, []);
  assert.ok(f.tabs.has(moved.id));
});

test('invalid settings and failed durable writes cannot trigger expiry', async () => {
  const f = fixture();
  f.tab();
  await f.run({type: 'init'});
  for (const hours of [0, 169, NaN, '8', 1.5]) await assert.rejects(f.run({type: 'setHours', hours}));
  f.now += 9 * HOUR;
  f.api.storage.local.set = async () => { throw new Error('Quota exceeded'); };
  await assert.rejects(f.run({type: 'sweep'}));
  assert.deepEqual(f.removed, []);
});

test('details describe every normal tab in strip order without persisting titles or exposing URL fields', async () => {
  const f = fixture();
  const future = f.tab({windowId: 7, title: '明日の資料', groupId: f.group().id});
  const reading = f.tab({title: 'Private article', url: 'https://example.test/temporary?private', index: 2});
  const audible = f.tab({title: '<img src=invalid>', audible: true, index: 0});
  const special = f.tab({title: 'Settings', url: 'chrome://settings/', index: 1});
  f.tab({title: 'Private window', incognito: true});
  f.tab({title: 'Separate popup', popup: true});
  await f.run({type: 'init'});
  const before = JSON.stringify(f.api.storage.local.values);
  const {tabs, hours} = await f.run({type: 'details'});
  assert.equal(hours, 8);
  assert.deepEqual(tabs.map(row => row.id), [audible.id, special.id, reading.id, future.id]);
  assert.deepEqual(tabs.map(row => row.holdReason), ['音声を再生中', '対象外のアドレス', null, null]);
  assert.deepEqual(tabs.map(row => row.canMove), [true, false, true, true]);
  assert.deepEqual(tabs.map(row => row.deadline), [f.now + 8 * HOUR, null, f.now + 8 * HOUR, null]);
  assert.equal(tabs[0].title, '<img src=invalid>');
  assert.equal(tabs[3].groupTitle, KEEP_TITLE);
  assert.equal(tabs[1].identity, null);
  assert.doesNotMatch(JSON.stringify(tabs), /example\.test|chrome:\/\/|Private window|Separate popup/);
  assert.equal(JSON.stringify(f.api.storage.local.values), before);
  assert.doesNotMatch(JSON.stringify([f.api.storage.local.values, f.api.storage.session.values]), /Private article|<img|temporary\?private/);
});

test('details actions target an inactive tab and reject navigation, cross-window moves and stale mode', async () => {
  const f = fixture();
  const active = f.tab({active: true});
  const target = f.tab({windowId: 4});
  const original = await f.detail(target);
  target.url += 'changed';
  await assert.rejects(f.run({type: 'setKeep', tabId: target.id, keep: true, identity: original.identity}));
  const moved = await f.detail(target);
  target.windowId = 5;
  await assert.rejects(f.run({type: 'setKeep', tabId: target.id, keep: true, identity: moved.identity}));
  const ready = await f.detail(target);
  await f.run({type: 'setKeep', tabId: target.id, keep: true, identity: ready.identity});
  await assert.rejects(f.run({type: 'setKeep', tabId: target.id, keep: false, identity: ready.identity}));
  assert.equal(f.groups.get(target.groupId).title, KEEP_TITLE);
  assert.equal(f.groups.get(target.groupId).windowId, 5);
  assert.equal(active.groupId, -1);
  await f.move(target, false);
  assert.equal(target.groupId, -1);
  assert.equal(target.active, false);
});

test('the hours-only RPC needs no tab queries and retains existing deadlines and Keep data', async () => {
  const f = fixture();
  const normal = f.tab();
  const keep = f.tab({groupId: f.group().id});
  await f.run({type: 'init'});
  const before = clone(f.state().live);
  const query = f.api.tabs.query;
  f.api.tabs.query = () => { throw new Error('Settings should not look up tabs'); };
  assert.deepEqual(await f.run({type: 'getHours'}), {ok: true, hours: 8});
  assert.deepEqual(await f.run({type: 'setHours', hours: 3}), {ok: true, hours: 3});
  assert.deepEqual(f.state().live, before);
  f.api.tabs.query = query;
  assert.equal((await f.detail(normal)).deadline, f.now + 3 * HOUR);
  assert.equal((await f.detail(keep)).current, 'keep');
});

function listeners() {
  const registered = [];
  return {
    addListener(listener) { registered.push(listener); },
    emit(...args) { return registered.map(listener => listener(...args)); }
  };
}

for (const supportsNativeTabMenu of [true, false]) {
  test(`worker scopes RPCs and handles right-click on the clicked tab (native tab support: ${supportsNativeTabMenu})`, async t => {
    const f = fixture();
    const api = f.api;
    const extensionURL = path => 'chrome-extension://test/' + path;
    api.runtime = {id: 'test', getURL: extensionURL, onMessage: listeners(), onStartup: listeners(), onInstalled: listeners()};
    api.alarms = {onAlarm: listeners(), get: async () => ({}), create: async () => {}};
    api.storage.local.setAccessLevel = async () => {};
    const menus = new Map();
    api.contextMenus = {
      ContextType: supportsNativeTabMenu ? {TAB: 'tab'} : {},
      onClicked: listeners(), removeAll: async () => menus.clear(),
      create(properties, callback) { menus.set(properties.id, clone(properties)); callback(); }
    };
    for (const name of ['Created', 'Attached', 'Activated', 'Highlighted', 'Updated', 'Removed', 'Replaced']) api.tabs['on' + name] = listeners();
    for (const name of ['Created', 'Updated', 'Removed']) api.tabGroups['on' + name] = listeners();
    globalThis.chrome = api;
    t.after(() => { delete globalThis.chrome; });
    const active = f.tab({active: true});
    const clicked = f.tab();
    const shared = f.tab({groupId: f.group('Shared', {shared: true}).id});
    const rpc = (message, path = 'options.html', flags = {}) => new Promise(resolve => {
      const sender = {id: 'test', url: extensionURL(path), frameId: 0, ...flags};
      const [accepted] = api.runtime.onMessage.emit(message, sender, resolve);
      if (!accepted) resolve('denied');
    });
    await import(`../extensions/tab-shelf/worker.js?nativeTab=${supportsNativeTabMenu}`);
    api.runtime.onInstalled.emit({reason: 'update'});
    assert.deepEqual(await rpc({type: 'getHours'}, 'popup.html'), {ok: true, hours: 8});
    assert.deepEqual([...menus.values()].map(menu => menu.title), ['保存グループに移す', '一時タブに戻す']);
    for (const menu of menus.values()) {
      assert.deepEqual(menu.contexts, supportsNativeTabMenu ? ['page', 'action', 'tab'] : ['page', 'action']);
      assert.deepEqual(menu.documentUrlPatterns, ['http://*/*', 'https://*/*']);
    }
    assert.equal(await rpc({type: 'details'}, 'popup.html'), 'denied');
    assert.equal(await rpc({type: 'setHours', hours: 1}), 'denied');
    assert.equal(await rpc({type: 'details'}, 'options.html', {frameId: 1}), 'denied');
    assert.equal(await rpc({type: 'details'}, 'options.html', {id: 'other'}), 'denied');
    assert.equal(await rpc({type: 'details'}, 'options.html', {tab: {incognito: true}}), 'denied');
    assert.equal(await rpc({type: 'menuKeep', keep: true, tabId: clicked.id}), 'denied');
    const menuClick = (menuItemId, tab, pageUrl = tab.url) => api.contextMenus.onClicked.emit({menuItemId, pageUrl}, clone(tab));
    const commits = f.tab({url: 'about:blank', pendingUrl: 'https://example.test/loading-same'});
    const redirects = f.tab({url: 'https://example.test/before', pendingUrl: 'https://example.test/loading-other'});
    menuClick('tab-shelf-keep', commits);
    menuClick('tab-shelf-keep', redirects);
    commits.url = commits.pendingUrl;
    delete commits.pendingUrl;
    redirects.url = 'https://example.test/a-different-page';
    delete redirects.pendingUrl;
    const afterNavigation = await rpc({type: 'details'});
    assert.equal(afterNavigation.tabs.find(row => row.id === commits.id).current, 'keep');
    assert.equal(afterNavigation.tabs.find(row => row.id === redirects.id).current, 'temporary');
    menuClick('tab-shelf-keep', clicked);
    const after = await rpc({type: 'details'});
    assert.equal(after.tabs.find(row => row.id === clicked.id).current, 'keep');
    assert.equal(active.groupId, -1);
    menuClick('tab-shelf-release', clicked, 'https://example.test/stale');
    assert.equal((await rpc({type: 'details'})).tabs.find(row => row.id === clicked.id).current, 'keep');
    menuClick('tab-shelf-release', clicked);
    menuClick('tab-shelf-keep', shared);
    const final = await rpc({type: 'details'});
    assert.equal(final.tabs.find(row => row.id === clicked.id).current, 'temporary');
    assert.equal(final.tabs.find(row => row.id === shared.id).current, 'protected');
    assert.equal(f.groups.get(shared.groupId).shared, true);
  });
}

function dropFixture() {
  const f = fixture();
  f.controller = () => createDropTargets(f.api, () => f.now);
  f.target = f.controller();
  f.guideUrl = f.api.runtime.getURL('drop.html');
  f.guides = () => [...f.tabs.values()].filter(tab => tab.url === f.guideUrl);
  f.cleanGroup = id => {
    if (![...f.tabs.values()].some(tab => tab.groupId === id)) f.groups.delete(id);
  };
  f.nativeMove = (tab, groupId) => {
    const old = tab.groupId;
    tab.groupId = groupId;
    f.cleanGroup(old);
  };
  const remove = f.api.tabs.remove;
  f.api.tabs.remove = async id => {
    const group = f.tabs.get(id).groupId;
    await remove(id);
    f.cleanGroup(group);
  };
  return f;
}

test('an empty drop target is created once after pinned tabs per regular window and hidden from diagnostics', async () => {
  const f = dropFixture();
  f.tab({pinned: true});
  const ordinary = f.tab({active: true, groupId: f.group('Study').id});
  f.tab({windowId: 2, active: true});
  f.tab({windowId: 3, incognito: true});
  f.tab({windowId: 4, popup: true});
  await f.target.reconcile();
  assert.deepEqual(f.guides().map(({windowId, index, active}) => [windowId, index, active]), [[1, 1, false], [2, 0, false]]);
  for (const guide of f.guides()) assert.equal(f.groups.get(guide.groupId).title, KEEP_TITLE);
  assert.equal(f.groups.get(ordinary.groupId).title, 'Study');
  f.guides()[0].index = 3; // Respect a manual move of the group.
  const ids = f.guides().map(tab => tab.id);
  await f.controller().reconcile();
  assert.deepEqual(f.guides().map(tab => tab.id), ids);
  assert.equal(f.guides()[0].index, 3);
  const {tabs} = await f.run({type: 'details'});
  assert.ok(tabs.every(tab => !ids.includes(tab.id)));
  assert.doesNotMatch(JSON.stringify(f.state()), /drop\.html/);
});

test('native drag removes the idle guide, and moving the final saved page out recreates the empty target only', async () => {
  const f = dropFixture();
  const tab = f.tab({url: 'https://example.test/drag'});
  await f.target.reconcile();
  const [guide] = f.guides();
  f.nativeMove(tab, guide.groupId);
  await f.run();
  await f.target.reconcile();
  assert.deepEqual(f.removed, [guide.id]);
  assert.equal(f.state().live[0].url, tab.url);
  f.now += 9 * HOUR;
  f.nativeMove(tab, -1);
  await f.run();
  await f.target.reconcile();
  assert.equal(f.guides().length, 1);
  assert.equal(f.groups.get(f.guides()[0].groupId).title, KEEP_TITLE);
  assert.equal((await f.detail(tab)).deadline, f.now + 8 * HOUR);
  assert.doesNotMatch(JSON.stringify(f.state()), /example\.test|drop\.html/);
  assert.equal([...f.tabs.values()].filter(t => t.url === tab.url).length, 1);
});

test('cleanup preserves an active, highlighted, redirected or unowned guide and user-renamed groups', async () => {
  for (const change of ['active', 'highlighted', 'navigate', 'borrowed', 'rename']) {
    const f = dropFixture();
    const tab = f.tab();
    await f.target.reconcile();
    const [guide] = f.guides();
    const original = guide.groupId;
    f.nativeMove(tab, original);
    if (change === 'active' || change === 'highlighted') guide[change] = true;
    if (change === 'navigate') guide.pendingUrl = 'https://example.test/user-page';
    if (change === 'borrowed') f.api.storage.session.values.shelfGuides[guide.id] =
      {windowId: guide.windowId, grouping: true, borrowed: true};
    if (change === 'rename') f.groups.get(original).title = 'My work';
    await f.controller().reconcile();
    assert.ok(f.tabs.has(guide.id), change);
    assert.equal(guide.groupId, original);
    if (change === 'rename') {
      assert.equal(f.groups.get(original).title, 'My work');
      assert.equal(tab.groupId, original);
      assert.equal(f.guides().filter(t => f.groups.get(t.groupId).title === KEEP_TITLE).length, 1);
    }
  }
});

test('grouping interrupted before naming resumes on the same guide across service worker wake', async () => {
  const f = dropFixture();
  f.tab();
  const rename = f.api.tabGroups.update;
  f.api.tabGroups.update = async () => { throw new Error('Dragging'); };
  await f.target.reconcile();
  const [guide] = f.guides();
  const firstGroup = guide.groupId;
  assert.ok(f.api.storage.session.values.shelfGuides[guide.id].grouping);
  assert.equal(f.groups.get(firstGroup).title, '');
  await f.controller().reconcile();
  assert.equal(f.guides().length, 1);
  f.api.tabGroups.update = rename;
  await f.controller().reconcile();
  assert.equal(f.groups.get(firstGroup).title, KEEP_TITLE);
  assert.deepEqual(f.guides().map(t => t.id), [guide.id]);
});

test('a storage write failure blocks grouping until a durable intent exists, without allocating more guides', async () => {
  const f = dropFixture();
  f.tab();
  const storage = f.api.storage.session;
  const write = storage.set.bind(storage);
  storage.set = async values => {
    if (Object.values(values.shelfGuides || {}).some(owner => owner.grouping)) throw new Error('Quota');
    await write(values);
  };
  await f.target.reconcile();
  const [guide] = f.guides();
  for (let i = 0; i < 2; i++) await f.controller().reconcile();
  assert.equal(guide.groupId, -1);
  assert.equal(f.groups.size, 0);
  assert.equal(f.guides().length, 1);
  storage.set = write;
  await f.controller().reconcile();
  assert.equal(f.groups.get(guide.groupId).title, KEEP_TITLE);
});

test('a native group appearing during allocation wins and only the unmodified owned loose guide is removed', async () => {
  const f = dropFixture();
  const tab = f.tab();
  const create = f.api.tabs.create;
  f.api.tabs.create = async props => {
    const allocated = await create(props);
    tab.groupId = f.group().id; // Native session restoration finished.
    return allocated;
  };
  await f.target.reconcile();
  assert.equal(f.guides()[0].groupId, -1);
  await f.controller().reconcile();
  assert.equal(f.guides().length, 0);
  assert.equal(f.groups.get(tab.groupId).title, KEEP_TITLE);
  assert.equal(f.tabs.size, 1);
});

test('closing the target is repaired only while its normal window is still open', async () => {
  const f = dropFixture();
  f.tab();
  await f.target.reconcile();
  await f.api.tabs.remove(f.guides()[0].id);
  await f.target.reconcile();
  assert.equal(f.guides().length, 1);
  f.target.windowClosing(1);
  await f.api.tabs.remove(f.guides()[0].id);
  await f.target.reconcile();
  assert.equal(f.guides().length, 0);
  f.tabs.clear();
  f.now += HOUR;
  await f.target.reconcile();
  assert.equal(f.tabs.size, 0);
});

test('startup recovery prefers the real restored Keep window over an earlier empty drop destination', async () => {
  const f = dropFixture();
  f.tab({url: 'https://example.test/first', groupId: f.group().id});
  f.tab({url: 'https://example.test/missing', groupId: f.group().id});
  await f.run({type: 'init'});
  f.restart();
  f.tab({windowId: 1, url: f.guideUrl, groupId: f.group().id});
  f.tab({windowId: 2, url: 'https://example.test/first', groupId: f.group(KEEP_TITLE, {windowId: 2}).id});
  await f.run({type: 'init'});
  f.now += 60_001;
  await f.run({type: 'sweep'});
  assert.equal([...f.tabs.values()].find(t => t.url === 'https://example.test/missing').windowId, 2);
});
