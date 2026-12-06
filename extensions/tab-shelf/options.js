const form = document.querySelector("#settings-form");
const hours = document.querySelector("#hours");
const save = document.querySelector("#save");
const feedback = document.querySelector("#feedback");
let savedHours;

async function updateSettings(write) {
  const selectedHours = hours.valueAsNumber;
  hours.disabled = true;
  save.disabled = true;
  feedback.textContent = "";
  try {
    const message = write ? { type: "setHours", hours: selectedHours } : { type: "status" };
    const status = await chrome.runtime.sendMessage(message);
    if (!status?.ok || !Number.isInteger(status.hours)) throw new Error();
    savedHours = status.hours;
    hours.value = savedHours;
    save.textContent = "変更を保存";
    if (write) feedback.textContent = `${savedHours} 時間に設定しました。`;
  } catch {
    feedback.textContent = write
      ? "保存できませんでした。もう一度お試しください。"
      : "設定を読み込めませんでした。もう一度お試しください。";
    if (savedHours === undefined) save.textContent = "読み込み直す";
  } finally {
    hours.disabled = savedHours === undefined;
    save.disabled = savedHours !== undefined && hours.valueAsNumber === savedHours;
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  // A disabled input on initial load can never be submitted as a setting.
  updateSettings(savedHours !== undefined);
});

hours.addEventListener("input", () => {
  save.disabled = hours.valueAsNumber === savedHours;
  feedback.textContent = "";
});

updateSettings(false);
