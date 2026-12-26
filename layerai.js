// ---------- 圖層製作：AI 重排圖層 ----------
// 把「圖層製作」目前圖檔裡的圖層交給 AI，重新排成新尺寸（例如橫式 $Product 455x190 → 直式 220x295），
// 回傳的版面.json 自動套用（跟按「匯入版面.json」一樣）。
// AI 服務、模型、思考程度在這裡自己選（跟 AI工具 互不影響）；API Key 共用 AI工具 存的（claude.js 的 window.aiShared）。
// tools.js 提供：window.getToolLayerAiInfo()、window.importToolLayoutJson(data, preset)、window.onLayerToolLoaded

(function setupLayerAi() {
  const $ = (id) => document.getElementById(id);
  const { usageLine, formatTokens, clock, MATCH_PROMPT, readMatchResult, matchRequest, readRules, abortRequest, BUSY_RETRY_WAITS } = window.askAi;
  if (!$("tool-layer-ai")) {
    return;
  }
  const srcW = $("tool-ai-src-w");
  const srcH = $("tool-ai-src-h");
  const dstW = $("tool-ai-dst-w");
  const dstH = $("tool-ai-dst-h");
  const layersBox = $("tool-ai-layers");
  const rulesBox = $("tool-ai-rules");
  const promptBox = $("tool-ai-prompt");
  const output = $("tool-ai-output");
  const sendButton = $("btn-tool-ai-send");
  const cancelButton = $("btn-tool-ai-cancel");
  const toggleButton = $("btn-tool-ai-toggle");
  const LAYOUT_MARKER = "【原本的版面 JSON】";

  const text = (el) => String((el && el.value) || "");
  const int = (el) => {
    const n = Math.round(Number(text(el)));
    return n > 0 ? n : 0;
  };

  function shared() {
    return window.aiShared || null;
  }

  // ----- 圖層製作自己的 AI 服務／模型／思考程度（跟「AI工具」互不影響；API Key 共用 AI工具 存的）-----
  // 第一次用（還沒選過）會沿用 AI工具 目前的設定，之後各記各的
  const own = { provider: "gemini", thinking: "LOW" };
  const providerPicker = $("tool-ai-provider");
  const modelInput = $("tool-ai-model");
  const thinkingPicker = $("tool-ai-thinking");
  const modelPref = (key) => `layerAiModel_${key}`;

  function setupOwnSettings() {
    const ai = shared();
    if (!ai || !ai.readPref) {
      return;
    }
    const base = ai.settings();
    own.provider = ai.readPref("layerAiProvider", base.provider);
    if (!ai.providers[own.provider]) {
      own.provider = "gemini";
    }
    own.thinking = ai.readPref("layerAiThinking", base.thinkingLevel || "default");
    if (own.thinking === "default") {
      own.thinking = "";
    }
    if (!ai.thinkingLevels.includes(own.thinking)) {
      own.thinking = "LOW";
    }
    if (providerPicker && typeof setPickerIndex === "function") {
      setPickerIndex(providerPicker, ai.providerOrder.indexOf(own.provider));
    }
    if (thinkingPicker && typeof setPickerIndex === "function") {
      setPickerIndex(thinkingPicker, ai.thinkingLevels.indexOf(own.thinking));
    }
    applyProvider(own.provider, base);
  }

  function applyProvider(next, base) {
    const ai = shared();
    own.provider = next;
    ai.writePref("layerAiProvider", next);
    const fallback =
      base && base.provider === next ? base.model : ai.providers[next].defaultModel;
    modelInput.value = ai.readPref(modelPref(next), fallback);
    $("btn-tool-ai-list-models").style.display = next === "gemini" ? "" : "none";
    $("tool-ai-thinking-field").style.display = next === "gemini" ? "" : "none";
    renderService();
  }

  function ownSettings() {
    const ai = shared();
    const p = ai.providers[own.provider] || ai.providers.gemini;
    return {
      provider: own.provider,
      label: p.label,
      model: text(modelInput).trim() || p.defaultModel,
      thinkingLevel: own.provider === "gemini" ? own.thinking : "",
    };
  }

  if (providerPicker) {
    providerPicker.addEventListener("change", (event) => {
      const ai = shared();
      if (!ai) return;
      const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
      applyProvider(ai.providerOrder[index] || "gemini");
    });
  }
  if (thinkingPicker) {
    thinkingPicker.addEventListener("change", (event) => {
      const ai = shared();
      if (!ai) return;
      const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
      own.thinking = ai.thinkingLevels[index] != null ? ai.thinkingLevels[index] : "LOW";
      ai.writePref("layerAiThinking", own.thinking || "default");
      renderService();
    });
  }
  modelInput.addEventListener("change", () => {
    const ai = shared();
    if (!ai) return;
    ai.writePref(modelPref(own.provider), text(modelInput).trim() || ai.providers[own.provider].defaultModel);
    renderService();
  });

  // 按鈕下方的狀態列（看得到的地方）；清單也展開在這裡
  // 「模型」那一格（input → .real-material-row → .prompt-field）
  function modelField() {
    return modelInput.parentNode.parentNode;
  }

  // （用自己的一行，不跟 API Key 狀態共用：滑鼠移進來會刷新 Key 狀態，訊息才不會被蓋掉）
  function modelStatus(message) {
    let el = $("tool-ai-model-status");
    if (!el) {
      el = document.createElement("span");
      el.id = "tool-ai-model-status";
      el.className = "prompt-unit";
      modelField().appendChild(el);
    }
    el.textContent = message;
  }

  function useModel(picked) {
    const ai = shared();
    modelInput.value = picked;
    ai.writePref(modelPref(own.provider), picked);
    closeInlineModels();
    renderService();
    log(`🔀 圖層重製的模型換成 ${picked}`);
  }

  function closeInlineModels() {
    const box = $("tool-ai-models-inline");
    if (box) {
      box.remove();
    }
  }

  // 跳窗開不起來時的備案：直接在「模型」欄下面展開清單，點一個就換
  function showInlineModels(models) {
    closeInlineModels();
    const box = document.createElement("div");
    box.id = "tool-ai-models-inline";
    box.className = "ai-models-body";
    box.style.minWidth = "0";
    const filter = document.createElement("input");
    filter.className = "prompt-input";
    filter.type = "text";
    filter.value = "flash";
    const count = document.createElement("span");
    count.className = "prompt-unit";
    const list = document.createElement("div");
    list.className = "ai-models-list";
    list.style.height = "260px";
    list.style.maxHeight = "260px";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "small-btn";
    close.textContent = "收起清單";
    close.addEventListener("click", closeInlineModels);
    const current = text(modelInput).trim();
    const render = () => {
      const q = String(filter.value || "").trim().toLowerCase();
      const shown = models.filter(
        (m) => !q || m.id.toLowerCase().includes(q) || String(m.displayName || "").toLowerCase().includes(q)
      );
      count.textContent = `共 ${models.length} 個${q ? `，符合 ${shown.length} 個` : ""}；點一個就換成那個模型`;
      list.innerHTML = "";
      shown.forEach((m) => {
        const row = document.createElement("div");
        row.className = "ai-model-row" + (m.id === current ? " is-current" : "");
        const id = document.createElement("div");
        id.className = "ai-model-id";
        id.textContent = m.id + (m.id === current ? "（目前）" : "");
        const name = document.createElement("div");
        name.className = "ai-model-name";
        name.textContent = m.displayName || "";
        row.appendChild(id);
        row.appendChild(name);
        if (m.description) {
          row.title = m.description;
        }
        row.addEventListener("click", () => {
          useModel(m.id);
          modelStatus(`✅ 模型換成 ${m.id}`);
        });
        list.appendChild(row);
      });
    };
    filter.addEventListener("input", render);
    box.appendChild(filter);
    box.appendChild(count);
    box.appendChild(list);
    box.appendChild(close);
    modelField().appendChild(box);
    render();
  }

  $("btn-tool-ai-list-models").addEventListener("click", async () => {
    modelStatus("讀取模型清單中…");
    try {
      const ai = shared();
      if (!ai || !ai.listModels || !ai.pickModel) {
        modelStatus("❌ 新增尺寸版型還沒載入（請 Unload → Load 外掛）");
        return;
      }
      if (job) {
        modelStatus("⏳ 正在等 AI 回傳，等它結束（或按取消）再列出模型");
        return;
      }
      const apiKey = await ai.loadKey("gemini");
      if (!apiKey) {
        modelStatus("❌ 還沒有 Gemini 的 API Key：請到「AI面板 → 新增尺寸版型」輸入並儲存");
        return;
      }
      const models = await ai.listModels(apiKey);
      modelStatus(`讀到 ${models.length} 個模型，開啟選擇視窗…`);
      let picked = "";
      try {
        picked = await ai.pickModel(models, text(modelInput).trim());
      } catch (error) {
        if (!(error && error.dialogFailed)) {
          throw error;
        }
        modelStatus(`跳窗開不起來，改在下面列出 ${models.length} 個模型（${error.message}）`);
        showInlineModels(models);
        return;
      }
      if (picked) {
        useModel(picked);
        modelStatus(`✅ 模型換成 ${picked}`);
      } else {
        modelStatus("沒有換模型");
      }
    } catch (error) {
      modelStatus(`❌ 列出可用模型失敗：${error && error.message ? error.message : error}`);
    }
  });

  // 顯示：API Key 狀態＋目前用的服務／模型／思考程度
  // 「AI 服務」右邊：目前選的服務在這台電腦的累計用量
  function renderTokenTotal() {
    const ai = shared();
    if (!ai) {
      return;
    }
    const total = ai.tokenTotal(own.provider);
    $("tool-ai-token-total").textContent =
      `總token用量：${formatTokens(total.input + total.output)}（輸入 ${formatTokens(total.input)}／輸出 ${formatTokens(total.output)}）`;
  }
  window.onTokenTotalsChanged = renderTokenTotal;

  const settingsFold = window.askAi.settingsFold("tool-ai-settings");
  async function renderService() {
    renderTokenTotal();
    const ai = shared();
    if (!ai) {
      return;
    }
    const s = ownSettings();
    const key = await ai.loadKey(s.provider);
    settingsFold.update(ownSettings(), Boolean(key)); // 讀 Key 的時候可能又改了設定，用最新的
    $("tool-ai-key-status").textContent = key
      ? `API Key：共用「新增尺寸版型」存的 ${s.label} Key（…${String(key).slice(-4)}）`
      : `API Key：還沒有 ${s.label} 的 Key，請到「AI面板 → 新增尺寸版型」輸入並儲存`;
  }

  // ----- 預覽：原圖／示意圖（跟 AI工具 一樣；點縮圖放大）-----

  const shots = { photo: null, wire: null, demo: null };
  const KIND_LABEL = { photo: "原圖", wire: "示意圖", demo: "Demo圖" };
  let previewKind = "photo";
  let previewBusy = false;
  let previewError = "";

  function showShot() {
    const img = $("tool-ai-preview-img");
    const info = $("tool-ai-preview-info");
    const shot = shots[previewKind];
    if (shot) {
      img.src = `data:${shot.mimeType};base64,${shot.base64}`;
      img.style.display = "";
      info.textContent = `${previewKind === "demo" ? "Demo圖尺寸" : "圖檔尺寸"}：${shot.srcW}x${shot.srcH}`;
      return;
    }
    img.style.display = "none";
    if (previewKind === "demo") {
      info.textContent = "還沒上傳 Demo圖";
      return;
    }
    const label = KIND_LABEL[previewKind];
    info.textContent = previewBusy ? `${label}產生中…` : `${label}還沒產生${previewError ? `：${previewError}` : ""}`;
  }

  // 重新擷取原圖和示意圖；只要一張就傳 kinds（例如 ["wire"]）
  async function capturePreviews(kinds = ["photo", "wire"]) {
    const ai = shared();
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    if (!ai || !info) {
      previewError = !ai ? "新增尺寸版型還沒載入" : "圖層重製還沒有圖檔";
      showShot();
      return [];
    }
    previewBusy = true;
    previewError = "";
    showShot();
    const errors = [];
    const done = [];
    try {
      for (const kind of kinds) {
        try {
          shots[kind] = kind === "wire" ? await ai.captureWire(info.doc, info.layout) : await ai.capturePhoto(info.doc);
          done.push({ kind, shot: shots[kind] });
        } catch (error) {
          shots[kind] = null;
          errors.push(`${kind === "wire" ? "示意圖" : "原圖"}：${error && error.message ? error.message : error}`);
        }
      }
    } finally {
      previewBusy = false;
      previewError = errors.join("；");
      showShot();
    }
    if (errors.length) {
      throw new Error(errors.join("；"));
    }
    return done;
  }

  const previewPicker = $("tool-ai-preview-kind");
  previewPicker.addEventListener("change", (event) => {
    const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
    previewKind = index === 2 ? "demo" : index === 1 ? "wire" : "photo";
    showShot();
    if (previewKind !== "demo" && !shots[previewKind] && !previewBusy) {
      capturePreviews([previewKind]).catch(() => {});
    }
  });

  $("btn-tool-ai-capture").addEventListener("click", () => {
    if (!previewBusy) {
      capturePreviews().catch(() => {});
    }
  });

  $("tool-ai-preview-img").addEventListener("click", async () => {
    const shot = shots[previewKind];
    const dialog = $("tool-ai-preview-dialog");
    if (!shot || !dialog) {
      return;
    }
    $("tool-ai-preview-large").src = `data:${shot.mimeType};base64,${shot.base64}`;
    const title = `${KIND_LABEL[previewKind]}：${shot.name}（${shot.srcW}x${shot.srcH}）`;
    openDialogCount += 1;
    try {
      await (dialog.uxpShowModal
        ? dialog.uxpShowModal({ title, resize: "both", size: { width: 920, height: 820 } })
        : dialog.showModal());
    } catch (_error) {
      // 關閉時的 reject 略過
    } finally {
      releaseDialog();
    }
  });
  $("btn-tool-ai-preview-close").addEventListener("click", () => $("tool-ai-preview-dialog").close());

  // ----- Demo圖：想要的排版參考（png／jpg／psd…，選填）。用 Photoshop 打開、合併縮圖，送出時一起附上 -----
  function showDemoButtons() {
    $("btn-tool-ai-demo-clear").style.display = shots.demo ? "" : "none";
  }

  async function uploadDemo() {
    const ai = shared();
    if (!ai) {
      log("❌ 新增尺寸版型還沒載入，無法讀取 Demo圖");
      return;
    }
    let file;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["png", "jpg", "jpeg", "webp", "psd", "psb", "tif", "tiff"] });
    } catch (error) {
      log(`❌ 無法選擇檔案：${error.message || error}`);
      return;
    }
    if (!file) {
      return;
    }
    log(`🖼️ 讀取 Demo圖：${file.name}…`);
    const opened = typeof findOpenDocumentByPath === "function" ? findOpenDocumentByPath(file.nativePath) : null;
    let doc = opened;
    try {
      if (!doc) {
        await runModal(async () => {
          doc = await app.open(file);
        }, "開啟 Demo圖");
      }
      if (!doc) {
        throw new Error("Photoshop 打不開這個檔案");
      }
      const shot = await ai.capturePhoto(doc); // 複製一份合併、縮圖，原檔不動
      shots.demo = { ...shot, name: file.name };
      previewKind = "demo";
      if (typeof setPickerIndex === "function") {
        setPickerIndex(previewPicker, 2);
      }
      showShot();
      // 選單換值的畫面更新有時比較慢：稍等再顯示一次，確定預覽是 Demo圖
      setTimeout(() => {
        previewKind = "demo";
        showShot();
      }, 80);
      log(`✅ 已上傳 Demo圖：${file.name}（${shot.srcW}x${shot.srcH}），送出時會一起附上`);
    } catch (error) {
      log(`❌ Demo圖讀取失敗：${error && error.message ? error.message : error}`);
    } finally {
      // 外掛自己打開的就關掉（原本就開著的留著）
      if (doc && !opened) {
        await runModal(() => closeDocumentQuietly(doc), "關閉 Demo圖").catch(() => {});
      }
      showDemoButtons();
    }
  }
  $("btn-tool-ai-demo-upload").addEventListener("click", uploadDemo);
  $("btn-tool-ai-demo-clear").addEventListener("click", () => {
    shots.demo = null;
    showDemoButtons();
    showShot();
    log("已移除 Demo圖");
  });

  // ----- 帶入目前圖檔：原圖尺寸、新圖尺寸（從 Resize 帶過來的 $Product 框）、圖層 -----

  // 「- Title1：說明」→ { name, desc }
  function parseLine(line) {
    const m = /^\s*[-－•]?\s*(.+?)\s*[：:]\s*(.*)$/.exec(line);
    return m ? { name: m[1], desc: m[2].trim() } : { name: null, desc: line.trim() };
  }

  function descriptions() {
    const map = new Map();
    text(layersBox)
      .split(/\r?\n/)
      .forEach((line) => {
        const item = parseLine(line);
        if (item.name) {
          map.set(item.name.toLowerCase(), item.desc);
        }
      });
    return map;
  }

  // 圖層名稱（上層在前）；已經寫過說明的同名圖層保留說明
  function layerNames(layout) {
    return (layout.order || Object.keys(layout.elements)).slice().reverse();
  }

  // ----- 可變形的圖層、背景／插圖模式 -----
  const stretchSet = new Set(); // 勾成可變形的圖層（小寫名稱）
  let stretchNames = []; // 目前圖檔的圖層（上層在前）

  function renderStretchChecks(names) {
    stretchNames = names;
    const box = $("tool-ai-stretch-checks");
    box.innerHTML = "";
    if (!names.length) {
      const hint = document.createElement("span");
      hint.className = "prompt-unit";
      hint.textContent = "（還沒有圖層）";
      box.appendChild(hint);
      return;
    }
    names.forEach((name) => {
      const label = document.createElement("label");
      label.className = "prompt-unit";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = stretchSet.has(name.toLowerCase());
      check.addEventListener("change", () => {
        if (check.checked) {
          stretchSet.add(name.toLowerCase());
        } else {
          stretchSet.delete(name.toLowerCase());
        }
      });
      label.appendChild(check);
      label.appendChild(document.createTextNode(` ${name}`));
      box.appendChild(label);
    });
  }

  const isStretchLayer = (name) => stretchSet.has(String(name).toLowerCase());
  window.isToolStretchLayer = isStretchLayer; // 版面檢查用：勾成可變形的不檢查
  const isBgTarget = (info) => {
    const name = (info && ((info.kvTarget && info.kvTarget.layerName) || info.expandName)) || "";
    return /^\$?bg$/i.test(String(name).trim());
  };

  function fillFromTool(overwriteTarget) {
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    const status = $("tool-ai-layers-status");
    if (!info) {
      status.textContent = "圖層重製還沒有圖檔：請先上傳 PSD";
      return null;
    }
    const layout = info.layout;
    srcW.value = String(layout.width);
    srcH.value = String(layout.height);
    const target = info.kvTarget;
    const alreadyTarget = target && layout.width === target.width && layout.height === target.height;
    if (target && (overwriteTarget || ((!int(dstW) || !int(dstH)) && !alreadyTarget))) {
      dstW.value = String(target.width);
      dstH.value = String(target.height);
    }
    const kept = descriptions();
    const names = layerNames(layout);
    layersBox.value = names.map((name) => `- ${name}：${kept.get(name.toLowerCase()) || ""}`).join("\n");
    // 換了一批圖層：勾過的可變形圖層只留還在的
    const present = new Set(names.map((name) => name.toLowerCase()));
    [...stretchSet].forEach((key) => {
      if (!present.has(key)) {
        stretchSet.delete(key);
      }
    });
    renderStretchChecks(names);
    if (overwriteTarget) {
      $("tool-ai-overlap").checked = isBgTarget(info); // 重製 $BG：背景／插圖模式
    }
    status.textContent =
      `已帶入 ${info.fileName || "目前圖檔"}：${layout.width}×${layout.height} px、${names.length} 個圖層` +
      (target ? `；新圖尺寸＝Resize 的 ${target.layerName} 框（${target.variantName || target.templateName}）` : "");
    renderService();
    return info;
  }

  // ----- 記住圖層說明：同一份 KV、同一個 $ 圖層、子圖層名稱都一樣，做別的尺寸時直接帶入 -----
  function descKey(info) {
    const target = info.kvTarget || {};
    const names = layerNames(info.layout)
      .map((name) => name.toLowerCase())
      .sort();
    return JSON.stringify([target.sourceName || info.fileName || "", target.layerName || info.expandName || "", names]);
  }

  function rememberDescriptions() {
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    if (shared() && info) {
      window.askAi.descStore.save(descKey(info), [...descriptions()]);
    }
  }

  // 帶入上次的說明；有帶到回傳 true
  function recallDescriptions(info) {
    const known = window.askAi.descStore.load(descKey(info));
    if (!known) {
      return false;
    }
    layersBox.value = layerNames(info.layout)
      .map((name) => `- ${name}：${known.get(name.toLowerCase()) || ""}`)
      .join("\n");
    return true;
  }

  // 切換版本：原圖尺寸＝這一版的畫布；切回原圖時新圖尺寸補回 Resize 的框
  window.onLayerVersionChanged = () => {
    dstW.value = "";
    dstH.value = "";
    if (fillFromTool(false)) {
      capturePreviews().catch(() => {});
    }
  };

  layersBox.addEventListener("change", rememberDescriptions);
  $("btn-tool-ai-fill").addEventListener("click", () => fillFromTool(false));
  // 圖層製作載入新圖檔（上傳、或從 Resize 帶 $Product 過來）時自動帶入；新圖尺寸換成 Resize 的 $Product 框
  // 換成新的圖層＝重新開始：上一個圖層的 prompt、版面規則、Demo圖、可變形勾選、回傳記錄都回到預設
  //   （AI 服務／模型／思考程度是使用者的偏好，保留）
  function resetForNewLayer() {
    layersBox.value = "";
    rulesBox.value = "";
    promptBox.value = "";
    srcW.value = "";
    srcH.value = "";
    dstW.value = "";
    dstH.value = "";
    stretchSet.clear();
    $("tool-ai-overlap").checked = false;
    shots.photo = null;
    shots.wire = null;
    shots.demo = null;
    showDemoButtons();
    showShot();
    cancelJob(); // 還在等的是上一個圖層的結果，不能套到新圖層
    auto.reset();
    run.log = [];
    run.live = "";
    run.resultText = "";
    showView("result");
  }

  // tools.js 用：換圖層之前看有沒有做到一半的
  window.layerAiState = () => ({ busy: dialogHost.busy(), prompt: Boolean(text(promptBox).trim()) });

  // 目標改成別的 layout 的框（圖檔、版本不變）：換新圖尺寸；Prompt 沒手動改過就跟著重算
  window.onLayerTargetChanged = () => {
    const untouched = Boolean(text(promptBox).trim()) && text(promptBox) === builtPrompt;
    fillFromTool(true);
    if (untouched) {
      try {
        updatePrompt();
      } catch (error) {
        log(`❌ ${error.message || error}`);
      }
    }
  };

  window.onLayerToolLoaded = () => {
    resetForNewLayer();
    const info = fillFromTool(true);
    if (info) {
      if (recallDescriptions(info)) {
        $("tool-ai-layers-status").textContent += "；✅ 已帶入這份 KV 上次的圖層說明（圖裡的文字有改的話，請重新按「圖層配對」）";
      }
      capturePreviews().catch(() => {});
    }
  };

  // ----- 確認Prompt設定：AI 自行規劃 -----

  // 框類圖層（外框、底框、色帶）：可以改寬高比，匯入時用九宮格拉伸
  function isFrameLayer(name, desc) {
    // 說明只看第一段（它「是什麼」）：「放在邊框頂端…」這種只是在講位置，不算框
    const what = String(desc || "").split(/[，,。；;（(]/)[0];
    return /border|frame|框|底板|色帶/i.test(name) || /外框|邊框|底框|框線/.test(what);
  }

  function orientation(w, h) {
    const r = w / h;
    if (r >= 1.2) return `橫式 ${Math.round(r * 100) / 100}:1`;
    if (r > 0.83) return "接近方形";
    return `直式 1:${Math.round((h / w) * 100) / 100}`;
  }

  function compactLayout(layout) {
    const elements = {};
    Object.keys(layout.elements).forEach((name) => {
      const e = layout.elements[name];
      elements[name] = { x: e.x, y: e.y, w: e.w, h: e.h };
    });
    return { width: layout.width, height: layout.height, order: layout.order, elements };
  }

  function buildPrompt() {
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    if (!info) {
      throw new Error("圖層重製還沒有圖檔：請先上傳 PSD");
    }
    const layout = info.layout;
    // 新圖尺寸沒填（或跟目前圖檔一樣）＝微調模式：畫布不變，照「版面規則」修目前的版面；
    // 微調時原圖尺寸一律用目前圖檔的（欄位沒更新到也不會寫錯）
    const refine =
      !int(dstW) || !int(dstH) || (int(dstW) === layout.width && int(dstH) === layout.height);
    const sw = refine ? layout.width : int(srcW) || layout.width;
    const sh = refine ? layout.height : int(srcH) || layout.height;
    if (refine) {
      srcW.value = String(sw);
      srcH.value = String(sh);
    }
    const dw = refine ? sw : int(dstW);
    const dh = refine ? sh : int(dstH);
    if (refine && !text(rulesBox).trim()) {
      throw new Error("新圖尺寸沒填＝微調目前的版面：請在「版面規則」寫要怎麼改（或填新圖尺寸，重新排成新尺寸）");
    }
    const names = layerNames(layout);
    if (!names.length) {
      throw new Error("目前圖檔沒有可以排的圖層");
    }
    const desc = descriptions();
    const descOf = (name) => desc.get(name.toLowerCase()) || "";
    const stretchy = names.filter((name) => isStretchLayer(name));
    const frames = names.filter((name) => !isStretchLayer(name) && isFrameLayer(name, descOf(name)));
    const others = names.filter((name) => !frames.includes(name) && !stretchy.includes(name));
    const overlap = $("tool-ai-overlap").checked;
    const ratio = (name) => {
      const e = layout.elements[name];
      return e && e.h > 0 ? Math.round((e.w / e.h) * 1000) / 1000 : 0;
    };
    const target = info.kvTarget;
    const wideToTall = sw / sh >= 1.2 && dw / dh < 1;
    const widthScale = Math.round((dw / sw) * 100) / 100;

    const lines = [];
    if (refine) {
      lines.push(
        `你是資深的廣告 Banner 設計師。下面是一個 Banner 元素${target ? `（${target.layerName}）` : ""}目前已經排好的版面，畫布 ${sw}x${sh}（${orientation(sw, sh)}）。`
      );
      lines.push("請照下面「要修改的地方」微調這個版面；畫布尺寸不變，沒提到的圖層盡量維持原本的位置和大小。");
    } else {
      lines.push(
        `你是資深的廣告 Banner 設計師。下面是一個 Banner 元素${target ? `（${target.layerName}）` : ""}裡的圖層，原本排在 ${sw}x${sh} 的畫布上。`
      );
      lines.push(`請把同一組圖層重新排進 ${dw}x${dh}（${orientation(dw, dh)}）的新畫布，做成適合這個比例、好看又好讀的版面。`);
    }
    lines.push("");
    lines.push("## 你拿到的資料");
    lines.push("- 附圖「原圖」：目前的完整設計，看每個圖層的實際內容、風格、哪些東西是一組。");
    lines.push("- 附圖「示意圖」：每個圖層的位置和名稱（色塊顏色沒有意義）。");
    lines.push(
      refine
        ? "- 最下面的「原本的版面 JSON」：每個圖層現在的 x、y、w、h（就是附圖的樣子）。"
        : "- 最下面的「原本的版面 JSON」：每個圖層在原畫布的 x、y、w、h。"
    );
    if (target && !refine) {
      lines.push(
        `- 用途：這是 Resize 版面「${target.variantName || target.templateName}」裡的 ${target.layerName}，那裡的框是 ${target.width}x${target.height}，所以要重新排成這個比例。`
      );
    }
    const described = names.filter((name) => descOf(name));
    if (described.length) {
      lines.push("- 圖層說明：");
      described.forEach((name) => lines.push(`  ・${name}：${descOf(name)}`));
    }
    if (refine) {
      lines.push("");
      lines.push("## 要修改的地方（優先遵守）");
      text(rulesBox)
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .forEach((line) => lines.push(line.trim()));
    }
    lines.push("");
    lines.push(refine ? "## 設計原則（修改時注意）" : "## 設計原則（請依原圖自己判斷怎麼套用）");
    lines.push("1. 保留原設計的閱讀順序和層次（例如 標題 → 內容 → 附註），以及圖層之間的群組關係：icon 和它旁邊的文字是一組，要一起移動、保持對齊。");
    if (refine) {
      lines.push("2. 只改「要修改的地方」提到的部分；連帶需要讓位的圖層可以跟著移動，其他的不要動。");
      lines.push(
        overlap
          ? "3. 這是背景／插圖：畫布要整個被蓋滿，不能露出空白；前後層次照原本 JSON 的 order（越後面越上層），靠前面的圖層可以蓋住後面圖層的一部分。"
          : "3. 改完之後整體還是要平衡：四周留白平均、內容不要擠在一邊。"
      );
    } else if (wideToTall) {
      lines.push("2. 橫式改直式：原本左右並排的內容改成上下堆疊；原本排成一列的東西可以拆成多列，讓內容填滿直式的高度。");
    } else {
      lines.push("2. 依新畫布的比例調整排列方向：變寬就往左右展開，變高就往上下堆疊。");
    }
    if (!refine) {
    lines.push(
      `3. 文字和 icon 要看得清楚：寬度從 ${sw} 變成 ${dw}（${widthScale} 倍），改成上下排列後橫向空間比較寬鬆，文字可以比 ${widthScale} 倍大；同類的文字圖層縮放倍率要一致。`
    );
    if (frames.length) {
      lines.push(
        `4. 框類圖層（${frames.join("、")}）要包住它框住的內容，跟著新版面改成新的寬高比；它的位置和大小由裡面的內容決定，四周留一點內距。`
      );
    }
    lines.push(
      overlap
        ? `${frames.length ? 5 : 4}. 這是背景／插圖：新畫布要整個被蓋滿，不能露出空白；前後層次照原本 JSON 的 order（越後面越上層），靠前面的圖層可以蓋住後面圖層的一部分。`
        : `${frames.length ? 5 : 4}. 整體在新畫布裡置中、四周留白平均，內容大約填滿畫布的 85%～95%，不要縮在中間一小塊、也不要一邊空一大塊。`
    );
    }
    const rules = text(rulesBox).trim();
    if (rules && !refine) {
      lines.push("");
      lines.push("## 額外要求（優先遵守）");
      rules
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .forEach((line) => lines.push(line.trim()));
    }
    lines.push("");
    lines.push("## 一定要遵守（外掛會直接照數字套用，違反就會出錯）");
    lines.push(`1. 圖層：${names.join("、")}。每個都要輸出，名稱大小寫完全一樣，不能多也不能少。`);
    if (others.length) {
      lines.push(
        `2. 寬高比不能變（w ÷ h 跟原本一樣，誤差 2% 以內，只能等比縮放）：${others.map((name) => `${name} ${ratio(name)}`).join("、")}`
      );
    }
    if (frames.length) {
      lines.push(`   框類例外：${frames.join("、")} 可以改寬高比，請在它的設定加上 "fit": "nineSlice"（外掛會用九宮格拉伸，四角不變形）。`);
    }
    if (stretchy.length) {
      lines.push(
        `   可變形例外：${stretchy.join("、")} 可以改寬高比（直接拉伸），要蓋滿的範圍就照那個範圍給 w、h，請在它的設定加上 "fit": "stretch"。`
      );
    }
    // 背景／插圖模式：沒勾的圖層也讓 AI 自己判斷能不能拉伸（勾了的一定拉伸，匯入時照 AI 寫的 fit）
    const autoFit = overlap && others.length > 0;
    if (autoFit) {
      lines.push(
        `   自行判斷例外：${others.join("、")} 裡面，大面積、沒有明確形狀、拉寬拉高也看不出變形的圖層（例如天空、海、地面、沙灘、草地色塊、漸層底色），` +
          `為了蓋滿畫布可以改寬高比，請在它的設定加上 "fit": "stretch"；有明確形狀的物件（例如樹、雲、太陽、星星、小島、人物、產品、文字、icon）一定要等比，不要加。`
      );
    }
    if (overlap) {
      lines.push(
        `3. 圖層可以超出畫布（貼邊、出血用），但每個圖層至少要有一部分在畫布內（0 ≤ x + w、x ≤ ${dw}、0 ≤ y + h、y ≤ ${dh}）。`
      );
    } else {
      lines.push(`3. 所有圖層都在畫布內：x ≥ 0、y ≥ 0、x + w ≤ ${dw}、y + h ≤ ${dh}。`);
    }
    // 不能重疊只針對 $ 圖層（Resize 版面上的元素）；$ 群組裡的子圖層（sky、sand、Word1…）本來就可以疊
    const dollars = names.filter((name) => name.startsWith("$"));
    const plain = names.filter((name) => !name.startsWith("$"));
    if (dollars.length > 1) {
      lines.push(
        `4. $ 圖層（${dollars.join("、")}）彼此不能重疊${frames.length ? `（框類圖層和它框住的內容除外）` : ""}，至少留 4px 間距` +
          (rules ? "；版面規則有特別寫貼齊或間距的，間距照版面規則（例如貼齊＝間距 0），但一樣不能重疊" : "") +
          (plain.length ? `；其他圖層（${plain.join("、")}）可以重疊，前後層次照原本 JSON 的 order（越後面越上層）。` : "。")
      );
    } else {
      lines.push(`4. 圖層可以互相重疊，前後層次照原本 JSON 的 order（越後面越上層）；照「${refine ? "要修改的地方" : "額外要求"}」安排哪些要疊、疊在哪裡。`);
    }
    lines.push(`5. 座標和大小都是整數像素，相對於${refine ? "畫布" : "新畫布"}。`);
    lines.push("");
    lines.push("## 輸出");
    lines.push("- 先規劃構圖，再用數字逐一檢查「一定要遵守」的每一條（實際算，不要用看的），不符合的先修正。");
    lines.push("- 只回「一個」```json 程式碼區塊，區塊外不要有任何文字；每個圖層都要完整寫出，不要省略、不要用「…」。");
    lines.push("{");
    lines.push(`  "width": ${dw}, "height": ${dh},`);
    if (stretchy.length || autoFit) {
      lines.push('  "elements": {');
      lines.push(`    "${stretchy.length ? stretchy[0] : "可以拉伸的圖層"}": { "x": 0, "y": 0, "w": 0, "h": 0, "fit": "stretch" },`);
      lines.push('    "圖層名稱": { "x": 0, "y": 0, "w": 0, "h": 0 }');
      lines.push("  }");
    } else {
      lines.push('  "elements": { "圖層名稱": { "x": 0, "y": 0, "w": 0, "h": 0 } }');
    }
    lines.push("}");
    lines.push("");
    lines.push(LAYOUT_MARKER);
    lines.push(JSON.stringify(compactLayout(layout), null, 2));
    return lines.join("\n");
  }

  // 外掛最後一次產生的 Prompt：跟輸入框一樣＝使用者沒有手動改過
  let builtPrompt = "";
  function updatePrompt() {
    promptBox.value = buildPrompt();
    builtPrompt = text(promptBox);
    rememberDescriptions();
  }

  $("btn-tool-ai-build").addEventListener("click", () => {
    try {
      updatePrompt();
      renderService();
    } catch (error) {
      log(`❌ ${error.message || error}`);
    }
  });

  // ----- 過程記錄＋等待動畫（跟 AI工具 一樣）-----

  const run = { log: [], live: "", resultText: "", view: "result" };
  let job = null; // { controller, started, id }
  let jobSeq = 0;
  let waitTimer = null;
  let waitTick = 0;
  const WAIT_FRAMES = ["◐", "◓", "◑", "◒"];
  const WAIT_TEXT = "等待 AI 回傳中……";

  function renderLog() {
    let body = run.log.join("\n");
    if (run.live) {
      body += `\n\n────── 回答（即時）──────\n${run.live}`;
    }
    if (waitTimer) {
      const shown = Math.min(waitTick % (WAIT_TEXT.length + 6), WAIT_TEXT.length);
      const seconds = job ? Math.round((Date.now() - job.started) / 1000) : 0;
      body += `\n\n${WAIT_FRAMES[waitTick % WAIT_FRAMES.length]} 思考 ${seconds} 秒　${WAIT_TEXT.slice(0, shown)}`;
    }
    output.value = body;
    try {
      output.scrollTop = output.scrollHeight;
    } catch (_error) {
      // 忽略
    }
  }

  function showView(view) {
    run.view = view;
    if (view === "log") {
      renderLog();
      toggleButton.textContent = "看回傳內容";
    } else {
      output.value = run.resultText;
      toggleButton.textContent = "看思考過程";
    }
  }

  function log(message) {
    run.log.push(`[${clock()}] ${message}`);
    if (run.view !== "log") {
      showView("log");
    } else {
      renderLog();
    }
  }

  toggleButton.addEventListener("click", () => showView(run.view === "log" ? "result" : "log"));

  function startWait() {
    stopWait();
    waitTick = 0;
    waitTimer = setInterval(() => {
      waitTick += 1;
      if (run.view === "log") {
        renderLog();
      }
    }, 180);
  }

  function stopWait() {
    if (waitTimer) {
      clearInterval(waitTimer);
      waitTimer = null;
    }
  }

  function endJob() {
    job = null;
    stopWait();
    sendButton.style.display = "";
    cancelButton.style.display = "none";
  }

  function beginJob() {
    job = {
      id: (jobSeq += 1),
      started: Date.now(),
      controller: window.askAi.newController(),
    };
    sendButton.style.display = "none";
    cancelButton.style.display = "";
    startWait();
    return job;
  }

  function cancelJob() {
    const current = job;
    if (current) {
      endJob();
      abortRequest(current);
    }
  }

  cancelButton.addEventListener("click", () => {
    if (!job) {
      return;
    }
    cancelJob();
    log("⛔ 已取消（可以修改 Prompt 後再送出）");
    if (auto.running()) {
      auto.stop("已停止");
    }
  });

  // 送給 AI，過程寫進「AI回傳內容」；取消回傳 null
  const requestAI = (current, options) =>
    window.askAi.requestAI({
      settings: ownSettings(),
      controller: current.controller,
      stillCurrent: () => job === current,
      log,
      retryWaits: BUSY_RETRY_WAITS,
      ...options,
    });

  // ----- 送出 -----

  // 單獨按「送出」：Prompt 沒有手動改過就先照最新的說明、規則、尺寸重新產生
  sendButton.addEventListener("click", async () => {
    if (job || auto.running()) {
      return;
    }
    run.log = [];
    try {
      const prompt = text(promptBox);
      if (!prompt.trim() || prompt === builtPrompt) {
        updatePrompt();
      } else {
        log("✏️ Prompt 有手動改過：照你改的送出（要換成最新設定請按「確認Prompt設定」）");
      }
      await sendPrompt();
    } catch (error) {
      log(`❌ 失敗：${String(error && error.message ? error.message : error)}`);
    }
  });

  // 送出 Prompt 輸入框的內容；失敗丟出錯誤，取消就直接結束
  async function sendPrompt() {
    const ai = shared();
    run.live = "";
    run.resultText = "";
    showView("log");
    if (!ai) {
      throw new Error("新增尺寸版型還沒載入，無法送出");
    }
    renderService();
    let prompt = text(promptBox).trim();
    if (!prompt) {
      throw new Error("請先按「確認Prompt設定」或輸入 Prompt");
    }
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    // 【原本的版面 JSON】下面還沒放內容：送出時自動帶入目前圖檔的版面
    const marker = prompt.match(/[【\[]\s*原本的版面\s*JSON\s*[】\]]/i);
    if (marker && !/[{[]/.test(prompt.slice(marker.index + marker[0].length))) {
      if (!info) {
        throw new Error("Prompt 需要版面 JSON，但圖層重製還沒有圖檔");
      }
      prompt = `${prompt.slice(0, marker.index + marker[0].length)}\n${JSON.stringify(compactLayout(info.layout), null, 2)}`;
      promptBox.value = prompt;
      log("📎 自動帶入目前圖檔的版面 JSON");
    }
    const images = [];
    const kinds = [];
    if ($("tool-ai-attach-photo").checked) {
      kinds.push("photo");
    }
    if ($("tool-ai-attach-wire").checked) {
      kinds.push("wire");
    }
    if (kinds.length) {
      if (!info) {
        throw new Error("圖層重製還沒有圖檔，無法附上原圖／示意圖（可以取消勾選再送出）");
      }
      log(`🖼️ 重新擷取目前圖檔的${kinds.map((kind) => (kind === "wire" ? "示意圖" : "原圖")).join("和")}…`);
      try {
        const attached = await capturePreviews(kinds);
        attached.forEach((item) => {
          images.push({ mimeType: item.shot.mimeType, base64: item.shot.base64 });
          log(
            `🖼️ 附上${item.kind === "wire" ? "示意圖" : "原圖"}（${item.shot.srcW}x${item.shot.srcH} → ${item.shot.width}x${item.shot.height}）`
          );
        });
        if (shots.demo) {
          images.push({ mimeType: shots.demo.mimeType, base64: shots.demo.base64 });
          log(`🖼️ 附上 Demo圖：${shots.demo.name}（${shots.demo.srcW}x${shots.demo.srcH} → ${shots.demo.width}x${shots.demo.height}）`);
        }
        prompt = ai.previewNote(attached, shots.demo, "版面規則") + prompt;
      } catch (error) {
        throw new Error(`擷取失敗：${error && error.message ? error.message : error}（可以取消勾選那兩個「附上…」再送出）`);
      }
    } else if (shots.demo) {
      // 原圖、示意圖都沒勾時，Demo圖 也照樣附上
      images.push({ mimeType: shots.demo.mimeType, base64: shots.demo.base64 });
      log(`🖼️ 附上 Demo圖：${shots.demo.name}（${shots.demo.srcW}x${shots.demo.srcH} → ${shots.demo.width}x${shots.demo.height}）`);
      prompt = ai.previewNote([], shots.demo, "版面規則") + prompt;
    }

    const current = beginJob();
    let result = null;
    try {
      result = await requestAI(current, {
        prompt,
        images,
        onRetry: () => {
          run.live = "";
        },
        onText: (piece) => {
          run.live += piece;
          renderLog();
        },
      });
    } finally {
      if (job === current) {
        endJob();
        run.live = "";
      }
    }
    if (!result) {
      return; // 已取消
    }
    run.resultText = result.text || "";
    log(
      `✅ 完成（${Math.round((Date.now() - current.started) / 1000)} 秒）` +
        (result.truncated ? "　⚠️ 回答被截斷（超過輸出上限）" : "")
    );
    log(usageLine(result));
    showView("result");
    if ($("tool-ai-auto-import").checked) {
      await importResult();
    }
  }

  // ----- 圖層配對、AI產prompt 的跳窗（共用元件在 askai.js） -----

  // 給 AI 的資料；一鍵重製同一輪只擷取一次
  async function captureContext(context) {
    if (!context.attached) {
      context.attached = await capturePreviews(["photo", "wire"]);
      context.images = context.attached.map((item) => ({ mimeType: item.shot.mimeType, base64: item.shot.base64 }));
    }
    return context;
  }

  // 目前圖檔的 context（還沒擷取）；沒有圖檔就丟出錯誤
  function newContext() {
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    if (!shared() || !info) {
      throw new Error(info ? "新增尺寸版型還沒載入" : "圖層重製還沒有圖檔：請先帶入圖層或上傳 PSD");
    }
    return { layout: info.layout, names: layerNames(info.layout), attached: null, images: [] };
  }

  const dialogHost = {
    settings: ownSettings,
    busy: () => Boolean(job) || auto.running(),
    status: (message) => {
      $("tool-ai-layers-status").textContent = message;
    },
    openContext: async () => captureContext(newContext()),
  };

  const matchList = window.askAi.matchPicker("tool-ai-match-list");
  window.askAi.setupAskDialog({
    prefix: "tool-ai-match",
    title: "圖層配對",
    height: 760,
    host: dialogHost,
    onOpen: ({ names }) => {
      $("tool-ai-match-prompt").value = MATCH_PROMPT;
      matchList.open(names, descriptions()); // 已經寫過的說明先帶進下拉
    },
    request: (context) => matchRequest(context, text($("tool-ai-match-prompt")).trim()),
    onResult: (body) => matchList.read(body),
    onConfirm: ({ names }) => {
      layersBox.value = names.map((name) => `- ${name}：${matchList.descOf(name)}`).join("\n");
      $("tool-ai-layers-status").textContent = "";
      rememberDescriptions();
    },
  });

  // ----- AI產prompt：AI 看原圖＋示意圖（有 Demo圖 也附上），寫出排版規則 → 可以改 → 帶入「版面規則」 -----

  // 順序＝下拉的順序
  const RULE_STEPS = [
    // 第一步（全新調整）
    "請幫我看「原圖」與「示意圖」，寫出一份版面規則，說明這些圖層在新尺寸裡要怎麼重新排列，讓畫面好看、好讀。",
    // 第二步（接續調整）
    [
      "目前排出來的結果就是「原圖」與「示意圖」。請用資深設計師的眼光檢查，找出不合理的地方，寫出一份精修用的版面規則：",
      "- 有沒有圖層互相壓到、碰到邊框，或超出畫面",
      "- 同一組的圖示和文字有沒有對齊，上下各行的左緣和間距是否一致",
      "- 整體有沒有置中，四周留白是否平均",
      "- 大小比例是否合理，重點夠不夠醒目",
      "只寫需要修改的地方，並說清楚要改成什麼樣子；已經排好的不要動。",
    ].join("\n"),
  ];
  // texts：每一步目前的內容（改過再切換也不會不見）；applied：開跳窗時的版面規則
  const ruleGen = { step: 0, texts: [], applied: "", quietUntil: 0 };

  // 新圖尺寸沒填（或跟目前一樣）＝微調目前的版面（跟 buildPrompt 一樣）
  function isRefining(layout) {
    const dw = int(dstW);
    const dh = int(dstH);
    return !dw || !dh || (dw === layout.width && dh === layout.height);
  }

  $("tool-ai-rulegen-step").addEventListener("change", (event) => {
    const step = readPickerIndex(event);
    // 程式設定下拉時 sp-picker 也會發 change，不算使用者選的
    if (Date.now() < ruleGen.quietUntil || step === ruleGen.step || !RULE_STEPS[step]) {
      return;
    }
    ruleGen.texts[ruleGen.step] = text($("tool-ai-rulegen-prompt"));
    ruleGen.step = step;
    $("tool-ai-rulegen-prompt").value = ruleGen.texts[step];
  });

  // draft：目前的版面規則（空的＝從頭寫）；Demo圖 有上傳就一起附上
  function rulesRequest({ layout, names, attached }, instruction, draft) {
    const dw = int(dstW);
    const dh = int(dstH);
    const refine = isRefining(layout);
    const desc = descriptions();
    const lines = [
      shared().previewNote(attached, shots.demo, "版面規則") + instruction,
      "",
      "## 這次的工作",
      refine
        ? `- 畫布維持 ${layout.width}x${layout.height}（${orientation(layout.width, layout.height)}），只微調目前的版面：規則只寫要修改的地方。`
        : `- 從 ${layout.width}x${layout.height}（${orientation(layout.width, layout.height)}）重新排成 ${dw}x${dh}（${orientation(dw, dh)}）。`,
      "- 你寫的規則會交給另一個 AI，由它算出每個圖層的位置和大小；你只要寫規則，不用算座標。",
      "- 圖層：",
      ...names.map((name) => `  ・${name}${desc.get(name.toLowerCase()) ? `：${desc.get(name.toLowerCase())}` : ""}`),
    ];
    if (draft && refine && draft === ruleGen.applied) {
      // 上一輪的規則已經排進目前的畫面：只給 AI 了解原本的意圖，不要整份抄回來
      lines.push("", "## 上一輪的版面規則（已經套用，只供參考；不用重複，除非畫面上沒有做到）", draft);
    } else if (draft) {
      lines.push("", "## 目前的版面規則（照上面的要求改寫，沒提到的盡量保留）", draft);
    }
    lines.push(
      "",
      "## 怎麼寫",
      "- 寫意圖和相對關係：哪些圖層是一組、誰在上誰在下、靠哪一邊、怎麼對齊、誰最醒目、哪裡要留白。",
      "- 不要寫精確的座標或像素；使用者的要求裡有指定數字時才照寫。",
      "- 圖層只能移動和縮放，不能新增、刪除或改內容；文字、圖示、商品不能壓扁拉長，外框和背景可以配合新比例。",
      "- 提到圖層時用上面的圖層名稱。",
      "- 使用者提到的每一點都要寫進規則，位置和大小都不能漏。",
      "- 並排或上下成列的圖層，寫清楚彼此怎麼對齊。",
      "",
      "## 輸出",
      "只回版面規則本身：繁體中文、一行一條、簡短具體；不要標題、前言、解釋或程式碼區塊。",
      ...window.askAi.layoutBlock(layout)
    );
    return lines.join("\n");
  }

  // 原圖＋示意圖，有上傳 Demo圖 也附上（順序跟 previewNote 的說明一樣）
  function imagesWithDemo(context) {
    return shots.demo
      ? [...context.images, { mimeType: shots.demo.mimeType, base64: shots.demo.base64 }]
      : context.images;
  }

  window.askAi.setupAskDialog({
    prefix: "tool-ai-rulegen",
    title: "AI產prompt",
    host: dialogHost,
    images: imagesWithDemo,
    height: 760,
    onOpen: (context) => {
      // 已經排成新尺寸就預選「第二步」，還沒排就是「第一步」
      ruleGen.step = isRefining(context.layout) ? 1 : 0;
      ruleGen.texts = RULE_STEPS.slice();
      ruleGen.applied = text(rulesBox).trim();
      ruleGen.quietUntil = Date.now() + 400;
      setPickerIndex($("tool-ai-rulegen-step"), ruleGen.step);
      $("tool-ai-rulegen-prompt").value = ruleGen.texts[ruleGen.step];
      $("tool-ai-rulegen-result").value = text(rulesBox); // 已經寫過的規則先帶進來，可以請 AI 接著改
    },
    request: (context) =>
      rulesRequest(context, text($("tool-ai-rulegen-prompt")).trim(), text($("tool-ai-rulegen-result")).trim()),
    onResult: (body) => {
      $("tool-ai-rulegen-result").value = readRules(body);
      return "";
    },
    onConfirm: () => {
      rulesBox.value = text($("tool-ai-rulegen-result")).trim();
    },
  });

  // ----- 一鍵重製：圖層配對 → AI產prompt → 確認Prompt設定，停在送出前讓使用者看過、修改 -----

  // 一鍵重製裡問 AI：記錄寫在下面的「AI回傳內容」面板，跟一般送出共用「取消」
  async function autoAsk(prompt, images) {
    const current = beginJob();
    try {
      const result = await requestAI(current, { prompt, images });
      if (result) {
        log(usageLine(result));
      }
      return result ? result.text || "" : "";
    } finally {
      if (job === current) {
        endJob();
      }
    }
  }

  const auto = window.askAi.createAuto({
    button: $("btn-tool-ai-auto"),
    status: $("tool-ai-auto-status"),
    steps: [
      {
        title: "圖層配對",
        work: async (context, alive) => {
        const known = descriptions();
        const empty = context.names.filter((name) => !known.get(name.toLowerCase()));
        if (!empty.length) {
          log("⏭️ 圖層說明都填好了，跳過");
          return;
        }
        await captureContext(context);
        const body = alive() ? await autoAsk(matchRequest(context, MATCH_PROMPT), context.images) : "";
        if (!alive()) {
          return;
        }
        const found = readMatchResult(body, context.names);
        // 只補空白的，自己寫的說明不蓋掉
        const kept = descriptions();
        const descOf = (name) => kept.get(name.toLowerCase()) || found.get(name.toLowerCase()) || "";
        layersBox.value = context.names.map((name) => `- ${name}：${descOf(name)}`).join("\n");
        rememberDescriptions(); // 後面的步驟失敗也不用重新配對
        const missed = context.names.filter((name) => !descOf(name));
        if (missed.length) {
          log(`⚠️ AI 沒有寫出說明：${missed.join("、")}（照樣繼續）`);
        }
      },
      },
      {
        title: "AI產prompt",
        work: async (context, alive) => {
        if (text(rulesBox).trim()) {
          log("⏭️ 已經有版面規則，照用");
          return;
        }
        await captureContext(context);
        const body = alive() ? await autoAsk(rulesRequest(context, RULE_STEPS[0], ""), imagesWithDemo(context)) : "";
        if (alive()) {
          rulesBox.value = readRules(body);
        }
      },
      },
      { title: "確認Prompt設定", work: async () => updatePrompt() },
    ],
    begin: (first) => {
      if (job) {
        throw new Error("AI 正在執行，請等它完成或先按「取消」");
      }
      if (!int(dstW) || !int(dstH)) {
        fillFromTool(false); // 例如按過「還原預設值」：補回 Resize 的框
      }
      const context = newContext();
      if (isRefining(context.layout)) {
        const error = new Error("目前已經是這個尺寸：要重排請填「新圖尺寸」，要精修請按「AI產prompt」選第二步");
        error.restart = true;
        throw error;
      }
      if (first) {
        run.log = [];
      }
      run.live = "";
      run.resultText = "";
      showView("log");
      return context;
    },
    log,
    cancel: cancelJob,
    onDone: () => window.askAi.scrollToPrompt(promptBox),
  });

  // 勾了好幾個圖層時，換到下一個就自動準備 Prompt（tools.js 呼叫）
  window.startLayerAuto = () => auto.start();

  // ----- 匯入回傳的版面：{ width, height, elements }（也接受 { layouts: [ … ] }、{ modules: [ … ] } 取第一組）-----

  function pickLayout(data) {
    if (!data || typeof data !== "object") {
      return null;
    }
    if (data.elements) {
      return data;
    }
    if (Array.isArray(data.modules) && data.modules[0]) {
      const mod = data.modules[0];
      const first = Array.isArray(mod.layouts) ? mod.layouts[0] : null;
      return first ? { width: mod.width, height: mod.height, ...first } : null;
    }
    if (Array.isArray(data.layouts) && data.layouts[0]) {
      return { width: data.width, height: data.height, ...data.layouts[0] };
    }
    if (Array.isArray(data) && data[0] && data[0].elements) {
      return data[0];
    }
    return null;
  }

  async function importResult() {
    const ai = shared();
    const body = run.view === "log" ? run.resultText : text(output);
    let layout;
    try {
      layout = pickLayout(ai.extractJson(body));
    } catch (error) {
      throw new Error(`無法匯入：${error.message || error}`);
    }
    if (!layout) {
      throw new Error("無法匯入：回傳的 JSON 不是版面格式（width、height、elements）");
    }
    const dw = int(dstW) || Math.round(Number(layout.width));
    const dh = int(dstH) || Math.round(Number(layout.height));
    if (!(Number(layout.width) > 0 && Number(layout.height) > 0)) {
      layout.width = dw;
      layout.height = dh;
    }
    // 勾成可變形的圖層：AI 忘了寫 "fit": "stretch" 也一律拉伸（不等比縮放）
    const forced = [];
    Object.keys(layout.elements || {}).forEach((key) => {
      const spec = layout.elements[key];
      const base = key.replace(/ #\d+$/, "");
      if (spec && typeof spec === "object" && isStretchLayer(base) && spec.fit !== "stretch") {
        spec.fit = "stretch";
        forced.push(key);
      }
    });
    if (forced.length) {
      log(`↔️ 可變形的圖層照框拉伸：${forced.join("、")}`);
    }
    log(`📥 匯入版面到圖層重製（${dw}x${dh}，${Object.keys(layout.elements || {}).length} 個圖層）…`);
    try {
      const done = await window.importToolLayoutJson(layout, { width: dw, height: dh });
      if (done) {
        // 接著微調：原圖尺寸＝現在的版面，新圖尺寸清空（＝微調模式）
        srcW.value = String(dw);
        srcH.value = String(dh);
        dstW.value = "";
        dstH.value = "";
        log(
          `✅ 已套用到圖層重製。原圖尺寸已更新成 ${dw}x${dh}、新圖尺寸清空：` +
            "要繼續修，在「版面規則」寫要改什麼 → 送出（不滿意也可以按「還原預設值」回到套用前）"
        );
        capturePreviews().catch(() => {});
        // 右欄捲回最上面：直接看匯入後的圖層長相
        if (typeof window.scrollAiPanelTop === "function") {
          window.scrollAiPanelTop();
        }
      }
    } catch (error) {
      throw new Error(`匯入失敗：${error.message || error}`);
    }
  }

  $("btn-tool-ai-import").addEventListener("click", () => {
    if (!shared()) {
      log("❌ 新增尺寸版型還沒載入");
      return;
    }
    if (!run.resultText && !text(output).trim()) {
      log("❌ 還沒有 AI 回傳的內容");
      return;
    }
    importResult().catch((error) => log(`❌ ${error.message || error}`));
  });

  setupOwnSettings();
  renderService();
  // 在 AI工具 存了新的 Key 再回來：滑過這區就更新 Key 狀態
  $("tool-layer-ai").addEventListener("mouseenter", () => renderService());
})();
