export const KEEP_TITLE = 'Tab Shelf · Keep';
const HOUR = 3_600_000;
const STARTUP_GRACE = 60_000;
const encoder = new TextEncoder();

function pageURL(tab) {
  try {
    const url = new URL(tab.pendingUrl || tab.url);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    // A new tab can briefly have no URL.
  }
  return null;
}

function exclusion(tab, groups) {
  if (tab.incognito) return 'シークレット';
  if (tab.pinned) return '固定タブ';
  if (!pageURL(tab)) return '対象外のアドレス';
  if (tab.groupId === -1) return null;
  const group = groups.get(tab.groupId);
  if (group?.shared === true) return '共有グループ';
  return group?.shared === false ? null : 'グループを確認中';
}

function isManaged(tab, groups) {
  return exclusion(tab, groups) === null;
}

function closureHold(tab) {
  if (tab.active) return '表示中';
  if (tab.highlighted) return '選択中';
  if (tab.audible) return '音声を再生中';
  if (tab.pendingUrl || tab.status === 'loading') return '読み込み中';
  if (tab.autoDiscardable === false) return 'Chrome の自動破棄対象外';
  return null;
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) {
    const value = item[key];
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

async function fingerprint(salt, url) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(salt + '\n' + url));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function validHours(value) {
  return Number.isInteger(value) && value >= 1 && value <= 168;
}

function validRow(row) {
  if (!row || !Number.isInteger(row.tabId)) return false;
  if (row.url !== undefined) return typeof row.url === 'string' && pageURL({url: row.url}) === row.url;
  return typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest) &&
    Number.isSafeInteger(row.startedAt) && row.startedAt > 0;
}

async function snapshot(api) {
  const [tabs, groupList] = await Promise.all([
    api.tabs.query({windowType: 'normal'}), api.tabGroups.query({})
  ]);
  const groups = new Map(groupList.map(group => [group.id, group]));
  return {tabs: tabs.filter(tab => !tab.incognito), groups};
}

