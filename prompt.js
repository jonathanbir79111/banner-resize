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
  const DEFAULT_LAYER_MAP = [
    "背景：$BG => ",
    "Logo：$Logo => ",
    "主標：$Headline => ",
    "副標：$Subhead => ",
    "主視覺：$KV => ",
    "標籤／折扣標：$Badge => ",
    "按鈕：$CTA => ",
  ]
    .map((line) => line + LAYER_PLACEHOLDER)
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

  // ----- 情境一（延伸Demo圖尺寸）：先填要產出的尺寸、按確認 → 出現「layout: N 組」 -----
  // 每組都是同一個新尺寸、不同排法，名稱「寬x高_1」～「寬x高_N」（Demo 原版不產）

  const countInput = $("prompt-variant-count");
  const sizeList = $("prompt-size-list");
  const targetW = $("prompt-target-w");
  const targetH = $("prompt-target-h");
  let targetConfirmed = false;

  function readCount() {
    const n = parseInt(countInput.value, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), MAX_VARIANTS) : 0;
  }

  function confirmedTarget() {
    const w = positiveInt(targetW);
    const h = positiveInt(targetH);
    return targetConfirmed && w && h ? { w, h } : null;
  }

  // 情境一：列出會產出的 layout 名稱
  function renderSizeRows() {
    sizeList.innerHTML = "";
    const target = currentPlan().key === "extend" ? confirmedTarget() : null;
    if (!target) {
      return;
    }
    for (let i = 1; i <= readCount(); i++) {
      const row = document.createElement("span");
      row.className = "prompt-hint";
      row.textContent = `${target.w}x${target.h}_${i}`;
      sizeList.appendChild(row);
    }
  }

  function applyCountBox() {
    const key = currentPlan().key;
    // 情境一要先確認尺寸才出現組數；情境三一直顯示
    $("prompt-count-box").style.display =
      key === "nodemo" || (key === "extend" && confirmedTarget()) ? "" : "none";
    renderSizeRows();
  }

  function stepCount(delta) {
    countInput.value = String(
      Math.min(Math.max(readCount() + delta, 0), MAX_VARIANTS),
    );
    renderSizeRows();
  }

  countInput.addEventListener("input", () => {
    // 只能填數字、最低 0
    const digits = String(countInput.value).replace(/[^\d]/g, "");
    if (digits !== countInput.value) {
      countInput.value = digits;
    }
    countInput.classList.remove("is-invalid");
    renderSizeRows();
  });
  $("prompt-count-up").addEventListener("click", () => stepCount(1));
  $("prompt-count-down").addEventListener("click", () => stepCount(-1));

  [targetW, targetH].forEach((input) =>
    input.addEventListener("input", () => {
      input.classList.remove("is-invalid");
      renderSizeRows(); // 已確認過就跟著更新名稱
    }),
  );

  $("btn-prompt-target-confirm").addEventListener("click", () => {
    setError("");
    const w = positiveInt(targetW);
    const h = positiveInt(targetH);
    targetW.classList.toggle("is-invalid", !w);
    targetH.classList.toggle("is-invalid", !h);
    if (!w || !h) {
      setError("要產出的尺寸，寬、高要填大於 0 的整數");
      return;
    }
    targetConfirmed = true;
    if (!readCount()) {
      countInput.value = "1";
    }
    applyCountBox();
  });

  // ----- 依方案顯示欄位 -----

  function applyPlanFields() {
    const key = currentPlan().key;
    // 方案三：一個尺寸（寬、高）＋要產出幾個版型（只填數字，0＝全部）
    $("prompt-size-title").textContent =
      key === "nodemo" ? "需要的尺寸" : "Demo 圖尺寸";
    $("prompt-extend-fields").style.display = key === "same" ? "none" : "";
    $("prompt-target-box").style.display = key === "extend" ? "" : "none";
    $("prompt-count-title").textContent =
      key === "nodemo"
        ? "要產出的版型數量（0 = 採用最相近模組的所有排法）"
        : "要產出幾組 layout（同一個尺寸、不同排法）";
    $("prompt-count-prefix").style.display = key === "extend" ? "" : "none";
    $("prompt-count-suffix").style.display = key === "extend" ? "" : "none";
    applyCountBox();
    // 方案三沒有 Demo 圖，不用圖層對照
    $("prompt-layer-fields").style.display = key === "nodemo" ? "none" : "";
    $("prompt-attach-hint").textContent =
      key === "nodemo"
        ? "送出時附上 template_reference.json"
        : "送出時附上 Demo 圖（png／jpg）";
    $("download-reference-box").style.display = key === "nodemo" ? "" : "none";
    $("prompt-reference-status").textContent = "";
    setError("");
  }
  plan.addEventListener("change", applyPlanFields);

  // 情境三：用目前 module.json 的樣板產生 template_reference.json，另存到使用者選的位置
  $("btn-download-reference").addEventListener("click", async () => {
    const status = $("prompt-reference-status");
    status.textContent = "";
    try {
      const result = await downloadTemplateReference();
      if (result) {
        status.textContent = `✓ 已下載 ${result.file.name}${result.generated ? "（存取資料夾沒有這個檔，依 module.json 產生）" : ""}`;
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

  // target：要產出的尺寸 {w, h}；count：要幾組 layout（同尺寸、不同排法）
  function buildExtend(name, w, h, target, count) {
    const size = `${target.w}x${target.h}`;
    return [
      "我有一個 Banner Resize 外掛，需要你依照附件的 Demo 圖產生一段「模組 JSON」，我會直接匯入外掛。",
      `Demo 圖的尺寸跟需要的尺寸不同：請先量出 Demo 圖的排版（只用來量圖層大小比例，不用輸出），再把同一組圖層重新排進新尺寸 ${size}，做出 ${count} 組不同的 layout。`,
      "",
      "## 一、基本資料",
      `- 模組名稱（name）：${name}`,
      `- Demo 圖尺寸：寬 ${w} px、高 ${h} px`,
      `- 要產出的版型：寬 ${target.w} px、高 ${target.h} px`,
      `- layout 產出 ${count} 組如下：`,
      ...Array.from(
        { length: count },
        (_, i) =>
          `  - _${i + 1}：寬 ${target.w} px、高 ${target.h} px，outputDocument："${size}_${i + 1}"`,
      ),
      ...(count > 1
        ? [`- 這 ${count} 組要是明顯不同的排法，排版依照業界（Google、Facebook、社群貼文）的排法做變化。`]
        : ["- 排版依照業界（Google、Facebook、社群貼文）的排法。"]),
      "- outputDocument 一律是「寬x高_編號」（x 是小寫英文字母），完全照上面的字串，不要在前面加底線、不要把編號放前面、不要加模組名稱。",
      '- 每個版型都要寫自己的 "width"、"height"（該版型的畫布尺寸）。',
      "",
      "## 二、圖層對照（名稱大小寫要完全一樣）",
      ...layerMapLines(),
      "",
      ...measureRules("## 三、量測規則（只用在 Demo 圖）"),
      "",
      ...layerRules(),
      "",
      "## 五、新尺寸的排版規則（每一組 layout）",
      "1. 依新尺寸的寬高比套用常見排法（參考 Google 多媒體廣告、Facebook／Instagram 動態廣告、Threads、痞客邦等網站廣告）：",
      "   - 超寬橫幅（寬 ÷ 高 ≥ 3，例如 728x90）：Logo → 主標題 → 主視覺 → 標章，由左到右排成一列，垂直置中。",
      "   - 寬橫幅（約 1.6～3，例如 1200x500）：左右分欄，主視覺佔一側約一半寬、上下貼齊；另一側由上到下放 Logo、主標題、標章，垂直置中。",
      "   - 近方形（約 0.8～1.6，例如 1080x1080）：圖上字下，或主視覺放大、文字放留白處。",
      "   - 直式（≤ 0.8，例如 300x600）：由上到下 Logo → 主標題 → 主視覺 → 標章。",
      ...(count > 1
        ? ["   - 多組時：第 1 組用上面最標準的排法，其他組換左右對調、主視覺大小、文字位置等變化，不要只是微調位置。"]
        : []),
      "2. 每個圖層的寬高比要跟 Demo 圖量到的一樣（誤差 2% 以內），只能等比放大縮小。",
      "3. 基準倍率 = min(新寬 ÷ Demo 寬, 新高 ÷ Demo 高)；文字和 Logo 不要小於基準倍率的 0.9 倍。",
      "4. 除了 $BG 和 $KV，所有圖層離畫布四邊至少 4%，也不能超出畫布；需要時 $KV 可以超出畫布邊緣（x、y 可以是負數）。",
      "5. 文字和 Logo 互相不重疊，也不壓在 $KV 主體上；小標章可以疊在 $KV 邊緣。",
      "",
      "## 六、輸出格式",
      "1. 先列一張表：Demo 圖量到的每個圖層 x, y, 寬, 高（px）。",
      "2. 再列一張表：每組 layout、每個圖層的 x, y, 寬, 高（px），以及寬高比是否跟 Demo 圖一致。",
      "3. 每組 layout 用一句話說明排法。",
      "4. 再輸出「一個」JSON 程式碼區塊（純 JSON，不要註解、不要省略、不要用「…」）：",
      ...jsonSkeleton(
        "Demo 寬",
        "Demo 高",
        "寬x高_編號",
        "該版型寬",
        "該版型高",
        "該版型寬",
      ),
    ].join("\n");
  }

  // count：要產出幾個版型；0＝採用最相近模組的所有版型
  function buildNoDemo(name, w, h, count) {
    return [
      "我有一個 Banner Resize 外掛。附件 template_reference.json 是我現有的所有 Resize 樣板（每個模組有好幾種版型排法，位置都是 px，相對於各版型畫布）。",
      count > 0
        ? `這次沒有 Demo 圖、需要一個現有樣板裡沒有的新尺寸：請從現有樣板中找出尺寸比例最相近的模組，挑 ${count} 個版型的排法轉到新尺寸，產生一段「模組 JSON」，我會直接匯入外掛。`
        : "這次沒有 Demo 圖、需要一個現有樣板裡沒有的新尺寸：請從現有樣板中找出尺寸比例最相近的模組，把它「所有」版型的排法轉到新尺寸，產生一段「模組 JSON」，我會直接匯入外掛。",
      "",
      "## 一、基本資料",
      `- 新尺寸：寬 ${w} px、高 ${h} px`,
      `- 模組名稱（name）：${name}`,
      `- 版型名稱（outputDocument）：一律「寬x高_編號」，從 _1 依序編號，例如 "${w}x${h}_1"、"${w}x${h}_2"…（x 是小寫英文字母）`,
      count > 0
        ? `- 要產出的版型數量：${count} 個（_1～_${count}）`
        : "- 要產出的版型數量：採用模組的所有版型（有幾個就產幾個）",
      "",
      "## 二、找最相近的模組",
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
      "2. 所有圖層（$BG 除外）寬高比不能變：",
      "   - 倍率 s = min(W ÷ W0, H ÷ H0)，width = w0 × s、height = h0 × s",
      "   - 中心點照比例換算：cx = (x0 + w0 ÷ 2) × W ÷ W0、cy = (y0 + h0 ÷ 2) × H ÷ H0，再由中心點算回 x、y",
      "   - 換算後若超出畫布或離邊緣不到 3%，往內移（$KV 可以超出畫布邊緣）；若跟其他文字或 Logo 重疊，稍微移開或再等比縮小（最多縮到 0.85 倍）。",
      "3. 原版型沒有 height 的圖層，照它的寬度和合理比例補上 height。",
      `4. $BG 固定為 { "x": 0, "y": 0, "width": W }；所有數字取整數；${IMPORT_FIT_NOTE}`,
      "",
      "## 四、輸出格式",
      "1. 先寫：採用哪個模組、比例差多少。",
      "2. 列一張表：新版型名稱 ← 來源版型名稱，以及每個圖層的 x, y, 寬, 高（px）。",
      "3. 再輸出「一個」JSON 程式碼區塊（純 JSON，不要註解、不要省略、不要用「…」）：",
      ...jsonSkeleton("W", "H", "WxH_1", "W", "H", "W"),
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

  function generate() {
    setError("");
    root
      .querySelectorAll(".is-invalid")
      .forEach((node) => node.classList.remove("is-invalid"));
    const key = currentPlan().key;
    const nameInput = $("prompt-module-name");
    const hInput = $("prompt-size-h");
    const wInput = $("prompt-size-w");
    const errors = [];
    const name = String(nameInput.value || "").trim();
    if (!name) {
      nameInput.classList.add("is-invalid");
      errors.push("請填模組名稱");
    }
    const h = positiveInt(hInput);
    const w = positiveInt(wInput);
    if (!h) {
      hInput.classList.add("is-invalid");
    }
    if (!w) {
      wInput.classList.add("is-invalid");
    }
    if (!h || !w) {
      errors.push("尺寸的寬、高要填大於 0 的整數");
    }

    let target = null;
    if (key === "extend") {
      target = confirmedTarget();
      if (!target) {
        targetW.classList.toggle("is-invalid", !positiveInt(targetW));
        targetH.classList.toggle("is-invalid", !positiveInt(targetH));
        errors.push("請填要產出的尺寸並按「確認」");
      } else if (!readCount()) {
        countInput.classList.add("is-invalid");
        errors.push("layout 至少 1 組");
      }
    }
    if (key !== "nodemo" && !layerMapLines().length) {
      layerMap.classList.add("is-invalid");
      errors.push("請填圖層對照");
    } else if (key !== "nodemo" && layerMap.value.includes(LAYER_PLACEHOLDER)) {
      // 只擋還留著預設提示文字的；自己填在【】裡的內容沒關係（產生時會拿掉【】）
      layerMap.classList.add("is-invalid");
      errors.push(
        `圖層對照還有「${LAYER_PLACEHOLDER}」沒改：換成 Demo 圖裡對應的那一塊，沒有就寫「無」；用不到的圖層整行刪掉`,
      );
    }
    if (errors.length) {
      setError(errors.join("\n"));
      return;
    }

    const text =
      key === "same"
        ? buildSame(name, w, h)
        : key === "extend"
          ? buildExtend(name, w, h, target, readCount())
          : buildNoDemo(name, w, h, readCount());
    $("prompt-output").value = `${text}\n\n${downloadInstruction(name)}`;
    $("prompt-output-section").style.display = "";
    $("prompt-copy-status").textContent = "";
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
