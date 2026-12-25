// ---------- 最上方導覽：Resize面板／Prompt模板／工具 ----------
//
// Prompt 分頁：把「Banner Resize下Prompt公版.docx」做成填單，選方案、填資料後產生可複製的 prompt。
//   情境一 延伸Demo圖尺寸、情境二 1:1還原Demo圖、情境三 無Demo延伸尺寸、
//   圖層製作（工具分頁匯出的版面.json → 新尺寸的版面.json）（下拉順序＝PLANS 順序，邏輯看 key）

(function setupMainNav() {
  const views = {
    resize: document.getElementById("main-view-resize"),
    prompt: document.getElementById("main-view-prompt"),
    tools: document.getElementById("main-view-tools"),
  };
  const buttons = document.querySelectorAll("[data-main-tab]");
  // 左右並排：Resize 一直在左邊；右邊是 AI面板（tools），Prompt模板要用時暫時換掉 AI面板
  function show(key) {
    if (key === "prompt" || key === "tools") {
      ["prompt", "tools"].forEach((name) => {
        if (views[name]) {
          views[name].style.display = name === key ? "" : "none";
        }
      });
    }
    if (views.resize) {
      views.resize.style.display = "";
    }
    const aiTitle = document.getElementById("split-title-ai");
    if (aiTitle && (key === "prompt" || key === "tools")) {
      aiTitle.textContent = key === "prompt" ? "Prompt模板（點這裡回 AI面板）" : "AI面板";
      aiTitle.style.cursor = key === "prompt" ? "pointer" : "";
    }
    buttons.forEach((button) => {
      button.classList.toggle(
        "is-active",
        button.getAttribute("data-main-tab") === key,
      );
    });
  }
  buttons.forEach((button) => {
    button.addEventListener("click", () =>
      show(button.getAttribute("data-main-tab")),
    );
  });
  const aiTitle = document.getElementById("split-title-ai");
  if (aiTitle) {
    aiTitle.addEventListener("click", () => {
      if (views.prompt && views.prompt.style.display !== "none") {
        const tab = document.querySelector('[data-main-tab="tools"]');
        if (tab) {
          tab.click(); // 走分頁按鈕：AI面板切回來時的重畫也會跑
        } else {
          show("tools");
        }
      }
    });
  }
  show("tools");
  window.showMainTab = show; // 給 excelsizes.js 跳到 Prompt模板 用
})();

