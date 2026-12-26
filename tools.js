// ---------- 工具分頁 ----------
// 「psd調黑」：上傳一份 PSD（開成複本，原檔不會被改到）→ 預覽、整份或單一圖層調黑、
// 調整圖層位置大小 → 下載 PSD／PNG／JPG。
// 調黑沿用 Resize 真實素材的做法（applyBlackout／blockOutLayer…），狀態另外記在 toolStore。

(function setupTools() {
  const $ = (id) => document.getElementById(id);
  const toolPicker = $("tool-picker");
  if (!toolPicker) {
    return;
  }
  const stage = $("tool-stage");
  const layerPicker = $("tool-layer-picker");
  const FIELD_KEYS = ["left", "top", "width", "height", "rotation"];
  const FIELD_STEPS = { left: 0.5, top: 0.5, width: 1, height: 1, rotation: 1 };
  const TOOL_GRID_KEY = "bannerResizer.toolGrid"; // 圖層重製的格線設定
  const SNAPSHOT_PREFIX = "工具預設值";

  // 調黑的狀態（欄位同 newRealMaterial，給 applyBlackout 等共用函式用）
  const toolStore = {
    doc: null,
    fileName: "",
    baseName: "",
    blackout: new Map(),
    blackoutAll: false,
    blocks: new Map(),
    // 從 Resize 帶過來重新製作的 $ 群組（例如 $Product）：列出它裡面的子圖層，方便一個一個調
    expandName: "",
    // 要做的目標框 { layerName, width, height, canvasW, canvasH, templateName, variantName }
    kvTarget: null,
    // psd調黑的範圍：所有圖層（$BG、背景圖層除外）
    targets: (doc) =>
      toolLayers(doc).filter(
        (layer) =>
          !sameLayerName(layer.name, "$BG") && !layer.isBackgroundLayer,
      ),
  };

  const view = {
    layers: [], // 由上到下
    info: {}, // id → { name, bounds, visible }
    images: {}, // id → dataUrl
    rotation: {}, // id → 這個工具轉過的角度
    selectedId: null,
    scale: 1,
    shownFields: null,
    snapshot: null, // { name, store, rotation }
    snapshotCount: 0,
    busy: false,
    dirty: false, // 目前這一版有還沒存進版本的調整
    nodes: {}, // id → 預覽的 img
    imgCache: {}, // id → { src, node }
    renderedWidth: 0,
    captureNote: "",
    lastClick: null,
    textEdit: null,
    selection: null,
  };

  // base：剛載入時的版面；off：使用者取消勾選的問題
  const layoutCheck = { on: false, base: null, issues: [], off: new Set() };

  // ----- 選工具 -----

  // 選單順序：0＝AI工具（claude.js）、1＝圖層製作、2＝將KV轉換Product（renametool.js）
  const TOOL_AI = 0;
  const TOOL_LAYER = 1;
  const TOOL_RENAME = 2;
  let currentTool = TOOL_AI;

  function showTool(index) {
    currentTool = index;
    $("tools-empty").style.display =
      index === TOOL_AI || index === TOOL_LAYER || index === TOOL_RENAME ? "none" : "";
    $("tool-blackout").style.display = index === TOOL_LAYER ? "" : "none";
    const renameView = $("tool-rename");
    if (renameView) {
      renameView.style.display = index === TOOL_RENAME ? "" : "none";
    }
    const aiView = $("tool-claude");
    if (aiView) {
      aiView.style.display = index === TOOL_AI ? "" : "none";
    }
    if (index === TOOL_LAYER) {
      setTimeout(render, 0);
    }
    if (index === TOOL_AI) {
      notifyAiToolShown();
    }
  }

  // AI工具出現在畫面上（「工具」分頁正在顯示）時通知 claude.js（只顯示提示，不自動讀取）
  function notifyAiToolShown() {
    const tab = $("main-view-tools");
    if (tab && tab.style.display === "none") {
      return;
    }
    setTimeout(() => {
      if (typeof window.onAiToolShown === "function") {
        window.onAiToolShown();
      }
    }, 0);
  }

  toolPicker.addEventListener("change", (event) =>
    showTool(readPickerIndex(event)),
  );
  // 預選「AI工具」
  setPickerIndex(toolPicker, TOOL_AI);
  showTool(TOOL_AI);
  // 切到「工具」分頁時：圖層製作的預覽區才有寬度，重畫一次；AI工具只提示按「讀取目前 PSD」
  document.querySelectorAll('[data-main-tab="tools"]').forEach((button) => {
    button.addEventListener("click", () =>
      setTimeout(() => {
        if (currentTool === TOOL_LAYER) {
          render();
        } else if (currentTool === TOOL_AI) {
          notifyAiToolShown();
        }
      }, 0),
    );
  });

  // ----- 文件與圖層 -----

  // 套入模板後的即時同步：{ doc, template, name, variant, finished, base（上次寫入時的樣子） }；
  // 換圖層、重新載入就結束。帶入已經套入過的圖層也會直接開始（startLiveIfRemade）。null＝沒有在同步
  let live = null;

  function docOpen() {
    return Boolean(toolStore.doc && isDocumentOpen(toolStore.doc));
  }

  function docSize() {
    const doc = toolStore.doc;
    return { W: unitNumber(doc.width), H: unitNumber(doc.height) };
  }

  // $ 開頭的圖層（群組也算一個）；其他群組往裡找；「圖層調黑」藏起來的原圖層不列
  function toolLayers(doc) {
    const out = collectToolLayers(doc);
    // 沒記得要展開哪個群組（例如 Reload 外掛後，_Product製作 複本還開著）：
    // 整份圖檔除了 $BG 只剩一個 $ 群組＝就是要製作的那個元素，自動展開它的子圖層
    if (!toolStore.expandName) {
      const parts = out.filter((layer) => !sameLayerName(String(layer.name || "").trim(), "$BG"));
      if (parts.length === 1 && canSearchChildren(parts[0]) && listLayers(parts[0]).length) {
        toolStore.expandName = String(parts[0].name || "").trim();
        return collectToolLayers(doc);
      }
    }
    return out;
  }

  function collectToolLayers(doc) {
    const hiddenOriginals = new Set(
      [...toolStore.blocks.values()].map((record) => record.originalId),
    );
    const out = [];
    (function walk(node) {
      for (const layer of listLayers(node)) {
        if (hiddenOriginals.has(layer.id)) {
          continue;
        }
        const name = String(layer.name || "").trim();
        const expand =
          Boolean(toolStore.expandName) && sameLayerName(name, toolStore.expandName);
        if ((!name.startsWith("$") || expand) && canSearchChildren(layer)) {
          walk(layer);
        } else {
          out.push(layer);
        }
      }
    })(doc);
    return out;
  }

  function findLayer(id) {
    return docOpen()
      ? findLayerWhere(toolStore.doc, (item) => item.id === id)
      : null;
  }

  function selectedLayer() {
    return view.selectedId == null ? null : findLayer(view.selectedId);
  }

  function refreshLayers() {
    if (!docOpen()) {
      view.layers = [];
      view.info = {};
      return;
    }
    view.layers = toolLayers(toolStore.doc);
    view.info = {};
    view.layers.forEach((layer) => {
      let bounds = null;
      try {
        bounds = readLayerBounds(layer);
      } catch (_error) {
        bounds = null;
      }
      view.info[layer.id] = {
        name: String(layer.name),
        bounds,
        visible: Boolean(layer.visible),
      };
    });
    if (view.selectedId != null && !view.info[view.selectedId]) {
      view.selectedId = null;
    }
  }

  // 擷取圖層的預覽圖（沒給 ids＝全部）
  async function capture(ids) {
    if (!docOpen()) {
      return;
    }
    const doc = toolStore.doc;
    const targets = ids
      ? view.layers.filter((layer) => ids.includes(layer.id))
      : view.layers;
    const tempFolder = await localFileSystem.getTemporaryFolder();
    const failed = [];
    await runModal(async () => {
      await closeLeftoverPreviewDocuments();
      for (const layer of targets) {
        const info = view.info[layer.id];
        const b = info && info.bounds;
        if (!b || !(b.right - b.left >= 1 && b.bottom - b.top >= 1)) {
          delete view.images[layer.id];
          continue;
        }
        try {
          const file = await tempFolder.createFile(
            `tool-preview-${doc.id}-${layer.id}.png`,
            {
              overwrite: true,
            },
          );
          await exportLayerPreviewPng(doc, layer, file, String(layer.name));
          const buffer = await file.read({ format: formats.binary });
          view.images[layer.id] =
            `data:image/png;base64,${arrayBufferToBase64(buffer)}`;
        } catch (error) {
          delete view.images[layer.id];
          failed.push(`${layer.name}：${error.message || error}`);
        }
      }
      await closeLeftoverPreviewDocuments();
      app.activeDocument = doc;
    }, "擷取工具預覽");
    view.captureNote = failed.length
      ? `有圖層沒擷取到預覽：${failed.join("、")}`
      : "";
    setStatus();
  }

  // 擷取整段失敗（例如剛做完大動作，Photoshop 還在忙）：等一下再試一次；還是失敗就把原因顯示在檔名那一行，
  // 不往外丟（不然圖層都排好了卻跳「失敗」，預覽也只剩外框）
  async function captureWithRetry(ids) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await capture(ids);
        return;
      } catch (error) {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          refreshLayers();
          continue;
        }
        view.captureNote = `預覽擷取失敗（圖層已經套用）：${describeModalError(error)}`;
        setStatus();
      }
    }
  }

  // Photoshop 改完後：重讀圖層 → 擷取（給 ids 只擷取這些；"all"＝全部；不給＝不擷取）→ 重畫
  async function reload(captureIds) {
    refreshLayers();
    if (captureIds === "all") {
      view.images = {};
      await captureWithRetry();
    } else if (captureIds && captureIds.length) {
      await captureWithRetry(captureIds);
    }
    refreshLayers();
    fillLayerPicker();
    render();
    syncButtons();
    showFields();
    renderLayoutCheck();
  }

  // 跑一段 Photoshop 動作；期間按鈕不能重複按
  // edits：會改到 PSD（預設），這一版就有還沒存的調整。work(dirty)：dirty＝開始前有沒有還沒存的調整
  async function task(label, work, { edits = true } = {}) {
    if (view.busy) {
      return;
    }
    if (!docOpen()) {
      resetAll();
      await app.showAlert(
        "還沒有上傳圖檔（或工具的 PSD 已經關閉），請先按「上傳圖層psd」或「上傳kv.psd」",
      );
      return;
    }
    view.busy = true;
    const dirty = view.dirty;
    view.dirty = dirty || edits;
    view.unsaved = view.unsaved || edits;
    try {
      await work(dirty);
    } catch (error) {
      await app.showAlert(`${label}失敗：${describeModalError(error)}`);
      try {
        view.imgCache = {};
        await reload("all"); // 做到一半的改動也要重新擷取，預覽才不會只剩外框
      } catch (_error) {
        // 重讀失敗就算了
      }
    } finally {
      view.busy = false;
    }
  }

  function setStatus(text) {
    $("tool-file-label").textContent =
      text ||
      view.captureNote ||
      // 從 Resize 帶過來的圖層：檔名是外掛的複本，不用顯示
      (toolStore.fileName && !toolStore.kvTarget ? `圖檔：${toolStore.fileName}` : "");
  }

  function resetAll() {
    stopLive();
    layoutCheck.on = false;
    layoutCheck.base = null;
    $("tool-version-row").style.display = "none";
    $("tool-check").style.display = "none";
    toolStore.doc = null;
    toolStore.fileName = "";
    toolStore.blackout = new Map();
    toolStore.blackoutAll = false;
    toolStore.blocks = new Map();
    toolStore.expandName = "";
    toolStore.kvTarget = null;
    view.layers = [];
    view.info = {};
    view.images = {};
    view.imgCache = {};
    view.captureNote = "";
    view.rotation = {};
    view.selectedId = null;
    view.snapshot = null;
    view.unsaved = false;
    closeTextEditor();
    $("btn-tool-blackout-all").style.display = "none";
    $("btn-tool-upload-real").style.display = "none";
    setStatus("");
  }

  // ----- 上傳 -----

  $("btn-tool-upload").addEventListener("click", async () => {
    if (view.busy || !(await confirmLeave())) {
      return;
    }
    let file = null;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["psd"] });
    } catch (error) {
      await app.showAlert(`無法選擇檔案：${error.message || error}`);
      return;
    }
    if (!file) {
      return;
    }
    if (!/\.psd$/i.test(file.name)) {
      await app.showAlert("只能上傳 .psd");
      return;
    }
    view.busy = true;
    let uploaded = false;
    try {
      await loadToolCopy(
        async () => {
          const opened = findOpenDocumentByPath(file.nativePath);
          const src = opened || (await app.open(file));
          app.activeDocument = src;
          const copy = await src.duplicate(`${stripExtension(src.name)}_工具複本`);
          if (!opened) {
            await closeDocumentQuietly(src);
          }
          return copy;
        },
        file.name,
      );
      // 上傳圖層psd：「要重製的圖層」列這份 PSD 的 $ 圖層，勾了直接在這份裡展開
      resetRemakePick("local");
      renderRemakeLayers();
      uploaded = true;
    } catch (error) {
      await app.showAlert(`上傳失敗：${describeModalError(error)}`);
    } finally {
      view.busy = false;
    }
    // 整份 PSD 只有一個 $ 圖層（例如 $BG.psd）：直接勾它、帶進「重製圖層」，圖層清單展開成它裡面的子圖層
    if (uploaded && docOpen()) {
      const names = docDollarNames(toolStore.doc);
      if (names.length === 1) {
        remakePick.checked = names;
        renderRemakeLayers();
      }
    }
  });

  // 關掉上一份工具複本 → makeCopy() 做出新複本（在 modal 裡跑）→ 載入預覽。
  // setup(copy)：載入預覽前要先設定的（例如要展開的 $ 群組）；pickSelected()：預設選哪個圖層 id
  async function loadToolCopy(makeCopy, fileName, setup, pickSelected) {
    const busy = startBusy("帶入圖層中，Photoshop 會停一下…");
    try {
      await busy.ready;
      return await openToolCopy(makeCopy, fileName, setup, pickSelected, busy);
    } finally {
      busy.done();
    }
  }

  async function openToolCopy(makeCopy, fileName, setup, pickSelected, busy) {
    if (docOpen()) {
      const old = toolStore.doc;
      await runModal(() => closeDocumentQuietly(old), "關閉工具複本");
    }
    resetAll();
    let copy = null;
    await runModal(async () => {
      copy = await makeCopy();
      if (copy) {
        app.activeDocument = copy;
      }
    }, "開啟工具圖檔（複本）");
    if (!copy) {
      throw new Error("無法建立 PSD 的複本");
    }
    toolStore.doc = copy;
    toolStore.fileName = `${fileName}（複本）`;
    toolStore.baseName = stripExtension(fileName);
    if (setup) {
      setup(copy);
    }
    $("btn-tool-blackout-all").style.display = "";
    $("btn-tool-upload-real").style.display = "";
    setStatus("擷取預覽中…");
    await busy.update("擷取圖層預覽中…");
    refreshLayers();
    const picked = pickSelected ? pickSelected() : null;
    view.selectedId = picked != null ? picked : view.layers.length ? view.layers[0].id : null;
    await reload("all");
    setStatus("");
    await saveSnapshot();
    // 通知 AI 重排區塊（layerai.js）帶入原圖尺寸、新圖尺寸、圖層
    rememberBaseLayout();
    if (typeof window.onLayerToolLoaded === "function") {
      try {
        window.onLayerToolLoaded();
      } catch (_error) {
        // 忽略
      }
    }
    return copy;
  }

  // 只留下這個圖層（群組）：其他圖層刪掉，畫布裁成它的範圍（左上角對齊 0,0）。
  // 圖層製作的原圖尺寸＝$Product 本身的大小，AI 重排和匯入版面.json 都以它為準
  // region：圖層在畫面上看得到的範圍（沒給就在這裡量）。$BG 常有雲、樹超出畫布，
  // 照整個群組的範圍裁，畫布會變大、背景旁邊露出白邊
  async function isolateLayer(doc, name, region) {
    const target = findLayerByName(doc, name);
    if (!target) {
      return;
    }
    const b = region || visibleLayerBounds(doc, target, name); // 其他圖層還在時量，工作區域才找得到
    const contains = (node) =>
      canSearchChildren(node) &&
      listLayers(node).some((child) => child.id === target.id || contains(child));
    const prune = async (container) => {
      for (const layer of listLayers(container)) {
        if (layer.id === target.id) {
          continue;
        }
        if (contains(layer)) {
          await prune(layer);
          continue;
        }
        try {
          // 群組連裡面的子圖層一起刪（只刪群組時，有些版本會把子圖層留在外面，圖層清單就會混進別的圖層）
          await deleteLayerDeep(doc, layer);
        } catch (_error) {
          // 刪不掉（例如鎖定）就留著
        }
      }
    };
    await prune(doc);
    const w = Math.max(1, Math.round(b.right - b.left));
    const h = Math.max(1, Math.round(b.bottom - b.top));
    // 不用 translate 移圖層（群組在部分版本移不動，畫布裁完內容就被切掉）：
    // 只用「版面尺寸」裁兩次：先固定右下角、裁掉左邊和上面的空白，再固定左上角、裁掉右邊和下面
    // 範圍在畫布外（負的）時，第一次是往左、往上加大，算法一樣
    const left = Math.round(b.left);
    const top = Math.round(b.top);
    const W = Math.round(unitNumber(doc.width));
    const H = Math.round(unitNumber(doc.height));
    if (left !== 0 || top !== 0) {
      await doc.resizeCanvas(W - left, H - top, constants.AnchorPosition.BOTTOMRIGHT);
    }
    await doc.resizeCanvas(w, h, constants.AnchorPosition.TOPLEFT);
  }

  // 圖層重製用的複本裡，目標圖層是智慧型物件（例如舊的「上傳圖層psd」把好幾個圖層包成一個）：
  // 「轉換為圖層」拆回群組＋子圖層，才能一個一個調。只改複本；Photoshop 不支援或失敗就維持原樣
  async function expandSmartObject(doc, name) {
    const target = findLayerByName(doc, name);
    if (!target || !isSmartObject(target)) {
      return;
    }
    try {
      await selectOnlyLayer(target);
      await action.batchPlay(
        [{ _obj: "placedLayerConvertToLayers", _options: { dialogOptions: "dontDisplay" } }],
        { synchronousExecution: true },
      );
    } catch (_error) {
      return;
    }
    // 轉出來的群組名稱跟原本一樣；萬一不一樣（或只有一層）就把轉出來的那層改回原名
    if (!findLayerByName(doc, name)) {
      const made = doc.activeLayers && doc.activeLayers[0];
      if (made) {
        made.name = name;
      }
    }
  }

  // ----- Resize 上傳真實素材時 $Product 比例不符 → 按「確認」帶到這裡重新製作 -----
  // info：{ doc（真實素材複本）, layerName, frameW, frameH, layerW, layerH, canvasW, canvasH, templateName, variantName }
  // 真實素材複本再複製一份給圖層製作用（Resize 的真實素材不受影響）；$Product 是群組就列出裡面的子圖層
  window.openLayerToolForKv = async (info) => {
    const tab = document.querySelector('[data-main-tab="tools"]');
    if (tab) {
      tab.click();
    }
    setPickerIndex(toolPicker, TOOL_LAYER);
    showTool(TOOL_LAYER);
    if (view.busy) {
      await app.showAlert("圖層重製正在處理中，請稍後再試");
      return;
    }
    if (!info || !info.doc || !isDocumentOpen(info.doc)) {
      await app.showAlert("找不到真實素材的 PSD（可能已經關掉了）");
      return;
    }
    view.busy = true;
    let groupChildIds = new Set();
    let groupId = null;
    try {
      const base = stripExtension(String(info.doc.name || "真實素材")).replace(/_真實素材複本$/, "");
      await loadToolCopy(
        async () => {
          app.activeDocument = info.doc;
          const copy = await info.doc.duplicate(`${base}_${info.layerName.replace(/^\$/, "")}製作`);
          if (copy) {
            app.activeDocument = copy;
            await isolateLayer(copy, info.layerName, info.region);
            await expandSmartObject(copy, info.layerName);
          }
          return copy;
        },
        `${base}.psd`,
        (copy) => {
          toolStore.kvTarget = {
            layerName: info.layerName,
            width: info.frameW,
            height: info.frameH,
            canvasW: info.canvasW,
            canvasH: info.canvasH,
            templateName: info.templateName,
            variantName: info.variantName,
            sourceName: info.sourceName,
          };
          setLayerBaseName(info);
          const group = findLayerByName(copy, info.layerName);
          if (group && canSearchChildren(group)) {
            toolStore.expandName = info.layerName;
            groupId = group.id;
            (function collect(node) {
              for (const child of listLayers(node)) {
                groupChildIds.add(child.id);
                if (canSearchChildren(child)) {
                  collect(child);
                }
              }
            })(group);
          } else if (group) {
            groupId = group.id;
          }
        },
        () => {
          const child = view.layers.find((layer) => groupChildIds.has(layer.id));
          return child ? child.id : groupId;
        },
      );
      setStatus(""); // 目標尺寸已經寫在「重製圖層」下拉的下面
    } catch (error) {
      await app.showAlert(`帶入 ${info.layerName} 失敗：${describeModalError(error)}`);
    } finally {
      view.busy = false;
    }
  };

  // 下載檔名＝尺寸模板_layout_重製圖層（例：1200x628_AI_1223-1656_1200x628_1_$BG）；檔名不能用的字元換成 -
  function setLayerBaseName({ templateName, variantName, layerName }) {
    const parts = [templateName, variantName, layerName].map((part) => String(part || "").trim()).filter(Boolean);
    if (parts.length) {
      toolStore.baseName = parts.join("_").replace(/[\\/:*?"<>|]/g, "-");
    }
  }

  // ----- 選要重製的圖層：勾選圖層 → 下拉選一個帶進來 -----
  // 三種來源（remakePick.mode）：
  //   local ：按「上傳圖層psd」：列這份 PSD 的 $ 圖層，勾了直接在這份裡展開成子圖層
  //   kv    ：按「上傳kv.psd」：列 KV 裡所有 $ 圖層（不預勾），勾了從 KV 拆出那個圖層（只留它，畫布裁成它的範圍）
  //   module：Resize 的「AI圖層重製」按鈕／比例不符跳窗「跳轉AI圖層重製」：列那個 layout 的圖層，
  //           從真實素材（或模板母版）拆出來，新圖尺寸＝那個 layout 的框（模板、layout 記在背景，不顯示選單）
  const remakePick = {
    mode: "", // "local" | "kv" | "module"；空的＝還沒上傳
    template: null, // module：Resize 的模板
    variant: null, // module：Resize 的 layout
    kvFile: null, // kv：KV 的檔案（UXP File）
    kvNames: [], // kv：KV 裡的 $ 圖層
    checked: [], // 勾選的圖層名稱（照清單順序）
    loaded: "", // 目前帶進來的圖層（來源|圖層），一樣就不重新帶
    done: new Set(), // 已經套入模板的圖層（勾選框旁打 ✓）
    advancing: false, // 套入後正在換到下一個圖層
    target: "", // 「重製圖層」下拉目前選的（跟 Resize 同步選取用）
    quietUntil: 0, // 外掛自己設定下拉選單後的一小段時間：選單發出的 change 不是使用者選的，忽略
  };
  // 外掛用程式換選單的值時，sp-picker 也會發 change（有時稍晚才發）：這段時間內的 change 都不處理
  const quietPickers = () => {
    remakePick.quietUntil = Date.now() + 400;
  };
  const pickerQuiet = () => Date.now() < remakePick.quietUntil;
  const remakeApi = () => window.resizeRemakeApi || null;
  const remakeStatus = (text) => {
    const el = $("tool-remake-status");
    if (el) {
      el.textContent = text || "";
    }
  };

  function resetRemakePick(mode) {
    remakePick.mode = mode;
    remakePick.template = null;
    remakePick.variant = null;
    remakePick.kvFile = null;
    remakePick.kvNames = [];
    remakePick.checked = [];
    remakePick.done.clear();
    remakePick.loaded = "";
    remakePick.target = "";
    remakeStatus("");
    $("btn-tool-use-left-frame").style.display = "none";
  }

  // 目前來源可以重製的圖層
  function remakeNames() {
    if (remakePick.mode === "module" && remakePick.variant) {
      const elements = remakePick.variant.elements || {};
      return Object.keys(elements).filter((name) => elements[name] && !elements[name].hidden);
    }
    if (remakePick.mode === "kv") {
      return remakePick.kvNames.slice();
    }
    if (remakePick.mode === "local" && docOpen()) {
      return docDollarNames(toolStore.doc);
    }
    return [];
  }

  const remakeLabel = (name) => ` ${name}${remakePick.done.has(name) ? " ✓" : ""}`;

  // ----- 勾了好幾個圖層：套入模板＝這個做好了，自動換下一個並準備 Prompt -----

  // 還沒套入的下一個（從目前這個往後找，到底再從頭）；都做完回傳空字串
  function nextRemakeLayer() {
    const list = remakePick.checked;
    const start = list.indexOf(remakePick.target) + 1;
    return [...list.slice(start), ...list.slice(0, start)].find((name) => !remakePick.done.has(name)) || "";
  }

  // 勾選框旁的 ✓
  function markDone(name, done) {
    remakePick.done[done ? "add" : "delete"](name);
    document.querySelectorAll("[data-remake-name]").forEach((node) => {
      node.textContent = remakeLabel(node.getAttribute("data-remake-name"));
    });
  }

  async function advanceRemake(name) {
    markDone(name, true);
    const total = remakePick.checked.length;
    if (total < 2) {
      remakeStatus(`✅ ${name} 已完成，請看左邊的預覽`);
      return;
    }
    const next = nextRemakeLayer();
    if (!next) {
      remakeStatus(`✅ ${total} 個圖層都套入了，請看左邊的預覽`);
      window.scrollAiPanelTop();
      return;
    }
    remakePick.advancing = true;
    const finished = toolStore.doc;
    const busy = startBusy(`${name} 完成，換到 ${next}…`);
    try {
      await busy.ready;
      remakeStatus(`✅ ${name} 已套入，接著做 ${next}…`);
      await whenPhotoshopIdle(); // 左邊的預覽更新完再換，不跟它搶 Photoshop
      if (remakePick.target !== name || !remakePick.checked.includes(next)) {
        return; // 等待時使用者自己換了圖層
      }
      quietPickers();
      setPickerIndex($("tool-remake-target"), remakePick.checked.indexOf(next));
      window.scrollAiPanelTop();
      await selectRemakeTarget(next);
      if (!docOpen() || toolStore.doc === finished || remakePick.target !== next) {
        return; // 沒帶進來（狀態列有原因）：停在這裡
      }
      startRemakeAuto();
    } finally {
      busy.done();
      remakePick.advancing = false;
    }
  }

  function startRemakeAuto() {
    if (typeof window.startLayerAuto === "function") {
      window.startLayerAuto();
    }
  }

  // 圖層勾選框
  function renderRemakeLayers() {
    const box = $("tool-remake-layers");
    if (!box) {
      return;
    }
    box.innerHTML = "";
    const names = remakeNames();
    if (!names.length) {
      const hint = document.createElement("span");
      hint.className = "prompt-unit";
      hint.textContent = remakePick.mode
        ? "（這份 PSD 沒有 $ 圖層）"
        : "（按「上傳圖層psd」或「上傳kv.psd」）";
      box.appendChild(hint);
      remakePick.checked = [];
      syncRemakeAll(names);
      return renderRemakeTargets();
    }
    remakePick.checked = remakePick.checked.filter((name) => names.includes(name));
    syncRemakeAll(names);
    names.forEach((name) => {
      const label = document.createElement("label");
      label.className = "prompt-unit";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = remakePick.checked.includes(name);
      check.addEventListener("change", async () => {
        const next = names.filter((item) => (item === name ? check.checked : remakePick.checked.includes(item)));
        if (leavesCurrent(next) && !(await confirmLeave())) {
          check.checked = true;
          return;
        }
        remakePick.checked = next;
        syncRemakeAll(names);
        renderRemakeTargets();
      });
      label.appendChild(check);
      const text = document.createElement("span");
      text.textContent = remakeLabel(name);
      text.style.color = "#ffffff"; // UXP 的 span 不會繼承 label 的顏色
      text.setAttribute("data-remake-name", name);
      label.appendChild(text);
      box.appendChild(label);
    });
    return renderRemakeTargets();
  }

  // 「全選」：每個都勾了才打勾；沒有圖層時不能按
  function syncRemakeAll(names) {
    const all = $("tool-remake-all");
    if (!all) {
      return;
    }
    all.checked = names.length > 0 && names.every((name) => remakePick.checked.includes(name));
    all.disabled = !names.length;
  }
  $("tool-remake-all").addEventListener("change", () => {
    // 全部取消只是清空清單，帶進來的圖層還在；全選也不會換掉目前的
    remakePick.checked = $("tool-remake-all").checked ? remakeNames() : [];
    renderRemakeLayers();
  });

  // 這份 PSD 裡的 $ 圖層名稱（$ 群組不往裡找；一般群組往裡找），由上往下、不重複
  function docDollarNames(doc) {
    const out = [];
    (function walk(node) {
      for (const layer of listLayers(node)) {
        const name = String(layer.name || "").trim();
        if (name.startsWith("$")) {
          if (!out.some((item) => sameLayerName(item, name))) {
            out.push(name);
          }
        } else if (canSearchChildren(layer)) {
          walk(layer);
        }
      }
    })(doc);
    return out;
  }

  // 「重製圖層」下拉：只列勾選的；目前帶進來的不在清單裡就改帶第一個（回傳載入的 Promise）
  function renderRemakeTargets() {
    const picker = $("tool-remake-target");
    if (!picker) {
      return Promise.resolve();
    }
    const list = remakePick.checked;
    quietPickers();
    fillPicker(picker, list.length ? list : ["（先勾選要重製的圖層）"]);
    if (!list.length) {
      remakePick.target = "";
      return Promise.resolve();
    }
    const index = Math.max(0, list.indexOf(loadedLayer()));
    setPickerIndex(picker, index);
    return selectRemakeTarget(list[index]);
  }

  // 目前帶進來的圖層名稱
  const loadedLayer = () => remakePick.loaded.split("|").pop() || "";

  // 勾選改成 list 之後，會不會換掉目前帶進來的圖層
  const leavesCurrent = (list) => docOpen() && list.length > 0 && Boolean(loadedLayer()) && !list.includes(loadedLayer());

  const layerAiState = () =>
    typeof window.layerAiState === "function" ? window.layerAiState() : { busy: false, prompt: false };

  // 右邊有沒有做到一半的東西：正在跑、有還沒套入的版本或調整、Prompt 已經準備好還沒用
  function remakeInProgress() {
    if (view.busy) {
      return true;
    }
    if (!docOpen()) {
      return false;
    }
    const ai = layerAiState();
    return ai.busy || view.unsaved || (ai.prompt && !remakePick.done.has(remakePick.target));
  }

  // 換圖層、重新上傳之前：還有沒套入模板的版本或 AI 正在跑就先問。回傳可不可以換
  async function confirmLeave() {
    const ai = layerAiState();
    const unsaved = view.unsaved || liveDirty(); // 切到別的版本也算還沒寫入
    if (!docOpen() || !(unsaved || ai.busy)) {
      return true;
    }
    const name = remakePick.target || "目前的圖層";
    $("tool-leave-text").textContent = unsaved
      ? `${name} 有還沒套入模板的版本或調整，換掉之後就找不回來了。\n要保留的話，請先按「取消」，再按「套入模板」。`
      : `AI 正在處理 ${name}，換掉的話這次的結果會不見。`;
    return showDialog($("tool-leave-dialog"), "還沒套入模板").catch(() => false);
  }

  $("btn-tool-leave-cancel").addEventListener("click", () => $("tool-leave-dialog").close("cancel"));
  $("btn-tool-leave-ok").addEventListener("click", () => $("tool-leave-dialog").close("confirm"));

  // 選定「重製圖層」：左邊 Resize 也選同一個圖層，再拆出這個圖層
  function selectRemakeTarget(name) {
    remakePick.target = name;
    if (typeof window.resizeSelectLayer === "function") {
      window.resizeSelectLayer(name);
    }
    return loadRemakeLayer(name);
  }

  async function loadRemakeLayer(name) {
    if (!name) {
      return;
    }
    if (remakePick.mode === "local") {
      if (docOpen()) {
        await expandLocalLayer(name);
      }
    } else if (remakePick.mode === "kv") {
      await loadKvLayer(name);
    } else if (remakePick.mode === "module") {
      await loadModuleLayer(name);
    }
  }

  // module：從真實素材（或模板母版）拆出這個圖層，新圖尺寸＝這個 layout 裡它的框
  async function loadModuleLayer(name) {
    const api = remakeApi();
    const template = remakePick.template;
    const variant = remakePick.variant;
    if (!api || !template || !variant) {
      return;
    }
    const key = `module|${template.name}|${template.values.variants.indexOf(variant)}|${name}`;
    if (key === remakePick.loaded && docOpen()) {
      return; // 已經是這個圖層
    }
    remakeStatus(`帶入 ${name} 中…`);
    try {
      await api.withSource(template, async (doc) => {
        if (!doc) {
          remakeStatus("找不到來源 PSD：請在 Resize 按「上傳kv.psd」，或確認模板的母版在存取資料夾裡");
          return;
        }
        const info = api.infoFor(doc, template, variant, name);
        if (!info) {
          remakeStatus(`${doc.name} 裡找不到圖層 ${name}`);
          return;
        }
        remakePick.loaded = key;
        await window.openLayerToolForKv(info);
        startLiveIfRemade(name, info.layerName);
        showTargetNote();
      });
    } catch (error) {
      remakeStatus(`找不到來源 PSD：${error.message || error}`);
    }
  }

  // 左邊目前選的 layout 裡，這個圖層的框；算不出來回傳 null
  function leftFrame() {
    const api = remakeApi();
    const now = api ? api.current() : {};
    const base = layoutCheck.base; // 剛帶進來的原圖，畫布＝圖層大小
    if (!now.template || !now.variant || !toolStore.kvTarget || !base) {
      return null;
    }
    const spec = (now.variant.elements || {})[remakePick.target];
    if (!spec || spec.hidden) {
      return null;
    }
    return { ...now, ...api.frameOf(now.template, now.variant, remakePick.target, base.width / base.height) };
  }

  // 「重製圖層」下面那行：照哪個 layout 的框做；左邊看的是別的 layout 時提醒，並可以改用左邊的框
  function showTargetNote() {
    const target = toolStore.kvTarget;
    const button = $("btn-tool-use-left-frame");
    button.style.display = "none";
    if (remakePick.mode !== "module" || !target || !docOpen()) {
      return;
    }
    const mine = `${target.layerName} 在 ${target.variantName} 的框 ${target.width}x${target.height}`;
    const { template } = remakeApi().current();
    if (template && remakePick.template && template.name !== remakePick.template.name) {
      remakeStatus(`⚠️ 左邊現在是「${template.name}」，這裡還是「${remakePick.template.name}」：${mine}`);
      return;
    }
    const left = leftFrame();
    if (left && (left.w !== target.width || left.h !== target.height)) {
      remakeStatus(
        left.variant === remakePick.variant
          ? `⚠️ 左邊的框改成 ${left.w}x${left.h} 了，這裡是照原本的 ${target.width}x${target.height}`
          : `⚠️ 左邊現在是 ${left.variant.outputDocument}（框 ${left.w}x${left.h}），這裡是照 ${mine}`,
      );
      button.style.display = "";
      return;
    }
    remakeStatus(`新圖尺寸＝${mine}`);
  }

  // 改成照左邊 layout 的框做：只換目標尺寸，圖檔和版本都不動
  function useLeftFrame() {
    const left = leftFrame();
    if (!left) {
      return;
    }
    remakePick.template = left.template;
    remakePick.variant = left.variant;
    remakePick.loaded = `module|${left.template.name}|${left.template.values.variants.indexOf(left.variant)}|${remakePick.target}`;
    const previous = toolStore.kvTarget;
    toolStore.kvTarget = {
      ...previous,
      width: left.w,
      height: left.h,
      canvasW: left.canvasW,
      canvasH: left.canvasH,
      variantName: left.variant.outputDocument || "",
    };
    setLayerBaseName(toolStore.kvTarget);
    if (typeof window.onLayerTargetChanged === "function") {
      window.onLayerTargetChanged();
    }
    showTargetNote();
  }

  $("btn-tool-use-left-frame").addEventListener("click", useLeftFrame);

  // 左邊換了尺寸、layout，或調了這個圖層的框：右邊還沒開始做就直接改用新的框，做到一半的只提醒
  window.onResizeLayoutChanged = () => {
    if (remakePick.mode !== "module" || !docOpen() || view.busy) {
      return;
    }
    const { template, variant } = remakeApi().current();
    const sameSize = Boolean(template && remakePick.template) && template.name === remakePick.template.name;
    const left = sameSize ? leftFrame() : null;
    const target = toolStore.kvTarget;
    const moved = left && target && (left.w !== target.width || left.h !== target.height);
    if (sameSize && variant === remakePick.variant && !moved && $("btn-tool-use-left-frame").style.display === "none") {
      return; // 沒有不一樣，下面那行維持原本的文字
    }
    if (
      (moved || (left && variant !== remakePick.variant)) &&
      !remakePick.done.has(remakePick.target) &&
      !remakeInProgress()
    ) {
      useLeftFrame();
      return;
    }
    showTargetNote();
  };

  // kv：KV 開一份複本，只留這個圖層（群組列出子圖層；智慧型物件先轉成圖層），畫布裁成它的範圍
  async function loadKvLayer(name) {
    const file = remakePick.kvFile;
    if (!file) {
      return;
    }
    const key = `kv|${file.nativePath || file.name}|${name}`;
    if (key === remakePick.loaded && docOpen()) {
      return;
    }
    if (view.busy) {
      return;
    }
    view.busy = true;
    remakeStatus(`帶入 ${name} 中…`);
    const base = stripExtension(file.name);
    const childIds = new Set();
    let groupId = null;
    try {
      await loadToolCopy(
        async () => {
          const opened = findOpenDocumentByPath(file.nativePath);
          const src = opened || (await app.open(file));
          app.activeDocument = src;
          const copy = await src.duplicate(`${base}_${name.replace(/^\$/, "")}製作`);
          if (!opened) {
            await closeDocumentQuietly(src);
          }
          if (copy) {
            app.activeDocument = copy;
            await isolateLayer(copy, name);
            await expandSmartObject(copy, name);
          }
          return copy;
        },
        file.name,
        (copy) => {
          toolStore.baseName = `${base}_${name}`.replace(/[\\/:*?"<>|]/g, "-");
          const group = findLayerByName(copy, name);
          if (group && canSearchChildren(group)) {
            toolStore.expandName = name;
            groupId = group.id;
            (function collect(node) {
              for (const child of listLayers(node)) {
                childIds.add(child.id);
                if (canSearchChildren(child)) {
                  collect(child);
                }
              }
            })(group);
          } else if (group) {
            groupId = group.id;
          }
        },
        () => {
          const child = view.layers.find((layer) => childIds.has(layer.id));
          return child ? child.id : groupId;
        },
      );
      remakePick.loaded = key;
      remakeStatus("");
      setStatus(`${name}（來自 ${file.name}）${childIds.size ? `：已列出群組裡的 ${childIds.size} 個圖層` : ""}`);
    } catch (error) {
      remakeStatus("");
      await app.showAlert(`帶入 ${name} 失敗：${describeModalError(error)}`);
    } finally {
      view.busy = false;
    }
  }

  // local：在目前上傳的 PSD 裡展開這個 $ 圖層（群組列出子圖層；智慧型物件先轉成圖層），不重新開檔
  async function expandLocalLayer(name) {
    const key = `local|${name}`;
    if (key === remakePick.loaded && sameLayerName(toolStore.expandName, name)) {
      return;
    }
    if (view.busy) {
      return;
    }
    const doc = toolStore.doc;
    view.busy = true;
    try {
      const target = findLayerByName(doc, name);
      if (!target) {
        setStatus(`這份 PSD 裡找不到 ${name}`);
        return;
      }
      if (isSmartObject(target)) {
        await runModal(async () => {
          app.activeDocument = doc;
          await expandSmartObject(doc, name);
        }, `展開 ${name}`);
      }
      const group = findLayerByName(doc, name);
      const childIds = new Set();
      if (group && canSearchChildren(group)) {
        (function collect(node) {
          for (const child of listLayers(node)) {
            childIds.add(child.id);
            if (canSearchChildren(child)) {
              collect(child);
            }
          }
        })(group);
      }
      remakePick.loaded = key;
      toolStore.expandName = name;
      refreshLayers();
      const child = view.layers.find((layer) => childIds.has(layer.id));
      view.selectedId = child ? child.id : group ? group.id : view.selectedId;
      setStatus("擷取預覽中…");
      await reload("all");
      setStatus("");
      await saveSnapshot();
      rememberBaseLayout();
      if (typeof window.onLayerToolLoaded === "function") {
        try {
          window.onLayerToolLoaded();
        } catch (_error) {
          // 忽略
        }
      }
    } catch (error) {
      setStatus(`展開 ${name} 失敗：${describeModalError(error)}`);
    } finally {
      view.busy = false;
    }
  }

  $("tool-remake-target").addEventListener("change", (event) => {
    if (pickerQuiet()) {
      return;
    }
    const name = remakePick.checked[readPickerIndex(event)];
    if (!name || name === loadedLayer()) {
      return;
    }
    (async () => {
      if (await confirmLeave()) {
        selectRemakeTarget(name);
        return;
      }
      quietPickers();
      setPickerIndex($("tool-remake-target"), remakePick.checked.indexOf(remakePick.target));
    })();
  });

  // 上傳kv.psd：讀出 KV 裡所有 $ 圖層，列成勾選框（不預勾）；勾了才拆出那個圖層
  $("btn-tool-upload-kv").addEventListener("click", async () => {
    if (view.busy || !(await confirmLeave())) {
      return;
    }
    let file = null;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["psd", "psb"] });
    } catch (error) {
      await app.showAlert(`無法選擇檔案：${error.message || error}`);
      return;
    }
    if (!file) {
      return;
    }
    view.busy = true;
    let names = [];
    try {
      await runModal(async () => {
        const opened = findOpenDocumentByPath(file.nativePath);
        const src = opened || (await app.open(file));
        try {
          names = docDollarNames(src);
        } finally {
          if (!opened) {
            await closeDocumentQuietly(src);
          }
        }
      }, "讀取 KV psd");
    } catch (error) {
      await app.showAlert(`讀取 KV psd 失敗：${describeModalError(error)}`);
      return;
    } finally {
      view.busy = false;
    }
    resetRemakePick("kv");
    remakePick.kvFile = file;
    remakePick.kvNames = names;
    renderRemakeLayers();
    remakeStatus(
      names.length
        ? `KV：${file.name}，${names.length} 個 $ 圖層；勾選要重製的圖層`
        : `KV：${file.name} 裡沒有 $ 圖層`,
    );
  });

  // Resize 跳窗「跳轉AI圖層重製」／「AI圖層重製」按鈕：勾好傳來的圖層，帶第一個進來（模板、layout 記在背景）
  // 右欄（AI面板）捲回最上面
  window.scrollAiPanelTop = () => {
    const column = document.querySelector(".split-col-ai");
    if (column) {
      setTimeout(() => {
        column.scrollTop = 0;
      }, 0);
    }
  };

  // keep：正在做的就是這個圖層時不重新帶入（進度表點 ⚠️ 用），接著做就好
  window.openLayerRemake = async ({ template, variant, layers, keep }) => {
    if (
      keep &&
      docOpen() &&
      remakePick.mode === "module" &&
      remakePick.template === template &&
      remakePick.variant === variant &&
      loadedLayer() === layers[0] &&
      remakeInProgress()
    ) {
      showTargetNote();
      return;
    }
    if (!(await confirmLeave())) {
      showTargetNote();
      return;
    }
    const tab = document.querySelector('[data-main-tab="tools"]');
    if (tab) {
      tab.click();
    }
    setPickerIndex(toolPicker, TOOL_LAYER);
    showTool(TOOL_LAYER);
    resetRemakePick(template && variant ? "module" : "");
    remakePick.template = template || null;
    remakePick.variant = variant || null;
    remakePick.checked = (layers || []).slice();
    window.scrollAiPanelTop(); // 新的圖層從最上面開始操作
    await renderRemakeLayers(); // 勾選 → 帶入第一個（等拆完，Resize 暫停的預覽才補做）
    window.scrollAiPanelTop(); // 帶入後內容高度變了，再捲一次
    if (remakePick.checked.length > 1 && docOpen()) {
      startRemakeAuto(); // 一次帶了好幾個：第一個也直接準備 Prompt
    }
  };

  // ----- 新增Prompt模板：帶 PSD 尺寸和圖層名稱到 Prompt模板的「圖層製作」 -----

  // { width, height, names（上層在前，名稱重複時跟「下載版面.json」一樣加「 #2」）, source }；
  // 有工具複本用工具複本，沒有就用 Photoshop 目前的文件；都沒有回傳 null
  function layoutInfo() {
    let doc = docOpen() ? toolStore.doc : null;
    if (!doc) {
      try {
        doc = app.activeDocument || null;
      } catch (_error) {
        doc = null;
      }
    }
    if (!doc) {
      return null;
    }
    const keys = [];
    const used = new Set();
    // 由下往上編號，才跟 buildLayoutJson 的 key 一樣
    toolLayers(doc)
      .slice()
      .reverse()
      .forEach((layer) => {
        let bounds = null;
        try {
          bounds = readLayerBounds(layer);
        } catch (_error) {
          bounds = null;
        }
        if (
          !bounds ||
          !(bounds.right - bounds.left >= 1 && bounds.bottom - bounds.top >= 1)
        ) {
          return; // 空圖層（版面.json 也不會有）
        }
        const name = String(layer.name || "").trim();
        let key = name;
        let n = 2;
        while (used.has(key.toLowerCase())) {
          key = `${name} #${n}`;
          n += 1;
        }
        used.add(key.toLowerCase());
        keys.push(key);
      });
    return {
      width: Math.round(unitNumber(doc.width)),
      height: Math.round(unitNumber(doc.height)),
      names: keys.reverse(),
      source: doc === toolStore.doc ? toolStore.fileName || doc.name : doc.name,
    };
  }
  window.getToolLayoutInfo = layoutInfo;

  $("btn-tool-new-prompt").addEventListener("click", () => {
    if (typeof window.openPromptLayout !== "function") {
      return;
    }
    let info = null;
    try {
      info = layoutInfo();
    } catch (_error) {
      info = null;
    }
    window.openPromptLayout(info);
  });

  // ----- 圖層下拉 -----

  function layerLabel(layer) {
    const info = view.info[layer.id] || {};
    const tags = [];
    if (isLayerBlackedOut(layer, toolStore)) {
      tags.push("調黑");
    }
    if (!info.visible) {
      tags.push("隱藏");
    }
    return tags.length ? `${info.name}（${tags.join("、")}）` : info.name;
  }

  function fillLayerPicker() {
    fillPicker(layerPicker, view.layers.map(layerLabel));
    const index = view.layers.findIndex(
      (layer) => layer.id === view.selectedId,
    );
    if (index >= 0) {
      setPickerIndex(layerPicker, index);
    }
  }

  layerPicker.addEventListener("change", (event) => {
    const layer = view.layers[readPickerIndex(event)];
    if (layer) {
      select(layer.id);
    }
  });

  function select(id) {
    view.selectedId = id;
    const index = view.layers.findIndex((layer) => layer.id === id);
    if (index >= 0 && layerPicker.selectedIndex !== index) {
      setPickerIndex(layerPicker, index);
    }
    placeSelection();
    syncButtons();
    showFields();
  }

  // ----- 預覽 -----

  function toStage(b) {
    const s = view.scale;
    return {
      left: b.left * s,
      top: b.top * s,
      width: (b.right - b.left) * s,
      height: (b.bottom - b.top) * s,
    };
  }

  function place(node, r) {
    node.style.left = `${r.left}px`;
    node.style.top = `${r.top}px`;
    node.style.width = `${Math.max(r.width, 1)}px`;
    node.style.height = `${Math.max(r.height, 1)}px`;
  }

  // 預覽圖片沿用同一個 img（src 沒變就不重建），重畫時不會閃
  function layerImg(id, src) {
    const cached = view.imgCache[id];
    if (cached && cached.src === src) {
      return cached.node;
    }
    const img = document.createElement("img");
    img.className = "preview-layer";
    img.src = src;
    view.imgCache[id] = { src, node: img };
    return img;
  }

  // 預覽區可以用的寬度（外層的寬，不是預覽區本身：預覽區縮窄後自己的寬會變小）
  function stageAvailWidth() {
    const parent = stage.parentNode;
    return (parent && (parent.clientWidth || parent.offsetWidth)) || stage.clientWidth || 600;
  }

  function render() {
    while (stage.firstChild) {
      stage.removeChild(stage.firstChild);
    }
    view.nodes = {};
    view.selection = null;
    if (!docOpen()) {
      // 還沒上傳：跟 Resize 面板一樣先顯示預覽區和下面的工具，預覽區放提示
      stage.style.height = "160px";
      stage.style.width = "";
      const empty = document.createElement("div");
      empty.className = "tool-stage-empty";
      empty.textContent = "請先按「上傳圖層psd」或「上傳kv.psd」";
      stage.appendChild(empty);
      return;
    }
    const { W, H } = docSize();
    pushLive();
    // 寬度照面板寬；直式圖（例如 220x295）照寬度放大會比螢幕還高，所以高度最多到面板視窗的 6 成，
    // 整張圖一定看得到；縮小時預覽區改窄、置中
    const availW = stageAvailWidth();
    const maxH = Math.max(240, Math.round((window.innerHeight || 900) * 0.6));
    view.renderedWidth = availW;
    view.scale = W > 0 && H > 0 ? Math.min(availW / W, maxH / H) : 1;
    stage.style.width = `${Math.round(W * view.scale)}px`;
    stage.style.marginLeft = "auto";
    stage.style.marginRight = "auto";
    stage.style.height = `${Math.round(H * view.scale)}px`;

    // UXP 不支援 z-index：由下往上依序放進預覽區
    const bottomUp = view.layers.slice().reverse();
    bottomUp.forEach((layer) => {
      const info = view.info[layer.id];
      const src = view.images[layer.id];
      if (!info || !info.visible || !info.bounds || !src) {
        return;
      }
      const img = layerImg(layer.id, src);
      place(img, toStage(info.bounds));
      stage.appendChild(img);
      view.nodes[layer.id] = img;
    });

    if ($("tool-outline-check").checked) {
      bottomUp.forEach((layer) => {
        const info = view.info[layer.id];
        if (!info || !info.visible || !info.bounds) {
          return;
        }
        const box = document.createElement("div");
        box.className = "preview-outline";
        place(box, toStage(info.bounds));
        const name = document.createElement("span");
        name.className = "preview-outline-name";
        name.textContent = info.name;
        box.appendChild(name);
        stage.appendChild(box);
      });
    }

    if ($("tool-size-check").checked) {
      bottomUp.forEach((layer) => {
        const info = view.info[layer.id];
        if (!info || !info.visible || !info.bounds) {
          return;
        }
        const b = info.bounds;
        const r = toStage(b);
        const wLabel = document.createElement("div");
        wLabel.className = "preview-size-label";
        wLabel.textContent = `${Math.round(b.right - b.left)}`;
        wLabel.style.left = `${r.left + r.width / 2 - 14}px`;
        wLabel.style.top = `${Math.max(r.top - 14, 0)}px`;
        stage.appendChild(wLabel);
        const hLabel = document.createElement("div");
        hLabel.className = "preview-size-label";
        hLabel.textContent = `${Math.round(b.bottom - b.top)}`;
        hLabel.style.left = `${r.left + r.width + 2}px`;
        hLabel.style.top = `${r.top + r.height / 2 - 6}px`;
        stage.appendChild(hLabel);
      });
    }

    if ($("tool-grid-check").checked) {
      drawGridLines(stage, readGridSettings(TOOL_GRID_KEY), null, W * view.scale, H * view.scale);
    }

    // 選取框＋控制點（最後放＝最上面）
    const box = document.createElement("div");
    box.className = "preview-selection";
    stage.appendChild(box);
    const handles = RESIZE_CORNERS.map((corner) => {
      const node = document.createElement("div");
      node.className = `preview-handle is-${corner}`;
      node.addEventListener("mousedown", (event) => {
        event.stopPropagation();
        event.preventDefault();
        startDrag(event, corner);
      });
      stage.appendChild(node);
      return { corner, node };
    });
    // 右上角的 ×：刪除這個圖層（可用「還原預設值」救回）
    const remove = document.createElement("div");
    remove.className = "preview-delete";
    remove.textContent = "×";
    remove.title = "刪除這個圖層";
    remove.addEventListener("mousedown", (event) => {
      event.stopPropagation();
      event.preventDefault();
    });
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteSelectedLayer();
    });
    stage.appendChild(remove);
    view.selection = { box, handles, remove };
    placeSelection();
  }

  function placeSelection(bounds) {
    if (!view.selection) {
      return;
    }
    const info = view.info[view.selectedId];
    const b = bounds || (info && info.bounds);
    const show = Boolean(b && info && info.visible);
    view.selection.box.style.display = show ? "block" : "none";
    view.selection.handles.forEach(({ node }) => {
      node.style.display = show ? "block" : "none";
    });
    view.selection.remove.style.display = show ? "block" : "none";
    if (!show) {
      return;
    }
    const r = toStage(b);
    place(view.selection.box, r);
    const half = HANDLE_SIZE / 2;
    view.selection.handles.forEach(({ corner, node }) => {
      const x = corner.includes("w")
        ? r.left
        : corner.includes("e")
          ? r.left + r.width
          : r.left + r.width / 2;
      const y = corner.includes("n")
        ? r.top
        : corner.includes("s")
          ? r.top + r.height
          : r.top + r.height / 2;
      node.style.left = `${x - half}px`;
      node.style.top = `${y - half}px`;
    });
    // × 放在右上角外側；超出預覽區就往內收
    const size = DELETE_BUTTON_SIZE;
    const stageW = stage.clientWidth || r.left + r.width + size;
    view.selection.remove.style.left = `${Math.min(r.left + r.width + 4, stageW - size)}px`;
    view.selection.remove.style.top = `${Math.max(r.top - size - 4, 0)}px`;
  }

  function deleteSelectedLayer() {
    const id = view.selectedId;
    const info = view.info[id];
    if (!info) {
      return;
    }
    task("刪除圖層", async () => {
      const layer = findLayer(id);
      if (!layer) {
        return;
      }
      if (layer.isBackgroundLayer) {
        await app.showAlert("背景圖層不能刪除");
        return;
      }
      // 調黑的方塊：連同藏起來的原圖層一起刪
      const record = toolStore.blocks.get(String(layer.name).toLowerCase());
      await runModal(async () => {
        app.activeDocument = toolStore.doc;
        await layer.delete();
        if (record && record.blockId === id) {
          const original = findLayerById(toolStore.doc, record.originalId);
          if (original) {
            await original.delete();
          }
          toolStore.blocks.delete(String(record.name).toLowerCase());
        }
      }, "工具：刪除圖層");
      toolStore.blackout.delete(id);
      delete view.images[id];
      delete view.imgCache[id];
      if (view.textEdit && view.textEdit.id === id) {
        closeTextEditor();
      }
      view.selectedId = null;
      await reload();
      await showToast(`已刪除 ${info.name}（可按「還原預設值」救回）`);
    });
  }

  ["tool-outline-check", "tool-size-check"].forEach((id) => {
    $(id).addEventListener("change", render);
  });

  // ----- 格線：勾選＝顯示；「格線」按鈕開跳窗調整直、橫各幾條 -----
  $("tool-grid-check").checked = readGridSettings(TOOL_GRID_KEY).visible;
  $("tool-grid-check").addEventListener("change", () => {
    writeGridSettings(
      { ...readGridSettings(TOOL_GRID_KEY), visible: $("tool-grid-check").checked },
      TOOL_GRID_KEY,
    );
    render();
  });
  const gridInputs = { vertical: $("tool-grid-vertical"), horizontal: $("tool-grid-horizontal") };

  // 欄位 → { vertical, horizontal }；不是 0～上限的整數就回傳 null
  function readToolGridFields() {
    const read = (input) => (/^\d+$/.test(input.value.trim()) ? Number(input.value.trim()) : -1);
    const grid = { vertical: read(gridInputs.vertical), horizontal: read(gridInputs.horizontal) };
    const valid = Object.values(grid).every((n) => n >= 0 && n <= GRID_MAX_LINES);
    $("tool-grid-error").textContent = valid ? "" : `請輸入 0～${GRID_MAX_LINES} 的整數`;
    return valid ? grid : null;
  }

  document.querySelectorAll("[data-tool-grid-step]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = gridInputs[button.getAttribute("data-tool-grid-step")];
      const step = button.getAttribute("data-grid-dir") === "up" ? 1 : -1;
      const next = (parseInt(input.value, 10) || 0) + step;
      input.value = String(Math.min(Math.max(next, 0), GRID_MAX_LINES));
    });
  });
  $("btn-tool-grid-cancel").addEventListener("click", () => $("tool-grid-dialog").close("cancel"));
  $("btn-tool-grid-ok").addEventListener("click", () => {
    if (readToolGridFields()) {
      $("tool-grid-dialog").close("confirm");
    }
  });
  $("btn-tool-grid").addEventListener("click", async () => {
    const saved = readGridSettings(TOOL_GRID_KEY);
    gridInputs.vertical.value = String(saved.vertical);
    gridInputs.horizontal.value = String(saved.horizontal);
    $("tool-grid-error").textContent = "";
    const ok = await showDialog($("tool-grid-dialog"), "格線").catch(() => false);
    const grid = ok ? readToolGridFields() : null;
    if (!grid) {
      return;
    }
    // 調整完直接顯示，不用再另外勾
    writeGridSettings({ ...grid, visible: true }, TOOL_GRID_KEY);
    $("tool-grid-check").checked = true;
    render();
  });
  // 面板寬度改變才重畫：捲軸出現／消失（寬度差十幾 px）不重畫，不然高度一變又出現捲軸，會一直重畫閃爍
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if ($("tool-blackout").style.display === "none" || !docOpen()) {
        return;
      }
      const width = stageAvailWidth();
      if (Math.abs(width - view.renderedWidth) > 24) {
        render();
      }
    }, 200);
  });

  // ----- 拖曳：點圖層選取、拖曳移動；拉控制點縮放（四角等比、四邊單向） -----

  function hitTest(x, y) {
    // 由上往下找第一個包含這點的圖層；$BG 最後才選
    const hits = view.layers.filter((layer) => {
      const info = view.info[layer.id];
      if (!info || !info.visible || !info.bounds || !view.nodes[layer.id]) {
        return false;
      }
      const r = toStage(info.bounds);
      return (
        x >= r.left &&
        x <= r.left + r.width &&
        y >= r.top &&
        y <= r.top + r.height
      );
    });
    const nonBg = hits.find(
      (layer) => !sameLayerName(view.info[layer.id].name, "$BG"),
    );
    return nonBg || hits[0] || null;
  }

  function stagePoint(event) {
    const rect = stage.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  stage.addEventListener("mousedown", (event) => {
    if (view.busy) {
      return;
    }
    const p = stagePoint(event);
    const hit = hitTest(p.x, p.y);
    if (!hit) {
      return;
    }
    event.preventDefault();
    // 同一個圖層點兩下：開文字編輯
    const now = Date.now();
    const last = view.lastClick;
    view.lastClick = { id: hit.id, time: now };
    if (last && last.id === hit.id && now - last.time < DOUBLE_CLICK_MS) {
      view.lastClick = null;
      openTextEditor(hit.id);
      return;
    }
    select(hit.id);
    startDrag(event, null);
  });

  // ----- 智慧參考線：跟 Resize 一樣，對齊畫布邊緣／中線、其他圖層的邊與中心時出現黃線並吸附 -----
  const snapGuides = [];

  // 圖層範圍（px）→ 畫布的 %
  function percentRect(b) {
    const { W, H } = docSize();
    return {
      left: (b.left / W) * 100,
      top: (b.top / H) * 100,
      width: ((b.right - b.left) / W) * 100,
      height: ((b.bottom - b.top) / H) * 100,
    };
  }

  function snapTargets(movingId) {
    const xs = [{ at: 0 }, { at: 50 }, { at: 100 }];
    const ys = [{ at: 0 }, { at: 50 }, { at: 100 }];
    view.layers.forEach((layer) => {
      const info = view.info[layer.id];
      if (layer.id === movingId || !info || !info.visible || !info.bounds || sameLayerName(info.name, "$BG")) {
        return;
      }
      const r = percentRect(info.bounds);
      if (!(r.width > 0) || !(r.height > 0)) {
        return;
      }
      xs.push({ at: r.left }, { at: r.left + r.width / 2 }, { at: r.left + r.width });
      ys.push({ at: r.top }, { at: r.top + r.height / 2 }, { at: r.top + r.height });
    });
    return { xs, ys };
  }

  // 移動：吸附到最近的對齊位置，回傳吸附後的範圍；縮放：不吸附，剛好對齊時顯示黃線
  function snapBounds(b, targets, resizing) {
    const { W, H } = docSize();
    const stageW = W * view.scale;
    const stageH = H * view.scale;
    const r = percentRect(b);
    let result = b;
    let xs;
    let ys;
    if (resizing) {
      xs = matchedLines(r.left, r.width, targets.xs, 100 / stageW);
      ys = matchedLines(r.top, r.height, targets.ys, 100 / stageH);
    } else {
      const sx = nearestSnap(r.left, r.width, targets.xs, (SNAP_PX / stageW) * 100);
      const sy = nearestSnap(r.top, r.height, targets.ys, (SNAP_PX / stageH) * 100);
      const dx = sx ? (sx.delta * W) / 100 : 0;
      const dy = sy ? (sy.delta * H) / 100 : 0;
      result = { left: b.left + dx, top: b.top + dy, right: b.right + dx, bottom: b.bottom + dy };
      xs = sx ? matchedLines(r.left + sx.delta, r.width, targets.xs) : [];
      ys = sy ? matchedLines(r.top + sy.delta, r.height, targets.ys) : [];
    }
    drawSnapGuides(stage, snapGuides, xs, ys, stageW, stageH);
    return result;
  }

  function startDrag(event, corner) {
    if (view.busy) {
      return;
    }
    const id = view.selectedId;
    const info = view.info[id];
    if (!info || !info.bounds) {
      return;
    }
    const start = { x: event.clientX, y: event.clientY };
    const orig = { ...info.bounds };
    let next = orig;
    const targets = snapTargets(id);
    let dragging = false;
    const onMove = (e) => {
      // 手抖 1、2 px 不算拖拉：不然點一下圖層就會被吸走
      if (!dragging && Math.abs(e.clientX - start.x) <= 2 && Math.abs(e.clientY - start.y) <= 2) {
        return;
      }
      dragging = true;
      const dx = (e.clientX - start.x) / view.scale;
      const dy = (e.clientY - start.y) / view.scale;
      next = corner
        ? resizedBounds(orig, corner, dx, dy)
        : {
            left: orig.left + dx,
            top: orig.top + dy,
            right: orig.right + dx,
            bottom: orig.bottom + dy,
          };
      if (e.ctrlKey || e.metaKey) {
        hideSnapGuides(snapGuides); // 按住 Ctrl／⌘：暫時不吸附
      } else {
        next = snapBounds(next, targets, Boolean(corner));
      }
      const node = view.nodes[id];
      if (node) {
        place(node, toStage(next));
      }
      placeSelection(next);
      pushLive({ id, bounds: next });
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      hideSnapGuides(snapGuides);
      const moved =
        Math.abs(next.left - orig.left) >= 0.5 ||
        Math.abs(next.top - orig.top) >= 0.5 ||
        Math.abs(next.right - orig.right) >= 0.5 ||
        Math.abs(next.bottom - orig.bottom) >= 0.5;
      if (!moved) {
        pushLive();
        return;
      }
      task(corner ? "縮放" : "移動", async () => {
        const layer = findLayer(id);
        if (!layer) {
          return;
        }
        await runModal(
          () => setLayerBounds(layer, next),
          corner ? "縮放圖層" : "移動圖層",
        );
        await reload(corner ? [id] : null);
      });
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  function resizedBounds(b, corner, dx, dy) {
    let { left, top, right, bottom } = b;
    if (corner.includes("w")) left += dx;
    if (corner.includes("e")) right += dx;
    if (corner.includes("n")) top += dy;
    if (corner.includes("s")) bottom += dy;
    const minSize = 2;
    if (right - left < minSize) {
      if (corner.includes("w")) left = right - minSize;
      else right = left + minSize;
    }
    if (bottom - top < minSize) {
      if (corner.includes("n")) top = bottom - minSize;
      else bottom = top + minSize;
    }
    // 四個角：等比縮放（以對角為基準）
    if (corner.length === 2) {
      const w0 = b.right - b.left;
      const h0 = b.bottom - b.top;
      const scale = Math.max((right - left) / w0, (bottom - top) / h0);
      const w = w0 * scale;
      const h = h0 * scale;
      if (corner.includes("w")) left = right - w;
      else right = left + w;
      if (corner.includes("n")) top = bottom - h;
      else bottom = top + h;
    }
    return { left, top, right, bottom };
  }

  // 把圖層縮放、移到指定範圍（在 modal 裡呼叫）。prepareLayerForTransform 會把圖層打開，改完照原本的顯示狀態
  async function setLayerBounds(layer, target) {
    app.activeDocument = toolStore.doc;
    const visible = layer.visible;
    const b = readLayerBounds(layer);
    const w = b.right - b.left;
    const h = b.bottom - b.top;
    const tw = target.right - target.left;
    const th = target.bottom - target.top;
    if (
      w >= 1 &&
      h >= 1 &&
      (Math.abs(tw - w) >= 0.5 || Math.abs(th - h) >= 0.5)
    ) {
      await scaleLayerXY(layer, tw / w, th / h);
    }
    const nb = readLayerBounds(layer);
    await translateLayer(layer, target.left - nb.left, target.top - nb.top);
    if (!visible) {
      layer.visible = false;
    }
  }

  async function rotateLayer(layer, degrees) {
    const visible = layer.visible;
    await prepareLayerForTransform(layer);
    await action.batchPlay(
      [
        {
          _obj: "transform",
          _target: [{ _ref: "layer", _id: layer.id }],
          freeTransformCenterState: {
            _enum: "quadCenterState",
            _value: "QCSAverage",
          },
          angle: { _unit: "angleUnit", _value: degrees },
        },
      ],
      { synchronousExecution: true },
    );
    if (!visible) {
      layer.visible = false;
    }
  }

  // ----- 數值欄位 -----

  function fieldInput(key) {
    return document.querySelector(`[data-tool-field="${key}"]`);
  }

  function round(value, digits) {
    const f = 10 ** digits;
    return Math.round(value * f) / f;
  }

  function currentFieldValues() {
    const info = view.info[view.selectedId];
    if (!info || !info.bounds || !docOpen()) {
      return null;
    }
    const { W, H } = docSize();
    const b = info.bounds;
    return {
      left: round((b.left / W) * 100, 2),
      top: round((b.top / H) * 100, 2),
      width: round(b.right - b.left, 1),
      height: round(b.bottom - b.top, 1),
      rotation: round(view.rotation[view.selectedId] || 0, 2),
    };
  }

  function showFields() {
    const values = currentFieldValues();
    view.shownFields = values;
    FIELD_KEYS.forEach((key) => {
      fieldInput(key).value = values ? String(values[key]) : "";
    });
    const info = view.info[view.selectedId];
    $("tool-field-hidden").checked = Boolean(info && !info.visible);
  }

  function readField(key) {
    const n = parseFloat(String(fieldInput(key).value).trim());
    return Number.isFinite(n) ? n : null;
  }

  // 「儲存設定值」：只套用有改過的欄位
  // feedback：按「儲存設定值」／Enter 時給回饋（已儲存、沒有變更、沒選圖層）；微調箭頭不跳提示
  async function applyFields(feedback = false) {
    const shown = view.shownFields;
    const id = view.selectedId;
    if (!shown || id == null) {
      if (feedback) await showToast("請先在預覽圖上點選一個圖層");
      return;
    }
    const values = {};
    FIELD_KEYS.forEach((key) => {
      values[key] = readField(key);
    });
    const changed = (key) =>
      values[key] != null && Math.abs(values[key] - shown[key]) > 1e-6;
    const hidden = $("tool-field-hidden").checked;
    const info = view.info[id];
    const visibilityChanged = Boolean(info) && hidden === info.visible;
    if (!FIELD_KEYS.some(changed) && !visibilityChanged) {
      if (feedback) await showToast("數值沒有變更，不用儲存");
      return;
    }
    let saved = false;
    if (
      (changed("width") && values.width < 1) ||
      (changed("height") && values.height < 1)
    ) {
      await app.showAlert("寬度、長度至少 1px");
      showFields();
      return;
    }
    await task("儲存設定值", async () => {
      const layer = findLayer(id);
      if (!layer) {
        return;
      }
      const { W, H } = docSize();
      let rescaled = false;
      await runModal(async () => {
        app.activeDocument = toolStore.doc;
        if (changed("rotation")) {
          await rotateLayer(layer, values.rotation - shown.rotation);
          view.rotation[id] = values.rotation;
          rescaled = true;
        }
        if (["left", "top", "width", "height"].some(changed)) {
          const b = readLayerBounds(layer);
          const w0 = b.right - b.left;
          const h0 = b.bottom - b.top;
          let w = changed("width") ? values.width : w0;
          let h = changed("height") ? values.height : h0;
          // 只改其中一邊：另一邊跟著等比
          if (changed("width") && !changed("height") && w0 > 0) {
            h = (h0 * w) / w0;
          } else if (changed("height") && !changed("width") && h0 > 0) {
            w = (w0 * h) / h0;
          }
          const left = changed("left") ? (values.left / 100) * W : b.left;
          const top = changed("top") ? (values.top / 100) * H : b.top;
          await setLayerBounds(layer, {
            left,
            top,
            right: left + w,
            bottom: top + h,
          });
          rescaled = rescaled || changed("width") || changed("height");
        }
        if (visibilityChanged) {
          layer.visible = !hidden;
        }
      }, "工具：儲存設定值");
      await reload(rescaled || visibilityChanged ? [id] : null);
      saved = true;
    });
    if (feedback && saved) {
      const layer = findLayer(id);
      await showToast(`已儲存${layer ? `：${layer.name}` : ""}`);
    }
  }

  $("btn-tool-apply").addEventListener("click", () => applyFields(true));
  $("tool-field-hidden").addEventListener("change", () => applyFields());
  FIELD_KEYS.forEach((key) => {
    fieldInput(key).addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        applyFields(true);
      }
    });
  });

  document.querySelectorAll("[data-tool-step]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.getAttribute("data-tool-step");
      const dir = Number(button.getAttribute("data-dir")) || 1;
      const current = readField(key);
      if (current == null) {
        return;
      }
      fieldInput(key).value = String(
        round(current + dir * FIELD_STEPS[key], 2),
      );
      applyFields();
    });
  });

  // ----- 層級（同一個群組裡往前／往後） -----

  document.querySelectorAll("[data-tool-move]").forEach((button) => {
    button.addEventListener("click", () => {
      const where = button.getAttribute("data-tool-move");
      task("調整層級", async () => {
        const layer = selectedLayer();
        if (!layer) {
          return;
        }
        await runModal(async () => {
          app.activeDocument = toolStore.doc;
          await selectOnlyLayer(layer);
          await action.batchPlay(
            [
              {
                _obj: "move",
                _target: [
                  { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
                ],
                to: { _ref: "layer", _enum: "ordinal", _value: where },
                _options: { dialogOptions: "dontDisplay" },
              },
            ],
            { synchronousExecution: true },
          );
        }, "工具：調整層級");
        await reload();
      });
    });
  });

  // ----- 調黑 -----

  function syncButtons() {
    $("btn-tool-blackout-all").textContent = toolStore.blackoutAll
      ? "psd原色"
      : "psd調黑";
    const layer = selectedLayer();
    $("btn-tool-layer-blackout").textContent =
      layer && isLayerBlackedOut(layer, toolStore) ? "圖層原色" : "圖層調黑";
  }

  $("btn-tool-blackout-all").addEventListener("click", () =>
    task(toolStore.blackoutAll ? "psd原色" : "psd調黑", async () => {
      const doc = toolStore.doc;
      const restoring = toolStore.blackoutAll;
      const failed = restoring
        ? await restoreBlackout(doc, null, toolStore)
        : await applyBlackout(doc, null, toolStore);
      toolStore.blackoutAll = !restoring;
      await reload("all");
      if (failed.length) {
        await app.showAlert(`有些圖層沒處理到：\n${failed.join("\n")}`);
      }
    }),
  );

  // ----- 即時同步：套入模板之後，這裡再調整，左邊的預覽直接跟著變（只有畫面，不動 Photoshop） -----
  // live 的內容見檔案最前面

  // 目前每個看得到的子圖層（由下往上）；moving：拖拉中的圖層用這個範圍
  function liveParts(moving) {
    return view.layers
      .slice()
      .reverse()
      .map((layer) => {
        const info = view.info[layer.id];
        const src = view.images[layer.id];
        const bounds = moving && moving.id === layer.id ? moving.bounds : info && info.bounds;
        return info && info.visible && bounds && src ? { id: layer.id, src, bounds } : null;
      })
      .filter(Boolean);
  }

  function sameParts(a, b) {
    return (
      a.length === b.length &&
      a.every(
        (part, i) =>
          part.id === b[i].id &&
          part.src === b[i].src &&
          ["left", "top", "right", "bottom"].every((key) => Math.abs(part.bounds[key] - b[i].bounds[key]) < 0.5),
      )
    );
  }

  // 左邊的圖＝所有子圖層合起來的範圍，超出畫布的不算（跟套入模板一樣）
  function livePicture(parts) {
    const { W, H } = docSize();
    const left = Math.max(0, Math.min(...parts.map((part) => part.bounds.left)));
    const top = Math.max(0, Math.min(...parts.map((part) => part.bounds.top)));
    const width = Math.min(W, Math.max(...parts.map((part) => part.bounds.right))) - left;
    const height = Math.min(H, Math.max(...parts.map((part) => part.bounds.bottom))) - top;
    if (!(width >= 1 && height >= 1)) {
      return null;
    }
    return {
      template: live.template.name,
      name: live.name,
      width,
      height,
      items: parts.map(({ id, src, bounds }) => ({
        id,
        src,
        left: ((bounds.left - left) / width) * 100,
        top: ((bounds.top - top) / height) * 100,
        width: ((bounds.right - bounds.left) / width) * 100,
        height: ((bounds.bottom - bounds.top) / height) * 100,
      })),
    };
  }

  const liveActive = () => Boolean(live) && docOpen() && live.doc === toolStore.doc;
  const liveDirty = () => liveActive() && !sameParts(liveParts(), live.base);

  function pushLive(moving) {
    if (!live || !window.resizeLive) {
      return;
    }
    if (!liveActive()) {
      stopLive();
      return;
    }
    const parts = liveParts(moving);
    window.resizeLive.set(parts.length && !sameParts(parts, live.base) ? livePicture(parts) : null);
  }

  function stopLive() {
    live = null;
    if (window.resizeLive) {
      window.resizeLive.set(null);
    }
  }

  // 帶入的是已經套入過的圖層：左邊顯示的就是這一張，不用再套入一次，直接開始同步
  function startLiveIfRemade(name, layerName) {
    const { template, variant } = remakePick;
    const target = toolStore.kvTarget;
    const remade = window.resizeRemakeApi.remadeState(template, layerName);
    if (!remade || !docOpen() || !target || target.layerName !== layerName) {
      return; // 還沒重製過，或沒有真的帶進來
    }
    live = { doc: toolStore.doc, template, name, variant, finished: remade.finished, base: liveParts() };
  }

  window.endLiveLayer = (template, name) => {
    if (live && template && live.template.name === template.name && (!name || sameLayerName(name, live.name))) {
      stopLive();
    }
  };

  // 目前的重製結果存成暫存 PSD
  async function saveRemade(name) {
    const tempFolder = await localFileSystem.getTemporaryFolder();
    const safe = name.replace(/[\\/:*?"<>|$]/g, "") || "layer";
    const file = await tempFolder.createFile(`remake-${safe}.psd`, { overwrite: true });
    const doc = toolStore.doc;
    await runModal(async () => {
      app.activeDocument = doc;
      await doc.saveAs.psd(file, { embedColorProfile: true, maximizeCompatibility: true }, true);
    }, "工具：套入模板");
    return file;
  }

  const hasBlackout = () => Boolean(toolStore.blackoutAll || (toolStore.blocks && toolStore.blocks.size));

  // 把還沒寫入的調整寫進素材（下載前自動呼叫，或左邊按「立即寫入」）。
  // names：這次要下載的尺寸，沒給＝不管哪個尺寸都寫。回傳可不可以繼續（沒有要寫的也算可以）
  window.writeLiveLayer = async (names) => {
    if (!liveDirty() || (names && !names.includes(live.template.name))) {
      return true;
    }
    if (view.busy || remakePick.advancing) {
      await app.showAlert("右邊的圖層重製還在處理，請等它完成再試一次");
      return false;
    }
    if (hasBlackout()) {
      await app.showAlert(`右邊的 ${live.name} 還是調黑狀態，請先還原再寫入`);
      return false;
    }
    const current = live;
    const base = liveParts();
    remakePick.advancing = true;
    const busy = startBusy(`把 ${current.name} 的調整寫入素材…`);
    try {
      await busy.ready;
      const file = await saveRemade(current.name);
      const done = await window.resizeRemakeApi.writeRemade(current.template, current.name, file, current.variant, current.finished);
      if (!done) {
        return false;
      }
      current.base = base;
      view.unsaved = !current.finished;
      pushLive();
      await busy.update("更新左邊的預覽…");
      await whenPhotoshopIdle();
      return true;
    } catch (error) {
      await app.showAlert(`寫入失敗：${describeModalError(error)}`);
      return false;
    } finally {
      busy.done();
      remakePick.advancing = false;
    }
  };

  // ----- 套入模板：重製好的圖層 → 左邊 Resize 的真實素材（取代「重製圖層」選的 $ 圖層） -----
  $("btn-tool-apply-template").addEventListener("click", async () => {
    if (view.busy || remakePick.advancing) {
      return;
    }
    if (!docOpen()) {
      await app.showAlert("還沒有重製中的圖層（或工具的 PSD 已經關閉）");
      return;
    }
    const name = remakePick.target;
    if (!name) {
      await app.showAlert("請先在「重製圖層」選要套入的圖層（例如 $Subhead）");
      return;
    }
    if (hasBlackout()) {
      await app.showAlert("有圖層還是調黑狀態，請先按「psd原色」／「圖層原色」還原再套入");
      return;
    }
    const api = window.resizeRemakeApi;
    if (!api || typeof api.placeRemade !== "function") {
      return;
    }
    // 照 A 尺寸的框重製的圖層，不要套進 B 尺寸
    const current = api.current().template;
    if (remakePick.template && current && remakePick.template.name !== current.name) {
      await app.showAlert(
        `右邊的 ${name} 是照「${remakePick.template.name}」的框重製的，但左邊目前選的是「${current.name}」。\n請先把「選擇尺寸」切回「${remakePick.template.name}」再套入。`,
      );
      return;
    }
    remakePick.advancing = true; // 問完之前不能再按一次
    const busy = startBusy(`套入模板 1/3：儲存重製好的 ${name}…`);
    await busy.ready;
    let file = null;
    const variant = remakePick.template ? remakePick.variant : null;
    const written = { doc: toolStore.doc, template: current, name, variant, finished: false, base: liveParts() };
    try {
      file = await saveRemade(name);
    } catch (error) {
      busy.done();
      remakePick.advancing = false;
      await app.showAlert(`存暫存檔失敗：${describeModalError(error)}`);
      return;
    }
    const release = api.hold(current); // 等一下還要從這份素材拆下一個圖層
    let finished = false;
    let step = Date.now();
    const mark = (name) => {
      logSpeed(`套入模板：${name}`, step);
      step = Date.now();
    };
    try {
      await busy.update(`套入模板 2/3：把 ${name} 放進左邊…`);
      if (!(await api.placeRemade(name, file, variant))) {
        return;
      }
      live = written.doc === toolStore.doc ? written : null; // 從這裡開始，再調整左邊就會跟著變
      pushLive();
      mark("放進左邊");
      setStatus(`已把重製的 ${name} 套入左邊的真實素材`);
      await busy.update("套入模板 3/3：更新左邊的預覽…");
      await whenPhotoshopIdle(); // 跳窗開著時不能擷取預覽：先等左邊更新好，看得到結果再問
      if (!remakePick.checked.some((item) => item !== name && !remakePick.done.has(item))) {
        // 這是最後一個：素材先存好再問，按完就不用再等
        release();
        await api.saveNow();
      }
      busy.done();
      mark("更新預覽");
      finished = await askFinished(name);
      written.finished = finished;
      mark("跳窗開著（等你按）");
      await api.setFinished(current, name, finished);
      mark("記錄完成狀態");
      if (!finished) {
        release();
        await api.saveNow(); // 還沒存的話現在存（上面會有提示），之後調整時才不會突然停住
        mark("儲存素材");
      }
    } finally {
      busy.done();
      remakePick.advancing = false;
      if (!finished) {
        release();
      }
    }
    if (!finished) {
      if (remakePick.target === name) {
        markDone(name, false); // 之前按過「已完成」又改的
        remakeStatus(`${name} 已套入左邊看效果，還沒完成：可以繼續在這裡調整，好了再按「套入模板」`);
      }
      return;
    }
    try {
      if (remakePick.target === name) {
        view.unsaved = false; // 還沒完成的不算：版本留著，換圖層前會先問
        await advanceRemake(name);
        mark("換到下一個");
      }
    } finally {
      release();
    }
  });

  // 套入模板後問完成了沒；按「尚未」或關掉視窗回傳 false
  function askFinished(name) {
    $("tool-finish-text").textContent = `請問此圖層（${name}）是否已完成重製？`;
    return showDialog($("tool-finish-dialog"), "套入模板").catch(() => false);
  }

  $("btn-tool-finish-no").addEventListener("click", () => $("tool-finish-dialog").close("cancel"));
  $("btn-tool-finish-yes").addEventListener("click", () => $("tool-finish-dialog").close("confirm"));

  $("btn-tool-layer-blackout").addEventListener("click", () =>
    task("圖層調黑", async () => {
      const layer = selectedLayer();
      if (!layer) {
        return;
      }
      const doc = toolStore.doc;
      const name = String(layer.name);
      if (isLayerBlackedOut(layer, toolStore)) {
        const record = toolStore.blocks.get(name.toLowerCase());
        await unblockLayer(doc, name, toolStore);
        refreshLayers();
        view.selectedId = record ? record.originalId : null;
        await reload(view.selectedId != null ? [view.selectedId] : null);
      } else {
        await blockOutLayer(doc, layer, toolStore);
        const record = toolStore.blocks.get(name.toLowerCase());
        refreshLayers();
        view.selectedId = record ? record.blockId : null;
        await reload(view.selectedId != null ? [view.selectedId] : null);
      }
    }),
  );

  // ----- 文字：雙擊改文字、「編輯」改字型／大小／對齊／顏色（只改工具複本） -----

  // 對圖層裡的文字做事（在 modal 裡呼叫）：文字圖層、群組裡的文字、智慧型物件裡的文字都可以
  async function withToolTexts(layer, work, write) {
    const doc = toolStore.doc;
    app.activeDocument = doc;
    if (
      isTextLayer(layer) ||
      (!isSmartObject(layer) && canSearchChildren(layer))
    ) {
      return work(doc, isTextLayer(layer) ? [layer] : collectTextLayers(layer));
    }
    if (!isSmartObject(layer)) {
      return work(doc, []);
    }
    const inner = await openSmartObjectContents(doc, layer);
    try {
      const result = await work(inner, collectTextLayers(inner));
      if (write) {
        // 字變長時智慧型物件的畫布要放大，不然會被裁掉
        await revealAllCanvas();
        await inner.save();
      }
      return result;
    } finally {
      await closeDocumentQuietly(inner);
      if (isDocumentOpen(doc)) {
        app.activeDocument = doc;
      }
    }
  }

  const textBox = $("tool-text-editor");
  const textInputs = $("tool-text-inputs");

  function closeTextEditor() {
    view.textEdit = null;
    textBox.style.display = "none";
    textInputs.innerHTML = "";
  }

  function insertBreak(input) {
    const value = input.value;
    const start = Number.isFinite(input.selectionStart)
      ? input.selectionStart
      : value.length;
    const end = Number.isFinite(input.selectionEnd)
      ? input.selectionEnd
      : start;
    input.value = `${value.slice(0, start)}\n${value.slice(end)}`;
    try {
      input.selectionStart = input.selectionEnd = start + 1;
    } catch (_error) {
      // 游標停在最後
    }
    input.rows = input.value.split("\n").length + 1;
  }

  async function openTextEditor(id) {
    if (view.busy || view.textOpening) {
      return;
    }
    view.textOpening = true;
    try {
      await openTextEditorNow(id);
    } finally {
      view.textOpening = false;
    }
  }

  async function openTextEditorNow(id) {
    select(id);
    closeTextEditor();
    let texts = [];
    await task("讀取文字", async () => {
      const layer = findLayer(id);
      if (!layer) {
        return;
      }
      await runModal(async () => {
        texts = await withToolTexts(
          layer,
          async (doc, layers) => {
            const out = [];
            for (const item of layers) {
              out.push({
                name: String(item.name),
                text: await readLayerText(doc, item),
              });
            }
            return out;
          },
          false,
        );
      }, "工具：讀取文字");
    }, { edits: false });
    if (!texts.length) {
      const info = view.info[id];
      await app.showAlert(`${info ? info.name : "這個圖層"} 沒有文字可以編輯`);
      return;
    }
    const inputs = texts.map((item) => {
      if (texts.length > 1) {
        const label = document.createElement("div");
        label.className = "text-editor-label";
        label.textContent = item.name;
        textInputs.appendChild(label);
      }
      const value = item.text.replace(/\r\n?|\n/g, "\n");
      const input = document.createElement("textarea");
      input.className = "text-input text-editor-input";
      input.value = value;
      input.rows = Math.max(value.split("\n").length, 1) + 1;
      input.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          closeTextEditor();
        } else if (event.key === "Enter" && (event.shiftKey || event.altKey)) {
          event.preventDefault();
          insertBreak(input);
        } else if (event.key === "Enter") {
          event.preventDefault();
          confirmTextEditor();
        }
      });
      textInputs.appendChild(input);
      return input;
    });
    view.textEdit = { id, texts, inputs };
    textBox.style.display = "block";
    try {
      inputs[0].focus();
    } catch (_error) {
      // 無法聚焦就略過
    }
  }

  function textChanged(edit) {
    return edit.inputs.some(
      (input, i) => !sameText(input.value, edit.texts[i].text),
    );
  }

  async function confirmTextEditor() {
    const edit = view.textEdit;
    if (!edit) {
      return;
    }
    const values = edit.inputs.map((input) =>
      input.value.replace(/\r\n?|\n/g, "\r"),
    );
    closeTextEditor();
    if (!values.some((value, i) => !sameText(value, edit.texts[i].text))) {
      return;
    }
    await task("更新文字", async () => {
      const layer = findLayer(edit.id);
      if (!layer) {
        return;
      }
      await runModal(async () => {
        await withToolTexts(
          layer,
          async (_doc, layers) => {
            if (layers.length !== values.length) {
              throw new Error("文字圖層數量已改變，請重新雙擊編輯");
            }
            for (let i = 0; i < layers.length; i++) {
              await writeLayerText(layers[i], values[i]);
            }
          },
          true,
        );
      }, "工具：更新文字");
      await reload([edit.id]);
    });
  }

  // UXP 有 dblclick 時也接（跟自己算的雙擊二擇一，不會開兩次）
  stage.addEventListener("dblclick", () => {
    if (view.selectedId != null && !view.textEdit && !view.textOpening) {
      openTextEditor(view.selectedId);
    }
  });
  $("btn-tool-text-style-top").addEventListener("click", () => {
    if (view.selectedId == null) {
      app.showAlert("請先選擇圖層");
      return;
    }
    openTextStyle(view.selectedId);
  });
  $("btn-tool-text-ok").addEventListener("click", () => confirmTextEditor());
  $("btn-tool-text-cancel").addEventListener("click", closeTextEditor);
  $("btn-tool-text-style").addEventListener("click", async () => {
    const edit = view.textEdit;
    if (!edit) {
      return;
    }
    if (textChanged(edit)) {
      await confirmTextEditor();
    } else {
      closeTextEditor();
    }
    await openTextStyle(edit.id);
  });

  // 文字樣式視窗
  const fontState = {
    fonts: null,
    families: [],
    styles: [],
    weights: [],
    available: [],
    align: "left",
    swatchClick: 0,
  };

  function fillToolFontStyles(family, preferred) {
    const available = (fontState.fonts || [])
      .filter((font) => font.family === family)
      .map((font) => font.style)
      .sort((a, b) => fontWeightOf(a) - fontWeightOf(b) || a.localeCompare(b));
    const styles = [];
    const weights = [];
    const labels = [];
    if (available.length) {
      FONT_WEIGHTS.forEach(([weight, name]) => {
        const matches = available.filter(
          (style) => fontWeightOf(style) === weight,
        );
        if (matches.length) {
          matches.forEach((style) => {
            styles.push(style);
            weights.push(weight);
            labels.push(`${weight}　${style}`);
          });
        } else {
          styles.push(null);
          weights.push(weight);
          labels.push(`${weight}　${name}（此字型沒有）`);
        }
      });
    }
    fontState.styles = styles;
    fontState.weights = weights;
    fontState.available = available;
    const picker = $("tool-font-style");
    fillPicker(picker, labels.length ? labels : ["—"]);
    picker.querySelectorAll("sp-menu-item").forEach((item, i) => {
      if (styles[i] === null) {
        item.setAttribute("disabled", "");
      }
    });
    let index = styles.indexOf(preferred);
    if (index < 0) index = styles.indexOf("Regular");
    if (index < 0)
      index = Math.max(
        styles.findIndex((style) => style !== null),
        0,
      );
    setPickerIndex(picker, index);
  }

  function pickedToolFontStyle() {
    const index = $("tool-font-style").selectedIndex;
    const style = fontState.styles[index];
    if (style || !fontState.available.length) {
      return style || "";
    }
    const target = fontState.weights[index] || 400;
    return fontState.available.reduce((best, s) =>
      Math.abs(fontWeightOf(s) - target) < Math.abs(fontWeightOf(best) - target)
        ? s
        : best,
    );
  }

  function renderToolAlign() {
    document.querySelectorAll("[data-tool-align]").forEach((button) => {
      const value = button.getAttribute("data-tool-align");
      const label = { left: "靠左", center: "置中", right: "靠右" }[value];
      button.textContent = value === fontState.align ? `✓ ${label}` : label;
    });
  }

  function updateToolSwatch() {
    const value = $("tool-text-color").value.trim();
    const parsed = parseColor(value);
    $("tool-text-color-swatch").style.background = parsed
      ? parsed.hex
      : "transparent";
    let hint = "";
    if (!parsed) {
      hint = value
        ? "看不懂這個顏色，可輸入 #RGB、#RRGGBB、rgb()、rgba()、hsl()、hsla()、hsb()"
        : "";
    } else if (parsed.alpha < 1) {
      hint = `會套用 ${parsed.hex}（Photoshop 文字顏色沒有透明度，透明度會忽略）`;
    } else if (parsed.hex.toLowerCase() !== value.toLowerCase()) {
      hint = `會套用 ${parsed.hex}`;
    }
    $("tool-text-color-hint").textContent = hint;
  }

  $("tool-font-family").addEventListener("change", (event) => {
    const family = fontState.families[readPickerIndex(event)];
    fillToolFontStyles(family, pickedToolFontStyle());
  });
  document.querySelectorAll("[data-tool-align]").forEach((button) => {
    button.addEventListener("click", () => {
      fontState.align = button.getAttribute("data-tool-align");
      renderToolAlign();
    });
  });
  $("tool-text-color").addEventListener("input", updateToolSwatch);
  $("tool-text-color-swatch").addEventListener("click", async () => {
    const now = Date.now();
    const last = fontState.swatchClick;
    fontState.swatchClick = now;
    if (now - last >= DOUBLE_CLICK_MS) {
      return;
    }
    fontState.swatchClick = 0;
    try {
      const picked = await pickColorInPhotoshop(
        $("tool-text-color").value.trim(),
      );
      if (picked) {
        $("tool-text-color").value = picked;
        updateToolSwatch();
      }
    } catch (error) {
      await app.showAlert(`無法開啟檢色器：${describeModalError(error)}`);
    }
  });
  $("btn-tool-style-cancel").addEventListener("click", () =>
    $("tool-text-style-dialog").close("cancel"),
  );
  $("btn-tool-style-ok").addEventListener("click", () =>
    $("tool-text-style-dialog").close("confirm"),
  );

  async function openTextStyle(id) {
    if (view.busy || !docOpen()) {
      return;
    }
    const layer = findLayer(id);
    if (!layer) {
      return;
    }
    const loading = startLoading("讀取文字樣式…");
    let style = null;
    try {
      await runModal(async () => {
        style = await withToolTexts(
          layer,
          async (_doc, layers) =>
            layers.length ? textStyleOf(layers[0]) : null,
          false,
        );
      }, "工具：讀取文字樣式");
      loading.update(10, "載入字型清單…");
      fontState.fonts =
        fontState.fonts ||
        (await loadFonts((ratio) => loading.update(10 + ratio * 80)));
    } catch (error) {
      await loading.done();
      await app.showAlert(`無法讀取文字樣式：${describeModalError(error)}`);
      return;
    }
    if (!style) {
      await loading.done();
      await app.showAlert(`${layer.name} 沒有文字`);
      return;
    }
    const families = [
      ...new Set(fontState.fonts.map((font) => font.family)),
    ].sort((a, b) => a.localeCompare(b));
    const current =
      fontState.fonts.find((font) => font.postScriptName === style.font) ||
      null;
    fontState.families = current
      ? families
      : [`（目前字型）${style.font || "未知"}`, ...families];
    fillPicker($("tool-font-family"), fontState.families);
    setPickerIndex(
      $("tool-font-family"),
      current ? Math.max(fontState.families.indexOf(current.family), 0) : 0,
    );
    fillToolFontStyles(
      current ? current.family : "",
      current ? current.style : "",
    );
    $("tool-font-size").value = style.size > 0 ? String(style.size) : "";
    $("tool-text-color").value = style.color;
    fontState.align = style.align;
    renderToolAlign();
    updateToolSwatch();
    loading.update(100);
    await loading.done();

    if (
      !(await showDialog(
        $("tool-text-style-dialog"),
        `文字樣式：${layer.name}`,
      ))
    ) {
      return;
    }
    const size = parseFloat($("tool-font-size").value);
    const color = parseColor($("tool-text-color").value);
    if (!(size > 0)) {
      await app.showAlert("請輸入大於 0 的文字大小（pt）。");
      return;
    }
    if (!color) {
      await app.showAlert(
        "看不懂這個顏色，例如 #000000、#000、rgb(0, 0, 0)、hsl(0, 0%, 0%)。",
      );
      return;
    }
    const family = fontState.families[$("tool-font-family").selectedIndex];
    const styleName = pickedToolFontStyle();
    const picked = fontState.fonts.find(
      (font) => font.family === family && font.style === styleName,
    );
    const next = {
      font: picked ? picked.postScriptName : "",
      size,
      color: color.hex,
      align: fontState.align,
    };
    await task("更新文字樣式", async () => {
      const target = findLayer(id);
      if (!target) {
        return;
      }
      await runModal(async () => {
        await withToolTexts(
          target,
          async (_doc, layers) => {
            for (const item of layers) {
              await applyTextStyle(item, next);
            }
          },
          true,
        );
      }, "工具：更新文字樣式");
      await reload([id]);
    });
  }

  // ----- 預覽下方的按鈕 -----

  $("btn-tool-canvas-size").addEventListener("click", async () => {
    if (view.busy || !docOpen()) {
      return;
    }
    const { W, H } = docSize();
    $("tool-canvas-w").value = String(Math.round(W));
    $("tool-canvas-h").value = String(Math.round(H));
    $("tool-canvas-error").textContent = "";
    const ok = await showDialog($("tool-canvas-dialog"), "調整版面尺寸");
    if (!ok) {
      return;
    }
    const w = parseInt($("tool-canvas-w").value, 10);
    const h = parseInt($("tool-canvas-h").value, 10);
    if (!(w > 0 && h > 0 && w <= MAX_CANVAS_SIZE && h <= MAX_CANVAS_SIZE)) {
      await app.showAlert("請輸入正確的寬度、高度（像素）");
      return;
    }
    await task("調整版面尺寸", async () => {
      await runModal(async () => {
        app.activeDocument = toolStore.doc;
        await toolStore.doc.resizeCanvas(
          w,
          h,
          constants.AnchorPosition.MIDDLECENTER,
        );
      }, "工具：調整版面尺寸");
      await reload("all");
    });
  });
  $("btn-tool-canvas-cancel").addEventListener("click", () =>
    $("tool-canvas-dialog").close("cancel"),
  );
  $("btn-tool-canvas-ok").addEventListener("click", () =>
    $("tool-canvas-dialog").close("confirm"),
  );

  $("btn-tool-add-text").addEventListener("click", () =>
    task("新增文字", async () => {
      const doc = toolStore.doc;
      const { W, H } = docSize();
      const before = allLayerIdsIn(doc);
      await runModal(async () => {
        app.activeDocument = doc;
        let text = null;
        try {
          text = await doc.createTextLayer({
            contents: "新文字",
            fontSize: Math.max(Math.round(Math.min(W, H) * 0.08), 8),
            position: { x: W * 0.4, y: H / 2 },
          });
        } catch (_error) {
          text = null;
        }
        text = text || findLayerWhere(doc, (item) => !before.has(item.id));
        if (!text) {
          throw new Error("無法建立文字圖層");
        }
        text.name = "$Text";
      }, "工具：新增文字");
      refreshLayers();
      const added = view.layers.find((layer) => !before.has(layer.id));
      view.selectedId = added ? added.id : view.selectedId;
      await reload(added ? [added.id] : null);
    }),
  );

  function duplicateName(name) {
    const used = new Set(
      view.layers.map((layer) => String(layer.name).toLowerCase()),
    );
    if (!name.startsWith("$")) {
      return `${name} 拷貝`;
    }
    const base = name.replace(/\d+$/, "");
    let n = 2;
    while (used.has(`${base}${n}`.toLowerCase())) {
      n += 1;
    }
    return `${base}${n}`;
  }

  $("btn-tool-duplicate").addEventListener("click", () =>
    task("複製圖層", async () => {
      const layer = selectedLayer();
      if (!layer) {
        return;
      }
      const doc = toolStore.doc;
      const before = allLayerIdsIn(doc);
      const name = duplicateName(String(layer.name));
      await runModal(async () => {
        app.activeDocument = doc;
        let copy = null;
        try {
          copy = await layer.duplicate();
        } catch (_error) {
          copy = null;
        }
        copy = copy || findLayerWhere(doc, (item) => !before.has(item.id));
        if (!copy) {
          throw new Error("複製失敗");
        }
        copy.name = name;
      }, "工具：複製圖層");
      refreshLayers();
      const added = view.layers.find((item) => !before.has(item.id));
      view.selectedId = added ? added.id : view.selectedId;
      await reload(added ? [added.id] : null);
    }),
  );

  $("btn-tool-mirror").addEventListener("click", () =>
    task("左右對調", async () => {
      const { W } = docSize();
      await runModal(async () => {
        app.activeDocument = toolStore.doc;
        for (const layer of view.layers) {
          if (sameLayerName(layer.name, "$BG") || layer.isBackgroundLayer) {
            continue;
          }
          const visible = layer.visible;
          const b = readLayerBounds(layer);
          await translateLayer(layer, W - b.right - b.left, 0);
          if (!visible) {
            layer.visible = false;
          }
        }
      }, "工具：左右對調");
      await reload();
    }),
  );

  // ----- 匯入版面後的自動檢查（規則在 layoutcheck.js） -----
  // 匯入後開始檢查，之後每次移動圖層都重算；按「忽略」或換圖層就關掉

  // 剛載入的版面＝檢查的標準
  function rememberBaseLayout() {
    layoutCheck.base = buildLayoutJson();
    layoutCheck.on = false;
    renderLayoutCheck();
    resetVersions();
  }

  function renderLayoutCheck() {
    const box = $("tool-check");
    // 背景／插圖：本來就會超出畫布、互相重疊，不檢查
    const active = layoutCheck.on && layoutCheck.base && docOpen() && !$("tool-ai-overlap").checked;
    box.style.display = active ? "" : "none";
    if (!active) {
      return;
    }
    const stretchy = typeof window.isToolStretchLayer === "function" ? window.isToolStretchLayer : () => false;
    layoutCheck.issues = window.layoutCheck.find(
      layoutCheck.base,
      buildLayoutJson(),
      (name) => stretchy(name.replace(/ #\d+$/, "")),
    );
    const { issues } = layoutCheck;
    $("tool-check-title").textContent = issues.length
      ? `⚠️ 版面檢查：發現 ${issues.length} 個問題`
      : "✅ 版面檢查：沒有發現問題";
    const list = $("tool-check-list");
    list.innerHTML = "";
    issues.forEach((issue) => {
      const row = document.createElement("label");
      row.className = "tool-check-row";
      if (issue.apply) {
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = !layoutCheck.off.has(issue.id);
        check.addEventListener("change", () => {
          layoutCheck.off[check.checked ? "delete" : "add"](issue.id);
        });
        row.appendChild(check);
      }
      row.appendChild(document.createTextNode(issue.apply ? ` ${issue.text}` : `・${issue.text}（請自己調整）`));
      list.appendChild(row);
    });
    $("btn-tool-check-fix").style.display = issues.some((issue) => issue.apply) ? "" : "none";
  }

  $("btn-tool-check-ignore").addEventListener("click", () => {
    layoutCheck.on = false;
    renderLayoutCheck();
  });

  $("btn-tool-check-fix").addEventListener("click", () =>
    task("自動對齊", async () => {
      const count = await alignLayers(layoutCheck.issues.filter((issue) => !layoutCheck.off.has(issue.id)));
      if (count) {
        await showToast(`已調整 ${count} 個圖層`);
      }
    }),
  );

  // 照檢查結果移動圖層，回傳調整了幾個（在 task 裡呼叫）
  async function alignLayers(issues) {
    const now = buildLayoutJson();
    const changed = window.layoutCheck.fix(now, issues);
    const targets = matchJsonLayers(now.elements).matched.filter(
      ({ key, layer }) => changed.has(key) && !layer.isBackgroundLayer,
    );
    if (!targets.length) {
      return 0;
    }
    await runModal(async () => {
      for (const { key, layer } of targets) {
        await setLayerBounds(layer, changed.get(key));
      }
    }, "工具：自動對齊");
    await reload(targets.map(({ layer }) => layer.id));
    return targets.length;
  }

  // AI 排完自動對齊一次，另存一版（AI 原本的那一版還在，可以切回去比較）。回傳要接在提示後面的字
  async function autoAlign() {
    const box = $("tool-check");
    const issues = box.style.display === "none" ? [] : layoutCheck.issues.filter((issue) => issue.apply);
    if (!issues.length) {
      return "";
    }
    const count = await alignLayers(issues);
    if (!count) {
      return "";
    }
    await addVersion("自動對齊");
    return `，已自動對齊 ${count} 個圖層`;
  }

  // ----- 儲存／還原預設值：用 Photoshop 的快照 -----

  // 記住目前整份 PSD 的狀態（畫布、圖層、調黑），回傳給 restoreSnapshot 用的記錄
  async function makeSnapshot() {
    view.snapshotCount += 1;
    const name = `${SNAPSHOT_PREFIX}${view.snapshotCount}`;
    await runModal(async () => {
      app.activeDocument = toolStore.doc;
      await action.batchPlay(
        [
          {
            _obj: "make",
            _target: [{ _ref: "snapshotClass" }],
            from: { _ref: "historyState", _property: "currentHistoryState" },
            name,
            using: { _enum: "historyState", _value: "fullDocument" },
            _options: { dialogOptions: "dontDisplay" },
          },
        ],
        { synchronousExecution: true },
      );
    }, "工具：記住目前狀態");
    return {
      name,
      blackout: new Map(toolStore.blackout),
      blackoutAll: toolStore.blackoutAll,
      blocks: new Map(toolStore.blocks),
      rotation: { ...view.rotation },
      images: { ...view.images }, // 預覽圖一起記，切回來不用重新擷取
    };
  }

  async function restoreSnapshot(snap) {
    await runModal(async () => {
      app.activeDocument = toolStore.doc;
      await action.batchPlay(
        [
          {
            _obj: "select",
            _target: [{ _ref: "snapshotClass", _name: snap.name }],
            _options: { dialogOptions: "dontDisplay" },
          },
        ],
        { synchronousExecution: true },
      );
    }, "工具：還原狀態");
    toolStore.blackout = new Map(snap.blackout);
    toolStore.blackoutAll = snap.blackoutAll;
    toolStore.blocks = new Map(snap.blocks);
    view.rotation = { ...snap.rotation };
    view.images = { ...snap.images };
    view.imgCache = {};
    refreshLayers();
    const missing = view.layers.some((layer) => {
      const b = view.info[layer.id].bounds;
      return b && b.right - b.left >= 1 && b.bottom - b.top >= 1 && !view.images[layer.id];
    });
    await reload(missing ? "all" : null);
  }

  // 用不到的快照從 Photoshop 刪掉
  async function dropSnapshot(snap) {
    if (!snap || snap === view.snapshot) {
      return;
    }
    await runModal(async () => {
      app.activeDocument = toolStore.doc;
      await action.batchPlay(
        [
          {
            _obj: "delete",
            _target: [{ _ref: "snapshotClass", _name: snap.name }],
            _options: { dialogOptions: "dontDisplay" },
          },
        ],
        { synchronousExecution: true },
      );
    }, "工具：刪除舊版本").catch(() => {}); // 刪不掉就留著
  }

  async function saveSnapshot() {
    view.snapshot = await makeSnapshot();
  }

  // ----- 版本：每次匯入 AI 結果自動存一版，下拉切換比較 -----
  // 第 0 版＝剛載入的原圖，不會被改掉。手動調整算在目前這一版，切走之前才存進去（view.dirty＝有還沒存的調整）
  const versions = { list: [], index: 0, count: 0, quietUntil: 0 }; // list：{ label, snap }

  function versionTime() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  }

  function renderVersions() {
    $("tool-version-row").style.display = versions.list.length > 1 ? "" : "none"; // 只有原圖時不用選
    $("btn-tool-version-delete").style.display = versions.index > 0 ? "" : "none";
    if (versions.list.length > 1) {
      versions.quietUntil = Date.now() + 400; // 設定下拉時 sp-picker 也會發 change
      fillPicker($("tool-version-picker"), versions.list.map((version) => version.label));
      setPickerIndex($("tool-version-picker"), versions.index);
    }
  }

  // 剛載入新圖層：只有原圖（用剛存好的預設值）
  function resetVersions() {
    versions.list = view.snapshot ? [{ label: "原圖", snap: view.snapshot }] : [];
    versions.index = 0;
    versions.count = 0;
    view.dirty = false;
    view.unsaved = false; // 有沒有還沒套入模板的版本／調整，換圖層前要先問（見 confirmLeave）
    renderVersions();
  }

  // 目前的狀態存成新的一版並切過去
  async function addVersion(kind) {
    const snap = await makeSnapshot();
    versions.count += 1;
    versions.list.push({ label: `第 ${versions.count} 版（${kind} ${versionTime()}）`, snap });
    versions.index = versions.list.length - 1;
    view.dirty = false;
    view.unsaved = true;
    renderVersions();
  }

  // 離開目前這一版之前，把手動調整存進去；原圖不改，另存一版
  async function keepEdits(dirty) {
    const version = versions.list[versions.index];
    if (!dirty || !version) {
      return;
    }
    if (versions.index === 0) {
      await addVersion("手動");
      return;
    }
    const old = version.snap;
    version.snap = await makeSnapshot();
    view.dirty = false;
    await dropSnapshot(old);
  }

  async function showVersion(index) {
    await restoreSnapshot(versions.list[index].snap);
    versions.index = index;
    view.dirty = false;
    layoutCheck.on = index > 0;
    layoutCheck.off.clear();
    renderLayoutCheck();
    renderVersions();
    if (typeof window.onLayerVersionChanged === "function") {
      window.onLayerVersionChanged(); // 原圖尺寸、新圖尺寸跟著這一版
    }
  }

  $("tool-version-picker").addEventListener("change", (event) => {
    const index = readPickerIndex(event);
    if (Date.now() < versions.quietUntil || index === versions.index || !versions.list[index]) {
      return;
    }
    if (view.busy) {
      renderVersions(); // 還在處理：下拉回到目前這一版
      return;
    }
    const target = versions.list[index];
    task(
      "切換版本",
      async (dirty) => {
        await keepEdits(dirty);
        await showVersion(versions.list.indexOf(target));
      },
      { edits: false },
    );
  });

  $("btn-tool-version-add").addEventListener("click", () =>
    task(
      "儲存成新版本",
      async (dirty) => {
        if (dirty && versions.index > 0) {
          // 調整過的留給新版本，原本那一版維持調整前的樣子
          view.dirty = false;
        }
        await addVersion("手動");
        await showToast(`已存成${versions.list[versions.index].label}`);
      },
      { edits: false },
    ),
  );

  $("btn-tool-version-delete").addEventListener("click", () =>
    task(
      "刪除版本",
      async () => {
        if (versions.index === 0) {
          return;
        }
        const [removed] = versions.list.splice(versions.index, 1);
        await showVersion(versions.index - 1);
        await dropSnapshot(removed.snap);
      },
      { edits: false },
    ),
  );

  $("btn-tool-save-defaults").addEventListener("click", () =>
    task(
      "儲存預設值",
      async (dirty) => {
        await keepEdits(dirty);
        await saveSnapshot();
        await showToast("已儲存預設值");
      },
      { edits: false },
    ),
  );

  // 還原預設值：目前這一版沒存的調整會丟掉，已經存好的版本都還在
  $("btn-tool-reset-defaults").addEventListener("click", () =>
    task(
      "還原預設值",
      async () => {
        const snap = view.snapshot;
        if (!snap) {
          await app.showAlert("還沒有預設值");
          return;
        }
        let index = versions.list.findIndex((version) => version.snap === snap);
        if (index < 0) {
          versions.list.push({ label: `預設值（${versionTime()}）`, snap });
          index = versions.list.length - 1;
        }
        await showVersion(index);
        layoutCheck.on = false;
        renderLayoutCheck();
      },
      { edits: false },
    ),
  );

  // ----- 下載 -----

  $("btn-tool-download").addEventListener("click", async () => {
    const wanted = {
      psd: $("tool-export-psd").checked,
      png: $("tool-export-png").checked,
      jpg: $("tool-export-jpg").checked,
    };
    if (!wanted.psd && !wanted.png && !wanted.jpg) {
      await app.showAlert("請至少勾選一種格式（PSD／PNG／JPG）");
      return;
    }
    if (!docOpen()) {
      resetAll();
      await app.showAlert(
        "還沒有上傳圖檔（或工具的 PSD 已經關閉），請先按「上傳圖層psd」或「上傳kv.psd」",
      );
      return;
    }
    let folder = null;
    try {
      folder = await localFileSystem.getFolder();
    } catch (_error) {
      folder = null;
    }
    if (!folder) {
      return;
    }
    await task("下載圖檔", async () => {
      const doc = toolStore.doc;
      const base = `${toolStore.baseName || "圖檔"}${toolStore.blackoutAll ? "_調黑" : ""}`;
      const saved = [];
      await runModal(async () => {
        app.activeDocument = doc;
        if (wanted.psd) {
          const file = await folder.createFile(`${base}.psd`, {
            overwrite: true,
          });
          await doc.saveAs.psd(
            file,
            { embedColorProfile: true, maximizeCompatibility: true },
            true,
          );
          saved.push(file.name);
        }
        if (wanted.png) {
          const file = await folder.createFile(`${base}.png`, {
            overwrite: true,
          });
          await doc.saveAs.png(file, { compression: 6 }, true);
          saved.push(file.name);
        }
        if (wanted.jpg) {
          const file = await folder.createFile(`${base}.jpg`, {
            overwrite: true,
          });
          await doc.saveAs.jpg(file, { quality: 12 }, true);
          saved.push(file.name);
        }
      }, "工具：下載圖檔");
      await showToast(`已下載：${saved.join("、")}`);
    }, { edits: false });
  });

  // ----- 下載版面.json：每個圖層的位置大小（% ＝ 佔畫布寬／高的百分比，同 Resize 模板的格式） -----

  function layerType(layer) {
    if (isTextLayer(layer)) {
      return "text";
    }
    if (isLayerGroup(layer)) {
      return "group";
    }
    return "image";
  }

  function buildLayoutJson() {
    refreshLayers();
    const { W, H } = docSize();
    const pct = (value, total) => roundTo((value / total) * 100, 2);
    const elements = {};
    const order = [];
    const used = new Set();
    // 由下往上：order 第一個＝最底層
    view.layers
      .slice()
      .reverse()
      .forEach((layer) => {
        const info = view.info[layer.id];
        if (!info || !info.bounds) {
          return;
        }
        const b = info.bounds;
        if (!(b.right - b.left >= 1 && b.bottom - b.top >= 1)) {
          return; // 空圖層
        }
        // 名稱重複時加編號，key 才不會互相蓋掉
        let key = info.name;
        let n = 2;
        while (used.has(key.toLowerCase())) {
          key = `${info.name} #${n}`;
          n += 1;
        }
        used.add(key.toLowerCase());
        const spec = {
          x: Math.round(b.left),
          y: Math.round(b.top),
          w: Math.round(b.right - b.left),
          h: Math.round(b.bottom - b.top),
          leftPercent: pct(b.left, W),
          topPercent: pct(b.top, H),
          widthPercent: pct(b.right - b.left, W),
          heightPercent: pct(b.bottom - b.top, H),
          type: layerType(layer),
        };
        if (!info.visible) {
          spec.hidden = true;
        }
        if (view.rotation[layer.id]) {
          spec.rotation = view.rotation[layer.id];
        }
        elements[key] = spec;
        order.push(key);
      });
    return {
      source: toolStore.fileName.replace(/（複本）$/, ""),
      width: Math.round(W),
      height: Math.round(H),
      unit: "x、y、w、h＝像素（左上角座標與寬高，以 width×height 的畫布為準）；leftPercent／widthPercent＝佔畫布寬度的 %；topPercent／heightPercent＝佔畫布高度的 %。兩種都有時以像素為準",
      order,
      elements,
    };
  }

  // 「AI工具」的「帶入目前 PSD 版面.json」：內容跟「下載版面.json」一樣。
  // 有工具上傳的 PSD（複本）就用它；沒有就讀 Photoshop 目前開著的文件。都沒有回傳 null
  function currentLayoutJson() {
    if (docOpen()) {
      return buildLayoutJson();
    }
    return activeDocLayoutJson();
  }

  // Photoshop 目前在最前面的文件（工作區開著的那份）的版面.json；沒有開著的文件回傳 null
  function activeDocLayoutJson() {
    let doc = null;
    try {
      doc = app.activeDocument || null;
    } catch (_error) {
      doc = null;
    }
    if (!doc) {
      return null;
    }
    return layoutJsonForDoc(doc);
  }

  function layoutJsonForDoc(doc) {
    const W = unitNumber(doc.width);
    const H = unitNumber(doc.height);
    const pct = (value, total) => roundTo((value / total) * 100, 2);
    const elements = {};
    const order = [];
    const used = new Set();
    // 由下往上：order 第一個＝最底層（同 buildLayoutJson）
    toolLayers(doc)
      .slice()
      .reverse()
      .forEach((layer) => {
        let b = null;
        try {
          b = readLayerBounds(layer);
        } catch (_error) {
          b = null;
        }
        if (!b || !(b.right - b.left >= 1 && b.bottom - b.top >= 1)) {
          return; // 空圖層
        }
        const name = String(layer.name || "").trim();
        let key = name;
        let n = 2;
        while (used.has(key.toLowerCase())) {
          key = `${name} #${n}`;
          n += 1;
        }
        used.add(key.toLowerCase());
        const spec = {
          x: Math.round(b.left),
          y: Math.round(b.top),
          w: Math.round(b.right - b.left),
          h: Math.round(b.bottom - b.top),
          leftPercent: pct(b.left, W),
          topPercent: pct(b.top, H),
          widthPercent: pct(b.right - b.left, W),
          heightPercent: pct(b.bottom - b.top, H),
          type: layerType(layer),
        };
        if (layer.visible === false) {
          spec.hidden = true;
        }
        elements[key] = spec;
        order.push(key);
      });
    return {
      source: String(doc.name || ""),
      width: Math.round(W),
      height: Math.round(H),
      unit: "x、y、w、h＝像素（左上角座標與寬高，以 width×height 的畫布為準）；leftPercent／widthPercent＝佔畫布寬度的 %；topPercent／heightPercent＝佔畫布高度的 %。兩種都有時以像素為準",
      order,
      elements,
    };
  }
  window.getCurrentLayoutJson = currentLayoutJson;
  // 「AI工具」用：一律讀 Photoshop 目前開著（最前面）的文件，跟「圖層製作」上傳的 PSD 無關
  window.getActiveDocLayoutJson = activeDocLayoutJson;

  $("btn-tool-download-json").addEventListener("click", async () => {
    if (view.busy) {
      return;
    }
    if (!docOpen()) {
      resetAll();
      await app.showAlert(
        "還沒有上傳圖檔（或工具的 PSD 已經關閉），請先按「上傳圖層psd」或「上傳kv.psd」",
      );
      return;
    }
    let text = "";
    try {
      text = JSON.stringify(buildLayoutJson(), null, 2);
    } catch (error) {
      await app.showAlert(`產生 json 失敗：${describeModalError(error)}`);
      return;
    }
    let file = null;
    try {
      file = await localFileSystem.getFileForSaving(
        `${toolStore.baseName || "banner"}_layout.json`,
        {
          types: ["json"],
        },
      );
    } catch (_error) {
      file = null;
    }
    if (!file) {
      return;
    }
    await file.write(text, { format: formats.utf8 });
    await showToast(`已下載 ${file.name}`);
  });

  // ----- 匯入版面.json：畫布改成 json 的寬高，每個圖層照 % 放好 -----
  // fit：contain＝等比放進框裡置中（預設）；stretch＝拉伸填滿（$BG 預設）；
  //      nineSlice＝九宮格拉伸，四角不變形（$Border 預設）。json 裡可以自己寫 "fit" 覆蓋

  function defaultFit(name) {
    // $Border、Border、Border2、Frame…：框類用九宮格（四角不變形）
    if (/^\$?(border|frame)\d*$/i.test(String(name).trim())) return "nineSlice";
    if (sameLayerName(name, "$BG")) return "stretch";
    return "contain";
  }

  // 在作用中的圖層上選一個矩形（文件座標）
  function rectSelection(left, top, right, bottom) {
    const px = (value) => ({ _unit: "pixelsUnit", _value: value });
    return {
      _obj: "set",
      _target: [{ _ref: "channel", _property: "selection" }],
      to: {
        _obj: "rectangle",
        top: px(top),
        left: px(left),
        bottom: px(bottom),
        right: px(right),
      },
    };
  }
  const DESELECT = {
    _obj: "set",
    _target: [{ _ref: "channel", _property: "selection" }],
    to: { _enum: "ordinal", _value: "none" },
  };

  // 切段：src 原本的長度、dst 目標長度、c 兩端固定的長度、mid 中間固定的長度（0＝不固定）
  // 有 mid：兩端 c 和正中間 mid 都維持原尺寸，只拉伸／壓縮兩段之間（放大、縮小都適用）
  // 回傳 [[srcStart, srcEnd, dstStart, dstEnd], …]
  function sliceAxis(src, dst, c, mid) {
    if (mid > 0 && src - 2 * c - mid > 4 && dst - 2 * c - mid >= 2) {
      const a = Math.floor((src - 2 * c - mid) / 2);
      const da = Math.floor((dst - 2 * c - mid) / 2);
      const s = [0, c, c + a, c + a + mid, src - c, src];
      const d = [0, c, c + da, c + da + mid, dst - c, dst];
      return [0, 1, 2, 3, 4].map((i) => [s[i], s[i + 1], d[i], d[i + 1]]);
    }
    return [
      [0, c, 0, c],
      [c, src - c, c, dst - c],
      [src - c, src, dst - c, dst],
    ];
  }

  // 以圖層中心縮放，同時移動 dx、dy（一次做完，不會因為分兩次重算變模糊）
  async function transformPiece(layer, scaleX, scaleY, dx, dy) {
    await prepareLayerForTransform(layer);
    const px = (value) => ({ _unit: "pixelsUnit", _value: value });
    const done = await playSync([
      {
        _obj: "transform",
        _target: [{ _ref: "layer", _id: layer.id }],
        freeTransformCenterState: {
          _enum: "quadCenterState",
          _value: "QCSAverage",
        },
        offset: { _obj: "offset", horizontal: px(dx), vertical: px(dy) },
        width: { _unit: "percentUnit", _value: scaleX * 100 },
        height: { _unit: "percentUnit", _value: scaleY * 100 },
        linked: false,
      },
    ]);
    if (batchPlayFailed(done)) {
      throw new Error(`${layer.name} 九宮格縮放失敗`);
    }
  }

  // 九宮格拉伸（在 modal 裡呼叫）：四角原尺寸；上下邊只拉寬、左右邊只拉高；
  // 上下邊中間一段（例如「即日起 - 10/31」）也維持原寬度，不會被拉扁
  async function nineSliceLayer(layer, target) {
    const doc = toolStore.doc;
    const name = String(layer.name);
    const visible = layer.visible;
    // 先做一份可以切的點陣圖層（群組先合併、智慧型物件／形狀先點陣化）
    await selectOnlyLayer(layer);
    let work = await layer.duplicate();
    if (!work) {
      throw new Error(`${name} 複製失敗`);
    }
    await selectOnlyLayer(work);
    if (isLayerGroup(work)) {
      await playSync([{ _obj: "mergeLayersNew" }]);
      work = doc.activeLayers[0];
    } else {
      try {
        await playSync([
          {
            _obj: "rasterizeLayer",
            _target: [
              { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
            ],
          },
        ]);
      } catch (_error) {
        // 本來就是點陣圖層
      }
    }
    work.visible = true;
    // 原圖層可能比新畫布大、或跑到畫布外（例如 454 寬的框放進 220 寬的畫布）：
    // 畫布外選不到、也填不了點，切片會失敗。先把它移到左上角，畫布不夠大就暫時往右下加大，切完再改回來
    const b0 = readLayerBounds(work);
    await translateLayer(work, -Math.floor(b0.left), -Math.floor(b0.top));
    const b = readLayerBounds(work);
    const sl = Math.floor(b.left);
    const st = Math.floor(b.top);
    const sw = Math.ceil(b.right) - sl;
    const sh = Math.ceil(b.bottom) - st;
    const { W: canvasW, H: canvasH } = docSize();
    const keepW = Math.round(canvasW);
    const keepH = Math.round(canvasH);
    const grow = sl + sw > keepW || st + sh > keepH;
    if (grow) {
      await doc.resizeCanvas(
        Math.max(keepW, sl + sw),
        Math.max(keepH, st + sh),
        constants.AnchorPosition.TOPLEFT,
      );
    }
    const tl = Math.round(target.left);
    const tt = Math.round(target.top);
    const tw = Math.max(Math.round(target.right - target.left), 3);
    const th = Math.max(Math.round(target.bottom - target.top), 3);
    const c = Math.max(
      1,
      Math.min(
        Math.round(Math.min(sw, sh) * 0.35),
        Math.floor(sw / 2) - 1,
        Math.floor(sh / 2) - 1,
        Math.floor(tw / 2) - 1,
        Math.floor(th / 2) - 1,
      ),
    );
    // 上下邊正中間（例如放「即日起 - 10/31」的缺口）維持原寬度。
    // 縮窄時（例如 454 寬 → 212 寬）放不下：先把四角縮小一點（還是比圓角大），再把中間段縮到剛好放得下
    let cc = c;
    let mid = Math.round(sw * 0.45);
    if (tw - 2 * cc - mid < 2) {
      cc = Math.min(cc, Math.max(4, Math.round(Math.min(sw, sh) * 0.15)));
      mid = Math.min(mid, tw - 2 * cc - 2);
      if (mid < 8) mid = 0;
    }
    const cols = sliceAxis(sw, tw, cc, mid);
    const rows = sliceAxis(sh, th, c, 0);
    const pieces = [];
    for (const [sx0, sx1, dx0, dx1] of cols) {
      for (const [sy0, sy1, dy0, dy1] of rows) {
        if (sx1 - sx0 < 1 || sy1 - sy0 < 1 || dx1 - dx0 < 1 || dy1 - dy0 < 1) {
          continue;
        }
        await selectOnlyLayer(work);
        const piece = await work.duplicate();
        await selectOnlyLayer(piece);
        const L = sl + sx0;
        const T = st + sy0;
        const R = sl + sx1;
        const B = st + sy1;
        const anchor = (x, y) => [
          rectSelection(x, y, x + 1, y + 1),
          {
            _obj: "fill",
            using: { _enum: "fillContents", _value: "black" },
            opacity: { _unit: "percentUnit", _value: 1 },
            mode: { _enum: "blendMode", _value: "normal" },
          },
        ];
        // 只留這一塊；兩個對角各點一個 1% 透明的點，圖層範圍才會剛好是這一塊（空白的地方也算）
        const sliced = await playSync([
          rectSelection(L, T, R, B),
          { _obj: "inverse" },
          { _obj: "delete" },
          ...anchor(L, T),
          ...anchor(R - 1, B - 1),
          DESELECT,
        ]);
        if (batchPlayFailed(sliced)) {
          throw new Error(`${name} 切九宮格失敗`);
        }
        const scaleX = (dx1 - dx0) / (sx1 - sx0);
        const scaleY = (dy1 - dy0) / (sy1 - sy0);
        // 位置用縮放前的範圍算，不能縮完再量：壓窄時角落那兩個 1% 的點會消失，
        // 範圍只剩邊框那一條，下邊框就會被當成在這一塊的頂端、整段往上跑
        const nb = readLayerBounds(piece);
        const cx = (nb.left + nb.right) / 2;
        const cy = (nb.top + nb.bottom) / 2;
        await transformPiece(
          piece,
          scaleX,
          scaleY,
          tl + dx0 - cx + (cx - L) * scaleX,
          tt + dy0 - cy + (cy - T) * scaleY,
        );
        pieces.push(piece.id);
      }
    }
    if (!pieces.length) {
      throw new Error(`${name} 九宮格切不出來`);
    }
    // 合併成一個圖層，換掉原本的
    await playSync([
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: pieces[0] }],
        makeVisible: false,
      },
      ...pieces.slice(1).map((id) => ({
        _obj: "select",
        _target: [{ _ref: "layer", _id: id }],
        selectionModifier: {
          _enum: "selectionModifierType",
          _value: "addToSelection",
        },
        makeVisible: false,
      })),
    ]);
    if (pieces.length > 1) {
      await playSync([{ _obj: "mergeLayersNew" }]);
    }
    const merged = doc.activeLayers[0];
    await work.delete();
    await layer.delete();
    if (grow) {
      await doc.resizeCanvas(keepW, keepH, constants.AnchorPosition.TOPLEFT);
    }
    merged.name = name;
    merged.visible = visible;
    return merged;
  }

  // 等比放進框裡置中／拉伸填滿（在 modal 裡呼叫）
  async function fitLayer(layer, box, fit) {
    const b = readLayerBounds(layer);
    const w = b.right - b.left;
    const h = b.bottom - b.top;
    if (!(w >= 1 && h >= 1)) {
      return;
    }
    if (fit === "stretch") {
      await setLayerBounds(layer, box);
      return;
    }
    const bw = box.right - box.left;
    const bh = box.bottom - box.top;
    const s = Math.min(bw / w, bh / h);
    const nw = w * s;
    const nh = h * s;
    const left = box.left + (bw - nw) / 2;
    const top = box.top + (bh - nh) / 2;
    await setLayerBounds(layer, {
      left,
      top,
      right: left + nw,
      bottom: top + nh,
    });
  }

  // json 的 key（"$Title1"、重複名稱的 "$Title1 #2"）對到圖層
  function matchJsonLayers(elements) {
    const groups = {};
    view.layers
      .slice()
      .reverse()
      .forEach((layer) => {
        const key = String(layer.name).toLowerCase();
        (groups[key] = groups[key] || []).push(layer);
      });
    const out = [];
    const missing = [];
    Object.keys(elements).forEach((key) => {
      const m = /^(.*) #(\d+)$/.exec(key);
      const base = (m ? m[1] : key).toLowerCase();
      const index = m ? Number(m[2]) - 1 : 0;
      const layer = (groups[base] || [])[index];
      if (layer) {
        out.push({ key, layer, spec: elements[key] });
      } else {
        missing.push(key);
      }
    });
    return { matched: out, missing };
  }

  $("btn-tool-import-json").addEventListener("click", async () => {
    if (view.busy) {
      return;
    }
    if (!docOpen()) {
      resetAll();
      await app.showAlert("請先按「上傳圖層psd」或「上傳kv.psd」，再匯入版面.json");
      return;
    }
    let file = null;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["json"] });
    } catch (_error) {
      file = null;
    }
    if (!file) {
      return;
    }
    let data = null;
    try {
      // AI 有時會把 json 包在 ``` 裡，先去掉
      const raw = String(await file.read({ format: formats.utf8 }))
        .replace(/^﻿/, "")
        .replace(/^\s*```[a-z]*\s*/i, "")
        .replace(/\s*```\s*$/, "");
      data = JSON.parse(raw);
    } catch (error) {
      await app.showAlert(`讀不懂這個 json：${error.message || error}`);
      return;
    }
    await importLayoutData(data);
  });

  // 套用版面.json：{ width, height, elements }。preset：{ width, height } 直接用這個版面尺寸，不跳「版面尺寸」視窗
  // （AI 重排回傳後自動匯入用）；回傳 true＝有套用
  // kind：版本名稱上的來源（AI／匯入）
  async function importLayoutData(data, preset, kind = "匯入") {
    const jsonW = Math.round(Number(data && data.width));
    const jsonH = Math.round(Number(data && data.height));
    const elements = data && data.elements;
    if (
      !(jsonW > 0 && jsonH > 0) ||
      !elements ||
      typeof elements !== "object"
    ) {
      await app.showAlert(
        "json 要有 width、height（像素）和 elements（每個圖層的 x／y／w／h 或 leftPercent／topPercent／widthPercent／heightPercent）",
      );
      return;
    }
    let W = preset && preset.width > 0 ? Math.round(preset.width) : 0;
    let H = preset && preset.height > 0 ? Math.round(preset.height) : 0;
    if (!(W > 0 && H > 0)) {
      // 先問版面尺寸：預設＝json 寫的；AI 常忘了改 width／height，或想換比例（例如 300×336）就在這裡改
      const { W: curW, H: curH } = docSize();
      $("tool-canvas-w").value = String(jsonW);
      $("tool-canvas-h").value = String(jsonH);
      $("tool-canvas-error").textContent =
        `json 寫的版面是 ${jsonW}×${jsonH}（目前圖檔 ${Math.round(curW)}×${Math.round(curH)}）。` +
        "可以改成要的尺寸；圖層位置會照比例換算。";
      if (!(await showDialog($("tool-canvas-dialog"), "匯入版面：版面尺寸"))) {
        return false;
      }
      W = parseInt($("tool-canvas-w").value, 10);
      H = parseInt($("tool-canvas-h").value, 10);
    }
    if (!(W > 0 && H > 0 && W <= MAX_CANVAS_SIZE && H <= MAX_CANVAS_SIZE)) {
      await app.showAlert("請輸入正確的寬度、高度（像素）");
      return;
    }
    // json 的像素換算到實際版面
    const sx = W / jsonW;
    const sy = H / jsonH;
    closeTextEditor();
    await task("匯入版面.json", async (dirty) => {
      await keepEdits(dirty); // 匯入前的樣子留在原本那一版
      refreshLayers();
      const { matched, missing } = matchJsonLayers(elements);
      const failed = [];
      const jsonKeys = new Set(matched.map((item) => item.layer.id));
      const untouched = view.layers
        .filter((layer) => !jsonKeys.has(layer.id) && !layer.isBackgroundLayer)
        .map((layer) => String(layer.name));
      await runModal(async () => {
        const doc = toolStore.doc;
        app.activeDocument = doc;
        const { W: oldW, H: oldH } = docSize();
        if (Math.round(oldW) !== W || Math.round(oldH) !== H) {
          await doc.resizeCanvas(W, H, constants.AnchorPosition.MIDDLECENTER);
        }
        for (const { key, layer, spec } of matched) {
          try {
            if (layer.isBackgroundLayer) {
              continue; // 背景圖層不能移動
            }
            const n = (value, fallback) =>
              Number.isFinite(Number(value)) ? Number(value) : fallback;
            const hasPx = ["x", "y", "w", "h"].every((k) =>
              Number.isFinite(Number(spec[k])),
            );
            // 有像素（x、y、w、h）就用像素，比 % 準；沒有才用 %
            const left = hasPx
              ? n(spec.x, 0) * sx
              : (n(spec.leftPercent, 0) / 100) * W;
            const top = hasPx
              ? n(spec.y, 0) * sy
              : (n(spec.topPercent, 0) / 100) * H;
            const width = hasPx
              ? n(spec.w, 0) * sx
              : (n(spec.widthPercent, 0) / 100) * W;
            const height = hasPx
              ? n(spec.h, 0) * sy
              : (n(spec.heightPercent, 0) / 100) * H;
            if (!(width >= 1 && height >= 1)) {
              failed.push(`${key}：寬高太小`);
              continue;
            }
            const box = {
              left,
              top,
              right: left + width,
              bottom: top + height,
            };
            const fit = spec.fit || defaultFit(key);
            let placed = layer;
            const visible = layer.visible;
            if (fit === "nineSlice") {
              const oldId = layer.id;
              placed = await nineSliceLayer(layer, box);
              toolStore.blackout.delete(oldId);
              view.rotation[placed.id] = view.rotation[oldId];
              delete view.rotation[oldId];
            } else {
              await fitLayer(layer, box, fit);
            }
            const hidden =
              spec.hidden === true
                ? true
                : spec.hidden === false
                  ? false
                  : !visible;
            placed.visible = !hidden;
          } catch (error) {
            failed.push(`${key}：${describeModalError(error)}`);
          }
        }
        // synchronousExecution 的 batchPlay 回傳的是陣列、不是 Promise，不能接 .catch
        try {
          await playSync([DESELECT]);
        } catch (_error) {
          // 本來就沒有選取範圍
        }
      }, "工具：匯入版面.json");
      view.imgCache = {};
      layoutCheck.on = true; // 重新載入時一起檢查
      layoutCheck.off.clear();
      await reload("all");
      let aligned = "";
      try {
        await addVersion(kind);
      } catch (_error) {
        // 存不了版本不影響匯入結果
      }
      if (kind === "AI") {
        try {
          aligned = await autoAlign(); // 上面先存好 AI 的原版才對齊
        } catch (error) {
          failed.push(`自動對齊：${describeModalError(error)}`);
          await reload("all");
        }
      }
      const lines = [`已套用 ${matched.length} 個圖層，版面 ${W}×${H}${aligned}`];
      if (missing.length)
        lines.push(`json 有、PSD 找不到：${missing.join("、")}`);
      if (untouched.length)
        lines.push(`PSD 有、json 沒寫（沒動）：${untouched.join("、")}`);
      if (failed.length) lines.push(`沒套用成功：\n${failed.join("\n")}`);
      if (missing.length || untouched.length || failed.length) {
        await app.showAlert(lines.join("\n\n"));
      } else {
        await showToast(lines[0]);
      }
    });
    return true;
  }

  // 給 layerai.js（圖層製作的 AI 重排）用
  window.importToolLayoutJson = async (data, preset) => {
    if (view.busy) {
      throw new Error("圖層重製正在處理中，請稍後再試");
    }
    if (!docOpen()) {
      throw new Error("圖層重製還沒有圖檔：請先上傳 PSD");
    }
    return importLayoutData(data, preset, "AI");
  };
  window.getToolLayerAiInfo = () =>
    docOpen()
      ? {
          doc: toolStore.doc,
          fileName: toolStore.fileName,
          layout: buildLayoutJson(),
          kvTarget: toolStore.kvTarget,
          expandName: toolStore.expandName, // 目前展開的 $ 群組（例如 $BG）
        }
      : null;

  // ----- 上傳真實素材：原圖 PSD 裡同名的圖層，照目前的位置大小換掉調黑的圖層 -----

  $("btn-tool-upload-real").addEventListener("click", async () => {
    if (view.busy) {
      return;
    }
    if (!docOpen()) {
      resetAll();
      await app.showAlert("請先按「上傳圖層psd」或「上傳kv.psd」");
      return;
    }
    let file = null;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["psd", "psb"] });
    } catch (_error) {
      file = null;
    }
    if (!file) {
      return;
    }
    closeTextEditor();
    await task("上傳真實素材", async () => {
      const doc = toolStore.doc;
      refreshLayers();
      const replaced = [];
      const failed = [];
      const notInReal = [];
      await runModal(async () => {
        const opened = findOpenDocumentByPath(file.nativePath);
        const real = opened || (await app.open(file));
        try {
          for (const target of view.layers.slice()) {
            const name = String(target.name);
            if (target.isBackgroundLayer) {
              continue;
            }
            const source = findLayerByName(real, name);
            if (!source) {
              notInReal.push(name);
              continue;
            }
            try {
              const box = readLayerBounds(target);
              const visible = target.visible;
              // 原圖複製到工具複本，放在舊圖層正上方
              app.activeDocument = real;
              const before = allLayerIdsIn(doc);
              await real.duplicateLayers([source], doc);
              app.activeDocument = doc;
              const copy =
                findLayerWhere(
                  doc,
                  (item) =>
                    !before.has(item.id) && sameLayerName(item.name, name),
                ) || findLayerWhere(doc, (item) => !before.has(item.id));
              if (!copy) {
                throw new Error("複製失敗");
              }
              try {
                await copy.move(target, constants.ElementPlacement.PLACEBEFORE);
              } catch (_error) {
                // 搬不動就留在最上層
              }
              copy.visible = true;
              let placed = copy;
              const fit = defaultFit(name);
              if (fit === "nineSlice") {
                placed = await nineSliceLayer(copy, box);
              } else {
                await fitLayer(copy, box, fit);
              }
              // 刪掉調黑的圖層（圖層調黑的話連藏起來的原色圖層一起）
              const record = toolStore.blocks.get(name.toLowerCase());
              const oldId = target.id;
              await target.delete();
              if (record) {
                const original = findLayerById(doc, record.originalId);
                if (original) {
                  await original.delete();
                }
                toolStore.blocks.delete(name.toLowerCase());
              }
              toolStore.blackout.delete(oldId);
              delete view.rotation[oldId];
              placed.name = name;
              placed.visible = visible;
              if (view.selectedId === oldId) {
                view.selectedId = placed.id;
              }
              replaced.push(name);
            } catch (error) {
              failed.push(`${name}：${describeModalError(error)}`);
            }
          }
        } finally {
          if (!opened) {
            await closeDocumentQuietly(real);
          }
          if (isDocumentOpen(doc)) {
            app.activeDocument = doc;
          }
        }
      }, "工具：上傳真實素材");
      if (replaced.length) {
        // 換成原圖了：整份不再是調黑狀態
        toolStore.blackoutAll =
          toolStore.blackout.size > 0 && toolStore.blackoutAll;
      }
      view.imgCache = {};
      await reload("all");
      const lines = [
        `已換成原圖：${replaced.length ? replaced.join("、") : "（沒有）"}`,
      ];
      if (notInReal.length)
        lines.push(`原圖 PSD 沒有、維持原樣：${notInReal.join("、")}`);
      if (failed.length) lines.push(`換圖失敗：\n${failed.join("\n")}`);
      if (notInReal.length || failed.length || !replaced.length) {
        await app.showAlert(lines.join("\n\n"));
      } else {
        await showToast(lines[0]);
      }
    });
  });
})();
