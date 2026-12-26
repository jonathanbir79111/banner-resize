// 產出前檢查：「下載圖檔」清單勾選的尺寸、layout 還有哪些問題，列在清單上面。
//   ❌ 缺圖層（產出會少一塊）　⚠️ 還沒重製、超出畫布、縮得太小、還沒套素材
// 只提醒，不擋下載。問題由 index.js 的 exportIssues 算（只看已經記下的資料，不問 Photoshop），
// 要更新時呼叫 window.scheduleExportCheck()
(() => {
  const $ = (id) => document.getElementById(id);
  const OPEN_KEY = "bannerResizer.exportCheckOpen";
  let timer = null;
  let isOpen = true;
  try {
    isOpen = localStorage.getItem(OPEN_KEY) !== "0";
  } catch (_error) {
    // 讀不到就預設展開
  }

  // 「300×600 px _2」→「_2」；沒有編號就用全名
  function layoutLabel(variant) {
    const name = String(variant.outputDocument || "未命名");
    const m = /_\s*\d+$/.exec(name);
    return m ? m[0].replace(/\s+/g, "") : name;
  }

  // issues：[{ level: "error"｜"warn", variant, name, text, status }] → 同一個問題的 layout 併成一行，❌ 在前
  function linesOf(issues) {
    const lines = new Map();
    issues.forEach((issue) => {
      const key = `${issue.level}|${issue.name}|${issue.text}`;
      if (lines.has(key)) {
        lines.get(key).layouts.push(issue.variant);
      } else {
        lines.set(key, { ...issue, layouts: [issue.variant] });
      }
    });
    return [...lines.values()]
      .sort((a, b) => Number(b.level === "error") - Number(a.level === "error"))
      .map((line) => ({
        ...line,
        label:
          `${line.level === "error" ? "❌" : "⚠️"} ` +
          (line.name ? `${line.layouts.map(layoutLabel).join("、")}：${line.name} ${line.text}` : line.text),
      }));
  }

  function node(className, text) {
    const item = document.createElement("div");
    item.className = className;
    if (text !== undefined) {
      item.textContent = text;
    }
    return item;
  }

  function render() {
    const api = window.exportCheckApi;
    const box = $("export-check");
    if (!api || !box) {
      return;
    }
    const rows = api.rows();
    box.style.display = rows.length ? "" : "none";
    if (!rows.length) {
      return;
    }
    const groups = rows
      .map(({ template, issues }) => ({ template, lines: linesOf(issues) }))
      .filter(({ lines }) => lines.length);
    const count = groups.reduce((sum, { lines }) => sum + lines.length, 0);
    const title = $("export-check-title");
    title.textContent = count
      ? `${isOpen ? "▼" : "▶"} 產出前檢查：${rows.length} 個尺寸，發現 ${count} 個問題`
      : `✅ 產出前檢查：${rows.length} 個尺寸，沒有發現問題`;
    const list = $("export-check-list");
    list.style.display = isOpen && count ? "" : "none";
    const scroll = list.scrollTop;
    list.innerHTML = "";
    groups.forEach(({ template, lines }) => {
      list.appendChild(node("export-check-size", template.name));
      lines.forEach((line) => {
        const row = node("export-check-line", line.label);
        row.title = "點一下切到那個 layout 和圖層";
        row.addEventListener("click", async () => {
          try {
            await api.open(template, line.layouts[0], line.name, line.status);
          } catch (error) {
            await app.showAlert(`切換失敗：${(error && error.message) || error}`);
          }
        });
        list.appendChild(row);
      });
    });
    list.scrollTop = scroll;
  }

  function schedule(retry = 5) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        render();
      } catch (_error) {
        if (retry > 0) {
          schedule(retry - 1); // 素材還在擷取：等一下再看
        }
      }
    }, 300);
  }

  // 按「下載圖檔」時：還有問題就先問。回傳要不要繼續下載
  async function confirmExport() {
    let groups = [];
    try {
      groups = window.exportCheckApi
        .rows()
        .map(({ template, issues }) => ({ template, lines: linesOf(issues.filter((issue) => issue.name)) }))
        .filter(({ lines }) => lines.length);
    } catch (_error) {
      return true; // 檢查不了不擋下載
    }
    if (!groups.length) {
      return true;
    }
    const all = groups.flatMap(({ template, lines }) => [`【${template.name}】`, ...lines.map((line) => line.label)]);
    const MAX = 14;
    const shown = all.length > MAX ? [...all.slice(0, MAX), `…還有 ${all.length - MAX} 行，請看下載清單上面的檢查表`] : all;
    $("export-check-text").textContent = shown.join("\n");
    return showDialog($("export-check-dialog"), "產出前檢查").catch(() => false);
  }

  if ($("export-check-title")) {
    $("export-check-title").addEventListener("click", () => {
      isOpen = !isOpen;
      try {
        localStorage.setItem(OPEN_KEY, isOpen ? "1" : "0");
      } catch (_error) {
        // 記不住就算了
      }
      schedule();
    });
    $("btn-export-check-back").addEventListener("click", () => $("export-check-dialog").close("cancel"));
    $("btn-export-check-go").addEventListener("click", () => $("export-check-dialog").close("confirm"));
  }

  window.exportCheck = { linesOf, confirm: confirmExport };
  window.scheduleExportCheck = () => schedule();
  schedule();
})();