(function setupPromptBuilder() {
  const $ = (id) => document.getElementById(id);
  const plan = $("prompt-plan");
  if (!plan) {
    return;
  }

  // 選項順序＝下拉的順序
  const PLANS = [
    { key: "extend", label: "有Demo圖延伸尺寸（情境一）" },
    { key: "same", label: "有Demo圖1:1還原（情境二）" },
    { key: "nodemo", label: "無Demo延伸尺寸（情境三）" },
    { key: "layout", label: "圖層製作" },
  ];
  const MAX_VARIANTS = 20;

  const LAYER_PLACEHOLDER = "【描述，或寫「無」】";
  // 情境一、二「請勾選會出現的圖層」：順序＝勾選框順序＝圖層對照的行順序
  //   check：勾選框旁的說明；line：圖層對照那一行的開頭；on：預設勾選
  const LAYER_OPTIONS = [
    { name: "$BG", check: "背景", line: "背景", on: true },
    { name: "$Logo", check: "", line: "Logo", on: true },
    { name: "$Product", check: "", line: "主視覺", on: true },
    { name: "$Headline", check: "主標題", line: "主標", on: true },
    { name: "$Subhead", check: "副標題", line: "副標" },
    { name: "$CTA", check: "", line: "按鈕", on: true },
    { name: "$Badge", check: "標籤/折扣", line: "標籤／折扣標" },
    { name: "$Price", check: "售價", line: "售價" },
    { name: "$PriceOld", check: "原價", line: "原價" },
    { name: "$QR", check: "QR Code", line: "QR Code" },
    { name: "$URL", check: "網址", line: "網址" },
  ];
  const defaultLayerLine = (option) =>
    `${option.line}：${option.name} => ${LAYER_PLACEHOLDER}`;
  // 一行屬於哪個圖層（看「$名稱 =>」，大小寫不分）；不是勾選清單裡的回傳 null
  function layerOfLine(line) {
    const m = /(\$[A-Za-z0-9_]+)\s*=>/.exec(line);
    if (!m) {
      return null;
    }
    return (
      LAYER_OPTIONS.find(
        (option) => option.name.toLowerCase() === m[1].toLowerCase(),
      ) || null
    );
  }
  const DEFAULT_LAYER_MAP = LAYER_OPTIONS.filter((option) => option.on)
    .map(defaultLayerLine)
    .join("\n");

  const menu = plan.querySelector("sp-menu");
  PLANS.forEach((item, index) => {
    const option = document.createElement("sp-menu-item");
    option.textContent = item.label;
    option.setAttribute("value", item.key);
    if (index === 0) {
      option.setAttribute("selected", "");
    }
    menu.appendChild(option);
  });

  const layerMap = $("prompt-layer-map");
  layerMap.value = DEFAULT_LAYER_MAP;

  // 勾選框：勾／取消時重排圖層對照（已填的描述保留；自己加的其他行留在最後）
  const layerChecks = new Map();
  LAYER_OPTIONS.forEach((option) => {
    const label = document.createElement("label");
    label.className = "prompt-layer-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = Boolean(option.on);
    box.addEventListener("change", syncLayerMapFromChecks);
    label.appendChild(box);
    const text = document.createElement("span");
    text.style.color = "#ffffff"; // UXP 的 label 裡文字預設是灰的，直接指定白色
    text.textContent = option.check
      ? `${option.name}(${option.check})`
      : option.name;
    label.appendChild(text);
    $("prompt-layer-checks").appendChild(label);
    layerChecks.set(option.name, box);
  });

  // 勾選狀態分兩組記：情境一、二（預設勾 on 的，連動圖層對照）；情境三（預設全不勾，有勾才寫進 prompt）
  const checkStates = {
    demo: new Map(
      LAYER_OPTIONS.map((option) => [option.name, Boolean(option.on)]),
    ),
    nodemo: new Map(LAYER_OPTIONS.map((option) => [option.name, false])),
  };
  let checkGroup = "demo";
  function useCheckGroup(group) {
    if (group === checkGroup) {
      return;
    }
    layerChecks.forEach((box, name) =>
      checkStates[checkGroup].set(name, box.checked),
    );
    checkGroup = group;
    layerChecks.forEach((box, name) => {
      box.checked = Boolean(checkStates[group].get(name));
    });
  }
  // 情境三勾的圖層（照勾選框順序）
  function checkedLayerNames() {
    return LAYER_OPTIONS.filter(
      (option) => layerChecks.get(option.name).checked,
    ).map((option) => option.name);
  }

  function syncLayerMapFromChecks() {
    if (checkGroup !== "demo") {
      return; // 情境三沒有圖層對照
    }
    const existing = new Map();
    const others = [];
    String(layerMap.value || "")
      .split(/\r?\n/)
      .forEach((line) => {
        if (!line.trim()) {
          return;
        }
        const option = layerOfLine(line);
        if (option) {
          if (!existing.has(option.name)) {
            existing.set(option.name, line);
          }
        } else {
          others.push(line);
        }
      });
    const lines = LAYER_OPTIONS.filter(
      (option) => layerChecks.get(option.name).checked,
    ).map((option) => existing.get(option.name) || defaultLayerLine(option));
    layerMap.value = lines.concat(others).join("\n");
    layerMap.classList.remove("is-invalid");
  }

  function currentPlan() {
    const index =
      typeof plan.selectedIndex === "number" && plan.selectedIndex >= 0
        ? plan.selectedIndex
        : 0;
    return PLANS[index] || PLANS[0];
  }

  function positiveInt(input) {
    const n = Number(String(input.value).trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  // ----- 版型／layout 數量：情境一每組尺寸要幾組 layout（至少 1）；情境三 0＝採用最相近模板的所有排法 -----

  const countInput = $("prompt-variant-count");

  function minCount() {
    return currentPlan().key === "extend" ? 1 : 0;
  }

  function readCount() {
    const n = parseInt(countInput.value, 10);
    return Number.isFinite(n)
      ? Math.min(Math.max(n, minCount()), MAX_VARIANTS)
      : minCount();
  }

  function stepCount(delta) {
    countInput.value = String(
      Math.min(Math.max(readCount() + delta, minCount()), MAX_VARIANTS),
    );
  }

  countInput.addEventListener("input", () => {
    // 只能填數字
    const digits = String(countInput.value).replace(/[^\d]/g, "");
    if (digits !== countInput.value) {
      countInput.value = digits;
    }
    countInput.classList.remove("is-invalid");
  });
  $("prompt-count-up").addEventListener("click", () => stepCount(1));
  $("prompt-count-down").addEventListener("click", () => stepCount(-1));

  // ----- 情境一、三：尺寸數量 → 每組模板名稱＋寬高 -----

  const sizeCountInput = $("prompt-size-count");
  const noDemoList = $("prompt-nodemo-size-list");
  let noDemoRows = [];

  function readSizeCount() {
    const n = parseInt(sizeCountInput.value, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 1), MAX_VARIANTS) : 1;
  }

  function makeNumberInput(value) {
    const input = document.createElement("input");
    input.type = "number";
    input.min = "1";
    input.className = "prompt-input prompt-input-size";
    input.value = value;
    input.addEventListener("input", () => input.classList.remove("is-invalid"));
    return input;
  }

  function textSpan(text) {
    const span = document.createElement("span");
    span.className = "prompt-unit";
    span.textContent = text;
    return span;
  }

  function defaultModuleName(w, h) {
    const rw = positiveInt(w);
    const rh = positiveInt(h);
    return rw && rh ? `${rw}x${rh}` : "";
  }

  // values：要填進去的尺寸 [{w, h, name?}]；沒給就保留已填的
  // 每列：模板名稱（預設「寬x高」，改了寬高會跟著變，自己改過名稱就不動）＋寬＋高
  function renderNoDemoRows(values) {
    const kept =
      values ||
      noDemoRows.map((row) => ({
        w: row.w.value,
        h: row.h.value,
        name: row.name.value,
        custom: row.custom,
      }));
    const count = readSizeCount();
    noDemoList.innerHTML = "";
    noDemoRows = [];
    for (let i = 0; i < count; i++) {
      const item = kept[i] || {};
      const row = document.createElement("div");
      row.className = "prompt-size-row";
      const w = makeNumberInput(item.w ? String(item.w) : "");
      const h = makeNumberInput(item.h ? String(item.h) : "");
      const name = document.createElement("input");
      name.type = "text";
      name.className = "prompt-input prompt-input-name";
      name.placeholder = "寬x高";
      const entry = { w, h, name, custom: Boolean(item.custom) };
      name.value = item.name || defaultModuleName(w, h);
      name.addEventListener("input", () => {
        name.classList.remove("is-invalid");
        entry.custom =
          name.value.trim() !== "" &&
          name.value.trim() !== defaultModuleName(w, h);
      });
      const syncName = () => {
        if (!entry.custom) {
          name.value = defaultModuleName(w, h);
        }
      };
      w.addEventListener("input", syncName);
      h.addEventListener("input", syncName);
      row.appendChild(textSpan("模板名稱"));
      row.appendChild(name);
      row.appendChild(textSpan("寬"));
      row.appendChild(w);
      row.appendChild(textSpan("px　高"));
      row.appendChild(h);
      row.appendChild(textSpan("px"));
      noDemoList.appendChild(row);
      noDemoRows.push(entry);
    }
  }

  function stepSizeCount(delta) {
    sizeCountInput.value = String(
      Math.min(Math.max(readSizeCount() + delta, 1), MAX_VARIANTS),
    );
    renderNoDemoRows();
  }

  sizeCountInput.addEventListener("input", () => {
    const digits = String(sizeCountInput.value).replace(/[^\d]/g, "");
    if (digits !== sizeCountInput.value) {
      sizeCountInput.value = digits;
    }
    if (digits) {
      renderNoDemoRows();
    }
  });
  $("prompt-size-count-up").addEventListener("click", () => stepSizeCount(1));
  $("prompt-size-count-down").addEventListener("click", () =>
    stepSizeCount(-1),
  );

  function selectPlan(key) {
    const index = PLANS.findIndex((item) => item.key === key);
    if (index < 0) {
      return;
    }
    menu.querySelectorAll("sp-menu-item").forEach((item, i) => {
      if (i === index) {
        item.setAttribute("selected", "");
      } else {
        item.removeAttribute("selected");
      }
    });
    plan.selectedIndex = index;
    applyPlanFields();
    // UXP 有時要等這一輪結束，下拉框裡才會顯示新的選項
    setTimeout(() => {
      if (plan.selectedIndex !== index) {
        plan.selectedIndex = index;
      }
    }, 0);
  }

  // 從 Excel 比對視窗「新增到Prompt模板」：切到 Prompt模板、選情境一（有Demo圖）或情境三（無Demo），帶入這些尺寸
  function openPromptWithSizes(key, sizes) {
    if (typeof window.showMainTab === "function") {
      window.showMainTab("prompt");
    }
    selectPlan(key);
    const list = (sizes || []).slice(0, MAX_VARIANTS);
    sizeCountInput.value = String(Math.max(list.length, 1));
    renderNoDemoRows(list);
    $("prompt-output-section").style.display = "none";
  }
  window.openPromptNoDemo = (sizes) => openPromptWithSizes("nodemo", sizes);
  window.openPromptExtend = (sizes) => openPromptWithSizes("extend", sizes);

  // ----- 依方案顯示欄位 -----

  function applyPlanFields() {
    const key = currentPlan().key;
    const layout = key === "layout"; // 圖層製作：自己一組欄位，其他欄位都不用
    const multi = key === "extend" || key === "nodemo"; // 情境一、三：好幾組尺寸，每組自己的模板名稱
    // 模板名稱：情境一、三填在每組尺寸前面，上面這個欄位只有情境二用
    $("prompt-name-label").parentNode.style.display =
      key === "same" ? "" : "none";
    $("prompt-demo-size-field").style.display =
      key === "extend" || key === "same" ? "" : "none";
    $("prompt-layout-fields").style.display = layout ? "" : "none";
    $("prompt-size-count-field").style.display = multi ? "" : "none";
    $("prompt-size-list-field").style.display = multi ? "" : "none";
    $("prompt-size-title").textContent =
      key === "extend" ? "要產出的尺寸" : "需要的尺寸";
    if (multi && !noDemoRows.length) {
      renderNoDemoRows();
    }
    $("prompt-extend-fields").style.display = multi ? "" : "none";
    $("prompt-count-title").textContent =
      key === "nodemo"
        ? "要產出的版型數量（0 = 採用最相近模板的所有排法）"
        : "每組尺寸要產出幾組 layout（同一個尺寸、不同排法）";
    $("prompt-count-prefix").style.display = key === "extend" ? "" : "none";
    $("prompt-count-suffix").style.display = key === "extend" ? "" : "none";
    countInput.value = String(readCount()); // 情境一最少 1
    // 方案三沒有 Demo 圖，不用圖層對照
    // 圖層勾選：情境一、二、三都有；圖層對照只有情境一、二（情境三沒有 Demo 圖）
    $("prompt-layer-fields").style.display = layout ? "none" : "";
    useCheckGroup(key === "nodemo" ? "nodemo" : "demo");
    $("prompt-layer-map-label").style.display = key === "nodemo" ? "none" : "";
    layerMap.style.display = key === "nodemo" ? "none" : "";
    $("prompt-layer-check-label").textContent =
      key === "nodemo"
        ? "請勾選會出現的圖層（可不勾；有勾才會寫進 prompt，沒勾＝圖層照範本）："
        : "請勾選會出現的圖層：";
    $("prompt-attach-hint").textContent = layout
      ? "送出時附上 版面.json（工具分頁「下載版面.json」）＋ 反黑圖（png）"
      : key === "nodemo"
        ? "送出時附上 template_reference.json"
        : key === "extend"
          ? "送出時附上 Demo 圖（png／jpg）＋ template_reference.json（只含固定模板）"
          : "送出時附上 Demo 圖（png／jpg）";
    $("download-reference-box").style.display = multi ? "" : "none";
    $("prompt-reference-status").textContent = "";
    setError("");
  }
  plan.addEventListener("change", applyPlanFields);

  // 情境三：用目前 module.json 的樣板產生 template_reference.json，另存到使用者選的位置
  $("btn-download-reference").addEventListener("click", async () => {
    const status = $("prompt-reference-status");
    status.textContent = "";
    try {
      const pinnedOnly = currentPlan().key === "extend";
      const result = await downloadTemplateReference({ pinnedOnly });
      if (result) {
        status.textContent = pinnedOnly
          ? `✓ 已下載 ${result.file.name}（只含固定模板）`
          : `✓ 已下載 ${result.file.name}${result.generated ? "（存取資料夾沒有這個檔，依 module.json 產生）" : ""}`;
      }
    } catch (error) {
      status.textContent = `下載失敗：${error.message || error}`;
    }
  });

  function setError(message) {
    $("prompt-error").textContent = message;
  }

  // ----- 產生 prompt -----

  // 好幾個模板放同一個 JSON：最外層陣列，示範第一個模板（values 的寬高＝該模板尺寸）
  function arraySkeleton(first, n) {
    return [
      "[",
      "  {",
      `    "name": "${first.name}",`,
      '    "values": {',
      `      "width": ${first.w},`,
      `      "height": ${first.h},`,
      '      "variants": [',
      "        {",
      `          "outputDocument": "${first.w}x${first.h}_1",`,
      `          "width": ${first.w},`,
      `          "height": ${first.h},`,
      '          "elements": {',
      `            "$BG": { "x": 0, "y": 0, "width": ${first.w} },`,
      '            "$圖層名稱": { "x": 0, "y": 0, "width": 0, "height": 0 }',
      "          }",
      "        }",
      "      ]",
      "    }",
      "  }",
      ...(n > 1 ? ["  , { 下一個模板，格式同上 }"] : []),
      "]",
    ];
  }

  // 安全邊距：短邊的 4%，最少 8px、最多 48px（302x60 → 8、840x315 → 13、1920x1080 → 43）
  function safeMargin(w, h) {
    return Math.min(48, Math.max(8, Math.round(Math.min(w, h) * 0.04)));
  }

  // 固定大小類（$Logo、$CTA、$URL…）的倍率：面積倍率 a = √(新面積 ÷ Demo 面積)；
  // 比 Demo 小時照 a 縮小，比 Demo 大時只放大 √a（大尺寸不會小到看不見，也不會跟著畫布放大太多）。
  // 用面積不用 min(寬比, 高比)：302x60 這種超扁的尺寸用 min 會縮到 0.15，Logo 小到看不見
  function fixedScale(m, demo) {
    const base = Math.sqrt((m.w * m.h) / (demo.w * demo.h));
    const scale = base <= 1 ? base : Math.sqrt(base);
    return Math.round(scale * 100) / 100;
  }

  // 要新建的模板清單；versions(m)：該模板的版型名稱說明；extra(m)：每個模板另外要寫的（邊距、倍率）
  function moduleListLines(modules, versions, extra) {
    return modules.map(
      (m, i) =>
        `  ${i + 1}. 模板名稱（name）："${m.name}"；尺寸 寬 ${m.w} px、高 ${m.h} px；版型 ${versions(m)}${extra ? `；${extra(m)}` : ""}`,
    );
  }

  // 每行一個；使用者填在【】裡的內容，產生時拿掉【】
  function layerMapLines() {
    return String(layerMap.value || "")
      .split(/\r?\n/)
      .map((line) => line.replace(/[【】]/g, "").trimEnd())
      .filter((line) => line.trim());
  }

  // 下載檔名：不能用在檔名的字元換成 _
  function downloadFileName(name) {
    return `${
      String(name)
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim() || "module"
    }.json`;
  }

  // ----- 情境一：每一組 layout 要排的結構（外掛先分配好，AI 只算座標，才不會 10 組排成一樣） -----
  // 順序就是分配順序：橫幅 A、B、C 輪流；直式前 7 組 $CTA 置中（70%），後面才靠邊。
  // stack：要在 $Product 正下方再放東西（超扁的尺寸放不下，會跳過）

  // 「左右並排」的排法（$Headline、$CTA 放在 $Product 旁邊）：$Product、$Headline、$CTA 中心點同一條水平線，
  // $CTA 和 $Headline 高度差不多；同一欄有 3 個（$Logo、$CTA、$URL）時垂直平均分配
  const WIDE_RECIPES = [
    {
      code: "A1",
      text: "A 左圖右字：$Product 在左；右欄由上到下 $Headline、$CTA（置中於右欄），$Logo 右上角、$URL 右下角",
    },
    {
      code: "B1",
      text: "B 右圖左字：$Product 在右；左欄由上到下 $Headline、$CTA（置中於左欄），$Logo 左上角、$URL 左下角",
    },
    {
      code: "C1",
      text: "C 中間圖、字在兩邊：$Product 置中；左邊 $Headline、右邊 $CTA，兩個都垂直置中，跟 $Product 中心點在同一條水平線；$Logo 左上角、$URL 左下角",
    },
    {
      code: "A2",
      stack: true,
      text: "A 左圖右字：$Product 在左（偏上），$Product 正下方放 $Headline；右邊 $Logo 右上角、$CTA 在右側中間、$URL 右下角",
    },
    {
      code: "B2",
      stack: true,
      text: "B 右圖左字：$Product 在右（偏上），$Product 正下方放 $Headline；左邊 $Logo 左上角、$CTA 在左側中間、$URL 左下角",
    },
    {
      code: "C2",
      text: "C 中間圖、字在兩邊：$Product 置中；左邊 $CTA、右邊 $Headline，兩個都垂直置中，跟 $Product 中心點在同一條水平線；$Logo 左上角、$URL 左下角",
    },
    {
      code: "A5",
      text: "A 左圖右字（三欄）：$Product 在左；中間 $Headline 垂直置中；最右一欄由上到下 $Logo、$CTA、$URL 垂直平均分配；$Product、$Headline、$CTA 中心點在同一條水平線",
    },
    {
      code: "B5",
      text: "B 右圖左字（三欄）：$Product 在右；中間 $Headline 垂直置中；最左一欄由上到下 $Logo、$CTA、$URL 垂直平均分配；$Product、$Headline、$CTA 中心點在同一條水平線",
    },
    {
      code: "C3",
      text: "C 中間圖、字在兩邊：$Product 置中；左邊 $CTA、右邊 $Headline，兩個都垂直置中，跟 $Product 中心點在同一條水平線；$Logo 右上角、$URL 右下角",
    },
    {
      code: "C4",
      text: "C 中間圖、字在兩邊：$Product 置中；左邊 $Headline、右邊 $CTA，兩個都垂直置中，跟 $Product 中心點在同一條水平線；$Logo 右上角、$URL 右下角",
    },
    {
      code: "A3",
      stack: true,
      text: "A 左圖右字：$Product 在左（偏上），$Product 正下方放 $CTA；右邊 $Logo 右上角、$Headline 在右側中間、$URL 右下角",
    },
    {
      code: "B3",
      stack: true,
      text: "B 右圖左字：$Product 在右（偏上），$Product 正下方放 $CTA；左邊 $Logo 左上角、$Headline 在左側中間、$URL 左下角",
    },
    {
      code: "C5",
      stack: true,
      text: "C 中間圖、字在兩邊：$Product 置中（偏上），$Product 正下方放 $CTA；左邊 $Logo 左上角、$URL 左下角；右邊 $Headline 垂直置中",
    },
    {
      code: "A4",
      text: "A 左圖右字：$Product 在左、比 A1 小 20%；右欄 $Headline、$CTA 靠右對齊，$Logo 右上角、$URL 右下角",
    },
    {
      code: "B4",
      text: "B 右圖左字：$Product 在右、比 B1 小 20%；左欄 $Headline、$CTA 靠左對齊，$Logo 左上角、$URL 左下角",
    },
  ];

  const TALL_RECIPES = [
    {
      code: "V1",
      text: "標準版：由上到下 $Logo 右上角 → $Headline 置中 → $Product 置中 → $CTA 置中 → $URL 右下角",
    },
    {
      code: "V2",
      text: "$Logo 左上角；$Product 置中；$Product 正下方 $Headline 置中；再下面 $CTA 置中；$URL 右下角",
    },
    {
      code: "V3",
      text: "$Logo 右上角；$Headline 置中；$Product 置中；$CTA 置中；$URL 左下角（對角對稱）",
    },
    {
      code: "V4",
      text: "$Logo 左上角；$Headline 置中；$Product 置中；$CTA 置中；$URL 左下角（同側對稱）",
    },
    {
      code: "V5",
      text: "$Logo 右上角；$Product 置中（偏上）；$Product 正下方 $Headline 置中；$CTA 置中；$URL 左下角",
    },
    {
      code: "V6",
      text: "$Logo 左上角；$Headline 置中；$Product 置中；$CTA 置中；$URL 右下角（對角對稱）",
    },
    {
      code: "V7",
      text: "$Logo 右上角；$Product 置中（偏上）；$Product 正下方 $Headline 置中；$CTA 置中；$URL 右下角",
    },
    {
      code: "V8",
      text: "$Logo 左上角；$Headline 靠左；$Product 置中；$CTA 靠右；$URL 左下角（左右對稱）",
    },
    {
      code: "V9",
      text: "$Logo 左上角；$Product 置中；$Product 下方同一列：$Headline 靠左、$CTA 靠右；$URL 正下方置中",
    },
    {
      code: "V10",
      text: "$Logo 右上角；$Headline 置中；$Product 置中；最下面同一列：$CTA 靠左、$URL 右下角",
    },
    {
      code: "V11",
      text: "$Logo 右上角；$Headline 靠右；$Product 置中；$CTA 靠左；$URL 右下角（左右對稱）",
    },
    {
      code: "V12",
      text: "$Logo 右上角；$Product 置中；$Product 下方同一列：$Headline 靠左、$CTA 靠右；$URL 正下方置中",
    },
  ];

  // $Headline 和 $CTA 的排法：垂直＝同一欄上下疊（$CTA 在下）；水平＝分在 $Product 兩邊或同一列並排（中心點同一水平線）。
  // 標在分配表上，AI 才知道這一組要套哪一條規則（兩條不是衝突）
  const RECIPE_MODES = {
    垂直排列: [
      "A1",
      "B1",
      "A4",
      "B4",
      "V1",
      "V2",
      "V3",
      "V4",
      "V5",
      "V6",
      "V7",
      "V8",
      "V10",
      "V11",
    ],
    水平排列: ["C1", "C2", "C3", "C4", "A5", "B5", "V9", "V12"],
  };
  function recipeMode(code) {
    return (
      Object.keys(RECIPE_MODES).find((mode) =>
        RECIPE_MODES[mode].includes(code),
      ) || ""
    );
  }

  // 寬 ÷ 高：≥ 1.7 橫幅用橫幅表（≥ 4 的超扁尺寸跳過要在 $Product 下面疊東西的）；< 1.7 方形和直式用直式表
  function recipesFor(m) {
    const ratio = m.w / m.h;
    if (ratio < 1.7) {
      return TALL_RECIPES;
    }
    return ratio >= 4 ? WIDE_RECIPES.filter((r) => !r.stack) : WIDE_RECIPES;
  }

  // 同一種分配表的尺寸放一起列，_1～_count 各一行；表不夠長時從頭再用，但註明要換大小、對齊
  function layoutPlanLines(modules, count) {
    const groups = [];
    modules.forEach((m) => {
      const recipes = recipesFor(m);
      const group = groups.find((g) => g.recipes === recipes);
      if (group) {
        group.names.push(m.name);
      } else {
        groups.push({ recipes, names: [m.name] });
      }
    });
    const lines = [];
    groups.forEach(({ recipes, names }) => {
      lines.push(`   - ${names.join("、")}：`);
      for (let i = 0; i < count; i++) {
        const recipe = recipes[i % recipes.length];
        const round = Math.floor(i / recipes.length);
        lines.push(
          `     _${i + 1}：${recipe.code}${recipeMode(recipe.code) ? `【${recipeMode(recipe.code)}】` : ""}　${recipe.text}${
            round
              ? `（跟 _${i + 1 - recipes.length} 同結構，但 $Product 大小差 20% 以上，文字欄換對齊方式）`
              : ""
          }`,
        );
      }
    });
    return lines;
  }

  // ----- 三個情境：公版文字（prompttemplates.js，可在「編輯Prompt模板」改）代入這次的資料 -----

  async function buildSame(name, w, h) {
    return renderPromptTemplate(
      await promptTemplateText("same"),
      {
        模板名稱: name,
        Demo寬: w,
        Demo高: h,
        圖層對照: layerMapLines().join("\n"),
        下載檔名: downloadFileName(name),
      },
      {},
    );
  }

  // demo：Demo 圖尺寸 {w, h}；modules：要新建的模板 [{ name, w, h }]；count：每個模板要幾組 layout（同尺寸、不同排法）
  async function buildExtend(demo, modules, count, fileName) {
    const n = modules.length;
    const versions = (m) =>
      count > 1
        ? `"${m.w}x${m.h}_1"～"${m.w}x${m.h}_${count}"`
        : `"${m.w}x${m.h}_1"`;
    const list = moduleListLines(modules, versions, (m) => {
      const margin = safeMargin(m.w, m.h);
      return `邊距 m = ${margin} px；可用區域 = ${m.w - 2 * margin} x ${m.h - 2 * margin} px（所有圖層都要在裡面）；$Product 面積至少 ${Math.round(m.w * m.h * 0.35)} px²（畫布 35%）；固定大小類倍率 = ${fixedScale(m, demo)}`;
    });
    return renderPromptTemplate(
      await promptTemplateText("extend"),
      {
        尺寸數: n,
        layout數: count,
        Demo寬: demo.w,
        Demo高: demo.h,
        模板清單: list.join("\n"),
        圖層對照: layerMapLines().join("\n"),
        CTA置中組數: Math.ceil(count * 0.7),
        版型分配: layoutPlanLines(modules, Math.max(count, 1)).join("\n"),
        JSON範例: arraySkeleton(modules[0], n).join("\n"),
        下載檔名: downloadFileName(fileName),
      },
      { 多組: count > 1, 單組: count <= 1 },
    );
  }

  // modules：[{ name, w, h }]；count：每個尺寸要產出幾個版型，0＝採用最相近模板的所有版型
  // 排版邏輯跟情境一一樣（分配表、$Product 最小面積、主次、對稱），只是沒有 Demo 圖：圖層大小、寬高比以範本為準
  async function buildNoDemo(modules, count, fileName) {
    const n = modules.length;
    const list = moduleListLines(
      modules,
      (m) =>
        count > 1
          ? `"${m.w}x${m.h}_1"～"${m.w}x${m.h}_${count}"`
          : count === 1
            ? `"${m.w}x${m.h}_1"`
            : `"${m.w}x${m.h}_1"、"${m.w}x${m.h}_2"…（照採用的模板有幾個版型）`,
      (m) => {
        const margin = safeMargin(m.w, m.h);
        return `邊距 m = ${margin} px；可用區域 = ${m.w - 2 * margin} x ${m.h - 2 * margin} px（所有圖層都要在裡面）；$Product 面積至少 ${Math.round(m.w * m.h * 0.35)} px²（畫布 35%）`;
      },
    );
    const layers = checkedLayerNames();
    return renderPromptTemplate(
      await promptTemplateText("nodemo"),
      {
        尺寸數: n,
        版型數量: count,
        每個模板版型說明:
          count > 0 ? `${count} 組 layout` : "最相近模板的所有 layout",
        模板清單: list.join("\n"),
        圖層清單: layers.join("、"),
        CTA置中組數: Math.ceil(Math.max(count, 1) * 0.7),
        版型分配: count > 0 ? layoutPlanLines(modules, count).join("\n") : "",
        JSON範例: arraySkeleton(modules[0], n).join("\n"),
        下載檔名: downloadFileName(fileName),
      },
      {
        有指定數量: count > 0,
        全部版型: count <= 0,
        多組: count > 1,
        單組: count === 1,
        有圖層: layers.length > 0,
        無圖層: layers.length === 0,
      },
    );
  }

  // 情境一、三：每組尺寸自己的模板名稱（沒填就用「寬x高」）；有錯放進 errors
  function collectModules(errors) {
    const modules = [];
    const seenNames = new Set();
    let bad = false;
    noDemoRows.forEach((row) => {
      const rw = positiveInt(row.w);
      const rh = positiveInt(row.h);
      row.w.classList.toggle("is-invalid", !rw);
      row.h.classList.toggle("is-invalid", !rh);
      if (!rw || !rh) {
        bad = true;
        return;
      }
      const moduleName = String(row.name.value || "").trim() || `${rw}x${rh}`;
      row.name.value = moduleName;
      if (seenNames.has(moduleName)) {
        row.name.classList.add("is-invalid");
        errors.push(`模板名稱「${moduleName}」重複了`);
        return;
      }
      seenNames.add(moduleName);
      modules.push({ w: rw, h: rh, name: moduleName });
    });
    if (bad) {
      errors.push("每組尺寸的寬、高都要填大於 0 的整數");
    }
    if (!modules.length && !errors.length) {
      errors.push("至少要一組尺寸");
    }
    return modules;
  }

  function checkLayerMap(errors) {
    if (!layerMapLines().length) {
      layerMap.classList.add("is-invalid");
      errors.push("請填圖層對照");
    } else if (layerMap.value.includes(LAYER_PLACEHOLDER)) {
      // 只擋還留著預設提示文字的；自己填在【】裡的內容沒關係（產生時會拿掉【】）
      layerMap.classList.add("is-invalid");
      errors.push(
        `圖層對照還有「${LAYER_PLACEHOLDER}」沒改：換成 Demo 圖裡對應的那一塊，沒有就寫「無」；用不到的圖層整行刪掉`,
      );
    }
  }

  function readDemoSize(errors) {
    const wInput = $("prompt-size-w");
    const hInput = $("prompt-size-h");
    const w = positiveInt(wInput);
    const h = positiveInt(hInput);
    wInput.classList.toggle("is-invalid", !w);
    hInput.classList.toggle("is-invalid", !h);
    if (!w || !h) {
      errors.push("Demo 圖尺寸的寬、高要填大於 0 的整數");
    }
    return { w, h };
  }

  function showOutput(text) {
    $("prompt-output").value = text;
    $("prompt-output-section").style.display = "";
    $("prompt-copy-status").textContent = "";
  }

  // ----- 圖層製作：工具分頁的版面.json → 新尺寸的版面.json -----

  const layoutLayers = $("prompt-layout-layers");
  const layoutRules = $("prompt-layout-rules");
  const LAYOUT_SIZE_IDS = [
    "prompt-layout-src-w",
    "prompt-layout-src-h",
    "prompt-layout-dst-w",
    "prompt-layout-dst-h",
  ];
  LAYOUT_SIZE_IDS.forEach((id) =>
    $(id).addEventListener("input", () => $(id).classList.remove("is-invalid")),
  );
  layoutLayers.addEventListener("input", () =>
    layoutLayers.classList.remove("is-invalid"),
  );
  layoutRules.addEventListener("input", () =>
    layoutRules.classList.remove("is-invalid"),
  );

  // 「- $Title：說明」→ { name, desc }；不是這個格式的行 name 為 null
  function parseLayoutLine(line) {
    const m = /^\s*[-－•]?\s*(.+?)\s*[：:]\s*(.*)$/.exec(line);
    return m
      ? { name: m[1], desc: m[2].trim() }
      : { name: null, desc: line.trim() };
  }

  // 帶入圖層名稱（上層在前）；已經寫過說明的同名圖層保留說明
  function fillLayoutLayers(names) {
    const kept = new Map();
    String(layoutLayers.value || "")
      .split(/\r?\n/)
      .forEach((line) => {
        const item = parseLayoutLine(line);
        if (item.name && item.desc) {
          kept.set(item.name.toLowerCase(), item.desc);
        }
      });
    layoutLayers.value = names
      .map((name) => `- ${name}：${kept.get(name.toLowerCase()) || ""}`)
      .join("\n");
    layoutLayers.classList.remove("is-invalid");
  }

  // info：{ width, height, names（上層在前）, source }（tools.js 的 getToolLayoutInfo）
  function applyLayoutInfo(info) {
    const status = $("prompt-layout-layers-status");
    if (!info) {
      status.textContent =
        "目前沒有開啟的 PSD（先到「工具」分頁上傳圖檔，或在 Photoshop 開一份 PSD）";
      return;
    }
    $("prompt-layout-src-w").value = String(info.width);
    $("prompt-layout-src-h").value = String(info.height);
    fillLayoutLayers(info.names);
    status.textContent = `已帶入 ${info.source}：${info.width}×${info.height} px、${info.names.length} 個圖層`;
  }

  $("btn-layout-fill-layers").addEventListener("click", () => {
    const info =
      typeof window.getToolLayoutInfo === "function"
        ? window.getToolLayoutInfo()
        : null;
    applyLayoutInfo(info);
  });

  // 工具分頁「新增Prompt模板」：切到 Prompt模板、選「圖層製作」、帶入 PSD 尺寸和圖層
  window.openPromptLayout = (info) => {
    if (typeof window.showMainTab === "function") {
      window.showMainTab("prompt");
    }
    selectPlan("layout");
    $("prompt-output-section").style.display = "none";
    if (info) {
      applyLayoutInfo(info);
    }
  };

  // 有錯放進 errors；沒錯回傳 prompt（Promise）
  function buildLayout(errors) {
    const size = {};
    const names = {
      "prompt-layout-src-w": "原圖寬",
      "prompt-layout-src-h": "原圖高",
      "prompt-layout-dst-w": "新圖寬",
      "prompt-layout-dst-h": "新圖高",
    };
    let badSize = false;
    LAYOUT_SIZE_IDS.forEach((id) => {
      const n = positiveInt($(id));
      $(id).classList.toggle("is-invalid", !n);
      if (!n) {
        badSize = true;
      }
      size[names[id]] = n;
    });
    if (badSize) {
      errors.push("原圖尺寸、新圖尺寸的寬、高都要填大於 0 的整數");
    }
    const lines = String(layoutLayers.value || "")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => {
        const item = parseLayoutLine(line);
        // 沒寫說明的圖層：請 AI 看反黑圖
        return item.name
          ? `- ${item.name}：${item.desc || "（看反黑圖判斷）"}`
          : line.trim();
      });
    if (!lines.length) {
      layoutLayers.classList.add("is-invalid");
      errors.push(
        "請填圖層說明（按「帶入目前 PSD 圖層」可以自動帶入圖層名稱）",
      );
    }
    const rules = String(layoutRules.value || "").trim();
    if (!rules) {
      layoutRules.classList.add("is-invalid");
      errors.push("請填版面規則");
    }
    if (errors.length) {
      return null;
    }
    return promptTemplateText("layout").then((text) =>
      renderPromptTemplate(
        text,
        {
          原寬: size.原圖寬,
          原高: size.原圖高,
          新寬: size.新圖寬,
          新高: size.新圖高,
          圖層說明: lines.join("\n"),
          版面規則: rules,
        },
        {},
      ),
    );
  }

  const modulesFileName = (modules) =>
    modules.length === 1 ? modules[0].name : `新尺寸模板_${modules.length}組`;

  async function generate() {
    setError("");
    root
      .querySelectorAll(".is-invalid")
      .forEach((node) => node.classList.remove("is-invalid"));
    const key = currentPlan().key;
    const errors = [];

    if (key === "layout") {
      const text = buildLayout(errors);
      if (errors.length) {
        setError(errors.join("\n"));
        return;
      }
      showOutput(await text);
      return;
    }

    if (key === "nodemo") {
      const modules = collectModules(errors);
      if (errors.length) {
        setError(errors.join("\n"));
        return;
      }
      showOutput(
        await buildNoDemo(modules, readCount(), modulesFileName(modules)),
      );
      return;
    }

    if (key === "extend") {
      // 情境一：Demo 圖尺寸 ＋ 好幾組新尺寸（各自的模板名稱），每組 N 個 layout
      const demo = readDemoSize(errors);
      const modules = collectModules(errors);
      const count = readCount();
      if (count < 1) {
        countInput.classList.add("is-invalid");
        errors.push("layout 至少 1 組");
      }
      checkLayerMap(errors);
      if (errors.length) {
        setError(errors.join("\n"));
        return;
      }
      showOutput(
        await buildExtend(demo, modules, count, modulesFileName(modules)),
      );
      return;
    }

    // 情境二：1:1 還原
    const nameInput = $("prompt-module-name");
    const name = String(nameInput.value || "").trim();
    if (!name) {
      nameInput.classList.add("is-invalid");
      errors.push("請填模板名稱");
    }
    const demo = readDemoSize(errors);
    checkLayerMap(errors);
    if (errors.length) {
      setError(errors.join("\n"));
      return;
    }
    showOutput(await buildSame(name, demo.w, demo.h));
  }

  const root = $("main-view-prompt");
  $("btn-generate-prompt").addEventListener("click", () => {
    generate().catch((error) =>
      setError(`產生失敗：${error.message || error}`),
    );
  });

  // ----- 編輯Prompt模板：選情境 → 編輯公版文字 → 儲存（存到存取資料夾的 prompt_templates.json） -----

  (function setupTemplateEditor() {
    const dialog = $("prompt-template-dialog");
    const picker = $("prompt-template-plan");
    const text = $("prompt-template-text");
    const status = $("prompt-template-status");
    if (!dialog || !picker || !text) {
      return;
    }
    const pickerMenu = picker.querySelector("sp-menu");
    PROMPT_TEMPLATE_KEYS.forEach((item) => {
      const option = document.createElement("sp-menu-item");
      option.textContent = item.label;
      option.setAttribute("value", item.key);
      pickerMenu.appendChild(option);
    });

    let drafts = {}; // 這次跳窗裡各情境改到一半的文字（切換情境不會不見）
    let shownKey = null;

    function selectedKey() {
      const i =
        typeof picker.selectedIndex === "number" && picker.selectedIndex >= 0
          ? picker.selectedIndex
          : 0;
      return (PROMPT_TEMPLATE_KEYS[i] || PROMPT_TEMPLATE_KEYS[0]).key;
    }

    function selectKey(key) {
      const index = Math.max(
        0,
        PROMPT_TEMPLATE_KEYS.findIndex((item) => item.key === key),
      );
      pickerMenu.querySelectorAll("sp-menu-item").forEach((item, i) => {
        if (i === index) {
          item.setAttribute("selected", "");
        } else {
          item.removeAttribute("selected");
        }
      });
      picker.selectedIndex = index;
      setTimeout(() => {
        if (picker.selectedIndex !== index) {
          picker.selectedIndex = index;
        }
      }, 0);
    }

    async function showKey(key) {
      if (shownKey) {
        drafts[shownKey] = text.value;
      }
      shownKey = key;
      text.value = key in drafts ? drafts[key] : await promptTemplateText(key);
      $("prompt-template-vars").textContent =
        `可以用的變數：${PROMPT_TEMPLATE_VARS[key].join("、")}　｜　` +
        (key === "nodemo"
          ? "[有指定數量]／[全部版型]：版型數量 > 0／= 0 才出現；[多組]／[單組]：版型數量 > 1／= 1 才出現；[有圖層]／[無圖層]：有勾／沒勾圖層才出現"
          : key === "extend"
            ? "[多組] 開頭的行：layout > 1 組才出現；[單組] 開頭的行：只有 1 組才出現"
            : "這個情境沒有條件行");
    }

    picker.addEventListener("change", () => {
      status.textContent = "";
      showKey(selectedKey());
    });

    $("btn-edit-prompt-template").addEventListener("click", async () => {
      drafts = {};
      shownKey = null;
      status.textContent = "";
      await loadPromptTemplates(true); // 別人可能改過，每次打開重新讀
      const key = currentPlan().key;
      selectKey(key);
      await showKey(key);
      openDialogCount += 1;
      try {
        await (dialog.uxpShowModal
          ? dialog.uxpShowModal({
              title: "編輯Prompt模板",
              resize: "none",
              size: { width: 720, height: 640 },
            })
          : dialog.showModal());
      } catch (_error) {
        // 關閉時的 reject 略過
      } finally {
        releaseDialog();
      }
    });

    $("btn-prompt-template-reset").addEventListener("click", () => {
      // 只換掉文字框，按「儲存」才會真的存
      text.value = DEFAULT_PROMPT_TEMPLATES[shownKey] || "";
      status.style.color = "#ffd27f";
      status.textContent = "已換回預設文字，按「儲存」後生效";
    });

    $("btn-prompt-template-save").addEventListener("click", async () => {
      drafts[shownKey] = text.value;
      const custom = await loadPromptTemplates(false);
      const all = {};
      PROMPT_TEMPLATE_KEYS.forEach(({ key }) => {
        all[key] =
          key in drafts
            ? drafts[key]
            : custom[key] || DEFAULT_PROMPT_TEMPLATES[key];
      });
      try {
        await savePromptTemplates(all);
        status.style.color = "#6fdc8c";
        status.textContent = `✓ 已儲存（${PROMPT_TEMPLATE_FILE_NAME}），下次按「產生prompt指令」就會用新的模板`;
      } catch (error) {
        status.style.color = "#ff8080";
        status.textContent = `儲存失敗：${error.message || error}`;
      }
    });
  })();

  // ----- 複製 -----

  async function copyText(text) {
    const clip = navigator.clipboard;
    if (clip && typeof clip.setContent === "function") {
      await clip.setContent({ "text/plain": text });
      return;
    }
    if (clip && typeof clip.writeText === "function") {
      await clip.writeText(text);
      return;
    }
    throw new Error("這個版本的 Photoshop 不支援複製到剪貼簿");
  }

  $("btn-copy-prompt").addEventListener("click", async () => {
    const output = $("prompt-output");
    const status = $("prompt-copy-status");
    try {
      await copyText(output.value);
      status.textContent = "✓ 已複製，貼到 AI 對話框即可";
      status.style.color = "#6fdc8c";
    } catch (error) {
      // 複製失敗：全選文字，讓使用者自己按 ⌘C／Ctrl+C
      try {
        output.focus();
        output.select();
      } catch (_error) {
        // 選不到就算了
      }
      status.textContent = `無法自動複製（${error.message || error}），已全選，請按 ⌘C／Ctrl+C`;
      status.style.color = "#ff8080";
    }
  });

  applyPlanFields();
})();
