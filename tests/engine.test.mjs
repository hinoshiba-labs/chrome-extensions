import assert from 'node:assert/strict';
import test from 'node:test';
import {createEngine, KEEP_TITLE} from '../extensions/tab-shelf/engine.js';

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
    const tab = {id: nextTab++, windowId: 1, url: 'https://example.test/', groupId: -1,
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
    storage: {local: storage(), session: storage()},
    tabs: {
      async query({active, windowType}) {
        assert.equal(windowType, 'normal');
        return clone([...f.tabs.values()].filter(tab => !tab.popup && (!active || tab.active)));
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
      async query() { return clone([...f.groups.values()]); },
      async get(id) { return clone(f.groups.get(id)); },
      async update(id, changes) { return clone(Object.assign(f.groups.get(id), changes)); }
    }
  };
  f.run = createEngine(f.api, () => f.now).run;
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
  const first = await f.run({type: 'status', tabId: tab.id});
  assert.equal(first.deadline, f.now + 8 * HOUR);
  const kept = await f.run({type: 'setKeep', keep: true, tabId: tab.id});
  assert.equal(kept.current, 'keep');
  assert.equal(kept.keepCount, 1);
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
  await f.run({type: 'setKeep', keep: true, tabId: tab.id});
  const returned = await f.run({type: 'setKeep', keep: false, tabId: tab.id});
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
  assert.equal(result.temporaryCount, 6);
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
  await assert.rejects(f.run({type: 'setKeep', keep: true, tabId: tab.id}));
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