export function createEngine(api, now = () => Date.now()) {
  async function load() {
    const [local, session] = await Promise.all([
      api.storage.local.get('shelf'), api.storage.session.get('shelfSession')
    ]);
    let token = session.shelfSession;
    if (!token) {
      token = crypto.randomUUID();
      await api.storage.session.set({shelfSession: token});
    }
    const state = local.shelf ?? {
      version: 1, session: token, hours: 8, salt: crypto.randomUUID(),
      recoverAt: 0, lastObserved: 0, restoreBefore: 0, live: [], previous: [], closed: []
    };
    if (state.version !== 1 || !validHours(state.hours) || typeof state.salt !== 'string' ||
        !Number.isSafeInteger(state.recoverAt) ||
        ![state.live, state.previous, state.closed].every(list => Array.isArray(list) && list.every(validRow))) {
      throw new Error('Invalid local state');
    }
    // IDs, including window and group IDs, only identify objects within a Chrome session.
    if (state.session !== token) {
      state.restoreBefore = state.lastObserved <= now() ? state.lastObserved : 0;
      state.previous = [...state.previous, ...state.live, ...state.closed];
      for (const row of state.previous) {
        row.tabId = -1;
        delete row.restoringId;
        delete row.createdGroup;
      }
      state.live = [];
      state.closed = [];
      state.session = token;
      state.recoverAt = state.previous.length ? now() + STARTUP_GRACE : 0;
    }
    return state;
  }

  async function save(state) {
    state.lastObserved = now();
    await api.storage.local.set({shelf: state});
  }

  async function refresh(state) {
    const [view, {shelfBirths = {}}] = await Promise.all([snapshot(api), api.storage.session.get('shelfBirths')]);
    const births = {};
    const recorded = new Map(state.live.map(row => [row.tabId, row]));
    const refreshed = await Promise.all(view.tabs.map(async tab => {
      const old = recorded.get(tab.id);
      recorded.delete(tab.id);
      // The group may have been created between the two API queries.
      if (tab.groupId !== -1 && !view.groups.has(tab.groupId)) return old;
      if (!isManaged(tab, view.groups)) {
        // A newly created tab often spends time on Chrome's new-tab page before its first visit.
        // Only its ID and time are needed, and only during this browser session.
        const initial = tab.pendingUrl || tab.url || '';
        if (!tab.pinned && !view.groups.get(tab.groupId)?.shared &&
            ['', 'about:blank', 'chrome://newtab/', 'chrome://new-tab-page/'].includes(initial)) {
          births[tab.id] = old?.startedAt ?? shelfBirths[tab.id] ?? now();
        }
        return null;
      }
      const url = pageURL(tab);
      if (view.groups.get(tab.groupId)?.title === KEEP_TITLE) {
        // Chrome may already have restored some or all copies of this URL.
        if (old?.url !== url) {
          const index = state.previous.findIndex(row => row.url === url &&
            (row.restoringId === undefined || row.restoringId === tab.id));
          if (index !== -1) {
            state.previous.splice(index, 1);
          } else if (!old?.url) {
            const closed = state.closed.findIndex(row => row.url === url);
            if (closed !== -1) state.closed.splice(closed, 1);
          }
        }
        return {tabId: tab.id, url};
      }
      const digest = await fingerprint(state.salt, url);
      const startedAt = old?.digest ? old.startedAt : (shelfBirths[tab.id] ?? now());
      // A navigation or a move out of Keep during startup is a known live tab.
      const fresh = Boolean(state.recoverAt && (old?.fresh || old?.url || (old && old.digest !== digest)));
      return fresh ? {tabId: tab.id, startedAt, digest, fresh} : {tabId: tab.id, startedAt, digest};
    }));
    // Removal events distinguish closing an individual tab from closing its whole window.
    state.live = [...refreshed.filter(Boolean), ...recorded.values()];
    if (JSON.stringify(shelfBirths) !== JSON.stringify(births)) await api.storage.session.set({shelfBirths: births});
    return view;
  }

  async function nameNewGroup(groupId, groups) {
    const group = await api.tabGroups.get(groupId);
    if (group.shared !== false || (group.title && group.title !== KEEP_TITLE)) {
      throw new Error('New group changed');
    }
    const named = await api.tabGroups.update(groupId, {title: KEEP_TITLE, color: 'green'});
    groups.set(groupId, named ?? await api.tabGroups.get(groupId));
  }

  async function addToKeep(tab, groups, recordGroup) {
    const group = [...groups.values()].find(group =>
      group.windowId === tab.windowId && group.title === KEEP_TITLE && group.shared === false);
    if (group) {
      // A native group can be renamed or shared while the worker is processing other tabs.
      const current = await api.tabGroups.get(group.id);
      if (current.shared !== false || current.title !== KEEP_TITLE || current.windowId !== tab.windowId) {
        throw new Error('Keep group changed');
      }
      if (tab.groupId !== group.id) await api.tabs.group({groupId: group.id, tabIds: [tab.id]});
      return;
    }
    const groupId = await api.tabs.group({tabIds: [tab.id], createProperties: {windowId: tab.windowId}});
    if (recordGroup) {
      try {
        await recordGroup(groupId);
      } catch (error) {
        // The blank tab ID is already durable. A named native group permits a retry
        // using that ID even if storage could not record the intermediate group ID.
        await nameNewGroup(groupId, groups);
        throw error;
      }
    }
    await nameNewGroup(groupId, groups);
  }

  async function restore(state, view) {
    if (!state.recoverAt || now() < state.recoverAt || !view.tabs.length) return;
    const previousCounts = countBy(state.previous.filter(row => row.digest), 'digest');
    const previousTimes = new Map(state.previous.filter(row => row.digest).map(row => [row.digest, row.startedAt]));
    const currentCounts = countBy(state.live.filter(row => row.digest), 'digest');
    const byId = new Map(view.tabs.map(tab => [tab.id, tab]));
    for (const row of state.live) {
      // A digest alone cannot distinguish session restoration from opening the same URL today.
      const lastAccessed = byId.get(row.tabId)?.lastAccessed;
      const predatesRestart = lastAccessed > 0 && lastAccessed <= state.restoreBefore;
      if (predatesRestart && !row.fresh && previousCounts.get(row.digest) === 1 && currentCounts.get(row.digest) === 1) {
        row.startedAt = previousTimes.get(row.digest);
      }
      delete row.fresh;
    }
    state.previous = state.previous.filter(row => row.url);
    await save(state);

    const kept = view.tabs.filter(tab => view.groups.get(tab.groupId)?.title === KEEP_TITLE &&
      view.groups.get(tab.groupId).shared === false);
    const target = kept.find(tab => isManaged(tab, view.groups)) || kept[0] || view.tabs[0];
    for (const row of [...state.previous]) {
      // Journal the created ID before grouping. A retry can finish an interrupted operation.
      let tab;
      if (row.restoringId === undefined) {
        tab = await api.tabs.create({windowId: target.windowId, active: false, url: 'about:blank'});
        row.restoringId = tab.id;
        try {
          await save(state);
        } catch (error) {
          // Undo only the empty background tab allocated by this operation.
          const blank = await api.tabs.get(tab.id);
          if (!blank.active && !blank.highlighted && blank.groupId === -1 &&
              (blank.pendingUrl || blank.url) === 'about:blank') await api.tabs.remove(tab.id);
          throw error;
        }
      } else if (view.tabs.some(item => item.id === row.restoringId)) {
        tab = await api.tabs.get(row.restoringId);
      }
      if (tab && !tab.incognito && !tab.pinned) {
        const address = tab.pendingUrl || tab.url;
        if ((!address || address === 'about:blank') && tab.groupId === -1) {
          await addToKeep(tab, view.groups, async groupId => {
            row.createdGroup = groupId;
            await save(state);
          });
        } else if (tab.groupId === row.createdGroup) {
          const group = await api.tabGroups.get(tab.groupId);
          if (group.shared === false && !group.title) await nameNewGroup(tab.groupId, view.groups);
        }
        // Navigate only after ID journaling and final verification of a private Keep destination.
        // If the user moved or closed the tab during a retry, respect that change.
        let current = await api.tabs.get(tab.id);
        const group = current.groupId !== -1 && await api.tabGroups.get(current.groupId);
        if (group && group.shared === false && group.title === KEEP_TITLE && !current.pinned && !current.incognito) {
          const address = current.pendingUrl || current.url;
          if (!address || address === 'about:blank') {
            current = await api.tabs.update(tab.id, {url: row.url}) ?? await api.tabs.get(tab.id);
          }
          const url = pageURL(current);
          if (url) {
            state.live = state.live.filter(item => item.tabId !== tab.id);
            state.live.push({tabId: tab.id, url});
          }
        } else if ((current.pendingUrl || current.url) === 'about:blank') {
          // Both naming and journaling can fail, or the user can move the placeholder.
          // Preserve the unopened page for next startup without repeatedly allocating tabs.
          state.closed.push({tabId: -1, url: row.url, closedAt: now()});
        }
      }
      state.previous.splice(state.previous.indexOf(row), 1);
      await save(state);
    }
    state.recoverAt = 0;
    state.restoreBefore = 0;
  }

  async function sweepExpired(state, view) {
    if (state.recoverAt) return;
    const cutoff = now() - state.hours * HOUR;
    const visible = new Map(view.tabs.map(tab => [tab.id, tab]));
    for (const row of state.live) {
      if (!row.digest || row.startedAt > cutoff) continue;
      const candidate = visible.get(row.tabId);
      if (!candidate || !isManaged(candidate, view.groups) || closureHold(candidate)) continue;
      // Group names, pinning, focus and navigation can change during a scan.
      try {
        if (candidate.groupId !== -1) {
          const group = await api.tabGroups.get(candidate.groupId);
          if (group.shared !== false || group.title === KEEP_TITLE) continue;
        }
        const tab = await api.tabs.get(row.tabId);
        if (tab.windowId !== candidate.windowId || tab.groupId !== candidate.groupId ||
            pageURL(tab) !== pageURL(candidate) || !isManaged(tab, view.groups) || closureHold(tab)) continue;
        await api.tabs.remove(tab.id);
      } catch {
        // A tab may have closed, moved or been dragged. Recheck on the next alarm.
      }
    }
  }

  function tabIdentity(state, tab, mode) {
    // This transient fingerprint binds an action to the exact snapshot shown in the details page.
    return fingerprint(state.session, JSON.stringify([tab.id, tab.windowId, tab.groupId, mode, pageURL(tab)]));
  }

  async function details(state, view) {
    const records = new Map(state.live.map(row => [row.tabId, row]));
    const guideUrl = api.runtime.getURL('drop.html');
    const visible = view.tabs.filter(tab => (tab.pendingUrl || tab.url) !== guideUrl);
    const tabs = await Promise.all(visible.map(async tab => {
      const record = records.get(tab.id);
      const excluded = exclusion(tab, view.groups);
      const canMove = !excluded && Boolean(record);
      let current = 'protected';
      let holdReason = excluded || '状態を確認中';
      if (canMove) {
        current = record.url ? 'keep' : 'temporary';
        holdReason = current === 'keep' ? null : (state.recoverAt ? '起動時の照合中' : closureHold(tab));
      }
      return {
        id: tab.id, windowId: tab.windowId, index: tab.index, title: tab.title || 'タイトルなし',
        groupTitle: view.groups.get(tab.groupId)?.title || '', current, canMove, holdReason,
        deadline: current === 'temporary' ? record.startedAt + state.hours * HOUR : null,
        identity: canMove ? await tabIdentity(state, tab, current) : null
      };
    }));
    tabs.sort((left, right) => left.windowId - right.windowId || left.index - right.index);
    return {ok: true, hours: state.hours, tabs};
  }

  async function setKeep(state, view, action) {
    if (typeof action.keep !== 'boolean' || !Number.isSafeInteger(action.tabId)) throw new Error('Invalid action');
    const snapshot = view.tabs.find(item => item.id === action.tabId);
    if (!snapshot) {
      if (action.type === 'menuKeep') return;
      throw new Error('Tab unavailable');
    }
    const tab = await api.tabs.get(snapshot.id);
    if (!tab || tab.windowId !== snapshot.windowId || tab.groupId !== snapshot.groupId ||
        pageURL(tab) !== pageURL(snapshot)) throw new Error('Tab changed');
    if (tab.groupId !== -1) view.groups.set(tab.groupId, await api.tabGroups.get(tab.groupId));
    if (!isManaged(tab, view.groups)) {
      // Some native tab-strip menus are visible even on protected tabs.
      if (action.type === 'menuKeep') return;
      throw new Error('Tab unavailable');
    }
    const kept = view.groups.get(tab.groupId)?.title === KEEP_TITLE;
    if (action.type === 'menuKeep') {
      // The browser supplies the tab that was right-clicked, even for an inactive tab.
      if (action.windowId !== tab.windowId || action.groupId !== tab.groupId ||
          pageURL({url: action.clickedUrl}) !== pageURL(tab)) return;
    } else if (action.identity !== await tabIdentity(state, tab, kept ? 'keep' : 'temporary')) {
      throw new Error('Tab changed since details were displayed');
    }
    if (action.keep === kept) return;
    if (action.keep) await addToKeep(tab, view.groups);
    else await api.tabs.ungroup([tab.id]);
  }

  async function run(action = {}) {
    const state = await load();
    if (action.type === 'getHours' || action.type === 'setHours') {
      if (action.type === 'setHours') {
        if (!validHours(action.hours)) throw new Error('Invalid lifetime');
        state.hours = action.hours;
        await save(state);
      }
      return {ok: true, hours: state.hours};
    }
    const before = JSON.stringify(state);
    if (action.type === 'removed') {
      const row = state.live.find(row => row.tabId === action.tabId);
      state.live = state.live.filter(row => row.tabId !== action.tabId);
      if (action.windowClosing && row) state.closed.push({...row, closedAt: now()});
      if (!action.windowClosing) state.previous = state.previous.filter(row => row.restoringId !== action.tabId);
      await save(state);
      return;
    }
    if (action.type === 'replaced') {
      const row = state.live.find(row => row.tabId === action.removedId);
      if (row) {
        state.live = state.live.filter(item => item.tabId !== action.addedId);
        row.tabId = action.addedId;
      }
      for (const pending of state.previous) {
        if (pending.restoringId === action.removedId) pending.restoringId = action.addedId;
      }
    }
    let view = await refresh(state);
    if (view.tabs.length) {
      // Ordinary closed-window records are only needed if Chrome is in the middle of quitting.
      state.closed = state.closed.filter(row => row.url || now() - row.closedAt < 2 * STARTUP_GRACE);
    }
    if (action.type === 'setKeep' || action.type === 'menuKeep') {
      await setKeep(state, view, action);
      view = await refresh(state);
    }
    const recovering = state.recoverAt && now() >= state.recoverAt && view.tabs.length;
    if (recovering) {
      await restore(state, view);
      view = await refresh(state);
    }
    // load() can initialize a new session even when the live snapshot is empty.
    if (before !== JSON.stringify(state) || action.type === 'sweep' || action.type === 'init') await save(state);
    if (action.type === 'sweep' || recovering) await sweepExpired(state, view);
    if (action.type === 'details') {
      if (recovering) view = await refresh(state);
      return details(state, view);
    }
    if (action.type === 'setKeep' || action.type === 'menuKeep') return {ok: true};
  }

  return {run};
}

