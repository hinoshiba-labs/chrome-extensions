// Usage: CHROME_BIN="/path/to/chrome-for-testing" node scripts/browser-smoke.mjs
// Runs only in a disposable profile using a private DevTools pipe.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const binary = process.env.CHROME_BIN;
assert.ok(binary, "Set CHROME_BIN to a Chrome for Testing executable");
const extension = resolve(process.env.EXTENSION_DIR ?? fileURLToPath(new URL("../extensions/tab-shelf/", import.meta.url)));
const profile = await mkdtemp(join(tmpdir(), "tab-shelf-smoke-"));
const site = createServer((_request, response) => {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end("<title>Test page</title><p>Tab Shelf</p>");
});
site.listen(0, "127.0.0.1");
await once(site, "listening");
const origin = "http://127.0.0.1:" + site.address().port;
let instance;

async function until(check, description, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(150);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + description);
}

function launch(extra = []) {
  const child = spawn(binary, [
    "--headless=new", "--remote-debugging-pipe", "--no-first-run",
    "--enable-features=VerticalTabs", "--window-size=1200,850", "--force-renderer-accessibility",
    "--use-mock-keychain", "--password-store=basic",
    "--no-default-browser-check", "--disable-sync", "--disable-background-networking",
    "--disable-extensions-except=" + extension, "--load-extension=" + extension,
    "--user-data-dir=" + profile, ...extra,
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  let buffer = "";
  const exited = once(child, "exit");
  // Attach a handler immediately, including when the executable cannot be launched.
  exited.catch(() => {});
  child.once("close", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(new Error("Chrome exited"));
    }
    pending.clear();
  });
  child.stdio[4].setEncoding("utf8");
  child.stdio[4].on("data", chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) {
        request.where.message += ": " + message.error.message;
        request.reject(request.where);
      }
      else request.resolve(message.result);
    }
  });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const where = new Error(method);
      const timeout = setTimeout(() => {
        pending.delete(id);
        where.message += " timed out";
        reject(where);
      }, 15000);
      pending.set(id, { resolve, reject, where, timeout });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0", error => {
        if (error) { clearTimeout(timeout); pending.delete(id); reject(error); }
      });
    });
  }
  async function context(target) {
    const { sessionId } = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    return async expression => {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
  }
  async function target(predicate) {
    return until(async () => (await send("Target.getTargets")).targetInfos.find(predicate), "Chrome target");
  }
  async function close() {
    if (child.exitCode === null && child.signalCode === null) {
      send("Browser.close").catch(() => {});
      const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
      try { await exited; } finally { clearTimeout(timer); }
    }
  }
  return { context, target, targets: async () => (await send("Target.getTargets")).targetInfos, close };
}

async function connect() {
  return until(async () => {
    const target = (await instance.targets()).find(item => item.type === "service_worker" && item.url.endsWith("/worker.js"));
    if (!target) return false;
    try {
      const worker = await instance.context(target);
      await until(() => worker("typeof globalThis.chrome?.tabs?.query === 'function'"), "extension API initialization");
      return worker;
    } catch (error) {
      if (!/target.*(closed|navigated)|context.*destroyed/i.test(error.message)) throw error;
      return false;
    }
  }, "extension service worker");
}

async function openExtensionPage(worker, filename) {
  const url = await worker("chrome.runtime.getURL(" + JSON.stringify(filename) + ")");
  const previous = new Set((await instance.targets()).map(item => item.targetId));
  const tab = await worker("chrome.tabs.create({active:false, url:" + JSON.stringify(url) + "})");
  await until(() => worker("chrome.tabs.get(" + tab.id + ").then(t => t.status === 'complete')"), filename);
  const page = await instance.context(await instance.target(item => item.url === url && !previous.has(item.targetId)));
  await until(() => page("document.readyState === 'complete'"), filename);
  return page;
}

function message(page, request) {
  return page("chrome.runtime.sendMessage(" + JSON.stringify(request) + ")");
}

