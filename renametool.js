// ---------- 工具：更改psd圖層名稱（$KV → $Product；工具選單裡目前藏起來） ----------
// 選很多個 PSD → 一個一個打開：
//   1. 圖層名稱 $KV → $Product、$KV2 → $Product2、$KV_L → $Product_L（大小寫不拘，群組也算）
//   2. 這些圖層裡「內容只寫 KV」的文字改成「Product」：
//      ・文字圖層本身：直接改字
//      ・群組：裡面的文字圖層改字，縮放置中回群組的範圍
//      ・智慧型物件（例如假圖的 KV.psb）：打開內容改字、縮放置中回色塊（畫布），存檔關閉
//   3. 有改到就存回原檔；外掛自己打開的檔案存完關掉，原本就開著的留著
// 共用 index.js 的 listLayers、canSearchChildren、collectTextLayers、writeLayerText、
// openSmartObjectContents、fitCenteredTextLayer、runModal… 等函式

(function setupRenameTool() {
  const $ = (id) => document.getElementById(id);
  if (!$("tool-rename")) {
    return;
  }

  const files = []; // 要轉換的檔案（UXP File）
  let busy = false;

  const KV_NAME = /^\$KV((?:_L)?\d*)$/i;

  // $KV → $Product、$kv2 → $Product2、$KV_l → $Product_L；不是 $KV 系列回傳 null
  function productNameOf(name) {
    const m = KV_NAME.exec(String(name || "").trim());
    return m ? `$Product${m[1].replace(/_l/i, "_L")}` : null;
  }

  // 只改「整段只寫 KV」的文字（假圖的標籤），不動真的文案
  function isKvLabel(text) {
    return /^\s*KV\s*$/i.test(String(text == null ? "" : text));
  }

  function readText(layer) {
    try {
      return layer.textItem ? layer.textItem.contents : "";
    } catch (_error) {
      return "";
    }
  }

  // ----- 畫面 -----

  function log(line) {
    const box = $("rename-log");
    const time = new Date().toTimeString().slice(0, 8);
    box.value += `${box.value ? "\n" : ""}[${time}] ${line}`;
    box.scrollTop = box.scrollHeight;
  }

  function renderList() {
    const list = $("rename-list");
    list.innerHTML = "";
    if (!files.length) {
      const empty = document.createElement("div");
      empty.textContent = "（還沒選擇 PSD）";
      empty.style.color = "#999999";
      list.appendChild(empty);
    }
    files.forEach((file, index) => {
      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.justifyContent = "space-between";
      row.style.margin = "2px 0";
      const name = document.createElement("span");
      name.textContent = file.name;
      name.title = file.nativePath || file.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "small-btn";
      remove.textContent = "移除";
      remove.addEventListener("click", () => {
        if (busy) {
          return;
        }
        files.splice(index, 1);
        renderList();
      });
      row.appendChild(name);
      row.appendChild(remove);
      list.appendChild(row);
    });
    $("rename-count").textContent = files.length ? `已選 ${files.length} 個檔案` : "";
  }

  // ----- 選檔 -----

  async function pickFiles() {
    if (busy) {
      return;
    }
    let picked;
    try {
      picked = await localFileSystem.getFileForOpening({
        allowMultiple: true,
        types: ["psd", "psb"],
      });
    } catch (error) {
      log(`❌ 無法選擇檔案：${error.message || error}`);
      return;
    }
    const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
    let added = 0;
    list.forEach((file) => {
      const key = file.nativePath || file.name;
      if (!files.some((item) => (item.nativePath || item.name) === key)) {
        files.push(file);
        added += 1;
      }
    });
    renderList();
    if (list.length) {
      log(`加入 ${added} 個檔案${added < list.length ? `（${list.length - added} 個已經在清單裡）` : ""}`);
    }
  }

  // ----- 轉換 -----

  // 所有圖層（含群組裡的），由上往下
  function allLayers(container) {
    const out = [];
    (function walk(node) {
      for (const layer of listLayers(node)) {
        out.push(layer);
        if (canSearchChildren(layer)) {
          walk(layer);
        }
      }
    })(container);
    return out;
  }

  // 一個文字圖層：KV → Product；圖層名稱是 KV 的也改成 Product
  async function relabel(layer) {
    await writeLayerText(layer, "Product");
    if (/^\s*KV\s*$/i.test(String(layer.name || ""))) {
      layer.name = "Product";
    }
  }

  // 改名後的圖層裡的 KV 文字改成 Product，回傳改了幾處
  async function relabelInside(doc, layer) {
    if (isTextLayer(layer)) {
      if (!isKvLabel(readText(layer))) {
        return 0;
      }
      await relabel(layer);
      return 1;
    }
    if (!isSmartObject(layer) && canSearchChildren(layer)) {
      const texts = collectTextLayers(layer).filter((item) => isKvLabel(readText(item)));
      if (!texts.length) {
        return 0;
      }
      const box = readLayerBounds(layer); // 群組的範圍（含色塊）
      for (const text of texts) {
        await relabel(text);
        await fitCenteredTextLayer(text, box.right - box.left, box.bottom - box.top, box.left, box.top);
      }
      return texts.length;
    }
    if (!isSmartObject(layer)) {
      return 0;
    }
    // 智慧型物件：打開內容改字（共用同一份內容的複本，第二次打開時已經是 Product，不會重複改）
    const inner = await openSmartObjectContents(doc, layer);
    let count = 0;
    try {
      const texts = collectTextLayers(inner).filter((item) => isKvLabel(readText(item)));
      const width = unitNumber(inner.width);
      const height = unitNumber(inner.height);
      for (const text of texts) {
        await relabel(text);
        // 假圖的標籤原本就是「寬度 70%、置中在色塊（整個畫布）」，Product 比較長，照同樣規則縮放
        await fitCenteredTextLayer(text, width, height, 0, 0);
        count += 1;
      }
      if (count) {
        await inner.save();
      }
    } finally {
      await closeDocumentQuietly(inner);
      if (isDocumentOpen(doc)) {
        app.activeDocument = doc;
      }
    }
    return count;
  }

  // 轉換一個檔案，回傳 { renamed: ["$KV → $Product", …], texts, saved }
  async function convertFile(file) {
    const result = { renamed: [], texts: 0, saved: false, wasOpen: false };
    await runModal(async () => {
      const opened = findOpenDocumentByPath(file.nativePath);
      result.wasOpen = Boolean(opened);
      const doc = opened || (await app.open(file));
      app.activeDocument = doc;
      try {
        const targets = allLayers(doc).filter((layer) => productNameOf(layer.name));
        for (const layer of targets) {
          const from = String(layer.name);
          const to = productNameOf(from);
          layer.name = to;
          result.renamed.push(`${from} → ${to}`);
          result.texts += await relabelInside(doc, layer);
        }
        if (result.renamed.length || result.texts) {
          app.activeDocument = doc;
          await doc.save();
          result.saved = true;
        }
      } finally {
        if (!opened && isDocumentOpen(doc)) {
          await closeDocumentQuietly(doc); // 已經存好了；沒改到的直接關
        }
      }
    }, `更改psd圖層名稱：${file.name}`);
    return result;
  }

  async function runAll() {
    if (busy) {
      return;
    }
    if (!files.length) {
      log("請先按「選擇 PSD（可多選）」");
      return;
    }
    busy = true;
    const button = $("btn-rename-run");
    button.setAttribute("disabled", "");
    let done = 0;
    let skipped = 0;
    let failed = 0;
    log(`開始轉換 ${files.length} 個檔案…`);
    try {
      for (const file of files.slice()) {
        try {
          const result = await convertFile(file);
          if (result.saved) {
            done += 1;
            log(
              `✅ ${file.name}：${result.renamed.join("、") || "圖層名稱不用改"}` +
                `${result.texts ? `；文字 KV → Product ${result.texts} 處` : ""}；已存檔` +
                `${result.wasOpen ? "（原本就開著，留著沒關）" : ""}`,
            );
          } else {
            skipped += 1;
            log(`— ${file.name}：沒有 $KV 圖層，沒有改`);
          }
        } catch (error) {
          failed += 1;
          log(`❌ ${file.name}：${describeModalError(error)}`);
        }
      }
      log(`完成：轉換 ${done} 個、不用改 ${skipped} 個${failed ? `、失敗 ${failed} 個` : ""}`);
      if (typeof showToast === "function") {
        await showToast(`轉換完成：${done} 個已存檔${failed ? `，${failed} 個失敗（看轉換記錄）` : ""}`);
      }
    } finally {
      busy = false;
      button.removeAttribute("disabled");
    }
  }

  $("btn-rename-pick").addEventListener("click", pickFiles);
  $("btn-rename-clear").addEventListener("click", () => {
    if (busy) {
      return;
    }
    files.length = 0;
    renderList();
  });
  $("btn-rename-run").addEventListener("click", runAll);
  renderList();
})();
