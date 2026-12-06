// Usage: CHROME_BIN="/path/to/chrome-for-testing" node scripts/browser-smoke.mjs
// Runs only in a disposable profile using a private DevTools pipe.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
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
  const saved = await createTab(worker, "/keep", true);
  const page = await openExtensionPage(worker, "popup.html");
  assert.equal((await message(page, { type: "status" })).hours, 8);
  await until(() => page("document.querySelector('#card').dataset.mode === 'temporary'"), "popup for current tab");
  await page("document.querySelector('#move').click()");
  await until(() => page("document.querySelector('#card').dataset.mode === 'keep'"), "popup move into Keep");
  const group = await worker("chrome.tabs.get(" + saved + ").then(t => t.groupId)");
  assert.equal(await worker("chrome.tabGroups.get(" + group + ").then(g => g.title)"), "Tab Shelf · Keep");

  const moved = await createTab(worker, "/moved", true);
  await worker("chrome.tabs.group(" + JSON.stringify({ groupId: group, tabIds: moved }) + ")");
  const status = () => message(page, { type: "status", tabId: moved });
  await until(async () => (await status()).current === "keep", "native move into Keep");
  await worker("chrome.tabs.ungroup(" + moved + ")");
  await until(async () => (await status()).current === "temporary", "native move out of Keep");
  const options = await openExtensionPage(worker, "options.html");
  await until(() => options("document.querySelector('#hours').valueAsNumber === 8"), "default setting");
  await options(`const hours = document.querySelector('#hours');
    hours.value = '1';
    hours.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#save').click();`);
  await until(async () => (await status()).hours === 1, "changed setting");
  assert.ok((await status()).deadline >= Date.now() + 3500000);

  await createTab(worker, "/expired");
  await advanceAndSweep(worker, 7200000);
  await until(async () => !(await matching(worker, "/expired")).length, "overdue background tab removal");
  assert.equal((await matching(worker, "/keep")).length, 1);
  assert.equal((await matching(worker, "/moved")).length, 1, "active tab survives");
  await worker("Date.now = testClock");
  console.log("Passed: Keep, native ungroup, settings UI, expiry and active-tab protection.");
  // Leave only a blank window for Chrome to reopen. Keep must restore from the extension's own records.
  const windowId = await worker("chrome.tabs.get(" + saved + ").then(t => t.windowId)");
  await worker("chrome.windows.create({url:'about:blank',focused:false})");
  await worker("chrome.windows.remove(" + windowId + ")");
  assert.equal((await matching(worker, "/keep")).length, 0);
  const lastPage = await openExtensionPage(worker, "options.html");
  assert.equal((await message(lastPage, { type: "status" })).keepCount, 0);
  await instance.close();

  instance = launch(["about:blank"]);
  worker = await connect();
  const secondPage = await openExtensionPage(worker, "popup.html");
  assert.equal((await message(secondPage, { type: "status" })).hours, 1);
  await advanceAndSweep(worker, 120000);
  const restored = await until(async () => {
    const tabs = await matching(worker, "/keep");
    return tabs.length === 1 && tabs[0].groupId >= 0 && tabs[0];
  }, "cold restoration into Keep", 140000);
  assert.equal(await worker("chrome.tabGroups.get(" + restored.groupId + ").then(g => g.title)"), "Tab Shelf · Keep");
  console.log("Passed: Keep restored after cold launch.");
  await worker("Date.now = testClock");
  // Record a real open tab with a simulated creation time before the last quit.
  await worker("globalThis.testClock = Date.now; Date.now = () => testClock() - 7200000");
  const stale = await createTab(worker, "/expired-on-restart", true);
  const beforeQuit = await message(secondPage, { type: "status", tabId: stale });
  assert.ok(beforeQuit.deadline > 0 && beforeQuit.deadline < Date.now());
  await worker("Date.now = testClock");
  await createTab(worker, "/foreground", true);
  assert.equal((await message(secondPage, { type: "status", tabId: stale })).current, "temporary");
  await instance.close();

  instance = launch(["--restore-last-session"]);
  worker = await connect();
  await until(async () => (await matching(worker, "/expired-on-restart")).length === 1, "Chrome session restore");
  const resumed = await openExtensionPage(worker, "options.html");
  assert.equal((await message(resumed, { type: "status" })).hours, 1);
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
