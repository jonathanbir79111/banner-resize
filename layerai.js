// ---------- 圖層製作：AI 重排圖層 ----------
// 把「圖層製作」目前圖檔裡的圖層交給 AI，重新排成新尺寸（例如橫式 $Product 455x190 → 直式 220x295），
// 回傳的版面.json 自動套用（跟按「匯入版面.json」一樣）。
// AI 服務、模型、思考程度在這裡自己選（跟 AI工具 互不影響）；API Key 共用 AI工具 存的（claude.js 的 window.aiShared）。
// tools.js 提供：window.getToolLayerAiInfo()、window.importToolLayoutJson(data, preset)、window.onLayerToolLoaded

(function setupLayerAi() {
  const $ = (id) => document.getElementById(id);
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
  const THINKING_LABELS = { LOW: "低", MEDIUM: "中", HIGH: "高", "": "模型預設" };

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
  async function renderService() {
    const ai = shared();
    const el = $("tool-ai-service");
    if (!ai) {
      el.textContent = "新增尺寸版型還沒載入，無法送出";
      return;
    }
    const s = ownSettings();
    el.textContent =
      `送出時使用：${s.label}／${s.model}` +
      (s.provider === "gemini" ? `／思考程度 ${THINKING_LABELS[s.thinkingLevel] || s.thinkingLevel}` : "");
    const key = await ai.loadKey(s.provider);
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

  $("btn-tool-ai-fill").addEventListener("click", () => fillFromTool(false));
  // 圖層製作載入新圖檔（上傳、或從 Resize 帶 $Product 過來）時自動帶入；新圖尺寸換成 Resize 的 $Product 框
  window.onLayerToolLoaded = () => {
    layersBox.value = "";
    shots.photo = null;
    shots.wire = null;
    if (fillFromTool(true)) {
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
      lines.push("4. 圖層可以互相重疊，前後層次照原本 JSON 的 order（越後面越上層）；照「要修改的地方」安排哪些要疊、疊在哪裡。");
    }
    lines.push(`5. 座標和大小都是整數像素，相對於${refine ? "畫布" : "新畫布"}。`);
    lines.push("");
    lines.push("## 輸出");
    lines.push("- 先規劃構圖，再用數字逐一檢查「一定要遵守」的每一條（實際算，不要用看的），不符合的先修正。");
    lines.push("- 只回「一個」```json 程式碼區塊，區塊外不要有任何文字；每個圖層都要完整寫出，不要省略、不要用「…」。");
    lines.push("{");
    lines.push(`  "width": ${dw}, "height": ${dh},`);
    if (stretchy.length) {
      lines.push('  "elements": {');
      lines.push(`    "${stretchy[0]}": { "x": 0, "y": 0, "w": 0, "h": 0, "fit": "stretch" },`);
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

  $("btn-tool-ai-build").addEventListener("click", () => {
    try {
      promptBox.value = buildPrompt();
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

  const pad2 = (n) => String(n).padStart(2, "0");
  function clock() {
    const d = new Date();
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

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

  cancelButton.addEventListener("click", () => {
    if (!job) {
      return;
    }
    try {
      if (job.controller) {
        job.controller.abort();
      }
    } catch (_error) {
      // 忽略
    }
    endJob();
    log("⛔ 已取消（可以修改 Prompt 後再送出）");
  });

  // ----- 送出 -----

  sendButton.addEventListener("click", async () => {
    if (job) {
      return;
    }
    const ai = shared();
    run.log = [];
    run.live = "";
    run.resultText = "";
    showView("log");
    if (!ai) {
      log("❌ 新增尺寸版型還沒載入，無法送出");
      return;
    }
    renderService();
    const settings = ownSettings();
    const apiKey = await ai.loadKey(settings.provider);
    if (!apiKey) {
      log(`❌ 還沒有 ${settings.label} 的 API Key：請到「AI面板 → 新增尺寸版型」輸入並儲存`);
      return;
    }
    let prompt = text(promptBox).trim();
    if (!prompt) {
      log("❌ 請先按「確認Prompt設定」或輸入 Prompt");
      return;
    }
    const info = typeof window.getToolLayerAiInfo === "function" ? window.getToolLayerAiInfo() : null;
    // 【原本的版面 JSON】下面還沒放內容：送出時自動帶入目前圖檔的版面
    const marker = prompt.match(/[【\[]\s*原本的版面\s*JSON\s*[】\]]/i);
    if (marker && !/[{[]/.test(prompt.slice(marker.index + marker[0].length))) {
      if (!info) {
        log("❌ Prompt 需要版面 JSON，但圖層重製還沒有圖檔");
        return;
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
        log("❌ 圖層重製還沒有圖檔，無法附上原圖／示意圖（可以取消勾選再送出）");
        return;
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
        log(`❌ 擷取失敗：${error && error.message ? error.message : error}（可以取消勾選那兩個「附上…」再送出）`);
        return;
      }
    } else if (shots.demo) {
      // 原圖、示意圖都沒勾時，Demo圖 也照樣附上
      images.push({ mimeType: shots.demo.mimeType, base64: shots.demo.base64 });
      log(`🖼️ 附上 Demo圖：${shots.demo.name}（${shots.demo.srcW}x${shots.demo.srcH} → ${shots.demo.width}x${shots.demo.height}）`);
      prompt = ai.previewNote([], shots.demo, "版面規則") + prompt;
    }

    const id = (jobSeq += 1);
    job = {
      id,
      started: Date.now(),
      controller: typeof AbortController === "function" ? new AbortController() : null,
    };
    const current = job;
    const isCurrent = () => job && job.id === id;
    sendButton.style.display = "none";
    cancelButton.style.display = "";
    log(`🚀 送出到 ${settings.label}（${settings.model}），Prompt 約 ${prompt.length} 字${images.length ? `＋圖片 ${images.length} 張` : ""}`);
    startWait();
    let thoughts = 0;
    try {
      const result = await ai.callAI({
        provider: settings.provider,
        apiKey,
        model: settings.model,
        prompt,
        images,
        signal: current.controller ? current.controller.signal : undefined,
        thinkingLevel: settings.thinkingLevel,
        onRetry: (n, wait, error) => {
          log(`⚠️ 伺服器忙碌（HTTP ${error && error.httpStatus}），${wait} 秒後第 ${n} 次重試`);
          run.live = "";
        },
        onRetryStart: (n) => log(`🔁 第 ${n} 次重試已送出，等待回傳…`),
        onEvent: (event) => {
          if (!isCurrent()) {
            return;
          }
          if (event.type === "thought") {
            thoughts += 1;
            const clean = String(event.text).replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
            log(`💭 ${clean.length > 160 ? `${clean.slice(0, 160)}…` : clean}`);
          } else if (event.type === "text") {
            if (!run.live) {
              log("✍️ 思考完成，開始寫回答…");
            }
            run.live += event.text;
            renderLog();
          } else if (event.type === "info") {
            log(event.text);
          }
        },
      });
      if (!isCurrent()) {
        return; // 已取消
      }
      endJob();
      run.live = "";
      run.resultText = result.text || "";
      log(
        `✅ 完成（${Math.round((Date.now() - current.started) / 1000)} 秒${thoughts ? `，思考 ${thoughts} 段` : ""}）` +
          (result.truncated ? "　⚠️ 回答被截斷（超過輸出上限）" : "")
      );
      showView("result");
      if ($("tool-ai-auto-import").checked) {
        await importResult();
      }
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      endJob();
      log(`❌ 失敗：${String(error && error.message ? error.message : error)}`);
    }
  });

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
      log(`❌ 無法匯入：${error.message || error}`);
      return;
    }
    if (!layout) {
      log("❌ 無法匯入：回傳的 JSON 不是版面格式（width、height、elements）");
      return;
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
            "要繼續修，在「版面規則」寫要改什麼 → 確認Prompt設定 → 送出（不滿意也可以按「還原預設值」回到套用前）"
        );
        capturePreviews().catch(() => {});
        // 右欄捲回最上面：直接看匯入後的圖層長相
        const column = document.querySelector(".split-col-ai");
        if (column) {
          setTimeout(() => {
            column.scrollTop = 0;
          }, 0);
        }
      }
    } catch (error) {
      log(`❌ 匯入失敗：${error.message || error}`);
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
    importResult();
  });

  setupOwnSettings();
  renderService();
  // 在 AI工具 存了新的 Key 再回來：滑過這區就更新 Key 狀態
  $("tool-layer-ai").addEventListener("mouseenter", () => renderService());
})();