// Native tab groups disappear with their last member. Maintain a landing tab
// only where an open, private Keep group would otherwise be missing.
export function createDropTargets(api, now = () => Date.now()) {
  const guideUrl = api.runtime.getURL('drop.html');
  const pausedUntil = new Map();

  const isGuide = tab => (tab.pendingUrl || tab.url) === guideUrl;
  const isKeep = group => group?.title === KEEP_TITLE && group.shared === false;
  const canRemove = tab => tab.url === guideUrl && !tab.pendingUrl && !tab.incognito &&
    !tab.active && !tab.highlighted && !tab.pinned && !tab.audible;
  const pause = (windowId, duration) => pausedUntil.set(windowId, now() + duration);
  const paused = windowId => now() < (pausedUntil.get(windowId) ?? 0);

  async function maintainWindow(windowId, tabs, groups, owners, persist) {
    const keeps = tabs.filter(tab => isKeep(groups.get(tab.groupId)));
    if (keeps.length) {
      // Prefer real pages or previously restored guides over newly allocated
      // guides. An unrecognized exact guide is usable, but never auto-closed.
      const guides = keeps.filter(isGuide);
      for (const guide of guides) {
        if (!owners[guide.id]?.grouping) continue;
        if (owners[guide.id].borrowed) delete owners[guide.id];
        else owners[guide.id] = {windowId, groupId: guide.groupId};
        await persist();
      }
      const owned = tab => Boolean(owners[tab.id]) && !owners[tab.id].borrowed;
      const survivor = keeps.find(tab => isManaged(tab, groups)) ||
        guides.find(tab => !owned(tab) || !canRemove(tab)) || guides[0];
      // Chrome can finish restoring its native group between guide allocation
      // and grouping. Only a journaled, unfinished allocation can be tidied loose.
      const loose = tabs.filter(tab => tab.groupId === -1 && isGuide(tab) && owners[tab.id] &&
        owners[tab.id].groupId === undefined);
      if (!survivor) return;
      for (const guide of [...guides, ...loose]) {
        if (guide.id === survivor.id || !owned(guide) || !canRemove(guide)) continue;
        const other = await api.tabs.get(survivor.id);
        if (other.windowId !== windowId || other.groupId === -1 ||
            !isKeep(await api.tabGroups.get(other.groupId))) continue;
        if (guide.groupId !== -1 && !isKeep(await api.tabGroups.get(guide.groupId))) continue;
        const current = await api.tabs.get(guide.id);
        if (current.windowId === windowId && current.groupId === guide.groupId && canRemove(current)) {
          await api.tabs.remove(current.id);
          delete owners[current.id];
          await persist();
        }
      }
      return;
    }

    // Complete a naming operation interrupted by Chrome dragging a tab or by
    // service-worker suspension. A user-renamed group is never reclaimed.
    const naming = tabs.find(tab => owners[tab.id]?.grouping && isGuide(tab) && tab.groupId !== -1 &&
      groups.get(tab.groupId)?.shared === false && !groups.get(tab.groupId).title &&
      !tabs.some(other => other.id !== tab.id && other.groupId === tab.groupId));
    let guide = naming || tabs.find(tab => isGuide(tab) && tab.groupId === -1 && !tab.pinned &&
      (owners[tab.id] || (tab.url === guideUrl && !tab.pendingUrl && !tab.active && !tab.highlighted)));
    if (!guide && !tabs.some(tab => !isGuide(tab))) return;
    if (!guide) {
      // Recheck existence before allocating. Supplying the window ID avoids
      // ever implicitly creating a browser window during shutdown.
      const current = await api.tabs.query({windowId, windowType: 'normal'});
      if (paused(windowId) || !current.some(tab => !tab.incognito && !isGuide(tab))) return;
      if ((await api.tabGroups.query({windowId})).some(isKeep)) return;
      const index = current.filter(tab => tab.pinned).length;
      guide = await api.tabs.create({windowId, active: false, index, url: guideUrl});
      owners[guide.id] = {windowId};
      await persist();
    }

    const current = await api.tabs.get(guide.id);
    if (paused(windowId) || current.windowId !== windowId || current.pinned || current.incognito ||
        !isGuide(current) || current.groupId !== guide.groupId) return;
    let groupId = current.groupId;
    if (groupId === -1) {
      if ((await api.tabGroups.query({windowId})).some(isKeep)) return;
      // Journal before grouping, so a suspended worker can resume only on the
      // same guide, alone in a private untitled group. Borrowing never confers
      // permission to remove a user-opened or previously restored guide.
      const previous = owners[current.id];
      owners[current.id] = {windowId, grouping: true, borrowed: !previous || previous.borrowed === true};
      await persist();
      groupId = await api.tabs.group({tabIds: [current.id], createProperties: {windowId}});
    } else if (naming?.id !== current.id) {
      return;
    }
    const group = await api.tabGroups.get(groupId);
    const members = await api.tabs.query({windowId, windowType: 'normal', groupId});
    if (group.windowId !== windowId || group.shared !== false || group.title ||
        members.length !== 1 || members[0].id !== current.id || !isGuide(members[0])) return;
    await api.tabGroups.update(groupId, {title: KEEP_TITLE, color: 'green'});
    if (owners[current.id].borrowed) delete owners[current.id];
    else owners[current.id] = {windowId, groupId};
    await persist();
  }

  async function reconcile() {
    const [{tabs, groups}, stored] = await Promise.all([snapshot(api), api.storage.session.get('shelfGuides')]);
    const owners = stored.shelfGuides ?? {};
    const persist = () => api.storage.session.set({shelfGuides: owners});
    const byWindow = new Map();
    const byId = new Map();
    for (const tab of tabs) {
      if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
      byWindow.get(tab.windowId).push(tab);
      byId.set(String(tab.id), tab);
    }
    let changed = false;
    for (const id of Object.keys(owners)) {
      const tab = byId.get(id);
      if (tab && isGuide(tab) && tab.windowId === owners[id].windowId) continue;
      delete owners[id];
      changed = true;
    }
    if (changed) await persist();
    for (const [windowId, until] of pausedUntil) {
      if (until <= now()) pausedUntil.delete(windowId);
    }
    for (const [windowId, members] of byWindow) {
      if (paused(windowId)) continue;
      try {
        await maintainWindow(windowId, members, groups, owners, persist);
      } catch {
        // A closing window or a drag can temporarily reject tab mutations.
        // Suppress retries from events generated by our own partial operation.
        pause(windowId, 1500);
      }
    }
  }

  return {reconcile, windowClosing(windowId) { pause(windowId, STARTUP_GRACE); }};
}