// Read Chrome's own window tree: an available feature flag does not establish which strip is visible.
async function checkTabStrip(worker, vertical) {
  const url = "chrome://accessibility/";
  const tab = await worker("chrome.tabs.create({url:'chrome://accessibility/', active:true})");
  try {
    const page = await instance.context(await instance.target(item => item.url === url));
    const button = "document.querySelector('button[id^=browser_][id$=showOrRefreshTree]')";
    await until(() => page("Boolean(" + button + ")"), "Chrome native tree inspector");
    await page(button + ".click()");
    const tree = await until(() => page(`Array.from(document.querySelectorAll('pre'))
      .find(entry => entry.textContent.includes('class_name=BrowserRootView'))?.textContent`), "native window tree");
    const nodes = tree.split(/\bid=\d+ /);
    const keepHeader = nodes.find(node => /class_name=\w*Group\w* name=/.test(node) &&
      node.includes("Tab Shelf · Keep") && !node.includes("INVISIBLE"));
    assert.ok(keepHeader, "visible native Keep group header");
    for (const [name, expected] of [["Horizontal", !vertical], ["Vertical", vertical]]) {
      const region = nodes.find(node => node.includes("class_name=" + name + "TabStripRegionView"));
      assert.ok(region, "native " + name + " tab strip region");
      assert.equal(!region.includes("INVISIBLE"), expected, name + " tab strip visibility");
    }
  } finally {
    await worker("chrome.tabs.remove(" + tab.id + ")");
  }
}

async function openPopup(worker) {
  const url = await worker("chrome.runtime.getURL('popup.html')");
  await worker("chrome.action.openPopup()");
  const popup = await instance.context(await instance.target(item => item.url === url));
  await until(() => popup("document.querySelector('#hours')?.disabled === false"), "toolbar popup");
  assert.deepEqual(await popup("Array.from(document.querySelectorAll('input')).map(input => input.type)"), ["number"]);
  assert.equal(await popup("!!document.querySelector('.counts, #card, #move')"), false);
  return popup;
}

async function openDetails(worker, popup) {
  const url = await worker("chrome.runtime.getURL('options.html')");
  await popup("document.querySelector('#details-link').click()");
  const details = await instance.context(await instance.target(item => item.url === url));
  await until(() => details("!!document.querySelector('#tab-list')"), "diagnostics page");
  return details;
}

async function diagnosticRow(details, id) {
  const status = await message(details, { type: "details" });
  assert.equal(status.ok, true);
  return status.tabs.find(tab => tab.id === id);
}

// Chrome removes groups with zero members. The extension's guide keeps the native drop target alive.
async function emptyDropTarget(worker, windowId) {
  return until(() => worker(`(async () => {
    const groups = await chrome.tabGroups.query({windowId: ${windowId}, title: 'Tab Shelf · Keep'});
    if (groups.length !== 1 || groups[0].shared) return null;
    const tabs = await chrome.tabs.query({groupId: groups[0].id});
    const guide = tabs[0];
    if (tabs.length !== 1 || guide.active || guide.url !== chrome.runtime.getURL('drop.html')) return null;
    if (guide.status !== 'complete' || !guide.title.includes('ドラッグ')) return null;
    return {groupId: groups[0].id, guideId: guide.id, windowId: guide.windowId};
  })()`), "inactive guide in an empty native Keep group for window " + windowId);
}

async function moveThroughEmptyGroup(worker, details, tabId, target) {
  assert.equal(await diagnosticRow(details, target.guideId), undefined, "guide excluded from diagnostics");
  const original = await diagnosticRow(details, tabId);
  assert.equal(original.current, "temporary");
  await worker("chrome.tabs.group(" + JSON.stringify({groupId: target.groupId, tabIds: tabId}) + ")");
  await until(async () => {
    const tab = await diagnosticRow(details, tabId);
    return tab.current === "keep" && tab.deadline === null;
  }, "native move into an empty Keep group");
  const releasedAt = Date.now();
  await worker("chrome.tabs.ungroup(" + tabId + ")");
  const released = await until(async () => {
    const tab = await diagnosticRow(details, tabId);
    return tab.current === "temporary" && tab;
  }, "native move out of Keep");
  const restartedAt = released.deadline - 3_600_000;
  assert.ok(restartedAt >= releasedAt - 10 && restartedAt <= Date.now() + 10,
    "a full one-hour lifetime starts on release");
  assert.ok(released.deadline > original.deadline, "the original deadline was replaced");
  const empty = await emptyDropTarget(worker, target.windowId);
  assert.equal(await diagnosticRow(details, empty.guideId), undefined);
}

