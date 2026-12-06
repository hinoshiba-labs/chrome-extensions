const card = document.querySelector("#card");
const title = document.querySelector("#mode-title");
const detail = document.querySelector("#detail");
const moveButton = document.querySelector("#move");
const feedback = document.querySelector("#feedback");
const dateFormat = new Intl.DateTimeFormat("ja-JP", {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
});
let tabId;
let mode;

function render(status) {
  mode = status.current;
  card.dataset.mode = mode;
  document.querySelector("#keep-count").textContent = status.keepCount;
  document.querySelector("#temporary-count").textContent = status.temporaryCount;
  moveButton.hidden = !status.canMove;
  moveButton.textContent = mode === "keep" ? "一時タブに戻す" : "保存グループに移す";

  switch (mode) {
    case "keep":
      title.textContent = "保存タブ";
      detail.textContent = "期限なし。Chrome の再起動後もこのページを開きます。";
      break;
    case "temporary":
      title.textContent = "一時タブ";
      if (status.deadline && status.deadline <= Date.now()) {
        detail.textContent = "期限を過ぎています。表示中や音声再生中は、閉じるのを保留します。";
      } else {
        detail.textContent = status.deadline
          ? `期限は ${dateFormat.format(status.deadline)} です。`
          : `開いてから ${status.hours} 時間後が期限です。`;
      }
      break;
    case "protected":
      title.textContent = "自動整理の対象外";
      detail.textContent = "固定タブ、共有グループ、Chrome の内部ページなどは、そのまま残ります。";
      break;
    default:
      title.textContent = "タブを選んでください";
      detail.textContent = "通常のウィンドウで、管理したいタブを開いてください。";
  }
}

function showError() {
  mode = "error";
  card.dataset.mode = mode;
  title.textContent = "状態を確認できません";
  detail.textContent = "タブを開いた状態でもう一度お試しください。";
  moveButton.textContent = "もう一度確認";
  moveButton.hidden = false;
  for (const count of document.querySelectorAll(".counts dd")) count.textContent = "—";
}

async function refresh(change = false) {
  moveButton.disabled = true;
  feedback.textContent = "";
  try {
    if (!change) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!Number.isInteger(tab?.id) || tab.id < 0) throw new Error();
      tabId = tab.id;
    }

    const message = change
      ? { type: "setKeep", keep: mode !== "keep", tabId }
      : { type: "status", tabId };
    const status = await chrome.runtime.sendMessage(message);
    if (!status?.ok) throw new Error();
    render(status);
    if (change) feedback.textContent = mode === "keep" ? "保存グループに移しました。" : "一時タブに戻しました。";
  } catch {
    showError();
  } finally {
    moveButton.disabled = false;
  }
}

moveButton.addEventListener("click", () => refresh(mode !== "error"));
document.querySelector("#settings").addEventListener("click", async () => {
  try {
    await chrome.runtime.openOptionsPage();
    window.close();
  } catch {
    feedback.textContent = "設定を開けませんでした。もう一度お試しください。";
  }
});

refresh();
