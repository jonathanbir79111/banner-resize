// ---------- 最上方導覽：Resize面板／Prompt模板／工具 ----------
//
// Prompt 分頁：把「Banner Resize下Prompt公版.docx」做成填單，選方案、填資料後產生可複製的 prompt。
//   情境一 延伸Demo圖尺寸、情境二 1:1還原Demo圖、情境三 無Demo延伸尺寸（下拉順序＝PLANS 順序，邏輯看 key）

(function setupMainNav() {
  const views = {
    resize: document.getElementById("main-view-resize"),
    prompt: document.getElementById("main-view-prompt"),
    tools: document.getElementById("main-view-tools"),
  };
  const buttons = document.querySelectorAll("[data-main-tab]");
  function show(key) {
    Object.keys(views).forEach((name) => {
      if (views[name]) {
        views[name].style.display = name === key ? "" : "none";
      }
    });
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
  show("resize");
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
  ];
  const MAX_VARIANTS = 20;

  const LAYER_PLACEHOLDER = "【描述，或寫「無」】";
  // 情境一、二「請勾選會出現的圖層」：順序＝勾選框順序＝圖層對照的行順序
  //   check：勾選框旁的說明；line：圖層對照那一行的開頭；on：預設勾選
  const LAYER_OPTIONS = [
    { name: "$BG", check: "背景", line: "背景", on: true },
    { name: "$Logo", check: "", line: "Logo", on: true },
    { name: "$KV", check: "", line: "主視覺", on: true },
    { name: "$Headline", check: "主標題", line: "主標", on: true },
    { name: "$Subhead", check: "副標題", line: "副標" },
    { name: "$CTA", check: "", line: "按鈕", on: true },
    { name: "$Badge", check: "標籤/折扣", line: "標籤／折扣標" },
    { name: "$Price", check: "售價", line: "售價" },
    { name: "$PriceOld", check: "原價", line: "原價" },
    { name: "$QR", check: "QR Code", line: "QR Code" },
    { name: "$URL", check: "網址", line: "網址" },
    { name: "$Prod", check: "商品去背圖", line: "商品去背圖" },
  ];
  const defaultLayerLine = (option) => `${option.line}：${option.name} => ${LAYER_PLACEHOLDER}`;
  // 一行屬於哪個圖層（看「$名稱 =>」，大小寫不分）；不是勾選清單裡的回傳 null
  function layerOfLine(line) {
    const m = /(\$[A-Za-z0-9_]+)\s*=>/.exec(line);
    if (!m) {
      return null;
    }
    return LAYER_OPTIONS.find((option) => option.name.toLowerCase() === m[1].toLowerCase()) || null;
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
    text.textContent = option.check ? `${option.name}(${option.check})` : option.name;
    label.appendChild(text);
    $("prompt-layer-checks").appendChild(label);
    layerChecks.set(option.name, box);
  });

  function syncLayerMapFromChecks() {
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
    const lines = LAYER_OPTIONS.filter((option) => layerChecks.get(option.name).checked).map(
      (option) => existing.get(option.name) || defaultLayerLine(option),
    );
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

  // ----- 版型／layout 數量：情境一每組尺寸要幾組 layout（至少 1）；情境三 0＝採用最相近模組的所有排法 -----

  const countInput = $("prompt-variant-count");

  function minCount() {
    return currentPlan().key === "extend" ? 1 : 0;
  }

  function readCount() {
    const n = parseInt(countInput.value, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, minCount()), MAX_VARIANTS) : minCount();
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

  // ----- 情境一、三：尺寸數量 → 每組模組名稱＋寬高 -----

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
  // 每列：模組名稱（預設「寬x高」，改了寬高會跟著變，自己改過名稱就不動）＋寬＋高
  function renderNoDemoRows(values) {
    const kept =
      values ||
      noDemoRows.map((row) => ({ w: row.w.value, h: row.h.value, name: row.name.value, custom: row.custom }));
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
        entry.custom = name.value.trim() !== "" && name.value.trim() !== defaultModuleName(w, h);
      });
      const syncName = () => {
        if (!entry.custom) {
          name.value = defaultModuleName(w, h);
        }
      };
      w.addEventListener("input", syncName);
      h.addEventListener("input", syncName);
      row.appendChild(textSpan("模組名稱"));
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
    sizeCountInput.value = String(Math.min(Math.max(readSizeCount() + delta, 1), MAX_VARIANTS));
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
  $("prompt-size-count-down").addEventListener("click", () => stepSizeCount(-1));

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
    const multi = key !== "same"; // 情境一、三：好幾組尺寸，每組自己的模組名稱
    // 模組名稱：情境一、三填在每組尺寸前面，上面這個欄位只有情境二用
    $("prompt-name-label").parentNode.style.display = multi ? "none" : "";
    $("prompt-demo-size-field").style.display = key === "nodemo" ? "none" : "";
    $("prompt-size-count-field").style.display = multi ? "" : "none";
    $("prompt-size-list-field").style.display = multi ? "" : "none";
    $("prompt-size-title").textContent = key === "extend" ? "要產出的尺寸" : "需要的尺寸";
    if (multi && !noDemoRows.length) {
      renderNoDemoRows();
    }
    $("prompt-extend-fields").style.display = multi ? "" : "none";
    $("prompt-count-title").textContent =
      key === "nodemo"
        ? "要產出的版型數量（0 = 採用最相近模組的所有排法）"
        : "每組尺寸要產出幾組 layout（同一個尺寸、不同排法）";
    $("prompt-count-prefix").style.display = key === "extend" ? "" : "none";
    $("prompt-count-suffix").style.display = key === "extend" ? "" : "none";
    countInput.value = String(readCount()); // 情境一最少 1
    // 方案三沒有 Demo 圖，不用圖層對照
    $("prompt-layer-fields").style.display = key === "nodemo" ? "none" : "";
    $("prompt-attach-hint").textContent =
      key === "nodemo"
        ? "送出時附上 template_reference.json"
        : key === "extend"
          ? "送出時附上 Demo 圖（png／jpg）＋ template_reference.json（只含固定模組）"
          : "送出時附上 Demo 圖（png／jpg）";
    $("download-reference-box").style.display = key === "same" ? "none" : "";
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
          ? `✓ 已下載 ${result.file.name}（只含固定模組）`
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

  const IMPORT_FIT_NOTE =
    '不要寫 "fit"（外掛匯入時依圖層名稱自動決定：$Prod、$Model、$Thumb 裁切填滿，其他等比放入，都不會變形）。';

  function layerRules() {
    return [
      "## 四、每個圖層的寫法（像素、整數，相對於該版型的畫布）",
      '- $BG 固定為：{ "x": 0, "y": 0, "width": 該版型的畫布寬 }',
      '- 其他圖層：{ "x": 整數, "y": 整數, "width": 整數, "height": 整數 }',
      `- ${IMPORT_FIT_NOTE}`,
      '- 圖中沒有的圖層（寫「無」的）仍要輸出：放一個合理的位置大小，並加上 "hidden": true。',
      "- 每個版型都要列出所有圖層（包含隱藏的）。",
    ];
  }

  function measureRules(title) {
    return [
      title,
      "1. 量出每個圖層在 Demo 圖中「實際看得到的內容」的最小外框，單位 px，左上角為 (0,0)，數字取整數。",
      "2. 外框要包含整個元素（例如標章外圈、文字最上緣和最下緣），寧可多 1 px，不要切到。",
      "3. 一組多行的文字，如果我說「等於一張圖」，就量整組的外框，當成一個圖層。",
      "4. 圖層外框可以互相重疊，照實際位置量，不要為了避開而移動。",
    ];
  }

  function jsonSkeleton(sizeW, sizeH, variantName, variantW, variantH, bgW) {
    return [
      "{",
      '  "name": "模組名稱",',
      '  "values": {',
      `    "width": ${sizeW},`,
      `    "height": ${sizeH},`,
      '    "variants": [',
      "      {",
      `        "outputDocument": "${variantName}",`,
      `        "width": ${variantW},`,
      `        "height": ${variantH},`,
      '        "elements": {',
      `          "$BG": { "x": 0, "y": 0, "width": ${bgW} },`,
      '          "$圖層名稱": { "x": 0, "y": 0, "width": 0, "height": 0 }',
      "        }",
      "      }",
      "    ]",
      "  }",
      "}",
    ];
  }

  // 好幾個模組放同一個 JSON：最外層陣列，示範第一個模組（values 的寬高＝該模組尺寸）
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
      ...(n > 1 ? ["  , { 下一個模組，格式同上 }"] : []),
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

  // 要新建的模組清單；versions(m)：該模組的版型名稱說明；extra(m)：每個模組另外要寫的（邊距、倍率）
  function moduleListLines(modules, versions, extra) {
    return modules.map(
      (m, i) =>
        `  ${i + 1}. 模組名稱（name）："${m.name}"；尺寸 寬 ${m.w} px、高 ${m.h} px；版型 ${versions(m)}${extra ? `；${extra(m)}` : ""}`,
    );
  }

  // 每行一個；使用者填在【】裡的內容，產生時拿掉【】
  function layerMapLines() {
    return String(layerMap.value || "")
      .split(/\r?\n/)
      .map((line) => line.replace(/[【】]/g, "").trimEnd())
      .filter((line) => line.trim());
  }

  function buildSame(name, w, h) {
    return [
      "我有一個 Banner Resize 外掛，需要你依照附件的 Demo 圖產生一段「模組 JSON」，我會直接匯入外掛。",
      "只要把 Demo 圖原本的排版量出來，不用延伸其他版型。",
      "",
      "## 一、基本資料",
      `- 模組名稱（name）：${name}`,
      `- Demo 圖尺寸：寬 ${w} px、高 ${h} px`,
      `- 版型：只要 1 個，outputDocument："${w}x${h}_1"（格式一律是「寬x高_編號」，x 是小寫英文字母）`,
      "",
      "## 二、圖層對照（名稱大小寫要完全一樣）",
      ...layerMapLines(),
      "",
      ...measureRules("## 三、量測規則"),
      "",
      ...layerRules(),
      "",
      "## 五、輸出格式",
      "1. 先列一張表：每個圖層的 x, y, 寬, 高（px），以及它在圖中是哪一塊。",
      "2. 再輸出「一個」JSON 程式碼區塊（純 JSON，不要註解、不要省略）：",
      ...jsonSkeleton(
        "Demo 寬",
        "Demo 高",
        "寬x高_1",
        "Demo 寬",
        "Demo 高",
        "Demo 寬",
      ),
    ].join("\n");
  }

  // demo：Demo 圖尺寸 {w, h}；modules：要新建的模組 [{ name, w, h }]；count：每個模組要幾組 layout（同尺寸、不同排法）
  function buildExtend(demo, modules, count) {
    const n = modules.length;
    const versions = (m) =>
      count > 1 ? `"${m.w}x${m.h}_1"～"${m.w}x${m.h}_${count}"` : `"${m.w}x${m.h}_1"`;
    return [
      "我有一個 Banner Resize 外掛，需要你產生「模組 JSON」，我會直接匯入外掛。",
      `要把附件 Demo 圖的同一組圖層，重新排進下面 ${n} 個新尺寸，每個尺寸做出 ${count} 組不同的 layout。`,
      "附件有兩個，用途不同：",
      "- Demo 圖：圖層大小和位置的基準。請仔細看每個圖層的細節（形狀、內容、視覺重量、跟哪些圖層是一組），用來判斷在新尺寸裡怎麼放最好。",
      "- template_reference.json：我們人工排好的固定模組版面，當排版結構的範本（哪個圖層放在哪一區）。",
      `請把這 ${n} 個模組全部放在同一個 JSON 裡（我 import 這個 JSON 之後，面板中就會直接多出這 ${n} 個新的尺寸模組，名稱照我給的）。`,
      "",
      "## 一、基本資料",
      `- Demo 圖尺寸：寬 ${demo.w} px、高 ${demo.h} px（Demo 原版不用輸出）`,
      `- 要新建的模組（共 ${n} 個，順序照下面），每個模組剛好 ${count} 組 layout（邊距 m、可用區域、$KV 最小面積、固定大小類倍率見第六、七節，已經算好，直接用）：`,
      ...moduleListLines(modules, versions, (m) => {
        const margin = safeMargin(m.w, m.h);
        return `邊距 m = ${margin} px；可用區域 = ${m.w - 2 * margin} x ${m.h - 2 * margin} px（所有圖層都要在裡面）；$KV 面積至少 ${Math.round(m.w * m.h * 0.35)} px²（畫布 35%）；固定大小類倍率 = ${fixedScale(m, demo)}`;
      }),
      '- 模組名稱（"name"）完全照上面的字串，不要改、不要加字。',
      "- 版型名稱（outputDocument）：一律「寬x高_編號」（用該模組的尺寸，不是模組名稱），每個模組各自從 _1 依序編號（x 是小寫英文字母），不要在前面加底線、不要把編號放前面。",
      '- 每個模組的 "values" 寫該模組的 "width"、"height"；每個版型也都要寫自己的 "width"、"height"（該版型的畫布尺寸）。',
      "- 如果有兩個模組尺寸一樣，兩個都要輸出，但版型排法要不一樣。",
      ...(count > 1
        ? [
            `- 每個模組一定要剛好 ${count} 組 layout，不能少：用第七節的主體骨架加上物件的排列組合變出來；任兩組不能完全一樣（見第七節第 6 條）。`,
          ]
        : []),
      "",
      "## 二、圖層對照（名稱大小寫要完全一樣）",
      ...layerMapLines(),
      "",
      ...measureRules("## 三、量測規則（只用在 Demo 圖）"),
      "",
      ...layerRules(),
      "",
      "## 五、排版流程（每個新尺寸都照這個順序做）",
      "1. 分析 Demo 圖：",
      "   - 量出每個圖層的 x, y, 寬, 高，算出寬高比。",
      "   - 看每個圖層的細節：是橫長、方形還是直長；是文字、圖片還是按鈕；視覺重量多重；邊緣能不能貼齊畫布。",
      "   - 記下 Demo 裡圖層之間的關係：哪些圖層是一組（例如 $Logo 在 $Headline 正上方、$CTA 在 $URL 上方）、閱讀順序、對齊方式。新尺寸要盡量保留這些關係。",
      "2. 找範本：在 template_reference.json 裡，找寬高比跟新尺寸最相近的版型（比例差 = |ln(新寬高比 ÷ 版型寬高比)|，越小越相近），列出前 3 名和比例差。",
      `3. 決定結構：每組的大結構照第七節的主體骨架（直式是標準版＋變化）；範本用來參考同比例尺寸裡圖層的相對位置和間距。範本只參考位置結構（哪個圖層在哪一區）：範本裡的 x、y、width、height 數字一律不要照抄，圖層大小照第六節重新算（特別是 $KV，範本的 $KV 常常比這次要的小很多）。`,
      "4. 圖層對應：範本有、Demo 沒有的圖層不要放；Demo 有、範本沒有的圖層，依它在 Demo 裡的關係（跟誰是一組）放進範本的空白區域。",
      "5. 依圖層特性調整到最好看：根據第 1 步分析的細節微調。例如橫長的圖層放在橫向的空間、直長的 $KV 放側邊；Demo 裡是一組的圖層放在一起；整體左右、上下視覺平衡（見第七節的對稱感），由上往下讀起來順，$CTA 一定在 $Headline 下面。",
      "6. 優先順序（衝突時）：第六節、第七節的硬規則（不出界、不重疊、大小倍率、主次）＞ Demo 圖的圖層大小和相對關係 ＞ 範本結構 ＞ 業界常見排法。",
      "",
      "## 六、圖層主次與大小（最重要，每一組 layout 都要遵守）",
      "1. 主次順序：$KV ＞ $Headline ＞ 其他所有圖層。面積一定要 $KV 最大、$Headline 第二，其他圖層都比 $Headline 小。",
      "2. 主角 $KV：全場最大，面積佔畫布的 35%～60%（第一節每個模組已經算好最小面積，width × height 要大於等於它）。先決定 $KV 的大小和位置，再把其他圖層放進剩下的空間；其他圖層放不下時縮小其他圖層或換排法，不要縮小 $KV。",
      "   - 超扁尺寸（寬 ÷ 高 ≥ 4，例如 300x60、728x90）：35% 做不到時，$KV 高度 = 可用區域的高（畫布高 − 2m），寬度照比例；絕對不能比可用區域高（300x60 的 $KV 高度最多 44px）。",
      "   - 直式和近方形尺寸（寬 ÷ 高 ≤ 1.2，例如 300x710、320x480、640x720、336x280）：$KV 的高度至少要佔畫布高的 1/3（height ≥ 畫布高 ÷ 3），寬度不超過可用區域的寬。為了做到這點，$KV 可以改變寬高比（變高、變窄），不用跟原本一樣；這是唯一可以改寬高比的情況。不要讓 $KV 維持原本扁扁的比例、上下留一大片空白。",
      "3. 次要 $Headline、$Subhead：比 $KV 小、比固定大小類大，寬度不超過 $KV。",
      "4. 固定大小類 $Logo、$CTA、$URL、$Badge、$QR、$Price、$PriceOld：寬、高 = Demo 圖量到的大小 × 第一節每個模組寫的「固定大小類倍率」（誤差 5% 以內）。",
      "   - 倍率的算法：面積倍率 a = √(新寬 × 新高 ÷ (Demo 寬 × Demo 高))；a ≤ 1（比 Demo 小）時倍率 = a，跟著縮小；a > 1（比 Demo 大）時倍率 = √a，大尺寸要放大一些、但不會跟著畫布放大那麼多。",
      "   - 例（Demo 485x404）：2560x960 → 1.88、1920x1080 → 1.80、1440x405 → 1.31、840x315 → 1.08、336x280 → 0.69、302x60 → 0.30。大尺寸的 $Logo、$CTA、$URL 不要維持 Demo 原大小，會小到看不清楚。",
      "   - 算出來超過下一條的寬度上限，或高度放不進「畫布高 − 2m」時，以上限為準等比縮小。",
      "5. 寬度上限（跟上一條一起算，取比較小的）：$Logo 寬 ≤ 畫布寬 20%；$CTA 寬 ≤ 畫布寬 30%；$Headline 寬 ≤ 畫布寬 70%，也不超過 $KV 的寬。$Logo 是品牌識別、不是主角，寧可小一點。",
      "   - 參考（人工修正過的 336x280）：$Logo 約 65x10（畫布寬 19%）、$Headline 約 216x20（64%）、$CTA 約 95x21（28%）、$KV 315x134。小尺寸要照這種比例，不要讓 $Logo、$Headline、$CTA 太大。",
      "6. 每個圖層的寬高比要跟 Demo 圖量到的一樣（誤差 2% 以內），只能等比放大縮小。唯一例外：直式尺寸的 $KV（見第 2 條）。",
      "",
      "## 七、排版規則（每個模組的每一組 layout）",
      "1. 業界常見的固定位置：",
      "   - $Logo 只能放在四個角落之一（通常左上或右上），不要放在畫面中間、也不要夾在其他圖層中間。",
      "   - $URL 只能放在左下角或右下角，而且小。",
      "   - $CTA 一定在畫布下半部（y ≥ 畫布高 × 50%），而且在 $Headline、$Subhead 的下方；絕對不能放在 $KV、$Headline、$Subhead 的上面。左右分欄時，$CTA 放在文字那一欄的最下方。",
      "   - $Headline、$Subhead 可以在 $KV 上面，也可以在 $KV 下面（例如由上到下 $KV → $Headline → $CTA 也是好的排法），不用一定放在 $KV 上面。",
      "   - $CTA 不能孤立：一定要緊鄰主體（$KV、$Headline 或 $Subhead 其中一個），跟最近的那一個之間的距離不超過 3m，不要一個人掉在大片空白裡。",
      "   - 同一條水平線上最多 3 個元素，不要把所有圖層排成一整列。",
      "2. 對稱感（最重要的排版原則）：",
      "   - 對稱的做法：水平置中；同一高度左右各放一個（例如左邊 $CTA、右邊 $URL）；$Logo 和 $URL 放同一側（右上＋右下、左上＋左下）；或放對角（右上＋左下、左上＋右下）。",
      "   - $KV 大部分都要水平置中。只有另一側有別的圖層跟它平衡時（例如 $KV 在左、文字欄在右），才能把 $KV 放左邊或右邊。",
      ...(count > 1
        ? [
            `   - $CTA 大約 70% 水平置中、30% 靠左或靠右：第 1～${Math.ceil(count * 0.7)} 組的 $CTA 水平置中；後面的組才可以靠左或靠右，而且同一高度的另一側要有對稱的圖層（例如左邊 $CTA、右邊 $URL）。其他圖層也照這個原則，前面的組先置中，排不出變化才開始偏左偏右。`,
          ]
        : ["   - $CTA 水平置中；只有同一高度的另一側有對稱的圖層（例如左邊 $CTA、右邊 $URL）時，才可以靠左或靠右。"]),
      "3. 直式和近方形（寬 ÷ 高 ≤ 1.2，例如 300x710、320x480、336x280、640x720）：",
      "   - 每個模組的第 1 組一定是「標準版」，同時符合：(a) $KV、$Headline、$CTA 都水平置中；(b) $Logo 在右上角、$URL 在右下角，上下同一側對稱；(c) $KV 高度至少佔畫布高的 1/3，讓產品圖被注意到；(d) $Headline 在上方、$CTA 在下方，由上往下讀不突兀（由上到下：$Logo → $Headline → $KV → $CTA → $URL）。",
      ...(count > 1
        ? ["   - 其他組在標準版的基礎上變化，例如：$Logo 右上＋$URL 左下（對角對稱）；$Logo 左上＋$URL 左下；由上到下 $KV → $Headline → $CTA；底部左邊 $CTA、右邊 $URL。"]
        : []),
      "4. 橫幅（寬 ÷ 高 ≥ 2，例如 970x250、1440x405、840x315、2560x960、300x60）有 3 種主體骨架：",
      "   - 骨架 A「左圖右字」：$KV 在左；右邊一欄放 $Headline、$CTA，$Logo、$URL 放右邊欄的上下角落。",
      "   - 骨架 B「右圖左字」：$KV 在右；左邊一欄放 $Headline、$CTA，$Logo、$URL 放左邊欄的上下角落。",
      "   - 骨架 C「$KV 置中」：$KV 在中間；左邊 $Headline，下面接 $CTA；右邊上方角落放 $Logo、下方角落放 $URL（左右兩側也可以互換）。",
      "5. 寬幅（寬 ÷ 高 約 1.2～2，例如 1920x1080、1708x960）有 3 種主體骨架：骨架 A「左圖右字」、骨架 B「右圖左字」（同上）、骨架 C「上下分層」：$KV 水平置中，$Headline 在 $KV 上方或下方，$CTA 在 $Headline 下方。",
      ...(count > 1
        ? [
            `6. 一定要剛好產出 ${count} 組（每個模組都是）：先用上面的骨架（直式是標準版＋變化）分配，每個骨架裡再用物件的排列組合變出不同的組，例如 $Logo 換角落、$URL 換邊、$Headline 和 $CTA 上下或左右互換位置、$Headline 放 $KV 上面或下面，湊滿 ${count} 組。`,
            "   - 組數有 3 組以上時，3 種骨架都要用到，而且平均分配；任兩組不能完全一樣，至少要有 2 個圖層換到不同的區域（左／中／右、上／中／下）。只移動幾十 px 不算不同。",
            "   - 每組寫一個名稱，格式「骨架＋變化」，例如「C：$KV 置中，$Logo 右上、$URL 右下」。",
          ]
        : []),
      "7. 範本裡沒有比例相近的版型（比例差都大於 0.3）時，也照上面的骨架排，不用參考範本。",
      `${count > 1 ? 8 : 7}. 安全邊距（業界做法：重要內容放在安全區內，不貼邊）：所有圖層（$BG 除外，包含 $KV）離畫布四邊至少 m（第一節每個模組寫的邊距）：x ≥ m、y ≥ m、x + width ≤ 畫布寬 − m、y + height ≤ 畫布高 − m。不能超出畫布，也不能貼邊；$KV 放不下就等比縮小。`,
      `${count > 1 ? 9 : 8}. 圖層之間完全不能重疊（$BG 除外），而且每兩個圖層之間至少留 m 的間距：$Headline、$CTA、$Logo、$URL 都不能蓋在 $KV 上，其他圖層也不能互相蓋。兩個框 A、B 不重疊的條件是下面四個至少一個成立：A.x + A.width + m ≤ B.x、B.x + B.width + m ≤ A.x、A.y + A.height + m ≤ B.y、B.y + B.height + m ≤ A.y。放不下時先換排法，再把次要圖層等比縮小，絕對不要用重疊解決。`,
      "",
      "## 八、輸出格式",
      "1. 先列一張表：Demo 圖量到的每個圖層 x, y, 寬, 高（px）、寬高比，以及它的特性（形狀、內容、跟誰是一組）。",
      "2. 每個模組先寫：最相近的 3 個範本版型和比例差，以及每組 layout 採用哪一個。",
      "3. 每個模組列一張表：每組 layout、每個圖層的 x, y, 寬, 高（px）、右邊 x + width、下邊 y + height、倍率（跟 Demo 圖比）、面積佔畫布幾 %。",
      "4. 每組 layout 寫結構名稱，用一句話說明排法，以及依 Demo 圖層特性做了什麼調整。",
      "5. 輸出 JSON 前先逐組自我檢查（用上面表格的數字實際算，不要用看的），不符合的先修正：固定大小類倍率是不是第一節寫的值、每個圖層是不是都在可用區域裡（離四邊至少 m）、$KV 的 width × height 有沒有大於等於第一節的最小面積、每個模組是不是剛好有要求的組數、3 種骨架有沒有平均用到、任兩組有沒有至少 2 個圖層換了區域、直式和近方形的第 1 組是不是標準版、每兩個圖層（特別是 $CTA 和 $KV、$Headline 和 $KV）照第七節的四個不重疊條件算是不是都沒重疊、$Logo、$CTA、$Headline 有沒有超過寬度上限、$KV 是不是面積最大、$Headline 是不是第二、同一條水平線有沒有超過 3 個元素、$Logo 是不是在角落、$URL 是不是在左下或右下角、$CTA 是不是在下半部、在 $Headline 下方、緊鄰主體不孤立、置中和靠邊的比例是不是約 7:3（靠邊時另一側有沒有對稱的圖層）、$KV 不置中時另一側有沒有平衡的圖層、直式和近方形尺寸（寬 ÷ 高 ≤ 1.2）的 $KV 高度有沒有至少佔畫布高的 1/3。",
      `6. 再輸出「一個」JSON 程式碼區塊（純 JSON，不要註解、不要省略、不要用「…」）：最外層是陣列，${n} 個模組各一個物件，順序照上面：`,
      ...arraySkeleton(modules[0], n),
    ].join("\n");
  }

  // modules：[{ name, w, h }]；count：每個尺寸要產出幾個版型，0＝採用最相近模組的所有版型
  function buildNoDemo(modules, count) {
    const n = modules.length;
    const first = modules[0];
    const layoutText = count > 0 ? `${count} 個 layout` : "最相近模組的所有 layout";
    return [
      "我有一個 Banner Resize 外掛。附件 template_reference.json 是我現有的所有 Resize 樣板（每個模組有好幾種版型排法，位置都是 px，相對於各版型畫布）。",
      `這次沒有 Demo 圖，目前有 ${n} 個新尺寸模組需要新建，每個模組要 ${layoutText}。`,
      `請幫我分別產出這 ${n} 個模組的 layout JSON，全部放在同一個 JSON 裡（我 import 這個 JSON 之後，面板中就會直接多出這 ${n} 個新的尺寸模組，名稱照我給的）。`,
      "",
      "## 一、基本資料",
      `- 要新建的模組（共 ${n} 個，順序照下面）：`,
      ...moduleListLines(
        modules,
        (m) =>
          count > 0
            ? `"${m.w}x${m.h}_1"～"${m.w}x${m.h}_${count}"`
            : `"${m.w}x${m.h}_1"、"${m.w}x${m.h}_2"…`,
        (m) => `邊距 m = ${safeMargin(m.w, m.h)} px`,
      ),
      '- 模組名稱（"name"）完全照上面的字串，不要改、不要加字。',
      "- 版型名稱（outputDocument）：一律「寬x高_編號」（用該模組的尺寸，不是模組名稱），每個模組各自從 _1 依序編號（x 是小寫英文字母），不要在前面加底線。",
      "- 如果有兩個模組尺寸一樣，兩個都要輸出，但版型排法要不一樣。",
      count > 0
        ? `- 每個尺寸要產出的版型數量：${count} 個（_1～_${count}）`
        : "- 每個尺寸要產出的版型數量：採用最相近模組的所有版型（有幾個就產幾個）",
      "",
      "## 二、找最相近的模組（每個新尺寸各自找）",
      "1. 算新尺寸的寬高比 r = 寬 ÷ 高，再算每個模組的寬高比（用模組的 width、height）。",
      "2. 比例差 = |ln(r ÷ 模組寬高比)|，越小越相近。要看比例，不是只看寬或高相近。",
      "3. 先列出最相近的 3 個模組和它們的比例差。",
      "4. 採用比例差最小的那 1 個模組；如果第 1、2 名的比例差相差不到 0.05，兩個模組的版型都採用。",
      ...(count > 0
        ? [
            `5. 只要 ${count} 個版型：從採用的模組裡挑排法差異最大的 ${count} 個；不夠 ${count} 個時，依序從第 2、3 相近的模組補，補到剛好 ${count} 個。`,
          ]
        : []),
      "",
      "## 三、轉換規則（採用的每個版型都要轉）",
      "設原版型畫布為 W0 × H0，新畫布為 W × H。",
      '1. 圖層名稱、"hidden" 照抄；每個新版型都列出原版型的全部圖層。',
      "2. 所有圖層（$BG 除外）寬高比不能變（唯一例外見第 5 條：直式尺寸的 $KV）：",
      "   - 倍率 s = min(W ÷ W0, H ÷ H0)，width = w0 × s、height = h0 × s",
      "   - 中心點照比例換算：cx = (x0 + w0 ÷ 2) × W ÷ W0、cy = (y0 + h0 ÷ 2) × H ÷ H0，再由中心點算回 x、y",
      "   - 安全邊距：所有圖層（$BG 除外，包含 $KV）離畫布四邊至少 m（第一節每個模組寫的邊距）：x ≥ m、y ≥ m、x + width ≤ W − m、y + height ≤ H − m；換算後不符合就往內移，還放不下就等比縮小。",
      "   - 圖層之間完全不能重疊（$BG 除外），每兩個圖層之間至少留 m：文字、$Logo、$CTA、$URL 都不能蓋在 $KV 或其他圖層上。兩個框 A、B 不重疊的條件是至少一個成立：A.x + A.width + m ≤ B.x、B.x + B.width + m ≤ A.x、A.y + A.height + m ≤ B.y、B.y + B.height + m ≤ A.y。重疊時移開或再等比縮小（最多縮到 0.85 倍），還是不行就換排法。",
      "3. 原版型沒有 height 的圖層，照它的寬度和合理比例補上 height。",
      `4. $BG 固定為 { "x": 0, "y": 0, "width": W }；所有數字取整數；${IMPORT_FIT_NOTE}`,
      "5. 直式尺寸（W ÷ H ≤ 0.8，例如 300x710、320x480、300x600）：$KV 的高度至少要佔畫布高的 1/3（height ≥ H ÷ 3），寬度不超過 W；為了做到這點，$KV 可以改變寬高比（變高、變窄），這是唯一可以改寬高比的情況。不要讓 $KV 維持扁扁的比例、上下留一大片空白；其他圖層照比例往上下移，不要重疊。",
      "",
      "## 四、輸出格式",
      "1. 每個新模組先寫：模組名稱、採用哪個現有模組、比例差多少。",
      "2. 每個新模組列一張表：新版型名稱 ← 來源版型名稱，以及每個圖層的 x, y, 寬, 高（px）。",
      "3. 輸出 JSON 前先逐個版型自我檢查（實際算數字，不要用看的），不符合的先修正：每個圖層離四邊是不是都至少 m、每兩個圖層照上面四個條件算是不是都沒重疊、直式尺寸的 $KV 高度有沒有至少佔畫布高的 1/3。",
      `4. 再輸出「一個」JSON 程式碼區塊（純 JSON，不要註解、不要省略、不要用「…」）：最外層是陣列，${n} 個模組各一個物件，順序照上面：`,
      ...arraySkeleton(first, n),
    ].join("\n");
  }

  // 三個方案都加在最後：請 AI 另外給一個可以下載的 .json 檔（不然常常只貼在對話裡，要自己複製存檔）
  function downloadInstruction(name) {
    const fileName = `${
      String(name)
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim() || "module"
    }.json`;
    return [
      "## 下載檔案",
      `最後請把上面的 JSON 存成一個可以下載的檔案「${fileName}」並提供下載連結（內容跟 JSON 程式碼區塊完全一樣，UTF-8、純 JSON）。`,
      "如果你不能建立檔案，就明確告訴我，我會自己把 JSON 程式碼區塊複製存成 .json。",
    ].join("\n");
  }

  // 情境一、三：每組尺寸自己的模組名稱（沒填就用「寬x高」）；有錯放進 errors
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
        errors.push(`模組名稱「${moduleName}」重複了`);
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

  function showOutput(text, fileName) {
    $("prompt-output").value = `${text}\n\n${downloadInstruction(fileName)}`;
    $("prompt-output-section").style.display = "";
    $("prompt-copy-status").textContent = "";
  }

  const modulesFileName = (modules) =>
    modules.length === 1 ? modules[0].name : `新尺寸模組_${modules.length}組`;

  function generate() {
    setError("");
    root
      .querySelectorAll(".is-invalid")
      .forEach((node) => node.classList.remove("is-invalid"));
    const key = currentPlan().key;
    const errors = [];

    if (key === "nodemo") {
      const modules = collectModules(errors);
      if (errors.length) {
        setError(errors.join("\n"));
        return;
      }
      showOutput(buildNoDemo(modules, readCount()), modulesFileName(modules));
      return;
    }

    if (key === "extend") {
      // 情境一：Demo 圖尺寸 ＋ 好幾組新尺寸（各自的模組名稱），每組 N 個 layout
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
      showOutput(buildExtend(demo, modules, count), modulesFileName(modules));
      return;
    }

    // 情境二：1:1 還原
    const nameInput = $("prompt-module-name");
    const name = String(nameInput.value || "").trim();
    if (!name) {
      nameInput.classList.add("is-invalid");
      errors.push("請填模組名稱");
    }
    const demo = readDemoSize(errors);
    checkLayerMap(errors);
    if (errors.length) {
      setError(errors.join("\n"));
      return;
    }
    showOutput(buildSame(name, demo.w, demo.h), name);
  }

  const root = $("main-view-prompt");
  $("btn-generate-prompt").addEventListener("click", generate);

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