async function toggleBackgroundTab(worker, details, id, keep) {
  const row = `document.querySelector('.tab-row[data-tab-id="${id}"]')`;
  const button = row + "?.querySelector('.toggle-keep')";
  const expected = keep ? "保存グループに移す" : "一時タブに戻す";
  await until(() => details(`${button}?.textContent === ${JSON.stringify(expected)}
    && !${button}.hidden && ${button}.getAttribute('aria-disabled') !== 'true'`),
    "available diagnostics action: " + expected);
  assert.equal(await worker("chrome.tabs.get(" + id + ").then(t => t.active)"), false);
  assert.ok(await details(row + ".querySelector('.tab-title').textContent.trim()"));
  assert.match(await details(row + ".querySelector('.remaining').textContent"), keep ? /^残り / : /期限なし/);
  await details(button + ".click()");
  await until(async () => (await diagnosticRow(details, id))?.current === (keep ? "keep" : "temporary"),
    "diagnostics change for inactive tab");
  assert.equal(await worker("chrome.tabs.get(" + id + ").then(t => t.active)"), false);
}

async function createTab(worker, path, active = false) {
  const result = await worker("chrome.tabs.create(" + JSON.stringify({ url: origin + path, active }) + ")");
  await until(() => worker("chrome.tabs.get(" + result.id + ").then(t => t.status === 'complete')"), "test page");
  return result.id;
}

// Advance only the isolated worker's clock, then deliver its real Chrome alarm.
async function advanceAndSweep(worker, milliseconds) {
  await worker("globalThis.testClock ??= Date.now; Date.now = () => testClock() + " + milliseconds);
  const alarm = await worker("chrome.alarms.getAll().then(a => a[0]?.name)");
  assert.ok(alarm, "extension scheduled its alarm");
  await worker("chrome.alarms.create(" + JSON.stringify(alarm) + ", {when:testClock() + 200, periodInMinutes:1})");
}

async function matching(worker, path) {
  return worker("chrome.tabs.query({}).then(ts => ts.filter(t => t.url === " + JSON.stringify(origin + path) + "))");
}

