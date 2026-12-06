const hours = document.querySelector("#hours");
const feedback = document.querySelector("#feedback");
let lastRequested;
let revision = 0;
let delay;

async function saveHours() {
  clearTimeout(delay);
  if (hours.disabled || !hours.validity.valid) return;
  const value = hours.valueAsNumber;
  if (value === lastRequested) return;
  lastRequested = value;
  const request = ++revision;
  try {
    const result = await chrome.runtime.sendMessage({ type: "setHours", hours: value });
    if (!result?.ok || result.hours !== value) throw new Error();
    if (request === revision && hours.valueAsNumber === value) feedback.textContent = "保存しました。";
  } catch {
    if (request === revision) {
      lastRequested = undefined;
      feedback.textContent = "保存できませんでした。Enter キーで再試行できます。";
    }
  }
}

hours.addEventListener("input", () => {
  clearTimeout(delay);
  feedback.textContent = hours.validity.valid ? "" : "1〜168 の整数を入力してください。";
  // Let the user finish typing a multi-digit duration before applying it to live tabs.
  if (hours.validity.valid) delay = setTimeout(saveHours, 500);
});
hours.addEventListener("change", saveHours);
hours.addEventListener("keydown", event => {
  if (event.key === "Enter") saveHours();
});
window.addEventListener("pagehide", saveHours);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) saveHours();
});
document.querySelector("#details-link").addEventListener("click", async event => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  saveHours();
  try {
    await chrome.runtime.openOptionsPage();
    window.close();
  } catch {
    feedback.textContent = "詳細を開けませんでした。もう一度お試しください。";
  }
});

try {
  const result = await chrome.runtime.sendMessage({ type: "getHours" });
  if (!result?.ok || !Number.isInteger(result.hours)) throw new Error();
  lastRequested = result.hours;
  hours.value = result.hours;
  hours.disabled = false;
} catch {
  feedback.textContent = "期限を読み込めませんでした。ポップアップを開き直してください。";
}