try {
  instance = launch();
  let worker = await connect();
  const firstWindowId = await worker("chrome.windows.getLastFocused().then(window => window.id)");
  const firstTarget = await emptyDropTarget(worker, firstWindowId);
  await checkTabStrip(worker, false);
  const saved = await createTab(worker, "/keep");
  const moved = await createTab(worker, "/moved", true);
  // Exercise the native group-membership change produced by a drag, before opening any extension UI.
  await worker("chrome.tabs.group(" + JSON.stringify({groupId: firstTarget.groupId, tabIds: moved}) + ")");
  const popup = await openPopup(worker);
  assert.equal(await popup("document.querySelector('#hours').valueAsNumber"), 8);
  await popup(`const hours = document.querySelector('#hours');
    hours.value = '169';
    hours.dispatchEvent(new Event('change', {bubbles:true}));`);
  assert.equal(await popup("hours.checkValidity()"), false);
  assert.equal((await message(popup, {type: "getHours"})).hours, 8);
  await popup(`
    hours.value = '1';
    hours.dispatchEvent(new Event('input', {bubbles:true}));`);
  await until(async () => (await message(popup, {type: "getHours"})).hours === 1, "automatic duration save");
  const details = await openDetails(worker, popup);
  assert.equal((await diagnosticRow(details, moved)).current, "keep");
  await worker("chrome.tabs.ungroup(" + moved + ")");
  await moveThroughEmptyGroup(worker, details, saved, await emptyDropTarget(worker, firstWindowId));
  await toggleBackgroundTab(worker, details, saved, true);
  await toggleBackgroundTab(worker, details, saved, false);
  assert.ok((await diagnosticRow(details, saved)).deadline >= Date.now() + 3_500_000);
  await toggleBackgroundTab(worker, details, saved, true);
  const group = await worker("chrome.tabs.get(" + saved + ").then(t => t.groupId)");
  assert.equal(await worker("chrome.tabGroups.get(" + group + ").then(g => g.title)"), "Tab Shelf · Keep");

  await worker("chrome.tabs.update(" + moved + ", {active:true})");
  await createTab(worker, "/expired");
  await advanceAndSweep(worker, 7200000);
  await until(async () => !(await matching(worker, "/expired")).length, "overdue background tab removal");
  assert.equal((await matching(worker, "/keep")).length, 1);
  assert.equal((await matching(worker, "/moved")).length, 1, "active tab survives");
  await worker("Date.now = testClock");
  console.log("Passed: horizontal strip, toolbar popup, diagnostics actions, native groups and safe expiry.");
  // Leave only a blank window for Chrome to reopen. Keep must restore from the extension's own records.
  const windowId = await worker("chrome.tabs.get(" + saved + ").then(t => t.windowId)");
  const blank = await worker("chrome.windows.create({url:'about:blank',focused:false})");
  await emptyDropTarget(worker, blank.id);
  await worker("chrome.windows.remove(" + windowId + ")");
  await until(async () => !(await matching(worker, "/keep")).length, "native window teardown");
  const lastPage = await openExtensionPage(worker, "options.html");
  assert.equal((await message(lastPage, {type: "details"})).tabs.some(tab => tab.current === "keep"), false);
  await instance.close();

  // Change only this closed, disposable Chrome profile, preserving the extension's storage.
  const preferencesPath = join(profile, "Default", "Preferences");
  const preferences = JSON.parse(await readFile(preferencesPath, "utf8"));
  preferences.vertical_tabs = {...preferences.vertical_tabs, enabled: true};
  await writeFile(preferencesPath, JSON.stringify(preferences));
  instance = launch(["about:blank"]);
  worker = await connect();
  const secondPopup = await openPopup(worker);
  assert.equal(await secondPopup("document.querySelector('#hours').valueAsNumber"), 1);
  const secondPage = await openDetails(worker, secondPopup);
  await advanceAndSweep(worker, 120000);
  const restored = await until(async () => {
    const tabs = await matching(worker, "/keep");
    return tabs.length === 1 && tabs[0].groupId >= 0 && tabs[0];
  }, "cold restoration into Keep", 140000);
  assert.equal(await worker("chrome.tabGroups.get(" + restored.groupId + ").then(g => g.title)"), "Tab Shelf · Keep");
  await worker("Date.now = testClock");
  await checkTabStrip(worker, true);
  await toggleBackgroundTab(worker, secondPage, restored.id, false);
  const verticalTarget = await emptyDropTarget(worker, restored.windowId);
  await moveThroughEmptyGroup(worker, secondPage, restored.id, verticalTarget);
  await toggleBackgroundTab(worker, secondPage, restored.id, true);
  console.log("Passed: vertical strip, empty drop target, retained settings, restored Keep and inactive tab controls.");
  // Record a real open tab with a simulated creation time before the last quit.
  await worker("globalThis.testClock = Date.now; Date.now = () => testClock() - 7200000");
  const stale = await createTab(worker, "/expired-on-restart", true);
  const beforeQuit = await diagnosticRow(secondPage, stale);
  assert.ok(beforeQuit.deadline > 0 && beforeQuit.deadline < Date.now());
  await worker("Date.now = testClock");
  await createTab(worker, "/foreground", true);
  assert.equal((await diagnosticRow(secondPage, stale)).current, "temporary");
  await instance.close();

  instance = launch(["--restore-last-session"]);
  worker = await connect();
  await until(async () => (await matching(worker, "/expired-on-restart")).length === 1, "Chrome session restore");
  const resumed = await openExtensionPage(worker, "options.html");
  assert.equal((await message(resumed, { type: "details" })).hours, 1);
  await advanceAndSweep(worker, 120000);
  await until(async () => !(await matching(worker, "/expired-on-restart")).length,
    "overdue tab cleanup after session restore", 150000);
  const copies = await matching(worker, "/keep");
  assert.equal(copies.length, 1);
  assert.ok(copies[0].groupId >= 0);
  console.log("Passed: native groups, expiry, active protection, settings, and both Chrome startup modes.");
} finally {
  try { await instance?.close(); } finally {
    site.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
