const { app, core, constants, action } = require("photoshop");
const { localFileSystem, formats } = require("uxp").storage;

const TEXT_COLOR_HEX = "555555";
const TEXT_WIDTH_RATIO = 0.7;
const TEXT_FONT_PS_NAME = "Verdana";
const ARTBOARD_GAP = 80;
const ARTBOARD_ROW_MAX_WIDTH = 6000;

function parsePositiveInt(value) {
  const n = parseInt(String(value).trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function unitNumber(value) {
  if (typeof value === "number") {
    return value;
  }
  if (value && typeof value.value === "number") {
    return value.value;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function makeSolidColor(hex) {
  const color = new app.SolidColor();
  color.rgb.hexValue = hex;
  return color;
}

function parseHexColor(raw) {
  let hex = String(raw || "")
    .trim()
    .replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    hex = hex
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
    return null;
  }
  return hex.toUpperCase();
}

function parseSizeCell(cell) {
  const match = String(cell || "")
    .trim()
    .match(/^(\d+)\s*[xX×]\s*(\d+)$/);
  if (!match) {
    return null;
  }
  const width = parsePositiveInt(match[1]);
  const height = parsePositiveInt(match[2]);
  if (!width || !height) {
    return null;
  }
  return { width, height };
}

function parseCsvRows(text) {
  const src = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      field = "";
      if (row.some((cell) => cell !== "")) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell !== "")) {
    rows.push(row);
  }
  return rows;
}

function parseCsvJobs(text) {
  const jobs = [];
  for (const cols of parseCsvRows(text)) {
    const size = parseSizeCell(cols[0]);
    if (!size) {
      continue;
    }
    jobs.push({
      width: size.width,
      height: size.height,
      fillHex: parseHexColor(cols[1]) || "FFFFFF",
      label: cols[2] || "",
    });
  }
  return jobs;
}

function parseCsvSizes(text) {
  const sizes = [];
  const seen = new Set();
  for (const cols of parseCsvRows(text)) {
    for (const cell of cols) {
      const size = parseSizeCell(cell);
      if (!size) {
        continue;
      }
      const key = `${size.width}x${size.height}`;
      if (!seen.has(key)) {
        seen.add(key);
        sizes.push(size);
      }
    }
  }
  return sizes;
}

function readLayerBounds(layer) {
  // boundsNoEffects 排除陰影／外框等圖層效果，避免縮放與置中被視覺外的像素污染。
  const bounds = layer.boundsNoEffects || layer.bounds;
  return {
    left: unitNumber(bounds.left),
    top: unitNumber(bounds.top),
    right: unitNumber(bounds.right),
    bottom: unitNumber(bounds.bottom),
  };
}

function hexToRgbChannels(hex) {
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

function uniqueArtboardName(width, height, used) {
  const base = `${width}x${height}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  let name = `${base} (${n})`;
  while (used.has(name)) {
    n += 1;
    name = `${base} (${n})`;
  }
  used.add(name);
  return name;
}

async function batchPlaySync(commands) {
  return action.batchPlay(commands, { synchronousExecution: true });
}

function pixelRect(left, top, width, height) {
  return {
    _obj: "rectangle",
    top: { _unit: "pixelsUnit", _value: top },
    left: { _unit: "pixelsUnit", _value: left },
    bottom: { _unit: "pixelsUnit", _value: top + height },
    right: { _unit: "pixelsUnit", _value: left + width },
  };
}

function extractLayerId(batchResult) {
  const item = Array.isArray(batchResult) ? batchResult[0] : batchResult;
  if (!item) {
    return null;
  }
  if (typeof item.layerID === "number") {
    return item.layerID;
  }
  if (Array.isArray(item.layerID) && item.layerID.length) {
    return item.layerID[0];
  }
  if (typeof item.ID === "number") {
    return item.ID;
  }
  return null;
}

function findTopLayerById(container, id) {
  if (!container) {
    return null;
  }
  const layers = container.layers;
  if (!layers) {
    return null;
  }
  for (let i = 0; i < layers.length; i++) {
    if (layers[i].id === id) {
      return layers[i];
    }
  }
  return null;
}

function findTopLayerByName(container, name) {
  if (!container) {
    return null;
  }
  const layers = container.layers;
  if (!layers) {
    return null;
  }
  for (let i = 0; i < layers.length; i++) {
    if (layers[i].name === name) {
      return layers[i];
    }
  }
  return null;
}

function listArtboards(doc) {
  if (!doc) {
    return [];
  }
  if (doc.artboards && doc.artboards.length) {
    const boards = [];
    for (let i = 0; i < doc.artboards.length; i++) {
      boards.push(doc.artboards[i]);
    }
    return boards;
  }
  return listLayers(doc).filter((layer) => layer && layer.isArtboard);
}

function findFirstArtboard(container) {
  const boards = listArtboards(container);
  if (boards.length) {
    return boards[0];
  }
  if (!container) {
    return null;
  }
  const layers = container.layers;
  if (!layers || !layers.length) {
    return null;
  }
  return layers[0];
}

async function clearArtboardChildren(artboard) {
  const children = listLayers(artboard);
  for (let i = children.length - 1; i >= 0; i--) {
    try {
      await children[i].delete();
    } catch (_error) {
      // 背景或鎖定圖層略過
    }
  }
}

async function setArtboardGeometryAndFill(
  layerId,
  left,
  top,
  width,
  height,
  fillHex,
) {
  const rgb = hexToRgbChannels(fillHex);
  await batchPlaySync([
    {
      _obj: "editArtboardEvent",
      _target: [{ _ref: "layer", _id: layerId }],
      artboard: {
        _obj: "artboard",
        artboardRect: pixelRect(left, top, width, height),
        artboardBackgroundType: 4,
        color: {
          _obj: "RGBColor",
          red: rgb.r,
          grain: rgb.g,
          blue: rgb.b,
        },
      },
      changeBackground: 1,
    },
  ]);
}

async function moveLayerIntoArtboard(layer, artboard) {
  try {
    await layer.move(artboard, constants.ElementPlacement.PLACEINSIDE);
    return;
  } catch (_error) {
    // 改走 batchPlay
  }
  await batchPlaySync([
    {
      _obj: "move",
      _target: [{ _ref: "layer", _id: layer.id }],
      to: {
        _ref: [
          { _enum: "ordinal", _value: "inside" },
          { _ref: "layer", _id: artboard.id },
        ],
      },
    },
  ]);
}

async function createArtboardDocument(firstJob) {
  const doc = await app.createDocument({
    width: firstJob.width,
    height: firstJob.height,
    resolution: 72,
    mode: constants.NewDocumentMode.RGB,
    fill: constants.DocumentFill.WHITE,
    name: "CSV Artboards",
  });
  if (!doc) {
    throw new Error("無法建立 PSD 文件。");
  }
  app.activeDocument = doc;
  return doc;
}

async function setupFirstArtboard(doc, name, job) {
  let artboard = findFirstArtboard(doc);
  if (!artboard || !artboard.isArtboard) {
    await batchPlaySync([
      {
        _obj: "make",
        _target: [{ _ref: "artboardSection" }],
        name,
        artboardRect: pixelRect(0, 0, job.width, job.height),
        layerSectionStart: 1,
        layerSectionEnd: 1,
      },
    ]);
    artboard = findTopLayerByName(doc, name) || findFirstArtboard(doc);
  }
  if (!artboard) {
    throw new Error("找不到第一個工作區域。");
  }
  artboard.name = name;
  await setArtboardGeometryAndFill(
    artboard.id,
    0,
    0,
    job.width,
    job.height,
    job.fillHex,
  );
  return findTopLayerByName(doc, name) || artboard;
}

async function addArtboardAt(doc, name, left, top, job, templateArtboard) {
  if (!templateArtboard) {
    throw new Error(`無法建立工作區域 ${name}：沒有可複製的母版工作區域。`);
  }

  const beforeIds = new Set(listArtboards(doc).map((board) => board.id));
  await selectOnlyLayer(templateArtboard);
  let artboard = null;

  try {
    const copies = await doc.duplicateLayers([templateArtboard]);
    artboard = copies && copies[0] ? copies[0] : null;
  } catch (_error) {
    artboard = null;
  }

  if (!artboard) {
    const after = listArtboards(doc);
    artboard = after.find((board) => !beforeIds.has(board.id)) || null;
  }
  if (!artboard) {
    throw new Error(`無法建立工作區域 ${name}。`);
  }

  artboard.name = name;
  await clearArtboardChildren(artboard);
  await selectOnlyLayer(artboard);
  await setArtboardGeometryAndFill(
    artboard.id,
    left,
    top,
    job.width,
    job.height,
    job.fillHex,
  );
  return findTopLayerById(doc, artboard.id) || artboard;
}

async function fitCenteredTextLayer(
  layer,
  boxWidth,
  boxHeight,
  originX = 0,
  originY = 0,
) {
  await selectOnlyLayer(layer);
  const bounds = readLayerBounds(layer);
  const textWidth = Math.max(bounds.right - bounds.left, 1);
  const percent = ((boxWidth * TEXT_WIDTH_RATIO) / textWidth) * 100;
  await layer.scale(percent, percent, constants.AnchorPosition.MIDDLECENTER);

  const fitted = readLayerBounds(layer);
  const dx = originX + boxWidth / 2 - (fitted.left + fitted.right) / 2;
  const dy = originY + boxHeight / 2 - (fitted.top + fitted.bottom) / 2;
  if (dx !== 0 || dy !== 0) {
    await layer.translate(dx, dy);
  }
}

async function addCenteredLabelOnArtboard(
  doc,
  job,
  artboard,
  originX,
  originY,
) {
  const label = String(job.label || "").trim();
  if (!label) {
    return;
  }

  await selectOnlyLayer(artboard);
  const textLayer = await doc.createTextLayer({
    name: label,
    contents: label,
    fontName: TEXT_FONT_PS_NAME,
    fontSize: 36,
    textColor: makeSolidColor(TEXT_COLOR_HEX),
    position: {
      x: originX + job.width / 2,
      y: originY + job.height / 2,
    },
  });

  const parentIsArtboard =
    textLayer.parent && textLayer.parent.id === artboard.id;
  if (!parentIsArtboard) {
    await moveLayerIntoArtboard(textLayer, artboard);
  }

  await fitCenteredTextLayer(
    textLayer,
    job.width,
    job.height,
    originX,
    originY,
  );
}

async function readCsvText(inputId = "input-file") {
  const input = document.getElementById(inputId);
  const selected = input && input.files && input.files[0];

  if (selected) {
    if (typeof selected.text === "function") {
      return selected.text();
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("無法讀取 CSV"));
      reader.readAsText(selected);
    });
  }

  const file = await localFileSystem.getFileForOpening({ types: ["csv"] });
  if (!file) {
    return null;
  }
  return file.read();
}

async function createArtboardDocumentFromCsvJobs(jobs) {
  await core.executeAsModal(
    async () => {
      const first = jobs[0];
      const doc = await createArtboardDocument(first);
      if (!doc) {
        throw new Error("無法建立 PSD 文件。");
      }
      const usedNames = new Set();

      let firstArtboard = null;
      let cursorX = 0;
      let cursorY = 0;
      let rowHeight = 0;

      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        if (
          i > 0 &&
          cursorX > 0 &&
          cursorX + job.width > ARTBOARD_ROW_MAX_WIDTH
        ) {
          cursorX = 0;
          cursorY += rowHeight + ARTBOARD_GAP;
          rowHeight = 0;
        }

        const name = uniqueArtboardName(job.width, job.height, usedNames);
        const artboard =
          i === 0
            ? await setupFirstArtboard(doc, name, job)
            : await addArtboardAt(
                doc,
                name,
                cursorX,
                cursorY,
                job,
                firstArtboard,
              );

        if (i === 0) {
          firstArtboard = artboard;
        }

        await addCenteredLabelOnArtboard(doc, job, artboard, cursorX, cursorY);

        cursorX += job.width + ARTBOARD_GAP;
        rowHeight = Math.max(rowHeight, job.height);
      }
    },
    { commandName: "依 CSV 建立工作區域" },
  );
}

function isSmartObject(layer) {
  return Boolean(layer && layer.kind === constants.LayerKind.SMARTOBJECT);
}

function listLayers(container) {
  if (!container) {
    return [];
  }
  const layers = container.layers;
  if (!layers) {
    return [];
  }

  const result = [];
  for (let i = 0; i < layers.length; i++) {
    result.push(layers[i]);
  }
  return result;
}

function isLayerGroup(layer) {
  return Boolean(layer && layer.kind === constants.LayerKind.GROUP);
}

function canSearchChildren(layer) {
  if (!layer) {
    return false;
  }
  if (layer.isArtboard || isLayerGroup(layer)) {
    return true;
  }
  const kids = layer.layers;
  return Boolean(kids && kids.length);
}

// 上傳的 PSD 圖層名稱改成模板裡既有的寫法（只差大小寫時，例如 PSD 的 $LOGO → 模板的 $Logo），
// 免得同一個圖層變成兩個名稱：一個新增、一個被當成缺少而隱藏。
// 模板裡同時有兩種寫法時，用「不是自動補上的隱藏固定名稱」的那一個
function canonicalizeLayerKeys(elements, template) {
  const preferred = [];
  const fallback = [];
  ((template && template.values && template.values.variants) || []).forEach(
    (variant) => {
      Object.keys(variant.elements || {}).forEach((name) => {
        const spec = variant.elements[name];
        const list =
          spec && spec.hidden && !(Number(spec.heightPercent) > 0)
            ? fallback
            : preferred;
        if (!list.includes(name)) {
          list.push(name);
        }
      });
    },
  );
  const out = {};
  Object.keys(elements).forEach((name) => {
    const target =
      matchLayerName(preferred, name) || matchLayerName(fallback, name) || name;
    out[target] = elements[name];
  });
  return out;
}

// 舊圖層名稱 → 新命名規範（見 README「圖層命名規定」），比對時視為同一個圖層。
// 只寫去掉 $ 與編號後的小寫本名；編號會保留（$SM2 對得上 $Thumb2）
const LEGACY_LAYER_ALIASES = {
  sm: "thumb",
  subtext: "subhead",
  discount: "badge",
  head: "headline",
};

// 比對用的名稱：小寫、舊名換成新名（$SM2 → $thumb2、$LOGO → $logo）
function layerNameKey(name) {
  const lower = String(name || "").toLowerCase();
  const m = /^(\$?)(.*?)(\d*)$/.exec(lower);
  const base = LEGACY_LAYER_ALIASES[m[2]] || m[2];
  return `${m[1]}${base}${m[3]}`;
}

// 圖層名稱不分大小寫（$Logo 和 $LOGO 視為同一個），舊名與新名也視為同一個（$SM 和 $Thumb）
function sameLayerName(a, b) {
  return layerNameKey(a) === layerNameKey(b);
}

// ---------- 長版圖層：「$名稱_L」是「$名稱」的長版（例如 $Product_L 是直式用的 $Product） ----------
// 素材同時有兩張時，模板一律寫「$名稱」，預覽和產出依「畫布」的寬高比決定用哪一張：
//   橫幅（寬 ÷ 高 ≥ 1.7）、方形（0.75 ～ 1.7）→ 原本的寬圖 $Product
//   直式（寬 ÷ 高 < 0.75）                    → 長圖 $Product_L
// 不看框的形狀：$Product 置中的橫幅版型框常常偏高，比框會誤挑長圖（2560x960_3 那種）

const LONG_LAYER_MAX_RATIO = 0.75;

function longLayerNameOf(name) {
  return `${name}_L`;
}

// name 是不是 names 裡某個圖層的長版（$Product_L，而且 $Product 也在）
function isLongLayerName(name, names) {
  const m = /^(.*)_L$/i.exec(String(name || ""));
  return Boolean(
    m && m[1] && (names || []).some((item) => sameLayerName(item, m[1])),
  );
}

// 這個畫布要不要用長版
function useLongLayerFor(canvasW, canvasH) {
  return canvasW > 0 && canvasH > 0 && canvasW / canvasH < LONG_LAYER_MAX_RATIO;
}

// 產出的文件（需在 modal 內）：直式畫布就刪掉原本那張、長版改名成原本的名稱，
// 後面排版、借圖（$Product2）就都用長版；沒用到的長版沒有設定，排版時會被隱藏
async function swapLongLayers(doc, variant, canvasW, canvasH) {
  if (!useLongLayerFor(canvasW, canvasH)) {
    return;
  }
  for (const name of Object.keys(variant.elements || {})) {
    const spec = variant.elements[name];
    if (!spec || spec.hidden || name === "$BG") {
      continue;
    }
    const main = findLayerByName(doc, name);
    const long = main ? findLayerByName(doc, longLayerNameOf(name)) : null;
    if (!long) {
      continue;
    }
    const mainName = main.name;
    await main.delete();
    long.name = mainName;
  }
}

// 名稱清單裡跟 name 同名（先找完全相同，再找只差大小寫）的那一個；沒有回傳 null
function matchLayerName(names, name) {
  if (names.includes(name)) {
    return name;
  }
  return names.find((item) => sameLayerName(item, name)) || null;
}

function findLayerByNameExact(container, name, same) {
  for (const layer of listLayers(container)) {
    if (same(layer.name, name)) {
      return layer;
    }
    if (canSearchChildren(layer)) {
      const nested = findLayerByNameExact(layer, name, same);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

// 先找名稱完全相同的圖層，找不到再不分大小寫找（PSD 的 $LOGO 對得上樣板的 $Logo）
function findLayerByName(container, name) {
  return (
    findLayerByNameExact(container, name, (a, b) => a === b) ||
    findLayerByNameExact(container, name, sameLayerName)
  );
}

async function selectOnlyLayer(layer) {
  await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layer.id }],
        makeVisible: false,
        layerID: [layer.id],
      },
    ],
    { synchronousExecution: true },
  );
}

const BANNER_LAYER_NAMES = ["$BG", "$PRODUCT", "$HEADLINE", "$CTA"];

// 相對框（安全區）：以畫布比例 0~1 定義每個元件可佔用的區域。
// x,y = 框左上角比例；w,h = 框寬高比例。三個框上下不重疊，避免元件互相壓到。
//   HEADLINE 6%~26%（頂部文案帶）
//   PRODUCT  30%~72%（中央產品帶）
//   CTA      80%~92%（底部按鈕帶）
const HEADLINE_FRAME = { x: 0.1, y: 0.06, w: 0.8, h: 0.2 };
const PRODUCT_FRAME = { x: 0.1, y: 0.3, w: 0.8, h: 0.42 };
const CTA_FRAME = { x: 0.28, y: 0.8, w: 0.44, h: 0.12 };

// 相對畫布的寬／高佔比夾制：k 算出的目標尺寸會落在此區間，再與相對框取較小值。
const HEADLINE_SCALE_LIMIT = {
  minWidthRatio: 0.35,
  maxWidthRatio: 0.8,
  minHeightRatio: 0.05,
  maxHeightRatio: 0.2,
};
const PRODUCT_SCALE_LIMIT = {
  minWidthRatio: 0.28,
  maxWidthRatio: 0.7,
  minHeightRatio: 0.18,
  maxHeightRatio: 0.42,
};
const CTA_SCALE_LIMIT = {
  minWidthRatio: 0.15,
  maxWidthRatio: 0.45,
  minHeightRatio: 0.05,
  maxHeightRatio: 0.12,
};

const HEADLINE_MAX_LINES = 2;
const HEADLINE_MAX_WIDTH_RATIO = 0.8;
const HEADLINE_LINE_HEIGHT_EM = 1.2;
const HEADLINE_MIN_FONT_CANVAS_RATIO = 0.02;

function clampNumber(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/**
 * 全域縮放係數 k：以面積比開根號，讓元件隨畫布「呼吸」，
 * 而不是只跟單軸寬或高走（避免長條 banner 把元件拉得過扁或過巨）。
 *
 *   k = sqrt( (targetW × targetH) / (masterW × masterH) )
 *
 * 例：1000×1000 → 300×300，k = 0.3；1000×1000 → 1920×1080，k ≈ 1.44。
 */
function areaScaleK(masterWidth, masterHeight, targetWidth, targetHeight) {
  const masterArea = Math.max(masterWidth * masterHeight, 1);
  const targetArea = Math.max(targetWidth * targetHeight, 1);
  return Math.sqrt(targetArea / masterArea);
}

/**
 * 目標縮放 = clamp(k, min佔比, max佔比)，且不得大於相對框的 contain 上限。
 * min 與框衝突時以框為準（寧可略小，也不壓到隔壁元件）。
 */
function resolveBreathingScale(
  src,
  frameW,
  frameH,
  k,
  limits,
  canvasWidth,
  canvasHeight,
) {
  const frameScale = Math.min(frameW / src.width, frameH / src.height);
  let minScale = 0;
  let maxScale = Number.POSITIVE_INFINITY;

  if (limits) {
    if (limits.minWidthRatio != null) {
      minScale = Math.max(
        minScale,
        (limits.minWidthRatio * canvasWidth) / src.width,
      );
    }
    if (limits.minHeightRatio != null) {
      minScale = Math.max(
        minScale,
        (limits.minHeightRatio * canvasHeight) / src.height,
      );
    }
    if (limits.maxWidthRatio != null) {
      maxScale = Math.min(
        maxScale,
        (limits.maxWidthRatio * canvasWidth) / src.width,
      );
    }
    if (limits.maxHeightRatio != null) {
      maxScale = Math.min(
        maxScale,
        (limits.maxHeightRatio * canvasHeight) / src.height,
      );
    }
  }

  let scale = k;
  if (minScale <= maxScale) {
    scale = clampNumber(scale, minScale, maxScale);
  }
  scale = Math.min(scale, frameScale);
  return Math.max(scale, 0.01);
}

function boundsBox(layer) {
  const b = readLayerBounds(layer);
  return {
    left: b.left,
    top: b.top,
    right: b.right,
    bottom: b.bottom,
    width: Math.max(b.right - b.left, 1),
    height: Math.max(b.bottom - b.top, 1),
    centerX: (b.left + b.right) / 2,
    centerY: (b.top + b.bottom) / 2,
  };
}

function collectTextLayers(container, out = []) {
  for (const layer of listLayers(container)) {
    if (layer.kind === constants.LayerKind.TEXT) {
      out.push(layer);
    }
    if (isLayerGroup(layer)) {
      collectTextLayers(layer, out);
    }
  }
  return out;
}

function getTextFontSize(layer) {
  try {
    if (layer.textItem && layer.textItem.characterStyle) {
      return unitNumber(layer.textItem.characterStyle.size);
    }
    if (layer.textItem) {
      return unitNumber(layer.textItem.size);
    }
  } catch (_error) {
    return 0;
  }
  return 0;
}

function setTextFontSize(layer, size) {
  if (layer.textItem && layer.textItem.characterStyle) {
    layer.textItem.characterStyle.size = size;
    return;
  }
  if (layer.textItem) {
    layer.textItem.size = size;
  }
}

async function prepareLayerForTransform(layer) {
  try {
    layer.visible = true;
    layer.locked = false;
  } catch (_error) {
    // 部分圖層鎖屬性為唯讀，改由 batchPlay 指定 _id
  }
  await selectOnlyLayer(layer);
}

async function scaleLayerUniform(layer, scale) {
  await prepareLayerForTransform(layer);
  const percent = scale * 100;
  // 智慧型物件 / 群組都用 batchPlay transform，DOM scale() 常無效
  await action.batchPlay(
    [
      {
        _obj: "transform",
        _target: [{ _ref: "layer", _id: layer.id }],
        freeTransformCenterState: {
          _enum: "quadCenterState",
          _value: "QCSAverage",
        },
        width: { _unit: "percentUnit", _value: percent },
        height: { _unit: "percentUnit", _value: percent },
        linked: true,
      },
    ],
    { synchronousExecution: true },
  );
}

// 寬高各自縮放（拉伸填滿框用）
async function scaleLayerXY(layer, scaleX, scaleY) {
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
        width: { _unit: "percentUnit", _value: scaleX * 100 },
        height: { _unit: "percentUnit", _value: scaleY * 100 },
        linked: false,
      },
    ],
    { synchronousExecution: true },
  );
}

async function translateLayer(layer, dx, dy) {
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
    return;
  }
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
        offset: {
          _obj: "offset",
          horizontal: { _unit: "pixelsUnit", _value: dx },
          vertical: { _unit: "pixelsUnit", _value: dy },
        },
      },
    ],
    { synchronousExecution: true },
  );
}

/**
 * object-fit: cover（允許裁切、不留白）
 *
 * coverX = srcWidth  / canvasWidth    → 圖層寬目前覆蓋畫布寬的比例
 * coverY = srcHeight / canvasHeight   → 圖層高目前覆蓋畫布高的比例
 * scale  = 1 / min(coverX, coverY)    → 較短的那一軸至少拉到 100%
 *
 * 例：coverX=0.5、coverY=0.8 → min=0.5 → scale=2
 *     新寬=2·srcW ≥ canvasW，新高=2·srcH ≥ canvasH
 *
 * 錨點 (0.5, 0.5)：
 *   dx = canvasWidth  * 0.5 - (left+right)/2
 *   dy = canvasHeight * 0.5 - (top+bottom)/2
 * 超出畫布的部分即為裁切。
 */
async function layoutObjectFitCover(layer, canvasWidth, canvasHeight) {
  const src = boundsBox(layer);
  const coverX = src.width / canvasWidth;
  const coverY = src.height / canvasHeight;
  const scale = 1 / Math.min(coverX, coverY);
  await scaleLayerUniform(layer, scale);

  const fitted = boundsBox(layer);
  await translateLayer(
    layer,
    canvasWidth * 0.5 - fitted.centerX,
    canvasHeight * 0.5 - fitted.centerY,
  );
}

/**
 * 通用：等比縮放圖層以 contain 進「相對框」，再於框內依垂直錨點對齊、水平置中。
 * 這是本次修正的核心——元件不再各自對整張畫布排版，而是各自對自己的安全區排版，
 * 框與框不重疊，因此不會互相壓到。
 *
 * frame 各值為畫布比例 (0~1)：
 *   frameLeft = canvasWidth  * frame.x
 *   frameTop  = canvasHeight * frame.y
 *   frameW    = canvasWidth  * frame.w
 *   frameH    = canvasHeight * frame.h
 *
 * 縮放：
 *   1. k = 面積比開根號（元件隨畫布呼吸）
 *   2. clamp 到該元件的 min/max 畫布佔比
 *   3. 再與相對框 contain 上限取 min（永不溢出安全區）
 *
 * 對齊：
 *   水平：圖層中線對齊框水平中線
 *   垂直：verticalAnchor = "top" | "middle" | "bottom" → 對齊框頂 / 框中 / 框底
 */
async function layoutContainInFrame(
  layer,
  canvasWidth,
  canvasHeight,
  frame,
  verticalAnchor,
  k,
  limits,
) {
  const frameLeft = canvasWidth * frame.x;
  const frameTop = canvasHeight * frame.y;
  const frameW = canvasWidth * frame.w;
  const frameH = canvasHeight * frame.h;

  const src = boundsBox(layer);
  const scale = resolveBreathingScale(
    src,
    frameW,
    frameH,
    k,
    limits,
    canvasWidth,
    canvasHeight,
  );
  await scaleLayerUniform(layer, scale);

  const fitted = boundsBox(layer);
  const dx = frameLeft + frameW / 2 - fitted.centerX;

  let dy;
  if (verticalAnchor === "top") {
    dy = frameTop - fitted.top;
  } else if (verticalAnchor === "bottom") {
    dy = frameTop + frameH - fitted.bottom;
  } else {
    dy = frameTop + frameH / 2 - fitted.centerY;
  }

  await translateLayer(layer, dx, dy);
}

/**
 * 標題：智慧型物件直接 contain 進 HEADLINE_FRAME（錨點框頂）；
 * 若仍是文字圖層則先縮字級再放進框。
 */
async function layoutHeadlineComponent(
  headlineLayer,
  canvasWidth,
  canvasHeight,
  k,
) {
  const textLayers = isSmartObject(headlineLayer)
    ? []
    : collectTextLayers(headlineLayer);
  if (textLayers.length) {
    await shrinkHeadlineToFit(headlineLayer, canvasWidth, canvasHeight);
  }
  await layoutContainInFrame(
    headlineLayer,
    canvasWidth,
    canvasHeight,
    HEADLINE_FRAME,
    "top",
    k,
    HEADLINE_SCALE_LIMIT,
  );
}

/**
 * 標題防呆（文字圖層）：寬度不得超過畫布 HEADLINE_MAX_WIDTH_RATIO，
 * 高度不得超過 maxLines * fontSize * lineHeight（相對字級）。
 */
async function shrinkHeadlineToFit(headlineLayer, canvasWidth, canvasHeight) {
  const textLayers = collectTextLayers(headlineLayer);
  if (!textLayers.length) {
    return;
  }

  const maxWidth = canvasWidth * HEADLINE_MAX_WIDTH_RATIO;
  const minFont = canvasHeight * HEADLINE_MIN_FONT_CANVAS_RATIO;

  for (const textLayer of textLayers) {
    await selectOnlyLayer(textLayer);
    for (let i = 0; i < 20; i++) {
      const box = boundsBox(textLayer);
      const fontSize = getTextFontSize(textLayer) || box.height;
      const maxHeight = HEADLINE_MAX_LINES * fontSize * HEADLINE_LINE_HEIGHT_EM;
      const withinWidth = box.width <= maxWidth;
      const withinLines = box.height <= maxHeight;
      if (withinWidth && withinLines) {
        break;
      }
      if (fontSize <= minFont) {
        break;
      }
      setTextFontSize(textLayer, Math.max(minFont, fontSize * 0.9));
    }
  }
}

function findBannerLayer(doc, name) {
  return (
    findLayerByName(doc, name) ||
    findLayerByName(doc, `${name} copy`) ||
    findLayerByName(doc, `${name} 拷貝`)
  );
}

function requireBannerLayers(doc) {
  const layers = {};
  const missing = [];
  for (const name of BANNER_LAYER_NAMES) {
    const layer = findBannerLayer(doc, name);
    if (!layer) {
      missing.push(name);
    } else {
      layers[name] = layer;
    }
  }
  if (missing.length) {
    throw new Error(`母版缺少圖層（智慧型物件）：${missing.join(", ")}`);
  }
  return layers;
}

async function applyBannerLayout(doc, targetWidth, targetHeight, masterSize) {
  if (!doc) {
    throw new Error("沒有作用中的文件可排版。");
  }

  app.activeDocument = doc;

  const canvasWidth = unitNumber(doc.width);
  const canvasHeight = unitNumber(doc.height);
  if (
    Math.round(canvasWidth) !== targetWidth ||
    Math.round(canvasHeight) !== targetHeight
  ) {
    await doc.resizeCanvas(
      targetWidth,
      targetHeight,
      constants.AnchorPosition.MIDDLECENTER,
    );
  }

  const masterWidth =
    masterSize && masterSize.width ? masterSize.width : targetWidth;
  const masterHeight =
    masterSize && masterSize.height ? masterSize.height : targetHeight;
  const k = areaScaleK(masterWidth, masterHeight, targetWidth, targetHeight);

  const layers = requireBannerLayers(doc);

  // $BG：cover 填滿整張畫布，不套 k（必須鋪滿）
  await layoutObjectFitCover(layers.$BG, targetWidth, targetHeight);
  await layoutContainInFrame(
    layers.$PRODUCT,
    targetWidth,
    targetHeight,
    PRODUCT_FRAME,
    "middle",
    k,
    PRODUCT_SCALE_LIMIT,
  );
  await layoutHeadlineComponent(layers.$HEADLINE, targetWidth, targetHeight, k);
  await layoutContainInFrame(
    layers.$CTA,
    targetWidth,
    targetHeight,
    CTA_FRAME,
    "bottom",
    k,
    CTA_SCALE_LIMIT,
  );
}

/**
 * 對目前作用文件做響應式 Banner 重排。
 * 排版規則只用相對比例與錨點；像素僅在呼叫 PS Transform API 時由「比例 × 畫布」換算。
 */
async function bannerResizer1(targetWidth, targetHeight, masterSize) {
  await core.executeAsModal(
    async () => {
      await applyBannerLayout(
        app.activeDocument,
        targetWidth,
        targetHeight,
        masterSize,
      );
    },
    { commandName: "Banner 重新排版" },
  );
}

function listBannerLayersBottomToTop(master, sourceLayers) {
  const wantedIds = new Set(
    BANNER_LAYER_NAMES.map((name) => sourceLayers[name].id),
  );
  const topToBottom = [];
  for (const layer of listLayers(master)) {
    if (wantedIds.has(layer.id)) {
      topToBottom.push(layer);
    }
  }

  const foundIds = new Set(topToBottom.map((layer) => layer.id));
  for (const name of BANNER_LAYER_NAMES) {
    if (!foundIds.has(sourceLayers[name].id)) {
      topToBottom.push(sourceLayers[name]);
    }
  }

  // UXP layers[0] 為堆疊最上層；複製到新檔時後貼上的會在更上面，故改由下而上
  return topToBottom.slice().reverse();
}

async function createBannerCanvasFromMaster(
  master,
  sourceLayers,
  width,
  height,
) {
  const newDoc = await app.createDocument({
    width,
    height,
    resolution: 72,
    mode: constants.NewDocumentMode.RGB,
    fill: constants.DocumentFill.WHITE,
    name: `${width}x${height}`,
  });

  const bottomToTop = listBannerLayersBottomToTop(master, sourceLayers);
  for (const layer of bottomToTop) {
    await master.duplicateLayers([layer], newDoc);
  }

  app.activeDocument = newDoc;
  return newDoc;
}

const MCD_SMART_LAYER_NAMES = [
  "$BG",
  "$Product",
  "$Headline",
  "$Logo",
  "$Thumb",
  "$CTA",
];
const MCD_POSITION_ELEMENT_NAMES = [
  "$Logo",
  "$Headline",
  "$Product",
  "$Thumb",
  "$CTA",
];
// 面板可選取的圖層；$BG 沒有設定值時自動 cover 鋪滿，拖拉或縮放後才記錄數值
const EDITABLE_ELEMENT_NAMES = [...MCD_POSITION_ELEMENT_NAMES, "$BG"];
const SPEC_KEYS = ["leftPercent", "topPercent", "widthPercent"];
// 面板欄位：高度% 可留空（不限高度，高度隨圖層比例）
const FIELD_KEYS = [...SPEC_KEYS, "heightPercent", "rotation"];
const ROTATION_STEP = 1;
const ROTATION_SNAP = 15;
const ROTATE_HANDLE_SIZE = 20;
const ROTATE_HANDLE_GAP = 8;

// 角度（度，順時針為正，跟 Photoshop 一樣）整理成 -180～180
function normalizeAngle(deg) {
  let n = Number(deg) % 360;
  if (n > 180) {
    n -= 360;
  } else if (n <= -180) {
    n += 360;
  }
  return Math.round(n * 100) / 100 || 0;
}
const ALIGN_X = { left: 0, center: 0.5, right: 1 };
const ALIGN_Y = { top: 0, middle: 0.5, bottom: 1 };

// 內建樣板：module.json 第一次建立時會以此當第 0 筆模板（builtin: true）。
const BUILTIN_RESIZE_VALUES = {
  width: 1200,
  height: 629,
  variants: [
    {
      outputDocument: "左字右圖.psd",
      elements: {
        $Logo: {
          leftPercent: 4.0,
          topPercent: 4.45,
          widthPercent: 18.33,
        },
        $Headline: {
          leftPercent: 3.33,
          topPercent: 16.69,
          widthPercent: 50.83,
        },
        $Product: {
          leftPercent: 48.75,
          topPercent: 13.51,
          widthPercent: 49.17,
        },
        $Thumb: {
          leftPercent: 3.75,
          topPercent: 69.95,
          widthPercent: 35.83,
        },
        $CTA: {
          leftPercent: 3.75,
          topPercent: 83.47,
          widthPercent: 43.33,
        },
      },
    },
    {
      outputDocument: "全部置中.psd",
      elements: {
        $Logo: {
          leftPercent: 3.33,
          topPercent: 4.45,
          widthPercent: 17.5,
        },
        $Headline: {
          leftPercent: 21.67,
          topPercent: 11.13,
          widthPercent: 56.67,
        },
        $Product: {
          leftPercent: 22.5,
          topPercent: 41.34,
          widthPercent: 54.92,
        },
        $Thumb: {
          leftPercent: 2.92,
          topPercent: 79.49,
          widthPercent: 25.0,
        },
        $CTA: {
          leftPercent: 60.83,
          topPercent: 87.44,
          widthPercent: 37.5,
        },
      },
    },
    {
      outputDocument: "左圖右字.psd",
      elements: {
        $Logo: {
          leftPercent: 76.67,
          topPercent: 4.45,
          widthPercent: 18.33,
        },
        $Headline: {
          leftPercent: 48.75,
          topPercent: 15.1,
          widthPercent: 48.75,
        },
        $Product: {
          leftPercent: 0.83,
          topPercent: 21.46,
          widthPercent: 54.17,
        },
        $Thumb: {
          leftPercent: 57.5,
          topPercent: 62.0,
          widthPercent: 37.08,
        },
        $CTA: {
          leftPercent: 56.67,
          topPercent: 78.7,
          widthPercent: 40.0,
        },
      },
    },
  ],
};

// 新增版型時各圖層的預設值（全部置中）
const DEFAULT_VARIANT_ELEMENTS = {
  $Logo: { leftPercent: 3.33, topPercent: 4.45, widthPercent: 17.5 },
  $Headline: { leftPercent: 21.67, topPercent: 11.13, widthPercent: 56.67 },
  $Product: { leftPercent: 22.5, topPercent: 41.34, widthPercent: 54.92 },
  $Thumb: { leftPercent: 2.92, topPercent: 79.49, widthPercent: 25.0 },
  $CTA: { leftPercent: 60.83, topPercent: 87.44, widthPercent: 37.5 },
};

const DEFAULT_TEMPLATE_NAME = "預設";
// 舊版設定檔：第一次建立 module.json 時會套進內建樣板，避免使用者調過的數值遺失
const LEGACY_SETTINGS_FILE = "resize-1200x629-settings.json";
const MODULE_FILE_NAME = "module.json";
const MODULE_FOLDER_TOKEN_KEY = "bannerResizer.moduleFolderToken";

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function roundTo(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}`
  );
}

function stripExtension(fileName) {
  return String(fileName || "").replace(/\.[^.]+$/, "");
}

function toPsdFileName(name) {
  return /\.psd$/i.test(name) ? name : `${name}.psd`;
}

function isSameVariantName(a, b) {
  return toPsdFileName(a).toLowerCase() === toPsdFileName(b).toLowerCase();
}

// ---------- module.json：各 PSD 模板的排版狀態 ----------
//
// {
//   "templates": [
//     {
//       "name": "mcd-coupon-202609281410",
//       "source": { "fileName": "mcd-coupon.psd", "path": "..." },
//       "values": {
//         "width": 1200, "height": 629,
//         "variants": [{ "outputDocument": "上圖下字", "elements": { "$Logo": {...}, ... } }]
//       }
//     }
//   ]
// }

function normalizeFrameOptions(src, out) {
  const h = Number(src.heightPercent);
  if (src.heightPercent != null && Number.isFinite(h) && h > 0) {
    out.heightPercent = h;
  }
  // 套圖：換上的圖在框內置中
  if (src.centered === true) {
    out.centered = true;
  }
  // 這個樣板不顯示這個圖層
  if (src.hidden === true) {
    out.hidden = true;
  }
  // 舊的「拉伸填滿框」勾選（stretch: true）不再讀入：一律等比放入
  // 放進框的方式（等比放入／裁切填滿）；沒設定時依圖層名稱決定，見 fitModeOf
  if (FIT_MODES.includes(src.fit) && out.heightPercent > 0) {
    out.fit = src.fit;
  }
  const rotation = normalizeAngle(src.rotation);
  if (Number.isFinite(rotation) && rotation) {
    out.rotation = rotation;
  }
  return out;
}

function normalizeElements(raw) {
  const out = {};
  for (const name of MCD_POSITION_ELEMENT_NAMES) {
    // 已有只差大小寫的同名圖層（例如 $Logo）而沒有這個固定名稱（$LOGO）：補成隱藏，
    // 不能補成預設位置（會變成畫面上多一個顯示中的 Logo）
    if (
      !(raw && raw[name]) &&
      Object.keys(raw || {}).some(
        (key) => key !== name && sameLayerName(key, name),
      )
    ) {
      out[name] = {
        leftPercent: 0,
        topPercent: 0,
        widthPercent: 10,
        hidden: true,
      };
      continue;
    }
    const src = raw && raw[name] ? raw[name] : {};
    out[name] = {};
    for (const key of SPEC_KEYS) {
      const n = Number(src[key]);
      out[name][key] = Number.isFinite(n)
        ? n
        : DEFAULT_VARIANT_ELEMENTS[name][key];
    }
    normalizeFrameOptions(src, out[name]);
  }
  const bg = raw && raw.$BG;
  if (bg && SPEC_KEYS.every((key) => Number.isFinite(Number(bg[key])))) {
    out.$BG = {};
    for (const key of SPEC_KEYS) {
      out.$BG[key] = Number(bg[key]);
    }
    normalizeFrameOptions(bg, out.$BG);
  }
  // 套圖自訂的圖層（圖層「編輯」新增的名稱）
  for (const name of Object.keys(raw || {})) {
    const src = raw[name];
    if (out[name] || name === "$BG" || !src || typeof src !== "object") {
      continue;
    }
    if (SPEC_KEYS.every((key) => Number.isFinite(Number(src[key])))) {
      out[name] = {};
      for (const key of SPEC_KEYS) {
        out[name][key] = Number(src[key]);
      }
      normalizeFrameOptions(src, out[name]);
    }
  }
  hideOverlappingDuplicates(out);
  return out;
}

// ---------- 預設的圖層前後順序（沒在面板調過「層級」時用） ----------
// 數字越大越上面：$Logo > $Headline > $Subhead > 價格／標章／網址／按鈕／小圖… > $Product > $BG（固定最底）
// 編號不影響（$Headline2 同 $Headline）；同一級照母版 PSD 原本的上下順序；沒列到的圖層放在中間那一級
const LAYER_STACK_RANK = {
  $Product: 1,
  $Model: 1,
  $Deco: 2,
  $Frame: 2,
  $Thumb: 3,
  $CTA: 3,
  $URL: 3,
  $Badge: 3,
  $Price: 3,
  $PriceOld: 3,
  $Promo: 3,
  $Code: 3,
  $Countdown: 3,
  $QR: 3,
  $AppBadge: 3,
  $Body: 3,
  $Feature: 3,
  $Date: 3,
  $Legal: 3,
  $Subhead: 4,
  $Tagline: 4,
  $Headline: 5,
  $Logo: 6,
};
const DEFAULT_STACK_RANK = 3;

function layerStackRank(name) {
  const base = String(name || "").replace(/\d+$/, "");
  const key = Object.keys(LAYER_STACK_RANK).find((item) =>
    sameLayerName(item, base),
  );
  return key ? LAYER_STACK_RANK[key] : DEFAULT_STACK_RANK;
}

// names 由下往上排；masterOrder（母版由下往上的名稱）決定同一級的先後
function defaultLayerOrder(names, masterOrder = []) {
  const position = (name) => {
    const i = masterOrder.findIndex((item) => sameLayerName(item, name));
    return i >= 0 ? i : masterOrder.length + names.indexOf(name);
  };
  return names
    .slice()
    .sort(
      (a, b) =>
        layerStackRank(a) - layerStackRank(b) || position(a) - position(b),
    );
}

// 同一類只會出現一個的圖層：編號的（$Headline2…）跟沒編號的（$Headline）同時顯示時一定在不同位置、不會碰到。
// 兩個框重疊＝多餘的（例如上傳 PSD 時忘了刪的 $Headline2）：把編號的那個設成隱藏
const NO_OVERLAP_FAMILIES = ["$Headline"];

function framesOverlap(a, b) {
  if (!(Number(a.heightPercent) > 0) || !(Number(b.heightPercent) > 0)) {
    return false; // 沒有高度量不出範圍，不判斷
  }
  const overlapX =
    Math.min(a.leftPercent + a.widthPercent, b.leftPercent + b.widthPercent) -
    Math.max(a.leftPercent, b.leftPercent);
  const overlapY =
    Math.min(a.topPercent + a.heightPercent, b.topPercent + b.heightPercent) -
    Math.max(a.topPercent, b.topPercent);
  return overlapX > 0 && overlapY > 0;
}

function hideOverlappingDuplicates(elements) {
  NO_OVERLAP_FAMILIES.forEach((family) => {
    const names = Object.keys(elements).filter((name) =>
      sameLayerName(name.replace(/\d+$/, ""), family),
    );
    const main = names.find((name) => !/\d$/.test(name));
    const mainSpec = main && elements[main];
    if (!mainSpec || mainSpec.hidden) {
      return;
    }
    names
      .filter((name) => name !== main)
      .forEach((name) => {
        const spec = elements[name];
        if (spec && !spec.hidden && framesOverlap(mainSpec, spec)) {
          spec.hidden = true;
        }
      });
  });
  return elements;
}

// 沒有設定值的圖層（例如新增的套圖圖層）用的預設框
function defaultSpecFor(name) {
  return deepClone(
    DEFAULT_VARIANT_ELEMENTS[name] || {
      leftPercent: 10,
      topPercent: 10,
      widthPercent: 30,
    },
  );
}

// ---------- 框 + 等比放入 ----------
//
// 每個圖層的設定是一個「框」：靠左% / 靠上% / 寬度% / 高度%（可不限）。
// 圖層等比縮放到剛好放進框內（contain），再依對齊方式放在框內。
// 高度% 不限時，圖層寬度等於框寬、高度隨圖層比例（與舊版行為相同）。

function hasFrameHeight(spec) {
  return Number.isFinite(spec.heightPercent) && spec.heightPercent > 0;
}

// 圖層在框內的位置自動決定（只有設定了高度% 且圖層被縮小時才看得出來）：
// 框中心偏左靠左、偏右靠右、其餘置中；垂直一律置中（換成比例不同的真實素材時上下留白平均）
function resolveAlign(name, spec) {
  if (spec.centered) {
    return { alignX: "center", alignY: "middle" };
  }
  const center = spec.leftPercent + spec.widthPercent / 2;
  return {
    alignX: center < 40 ? "left" : center > 60 ? "right" : "center",
    alignY: "middle",
  };
}

/**
 * 算出圖層放進框後的實際位置（皆為畫布百分比）。
 * aspectPercent = 圖層高% ÷ 圖層寬%（已含畫布寬高比）。
 *   自然高度 = 寬度% × aspectPercent
 *   縮放     = 有框高且自然高度超過框高 ? 框高 ÷ 自然高度 : 1
 *   位置     = 框起點 + (框尺寸 − 圖層尺寸) × 對齊比例（0 / 0.5 / 1）
 */
// 圖層放進框的方式：
//   contain 等比放入（整個圖層看得到，可能留白）
//   cover   裁切填滿（等比放大蓋滿框，框外裁掉；適合照片）
// 沒有「拉伸」：圖層不能為了符合框而變形。舊模板存的 "stretch" 當成沒選過（依圖層名稱，都是等比放入）
const FIT_MODES = ["contain", "cover"];

// 各圖層名稱的預設填滿方式（見 README「圖層命名規定」）；編號不影響（$Product2 同 $Product），舊名稱（$Subtext、$SM…）同新名稱
//   cover   裁切填滿：商品圖、人物、小圖，吃滿框不變形（$Product 主視覺常整張含文案，裁掉會少內容，所以用等比放入）
//   contain 等比放入：不能變形、不能被切的（文字類、Logo、按鈕、標章、QR）
// 沒列到的圖層一律等比放入
const DEFAULT_FIT_BY_NAME = {
  // 視覺類
  $Product: "contain",
  $Model: "cover",
  $Thumb: "cover",
  $Deco: "contain",
  $Frame: "contain",
  // 品牌類
  $Logo: "contain",
  $Tagline: "contain",
  // 文字類
  $Headline: "contain",
  $Subhead: "contain",
  $Body: "contain",
  $Feature: "contain",
  $Date: "contain",
  $Legal: "contain",
  // 價格與促銷類
  $Price: "contain",
  $PriceOld: "contain",
  $Badge: "contain",
  $Promo: "contain",
  $Code: "contain",
  $Countdown: "contain",
  // 行動類
  $CTA: "contain",
  $QR: "contain",
  $URL: "contain",
  $AppBadge: "contain",
};

function defaultFitFor(name) {
  const base = String(name || "").replace(/\d+$/, "");
  const key = Object.keys(DEFAULT_FIT_BY_NAME).find((item) =>
    sameLayerName(item, base),
  );
  return key ? DEFAULT_FIT_BY_NAME[key] : "contain";
}

// 有在面板選過（spec.fit）就照選的；沒選過依圖層名稱的預設（DEFAULT_FIT_BY_NAME）。
// 舊資料的「拉伸填滿框」勾選（spec.stretch）不再當成拉伸。要有框高才能裁切
function fitModeOf(name, spec) {
  if (name === "$BG" || !hasFrameHeight(spec)) {
    return "contain";
  }
  return FIT_MODES.includes(spec.fit) ? spec.fit : defaultFitFor(name);
}

// 模板裡已經不會有拉伸的圖層（見 FIT_MODES），一律是 false；拉伸的畫法還留在程式裡，要恢復時加回 FIT_MODES 就好
function isStretched(name, spec) {
  return fitModeOf(name, spec) === "stretch";
}

function isCovered(name, spec) {
  return fitModeOf(name, spec) === "cover";
}

// 框本身（%）
function frameRectOf(spec) {
  return {
    left: spec.leftPercent,
    top: spec.topPercent,
    width: spec.widthPercent,
    height: spec.heightPercent,
  };
}

// $BG 的設定是不是「當時為了鋪滿畫布自動算出來的放大」：比 100% 寬、左右置中、貼齊上緣。
// 倍率是跟著當時那張背景的比例算的，換了背景就不對（例如 640x100 的背景在 300x600 會存成 1280%，
// 換成 300x600 的背景還放大 12.8 倍，只看得到中間一小塊）→ 當成沒調過，每次依目前的背景重算
function isAutoCoverSpec(spec) {
  return (
    spec.widthPercent > 100 &&
    Math.abs(spec.topPercent) < 0.02 &&
    Math.abs(spec.leftPercent - (100 - spec.widthPercent) / 2) < 0.02
  );
}

const AUTO_COVER = { leftPercent: 0, topPercent: 0, widthPercent: 100 };

function fitInFrame(name, spec, aspectPercent) {
  if (name === "$BG" && isAutoCoverSpec(spec)) {
    spec = { ...spec, ...AUTO_COVER };
  }
  if (isStretched(name, spec)) {
    return frameRectOf(spec);
  }
  if (isCovered(name, spec) && aspectPercent > 0) {
    // 等比放大到寬、高都蓋滿框，置中；超出框的部分預覽和產出都會裁掉
    const naturalHeight = spec.widthPercent * aspectPercent;
    const scale = Math.max(1, spec.heightPercent / naturalHeight);
    const width = spec.widthPercent * scale;
    const height = naturalHeight * scale;
    return {
      left: spec.leftPercent + (spec.widthPercent - width) / 2,
      top: spec.topPercent + (spec.heightPercent - height) / 2,
      width,
      height,
    };
  }
  const isBackground = name === "$BG";
  const framed = !isBackground && hasFrameHeight(spec);
  const naturalHeight = spec.widthPercent * aspectPercent;
  const limited = framed && naturalHeight > spec.heightPercent;
  const scale = limited ? spec.heightPercent / naturalHeight : 1;
  const width = spec.widthPercent * scale;
  const height = naturalHeight * scale;
  const frameHeight = framed ? spec.heightPercent : height;
  const { alignX, alignY } = resolveAlign(name, spec);
  const rect = {
    left: spec.leftPercent + (spec.widthPercent - width) * ALIGN_X[alignX],
    top: spec.topPercent + (frameHeight - height) * ALIGN_Y[alignY],
    width,
    height,
  };
  return isBackground ? coverBackgroundRect(rect) : rect;
}

/**
 * $BG 永遠滿版，不露出白邊：
 *   1. 太小就以中心等比放大到蓋滿畫布：倍率 = max(1, 100 ÷ 寬%, 100 ÷ 高%)
 *   2. 位置夾在 [100 − 寬%, 0]、[100 − 高%, 0] 之間
 */
function coverBackgroundRect(rect) {
  if (!(rect.width > 0 && rect.height > 0)) {
    return rect;
  }
  const factor = Math.max(1, 100 / rect.width, 100 / rect.height);
  const width = rect.width * factor;
  const height = rect.height * factor;
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  return {
    left: clampNumber(centerX - width / 2, 100 - width, 0),
    top: clampNumber(centerY - height / 2, 100 - height, 0),
    width,
    height,
  };
}

// 圖層前後順序（由下往上，不含固定在最底的 $BG）；需剛好是五個元件各一次，否則視為未設定
function normalizeLayerOrder(raw) {
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === "string")) {
    return null;
  }
  // 五個元件各一次，另外可以有「新增文字」加的 $TEXT1…
  const names = new Set(raw);
  const valid =
    names.size === raw.length &&
    MCD_POSITION_ELEMENT_NAMES.every((name) =>
      raw.some((item) => sameLayerName(item, name)),
    );
  return valid ? raw.slice() : null;
}

function normalizeSavedDefault(raw) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !raw.elements ||
    typeof raw.elements !== "object"
  ) {
    return null;
  }
  const out = { elements: normalizeElements(raw.elements) };
  const order = normalizeLayerOrder(raw.order);
  if (order) {
    out.order = order;
  }
  const width = parsePositiveInt(raw.width);
  const height = parsePositiveInt(raw.height);
  if (width && height) {
    out.width = width;
    out.height = height;
  }
  return out;
}

function normalizeTemplate(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const values = raw.values && typeof raw.values === "object" ? raw.values : {};
  const variants = Array.isArray(values.variants) ? values.variants : [];
  return {
    ...raw,
    name: String(raw.name || "").trim(),
    values: {
      width: parsePositiveInt(values.width) || BUILTIN_RESIZE_VALUES.width,
      height: parsePositiveInt(values.height) || BUILTIN_RESIZE_VALUES.height,
      variants: variants.map((variant) => {
        const out = {
          outputDocument: String(
            (variant && variant.outputDocument) || "",
          ).trim(),
          elements: normalizeElements(variant && variant.elements),
        };
        const order = normalizeLayerOrder(variant && variant.order);
        if (order) {
          out.order = order;
        }
        if (variant && variant.independent === true) {
          out.independent = true;
        }
        const overrides = normalizeTextOverrides(
          variant && variant.textOverrides,
        );
        if (overrides) {
          out.textOverrides = overrides;
        }
        // 「調整版面尺寸」設定的這個樣板自己的尺寸（沒有就用模板的寬高）
        const width = parsePositiveInt(variant && variant.width);
        const height = parsePositiveInt(variant && variant.height);
        if (width && height) {
          out.width = width;
          out.height = height;
        }
        // 「儲存預設值」存下的數值：「還原預設值」會回到這組
        const saved = normalizeSavedDefault(variant && variant.savedDefault);
        if (saved) {
          out.savedDefault = saved;
        }
        return out;
      }),
    },
  };
}

/**
 * 去掉 JSON 裡的 // 與 /* *\/ 註解、物件與陣列結尾多的逗號（字串內不動），
 * 讓手寫或從對話複製的 JSON 也能匯入
 */
function stripJsonComments(text) {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next || "";
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * 「新增模板(json)」：從匯入的 JSON 取出要新增的 Resize 模板。
 * 接受：單一模板 { name, values }、模板陣列、整份 module.json（{ resize: { templates } }）。
 * 不帶 source（沒有樣板 PSD，預覽與產出用「上傳真實素材」），也不匯入內建「預設」。
 * JSON 沒寫到的舊固定圖層（$HEAD、$PROD、$CTA…）一律隱藏，避免出現不在設計裡的圖層。
 */
/**
 * 匯入的圖層也可以直接寫像素：{ "x", "y", "width", "height" }（相對於這個版型的畫布寬高），
 * 匯入時換算成 leftPercent／topPercent／widthPercent／heightPercent。同時寫了百分比的以百分比為準
 */
function pxSpecToPercent(spec, canvasW, canvasH) {
  if (!spec || typeof spec !== "object" || !(canvasW > 0) || !(canvasH > 0)) {
    return spec;
  }
  const { x, y, width, height, ...rest } = spec;
  const out = { ...rest };
  const pct = (value, total) =>
    Math.round((Number(value) / total) * 10000) / 100;
  if (out.leftPercent == null && Number.isFinite(Number(x))) {
    out.leftPercent = pct(x, canvasW);
  }
  if (out.topPercent == null && Number.isFinite(Number(y))) {
    out.topPercent = pct(y, canvasH);
  }
  if (out.widthPercent == null && Number(width) > 0) {
    out.widthPercent = pct(width, canvasW);
  }
  if (out.heightPercent == null && Number(height) > 0) {
    out.heightPercent = pct(height, canvasH);
  }
  return out;
}

function templatesFromImportedJson(data) {
  let list;
  if (Array.isArray(data)) {
    list = data;
  } else if (data && data.resize && Array.isArray(data.resize.templates)) {
    list = data.resize.templates;
  } else if (data && Array.isArray(data.templates)) {
    list = data.templates;
  } else {
    list = [data];
  }
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || raw.builtin) {
      continue;
    }
    const values = raw.values;
    const name = String(raw.name || "").trim();
    if (
      !name ||
      !values ||
      !Array.isArray(values.variants) ||
      !values.variants.length
    ) {
      continue;
    }
    const variants = values.variants
      .filter(
        (variant) =>
          variant && variant.elements && typeof variant.elements === "object",
      )
      .map((variant) => {
        const canvasW = Number(variant.width) || Number(values.width) || 0;
        const canvasH = Number(variant.height) || Number(values.height) || 0;
        const elements = {};
        Object.keys(variant.elements).forEach((layerName) => {
          const spec = pxSpecToPercent(
            variant.elements[layerName],
            canvasW,
            canvasH,
          );
          // 匯入時不管 JSON 寫什麼 fit，一律依圖層名稱的預設（DEFAULT_FIT_BY_NAME），需要時再到面板改；
          // $BG 本來就自動滿版
          if (spec && typeof spec === "object") {
            delete spec.fit;
          }
          elements[layerName] = spec;
        });
        hideOverlappingDuplicates(elements); // 例如 AI 把 $Headline2 疊在 $Headline 上
        for (const fixed of MCD_POSITION_ELEMENT_NAMES) {
          // 已有只差大小寫的同名圖層（例如 JSON 寫 $Logo）就不補 $LOGO，免得兩個名稱對到同一個 PSD 圖層
          if (
            !Object.keys(elements).some((name) => sameLayerName(name, fixed))
          ) {
            elements[fixed] = {
              leftPercent: 0,
              topPercent: 0,
              widthPercent: 10,
              hidden: true,
            };
          }
        }
        // 匯入的數值就是這個樣板的預設值：「還原預設值」回到 JSON 的位置，
        // 不會改用真實素材或母版 PSD 裡的圖層位置（已經有存過的就保留）
        const savedDefault = variant.savedDefault || {
          elements: deepClone(elements),
          ...(Number(variant.width) > 0 && Number(variant.height) > 0
            ? { width: Number(variant.width), height: Number(variant.height) }
            : {}),
        };
        return { ...variant, elements, savedDefault };
      });
    if (!variants.length) {
      continue;
    }
    const { source: _source, builtin: _builtin, ...rest } = raw;
    const template = normalizeTemplate({
      ...rest,
      name,
      values: { ...values, variants },
    });
    if (template) {
      out.push(template);
    }
  }
  return out;
}

/**
 * 獨立樣板自己的文字（不改 PSD、不影響其他樣板）：
 *   textOverrides: { "$Body": { texts: ["第一個文字圖層", …], style: { font, size, color, align } } }
 * texts 依圖層裡文字圖層由上往下的順序；style 套到該圖層所有文字圖層。
 */
function normalizeTextOverrides(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const out = {};
  Object.keys(raw).forEach((name) => {
    const item = raw[name];
    if (!item || typeof item !== "object") {
      return;
    }
    const entry = {};
    if (Array.isArray(item.texts)) {
      entry.texts = item.texts.map((text) => String(text == null ? "" : text));
    }
    if (item.style && typeof item.style === "object") {
      const style = {};
      if (item.style.font) {
        style.font = String(item.style.font);
      }
      const size = Number(item.style.size);
      if (size > 0) {
        style.size = size;
      }
      const color = String(item.style.color || "");
      if (/^#?[0-9a-f]{6}$/i.test(color)) {
        style.color = `#${color.replace("#", "").toUpperCase()}`;
      }
      if (["left", "center", "right"].includes(item.style.align)) {
        style.align = item.style.align;
      }
      if (["horizontal", "vertical"].includes(item.style.orientation)) {
        style.orientation = item.style.orientation;
      }
      if (Object.keys(style).length) {
        entry.style = style;
      }
    }
    if (entry.texts || entry.style) {
      out[name] = entry;
    }
  });
  return Object.keys(out).length ? out : null;
}

// 勾選「獨立」的 Resize 樣板：文字與圖層大小自己設定，不和其他樣板共用／同步
function isIndependentVariant(variant) {
  return Boolean(variant && variant.independent);
}

// 樣板自己的版面尺寸，沒設定就用模板的寬高
function variantCanvasSize(values, variant) {
  if (variant && variant.width > 0 && variant.height > 0) {
    return { width: variant.width, height: variant.height };
  }
  return { width: values.width, height: values.height };
}

function newDraftVariant() {
  return { outputDocument: "", elements: deepClone(DEFAULT_VARIANT_ELEMENTS) };
}

async function readLegacyResizeSettings() {
  try {
    const folder = await localFileSystem.getDataFolder();
    const file = await folder.getEntry(LEGACY_SETTINGS_FILE);
    return JSON.parse(await file.read());
  } catch (_error) {
    return null;
  }
}

function applyLegacyResizeSettings(values, saved) {
  if (!saved || typeof saved !== "object") {
    return;
  }
  for (const variant of values.variants) {
    const savedVariant = saved[variant.outputDocument];
    if (!savedVariant) {
      continue;
    }
    for (const name of MCD_POSITION_ELEMENT_NAMES) {
      const savedSpec = savedVariant[name];
      if (!savedSpec) {
        continue;
      }
      for (const key of SPEC_KEYS) {
        if (Number.isFinite(savedSpec[key])) {
          variant.elements[name][key] = savedSpec[key];
        }
      }
    }
  }
}

async function createBuiltinTemplate() {
  const values = deepClone(BUILTIN_RESIZE_VALUES);
  applyLegacyResizeSettings(values, await readLegacyResizeSettings());
  return { name: DEFAULT_TEMPLATE_NAME, builtin: true, values };
}

const moduleStore = {
  ready: false,
  folder: null,
  templates: [],
  // 套圖分頁的模板，與 Resize 的 templates 分開
  applyTemplates: [],
  // 套圖可用的圖層名稱（圖層「編輯」視窗可新增／改名／刪除）
  applyLayers: null,
  // 套圖時 PSD 必須有的圖層（圖層「編輯」視窗勾選）；未設定時六個都必須
  applyRequiredLayers: MCD_SMART_LAYER_NAMES.slice(),
  reference: null,
  listeners: [],
};

function onModuleStoreChanged(listener) {
  moduleStore.listeners.push(listener);
}

function notifyModuleStoreChanged(source) {
  for (const listener of moduleStore.listeners) {
    listener(source);
  }
}

function readStoredFolderToken() {
  try {
    return localStorage.getItem(MODULE_FOLDER_TOKEN_KEY);
  } catch (_error) {
    return null;
  }
}

function writeStoredFolderToken(token) {
  try {
    localStorage.setItem(MODULE_FOLDER_TOKEN_KEY, token);
  } catch (_error) {
    // 無法記住資料夾，下次開啟再詢問
  }
}

async function restoreModuleFolder() {
  const token = readStoredFolderToken();
  if (!token) {
    return null;
  }
  try {
    return await localFileSystem.getEntryForPersistentToken(token);
  } catch (_error) {
    return null;
  }
}

async function pickModuleFolder() {
  const folder = await localFileSystem.getFolder();
  if (!folder) {
    return null;
  }
  try {
    writeStoredFolderToken(await localFileSystem.createPersistentToken(folder));
  } catch (_error) {
    // 同上
  }
  return folder;
}

async function readModuleFile(folder) {
  let file;
  try {
    file = await folder.getEntry(MODULE_FILE_NAME);
  } catch (_error) {
    return null;
  }
  // 解析失敗直接丟錯，不以預設值覆寫使用者的檔案
  const data = unpackModuleData(JSON.parse(await file.read()));
  return {
    templates: Array.isArray(data.templates) ? data.templates : [],
    applyTemplates: Array.isArray(data.applyTemplates)
      ? data.applyTemplates
      : [],
    applyLayers: normalizeApplyLayers(data.applyLayers),
    applyRequiredLayers: normalizeRequiredLayers(
      data.applyRequiredLayers,
      normalizeApplyLayers(data.applyLayers),
    ),
    reference: normalizeReference(data.reference),
  };
}

/**
 * module.json 的格式：
 *   {
 *     "resize":    { "templates": [Resize 模板…], "reference": {比例基準} },
 *     "image-set": [套圖模板…],
 *     "image-set-layers": { "layers": [套圖圖層清單], "required": [必選圖層] }
 *   }
 * 舊版（templates / applyTemplates / applyLayers / applyRequiredLayers / reference 放在最外層）
 * 一樣讀得進來，下次存檔時改寫成新格式。
 */
function unpackModuleData(data) {
  const source = data && typeof data === "object" ? data : {};
  const resize = source.resize;
  const resizeObject =
    resize && typeof resize === "object" && !Array.isArray(resize)
      ? resize
      : null;
  const layerSettings =
    source["image-set-layers"] && typeof source["image-set-layers"] === "object"
      ? source["image-set-layers"]
      : {};
  let templates = source.templates;
  if (resizeObject) {
    templates = resizeObject.templates;
  } else if (Array.isArray(resize)) {
    templates = resize;
  }
  return {
    templates,
    reference:
      resizeObject && resizeObject.reference
        ? resizeObject.reference
        : source.reference,
    applyTemplates: Array.isArray(source["image-set"])
      ? source["image-set"]
      : source.applyTemplates,
    applyLayers:
      layerSettings.layers !== undefined
        ? layerSettings.layers
        : source.applyLayers,
    applyRequiredLayers:
      layerSettings.required !== undefined
        ? layerSettings.required
        : source.applyRequiredLayers,
  };
}

// 預覽時被貼齊到圖片的框（spec → { before: 原本的值, after: 貼齊後的值 }）。
// 使用者沒再改過（值還是貼齊後的）就照原值存檔
const SNAPPED_FRAMES = new WeakMap();

function serializeModuleFile() {
  return JSON.stringify(
    moduleFileContent(),
    function (_key, value) {
      const record =
        value && typeof value === "object" ? SNAPPED_FRAMES.get(value) : null;
      if (!record) {
        return value;
      }
      const untouched = Object.keys(record.after).every(
        (key) =>
          Math.abs((Number(value[key]) || 0) - record.after[key]) <= 0.0001,
      );
      if (!untouched) {
        return value;
      }
      const out = { ...value };
      Object.keys(record.before).forEach((key) => {
        if (record.before[key] === undefined) {
          delete out[key];
        } else {
          out[key] = record.before[key];
        }
      });
      return out;
    },
    2,
  );
}

function moduleFileContent() {
  const resize = { templates: moduleStore.templates };
  if (moduleStore.reference) {
    resize.reference = moduleStore.reference;
  }
  return {
    resize,
    "image-set": moduleStore.applyTemplates,
    "image-set-layers": {
      layers: applyLayerNames(),
      required: moduleStore.applyRequiredLayers,
    },
  };
}

function normalizeReference(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const out = { fileName: String(raw.fileName || DEFAULT_REFERENCE_FILE) };
  const widths = raw.widths;
  // 舊資料用舊名稱（$LOGO、$SM…）存的寬度，對到新名稱
  const widthOf = (name) =>
    widths ? Number(widths[matchLayerName(Object.keys(widths), name)]) : NaN;
  if (widths && MCD_POSITION_ELEMENT_NAMES.every((name) => widthOf(name) > 0)) {
    out.widths = {};
    MCD_POSITION_ELEMENT_NAMES.forEach((name) => {
      out.widths[name] = widthOf(name);
    });
  }
  return out;
}

async function saveModuleStore() {
  if (!moduleStore.folder) {
    const folder = await pickModuleFolder();
    if (!folder) {
      throw new Error("未選擇 module.json 存放資料夾。");
    }
    moduleStore.folder = folder;
  }
  const content = serializeModuleFile();
  const folder = moduleStore.folder;
  // 網路磁碟（例如 /Volumes/Group 的 SMB 公槽）上，UXP 覆寫檔案偶爾會回報
  // 「no such file or directory」但其實已經寫進去：出錯時讀回來比對，內容一樣就算成功
  const written = async () => {
    try {
      const entry = await folder.getEntry(MODULE_FILE_NAME);
      return (await entry.read()) === content;
    } catch (_error) {
      return false;
    }
  };
  let firstError = null;
  try {
    // 先直接寫入現有的 module.json（不刪掉重建）；還沒有這個檔才新建
    let file = null;
    try {
      file = await folder.getEntry(MODULE_FILE_NAME);
    } catch (_error) {
      file = null;
    }
    if (!file || !file.isFile) {
      file = await folder.createFile(MODULE_FILE_NAME, { overwrite: true });
    }
    await file.write(content);
    return;
  } catch (error) {
    firstError = error;
  }
  if (await written()) {
    return;
  }
  // 再試一次：用新建（覆寫）的方式
  try {
    const file = await folder.createFile(MODULE_FILE_NAME, { overwrite: true });
    await file.write(content);
    return;
  } catch (_error) {
    // 看下面讀回來的結果
  }
  if (await written()) {
    return;
  }
  throw firstError;
}

// ----- template_reference.json：給 AI 看的現有樣板版面（Prompt 情境三用） -----
// 跟 module.json 的 Resize 樣板同步產生：px（相對於各版型畫布）、新命名規範、$BG 不列、
// 匯入時自動補上的隱藏圖層不列；內建樣板和 samsung 開頭的模板（AI 產出的）略過
const REFERENCE_FILE_NAME = "template_reference.json";
const REFERENCE_NAME_CASE = {
  thumb: "Thumb",
  subhead: "Subhead",
  badge: "Badge",
  headline: "Headline",
  product: "Product",
  logo: "Logo",
};

function referenceLayerName(name) {
  const m = /^\$(.*?)(\d*)$/.exec(String(name));
  if (!m) {
    return String(name);
  }
  const key = LEGACY_LAYER_ALIASES[m[1].toLowerCase()] || m[1].toLowerCase();
  return `$${REFERENCE_NAME_CASE[key] || m[1]}${m[2]}`;
}

function isAutoFilledElement(spec) {
  return (
    spec.hidden &&
    !spec.heightPercent &&
    spec.leftPercent === 0 &&
    spec.topPercent === 0 &&
    spec.widthPercent === 10
  );
}

// pinnedOnly：只放「固定模板」（情境一當排版範本用，不要把 AI 產的新模板也當範本）
function buildTemplateReference({ pinnedOnly = false } = {}) {
  const templates = [];
  for (const template of moduleStore.templates || []) {
    if (
      !template ||
      template.builtin ||
      (pinnedOnly && !template.pinned) ||
      String(template.name).toLowerCase().startsWith("samsung")
    ) {
      continue;
    }
    const values = template.values || {};
    const entry = {
      name: template.name,
      width: values.width,
      height: values.height,
      variants: [],
    };
    for (const variant of values.variants || []) {
      const W = variant.width || values.width;
      const H = variant.height || values.height;
      const elements = {};
      for (const [name, spec] of Object.entries(variant.elements || {})) {
        if (sameLayerName(name, "$BG") || !spec || typeof spec !== "object") {
          continue;
        }
        if (isAutoFilledElement(spec)) {
          continue;
        }
        const key = referenceLayerName(name);
        const px = {
          x: Math.round(((spec.leftPercent || 0) * W) / 100),
          y: Math.round(((spec.topPercent || 0) * H) / 100),
          width: Math.round(((spec.widthPercent || 0) * W) / 100),
        };
        if (spec.heightPercent) {
          px.height = Math.round((spec.heightPercent * H) / 100);
        }
        if (spec.hidden) {
          px.hidden = true;
        }
        // 同一個圖層兩種寫法（$LOGO／$Logo）時保留顯示中的那個
        if (elements[key] && !elements[key].hidden && px.hidden) {
          continue;
        }
        elements[key] = px;
      }
      entry.variants.push({
        outputDocument: variant.outputDocument,
        width: W,
        height: H,
        elements,
      });
    }
    templates.push(entry);
  }
  return {
    說明: "現有 Resize 樣板的版面（px，相對於各版型畫布；$BG 一律滿版不列出；hidden 表示該版型隱藏這個圖層）。圖層名稱已照新命名規範（$Subhead、$Badge、$Thumb…）。",
    templates,
  };
}

// 下載 template_reference.json：複製存取資料夾裡的 template_reference.json（跟 module.json 放一起），
// 另存到使用者選的位置；資料夾裡沒有這個檔時改用 module.json 的樣板產生。取消回傳 null
// pinnedOnly（情境一）：不讀資料夾裡的舊檔，每次依目前 module.json 的固定模板重新產生
async function downloadTemplateReference({ pinnedOnly = false } = {}) {
  await ensureModuleStore();
  let text = null;
  let generated = false;
  if (pinnedOnly) {
    const reference = buildTemplateReference({ pinnedOnly: true });
    if (!reference.templates.length) {
      throw new Error(
        "還沒有固定模板：請先在「編輯」把排得好的模板勾成固定模板，再下載。",
      );
    }
    reference.說明 =
      "人工排好的固定模板版面，當排版結構的範本（px，相對於各版型畫布；$BG 一律滿版不列出；hidden 表示該版型隱藏這個圖層）。";
    text = JSON.stringify(reference, null, 2);
    generated = true;
  } else if (moduleStore.folder) {
    try {
      const entry = await moduleStore.folder.getEntry(REFERENCE_FILE_NAME);
      if (entry && entry.isFile) {
        text = await entry.read({ format: formats.utf8 });
      }
    } catch (_error) {
      // 資料夾裡沒有 template_reference.json
    }
  }
  if (text === null) {
    const reference = buildTemplateReference();
    if (!reference.templates.length) {
      throw new Error(
        "存取資料夾裡沒有 template_reference.json，module.json 也沒有可用的 Resize 樣板。",
      );
    }
    text = JSON.stringify(reference, null, 2);
    generated = true;
  }
  const file = await localFileSystem.getFileForSaving(REFERENCE_FILE_NAME, {
    types: ["json"],
  });
  if (!file) {
    return null;
  }
  await file.write(text, { format: formats.utf8 });
  return { file, generated };
}

async function loadModuleStore(folder) {
  const raw = await readModuleFile(folder);
  moduleStore.folder = folder;
  moduleStore.templates = ((raw && raw.templates) || [])
    .map(normalizeTemplate)
    .filter(Boolean);
  moduleStore.reference = raw ? raw.reference : null;
  moduleStore.applyTemplates = ((raw && raw.applyTemplates) || [])
    .map(normalizeApplyTemplate)
    .filter((template) => template && template.name);
  moduleStore.applyLayers = raw ? raw.applyLayers : APPLY_LAYER_NAMES.slice();
  moduleStore.applyRequiredLayers = raw
    ? raw.applyRequiredLayers
    : MCD_SMART_LAYER_NAMES.slice();
  if (!moduleStore.templates.length) {
    moduleStore.templates.push(await createBuiltinTemplate());
    await saveModuleStore();
  }
  moduleStore.ready = true;
  notifyModuleStoreChanged(null);
}

async function useInMemoryModuleStore() {
  // 沒有可用的 module.json：先用記憶體內的內建模板，儲存時會再詢問資料夾
  moduleStore.folder = null;
  moduleStore.templates = [await createBuiltinTemplate()];
  moduleStore.applyTemplates = [];
  moduleStore.ready = true;
  notifyModuleStoreChanged(null);
}

// Resize 面板藏起來，或圖層重製正在複製圖層（resizePreviewPaused）時：預覽先不在背景開 PSD，之後再補
let resizePreviewPaused = false;
function resizeViewHidden() {
  const view = document.getElementById("main-view-resize");
  return resizePreviewPaused || Boolean(view && view.style.display === "none");
}

// 同時有好幾個地方要用（一開啟就載入、AI工具匯入…）：共用同一次載入
let moduleStoreLoading = null;
function ensureModuleStore() {
  if (moduleStore.ready) {
    return Promise.resolve();
  }
  if (!moduleStoreLoading) {
    moduleStoreLoading = loadInitialModuleStore().finally(() => {
      moduleStoreLoading = null;
    });
  }
  return moduleStoreLoading;
}

async function loadInitialModuleStore() {
  await loadStoredMaterials(); // 上次收起來的素材，選到尺寸前要先準備好
  let folder = await restoreModuleFolder();
  if (!folder) {
    await app.showAlert(
      "請選擇 module.json 的存放資料夾（可選團隊共用資料夾）。",
    );
    folder = await pickModuleFolder();
  }
  if (!folder) {
    await useInMemoryModuleStore();
    return;
  }
  try {
    await loadModuleStore(folder);
  } catch (error) {
    if (isMissingPathError(error)) {
      // 上次的存取資料夾不見了：多半是公槽（/Volumes/…）沒連線，或資料夾被搬走
      await app.showAlert(
        `找不到上次的存取資料夾，可能是公槽還沒連線：\n${folder.nativePath || ""}\n\n` +
          `請先連上公槽後再 Reload 外掛；或按「變更存取資料夾」改用其他資料夾。\n` +
          `（在這之前的改動不會存進 module.json）`,
      );
    } else {
      await app.showAlert(`module.json 讀取失敗：${error.message || error}`);
    }
    await useInMemoryModuleStore();
  }
}

// ----- Excel 比對後待新增的尺寸（excelsizes.js 記下，匯入 JSON 時用來預勾「下載圖檔」） -----
const PENDING_EXCEL_SIZES_KEY = "bannerResizer.pendingExcelSizes";
const PENDING_SIZE_TOLERANCE_PX = 2;

function readPendingExcelSizes() {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_EXCEL_SIZES_KEY));
    return Array.isArray(saved)
      ? saved.filter((s) => s && s.w > 0 && s.h > 0)
      : [];
  } catch (_error) {
    return [];
  }
}

function writePendingExcelSizes(list) {
  try {
    localStorage.setItem(PENDING_EXCEL_SIZES_KEY, JSON.stringify(list));
  } catch (_error) {
    // 記不住就算了
  }
}

// 模板的尺寸：名稱開頭「寬x高」優先，沒有就用模板的寬高
function templateSizeOf(template) {
  const m = /^\s*(\d{2,5})\s*[xX×*＊✕]\s*(\d{2,5})/.exec(
    String((template && template.name) || ""),
  );
  if (m) {
    return { w: parseInt(m[1], 10), h: parseInt(m[2], 10) };
  }
  const values = (template && template.values) || {};
  return values.width > 0 && values.height > 0
    ? { w: values.width, h: values.height }
    : null;
}

// 從 list（剛匯入的模板）挑出尺寸符合待新增尺寸的，符合的尺寸從待新增清單拿掉；回傳挑到的模板
function takePendingExcelSizes(list) {
  let pending = readPendingExcelSizes();
  if (!pending.length) {
    return [];
  }
  const picked = [];
  list.forEach((template) => {
    const size = templateSizeOf(template);
    if (!size) {
      return;
    }
    const index = pending.findIndex(
      (p) =>
        Math.abs(p.w - size.w) <= PENDING_SIZE_TOLERANCE_PX &&
        Math.abs(p.h - size.h) <= PENDING_SIZE_TOLERANCE_PX,
    );
    if (index >= 0) {
      picked.push(template);
      pending = pending.filter((_p, i) => i !== index);
    }
  });
  writePendingExcelSizes(pending);
  return picked;
}

window.setPendingExcelSizes = (list) => writePendingExcelSizes(list || []);

// 檔案或資料夾不存在（例如網路磁碟沒掛載）
function isMissingPathError(error) {
  const text = String((error && (error.message || error.code)) || error || "");
  return /no such file|ENOENT|not found|does not exist/i.test(text);
}

async function changeModuleFolder() {
  const folder = await pickModuleFolder();
  if (!folder) {
    return;
  }
  try {
    await loadModuleStore(folder);
  } catch (error) {
    await app.showAlert(`module.json 讀取失敗：${error.message || error}`);
  }
}

// ---------- 母版 ----------

function findNamedLayer(container, name) {
  return (
    findLayerByName(container, name) ||
    findLayerByName(container, `${name} copy`) ||
    findLayerByName(container, `${name} 拷貝`)
  );
}

// 回傳找得到的 $ 圖層；required 內的圖層缺少時丟錯（Resize 需要全部六個，套圖依「必選」設定）
function requireMcdSmartLayers(
  container,
  required = MCD_SMART_LAYER_NAMES,
  names = MCD_SMART_LAYER_NAMES,
) {
  const layers = {};
  const missing = [];
  for (const name of names) {
    const layer = findNamedLayer(container, name);
    if (layer) {
      layers[name] = layer;
    } else if (required.includes(name)) {
      missing.push(name);
    }
  }
  if (missing.length) {
    throw new Error(`母版缺少圖層（智慧型物件）：${missing.join(", ")}`);
  }
  return layers;
}

function getMcdSourceContainer(
  doc,
  required = MCD_SMART_LAYER_NAMES,
  names = MCD_SMART_LAYER_NAMES,
) {
  const boards = listArtboards(doc);
  for (const board of boards) {
    try {
      const found = requireMcdSmartLayers(board, required, names);
      // 沒有必要圖層時：第一個含有任一 $ 圖層的工作區域
      if (required.length || Object.keys(found).length) {
        return board;
      }
    } catch (_error) {
      // 不完整的工作區域略過，改找下一層或整份文件
    }
  }
  return doc;
}

function listMcdLayersBottomToTop(container, sourceLayers) {
  const names = Object.keys(sourceLayers);
  const wantedIds = new Set(names.map((name) => sourceLayers[name].id));
  const topToBottom = [];

  function walk(node) {
    for (const layer of listLayers(node)) {
      if (wantedIds.has(layer.id)) {
        topToBottom.push(layer);
      }
      if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  }

  walk(container);

  const foundIds = new Set(topToBottom.map((layer) => layer.id));
  for (const name of names) {
    if (!foundIds.has(sourceLayers[name].id)) {
      topToBottom.push(sourceLayers[name]);
    }
  }

  return topToBottom.slice().reverse();
}

async function createMcdDocumentFromMaster(
  master,
  sourceLayers,
  name,
  width,
  height,
  layerOrder,
) {
  const newDoc = await app.createDocument({
    width,
    height,
    resolution: 72,
    mode: constants.NewDocumentMode.RGB,
    fill: constants.DocumentFill.WHITE,
    name,
  });

  // 後複製的圖層會疊在上面：有指定層級就照「$BG + 樣板順序」由下往上複製，否則沿用母版順序
  // （層級裡沒有的圖層，例如之後才新增的文字，放在最上面）
  const others = Object.keys(sourceLayers).filter(
    (layerName) =>
      layerName !== "$BG" && !(layerOrder || []).includes(layerName),
  );
  let bottomToTop;
  if (layerOrder) {
    bottomToTop = ["$BG", ...layerOrder, ...others]
      .map((layerName) => sourceLayers[layerName])
      .filter(Boolean);
  } else {
    // 沒調過層級：依圖層類型的預設前後順序（跟預覽一樣），同一級照母版順序；$BG 固定最底
    const fromMaster = listMcdLayersBottomToTop(
      getMcdSourceContainer(master, [], Object.keys(sourceLayers)),
      sourceLayers,
    );
    const masterNames = fromMaster
      .map((layer) =>
        Object.keys(sourceLayers).find(
          (key) => sourceLayers[key].id === layer.id,
        ),
      )
      .filter(Boolean);
    const names = Object.keys(sourceLayers).filter((key) => key !== "$BG");
    bottomToTop = ["$BG", ...defaultLayerOrder(names, masterNames)]
      .map((layerName) => sourceLayers[layerName])
      .filter(Boolean);
  }
  for (const layer of bottomToTop) {
    await master.duplicateLayers([layer], newDoc);
  }

  app.activeDocument = newDoc;
  return newDoc;
}

async function layoutSmartByPercents(layer, canvasW, canvasH, spec, name) {
  await layoutInFrame(
    layer,
    { left: 0, top: 0, right: canvasW, bottom: canvasH },
    spec,
    name,
  );
}

// 等比放進框內（見 fitInFrame），框外不會超出；frame 為畫布（工作區域或整份文件）的像素範圍
async function layoutInFrame(layer, frame, spec, name, overflow = null) {
  if (spec.hidden) {
    // 這個樣板隱藏的圖層：產出時關掉眼睛，不排版
    try {
      layer.visible = false;
    } catch (_error) {
      await action.batchPlay(
        [{ _obj: "hide", null: [{ _ref: "layer", _id: layer.id }] }],
        { synchronousExecution: true },
      );
    }
    return;
  }
  if (isStretched(name, spec) && isSmartObject(layer)) {
    // 智慧型物件整個拉伸會讓裡面的字變形：轉成圖層，文字才能分開等比縮放（只改產出的文件）
    const converted = await convertSmartObjectToLayers(layer);
    if (converted) {
      layer = converted;
    }
  }
  if (isStretched(name, spec) && isTextLayer(layer)) {
    // 只有文字、沒有底色可以拉：改成等比放入（置中），字才不會變形
    spec = { ...spec, fit: "contain" };
  }
  const canvasW = frame.right - frame.left;
  const canvasH = frame.bottom - frame.top;
  // overflow：圖層超出原稿畫布的部分（$BG 外圍的描邊等），只用畫布內那塊算大小和位置
  const src = visibleBoxOf(boundsBox(layer), overflow);
  const aspectPercent = (src.height / src.width) * (canvasW / canvasH);
  const rect = fitInFrame(name, spec, aspectPercent);
  const scale = (canvasW * rect.width) / 100 / src.width;
  if (isStretched(name, spec)) {
    const scaleX = Math.max(scale, 0.01);
    const scaleY = Math.max((canvasH * rect.height) / 100 / src.height, 0.01);
    await scaleLayerXY(layer, scaleX, scaleY);
    // 群組裡的文字不要跟著變形：反向縮回來，改成等比縮放（倍率取寬高較小的那個），位置照比例
    if (isTextLayer(layer)) {
      await scaleLayerXY(
        layer,
        Math.min(scaleX, scaleY) / scaleX,
        Math.min(scaleX, scaleY) / scaleY,
      );
    } else if (canSearchChildren(layer)) {
      const uniform = Math.min(scaleX, scaleY);
      for (const text of collectTextLayers(layer)) {
        await scaleLayerXY(text, uniform / scaleX, uniform / scaleY);
      }
    }
  } else {
    await scaleLayerUniform(layer, Math.max(scale, 0.01));
  }

  const fitted = visibleBoxOf(boundsBox(layer), overflow);
  await translateLayer(
    layer,
    frame.left + (canvasW * rect.left) / 100 - fitted.left,
    frame.top + (canvasH * rect.top) / 100 - fitted.top,
  );
  if (isCovered(name, spec)) {
    // 裁切填滿：框外的部分用圖層遮色片藏起來（不刪像素，之後還能在 PSD 裡調整）
    await addRectMask(layer, {
      left: frame.left + (canvasW * spec.leftPercent) / 100,
      top: frame.top + (canvasH * spec.topPercent) / 100,
      right:
        frame.left + (canvasW * (spec.leftPercent + spec.widthPercent)) / 100,
      bottom:
        frame.top + (canvasH * (spec.topPercent + spec.heightPercent)) / 100,
    });
  }
  // 最後以圖層中心旋轉（跟預覽一樣）
  if (spec.rotation) {
    await rotateLayer(layer, spec.rotation);
  }
}

// 依矩形範圍（px）替圖層加上顯示範圍的遮色片（需在 modal 內）
async function addRectMask(layer, rect) {
  const px = (value) => ({ _unit: "pixelsUnit", _value: Math.round(value) });
  await selectOnlyLayer(layer);
  await action.batchPlay(
    [
      {
        _obj: "set",
        _target: [{ _ref: "channel", _property: "selection" }],
        to: {
          _obj: "rectangle",
          top: px(rect.top),
          left: px(rect.left),
          bottom: px(rect.bottom),
          right: px(rect.right),
        },
      },
      {
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: "revealSelection" },
      },
      {
        _obj: "set",
        _target: [{ _ref: "channel", _property: "selection" }],
        to: { _enum: "ordinal", _value: "none" },
      },
    ],
    { synchronousExecution: true },
  );
}

async function rotateLayer(layer, degrees) {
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
}

async function applyResizeVariantLayout(
  doc,
  variant,
  canvasW,
  canvasH,
  options = {},
) {
  const names = withExtraNames(MCD_SMART_LAYER_NAMES, dollarLayerNames(doc));
  // PSD 有哪些 $ 圖層就排哪些（不要求六個都有）
  const layers = requireMcdSmartLayers(doc, [], names);
  // 樣板裡的設定（名稱不分大小寫、舊名也算，例如 $LOGO／$Logo）
  const specOf = (name) => {
    if (variant.elements[name]) {
      return variant.elements[name];
    }
    const key = Object.keys(variant.elements).find((item) =>
      sameLayerName(item, name),
    );
    return key ? variant.elements[key] : null;
  };

  const bgSpec = specOf("$BG");
  if (layers.$BG && bgSpec) {
    await layoutInFrame(
      layers.$BG,
      { left: 0, top: 0, right: canvasW, bottom: canvasH },
      bgSpec,
      "$BG",
      options.bgOverflow || null,
    );
  } else if (layers.$BG) {
    await layoutObjectFitCover(layers.$BG, canvasW, canvasH);
  }

  for (const name of names.filter((item) => item !== "$BG")) {
    if (!layers[name]) {
      continue; // PSD 沒有這個圖層
    }
    let spec = specOf(name);
    if (!spec) {
      if (/^\$TEXT\d+$/i.test(name)) {
        continue; // 還沒設定位置的新增文字維持原位
      }
      // 樣板沒有設定的圖層（例如真實素材多了 $URL）：預覽看不到，產出也隱藏，不會原尺寸蓋在畫面上
      spec = { hidden: true };
    }
    // 「上傳圖層psd」換上、超出原 PSD 畫布的圖層：只拿原畫布那塊排版，超出的部分用遮色片藏起來
    const overflow = options.overflowOf ? options.overflowOf(name) : null;
    if (overflow && !spec.hidden) {
      const frame = { left: 0, top: 0, right: canvasW, bottom: canvasH };
      await layoutInFrame(layers[name], frame, spec, name, overflow);
      if (!isCovered(name, spec)) {
        const visible = visibleBoxOf(boundsBox(layers[name]), overflow);
        await addRectMask(layers[name], visible);
      }
      continue;
    }
    await layoutSmartByPercents(layers[name], canvasW, canvasH, spec, name);
  }
}

async function saveDocumentAsPsd(doc, file) {
  if (!doc.saveAs || typeof doc.saveAs.psd !== "function") {
    throw new Error("此版本 Photoshop 無法另存 PSD。");
  }
  await doc.saveAs.psd(file, {
    embedColorProfile: true,
    maximizeCompatibility: true,
  });
}

function isDocumentOpen(doc) {
  if (!doc) {
    return false;
  }
  for (let i = 0; i < app.documents.length; i++) {
    if (app.documents[i].id === doc.id) {
      return true;
    }
  }
  return false;
}

function readDocumentPath(doc) {
  try {
    return doc && doc.path ? String(doc.path) : "";
  } catch (_error) {
    return "";
  }
}

// ---------- 樣板複本：選模板時開的是樣板 PSD 的複本，原稿不會被改到 ----------
// 外掛會在母版加圖層（上傳樣板補圖層、新增文字、改文字），以前直接改原稿還存檔；
// 現在一律在複本上做，複本不存檔（關掉就沒了），原稿維持原樣
const templateCopyIds = new Map(); // 「檔名|路徑」→ 複本文件 id
const workingCopyIds = new Set(); // 所有樣板複本的文件 id（存檔時跳過）

function templateCopyKey(source) {
  return `${(source && source.fileName) || ""}|${(source && source.path) || ""}`;
}

// 這個模板已開著的樣板複本；沒有回傳 null（呼叫端再用 openTemplateWorkingCopy 開）
function findOpenDocumentForTemplate(template) {
  const source = template && template.source;
  if (!source) {
    return null;
  }
  const id = templateCopyIds.get(templateCopyKey(source));
  const doc = id != null ? findOpenDocumentById(id) : null;
  return doc && isDocumentOpen(doc) ? doc : null;
}

// 開啟樣板 PSD（原稿已開著就直接拿來複製）→ 複製成「…_樣板複本」→ 原稿是外掛開的就關掉（不存檔）
async function openTemplateWorkingCopy(file, template) {
  const existing = findOpenDocumentForTemplate(template);
  if (existing) {
    return existing;
  }
  let copy = null;
  await runModal(async () => {
    const opened = findOpenDocumentByPath(file.nativePath);
    const src = opened || (await app.open(file)) || app.activeDocument;
    app.activeDocument = src;
    copy = await src.duplicate(`${stripExtension(src.name)}_樣板複本`);
    if (!opened) {
      await closeDocumentQuietly(src);
    }
    if (copy) {
      app.activeDocument = copy;
    }
  }, "開啟樣板 PSD（複本）");
  if (!copy) {
    throw new Error("無法建立樣板 PSD 的複本");
  }
  templateCopyIds.set(templateCopyKey(template.source), copy.id);
  workingCopyIds.add(copy.id);
  return copy;
}

// ---------- 樣板複本自動關閉 ----------
// Resize 選模板時開複本 → 擷取預覽 → 記住結果（快照）→ 關掉複本（不存檔）。
// 之後選回這個模板直接用快照預覽；產出、新增文字、複製圖層等需要 PSD 的動作會自動再開。
// 有改過內容的複本（新增文字、改文字、複製圖層、上傳樣板）固定開著，免得改的東西跟著關掉不見
const masterSnapshots = new Map(); // templateCopyKey → { key, cache, names, measured, name }
const pinnedCopyIds = new Set(); // 有改過內容、不自動關的複本 id
const autoCloseCopyIds = new Set(); // Resize 開的複本 id（套圖分頁開的不在這裡）

function copyKeyForId(id) {
  for (const [key, value] of templateCopyIds) {
    if (value === id) {
      return key;
    }
  }
  return null;
}

// 不隨複本重開而改變的來源代號（預覽小圖快取用）
function stableDocKey(doc) {
  if (!doc) {
    return "";
  }
  const material = materialOfDoc(doc);
  if (material) {
    return `mat:${material.id}`;
  }
  const key = workingCopyIds.has(doc.id) ? copyKeyForId(doc.id) : null;
  return key ? `tpl:${key}` : `doc:${doc.id}`;
}

async function closeWorkingCopy(doc) {
  const key = copyKeyForId(doc.id);
  try {
    await runModal(() => closeDocumentQuietly(doc), "關閉樣板複本");
  } catch (_error) {
    // 關不掉就留著
  }
  if (isDocumentOpen(doc)) {
    return;
  }
  if (key) {
    templateCopyIds.delete(key);
  }
  workingCopyIds.delete(doc.id);
  pinnedCopyIds.delete(doc.id);
  autoCloseCopyIds.delete(doc.id);
}

// 母版存檔：樣板複本不存（原稿不能動）；需在 modal 內
async function saveMasterDocument(doc) {
  if (!doc || workingCopyIds.has(doc.id)) {
    return;
  }
  await doc.save();
}

function findOpenDocumentById(id) {
  for (let i = 0; i < app.documents.length; i++) {
    if (app.documents[i].id === id) {
      return app.documents[i];
    }
  }
  return null;
}

function findOpenDocumentByPath(path) {
  if (!path) {
    return null;
  }
  for (let i = 0; i < app.documents.length; i++) {
    if (readDocumentPath(app.documents[i]) === path) {
      return app.documents[i];
    }
  }
  return null;
}

function findTemplateIndexIn(list, doc) {
  const path = readDocumentPath(doc);
  const byPath = path
    ? list.findIndex(
        (template) => template.source && template.source.path === path,
      )
    : -1;
  if (byPath >= 0 || !doc) {
    return byPath;
  }
  return list.findIndex(
    (template) => template.source && template.source.fileName === doc.name,
  );
}

function findTemplateIndexForDocument(doc) {
  return findTemplateIndexIn(moduleStore.templates, doc);
}

function suggestTemplateName(doc) {
  return `${stripExtension(doc.name)}-${formatTimestamp()}`;
}

// ---------- 比例基準：內建樣板是依 MCD-SMART.psd 設計的 ----------
//
// 其他 PSD 的圖層寬度依「和基準 PSD 同名圖層的相對大小」換算：
//   新寬度% = 內建寬度% × (新 PSD 圖層寬 ÷ 新 PSD 畫布寬) ÷ (基準圖層寬 ÷ 基準畫布寬)
// 基準 PSD 自己換算倍率為 1，數值與內建完全相同；位置（靠左%、靠上%）一律沿用內建。
// 基準的量測結果存在 module.json 的 "reference"，可用「編輯」改 fileName 換基準。
const DEFAULT_REFERENCE_FILE = "MCD-SMART.psd";

// 各圖層寬度佔原稿畫布寬的比例（畫布＝含齊圖層的工作區域，或整份文件）
function measureRelativeWidths(master) {
  const container = getMcdSourceContainer(master, [], MCD_SMART_LAYER_NAMES);
  const layers = requireMcdSmartLayers(container, [], MCD_SMART_LAYER_NAMES);
  const frame =
    container === master
      ? { left: 0, right: unitNumber(master.width) }
      : readLayerBounds(container);
  const frameW = Math.max(frame.right - frame.left, 1);
  const out = {};
  for (const name of MCD_POSITION_ELEMENT_NAMES) {
    if (!layers[name]) {
      continue; // PSD 沒有這個圖層
    }
    const b = readLayerBounds(layers[name]);
    out[name] = Math.max(b.right - b.left, 1) / frameW;
  }
  return out;
}

function referenceFileName() {
  return (
    (moduleStore.reference && moduleStore.reference.fileName) ||
    DEFAULT_REFERENCE_FILE
  );
}

function isReferenceDocument(doc) {
  return (
    Boolean(doc) &&
    stripExtension(doc.name) === stripExtension(referenceFileName())
  );
}

// 基準 PSD 開啟時量一次並存起來（之後不必再開基準 PSD 也能換算）
async function captureReferenceIfNeeded(doc) {
  const reference = moduleStore.reference;
  if (!isReferenceDocument(doc) || (reference && reference.widths)) {
    return;
  }
  try {
    moduleStore.reference = {
      fileName: referenceFileName(),
      widths: measureRelativeWidths(doc),
    };
    await saveModuleStore();
  } catch (_error) {
    // 量不到就維持沒有基準，換算時退回內建數值
  }
}

// 依基準換算元件寬度；沒有基準或本身就是基準 PSD 時原樣回傳
function scaleElementsForDocument(elements, doc) {
  const reference = moduleStore.reference;
  if (!doc || !reference || !reference.widths || isReferenceDocument(doc)) {
    return elements;
  }
  let widths;
  try {
    widths = measureRelativeWidths(doc);
  } catch (_error) {
    return elements;
  }
  for (const name of MCD_POSITION_ELEMENT_NAMES) {
    const base = reference.widths[name];
    if (elements[name] && base > 0 && widths[name] > 0) {
      elements[name].widthPercent = roundTo(
        Math.min(elements[name].widthPercent * (widths[name] / base), 100),
        2,
      );
      delete elements[name].heightPercent;
    }
  }
  return elements;
}

const ORIGINAL_VARIANT_NAME = "原稿.psd";
// 上傳 PSD 後是否也帶入內建樣板（左字右圖、全部置中…）；先關掉，只給「原稿」
const INCLUDE_BUILTIN_PRESETS = false;

// PSD 本身的版面：每個 $ 圖層的位置、大小跟 PSD 一模一樣（畫布＝PSD 尺寸）
function originalVariantFor(doc) {
  const names = withExtraNames(MCD_SMART_LAYER_NAMES, dollarLayerNames(doc));
  const { frames, width, height } = measureLayerFrames(doc, [], names);
  const elements = {};
  Object.keys(frames).forEach((name) => {
    elements[name] = {
      leftPercent: roundTo(frames[name].left, 2),
      topPercent: roundTo(frames[name].top, 2),
      widthPercent: roundTo(frames[name].width, 2),
    };
    // 高度也照 PSD（背景固定滿版，不設框高）
    if (name !== "$BG" && frames[name].height > 0) {
      elements[name].heightPercent = roundTo(frames[name].height, 2);
    }
  });
  return {
    outputDocument: ORIGINAL_VARIANT_NAME,
    width: Math.round(width),
    height: Math.round(height),
    elements,
  };
}

// 新模板（或草稿）的數值：第一個是「原稿」（跟 PSD 一模一樣），後面是內建樣板（寬度依基準換算）
function initialValuesForDocument(doc) {
  const values = deepClone(BUILTIN_RESIZE_VALUES);
  values.variants.forEach((variant) =>
    scaleElementsForDocument(variant.elements, doc),
  );
  if (doc) {
    try {
      const original = originalVariantFor(doc);
      if (INCLUDE_BUILTIN_PRESETS) {
        values.variants.unshift(original);
      } else {
        values.width = original.width;
        values.height = original.height;
        values.variants = [original];
      }
    } catch (_error) {
      // 量不到就只用內建樣板
    }
  }
  return values;
}

// 只要 PSD 裡有 $ 開頭的圖層就能用（不再要求固定的六個圖層）
function validMasterOrNull(doc) {
  return doc && !dollarMasterProblem(doc) ? doc : null;
}

function dollarMasterProblem(doc) {
  try {
    return dollarLayerNames(doc).length ? "" : "PSD 裡沒有名稱以 $ 開頭的圖層";
  } catch (error) {
    return error.message || String(error);
  }
}

// ---------- 依 JSON 產生 PSD：匯入的模板沒有樣板 PSD 時，照 JSON 的位置大小畫出色塊＋名稱 ----------

const BUILD_BG_HEX = "D9D9D9";

// 匯入時自動補上的固定名稱（$LOGO、$HEAD…：隱藏、0/0/10、沒有高度）不畫
function isAutoFilledSpec(spec) {
  return (
    spec &&
    spec.hidden === true &&
    !(Number(spec.heightPercent) > 0) &&
    Number(spec.leftPercent) === 0 &&
    Number(spec.topPercent) === 0 &&
    Number(spec.widthPercent) === 10
  );
}

// 要畫的圖層：名稱 → 位置（取第一個「顯示」它的樣板，通常就是 _1；都隱藏就取第一個有它的）
function buildLayerSpecs(template) {
  const picked = {};
  for (const variant of template.values.variants) {
    for (const name of Object.keys(variant.elements || {})) {
      const spec = variant.elements[name];
      if (name === "$BG" || !spec || isAutoFilledSpec(spec)) {
        continue;
      }
      if (!picked[name] || (picked[name].hidden && !spec.hidden)) {
        picked[name] = spec;
      }
    }
  }
  return picked;
}

function playSync(descriptors) {
  return action.batchPlay(descriptors, { synchronousExecution: true });
}

function batchPlayFailed(results) {
  return (results || []).some((item) => item && item._obj === "error");
}

// 淺色（飽和 60%、亮度 72%）：黑字看得清楚
function pastelHex(hue) {
  const h = ((hue % 360) + 360) % 360;
  const s = 0.6;
  const l = 0.72;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [r, g, b]
    .map((v) =>
      Math.round((v + m) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")
    .toUpperCase();
}

// 常用圖層固定色相（其餘圖層補上離它們最遠的色相）；舊名稱（$SM、$Subtext…）用對應新名稱的顏色
const BUILD_HUES = {
  $Product: 205,
  $Thumb: 50,
  $Subhead: 120,
  $Logo: 280,
  $Headline: 20,
  $CTA: 340,
  $Badge: 0,
};

function buildHueFor(name) {
  const key = Object.keys(BUILD_HUES).find((item) => sameLayerName(item, name));
  return key ? BUILD_HUES[key] : null;
}

function buildColorsFor(names) {
  const used = [];
  const hues = {};
  names.forEach((name) => {
    const fixed = buildHueFor(name);
    if (fixed != null && !used.includes(fixed)) {
      hues[name] = fixed;
      used.push(fixed);
    }
  });
  const gap = (h) =>
    used.length
      ? Math.min(
          ...used.map((u) => Math.min(Math.abs(h - u), 360 - Math.abs(h - u))),
        )
      : 360;
  names.forEach((name) => {
    if (hues[name] != null) {
      return;
    }
    // 每 5° 試一次，挑離已用顏色最遠的色相
    let best = 0;
    for (let h = 0; h < 360; h += 5) {
      if (gap(h) > gap(best)) {
        best = h;
      }
    }
    hues[name] = best;
    used.push(best);
  });
  return names.map((name) => pastelHex(hues[name]));
}

// 在目前作用中的圖層填一塊矩形：先選取範圍，設前景色後用前景色填滿（失敗再改用直接指定顏色）
async function fillSelectionRect(rect, hex) {
  const px = (value) => ({ _unit: "pixelsUnit", _value: value });
  const { r, g, b } = hexToRgbChannels(hex);
  const rgb = { _obj: "RGBColor", red: r, grain: g, blue: b };
  const select = {
    _obj: "set",
    _target: [{ _ref: "channel", _property: "selection" }],
    to: {
      _obj: "rectangle",
      top: px(rect.top),
      left: px(rect.left),
      bottom: px(rect.top + rect.height),
      right: px(rect.left + rect.width),
    },
  };
  const deselect = {
    _obj: "set",
    _target: [{ _ref: "channel", _property: "selection" }],
    to: { _enum: "ordinal", _value: "none" },
  };
  const common = {
    opacity: { _unit: "percentUnit", _value: 100 },
    mode: { _enum: "blendMode", _value: "normal" },
  };
  const first = await playSync([
    select,
    {
      _obj: "set",
      _target: [{ _ref: "color", _property: "foregroundColor" }],
      to: rgb,
    },
    {
      _obj: "fill",
      using: { _enum: "fillContents", _value: "foregroundColor" },
      ...common,
    },
  ]);
  if (batchPlayFailed(first)) {
    await playSync([
      select,
      {
        _obj: "fill",
        using: { _enum: "fillContents", _value: "color" },
        color: rgb,
        ...common,
      },
    ]);
  }
  await playSync([deselect]);
}

async function makeNamedPixelLayer(name) {
  await playSync([
    {
      _obj: "make",
      _target: [{ _ref: "layer" }],
      using: { _obj: "layer", name },
    },
  ]);
}

// 新文件：createDocument 沒回傳時（部分版本）改用 batchPlay 建立，再拿作用中的文件
async function createBlankDocument(width, height, name) {
  let doc = null;
  try {
    doc = await app.createDocument({
      width,
      height,
      resolution: 72,
      mode: constants.NewDocumentMode.RGB,
      fill: constants.DocumentFill.WHITE,
      name,
    });
  } catch (_error) {
    doc = null;
  }
  if (!doc) {
    await playSync([
      {
        _obj: "make",
        new: {
          _obj: "document",
          name,
          mode: { _class: "RGBColorMode" },
          width: { _unit: "pixelsUnit", _value: width },
          height: { _unit: "pixelsUnit", _value: height },
          resolution: { _unit: "densityUnit", _value: 72 },
          fill: { _enum: "fill", _value: "white" },
          depth: 8,
        },
      },
    ]);
    doc = app.activeDocument;
  }
  if (!doc) {
    throw new Error("無法建立 PSD 文件。");
  }
  return doc;
}

// 在色塊中間加名稱文字，點陣化後向下合併進色塊（同一個圖層）。
// 建立文字圖層之後 batchPlay 指令會失敗，所以這裡全部用 DOM 指令。
// 合併不了就把文字圖層刪掉（或至少隱藏）：多出來的文字圖層會被一起擷取進預覽，色塊反而看不到
async function labelRectLayer(doc, rectLayer, rect, name) {
  const label = name.replace(/^\$/, "");
  const rectId = rectLayer.id;
  let text = null;
  const before = allLayerIdsIn(doc);
  try {
    const fontSize = Math.max(
      Math.min(rect.height * 0.35, rect.width / (label.length * 0.7), 72),
      4,
    );
    text = await doc.createTextLayer({
      contents: label,
      fontSize,
      position: { x: rect.left, y: rect.top + rect.height / 2 },
    });
  } catch (_error) {
    text = null;
  }
  // createTextLayer 有時候圖層建好了卻沒回傳（或丟錯）：改用「新出現的圖層」找回來，後面才能搬移、合併
  if (!text) {
    text = findLayerWhere(doc, (item) => !before.has(item.id));
  }
  let merged = false;
  if (text) {
    const textId = text.id;
    try {
      await text.move(rectLayer, constants.ElementPlacement.PLACEBEFORE);
    } catch (_error) {
      // 搬不動：合併可能會合到別的圖層，下面會檢查
    }
    try {
      const b = text.bounds;
      const cx = (unitNumber(b.left) + unitNumber(b.right)) / 2;
      const cy = (unitNumber(b.top) + unitNumber(b.bottom)) / 2;
      await text.translate(
        rect.left + rect.width / 2 - cx,
        rect.top + rect.height / 2 - cy,
      );
    } catch (_error) {
      // 置中失敗就留在原位
    }
    try {
      await text.rasterize(constants.RasterizeType.ENTIRELAYER);
    } catch (_error) {
      // 點陣化失敗：merge 可能還是能用
    }
    try {
      const below = findLayerWhere(doc, (item) => item.id === textId);
      if (below) {
        await below.merge();
      }
    } catch (_error) {
      // 合併失敗
    }
    const left = findLayerWhere(doc, (item) => item.id === textId);
    merged =
      !left && Boolean(findLayerWhere(doc, (item) => item.id === rectId));
    if (left) {
      try {
        await left.delete();
      } catch (_error) {
        try {
          left.visible = false;
        } catch (_ignored) {
          // 刪不掉也藏不了
        }
      }
    }
  }
  // 色塊（或合併後的圖層）改成 $ 名稱
  const target =
    findLayerWhere(doc, (item) => item.id === rectId) ||
    (doc.activeLayers && doc.activeLayers[0]);
  if (target && target.name !== name) {
    target.name = name;
  }
  return merged;
}

// 在 file 建立 PSD（尺寸＝模板寬高）：$BG 灰底滿版，其他每個 $ 圖層是一塊色塊、中間寫名稱；回傳開著的文件
async function buildMasterPsdFromJson(template, file) {
  const W = Math.max(Math.round(template.values.width), 1);
  const H = Math.max(Math.round(template.values.height), 1);
  const specs = buildLayerSpecs(template);
  let doc = null;
  await runModal(async () => {
    doc = await createBlankDocument(W, H, stripExtension(file.name));
    app.activeDocument = doc;
    await makeNamedPixelLayer("$BG");
    await fillSelectionRect(
      { left: 0, top: 0, width: W, height: H },
      BUILD_BG_HEX,
    );
    // 第一輪：每個圖層一塊色塊（名稱先不帶 $，免得群組前就被當成 $ 圖層）
    const rects = {};
    Object.keys(specs).forEach((name) => {
      const spec = specs[name];
      const width = Math.max(
        Math.round((Number(spec.widthPercent) / 100) * W),
        4,
      );
      const height =
        Number(spec.heightPercent) > 0
          ? Math.max(Math.round((Number(spec.heightPercent) / 100) * H), 4)
          : Math.max(Math.round(width * 0.5), 4);
      rects[name] = {
        left: Math.round((Number(spec.leftPercent) / 100) * W),
        top: Math.round((Number(spec.topPercent) / 100) * H),
        width,
        height,
      };
    });
    // 圖層上下順序：面積大的在下面（主視覺 $Product 最底），小的（Logo、文字、標章）疊在上面，才不會被大色塊蓋住
    const names = Object.keys(specs).sort(
      (a, b) =>
        rects[b].width * rects[b].height - rects[a].width * rects[a].height,
    );
    const colors = buildColorsFor(names);
    const rectLayers = {};
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      await makeNamedPixelLayer(`${name.replace(/^\$/, "")} 底色`);
      await fillSelectionRect(rects[name], colors[i]);
      rectLayers[name] = doc.activeLayers && doc.activeLayers[0];
    }
    const unlabeled = [];
    // 第二輪：每塊加上名稱文字並合併進色塊（全部色塊畫完才加字：建字之後 batchPlay 會失敗）
    for (const name of names) {
      const rectLayer = rectLayers[name];
      if (!rectLayer) {
        continue;
      }
      if (!(await labelRectLayer(doc, rectLayer, rects[name], name))) {
        unlabeled.push(name);
      }
    }
    if (unlabeled.length) {
      console.warn(
        `依 JSON 產生 PSD：這些圖層沒寫上名稱 ${unlabeled.join("、")}`,
      );
    }
    await doc.saveAs.psd(file);
  }, "依 JSON 產生 PSD");
  return doc;
}

// ---------- Photoshop modal 佇列 ----------
//
// executeAsModal 同一時間只能有一個；切換文件、擷取預覽、產圖若同時發生，
// 後到的會失敗（預覽空白、preview-temp 沒被關掉）。所有 modal 工作一律排隊依序執行。
let photoshopBusy = 0;
let modalQueue = Promise.resolve();

// 目前開著的外掛跳窗數；關到 0 時叫醒在等的 modal 工作
let openDialogCount = 0;
let dialogWaiters = [];

function runModal(task, commandName) {
  photoshopBusy += 1;
  // 外掛的跳窗開著時 Photoshop 不能執行 modal 工作，硬跑會卡住（留下 preview-temp、後面排隊的工作都不會執行）：
  // 等跳窗都關了再開始
  const run = async () => {
    await whenDialogsClosed();
    return core.executeAsModal(task, { commandName });
  };
  const result = modalQueue.then(run, run);
  modalQueue = result.catch(() => {});
  return result.finally(() => {
    photoshopBusy -= 1;
  });
}

// Photoshop 正在使用者操作中（例如正在輸入文字）時會拒絕外掛的 modal 指令
function describeModalError(error) {
  const message = String((error && error.message) || error || "");
  if (/modal/i.test(message)) {
    return "Photoshop 正在編輯中（例如文字游標還在閃），請按 Enter 或 Esc 結束編輯後，再按「重新擷取圖層」。";
  }
  return message;
}

// 切換作用中文件會觸發 select 事件，必須在 modal 範圍內執行
async function activateDocument(doc) {
  if (!doc) {
    return;
  }
  await runModal(async () => {
    // 排隊期間作用中文件可能已變，實際執行時再判斷一次
    if (
      isDocumentOpen(doc) &&
      (!app.activeDocument || app.activeDocument.id !== doc.id)
    ) {
      app.activeDocument = doc;
    }
  }, "切換文件");
}

// 打開（或找到已開啟的）PSD，量出每個 $ 圖層的位置大小；原本沒開的量完就關掉，不存檔。
// 有 master 時，樣板 PSD 有、母版沒有的 $ 圖層會複製進母版並存檔（預覽和產出都從母版拿圖層）
async function measurePsdLayout(file, master, masterNames) {
  let layout = null;
  const copied = [];
  await runModal(async () => {
    const opened = findOpenDocumentByPath(file.nativePath);
    const doc = opened || (await app.open(file)) || app.activeDocument;
    try {
      // 同名的 $ 圖層編號成 $Subtext、$Subtext2…；直接拿圖層本身量位置、複製，不靠名稱找
      const { kept, extra } = planDuplicateDollarLayers(doc);
      const isMaster = Boolean(master) && doc.id === master.id;
      if (isMaster && extra.length) {
        // 這份就是母版：新名稱要寫進 PSD，預覽和產出才分得出是哪一個
        extra.forEach(({ layer, to }) => {
          layer.name = to;
        });
        await saveMasterDocument(doc);
      }
      layout = originalVariantFor(doc);
      if (!Object.keys(layout.elements).length) {
        throw new Error("找不到 $ 開頭的圖層");
      }
      const sources = {};
      [...kept, ...extra].forEach(({ layer, to }) => {
        sources[to] = layer;
        layout.elements[to] = layerFrameIn(doc, layer, to);
      });
      layout.renamed = extra.map(({ from, to }) => `${from} → ${to}`);
      if (master && isDocumentOpen(master) && !isMaster) {
        // 以母版 PSD 裡「真的有」的圖層判斷。不能用 masterNames：它含內建預設名稱
        // （$LOGO、$CTA…），母版沒有 $CTA 時會被當成已存在而沒複製，預覽就看不到
        const present = dollarLayerNames(master);
        const missing = Object.keys(layout.elements).filter(
          (name) => !matchLayerName(present, name),
        );
        const container = getMcdSourceContainer(master, [], masterNames);
        for (const name of missing) {
          const layer = sources[name] || findLayerByName(doc, name);
          if (!layer) {
            continue;
          }
          const before = allLayerIdsIn(master);
          app.activeDocument = doc;
          await doc.duplicateLayers([layer], master);
          app.activeDocument = master;
          // 新出現的那個圖層就是複本（不靠名稱找，同名時才不會找錯），名稱改成要的
          const copy = findLayerWhere(master, (item) => !before.has(item.id));
          if (!copy) {
            continue;
          }
          copy.name = name;
          if (container !== master && typeof copy.move === "function") {
            // 母版用工作區域時放進同一個工作區域，才找得到
            await copy.move(container, constants.ElementPlacement.PLACEINSIDE);
          }
          copied.push(name);
        }
        if (copied.length) {
          await saveMasterDocument(master);
        }
      }
    } finally {
      if (!opened) {
        await closeDocumentQuietly(doc);
      }
    }
  }, "讀取樣板 PSD");
  return { ...layout, copied };
}

function allLayerIdsIn(doc) {
  const ids = new Set();
  (function walk(node) {
    for (const layer of listLayers(node)) {
      ids.add(layer.id);
      if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(doc);
  return ids;
}

function findLayerWhere(container, test) {
  for (const layer of listLayers(container)) {
    if (test(layer)) {
      return layer;
    }
    if (canSearchChildren(layer)) {
      const nested = findLayerWhere(layer, test);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

// 單一圖層在 PSD 版面上的位置大小（%），算法同 measureLayerFrames／originalVariantFor
// $BG 只算畫布（或工作區域）內看得到的部分：背景常有超出畫布的天空、沙灘、裝飾，
// 預覽擷取和產出也只取畫布內，量位置要一致，不然框會比畫布大、背景被放大只剩中間一塊
function clipBackgroundBounds(name, b, frame, doc) {
  // 「上傳圖層psd」換上的圖層：只算原 PSD 畫布那塊（見 newRealMaterial 的 overflows）
  const overflow = b ? uploadedOverflow(doc, name) : null;
  if (overflow) {
    const visible = visibleBoxOf(boundsToBox(b), overflow);
    return { left: visible.left, top: visible.top, right: visible.right, bottom: visible.bottom };
  }
  if (!sameLayerName(name, "$BG") || !b || !frame) {
    return b;
  }
  const clipped = {
    left: Math.max(b.left, frame.left),
    top: Math.max(b.top, frame.top),
    right: Math.min(b.right, frame.right),
    bottom: Math.min(b.bottom, frame.bottom),
  };
  return clipped.right > clipped.left && clipped.bottom > clipped.top ? clipped : b;
}

// 素材的畫布範圍：有工作區域就是它，否則整份文件
function sourceFrame(doc) {
  const container = getMcdSourceContainer(doc, [], dollarLayerNames(doc));
  return container === doc
    ? { left: 0, top: 0, right: unitNumber(doc.width), bottom: unitNumber(doc.height) }
    : readLayerBounds(container);
}

// 圖層在畫面上看得到的範圍：$BG 只算畫布內，換過圖的只算原 PSD 畫布那塊（跟預覽、產出一致）
function visibleLayerBounds(doc, layer, name) {
  return clipBackgroundBounds(name, readLayerBounds(layer), sourceFrame(doc), doc);
}

function layerFrameIn(doc, layer, name) {
  const frame = sourceFrame(doc);
  const width = Math.max(frame.right - frame.left, 1);
  const height = Math.max(frame.bottom - frame.top, 1);
  const b = clipBackgroundBounds(name, readLayerBounds(layer), frame, doc);
  const spec = {
    leftPercent: roundTo(((b.left - frame.left) / width) * 100, 2),
    topPercent: roundTo(((b.top - frame.top) / height) * 100, 2),
    widthPercent: roundTo(((b.right - b.left) / width) * 100, 2),
  };
  if (name !== "$BG" && b.bottom > b.top) {
    spec.heightPercent = roundTo(((b.bottom - b.top) / height) * 100, 2);
  }
  return spec;
}

// 同名的 $ 圖層：畫面上最上面（同高度再看最左）的保留原名，其餘依序編成 名稱2、名稱3…
// （例如兩個 $Subtext → $Subtext、$Subtext2）。不改 PSD；回傳 { kept: [{ layer, to }], extra: [{ layer, from, to }] }
function planDuplicateDollarLayers(doc) {
  const groups = {};
  (function walk(node) {
    for (const layer of listLayers(node)) {
      const name = String(layer.name || "").trim();
      if (name.startsWith("$") && name.length > 1) {
        (groups[name] = groups[name] || []).push(layer);
      }
      if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(doc);
  const used = new Set(Object.keys(groups));
  const kept = [];
  const extra = [];
  Object.keys(groups).forEach((name) => {
    const list = groups[name];
    if (list.length < 2) {
      return;
    }
    const position = new Map(
      list.map((layer) => [layer, readLayerBounds(layer)]),
    );
    list.sort(
      (a, b) =>
        position.get(a).top - position.get(b).top ||
        position.get(a).left - position.get(b).left,
    );
    kept.push({ layer: list[0], to: name });
    const base = name.replace(/\d+$/, "");
    let n = 2;
    list.slice(1).forEach((layer) => {
      while (used.has(`${base}${n}`)) {
        n += 1;
      }
      const to = `${base}${n}`;
      used.add(to);
      extra.push({ layer, from: name, to });
    });
  });
  return { kept, extra };
}

async function openPsdAsMaster(file) {
  const opened = findOpenDocumentByPath(file.nativePath);
  if (opened) {
    await activateDocument(opened);
    return opened;
  }
  let doc = null;
  await runModal(async () => {
    doc = await app.open(file);
  }, "開啟 PSD 母版");
  return doc || app.activeDocument;
}

/**
 * 依模板的各版型，從母版複製六個智慧物件，各另存一份 PSD。
 * 母版須含 $BG $Product $Headline $Logo $Thumb $CTA；不修改母版、不使用工作區域。
 * 尚未命名的版型（outputDocument 為空）會略過。
 */
// 六個元件 + 「新增文字」加的 $TEXT1…
function resizeSourceLayers(master) {
  const names = withExtraNames(MCD_SMART_LAYER_NAMES, dollarLayerNames(master));
  const sourceContainer = getMcdSourceContainer(master, [], names);
  return requireMcdSmartLayers(sourceContainer, [], names);
}

/**
 * 產出一個 Resize 樣板的文件（需在 modal 內）：新文件 → 複製圖層 → 獨立樣板的文字 → 排版。
 * 產出每個樣板的 PSD 都用這一份。
 */
async function buildResizeVariantDocument(
  master,
  sourceLayers,
  docName,
  canvasW,
  canvasH,
  variant,
) {
  app.activeDocument = master;
  const newDoc = await createMcdDocumentFromMaster(
    master,
    sourceLayers,
    docName,
    canvasW,
    canvasH,
    variant.order,
  );
  await swapLongLayers(newDoc, variant, canvasW, canvasH); // $Product_L：直式畫布就換成長版
  await addAliasLayers(newDoc, variant);
  if (isIndependentVariant(variant) && variant.textOverrides) {
    // 獨立樣板自己的文字只改在這份文件
    for (const layerName of Object.keys(variant.textOverrides)) {
      const layer = findNamedLayer(newDoc, layerName);
      if (layer) {
        await applyTextOverride(
          newDoc,
          layer,
          variant.textOverrides[layerName],
        );
      }
    }
    app.activeDocument = newDoc;
  }
  await applyResizeVariantLayout(newDoc, variant, canvasW, canvasH, {
    bgOverflow: uploadedOverflow(master, "$BG") || canvasOverflowOf(master, sourceLayers.$BG),
    overflowOf: (layerName) => uploadedOverflow(master, layerName),
  });
  await rasterizeBlackedOutLayers(newDoc, master);
  return newDoc;
}

// 圖層超出原稿畫布的比例（佔圖層寬高的幾成）：$BG 常比畫布大一圈（例如外圍有描邊），
// 排版時只拿畫布內看得到的那塊去滿版，畫布外的描邊不會被縮進新尺寸。沒有超出回傳 null
function canvasOverflowOf(doc, layer) {
  if (!doc || !layer) {
    return null;
  }
  try {
    const b = readLayerBounds(layer);
    const w = b.right - b.left;
    const h = b.bottom - b.top;
    const docW = unitNumber(doc.width);
    const docH = unitNumber(doc.height);
    if (!(w > 0 && h > 0 && docW > 0 && docH > 0)) {
      return null;
    }
    const overflow = {
      left: Math.max(0, -b.left) / w,
      top: Math.max(0, -b.top) / h,
      right: Math.max(0, b.right - docW) / w,
      bottom: Math.max(0, b.bottom - docH) / h,
    };
    const any =
      overflow.left + overflow.top + overflow.right + overflow.bottom > 0;
    const sane =
      overflow.left + overflow.right < 0.9 &&
      overflow.top + overflow.bottom < 0.9;
    return any && sane ? overflow : null;
  } catch (_error) {
    return null;
  }
}

// 只算圖層裡「畫布內」那塊的範圍（overflow 見 canvasOverflowOf）
function visibleBoxOf(box, overflow) {
  if (!overflow) {
    return box;
  }
  const width = Math.max(box.width * (1 - overflow.left - overflow.right), 1);
  const height = Math.max(box.height * (1 - overflow.top - overflow.bottom), 1);
  const left = box.left + box.width * overflow.left;
  const top = box.top + box.height * overflow.top;
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

// 產出的文件裡，「psd調黑」的圖層點陣化（含圖層樣式）：只剩黑色像素，打開 PSD 也看不到原圖
// （真實素材複本維持可以「psd原色」還原，只有產出的檔案是永久全黑）。需在 modal 內
async function rasterizeBlackedOutLayers(newDoc, source) {
  const material = materialOfDoc(source);
  if (!material) {
    return;
  }
  const blackedNames = [];
  material.blackout.forEach((_original, id) => {
    const layer = findLayerWhere(source, (item) => item.id === id);
    if (layer) {
      blackedNames.push(String(layer.name));
    }
  });
  if (!blackedNames.length) {
    return;
  }
  app.activeDocument = newDoc;
  const isBlacked = (name) => {
    const base = String(name).replace(/ copy( \d+)?$/, "");
    return blackedNames.some(
      (blacked) =>
        sameLayerName(base, blacked) ||
        sameLayerName(base.replace(/\d+$/, ""), blacked),
    );
  };
  const targets = [];
  (function walk(node) {
    for (const layer of listLayers(node)) {
      if (isBlacked(layer.name)) {
        targets.push(layer);
      } else if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(newDoc);
  for (const layer of targets) {
    await selectOnlyLayer(layer);
    const rasterize = (what) =>
      action.batchPlay(
        [
          {
            _obj: "rasterizeLayer",
            _target: [
              { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
            ],
            what: { _enum: "rasterizeItem", _value: what },
            _options: { dialogOptions: "dontDisplay" },
          },
        ],
        { synchronousExecution: true },
      );
    try {
      // 智慧型物件先轉成像素，再把「顏色覆蓋」合進像素
      if (isSmartObject(layer)) {
        await rasterize("placed");
      }
      await rasterize("layerStyle");
    } catch (_error) {
      // 這一層點陣化失敗就保留圖層樣式（看起來一樣是黑的）
    }
  }
}

// 樣板要顯示、但來源 PSD 沒有的編號圖層（例如真實素材只有 $Product，樣板要 $Product2）：
// 複製去掉編號的那個圖層來用（需在 modal 內）
async function addAliasLayers(doc, variant) {
  for (const name of Object.keys(variant.elements)) {
    const spec = variant.elements[name];
    if (!spec || spec.hidden || findLayerByName(doc, name)) {
      continue;
    }
    const base = name.replace(/\d+$/, "");
    const layer = base !== name ? findLayerByName(doc, base) : null;
    if (!layer || typeof layer.duplicate !== "function") {
      continue;
    }
    const copy = await layer.duplicate();
    if (copy) {
      copy.name = name;
    }
  }
}

// 另存 JPG／PNG（有勾才存）
async function saveDocumentAsImages(doc, folder, docName, formats) {
  if (formats.jpg && doc.saveAs && typeof doc.saveAs.jpg === "function") {
    const file = await folder.createFile(`${docName}.jpg`, { overwrite: true });
    await doc.saveAs.jpg(file, { quality: 12 }, true);
  }
  if (formats.png && doc.saveAs && typeof doc.saveAs.png === "function") {
    const file = await folder.createFile(`${docName}.png`, { overwrite: true });
    await doc.saveAs.png(file, { compression: 6 }, true);
  }
}

/**
 * 產出 Resize 圖。
 *   master  圖層來源（模板的母版，或上傳的真實素材）
 *   only    只產出這一個樣板；沒給就產出 values 裡全部的樣板
 *   options.folder    存到這個資料夾（沒給就請使用者選）
 *   options.formats   { psd, png, jpg } 要存的格式（psd 沒指定時照舊會存）
 *   options.close     存完就關閉產出的文件（一次產很多個時用）
 *   options.progress(name) 每開始一個樣板呼叫一次；回傳 false 表示使用者取消
 * 回傳 { done, errors }；取消選資料夾回傳 null
 */
async function generateResizeDocuments(master, values, only, options = {}) {
  if (!isDocumentOpen(master)) {
    throw new Error("母版已關閉，請重新開啟或上傳母版。");
  }
  const variants = (only ? [only] : values.variants).filter(
    (variant) => variant.outputDocument,
  );
  if (!variants.length) {
    throw new Error("此模板還沒有已命名的版型，請先輸入版型名稱並按「新增」。");
  }

  const sourceLayers = resizeSourceLayers(master);

  const folder = options.folder || (await localFileSystem.getFolder());
  if (!folder) {
    return null; // 取消選資料夾
  }

  const errors = [];
  let done = 0;

  for (const variant of variants) {
    const fileName = toPsdFileName(variant.outputDocument);
    const docName = stripExtension(fileName);
    if (options.progress && options.progress(docName) === false) {
      break;
    }
    const { width: canvasW, height: canvasH } = variantCanvasSize(
      values,
      variant,
    );
    try {
      const formats = options.formats || {};
      const savePsd = formats.psd !== false; // 沒指定時照舊存 PSD
      const file = savePsd
        ? await folder.createFile(fileName, { overwrite: true })
        : null;
      await runModal(async () => {
        const newDoc = await buildResizeVariantDocument(
          master,
          sourceLayers,
          docName,
          canvasW,
          canvasH,
          variant,
        );
        try {
          if (file) {
            await saveDocumentAsPsd(newDoc, file);
          }
          await saveDocumentAsImages(newDoc, folder, docName, formats);
        } finally {
          if (options.close) {
            await closeDocumentQuietly(newDoc);
          }
        }
      }, `產製 ${docName}`);
      done += 1;
    } catch (error) {
      errors.push(`${fileName}：${error.message || error}`);
    }
  }

  try {
    await activateDocument(master);
  } catch (_error) {
    // 母版可能已被關閉
  }

  return { done, errors };
}

// ---------- 預覽：把母版六個圖層各自匯出成 PNG，在面板內用 CSS 定位模擬排版 ----------

const PREVIEW_MAX_LAYER_WIDTH = 800;
const BASE64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_CHARS[(triple >> 18) & 63];
    out += BASE64_CHARS[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_CHARS[(triple >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? BASE64_CHARS[triple & 63] : "=";
  }
  return out;
}

async function readLayerBoundsByIds(docId, layerId) {
  try {
    const [result] = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _property: "boundsNoEffects" },
            { _ref: "layer", _id: layerId },
            { _ref: "document", _id: docId },
          ],
        },
      ],
      { synchronousExecution: true },
    );
    const bounds = result && (result.boundsNoEffects || result.bounds);
    if (!bounds) {
      return null;
    }
    return {
      left: unitNumber(
        bounds.left && bounds.left._value != null
          ? bounds.left._value
          : bounds.left,
      ),
      top: unitNumber(
        bounds.top && bounds.top._value != null
          ? bounds.top._value
          : bounds.top,
      ),
      right: unitNumber(
        bounds.right && bounds.right._value != null
          ? bounds.right._value
          : bounds.right,
      ),
      bottom: unitNumber(
        bounds.bottom && bounds.bottom._value != null
          ? bounds.bottom._value
          : bounds.bottom,
      ),
    };
  } catch (_error) {
    return null;
  }
}

// 建立預覽用的暫存文件：連續建立時 createDocument 偶爾回傳 null，稍等再試幾次
async function createPreviewTempDocument(master) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const temp = await app.createDocument({
      width: unitNumber(master.width),
      height: unitNumber(master.height),
      resolution: 72,
      mode: constants.NewDocumentMode.RGB,
      fill: constants.DocumentFill.TRANSPARENT,
      name: PREVIEW_TEMP_NAME,
    });
    if (temp) {
      return temp;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("無法建立預覽用的暫存文件，請再試一次");
}

async function exportLayerPreviewPng(master, layer, file, name, prepare) {
  const temp = await createPreviewTempDocument(master);

  try {
    const baseIds = new Set(listLayers(temp).map((item) => item.id));
    await master.duplicateLayers([layer], temp);
    app.activeDocument = temp;
    // 跨文件複製時 duplicateLayers 的回傳值可能指向錯的文件／圖層（讀到的邊界會是 0），
    // 所以不用回傳值，直接到暫存文件裡重新找：先依名稱，再找「不是原本空白圖層」的那個
    let copy =
      findLayerByName(temp, layer.name) ||
      listLayers(temp).find((item) => !baseIds.has(item.id)) ||
      null;
    if (!copy) {
      throw new Error(
        `${name} 複製失敗（若正在編輯文字，請先按 Enter 或 Esc 結束編輯）`,
      );
    }
    try {
      copy.visible = true;
    } catch (_error) {
      // 唯讀屬性略過
    }
    if (prepare) {
      // 例如獨立樣板：先套上自己的文字再匯出；回傳 { replacedLayer } 表示複本被換掉了（例如智慧型物件轉成圖層）
      const prepared = await prepare(temp, copy);
      if (prepared && prepared.replacedLayer) {
        copy = prepared.replacedLayer;
      }
      app.activeDocument = temp;
    }

    // 與排版邏輯同用 boundsNoEffects：把圖層拉到 (0,0) 再把畫布縮成圖層大小
    let b = readLayerBounds(copy);
    if (!(b.right - b.left >= 1 && b.bottom - b.top >= 1)) {
      // DOM 讀不到時改用 batchPlay 直接向 Photoshop 查詢
      b = (await readLayerBoundsByIds(temp.id, copy.id)) || b;
    }
    // 「上傳圖層psd」換上的圖層：只取原 PSD 畫布那塊（超出的雲、草等不算），跟量位置、產出一致
    const uploaded = uploadedOverflow(master, name);
    if (uploaded) {
      const visible = visibleBoxOf(boundsToBox(b), uploaded);
      b = { left: visible.left, top: visible.top, right: visible.right, bottom: visible.bottom };
    }
    if (name === "$BG" && !uploaded) {
      // 背景只取畫布內看得到的部分（畫布外的描邊等不算），跟產出一致
      const docW = unitNumber(temp.width);
      const docH = unitNumber(temp.height);
      b = {
        left: Math.max(b.left, 0),
        top: Math.max(b.top, 0),
        right: docW > 0 ? Math.min(b.right, docW) : b.right,
        bottom: docH > 0 ? Math.min(b.bottom, docH) : b.bottom,
      };
    }
    const rawWidth = b.right - b.left;
    const rawHeight = b.bottom - b.top;
    if (!(rawWidth >= 1 && rawHeight >= 1)) {
      const error = new Error(`${name} 讀不到圖層範圍，無法產生預覽`);
      error.emptyLayer = true; // 沒有內容的圖層
      throw error;
    }
    const width = Math.round(rawWidth);
    const height = Math.round(rawHeight);
    await translateLayer(copy, -b.left, -b.top);
    await temp.resizeCanvas(width, height, constants.AnchorPosition.TOPLEFT);

    if (width > PREVIEW_MAX_LAYER_WIDTH) {
      await temp.resizeImage(
        PREVIEW_MAX_LAYER_WIDTH,
        Math.max(Math.round((height * PREVIEW_MAX_LAYER_WIDTH) / width), 1),
      );
    }

    await temp.saveAs.png(file, { compression: 6 }, true);
    return { width, height };
  } finally {
    try {
      await temp.closeWithoutSaving();
    } catch (_error) {
      // 已關閉
    }
  }
}

const PREVIEW_TEMP_NAME = "preview-temp";

// UXP 的 closeWithoutSaving() 不一定回傳 Promise，不能直接接 .catch()
async function closeDocumentQuietly(doc) {
  try {
    await doc.closeWithoutSaving();
  } catch (_error) {
    // 已關閉
  }
}

// 有殘留的 preview-temp 就排一個 modal 工作把它們關掉（不存檔）。
// 擷取被打斷時暫存文件可能關不掉，每次擷取完、上傳素材後都會呼叫，Photoshop 裡不會一直累積
let previewCleanupPending = false;
function scheduleCloseLeftoverPreviewDocuments() {
  if (previewCleanupPending) {
    return;
  }
  const hasLeftover = () => {
    for (let i = 0; i < app.documents.length; i++) {
      if (String(app.documents[i].name).startsWith(PREVIEW_TEMP_NAME)) {
        return true;
      }
    }
    return false;
  };
  if (!hasLeftover()) {
    return;
  }
  previewCleanupPending = true;
  runModal(() => closeLeftoverPreviewDocuments(), "關閉預覽暫存文件")
    .catch(() => {})
    .finally(() => {
      previewCleanupPending = false;
    });
}

// 之前被中斷而殘留的暫存文件一併關掉
function closeLeftoverPreviewDocuments() {
  const leftovers = [];
  for (let i = 0; i < app.documents.length; i++) {
    if (String(app.documents[i].name).startsWith(PREVIEW_TEMP_NAME)) {
      leftovers.push(app.documents[i]);
    }
  }
  return Promise.all(leftovers.map((doc) => closeDocumentQuietly(doc)));
}

async function buildPreviewCache(
  master,
  required = MCD_SMART_LAYER_NAMES,
  names = MCD_SMART_LAYER_NAMES,
) {
  const sourceContainer = getMcdSourceContainer(master, required, names);
  const sourceLayers = requireMcdSmartLayers(sourceContainer, required, names);
  const presentNames = Object.keys(sourceLayers);
  const order = listMcdLayersBottomToTop(sourceContainer, sourceLayers).map(
    (layer) => presentNames.find((name) => sourceLayers[name].id === layer.id),
  );

  const tempFolder = await localFileSystem.getTemporaryFolder();
  const images = {};
  // 單一圖層匯出失敗只略過那一層，其他圖層照常預覽
  const failed = [];
  let firstError = null;

  await runModal(async () => {
    await closeLeftoverPreviewDocuments();
    for (const name of presentNames) {
      try {
        // 檔名帶母版 id，避免兩份母版同時擷取時互相覆寫
        const file = await tempFolder.createFile(
          `preview-${master.id}-${presentNames.indexOf(name)}.png`,
          { overwrite: true },
        );
        const size = await exportLayerPreviewPng(
          master,
          sourceLayers[name],
          file,
          name,
        );
        const buffer = await file.read({ format: formats.binary });
        images[name] = {
          ...size,
          dataUrl: `data:image/png;base64,${arrayBufferToBase64(buffer)}`,
        };
      } catch (error) {
        firstError = firstError || error;
        // 空圖層（例如留著沒用的 $KV）本來就沒有圖，不算失敗：
        // 算失敗的話每次都會重抓一次，複本也會一直等「擷取完整」而不關
        if (!error || !error.emptyLayer) {
          failed.push(`${name}：${error.message || error}`);
        }
      }
    }
    // 某一層匯出失敗時暫存文件可能沒關掉，擷取完再全部關一次
    await closeLeftoverPreviewDocuments();
    app.activeDocument = master;
  }, "擷取預覽圖層");

  if (!Object.keys(images).length) {
    throw firstError || new Error("沒有可預覽的圖層");
  }
  return {
    masterId: master.id,
    order: order.filter((name) => images[name]),
    images,
    failed,
  };
}

// 外掛自己建立暫存文件、切換文件時（擷取預覽、產圖）不跟隨作用中文件
async function whilePhotoshopBusy(task) {
  photoshopBusy += 1;
  try {
    return await task();
  } finally {
    photoshopBusy -= 1;
  }
}

// 兩個分頁共用同一份擷取結果，避免同一份母版重複匯出
const previewCacheByMaster = new Map();

function getPreviewCache(
  master,
  force,
  required,
  names = MCD_SMART_LAYER_NAMES,
) {
  // 套圖的圖層清單可自訂，依圖層清單分開快取
  const key = `${master.id}|${names.slice().sort().join("|")}`;
  if (!force && previewCacheByMaster.has(key)) {
    return previewCacheByMaster.get(key);
  }
  const pending = whilePhotoshopBusy(() =>
    buildPreviewCache(master, required, names),
  )
    .then((cache) => {
      // 有圖層沒擷取到（例如擷取途中被跳窗打斷）：這次的結果不留快取，下次重新擷取，不會一直沿用缺圖的預覽
      if (
        cache &&
        cache.failed &&
        cache.failed.length &&
        previewCacheByMaster.get(key) === pending
      ) {
        previewCacheByMaster.delete(key);
      }
      return cache;
    })
    .catch((error) => {
      previewCacheByMaster.delete(key);
      throw error;
    });
  previewCacheByMaster.set(key, pending);
  return pending;
}

// ---------- 下拉選單 ----------

// 下拉的 label 屬性＝目前選項的文字：UXP 重建選單後有時選項有打勾、框裡卻是空白，
// 有 label 時至少會顯示這段文字（沒有選項時還原成原本的提示文字）
function syncPickerLabel(picker, index) {
  if (picker._placeholder === undefined) {
    picker._placeholder = picker.getAttribute("label");
  }
  const item = picker.querySelectorAll("sp-menu-item")[index];
  if (item) {
    picker.setAttribute("label", item.textContent);
  } else if (picker._placeholder) {
    picker.setAttribute("label", picker._placeholder);
  } else {
    picker.removeAttribute("label");
  }
}

function fillPicker(picker, labels) {
  if (!picker._labelSync) {
    picker._labelSync = true;
    picker.addEventListener("change", () => {
      picker._wantedIndex = null; // 使用者自己選了，不要再被延後的設定蓋掉
      syncPickerLabel(picker, picker.selectedIndex);
    });
  }
  const menu = picker.querySelector("sp-menu");
  menu.innerHTML = "";
  labels.forEach((label, index) => {
    const item = document.createElement("sp-menu-item");
    item.textContent = label;
    item.setAttribute("value", String(index));
    if (index === 0) {
      item.setAttribute("selected", "");
    }
    menu.appendChild(item);
  });
  if (labels.length) {
    picker.selectedIndex = 0;
  }
  syncPickerLabel(picker, labels.length ? 0 : -1);
}

function setPickerIndex(picker, index) {
  picker.querySelectorAll("sp-menu-item").forEach((item, i) => {
    if (i === index) {
      item.setAttribute("selected", "");
    } else {
      item.removeAttribute("selected");
    }
  });
  picker.selectedIndex = index;
  syncPickerLabel(picker, index);
  // 選單剛重建時 UXP 可能還沒畫好選項：等這一輪結束再設一次，框裡才會顯示文字
  picker._wantedIndex = index;
  setTimeout(() => {
    if (picker._wantedIndex === index) {
      picker.selectedIndex = index;
    }
  }, 0);
}

function readPickerIndex(event) {
  const picker = event.target;
  if (typeof picker.selectedIndex === "number" && picker.selectedIndex >= 0) {
    return picker.selectedIndex;
  }
  const n = parseInt(picker.value, 10);
  return Number.isFinite(n) ? n : 0;
}

// ---------- 處理中提示（兩欄上面那一條） ----------
// 不用強制回應的視窗：它開著時 Photoshop 不能動作。同時有好幾個時顯示最後開始的那個。
// Photoshop 做事時面板會停住，所以開始前要先 await busy.ready，讓文字先畫出來
const busyNotes = [];
let busyTimer = null;

function renderBusy() {
  const bar = document.getElementById("busy-bar");
  const note = busyNotes[busyNotes.length - 1];
  if (!bar) {
    return;
  }
  bar.style.display = note ? "" : "none";
  document.getElementById("split-root").classList[note ? "add" : "remove"]("is-busy");
  if (!note) {
    clearInterval(busyTimer);
    busyTimer = null;
    return;
  }
  const seconds = Math.round((Date.now() - note.start) / 1000);
  bar.textContent = `⏳ ${note.text}${seconds >= 2 ? `　${seconds} 秒` : ""}`;
  busyTimer = busyTimer || setInterval(renderBusy, 1000);
}

function startBusy(text) {
  const note = { text, start: Date.now() };
  busyNotes.push(note);
  renderBusy();
  const painted = () => new Promise((resolve) => setTimeout(resolve, 50));
  return {
    ready: painted(),
    update(next) {
      note.text = next;
      renderBusy();
      return painted();
    },
    done() {
      const index = busyNotes.indexOf(note);
      if (index >= 0) {
        busyNotes.splice(index, 1);
        renderBusy();
      }
    },
  };
}

// ---------- 速度記錄 ----------
// 哪一步花了多久，寫在外掛資料夾的 speed.log（只有步驟名稱和秒數，最近 200 筆），覺得卡住時拿來查原因
const speedLines = [];
let speedTimer = null;

function logSpeed(step, start) {
  const ms = Date.now() - start;
  speedLines.push(`${new Date().toLocaleTimeString("en-GB")} ${step} ${ms}ms`);
  speedLines.splice(0, Math.max(0, speedLines.length - 200));
  clearTimeout(speedTimer);
  speedTimer = setTimeout(async () => {
    try {
      const folder = await localFileSystem.getDataFolder();
      const file = await folder.createFile("speed.log", { overwrite: true });
      await file.write(speedLines.join("\n"));
    } catch (_error) {
      // 寫不了就算了
    }
  }, 1000);
}

const TOAST_DURATION_MS = 1000;

// 1 秒後自動關閉的提示視窗
async function showToast(message) {
  const dialog = document.getElementById("toast-dialog");
  document.getElementById("toast-text").textContent = message;
  // 提示開著時也不能跑 Photoshop 的 modal 工作（例如擷取預覽），算進開著的跳窗數，見 runModal
  openDialogCount += 1;
  const shown = dialog.uxpShowModal
    ? dialog.uxpShowModal({ title: "", resize: "none" })
    : dialog.showModal();
  setTimeout(() => {
    try {
      dialog.close();
    } catch (_error) {
      // 已關閉
    }
  }, TOAST_DURATION_MS);
  try {
    await shown;
  } catch (_error) {
    // 關閉時的 reject 略過
  } finally {
    releaseDialog();
  }
}

const LOADING_DELAY_MS = 250;
const SPINNER_FRAMES = ["◐", "◓", "◑", "◒"];

// 讀取中視窗（轉圈＋百分比）：很快就做完的不顯示，免得閃一下
function startLoading(message, title = "讀取中") {
  const dialog = document.getElementById("loading-dialog");
  const state = { shown: false, closed: false, frame: 0, percent: 0, message };
  const render = () => {
    document.getElementById("loading-spinner").textContent =
      SPINNER_FRAMES[state.frame % SPINNER_FRAMES.length];
    document.getElementById("loading-text").textContent = state.message;
    document.getElementById("loading-percent").textContent =
      `${Math.round(state.percent)}%`;
    document.getElementById("loading-bar").style.width = `${state.percent}%`;
  };
  const showTimer = setTimeout(() => {
    if (state.closed) {
      return;
    }
    state.shown = true;
    render();
    const shown = dialog.uxpShowModal
      ? dialog.uxpShowModal({ title, resize: "none" })
      : dialog.showModal();
    Promise.resolve(shown).catch(() => {});
  }, LOADING_DELAY_MS);
  const spinTimer = setInterval(() => {
    state.frame += 1;
    if (state.shown) {
      render();
    }
  }, 120);
  return {
    update(percent, text) {
      state.percent = clampNumber(percent, state.percent, 100); // 只往前不倒退
      if (text) {
        state.message = text;
      }
      if (state.shown) {
        render();
      }
    },
    async done() {
      state.closed = true;
      clearTimeout(showTimer);
      clearInterval(spinTimer);
      if (state.shown) {
        try {
          dialog.close();
        } catch (_error) {
          // 已關閉
        }
        // 等這個視窗收掉再開下一個
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
}

function whenDialogsClosed() {
  if (openDialogCount <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => dialogWaiters.push(resolve));
}

// 開了不到這麼久就自己關掉（人來不及按）：不是使用者關的，再開一次
const DIALOG_BLINK_MS = 200;

// 跳窗關掉後先讓畫面更新，再做後面的事：馬上接著做，跳窗會停在畫面上、按鈕像卡住
const DIALOG_CLOSE_MS = 80;

function showDialog(dialog, title, options = {}) {
  openDialogCount += 1;
  const open = async (retry) => {
    const start = Date.now();
    const result = await (dialog.uxpShowModal
      ? dialog.uxpShowModal({ title, resize: "none", ...options })
      : dialog.showModal());
    if (result !== "confirm" && Date.now() - start < DIALOG_BLINK_MS && retry > 0) {
      logSpeed(`跳窗「${title}」自己關掉，重開`, start);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return open(retry - 1);
    }
    return result;
  };
  return open(2)
    .finally(() => new Promise((resolve) => setTimeout(resolve, DIALOG_CLOSE_MS)))
    .finally(releaseDialog)
    .then((result) => result === "confirm");
}

function releaseDialog() {
  openDialogCount = Math.max(openDialogCount - 1, 0);
  if (!openDialogCount) {
    const waiters = dialogWaiters;
    dialogWaiters = [];
    waiters.forEach((resolve) => resolve());
  }
}

// ---------- 真實素材：上傳一份圖層名稱一樣的真圖 PSD，Resize 的預覽和產出都改用它 ----------
//
// 樣板只存百分比位置，跟用哪張圖無關；模板的母版（假圖）只負責編輯版面。
// 真實素材沒有的編號圖層（例如 $Product2）會改用去掉編號的同名圖層（$Product）。

// 「產出Resize圖」上方勾選的模板（記在這台電腦）
const EXPORT_MODULES_KEY = "bannerResizer.exportModules";
// 只勾其中幾個 layout 的模板：{ 模板名稱: [layout 名稱] }；沒列在這裡的＝全部 layout
const EXPORT_LAYOUTS_KEY = "bannerResizer.exportLayouts";
const expandedExports = new Set(); // 下載清單裡展開 layout 的模板名稱（只記在這次）

// blackout：已調黑的圖層（layer id → 原本的圖層樣式；原本沒有＝null），還原時放回去
// blackoutAll：按了「psd調黑」（整份調黑中，之後上傳的新圖層也會蓋黑）
// blocks：「圖層調黑」換成黑色方塊的圖層（小寫名稱 → { blockId, originalId, name }）
// 每個尺寸模板各有自己的一份：在哪個尺寸按「套用工作區psd」「上傳kv.psd」就只套用到那個尺寸
const newRealMaterial = () => ({
  id: "", // 固定代號，複本收起來再打開也不變（預覽小圖快取用）
  doc: null, // 開著的複本；收起來時是 null
  file: null, // 收起來的 PSD（見 parkMaterial）
  dir: "",
  name: "",
  dirty: true, // 內容跟 file 不一樣，收起來前要存檔
  holds: 0, // 正在使用的動作數，> 0 時不收
  opening: null,
  parkFailed: false,
  discarded: false,
  cache: null, // 擷取好的預覽（有圖層沒擷取到就不記，下次重抓）
  captured: false, // 這次的內容已經擷取過，可以收起來了
  sizes: {}, // 收起來時記的圖層大小：名稱 → { w, h }
  layerNames: {}, // 收起來時記的調黑圖層：id → 名稱
  fileName: "",
  names: [],
  blackout: new Map(),
  blackoutAll: false,
  blocks: new Map(),
  // 用「上傳圖層psd」換過的圖層（layerNameKey）：一律顯示真實素材，不做比例檢查
  // （比例不符時用假圖的判斷是每次依目前 layout 重算，見 withAliasImages）
  accepted: new Set(),
  madeFor: new Map(), // 上面這些圖層是照哪個框做的（layerNameKey → { w, h }），進度表用
  pending: new Set(), // 套入模板了，但在跳窗按「尚未」的圖層（layerNameKey）：進度表還不算完成
  board: null, // 收起來時記的 $BG 資訊：{ w, h（KV 畫布）, children（看得到的子圖層數） }
  // 用「上傳圖層psd」換上的圖層，超出原 PSD 畫布的比例（layerNameKey → { left, top, right, bottom }，佔圖層寬高幾成）。
  // 例：重做好的 $BG 是 1200x628，但雲、島、草超出畫布 → 群組範圍 1571x655。
  // 預覽、量位置、產出都只取原畫布那塊，不然整個背景會被縮小、露出空白。比例不受縮放、移動影響
  overflows: new Map(),
});
const realMaterials = []; // { template, name, folder（module.json 所在資料夾）, material }
const realMaterialListeners = new Set();

// 這個模板的真實素材（沒給＝Resize 目前選的）；沒套用過回傳空的一份（只給人讀，寫入要用 setRealMaterial）
function materialFor(template = currentResizeTemplate ? currentResizeTemplate() : null) {
  const entry = template && findMaterialEntry(template);
  return entry ? entry.material : newRealMaterial();
}

function findMaterialEntry(template) {
  let entry = realMaterials.find((item) => item.template === template);
  if (!entry) {
    // module.json 重新載入後模板是新的物件：用名稱對回來（原本的模板還在清單裡就不算）
    entry = realMaterials.find(
      (item) =>
        item.name === template.name &&
        item.folder === materialFolderKey() &&
        !moduleStore.templates.includes(item.template),
    );
  }
  if (entry) {
    entry.template = template;
    entry.name = template.name; // 改過名稱也跟著更新
  }
  return entry || null;
}

// material 給 null＝取消這個模板的真實素材
function setRealMaterial(template, material) {
  const entry = findMaterialEntry(template);
  if (entry) {
    realMaterials.splice(realMaterials.indexOf(entry), 1);
    discardMaterial(entry.material);
  }
  if (material) {
    material.id = nextMaterialId();
    realMaterials.push({ template, name: template.name, folder: materialFolderKey(), material });
  }
}

// 這份文件是哪一份真實素材（一次產出多個模板時，不一定是目前選的那個）；不是真實素材回傳 null
function materialOfDoc(doc) {
  const entry = doc && realMaterials.find(({ material }) => material.doc && material.doc.id === doc.id);
  return entry ? entry.material : null;
}

// ---------- 真實素材收起來 ----------
// 複本只是給預覽、產出拿圖層用的，看起來像沒排好的 PSD，留在 Photoshop 會誤導人：
// 用完就存到外掛自己的資料夾（UXP data folder/materials）並關掉，要用時再打開。
// 檔案留到使用者按「取消真實素材」或重新套用為止，重開 Photoshop 也還在（materials/index.json）
const MATERIAL_FOLDER = "materials";
const MATERIAL_INDEX = "index.json";
let materialSeq = 0;
// 時間＋序號：重開外掛後也不會跟之前的重複
function nextMaterialId() {
  materialSeq += 1;
  return `${Date.now().toString(36)}-${materialSeq}`;
}
let scheduleMaterialPark = () => {}; // Resize 工作面板設定：閒下來就收

// 這個模板有沒有套用素材（複本開著或已經收起來都算）
function hasRealMaterial(template) {
  const material = materialFor(template);
  return isDocumentOpen(material.doc) || Boolean(material.file);
}

// 需要讀 PSD 的動作前呼叫：收起來的就打開；沒套用素材回傳 null
async function openRealMaterial(template) {
  const material = materialFor(template);
  if (isDocumentOpen(material.doc)) {
    return material.doc;
  }
  if (!material.file) {
    return null;
  }
  if (!material.opening) {
    let doc = null;
    material.opening = runModal(async () => {
      doc = await app.open(material.file);
    }, "開啟素材複本")
      .then(async () => {
        if (!doc) {
          throw new Error("打不開素材複本，請重新套用素材");
        }
        if (material.discarded) {
          await runModal(() => closeDocumentQuietly(doc), "關閉素材複本");
          return null;
        }
        material.doc = doc;
        material.dirty = false;
        remapMaterialLayerIds(material);
        return doc;
      })
      .finally(() => {
        material.opening = null;
        scheduleMaterialPark();
      });
  }
  return material.opening;
}

// 打開素材做事，做完之前不會被收起來。task(doc, material)；沒套用素材時 doc 是 null
async function withRealMaterial(template, task) {
  const material = materialFor(template);
  material.holds += 1;
  try {
    return await task(await openRealMaterial(template), material);
  } finally {
    material.holds -= 1;
    scheduleMaterialPark();
  }
}

// 改過素材複本的內容：收起來前要重新存檔，記住的預覽也不能再用
function markMaterialChanged(material) {
  material.dirty = true;
  material.cache = null;
  material.captured = false;
  material.parkFailed = false;
}

// 圖層 id 重開後通常不變；萬一變了，用收起來時記的名稱找回來（調黑的圖層一定要對得到，產出才不會露出原圖）
function remapMaterialLayerIds(material) {
  const newId = (id) => {
    const name = material.layerNames[id];
    const same = findLayerById(material.doc, id);
    if (same && (!name || String(same.name) === name)) {
      return id;
    }
    const byName = name && findLayerWhere(material.doc, (item) => String(item.name) === name);
    return byName ? byName.id : id;
  };
  material.blackout = new Map([...material.blackout].map(([id, effects]) => [newId(id), effects]));
  material.blocks.forEach((record) => {
    record.blockId = newId(record.blockId);
    record.originalId = newId(record.originalId);
  });
}

function readMaterialLayers(material) {
  material.sizes = {};
  material.names.forEach((name) => {
    const size = realLayerSize(material, name);
    if (size) {
      material.sizes[name] = { w: size.w, h: size.h };
    }
  });
  try {
    const background = findLayerByName(material.doc, "$BG");
    material.board = background ? backgroundInfo(material.doc, background) : null;
  } catch (_error) {
    material.board = null; // 讀不到只影響進度表，不擋存檔
  }
  material.layerNames = {};
  const ids = [...material.blackout.keys()];
  material.blocks.forEach((record) => ids.push(record.blockId, record.originalId));
  ids.forEach((id) => {
    const layer = findLayerById(material.doc, id);
    if (layer) {
      material.layerNames[id] = String(layer.name);
    }
  });
}

async function materialFolder() {
  const root = await localFileSystem.getDataFolder();
  try {
    return await root.getEntry(MATERIAL_FOLDER);
  } catch (_error) {
    return root.createFolder(MATERIAL_FOLDER);
  }
}

// 每次存都用新的資料夾：不會蓋到正開著的檔案，存到一半失敗也還有上一份
async function saveMaterialCopy(material) {
  const folder = await materialFolder();
  const dir = nextMaterialId();
  const base =
    stripExtension(String(material.doc.name))
      .replace(/_真實素材複本$/, "")
      .replace(/[\\/:*?"<>|]/g, "-")
      .slice(0, 60) || "KV";
  const name = `${base}_真實素材複本.psd`;
  const sub = await folder.createFolder(dir);
  const file = await sub.createFile(name, { overwrite: true });
  const doc = material.doc;
  try {
    await runModal(
      () => doc.saveAs.psd(file, { embedColorProfile: true, maximizeCompatibility: true }, true),
      "暫存素材複本",
    );
  } catch (error) {
    await deleteMaterialCopy({ file, dir });
    throw error;
  }
  return { file, dir, name };
}

async function deleteMaterialCopy({ file, dir }) {
  try {
    if (file) {
      await file.delete();
    }
    if (dir) {
      const folder = await materialFolder();
      await (await folder.getEntry(dir)).delete();
    }
  } catch (_error) {
    // 刪不掉就留著，不影響使用
  }
}

// 存檔 → 關掉複本
async function parkMaterial(material) {
  if (!material.dirty && material.file) {
    return closeMaterialCopy(material); // 沒改過不用存，很快
  }
  const busy = startBusy("儲存素材複本中，Photoshop 會停一下…");
  try {
    await busy.ready;
    if (material.holds > 0 || !isDocumentOpen(material.doc)) {
      return undefined; // 這段時間又有動作要用
    }
    return await closeMaterialCopy(material);
  } finally {
    busy.done();
  }
}

async function closeMaterialCopy(material) {
  const doc = material.doc;
  readMaterialLayers(material);
  if (material.dirty || !material.file) {
    const previous = { file: material.file, dir: material.dir };
    const saved = await saveMaterialCopy(material);
    if (material.discarded) {
      await deleteMaterialCopy(saved);
      return;
    }
    Object.assign(material, saved, { dirty: false });
    await deleteMaterialCopy(previous);
    await saveMaterialIndex();
  }
  if (material.holds > 0) {
    return; // 存檔期間又有動作要用
  }
  material.doc = null; // 先清掉再關：之後要用的動作會重新開檔，不會拿到正要關掉的這份
  await runModal(() => closeDocumentQuietly(doc), "收起素材複本");
  [...previewCacheByMaster.keys()]
    .filter((key) => key.startsWith(`${doc.id}|`))
    .forEach((key) => previewCacheByMaster.delete(key));
}

// 閒下來時收起所有開著的素材；目前這個尺寸要等預覽擷取好
async function parkRealMaterials() {
  const current = materialFor();
  for (const { material } of [...realMaterials]) {
    if (
      material.holds > 0 ||
      material.parkFailed ||
      !isDocumentOpen(material.doc) ||
      (material === current && !material.captured)
    ) {
      continue;
    }
    try {
      await parkMaterial(material);
    } catch (error) {
      material.parkFailed = true; // 不一直重試；內容有改過才再試
      await app.showAlert(
        `素材複本沒辦法自動收起來，會先留在 Photoshop 裡，請不要關掉它：${describeModalError(error)}`,
      );
    }
  }
}

// 取消或換掉的素材：關掉複本、刪掉暫存檔
async function discardMaterial(material) {
  material.discarded = true;
  const { doc } = material;
  material.doc = null;
  if (isDocumentOpen(doc)) {
    await runModal(() => closeDocumentQuietly(doc), "關閉素材複本").catch(() => {});
  }
  await deleteMaterialCopy(material);
  await saveMaterialIndex();
}

const materialFolderKey = () => (moduleStore.folder && moduleStore.folder.nativePath) || "";

// 記下每個尺寸收起來的素材，重開 Photoshop 後接著用
let materialIndexWrite = Promise.resolve(); // 一次只寫一個
function saveMaterialIndex() {
  materialIndexWrite = materialIndexWrite.then(writeMaterialIndex);
  return materialIndexWrite;
}

async function writeMaterialIndex() {
  const list = realMaterials
    .filter(({ material }) => material.file)
    .map(({ template, name, folder, material }) => ({
      template: template ? template.name : name,
      folder,
      dir: material.dir,
      name: material.name,
      fileName: material.fileName,
      names: material.names,
      sizes: material.sizes,
      layerNames: material.layerNames,
      accepted: [...material.accepted],
      madeFor: [...material.madeFor],
      pending: [...material.pending],
      board: material.board,
      overflows: [...material.overflows],
      blackout: [...material.blackout],
      blackoutAll: material.blackoutAll,
      blocks: [...material.blocks],
    }));
  try {
    const file = await (await materialFolder()).createFile(MATERIAL_INDEX, { overwrite: true });
    await file.write(JSON.stringify(list));
  } catch (_error) {
    // 記不住就只在這次使用
  }
}

// 模板清單變動：刪掉的模板連同它的素材一起清掉，改名的更新記錄
function syncMaterialsWithModules() {
  if (!materialsLoaded || !moduleStore.ready) {
    return;
  }
  const { templates } = moduleStore;
  realMaterials
    .filter(
      (item) =>
        item.folder === materialFolderKey() &&
        !templates.includes(item.template) &&
        !templates.some((template) => template.name === item.name),
    )
    .forEach((item) => {
      realMaterials.splice(realMaterials.indexOf(item), 1);
      discardMaterial(item.material);
    });
  saveMaterialIndex();
}

let materialsLoaded = false;
async function loadStoredMaterials() {
  if (materialsLoaded) {
    return;
  }
  materialsLoaded = true;
  let list = [];
  let folder = null;
  try {
    folder = await materialFolder();
    list = JSON.parse(await (await folder.getEntry(MATERIAL_INDEX)).read());
  } catch (_error) {
    return; // 還沒存過
  }
  for (const item of Array.isArray(list) ? list : []) {
    try {
      const file = await (await folder.getEntry(item.dir)).getEntry(item.name);
      realMaterials.push({
        template: null,
        name: item.template,
        folder: item.folder,
        material: {
          ...newRealMaterial(),
          id: nextMaterialId(),
          file,
          dir: item.dir,
          name: item.name,
          fileName: item.fileName,
          names: item.names,
          sizes: item.sizes || {},
          layerNames: item.layerNames || {},
          accepted: new Set(item.accepted),
          madeFor: new Map(item.madeFor || []),
          pending: new Set(item.pending || []),
          board: item.board || null,
          overflows: new Map(item.overflows),
          blackout: new Map(item.blackout),
          blackoutAll: Boolean(item.blackoutAll),
          blocks: new Map(item.blocks),
          dirty: false,
        },
      });
    } catch (_error) {
      // 檔案不見了：當作沒套用過
    }
  }
}

// 這份文件（真實素材）裡用「上傳圖層psd」換上的圖層，超出原 PSD 畫布的比例；沒有回傳 null
function uploadedOverflow(doc, name) {
  const material = materialOfDoc(doc);
  return (material && material.overflows.get(layerNameKey(name))) || null;
}

// { left, top, right, bottom } 加上寬高 → visibleBoxOf 用的格式
function boundsToBox(b) {
  return { ...b, width: b.right - b.left, height: b.bottom - b.top };
}

// 開著的素材複本（同步讀圖層用）；收起來時回傳 null，要讀 PSD 請用 openRealMaterial
function activeRealMaterial(template) {
  const { doc } = materialFor(template);
  return isDocumentOpen(doc) ? doc : null;
}

function onRealMaterialChanged(listener) {
  realMaterialListeners.add(listener);
}

// force：重新擷取（不用快取），例如真實素材裡的圖層被換掉
function notifyRealMaterialChanged(force = false) {
  renderRealMaterialLabel();
  realMaterialListeners.forEach((listener) => listener(force));
}

function renderRealMaterialLabel() {
  const active = hasRealMaterial();
  const material = materialFor();
  const template = currentResizeTemplate ? currentResizeTemplate() : null;
  document.getElementById("real-material-label").textContent = active
    ? `真實素材（只套用在 ${template.name}）：${material.fileName}`
    : template && realMaterials.length
      ? `${template.name} 還沒套用素材`
      : "";
  document.getElementById("btn-clear-real-material").style.display = active
    ? ""
    : "none";
  const blackout = document.getElementById("btn-blackout-real-material");
  if (blackout) {
    // 「psd調黑」目前用不到，先隱藏；之前就調黑的素材還是要能還原
    blackout.style.display = active && material.blackoutAll ? "" : "none";
    blackout.textContent = material.blackoutAll ? "psd原色" : "psd調黑";
  }
}

// 樣板要顯示、但真實素材沒有（也沒有去掉編號的圖層可代替）的圖層
// → { 名稱: { count: 用到它的樣板數, width, height: 用到的最大尺寸（px，量不到高度時為 0） } }
// Resize 分頁目前選的模板（由 Resize 工作面板設定）
let currentResizeTemplate = null;
onModuleStoreChanged(syncMaterialsWithModules);
// Resize 分頁目前選的 layout（樣板）
let currentResizeVariant = null;

// ---------- 真實素材的圖層比例檢查（所有圖層） ----------
// 目前 layout 裡每個圖層的框，跟真實素材裡那個圖層的寬高比相差幾倍：
//   < 1.5 倍：正常套入（等比放進框，差不多填滿）
//   ≥ 1.5 倍：預覽改用母版的假色圖（切 layout 時自動判斷），上傳真實素材時跳窗列出來，
//             可以勾選後帶到「AI面板 → 圖層重製」。預覽、跳窗、進度表用同一個標準
// 不檢查：$BG（一律滿版）、拉伸類（框本來就會變形）、隱藏的、沒有框高的、用「上傳圖層psd」換過的
const RATIO_PLACEHOLDER = 1.5;
// $BG 會自動裁切到滿版，不會變形，但多個子圖層的背景裁掉太多要重排：畫布比例差這麼多就列出來
const RATIO_BACKGROUND = 1.3;

// 寬 ÷ 高 → 橫／偏橫／方／偏直／直（跳窗說明用；後面附上寬高比數字）
function shapeOfRatio(r) {
  const shape = r >= 2 ? "橫" : r >= 1.3 ? "偏橫" : r > 0.77 ? "方" : r > 0.5 ? "偏直" : "直";
  return `${shape} ${Math.round(r * 100) / 100}`;
}

// 真實素材裡對應的圖層：同名，沒有就用去掉編號的（$Product2 → $Product）
function findRealLayerFor(doc, name) {
  return findLayerByName(doc, name) || findLayerByName(doc, String(name).replace(/\d+$/, ""));
}

// 這個圖層在 layout 裡的框（px）；沒有框高（高度隨圖層比例）回傳 null
function frameSizeOf(template, variant, name) {
  const spec = variant && variant.elements && variant.elements[name];
  if (!spec || !(Number(spec.widthPercent) > 0) || !(Number(spec.heightPercent) > 0)) {
    return null;
  }
  const canvas = variantCanvasSize(template.values, variant);
  return {
    w: Math.round((Number(spec.widthPercent) / 100) * canvas.width),
    h: Math.round((Number(spec.heightPercent) / 100) * canvas.height),
    canvasW: canvas.width,
    canvasH: canvas.height,
  };
}

// 素材裡這個圖層的名稱和大小（$Product2 沒有就看 $Product）；收起來時用記下的大小。沒有回傳 null
function realLayerSize(material, name) {
  if (material.cache && material.cache.images) {
    // 擷取預覽時已經量過：不要再問 Photoshop。每讀一個圖層屬性都要跟 Photoshop 來回一次，
    // 整份找一遍要上千次，面板會卡住十幾秒
    const found = matchLayerName(material.names, name) || matchLayerName(material.names, String(name).replace(/\d+$/, ""));
    const image = found && material.cache.images[found];
    return found ? { name: found, w: image ? image.width : 0, h: image ? image.height : 0 } : null; // 沒有圖＝空圖層
  }
  if (!isDocumentOpen(material.doc)) {
    const found = matchLayerName(material.names, name) || matchLayerName(material.names, String(name).replace(/\d+$/, ""));
    const size = found && material.sizes[found];
    return size ? { name: found, w: size.w, h: size.h } : null;
  }
  const layer = findRealLayerFor(material.doc, name);
  if (!layer) {
    return null;
  }
  try {
    const b = readLayerBounds(layer);
    return { name: String(layer.name), w: Math.round(b.right - b.left), h: Math.round(b.bottom - b.top) };
  } catch (_error) {
    return null;
  }
}

// 比例相差 ≥ minDiff 倍的圖層（差最多的排前面）
function ratioMismatches(material, minDiff = RATIO_PLACEHOLDER, template, variant) {
  template = template || (currentResizeTemplate ? currentResizeTemplate() : null);
  variant = variant || (currentResizeVariant ? currentResizeVariant() : null);
  if (!material || !template || !template.values || !variant || !variant.elements) {
    return [];
  }
  const { accepted } = material;
  const out = [];
  Object.keys(variant.elements).forEach((name) => {
    const spec = variant.elements[name];
    if (sameLayerName(name, "$BG") || !spec || spec.hidden || isStretched(name, spec)) {
      return;
    }
    const frame = frameSizeOf(template, variant, name);
    const layer = frame ? realLayerSize(material, name) : null;
    if (!layer || accepted.has(layerNameKey(layer.name)) || accepted.has(layerNameKey(name))) {
      return;
    }
    const layerW = layer.w;
    const layerH = layer.h;
    if (!(layerW > 0 && layerH > 0 && frame.w > 0 && frame.h > 0)) {
      return;
    }
    const fr = frame.w / frame.h;
    const lr = layerW / layerH;
    const diff = Math.max(fr / lr, lr / fr);
    if (diff >= minDiff) {
      out.push({
        name,
        layerName: layer.name,
        frameW: frame.w,
        frameH: frame.h,
        layerW,
        layerH,
        canvasW: frame.canvasW,
        canvasH: frame.canvasH,
        diff,
        templateName: template.name || "",
        variantName: variant.outputDocument || "",
      });
    }
  });
  return out.sort((a, b) => b.diff - a.diff);
}

// 群組裡看得到、有內容的圖層數；一般群組往裡數，跟 AI面板 → 圖層重製列出來的一樣
function countVisibleChildren(group) {
  return listLayers(group).reduce((count, child) => {
    if (!child.visible) {
      return count;
    }
    if (canSearchChildren(child) && !String(child.name || "").trim().startsWith("$")) {
      return count + countVisibleChildren(child);
    }
    try {
      const b = readLayerBounds(child);
      return b.right - b.left >= 1 && b.bottom - b.top >= 1 ? count + 1 : count;
    } catch (_error) {
      return count;
    }
  }, 0);
}

// $BG 的比例看 KV 畫布（圖層本身常超出畫布）；children＝看得到的子圖層數，不是群組算 1
function backgroundInfo(doc, layer) {
  const container = getMcdSourceContainer(doc, [], dollarLayerNames(doc));
  const board = container === doc ? null : readLayerBounds(container);
  return {
    w: Math.round(board ? board.right - board.left : unitNumber(doc.width)),
    h: Math.round(board ? board.bottom - board.top : unitNumber(doc.height)),
    children: canSearchChildren(layer) ? countVisibleChildren(layer) : 1,
  };
}

// $BG 要不要列進「圖層比例不符」：2 個以上看得到的子圖層（只有一張圖就直接裁切）、畫布比例差很多。
// 回傳跟 ratioMismatches 一樣的項目（多了 children＝子圖層數），不用列就回傳 null
function backgroundMismatch(doc, template, variant) {
  if (!template || !template.values || !variant || !variant.elements) {
    return null;
  }
  const name = Object.keys(variant.elements).find((key) => sameLayerName(key, "$BG"));
  const layer = name && !variant.elements[name].hidden ? findRealLayerFor(doc, name) : null;
  if (!layer || !canSearchChildren(layer)) {
    return null;
  }
  const { w: layerW, h: layerH, children } = backgroundInfo(doc, layer);
  const canvas = variantCanvasSize(template.values, variant);
  const from = layerW / layerH;
  const to = canvas.width / canvas.height;
  const diff = Math.max(from / to, to / from);
  if (children < 2 || !(diff >= RATIO_BACKGROUND)) {
    return null;
  }
  return {
    name,
    layerName: String(layer.name),
    frameW: canvas.width,
    frameH: canvas.height,
    layerW,
    layerH,
    canvasW: canvas.width,
    canvasH: canvas.height,
    diff,
    children,
    templateName: template.name || "",
    variantName: variant.outputDocument || "",
  };
}

// ---------- 進度表（畫面在 progress.js） ----------

// 圖層在 layout 裡的框；$BG 是整個畫布，沒有框高回傳 null
function progressFrame(template, variant, name) {
  if (sameLayerName(name, "$BG")) {
    const canvas = variantCanvasSize(template.values, variant);
    return { w: canvas.width, h: canvas.height };
  }
  return frameSizeOf(template, variant, name);
}

// 這個 layout 每個圖層的狀態 → { 圖層名稱: done／ok／todo／missing }；隱藏的不列
function progressCells(template, variant) {
  const material = materialFor(template);
  if (isDocumentOpen(material.doc) && !material.cache && !material.captured) {
    throw new Error("素材還在擷取"); // 擷取完會再更新一次，不要在這裡逐一問 Photoshop
  }
  const cells = {};
  Object.keys(variant.elements || {}).forEach((name) => {
    const spec = variant.elements[name];
    if (!spec || spec.hidden) {
      return;
    }
    const isBackground = sameLayerName(name, "$BG");
    let size = realLayerSize(material, name);
    const key = size ? layerNameKey(size.name) : "";
    const accepted = Boolean(size) && (material.accepted.has(key) || material.accepted.has(layerNameKey(name)));
    let free = isStretched(name, spec);
    if (size && size.w >= 1 && isBackground && !accepted) {
      if (!material.board && isDocumentOpen(material.doc)) {
        const layer = findRealLayerFor(material.doc, name);
        material.board = layer ? backgroundInfo(material.doc, layer) : null; // 只量一次；換上新的 $BG 就用不到了
      }
      const { board } = material;
      free = !board || board.children < 2; // 只有一張圖的背景直接裁切；舊的記錄沒有就不判斷
      size = board || size;
    }
    cells[name] = window.progressCheck.statusOf({
      size,
      frame: progressFrame(template, variant, name),
      accepted,
      pending: material.pending.has(key) || material.pending.has(layerNameKey(name)),
      madeFor: material.madeFor.get(key) || material.madeFor.get(layerNameKey(name)),
      free,
      limit: isBackground ? RATIO_BACKGROUND : RATIO_PLACEHOLDER, // 跟預覽改用假圖的標準一樣
    });
  });
  return cells;
}

function refreshProgress() {
  if (typeof window.scheduleProgress === "function") {
    window.scheduleProgress();
  }
  if (typeof window.scheduleExportCheck === "function") {
    window.scheduleExportCheck();
  }
}

// ---------- 產出前檢查（畫面在 exportcheck.js） ----------
const EXPORT_OVER_PX = 2; // 超出畫布不到 2px 是進位誤差
const EXPORT_SMALL_PX = 12; // 產出後不到這麼高，字大概看不清楚

// 圖層產出後在畫布上的範圍（px）；算不出來回傳 null。跟產出用同一套算法（fitInFrame）
function exportRect(template, variant, name, size) {
  const spec = variant.elements[name];
  const canvas = variantCanvasSize(template.values, variant);
  const aspect = (size.h / size.w) * (canvas.width / canvas.height);
  // 裁切填滿的，框外會被遮掉：看框就好
  const rect = isCovered(name, spec) ? frameRectOf(spec) : fitInFrame(name, spec, aspect);
  const out = {
    left: (rect.left / 100) * canvas.width,
    top: (rect.top / 100) * canvas.height,
    w: (rect.width / 100) * canvas.width,
    h: (rect.height / 100) * canvas.height,
  };
  return Object.values(out).every(Number.isFinite) ? { ...out, canvas } : null;
}

// 這個 layout 產出會有的問題 → [{ level, variant, name, text, status }]；status＝點下去要做什麼（見 openFromProgress）
function exportIssues(template, variant) {
  const material = materialFor(template);
  const cells = progressCells(template, variant);
  const issues = [];
  Object.keys(cells).forEach((name) => {
    const add = (level, text, status) => issues.push({ level, variant, name, text, status });
    const size = realLayerSize(material, name);
    if (cells[name] === "missing" || !size) {
      add("error", "缺圖層，產出會少這一塊", "missing");
      return;
    }
    if (cells[name] === "todo") {
      const pending = material.pending.has(layerNameKey(size.name)) || material.pending.has(layerNameKey(name));
      add("warn", pending ? "套入了，還沒確認完成" : "還沒重製，比例差很多", "todo");
    }
    const rect = sameLayerName(name, "$BG") ? null : exportRect(template, variant, name, size); // $BG 一定鋪滿
    if (!rect) {
      return;
    }
    const over = Math.max(
      -rect.left,
      -rect.top,
      rect.left + rect.w - rect.canvas.width,
      rect.top + rect.h - rect.canvas.height,
    );
    if (over > EXPORT_OVER_PX) {
      add("warn", `超出畫布 ${Math.round(over)}px`, "ok");
    }
    if (rect.h < EXPORT_SMALL_PX) {
      add("warn", `只有 ${Math.round(rect.h)}px 高，可能看不清楚`, "ok");
    }
  });
  return issues;
}

// 跳窗：列出比例差很多的圖層（預設全勾）；按「跳轉AI圖層重製」回傳勾選的名稱，取消回傳 null
async function askRemakeLayers(list) {
  const dialog = document.getElementById("kv-ratio-dialog");
  const box = document.getElementById("kv-ratio-list");
  if (!dialog || !box) {
    return null;
  }
  const first = list[0];
  document.getElementById("kv-ratio-text").textContent =
    `以下圖層的比例跟這個 layout（${first.variantName || first.templateName}）的框差很多${list.some((item) => !item.children) ? "，先用假圖顯示" : ""}：`;
  box.innerHTML = "";
  const checks = [];
  list.forEach((item) => {
    // 不用 settings-field-row：那個 class 會把 input 變成白底、撐滿的輸入框
    const label = document.createElement("label");
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "8px";
    label.style.margin = "6px 0";
    label.style.color = "#FFFFFF";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = true;
    check.style.margin = "0";
    const lr = item.layerW / item.layerH;
    const fr = item.frameW / item.frameH;
    const text = document.createElement("span");
    text.style.color = "#FFFFFF";
    text.textContent =
      `${item.name}　素材 ${item.layerW}x${item.layerH}（${shapeOfRatio(lr)}）→ 框 ${item.frameW}x${item.frameH}（${shapeOfRatio(fr)}）` +
      (item.children ? `\n${item.children} 個子圖層；不重製就直接裁切成滿版，會裁掉一部分` : "");
    text.style.whiteSpace = "pre-wrap";
    label.appendChild(check);
    label.appendChild(text);
    box.appendChild(label);
    checks.push([check, item.name]);
  });
  const ok = await showDialog(dialog, "圖層比例不符");
  if (!ok) {
    return null;
  }
  return checks.filter(([check]) => check.checked).map(([, name]) => name);
}

// 範圍跟目標框只差一點點（縮放的進位誤差，1% 以內）：直接用目標框的大小、中心不變，邊緣才不會露出細白線
function snapRegion(b, w, h) {
  const near = (size, target) => Math.abs(size - target) <= Math.max(2, target * 0.01);
  if (!near(b.right - b.left, w) || !near(b.bottom - b.top, h)) {
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
  }
  const left = Math.round((b.left + b.right - w) / 2);
  const top = Math.round((b.top + b.bottom - h) / 2);
  return { left, top, right: left + w, bottom: top + h };
}

// 圖層重製要用的資料：模板＋layout＋圖層 → 來源 PSD 裡的圖層、目標框大小（給 openLayerToolForKv）
function remakeInfoFor(doc, template, variant, name) {
  const layer = findRealLayerFor(doc, name);
  if (!layer) {
    return null;
  }
  let b;
  try {
    b = visibleLayerBounds(doc, layer, String(layer.name));
  } catch (_error) {
    return null;
  }
  const layerW = Math.max(1, Math.round(b.right - b.left));
  const layerH = Math.max(1, Math.round(b.bottom - b.top));
  const canvas = variantCanvasSize(template.values, variant);
  const spec = (variant.elements && variant.elements[name]) || {};
  // 框：$BG 或沒設定寬度＝整個畫布；沒設定高度＝照圖層比例
  let frameW = canvas.width;
  let frameH = canvas.height;
  if (!sameLayerName(name, "$BG") && Number(spec.widthPercent) > 0) {
    frameW = Math.round((Number(spec.widthPercent) / 100) * canvas.width);
    frameH =
      Number(spec.heightPercent) > 0
        ? Math.round((Number(spec.heightPercent) / 100) * canvas.height)
        : Math.round((frameW * layerH) / layerW);
  }
  return {
    doc,
    layerName: String(layer.name),
    region: snapRegion(b, frameW, frameH), // 圖層重製的畫布裁成這一塊
    frameW: Math.max(1, frameW),
    frameH: Math.max(1, frameH),
    layerW,
    layerH,
    canvasW: canvas.width,
    canvasH: canvas.height,
    templateName: template.name || "",
    variantName: variant.outputDocument || "",
    // 原本的 KV 檔名（複本的名稱帶有尺寸，不同尺寸會不一樣）：記住圖層說明用
    sourceName: ((materialOfDoc(doc) || {}).fileName || String(doc.name)).replace(/（複本）$/, ""),
  };
}

// 圖層重製的來源 PSD（沒套用素材時）：模板的母版，沒開就開一份複本
async function remakeSourceDoc(template) {
  if (!template || !template.source) {
    return null;
  }
  let doc = findOpenDocumentForTemplate(template);
  if (!doc) {
    const file = await resolveTemplateSourceFile(template.source);
    if (!file) {
      return null;
    }
    doc = await openTemplateWorkingCopy(file, template);
  }
  return doc;
}

// 給「AI面板 → 圖層重製」用：Resize 的模板清單、某個模板的 layout、算圖層的目標框
window.resizeRemakeApi = {
  // AI面板「套入模板」：把重製好的圖層（存好的暫存 PSD）放進真實素材，取代 name
  // variant：右邊是照哪個 layout 的框重製的（沒給＝左邊目前選的）
  // 把調整後的圖層寫回 template 的素材（不管左邊目前選哪個尺寸）；完成狀態照原本的
  writeRemade: async (template, name, file, variant, finished) => {
    if (!hasRealMaterial(template)) {
      await app.showAlert(`「${template.name}」已經沒有套用素材，沒辦法寫入 ${name}`);
      return false;
    }
    const target = matchLayerName(materialFor(template).names, name) || name;
    const done = await replaceRealLayer(template, target, () => ({ [target]: file }), variant);
    if (done) {
      await window.resizeRemakeApi.setFinished(template, target, finished);
    }
    return done;
  },
  placeRemade: async (name, file, variant) => {
    const template = currentResizeTemplate ? currentResizeTemplate() : null;
    if (!template || !hasRealMaterial(template)) {
      await app.showAlert("左邊目前選的尺寸還沒套用素材：請先在 Resize 按「套用工作區psd」或「上傳kv.psd」，才能套入模板。");
      return false;
    }
    const target = matchLayerName(materialFor(template).names, name) || name;
    const done = await replaceRealLayer(template, target, () => ({ [target]: file }), variant);
    if (typeof window.resizeSelectLayer === "function") {
      window.resizeSelectLayer(target);
    }
    return done;
  },
  // 接下來還要用同一份素材：先不要收起來（省下存檔、關掉、再打開）。回傳放開用的函式
  hold: (template) => {
    const material = materialFor(template);
    let held = true;
    material.holds += 1;
    return () => {
      if (held) {
        held = false;
        material.holds -= 1;
        scheduleMaterialPark();
      }
    };
  },
  // 現在就把素材複本存好收起來，不等閒置
  saveNow: () => (typeof window.resizeParkNow === "function" ? window.resizeParkNow() : Promise.resolve()),
  // 這個尺寸的素材裡，這個圖層重製（換）過了沒：null＝還沒；{ finished }＝套入過，使用者說完成了沒
  remadeState: (template, name) => {
    const material = materialFor(template);
    const key = layerNameKey(name);
    return material.accepted.has(key) ? { finished: !material.pending.has(key) } : null;
  },
  // 套入模板後使用者說完成了沒：沒完成的在進度表維持 ⚠️
  setFinished: (template, name, finished) => {
    const material = materialFor(template);
    material.pending[finished ? "delete" : "add"](layerNameKey(name));
    refreshProgress();
    return saveMaterialIndex();
  },
  templates: () =>
    moduleStore.templates.filter((template) => template && template.values && template.values.variants.length),
  // 打開來源 PSD 給 task(doc) 用：有素材用素材（做完才會收起來），否則用模板的母版
  withSource: async (template, task) =>
    template && hasRealMaterial(template)
      ? withRealMaterial(template, task)
      : task(await remakeSourceDoc(template)),
  infoFor: remakeInfoFor,
  // 圖層在 layout 裡的框（算法跟 remakeInfoFor 一樣，不用開 PSD）；ratio＝圖層寬÷高，沒設框高時用
  frameOf: (template, variant, name, ratio) => {
    const canvas = variantCanvasSize(template.values, variant);
    const spec = variant.elements[name];
    let w = canvas.width;
    let h = canvas.height;
    if (!sameLayerName(name, "$BG") && Number(spec.widthPercent) > 0) {
      w = Math.round((Number(spec.widthPercent) / 100) * canvas.width);
      h = Number(spec.heightPercent) > 0 ? Math.round((Number(spec.heightPercent) / 100) * canvas.height) : Math.round(w / ratio);
    }
    return { w: Math.max(1, w), h: Math.max(1, h), canvasW: canvas.width, canvasH: canvas.height };
  },
  current: () => ({
    template: currentResizeTemplate ? currentResizeTemplate() : null,
    variant: currentResizeVariant ? currentResizeVariant() : null,
  }),
};

// 比例差很多、建議重製的圖層；背景排最後：先做一定要處理的
function remakeCandidates(doc, template, variant) {
  const list = ratioMismatches(materialOfDoc(doc), RATIO_PLACEHOLDER, template, variant);
  const background = backgroundMismatch(doc, template, variant);
  return background ? [...list, background] : list;
}

// 上傳真實素材的最後一步：比例差 ≥ 1.5 倍的圖層跳窗（要在擷取預覽之前），再更新預覽；
// 按「跳轉AI圖層重製」就帶著勾選的圖層到 AI面板 → 圖層重製
async function finishRealMaterialUpload(doc, template, variant) {
  const list = remakeCandidates(doc, template, variant);
  const picked = list.length ? await askRemakeLayers(list) : null;
  const remake = Boolean(picked && picked.length);
  if (remake) {
    // 左右並排後 Resize 一直看得到：圖層重製複製圖層時先暫停預覽擷取，不跟它搶 Photoshop，做完再補
    resizePreviewPaused = true;
  }
  notifyRealMaterialChanged();
  if (remake && typeof window.openLayerRemake === "function") {
    try {
      await window.openLayerRemake({ template, variant, layers: picked });
    } finally {
      resizePreviewPaused = false;
      if (typeof window.resumeResizePreview === "function") {
        window.resumeResizePreview();
      }
    }
  } else {
    resizePreviewPaused = false;
  }
}

// only：只看這個模板（目前選的）；沒給就看全部模板。隱藏（hidden: true）的圖層不算
function missingRealLayers(names, only) {
  const have = new Set(names.map(layerNameKey));
  const missing = {};
  (only ? [only] : moduleStore.templates)
    .filter((template) => !template.builtin && template.values)
    .forEach((template) => {
      template.values.variants.forEach((variant) => {
        const canvasW = variant.width || template.values.width || 0;
        const canvasH = variant.height || template.values.height || 0;
        Object.keys(variant.elements || {}).forEach((name) => {
          const spec = variant.elements[name];
          if (
            !spec ||
            spec.hidden ||
            have.has(layerNameKey(name)) ||
            have.has(layerNameKey(name.replace(/\d+$/, "")))
          ) {
            return;
          }
          const info =
            missing[name] ||
            (missing[name] = { count: 0, width: 0, height: 0 });
          info.count += 1;
          // $BG 鋪滿畫布，大小就是畫布（模板裡的寬可能是舊背景的放大倍率）
          const isBackground = sameLayerName(name, "$BG");
          const w = isBackground ? canvasW : Math.round(((Number(spec.widthPercent) || 0) / 100) * canvasW);
          const h = isBackground ? canvasH : Math.round(((Number(spec.heightPercent) || 0) / 100) * canvasH);
          if (w * Math.max(h, 1) > info.width * Math.max(info.height, 1)) {
            info.width = w;
            info.height = h;
          }
        });
      });
    });
  return missing;
}

function describeMissingSize(info) {
  if (!info.width) {
    return "";
  }
  return info.height
    ? `寬:${info.width}px；高:${info.height}px`
    : `寬:${info.width}px`;
}

// 選一個圖檔或 PSD 當圖層（取消回傳 null）
function pickLayerFile() {
  return localFileSystem.getFileForOpening({
    types: ["png", "jpg", "jpeg", "psd", "psb", "webp", "gif", "tif", "tiff"],
  });
}

// 跳窗列出缺少的圖層，每個可以選一個檔案（png／jpg／psd…）；按「套用」回傳 { 名稱: 檔案 }，略過回傳 null。
// 注意：對話框開著時不能執行 Photoshop 指令，所以只在這裡選檔，關掉後才放進文件
// options：title 視窗標題、text 說明文字、skip／apply 兩個按鈕的字（沒給就用「上傳缺少的圖層」的預設）
async function askMissingLayerFiles(missing, options = {}) {
  const dialog = document.getElementById("missing-layers-dialog");
  const listNode = document.getElementById("missing-layers-list");
  if (!dialog || !listNode) {
    return null;
  }
  const textNode = dialog.querySelector(".dialog-text");
  const skipButton = document.getElementById("btn-missing-layers-skip");
  const applyButton = document.getElementById("btn-missing-layers-apply");
  if (textNode) {
    textNode.textContent =
      options.text || "真實素材缺少以下圖層，請上傳缺少的圖層";
  }
  if (skipButton) {
    skipButton.textContent = options.skip || "略過";
  }
  if (applyButton) {
    applyButton.textContent = options.apply || "套用";
  }
  const chosen = {};
  listNode.innerHTML = "";
  Object.keys(missing).forEach((name) => {
    const info = missing[name];
    const row = document.createElement("div");
    row.className = "settings-field-row";
    row.style.justifyContent = "space-between";
    const label = document.createElement("span");
    const size = describeMissingSize(info);
    label.textContent = `${name}${size ? `（${size}）` : ""}${info.count ? `・${info.count} 個樣板` : ""}`;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "上傳";
    // 選了哪個檔案：獨立一行顯示在名稱下面（放在同一行會被擠掉看不到）
    const fileLabel = document.createElement("div");
    fileLabel.style.fontSize = "12px";
    fileLabel.style.margin = "0 0 10px";
    fileLabel.style.color = "#aaaaaa";
    fileLabel.textContent = "尚未選擇檔案";
    button.addEventListener("click", async () => {
      try {
        const file = await pickLayerFile();
        if (file) {
          chosen[name] = file;
          fileLabel.textContent = `✓ 已選擇：${file.name}`;
          fileLabel.style.color = "#6fdc8c";
          button.textContent = "重新選擇";
        }
      } catch (error) {
        fileLabel.textContent = `無法選擇：${error.message || error}`;
        fileLabel.style.color = "#ff8080";
      }
    });
    row.appendChild(label);
    row.appendChild(button);
    listNode.appendChild(row);
    listNode.appendChild(fileLabel);
  });
  const ok = await showDialog(dialog, options.title || "上傳缺少的圖層");
  return ok && Object.keys(chosen).length ? chosen : null;
}

// 把檔案放進 doc 成為一個智慧型物件圖層，回傳新圖層
// keepGroup：保留圖層，不包成智慧型物件——檔案裡只有一個群組就直接複製那個群組；
// 有好幾個圖層（例如圖層重製下載的 Tablet、Title1…Border）就先包成一個群組再複製
async function placeFileAsLayer(doc, file, keepGroup = false) {
  placeFileAsLayer.lastOverflow = null;
  const before = allLayerIdsIn(doc);
  const findNew = () =>
    findLayerWhere(doc, (item) => !before.has(item.id)) ||
    (doc.activeLayers || []).find((item) => item && !before.has(item.id)) ||
    null;
  // 不用「置入」：有些文件（例如真實素材）不能置入，Photoshop 會自己跳出
  // 「此文件無法使用置入指令」的警告（擋不掉），所以直接用開檔複製的方式
  let reason = "";
  let layer = null;
  // 開啟檔案 → 所有圖層包成一個智慧型物件 → 複製到 doc → 關閉來源（不存檔）
  let src = null;
  try {
    src = await app.open(file);
    app.activeDocument = src;
    const tops = listLayers(src);
    if (!tops.length) {
      throw new Error("檔案裡沒有圖層");
    }
    await action.batchPlay(
      [
        {
          _obj: "select",
          _target: tops.map((item) => ({ _ref: "layer", _id: item.id })),
          makeVisible: false,
          layerID: tops.map((item) => item.id),
        },
      ],
      { synchronousExecution: true },
    );
    let groupLayer = keepGroup && tops.length === 1 && isLayerGroup(tops[0]) ? tops[0] : null;
    if (keepGroup && !groupLayer && tops.length > 1) {
      // 上面已經全選了：「群組圖層」（Cmd+G）
      await action.batchPlay(
        [
          {
            _obj: "make",
            _target: [{ _ref: "layerSection" }],
            from: { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
            _options: { dialogOptions: "dontDisplay" },
          },
        ],
        { synchronousExecution: true },
      );
      const made = src.activeLayers && src.activeLayers[0];
      groupLayer = made && isLayerGroup(made) ? made : null;
    }
    const asGroup = Boolean(groupLayer);
    if (!asGroup && (tops.length > 1 || !isSmartObject(tops[0]))) {
      await action.batchPlay(
        [
          {
            _obj: "newPlacedLayer",
            _options: { dialogOptions: "dontDisplay" },
          },
        ],
        { synchronousExecution: true },
      );
    }
    const packed = asGroup
      ? groupLayer
      : (src.activeLayers && src.activeLayers[0]) || listLayers(src)[0];
    // 圖層超出這份 PSD 畫布的比例（例如背景的雲、草超出畫布）：放進去後只拿畫布那塊當大小和位置
    placeFileAsLayer.lastOverflow = canvasOverflowOf(src, packed);
    const copied = await packed.duplicate(doc);
    if (copied && copied.id && !before.has(copied.id)) {
      layer = copied;
    }
  } catch (error) {
    reason = reason || describeModalError(error);
  } finally {
    if (src) {
      try {
        src.closeWithoutSaving();
      } catch (_error) {
        // 關不掉就留著，使用者可自行關閉
      }
    }
    app.activeDocument = doc;
  }
  layer = layer || findNew();
  if (!layer) {
    throw new Error(`放入後找不到新圖層${reason ? `（${reason}）` : ""}`);
  }
  return layer;
}

// 圖層在面板上的位置：下面有同層的圖層 → 放在它上面；否則放在上面那層的下面；都沒有 → 放進同一個群組
function stackAnchor(doc, layer) {
  // 最上層圖層的 parent 是 null（或文件本身），群組／工作區域才算容器
  const up = layer.parent;
  const parent = up && (isLayerGroup(up) || up.isArtboard) ? up : doc;
  const siblings = listLayers(parent);
  const index = siblings.findIndex((item) => item.id === layer.id);
  if (index < 0) {
    return null;
  }
  const below = siblings[index + 1];
  if (below) {
    return { target: below, placement: constants.ElementPlacement.PLACEBEFORE };
  }
  const above = siblings[index - 1];
  if (above) {
    return { target: above, placement: constants.ElementPlacement.PLACEAFTER };
  }
  return parent !== doc ? { target: parent, placement: constants.ElementPlacement.PLACEINSIDE } : null;
}

// 刪掉圖層；是群組就連裡面的圖層一起刪（只刪群組時，有些版本會把子圖層留在外面）
async function deleteLayerDeep(doc, layer) {
  const ids = [layer.id];
  if (canSearchChildren(layer)) {
    (function walk(node) {
      for (const child of listLayers(node)) {
        ids.push(child.id);
        if (canSearchChildren(child)) {
          walk(child);
        }
      }
    })(layer);
  }
  try {
    await action.batchPlay(
      [{ _obj: "delete", _target: [{ _ref: "layer", _id: layer.id }] }],
      { synchronousExecution: true },
    );
  } catch (_error) {
    await layer.delete();
  }
  // 還留著的子圖層（群組被刪但內容掉出來）也刪掉
  const left = allLayerIdsIn(doc);
  for (const id of ids.slice(1).reverse()) {
    if (!left.has(id)) {
      continue;
    }
    const stray = findLayerWhere(doc, (item) => item.id === id);
    if (stray) {
      try {
        await stray.delete();
      } catch (_error) {
        // 刪不掉就留著
      }
    }
  }
}

// 把選的檔案以智慧型物件放進真實素材，圖層改名成缺少的名稱，放在其他 $ 圖層所在的工作區域；
// 大小等比縮到樣板用到的最大尺寸，置中。只改開著的文件，不自動存檔。
// replace：文件裡已經有同名圖層時先刪掉舊的（「上傳圖層psd」換圖）
async function placeMissingLayers(doc, files, missing, replace = false) {
  const placed = [];
  const failed = [];
  const overflows = {}; // 圖層名稱 → 超出原 PSD 畫布的比例（沒有超出就沒有這個 key，$BG 一定有）
  await runModal(async () => {
    app.activeDocument = doc;
    for (const name of Object.keys(files)) {
      try {
        // 換圖：記住舊圖層在圖層面板的位置、是不是群組，新圖層放回同一個位置
        let anchor = null;
        let wasGroup = false;
        if (replace) {
          const first = findLayerByName(doc, name);
          if (first) {
            wasGroup = isLayerGroup(first);
            anchor = stackAnchor(doc, first);
          }
          let old = first;
          let guard = 0;
          while (old && guard++ < 20) {
            await deleteLayerDeep(doc, old);
            old = findLayerByName(doc, name);
          }
        }
        const container = getMcdSourceContainer(doc, [], dollarLayerNames(doc));
        // 「上傳圖層psd」換圖（或舊的是群組）：PSD 裡的圖層保留成群組，之後「AI圖層重製」才看得到子圖層
        const layer = await placeFileAsLayer(doc, files[name], replace || wasGroup);
        const overflow = placeFileAsLayer.lastOverflow;
        if (overflow || sameLayerName(name, "$BG")) {
          // $BG 沒超出也要記：換上的背景可能比 KV 的畫布大，有記錄才不會再被 KV 畫布裁一次
          overflows[name] = overflow || { left: 0, top: 0, right: 0, bottom: 0 };
        }
        layer.name = name;
        if (anchor && typeof layer.move === "function") {
          try {
            await layer.move(anchor.target, anchor.placement);
          } catch (_error) {
            anchor = null; // 放不回原位就照預設放
          }
        }
        if (!anchor && container !== doc && typeof layer.move === "function") {
          await layer.move(container, constants.ElementPlacement.PLACEINSIDE);
        }
        const info = missing[name] || {};
        if (info.width > 0) {
          const box = visibleBoxOf(boundsBox(layer), overflow);
          const scale =
            info.height > 0
              ? Math.min(info.width / box.width, info.height / box.height)
              : info.width / box.width;
          if (Number.isFinite(scale) && Math.abs(scale - 1) > 0.01) {
            await scaleLayerUniform(layer, Math.max(scale, 0.01));
          }
        }
        // 置中在 $ 圖層所在的範圍（工作區域或整份文件）
        const frame =
          container === doc
            ? {
                left: 0,
                top: 0,
                right: unitNumber(doc.width),
                bottom: unitNumber(doc.height),
              }
            : readLayerBounds(container);
        const fitted = visibleBoxOf(boundsBox(layer), overflow);
        await translateLayer(
          layer,
          (frame.left + frame.right) / 2 - (fitted.left + fitted.right) / 2,
          (frame.top + frame.bottom) / 2 - (fitted.top + fitted.bottom) / 2,
        );
        placed.push(name);
      } catch (error) {
        failed.push(`${name}：${describeModalError(error)}`);
      }
    }
  }, "放入缺少的圖層");
  return { placed, failed, overflows };
}

// 真實素材一律用複本：開啟（已開著就直接用）→ 複製成一份新文件 → 原檔是外掛開的就關掉（不存檔）。
// 之後「上傳圖層psd」、上傳缺少的圖層都只加在複本裡，原本的素材檔不會被改到
// openDoc：直接複製這份已經開著的文件（「套用工作區psd」），不用 file
async function openRealMaterialCopy(file, template, openDoc = null) {
  const opened = openDoc || findOpenDocumentByPath(file.nativePath);
  let copy = null;
  await runModal(async () => {
    const src = opened || (await app.open(file));
    app.activeDocument = src;
    copy = await src.duplicate(`${stripExtension(src.name)}_${template.name}_真實素材複本`);
    if (!opened) {
      try {
        await src.closeWithoutSaving();
      } catch (_error) {
        // 關不掉就留著
      }
    }
    if (copy) {
      app.activeDocument = copy;
    }
  }, "開啟真實素材（複本）");
  if (!copy) {
    throw new Error("無法建立真實素材的複本");
  }
  return copy;
}

// picked：已經選好的檔案（例如匯入模板時選「上傳 PSD」）；沒給就跳選檔視窗
async function uploadRealMaterial(picked) {
  const template = await templateForMaterial();
  if (!template) {
    return;
  }
  let file = picked && picked.nativePath ? picked : null;
  if (!file) {
    try {
      file = await localFileSystem.getFileForOpening({ types: ["psd", "psb"] });
    } catch (error) {
      await app.showAlert(`無法選擇檔案：${error.message || error}`);
      return;
    }
  }
  if (!file) {
    return;
  }
  await applyRealMaterial(file.name, template, () => openRealMaterialCopy(file, template));
}

// 素材要套用到的模板＝「選擇尺寸」目前選的；沒選就提醒，回傳 null
async function templateForMaterial() {
  const template = currentResizeTemplate ? currentResizeTemplate() : null;
  if (template && moduleStore.templates.includes(template)) {
    return template;
  }
  await app.showAlert("請先在「選擇尺寸」選一個尺寸：素材只會套用到選的那個尺寸。");
  return null;
}

// 外掛自己開的複本（真實素材、樣板、圖層重製、預覽暫存）：沒存過檔，名稱沒有副檔名
function isPluginCopy(doc) {
  return Boolean(materialOfDoc(doc)) || /_(真實素材複本|樣板複本|工具複本)$|_.+製作$|^AI預覽_暫存|^preview-temp/.test(String(doc.name || ""));
}

// 「套用工作區psd」：目前作用中的 PSD 當真實素材。
// 作用中的是外掛的複本時，改用使用者自己開的那一份；有好幾份就請使用者先點要用的
async function applyActivePsd() {
  const template = await templateForMaterial();
  const source = template ? await pickActivePsd() : null;
  if (source) {
    await applyRealMaterial(source.name, template, () => openRealMaterialCopy(null, template, source));
  }
}

// 目前工作區的 PSD；沒有或分不出是哪一份就提醒，回傳 null
async function pickActivePsd() {
  const own = Array.from(app.documents || []).filter((doc) => !isPluginCopy(doc));
  if (!own.length) {
    await app.showAlert("Photoshop 目前沒有開著的 PSD，請先開啟 KV，或按「上傳kv.psd」選檔案。");
    return null;
  }
  const active = app.activeDocument;
  const source = own.find((doc) => active && doc.id === active.id) || (own.length === 1 ? own[0] : null);
  if (!source) {
    await app.showAlert(
      `目前在前面的是外掛的複本。請先在 Photoshop 點一下要套用的 PSD 分頁，再按一次：\n${own.map((doc) => `・${doc.name}`).join("\n")}`,
    );
    return null;
  }
  return source;
}

// 「同步素材」：只把選的這個圖層換成目前工作區 PSD 裡的同名圖層，其他圖層不動
async function syncLayerFromPsd(name, template) {
  if (!name) {
    await app.showAlert("請先在「圖層」選擇要換的圖層。");
    return;
  }
  if (!template || !hasRealMaterial(template)) {
    await app.showAlert("這個尺寸還沒套用素材：請先按「套用工作區psd」，之後才能單獨換一個圖層。");
    return;
  }
  const source = await pickActivePsd();
  if (!source) {
    return;
  }
  const busy = startBusy(`從 ${source.name} 換上 ${name}…`);
  try {
    await busy.ready;
    const layer = findRealLayerFor(source, name);
    if (!layer) {
      await app.showAlert(`${source.name} 裡找不到圖層 ${name}`);
      return;
    }
    const file = await saveLayerAsPsd(source, layer, name);
    stopLiveLayer(template, name);
    await replaceRealLayer(template, name, () => ({ [name]: file }));
  } catch (error) {
    await app.showAlert(`換圖層失敗：${describeModalError(error)}`);
  } finally {
    busy.done();
  }
}

// 把 doc 的一個圖層單獨存成暫存 PSD（畫布跟原本一樣大、圖層在原本的位置），doc 不會改到
async function saveLayerAsPsd(doc, layer, name) {
  const folder = await localFileSystem.getTemporaryFolder();
  const file = await folder.createFile(`sync-${name.replace(/[\\/:*?"<>|$]/g, "") || "layer"}.psd`, { overwrite: true });
  await runModal(async () => {
    app.activeDocument = doc;
    const container = getMcdSourceContainer(doc, [], dollarLayerNames(doc));
    const frame =
      container === doc
        ? { left: 0, top: 0, right: unitNumber(doc.width), bottom: unitNumber(doc.height) }
        : readLayerBounds(container);
    const from = readLayerBounds(layer);
    if (!(from.right - from.left >= 1 && from.bottom - from.top >= 1)) {
      throw new Error(`${doc.name} 的 ${name} 是空的`);
    }
    const temp = await createPreviewTempDocument({ width: frame.right - frame.left, height: frame.bottom - frame.top });
    try {
      const blank = new Set(listLayers(temp).map((item) => item.id));
      app.activeDocument = doc;
      await doc.duplicateLayers([layer], temp);
      app.activeDocument = temp;
      const copy = listLayers(temp).find((item) => !blank.has(item.id));
      if (!copy) {
        throw new Error(`${name} 複製失敗（若正在編輯文字，請先按 Enter 或 Esc 結束編輯）`);
      }
      copy.visible = true;
      for (const item of listLayers(temp)) {
        if (blank.has(item.id)) {
          await item.delete(); // 新文件自帶的空白圖層
        }
      }
      const now = readLayerBounds(copy);
      const dx = from.left - frame.left - now.left;
      const dy = from.top - frame.top - now.top;
      if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
        await translateLayer(copy, dx, dy);
      }
      await temp.saveAs.psd(file, { embedColorProfile: true, maximizeCompatibility: true }, true);
    } finally {
      await closeDocumentQuietly(temp);
      app.activeDocument = doc;
    }
  }, `複製 ${name}`);
  return file;
}

// 素材健檢跳窗裡選的檔案放進素材複本；empty：原本是空的圖層，用取代的
async function placeCheckedLayers(doc, material, files, sizes, empty) {
  const placed = [];
  const failed = [];
  for (const replace of [false, true]) {
    const part = {};
    Object.keys(files)
      .filter((name) => empty.includes(name) === replace)
      .forEach((name) => {
        part[name] = files[name];
      });
    if (!Object.keys(part).length) {
      continue;
    }
    const done = await placeMissingLayers(doc, part, sizes, replace);
    placed.push(...done.placed);
    failed.push(...done.failed);
    Object.keys(done.overflows).forEach((name) => {
      material.overflows.set(layerNameKey(name), done.overflows[name]);
    });
  }
  if (!placed.length && !failed.length) {
    return;
  }
  material.names = dollarLayerNames(doc);
  markMaterialChanged(material);
  if (failed.length) {
    await app.showAlert(`放入失敗：\n${failed.join("\n")}`);
  } else {
    await showToast(`已放入：${placed.join("、")}（只加在真實素材的複本裡，原本的素材檔不會改到）`);
  }
}

// 「上傳kv.psd」「套用工作區psd」共用：openCopy 開好複本 → 素材健檢（缺的圖層可以在跳窗裡上傳）→ 比例不符的要不要重製 → 更新預覽
async function applyRealMaterial(sourceName, template, openCopy) {
  let material = null;
  try {
    const doc = await openCopy();
    const names = dollarLayerNames(doc);
    if (!names.length) {
      try {
        await runModal(() => doc.closeWithoutSaving(), "關閉真實素材複本");
      } catch (_error) {
        // 關不掉就留著
      }
      throw new Error("這份 PSD 找不到 $ 開頭的圖層");
    }
    // 全新的一份：調黑、換過的圖層、裁切範圍都不沿用上一份素材的
    material = { ...newRealMaterial(), holds: 1, doc, fileName: `${sourceName}（複本）`, names };
    setRealMaterial(template, material);
    stopLiveLayer(template);
    if (typeof window.showInProgress === "function") {
      window.showInProgress(template.name);
    }
    // 先健檢、再重新擷取預覽：對話框開著時 Photoshop 不能擷取，
    // 兩個同時進行會讓擷取卡住（留下 preview-temp、預覽一片空白）
    document.getElementById("real-material-label").textContent = `素材健檢中…（${sourceName}）`;
    // 選的 layout 讀不到就用第一個：沒有 layout 會什麼都檢查不到，看起來像沒問題
    const variant = (currentResizeVariant ? currentResizeVariant() : null) || ((template.values && template.values.variants) || [])[0] || null;
    const missing = missingRealLayers(names, template);
    const result = await window.kvCheck.inspect(doc, template, variant);
    const health = window.kvCheck.healthLines({
      missing: Object.keys(missing),
      result,
      ratios: remakeCandidates(doc, template, variant),
      hasFake: Boolean(template.source),
    });
    if (health.show) {
      const withoutEmpty = names.filter((name) => !result.empty.includes(name));
      const sizes = { ...missingRealLayers(withoutEmpty, template), ...missing };
      result.empty.forEach((name) => {
        sizes[name] = sizes[matchLayerName(Object.keys(sizes), name)] || {}; // 素材和模板的大小寫可能不同
      });
      const files = await window.kvCheck.show(`素材健檢：${template.name}`, health.lines, sizes);
      await placeCheckedLayers(doc, material, files, sizes, result.empty);
    } else {
      // 先顯示提示、關掉後才重新擷取預覽：提示開著時擷取會被打斷（少圖層、留下 preview-temp）
      await showToast(`已套用到 ${template.name}（其他尺寸不受影響）`);
    }
    await finishRealMaterialUpload(doc, template, variant); // 提示關掉後才重新擷取預覽
  } catch (error) {
    await app.showAlert(error.message || String(error));
    if (hasRealMaterial()) {
      notifyRealMaterialChanged();
    }
  } finally {
    if (material) {
      material.holds -= 1; // 全部做完才能收起來
      scheduleMaterialPark();
    }
  }
}

// 左邊換掉了素材或這個圖層：右邊的即時畫面不再蓋上去（右邊的版本還在）。沒給 name＝整份素材都換了
function stopLiveLayer(template, name) {
  if (typeof window.endLiveLayer === "function") {
    window.endLiveLayer(template, name);
  }
}

// 「上傳圖層psd」：選一個檔案放進真實素材，當成這個圖層（已經有就換掉）。
// 大小等比縮到這個模板各樣板用到的最大尺寸
async function uploadRealLayer(name, template) {
  if (!template || !hasRealMaterial(template)) {
    await app.showAlert("這個尺寸還沒套用素材：請先按「套用工作區psd」或「上傳kv.psd」，再上傳圖層。");
    return;
  }
  if (!name) {
    await app.showAlert("請先在「圖層」選擇要上傳的圖層。");
    return;
  }
  await replaceRealLayer(template, name, async (info, exists) => {
    const files = await askMissingLayerFiles(
      { [name]: info },
      {
        title: "上傳圖層",
        text: exists
          ? `選擇檔案後按「確認」，會取代真實素材裡的 ${name}`
          : `選擇檔案後按「確認」，會放進真實素材當成 ${name}`,
        skip: "取消",
        apply: "確認",
      },
    );
    if (files) {
      stopLiveLayer(template, name);
    }
    return files;
  });
}

// 把檔案放進這個模板的素材取代（或新增）name：「上傳圖層psd」和 AI面板「套入模板」共用
// getFiles(info, exists) → { 名稱: 檔案 }，null＝取消。回傳有沒有放成功
async function replaceRealLayer(template, name, getFiles, madeFor = null) {
  const variant = madeFor || (currentResizeVariant ? currentResizeVariant() : null);
  const { names } = materialFor(template);
  // 量尺寸：當作真實素材沒有這個圖層，看樣板要多大
  const others = names.filter((item) => !sameLayerName(item, name));
  const info = missingRealLayers(others, template)[name] || { count: 0, width: 0, height: 0 };
  const exists = Boolean(matchLayerName(names, name));
  const files = await getFiles(info, exists);
  if (!files) {
    return false;
  }
  let done = false;
  try {
    await withRealMaterial(template, async (doc, material) => {
      if (!doc) {
        throw new Error("找不到素材複本，請重新套用素材");
      }
      if (material.blocks.has(String(name).toLowerCase())) {
        await unblockLayer(doc, name, material); // 圖層調黑中：先換回原圖層，換圖時一起取代
      }
      const { placed, failed, overflows } = await placeMissingLayers(doc, files, { [name]: info }, true);
      if (placed.length) {
        // 新圖層超出原 PSD 畫布：記下比例，預覽、量位置、產出都只取原畫布那塊
        if (overflows[name]) {
          material.overflows.set(layerNameKey(name), overflows[name]);
        } else {
          material.overflows.delete(layerNameKey(name));
        }
        const frame = variant ? progressFrame(template, variant, name) : null;
        if (frame) {
          material.madeFor.set(layerNameKey(name), { w: frame.w, h: frame.h });
        } else {
          material.madeFor.delete(layerNameKey(name));
        }
        material.pending.delete(layerNameKey(name));
        material.accepted.add(layerNameKey(name)); // 換上新圖（例如重新做好的 $Product）：預覽一律用真實素材
      }
      if (material.blackoutAll) {
        await applyBlackout(doc, null, material); // psd調黑中換上的新圖層也蓋黑
      }
      material.names = dollarLayerNames(doc);
      markMaterialChanged(material);
      done = placed.length > 0 && !failed.length;
      if (failed.length) {
        await app.showAlert(`放入失敗：\n${failed.join("\n")}`);
      } else if (placed.length) {
        await showToast(`已${exists ? "取代" : "放入"} ${name}（只套用在 ${template.name}，原本的素材檔不會改到）`);
      }
    });
    // 提示關掉後才重新擷取預覽（強制重抓，換掉的圖層才會更新）
    notifyRealMaterialChanged(true);
  } catch (error) {
    await app.showAlert(error.message || String(error));
  }
  return done;
}

// 等 Photoshop 的工作（擷取預覽等）都做完：連續幾次都閒著才算，工作和工作之間會有空檔
async function whenPhotoshopIdle() {
  for (let quiet = 0; quiet < 3; ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    quiet = photoshopBusy > 0 || openDialogCount > 0 ? 0 : quiet + 1;
  }
}

// 只取消目前選的尺寸，其他尺寸的素材不動
function clearRealMaterial() {
  const template = currentResizeTemplate ? currentResizeTemplate() : null;
  if (template) {
    setRealMaterial(template, null);
    stopLiveLayer(template);
  }
  notifyRealMaterialChanged(true); // 回到樣板：重新擷取，不沿用可能不完整的舊預覽
}

// ---------- 圖層調黑：真實素材的 $ 圖層（$BG 除外）加上「顏色覆蓋：黑色 100%」 ----------
// 用圖層樣式而不是色相/飽和度：智慧型物件也能套、不改圖層本身、預覽和產出（複製圖層）都會跟著變黑，
// 拿掉樣式就是原色。圖層原本就有樣式的，先記下來，還原時放回去

function blackoutTargets(doc) {
  const out = [];
  (function walk(node) {
    for (const layer of listLayers(node)) {
      const name = String(layer.name || "").trim();
      if (name.startsWith("$") && name.length > 1) {
        if (!sameLayerName(name, "$BG")) {
          out.push(layer);
        }
      } else if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(doc);
  return out;
}

async function readLayerEffects(doc, layer) {
  try {
    const result = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _property: "layerEffects" },
            { _ref: "layer", _id: layer.id },
            { _ref: "document", _id: doc.id },
          ],
        },
      ],
      { synchronousExecution: true },
    );
    return (result && result[0] && result[0].layerEffects) || null;
  } catch (_error) {
    return null;
  }
}

// Photoshop 只能對「目前選取的圖層」改樣式（用 id 指定別的圖層會跳「此指令目前無法使用」）：先選取再改
async function setLayerEffects(doc, layer, effects) {
  await selectOnlyLayer(layer);
  await action.batchPlay(
    [
      {
        _obj: "set",
        _target: [
          { _ref: "property", _property: "layerEffects" },
          { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
        ],
        to: effects,
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
}

async function clearLayerEffects(doc, layer) {
  await selectOnlyLayer(layer);
  await action.batchPlay(
    [
      {
        _obj: "disableLayerStyle",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
}

const BLACK_FILL_EFFECTS = {
  _obj: "layerEffects",
  scale: { _unit: "percentUnit", _value: 100 },
  solidFill: {
    _obj: "solidFill",
    enabled: true,
    present: true,
    showInDialog: true,
    mode: { _enum: "blendMode", _value: "normal" },
    color: { _obj: "RGBColor", red: 0, grain: 0, blue: 0 },
    opacity: { _unit: "percentUnit", _value: 100 },
  },
};

// 還沒調黑的圖層才處理。only：只處理這個圖層（圖層調黑）；沒給＝所有 $ 圖層（psd調黑）
// store：記錄調黑狀態的物件（預設＝真實素材；工具分頁有自己的一份）
async function applyBlackout(doc, only, store = materialFor()) {
  const originals = store.blackout;
  const failed = [];
  await runModal(async () => {
    app.activeDocument = doc;
    const targets = only
      ? [only]
      : store.targets
        ? store.targets(doc)
        : blackoutTargets(doc);
    for (const layer of targets) {
      if (originals.has(layer.id)) {
        continue;
      }
      try {
        originals.set(layer.id, await readLayerEffects(doc, layer));
        await setLayerEffects(doc, layer, BLACK_FILL_EFFECTS);
      } catch (error) {
        originals.delete(layer.id);
        failed.push(`${layer.name}：${describeModalError(error)}`);
      }
    }
  }, "圖層調黑");
  return failed;
}

// only：只還原這個圖層；沒給＝還原所有調黑的圖層
async function restoreBlackout(doc, only, store = materialFor()) {
  const originals = store.blackout;
  const failed = [];
  await runModal(async () => {
    app.activeDocument = doc;
    // 全部還原：照記下來的圖層 id 找，不看名稱（「圖層調黑」會把原圖層改名成「原色_…」，用名稱找會漏掉）
    let targets = only ? [only] : [];
    if (!only) {
      for (const id of [...originals.keys()]) {
        const layer = findLayerById(doc, id);
        if (layer) {
          targets.push(layer);
        } else {
          originals.delete(id); // 圖層已經不在（例如黑色方塊被刪掉）
        }
      }
    }
    for (const layer of targets) {
      if (!originals.has(layer.id)) {
        continue;
      }
      const original = originals.get(layer.id);
      try {
        if (original) {
          await setLayerEffects(doc, layer, original);
        } else {
          await clearLayerEffects(doc, layer);
        }
        originals.delete(layer.id);
      } catch (error) {
        failed.push(`${layer.name}：${describeModalError(error)}`);
      }
    }
  }, "圖層原色");
  return failed;
}

// ---------- 圖層調黑：選的圖層整個範圍（外框方形）換成實心黑色方塊 ----------
// 在原圖層正上方建一個同名（例如 $Headline）的黑色方塊圖層，原圖層改名「原色_…」並隱藏；
// 外掛找圖層靠名稱，預覽和產出就會用黑色方塊。「圖層原色」刪掉方塊、原圖層改回原名並顯示

function isLayerBlackedOut(layer, store = materialFor()) {
  return Boolean(layer && store.blocks.has(String(layer.name).toLowerCase()));
}

function findLayerById(doc, id) {
  return findLayerWhere(doc, (item) => item.id === id);
}

async function blockOutLayer(doc, layer, store = materialFor()) {
  const name = String(layer.name);
  await runModal(async () => {
    app.activeDocument = doc;
    const b = readLayerBounds(layer);
    const left = Math.floor(b.left);
    const top = Math.floor(b.top);
    const width = Math.ceil(b.right) - left;
    const height = Math.ceil(b.bottom) - top;
    if (!(width >= 1 && height >= 1)) {
      throw new Error(`${name} 讀不到圖層範圍`);
    }
    await selectOnlyLayer(layer); // 新圖層會建在它正上方、同一個群組裡
    const before = allLayerIdsIn(doc);
    await makeNamedPixelLayer(name);
    const block =
      findLayerWhere(doc, (item) => !before.has(item.id)) ||
      (doc.activeLayers || []).find((item) => item && !before.has(item.id));
    if (!block) {
      throw new Error(`${name} 建立黑色方塊失敗`);
    }
    await fillSelectionRect({ left, top, width, height }, "#000000");
    block.name = name;
    layer.name = `原色_${name.replace(/^\$/, "")}`;
    layer.visible = false;
    store.blocks.set(name.toLowerCase(), {
      blockId: block.id,
      originalId: layer.id,
      name,
    });
  }, "圖層調黑");
}

async function unblockLayer(doc, name, store = materialFor()) {
  const key = String(name).toLowerCase();
  const record = store.blocks.get(key);
  if (!record) {
    return;
  }
  await runModal(async () => {
    app.activeDocument = doc;
    const block = findLayerById(doc, record.blockId);
    if (block) {
      await block.delete();
    }
    const original = findLayerById(doc, record.originalId);
    if (original) {
      original.name = record.name;
      original.visible = true;
    }
  }, "圖層原色");
  store.blocks.delete(key);
  store.blackout.delete(record.blockId); // 方塊已刪掉，不用再還原它的樣式
  // 圖層回來後要跟整份 PSD 的狀態一致：psd調黑中＝維持黑色樣式；psd原色＝把殘留的黑色樣式拿掉
  const original = findLayerById(doc, record.originalId);
  if (original) {
    if (store.blackoutAll) {
      await applyBlackout(doc, original, store);
    } else if (store.blackout.has(original.id)) {
      await restoreBlackout(doc, original, store);
    }
  }
}

// 「圖層調黑／圖層原色」：只處理一個圖層（真實素材裡的）
async function toggleLayerBlackout(name) {
  const template = currentResizeTemplate ? currentResizeTemplate() : null;
  if (!name || !hasRealMaterial(template)) {
    return;
  }
  try {
    await withRealMaterial(template, (doc, material) => toggleLayerBlackoutIn(doc, material, name));
  } catch (error) {
    await app.showAlert(describeModalError(error));
  }
  notifyRealMaterialChanged(true); // 重新擷取預覽
}

async function toggleLayerBlackoutIn(doc, material, name) {
  const layer = doc && findLayerByName(doc, name);
  if (!layer) {
    return;
  }
  try {
    const wasBlack = isLayerBlackedOut(layer, material);
    const longName = longLayerNameOf(layer.name);
    if (wasBlack) {
      await unblockLayer(doc, layer.name, material);
    } else {
      await blockOutLayer(doc, layer, material);
    }
    // 長版（$Product_L）跟著一起調黑／原色
    if (matchLayerName(dollarLayerNames(doc), longName)) {
      const long = findLayerByName(doc, longName);
      if (long && isLayerBlackedOut(long, material) === wasBlack) {
        if (wasBlack) {
          await unblockLayer(doc, long.name, material);
        } else {
          await blockOutLayer(doc, long, material);
        }
      }
    }
  } catch (error) {
    await app.showAlert(
      `${isLayerBlackedOut(layer, material) ? "圖層原色" : "圖層調黑"}失敗：${describeModalError(error)}`,
    );
  }
  material.names = dollarLayerNames(doc);
  markMaterialChanged(material);
}

async function toggleRealMaterialBlackout() {
  if (!hasRealMaterial()) {
    return;
  }
  const template = currentResizeTemplate();
  const button = document.getElementById("btn-blackout-real-material");
  if (button) {
    button.disabled = true;
  }
  try {
    await withRealMaterial(template, async (doc, material) => {
      const restoring = material.blackoutAll;
      const failed = restoring
        ? await restoreBlackout(doc, null, material)
        : await applyBlackout(doc, null, material);
      material.blackoutAll = !restoring;
      markMaterialChanged(material);
      if (failed.length) {
        await app.showAlert(`有些圖層沒處理到：\n${failed.join("\n")}`);
      }
    });
  } catch (error) {
    await app.showAlert(error.message || String(error));
  } finally {
    if (button) {
      button.disabled = false;
    }
  }
  notifyRealMaterialChanged(true); // 重新擷取預覽（變黑／變回原色）
}

// ---------- 工作面板：Resize／套圖 兩個分頁各一份，各自保存選取狀態 ----------

const SETTING_STEP = 0.1;
const MIN_WIDTH_PERCENT = 1;
const RESIZE_CORNERS = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const HANDLE_SIZE = 10;
const EMPTY_TEMPLATE_LABEL = "（請按「上傳.psd」）";
const EMPTY_STATUS = "請按「上傳.psd」選擇 PSD。";
const DOUBLE_CLICK_MS = 400;
const TEXT_EDITOR_Z_INDEX = 1000;
// 預覽區上層的 z-index：一定要高過所有圖層圖片（圖層的 z-index 是層級 + 2）
const GRID_Z_INDEX = 800;
const SIZE_LABEL_Z_INDEX = 850;
const SELECTION_Z_INDEX = 900;
const SIZE_STEP_PX = 1;
const SIZE_LABEL_WIDTH = 40;
const SIZE_LABEL_HEIGHT = 13;
const DELETE_BUTTON_SIZE = 18;
const MAX_CANVAS_SIZE = 30000;

function roundPercent(value) {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

// ----- 管理視窗（樣板／模板共用）：勾選後才能編輯（改名）或刪除 -----
//
// config:
//   prefix       HTML data-role 前綴，例如 "variant-manager"
//   title        視窗標題
//   emptyLabel   名稱空白時顯示的文字
//   listItems()  目前的項目陣列
//   getName(item) / setName(item, name)
//   isSameName(a, b)
//   canDelete(item) 可省略
//   remove(item) 從資料中移除並調整選取
//   afterChange() 資料變動後重畫面板
//   deletedMessage(item)
//   reorder(items) 可省略；有的話每列多 ▲▼ 調順序，按「儲存」才套用
// ctx: { el(role) 找面板元素, beforeOpen() 開視窗前先寫回欄位, persist(message, toast) 存檔 }
function createListManager(config, ctx) {
  const role = (suffix) => ctx.el(`${config.prefix}${suffix}`);
  const ui = {
    dialog: role(""),
    list: role("-list"),
    listView: role("-list-view"),
    confirmView: role("-confirm-view"),
  };
  // 確認視窗那行字：只刪一個時用 HTML 原本的文字，多個時換成「全部勾選的…」
  const confirmText = ui.confirmView.querySelector(".dialog-text");
  const singleConfirmText = confirmText ? confirmText.textContent : "";
  const itemLabel = config.itemLabel || "項目";
  let rows = [];
  // 等待確認要刪除的列（勾一個＝那一列；勾多個＝全部勾選且可刪除的列）
  let pendingDelete = [];

  function showView(confirm) {
    ui.listView.style.display = confirm ? "none" : "block";
    ui.confirmView.style.display = confirm ? "block" : "none";
  }

  // 確認視窗裡要刪除的名稱：每個一行，固定高度可捲動，放在問句和按鈕之間
  const confirmNames = document.createElement("div");
  confirmNames.className = "confirm-names";
  confirmNames.style.display = "none";
  const confirmActions = ui.confirmView.querySelector(".manager-actions");
  ui.confirmView.insertBefore(confirmNames, confirmActions || null);

  // 按「確認」後：按鈕換成轉圈的「刪除中…」，刪完自動關閉視窗
  const deleting = document.createElement("div");
  deleting.className = "manager-deleting";
  deleting.style.display = "none";
  deleting.style.textAlign = "center";
  deleting.style.fontSize = "14px";
  deleting.style.margin = "12px 0";
  ui.confirmView.appendChild(deleting);
  let deletingTimer = null;

  function showDeleting(on) {
    if (confirmActions) {
      confirmActions.style.display = on ? "none" : "";
    }
    deleting.style.display = on ? "block" : "none";
    clearInterval(deletingTimer);
    deletingTimer = null;
    if (on) {
      const frames = ["◐", "◓", "◑", "◒"];
      let i = 0;
      deleting.textContent = `${frames[0]} 刪除中，請稍候…`;
      deletingTimer = setInterval(() => {
        i = (i + 1) % frames.length;
        deleting.textContent = `${frames[i]} 刪除中，請稍候…`;
      }, 150);
    }
  }

  function renderConfirmNames(list) {
    confirmNames.innerHTML = "";
    list.forEach((row) => {
      const line = document.createElement("div");
      line.className = "confirm-name";
      line.textContent = `・${row.name || config.emptyLabel}`;
      confirmNames.appendChild(line);
    });
    confirmNames.style.display = list.length ? "block" : "none";
  }

  function makeButton(label, disabled, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "small-btn";
    button.textContent = label;
    button.disabled = disabled;
    button.addEventListener("click", onClick);
    return button;
  }

  // 有「固定模板」勾選時：勾的排上面（固定模板）、沒勾的排下面（新模板），各自保持原本順序
  function sortPinned() {
    if (config.pinned) {
      rows = rows
        .filter((row) => row.pinned)
        .concat(rows.filter((row) => !row.pinned));
    }
  }

  // 分組標題：「固定模板(N組)　全選 ☐」，全選＝勾起／取消這一組每一列最左邊的勾選框
  function groupHead(text, groupRows) {
    const head = document.createElement("div");
    head.className = "manager-group-head";
    const title = document.createElement("span");
    title.textContent = text;
    head.appendChild(title);
    if (groupRows && groupRows.length) {
      const label = document.createElement("label");
      label.className = "manager-group-all";
      const name = document.createElement("span");
      name.style.color = "#ffffff"; // UXP 的 label 裡文字預設是灰的
      name.textContent = "全選";
      const box = document.createElement("input");
      box.type = "checkbox";
      const allChecked = groupRows.every((row) => row.checked);
      box.addEventListener("change", () => {
        groupRows.forEach((row) => {
          row.checked = box.checked;
          if (!row.checked) {
            row.editing = false;
          }
        });
        renderList();
      });
      label.appendChild(name);
      label.appendChild(box);
      head.appendChild(label);
      // UXP：還沒放進畫面前設 checked 有時不會顯示，放進去後再設一次
      box.checked = allChecked;
      setTimeout(() => {
        box.checked = allChecked;
      }, 0);
    }
    return head;
  }

  function renderList() {
    ui.list.innerHTML = "";
    if (config.pinned) {
      // 標題列最右邊（刪除鈕右方那一欄上面）寫「固定模板」
      const pinTitle = ui.listView.querySelector("[data-pin-title]");
      if (pinTitle) {
        pinTitle.style.display = "";
      }
    }
    const pinnedCount = rows.filter((row) => row.pinned).length;
    rows.forEach((row, rowIndex) => {
      if (config.pinned) {
        const prev = rows[rowIndex - 1];
        if (rowIndex === 0 && row.pinned) {
          ui.list.appendChild(
            groupHead(
              `${config.pinned.groups[0]}(${pinnedCount}組)`,
              rows.filter((other) => other.pinned),
            ),
          );
        }
        if (!row.pinned && (!prev || prev.pinned)) {
          ui.list.appendChild(
            groupHead(
              `${config.pinned.groups[1]}(${rows.length - pinnedCount}組)`,
              rows.filter((other) => !other.pinned),
            ),
          );
        }
      }
      const line = document.createElement("div");
      line.className = "manager-row";

      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = row.checked;
      check.addEventListener("change", () => {
        row.checked = check.checked;
        if (!row.checked) {
          row.editing = false;
        }
        renderList();
      });
      line.appendChild(check);

      if (row.editing) {
        const input = document.createElement("input");
        input.type = "text";
        input.className = "text-input manager-name";
        input.value = row.name;
        input.classList.toggle("is-invalid", row.invalid);
        input.addEventListener("input", () => {
          row.name = input.value;
          row.invalid = false;
          input.classList.remove("is-invalid");
        });
        line.appendChild(input);
      } else {
        const label = document.createElement("span");
        label.className = "manager-name";
        label.textContent = row.name || config.emptyLabel;
        line.appendChild(label);
      }

      line.appendChild(
        makeButton("編輯", !row.checked, () => {
          row.editing = true;
          renderList();
        }),
      );
      const deletable = !config.canDelete || config.canDelete(row.item);
      line.appendChild(
        makeButton("刪除", !row.checked || !deletable, () => {
          // 勾一個以上：按任何一列的「刪除」都是刪掉全部勾選的（不能刪的例如「預設」略過）
          const checked = rows.filter(
            (other) =>
              other.checked &&
              (!config.canDelete || config.canDelete(other.item)),
          );
          pendingDelete = checked.length > 1 ? checked : [row];
          // 多個時：問句保持短短一行，名稱另外列在可捲動的清單裡。
          // 名稱全塞進同一段文字時，UXP 算錯文字高度，文字框會蓋住「確認」「取消」按鈕而按不到
          if (confirmText) {
            confirmText.textContent =
              pendingDelete.length > 1
                ? `請問是否刪除全部勾選的${itemLabel}？（共 ${pendingDelete.length} 個）`
                : singleConfirmText;
          }
          renderConfirmNames(pendingDelete.length > 1 ? pendingDelete : []);
          showView(true);
        }),
      );
      if (config.pinned) {
        // 勾＝固定模板（排到上面），取消＝新模板（排到下面）
        const pin = document.createElement("input");
        pin.type = "checkbox";
        pin.className = "manager-pin";
        pin.title = config.pinned.title;
        pin.checked = row.pinned;
        pin.addEventListener("change", () => {
          row.pinned = pin.checked;
          sortPinned();
          renderList();
        });
        line.appendChild(pin);
      }
      if (config.reorder) {
        // ▲ 往前排、▼ 往後排（有固定模板分組時只在同一組裡移動）
        const index = rows.indexOf(row);
        const move = (to) => () => {
          rows.splice(index, 1);
          rows.splice(to, 0, row);
          renderList();
        };
        const sameGroup = (other) =>
          other && (!config.pinned || other.pinned === row.pinned);
        const up = makeButton(
          "▲",
          !sameGroup(rows[index - 1]),
          move(index - 1),
        );
        const down = makeButton(
          "▼",
          !sameGroup(rows[index + 1]),
          move(index + 1),
        );
        up.classList.add("move-btn");
        down.classList.add("move-btn");
        line.appendChild(up);
        line.appendChild(down);
      }

      ui.list.appendChild(line);
    });
  }

  function open() {
    ctx.beforeOpen();
    rows = config.listItems().map((item) => ({
      item,
      name: config.getName(item),
      checked: false,
      editing: false,
      invalid: false,
      pinned: Boolean(config.pinned && config.pinned.get(item)),
    }));
    sortPinned();
    pendingDelete = [];
    showDeleting(false);
    renderList();
    showView(false);
    showDialog(ui.dialog, config.title, {
      resize: "both",
      size: {
        width: config.reorder ? (config.pinned ? 580 : 540) : 460,
        height: 320,
      },
    });
  }

  async function confirmDelete() {
    const targets = pendingDelete;
    pendingDelete = [];
    if (!targets.length) {
      showView(false);
      return;
    }
    // 重畫面板、存檔要一點時間：先顯示「刪除中…」（讓畫面先更新再開始做），做完自動關閉視窗
    showDeleting(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    rows = rows.filter((item) => !targets.includes(item));
    try {
      targets.forEach((row) => config.remove(row.item));
      config.afterChange();
    } catch (error) {
      showDeleting(false);
      showView(false);
      renderList();
      await app.showAlert(`刪除時發生錯誤：${error.message || error}`);
      return;
    }
    const message =
      targets.length === 1
        ? config.deletedMessage(targets[0].item)
        : `已刪除 ${targets.length} 個${itemLabel}：${targets
            .map(
              (row) => `「${config.getName(row.item) || config.emptyLabel}」`,
            )
            .join("、")}`;
    await ctx.persist(message);
    showDeleting(false);
    showView(false);
    renderList();
    ui.dialog.close("cancel");
  }

  async function save() {
    // 名稱不可空白、不可重複
    let valid = true;
    rows.forEach((row, i) => {
      const name = row.name.trim();
      const duplicate = rows.some(
        (other, j) => j !== i && config.isSameName(other.name.trim(), name),
      );
      row.invalid = row.editing && (!name || duplicate);
      if (row.invalid) {
        valid = false;
      }
    });
    if (!valid) {
      renderList();
      return;
    }

    rows.forEach((row) => {
      if (row.editing) {
        config.setName(row.item, row.name.trim());
      }
      if (config.pinned) {
        config.pinned.set(row.item, row.pinned);
      }
    });
    sortPinned();
    if (config.reorder) {
      config.reorder(rows.map((row) => row.item));
    }
    ui.dialog.close("save");
    config.afterChange();
    await ctx.persist("已儲存改動", "已儲存改動");
  }

  role("-save").addEventListener("click", save);
  role("-close").addEventListener("click", () => {
    ui.dialog.close("cancel");
  });
  role("-delete-confirm").addEventListener("click", confirmDelete);
  role("-delete-cancel").addEventListener("click", () => {
    pendingDelete = [];
    showView(false);
  });

  return { open };
}

/**
 * Resize 與套圖共用同一個工作區（同一套預覽、拖拉、靠左／靠上／寬度／高度、層級）。
 * mode 決定兩者不同的地方：模板清單、母版需要哪些圖層、新模板的預設版面、產出方式。
 */
function createResizeWorkspace(root, mode = RESIZE_MODE) {
  const el = (role) => root.querySelector(`[data-role="${role}"]`);
  const isApply = mode.kind === "apply";
  const templates = () => mode.templates();
  const fields = {
    leftPercent: el("field-leftPercent"),
    topPercent: el("field-topPercent"),
    widthPercent: el("field-widthPercent"),
    heightPercent: el("field-heightPercent"),
    rotation: el("field-rotation"),
  };
  const fitPicker = el("field-fit");
  const hiddenCheck = el("field-hidden");
  const stage = el("preview-stage");
  const templatePicker = el("template-picker");
  const variantPicker = el("variant-picker");
  const elementPicker = el("element-picker");
  const templateNameInput = el("template-name");
  const variantNameInput = el("variant-name");
  // 新增樣板時的母體（Resize 才有）
  const variantBasePicker = el("variant-base-picker");

  const state = {
    master: null,
    templateIndex: 0,
    variantIndex: 0,
    elementName: mode.editableNames()[0],
    previewCache: null,
    fallbackCache: null, // 用真實素材預覽時，母版的假色圖（代替真實素材缺的圖層）
    // 獨立樣板自己的文字預覽圖（key：母版 id + 圖層 + 設定）
    overrideImages: {},
    rotatedImages: {},
    stretchParts: {},
    stretchFailures: {},
    stretchGeneration: 0,
    drag: null,
    images: {},
    selection: null,
    // 預覽大小：false 放到最大（跟著面板），true 實際尺寸（版面像素）
    previewActualSize: false,
    // 套圖：按「預覽套圖」後的各組換圖（選擇套圖樣板＝預設 + 套圖01.psd…）
    sets: [],
    outputIndex: 0,
    imageInfos: {},
  };
  let applyExtras = null;

  const workspace = { root, open, show, commit: commitFields };

  // ----- 圖層名稱：上傳的 PSD 裡所有 $ 開頭的圖層（沒有 PSD 時用模式的預設清單） -----

  function refreshExtraNames() {
    let names = [];
    try {
      const snapshot = currentSnapshot();
      names = isDocumentOpen(state.master)
        ? dollarLayerNames(state.master)
        : snapshot
          ? snapshot.names.slice()
          : [];
    } catch (_error) {
      names = [];
    }
    if (usingRealMaterial()) {
      // 預覽的是真實素材：圖層清單＝真實素材的圖層，加上這個樣板有設定、
      // 由去掉編號的圖層代替的（例如 $Product2 用 $Product 的圖）；母版裡其他的圖層不列
      const variant = currentVariant();
      // 真實素材沒有、改用母版假色圖的圖層也列出來（才能選取、調整）
      const fallbackNames =
        state.fallbackCache && state.fallbackCache.images
          ? Object.keys(state.fallbackCache.images)
          : [];
      const aliases = variant
        ? Object.keys(variant.elements).filter(
            (name) =>
              !materialFor().names.includes(name) &&
              (materialFor().names.includes(sourceLayerName(name)) ||
                (name !== "$BG" &&
                  !matchLayerName(materialFor().names, name) &&
                  Boolean(matchLayerName(fallbackNames, name)))),
          )
        : [];
      const used = templateLayerSet();
      const keys = variant ? Object.keys(variant.elements) : [];
      names = withExtraNames(
        // 模板有設定的才列；模板用另一種大小寫（$Logo）時，只列模板的名稱
        materialFor().names.filter(
          (name) =>
            used.has(name) &&
            !keys.some((key) => key !== name && sameLayerName(key, name)),
        ),
        aliases,
      );
    }
    state.extraNames = names;
  }

  // 要找的圖層：模式的清單 + PSD 裡其他 $ 圖層
  function layerNames() {
    const extras = state.extraNames || [];
    // PSD 裡的名稱只差大小寫時（PSD 是 $Logo、內建固定名稱是 $LOGO）用 PSD 的名稱，
    // 不然兩個名稱會對到同一個圖層，圖片被記在（隱藏的）$LOGO 底下，$Logo 反而沒有圖
    const base = mode
      .layerNames()
      .filter(
        (name) =>
          !extras.some((extra) => extra !== name && sameLayerName(extra, name)),
      );
    return withExtraNames(base, extras);
  }

  function positionNames() {
    return withExtraNames(
      mode.positionNames(),
      (state.extraNames || []).filter((name) => name !== "$BG"),
    );
  }

  // 「圖層」下拉：有 PSD 時只列 PSD 裡有的 $ 圖層（預設清單的順序在前，其餘照 PSD 順序）
  function editableNames() {
    // 長版（$Product_L）不列在圖層清單：選 $Product 就好，用哪一張依框的形狀自動決定
    const present = (state.extraNames || []).filter(
      (name, _i, all) => !isLongLayerName(name, all),
    );
    const base = mode.editableNames();
    if (!present.length) {
      return base;
    }
    // $BG 固定放最後
    const names = [
      ...base.filter((name) => present.includes(name) && name !== "$BG"),
      ...present.filter((name) => !base.includes(name) && name !== "$BG"),
    ];
    if (present.includes("$BG")) {
      names.push("$BG");
    }
    return names;
  }

  // ----- 目前選取 -----

  // templateIndex = -1 代表「尚未新增」的草稿模板（還沒按「新增」的 PSD）
  function currentTemplate() {
    if (state.templateIndex < 0) {
      return state.draft;
    }
    const template = templates()[state.templateIndex] || null;
    if (template && !template.values && isDocumentOpen(state.master)) {
      try {
        template.values = mode.initialValues(state.master);
      } catch (_error) {
        // 母版圖層不齊，等換母版再量
      }
    }
    // 舊的套圖模板沒有版面、也還沒有母版可量：先當作沒有選取，開啟 PSD 後再補上
    return template && template.values ? template : null;
  }

  // 預覽與產出的圖層來源：Resize 有上傳真實素材就用它，否則用模板的母版（假圖）
  function sourceDoc() {
    return usingRealMaterial() ? activeRealMaterial() : state.master; // 素材收起來時是 null，不能改用母版
  }

  // ----- 樣板複本自動關閉（見 masterSnapshots） -----

  function snapshotKeyOf(template) {
    return template && template.source
      ? templateCopyKey(template.source)
      : null;
  }

  // 目前模板的快照（複本已關掉時預覽用）；套圖、草稿沒有
  function currentSnapshot() {
    if (isApply) {
      return null;
    }
    const template = currentTemplate();
    const key =
      template && template !== state.draft ? snapshotKeyOf(template) : null;
    return (key && masterSnapshots.get(key)) || null;
  }

  // 預覽來源的固定代號：複本關掉、重開後都一樣，旋轉／拉伸等小圖快取才不會失效
  function sourceKey() {
    const doc = sourceDoc();
    if (isDocumentOpen(doc)) {
      return stableDocKey(doc);
    }
    if (usingRealMaterial()) {
      return `mat:${materialFor().id}`;
    }
    const snapshot = currentSnapshot();
    return snapshot ? `tpl:${snapshot.key}` : "";
  }

  // 需要 PSD 的動作前呼叫：複本已關掉就重新開一份。pin＝會改到 PSD，之後不自動關
  async function ensureMasterOpen(pin) {
    let doc = isDocumentOpen(state.master) ? state.master : null;
    // 背景用途（pin＝false，只是要擷取預覽）且 Resize 面板藏著：不開 PSD
    if (!doc && !pin && !isApply && resizeViewHidden()) {
      return null;
    }
    if (!doc && !isApply) {
      const template = currentTemplate();
      if (template && template !== state.draft && template.source) {
        doc = findOpenDocumentForTemplate(template);
        if (!doc) {
          const fileName = template.source.fileName || "PSD";
          const file = await resolveTemplateSourceFile(template.source);
          if (!file) {
            setStatus(`找不到 ${fileName}：請把它放到存取資料夾。`);
            return null;
          }
          setStatus(`開啟 ${fileName} 中…`);
          try {
            doc = await openTemplateWorkingCopy(file, template);
          } catch (error) {
            setStatus(`無法開啟 ${fileName}：${error.message || error}`);
            return null;
          }
          setStatus("");
        }
        autoCloseCopyIds.add(doc.id);
        state.master = doc;
        // 快照的預覽就是這份 PSD 的內容，不用重新擷取
        if (state.previewCache && !usingRealMaterial()) {
          state.previewCache.masterId = doc.id;
        }
      }
    }
    if (doc && pin && workingCopyIds.has(doc.id)) {
      pinnedCopyIds.add(doc.id);
      const key = copyKeyForId(doc.id);
      if (key) {
        masterSnapshots.delete(key); // 內容會改，舊快照不能再用
      }
    }
    if (doc && !pin) {
      scheduleParkMaster();
    }
    return doc;
  }

  // 預覽要的小圖（旋轉、拉伸、獨立文字）還沒產生、複本又關著：在背景重開一次
  function requestReopen() {
    // Resize 面板藏起來時不在背景開 PSD（切回來重排時才開）
    if (
      state.reopening ||
      isApply ||
      !(usingRealMaterial() || currentSnapshot()) ||
      resizeViewHidden()
    ) {
      return;
    }
    state.reopening = true;
    const opening = usingRealMaterial()
      ? openRealMaterial(currentTemplate())
      : ensureMasterOpen(false);
    opening.then(
      (doc) => {
        state.reopening = false;
        if (doc) {
          renderPreview();
        }
      },
      () => {
        state.reopening = false;
      },
    );
  }

  let parkTimer = null;
  function scheduleParkMaster(delay = 1500) {
    if (isApply) {
      return;
    }
    clearTimeout(parkTimer);
    parkTimer = setTimeout(() => {
      parkMasterNow().catch(() => {});
    }, delay);
  }

  function previewJobsPending() {
    const pending = (map) =>
      Object.values(map || {}).some((item) => item && item.pending);
    return (
      pending(state.rotatedImages) ||
      pending(state.stretchParts) ||
      pending(state.overrideImages)
    );
  }

  // 關掉沒在用的樣板複本（不存檔）；目前模板的複本先記住預覽再關
  async function parkMasterNow() {
    parkTimer = null;
    if (
      photoshopBusy > 0 ||
      openDialogCount > 0 ||
      state.generating ||
      state.textEditor ||
      state.drag ||
      state.reopening ||
      previewJobsPending()
    ) {
      scheduleParkMaster();
      return;
    }
    const template = currentTemplate();
    const currentKey =
      template && template !== state.draft ? snapshotKeyOf(template) : null;
    for (const id of [...autoCloseCopyIds]) {
      if (pinnedCopyIds.has(id)) {
        continue;
      }
      const doc = findOpenDocumentById(id);
      if (!doc) {
        autoCloseCopyIds.delete(id);
        continue;
      }
      const key = copyKeyForId(id);
      if (state.master && state.master.id === id && key !== currentKey) {
        continue; // 沒有樣板 PSD 的模板（例如內建「預設」）借用這份預覽，不能關
      }
      if (key && key === currentKey) {
        if (!state.master || state.master.id !== id) {
          continue;
        }
        const cache = usingRealMaterial()
          ? state.fallbackCache
          : state.previewCache && state.previewCache.masterId === id
            ? state.previewCache
            : null;
        const previous = masterSnapshots.get(key);
        const snapCache =
          cache && !(cache.failed && cache.failed.length)
            ? cache
            : previous && previous.cache;
        if (!snapCache) {
          continue; // 預覽還沒擷取好，先不關
        }
        let names = [];
        try {
          names = dollarLayerNames(doc);
        } catch (_error) {
          names = previous ? previous.names : [];
        }
        masterSnapshots.set(key, {
          key,
          cache: snapCache,
          names,
          measured: measuredSpecs(),
          name: doc.name,
        });
        state.master = null;
      }
      await closeWorkingCopy(doc);
    }
    if (!isApply) {
      await parkRealMaterials();
    }
  }
  if (!isApply) {
    scheduleMaterialPark = () => scheduleParkMaster();
    window.resizeParkNow = () => {
      clearTimeout(parkTimer);
      return parkMasterNow().catch(() => {});
    };
  }

  function usingRealMaterial() {
    return !isApply && hasRealMaterial();
  }

  // 來源 PSD 裡要找的圖層名稱：真實素材沒有的編號圖層（$Product2）改用去掉編號的（$Product）
  // 樣板的圖層名稱 → 真實素材裡對應的圖層名稱（不分大小寫；沒有就用去掉編號的，例如 $Product2 → $Product）
  function sourceLayerName(name) {
    if (!usingRealMaterial()) {
      return name;
    }
    const same = matchLayerName(materialFor().names, name);
    if (same) {
      return same;
    }
    const base = matchLayerName(materialFor().names, name.replace(/\d+$/, ""));
    return base || name;
  }

  // 這個模板會用到的圖層名稱：所有樣板有設定的圖層（含隱藏），加上內建的固定名稱
  function templateLayerSet() {
    const template = currentTemplate();
    const names = new Set(mode.layerNames());
    if (template && template.values) {
      template.values.variants.forEach((variant) => {
        Object.keys(variant.elements || {}).forEach((name) => names.add(name));
      });
    }
    return names;
  }

  function sourceLayerNames() {
    return usingRealMaterial() ? materialFor().names : layerNames();
  }

  // 真實素材的預覽：樣板要的編號圖層（$Product2）沿用去掉編號那層（$Product）的圖，排在它上面
  function withAliasImages(cache) {
    const out = {
      ...cache,
      images: { ...cache.images },
      order: cache.order.slice(),
      aliases: new Set(cache.aliases || []), // 借別的圖層圖片的名稱
    };
    // 母版沒開時也要找得到樣板用到的編號圖層
    const variant = currentVariant();
    const wanted = new Set([
      ...layerNames(),
      ...(variant ? Object.keys(variant.elements) : []),
    ]);
    wanted.forEach((name) => {
      const base = sourceLayerName(name);
      if (out.images[name] || base === name || !out.images[base]) {
        return;
      }
      out.images[name] = out.images[base];
      out.order.splice(out.order.indexOf(base) + 1, 0, name);
      out.aliases.add(name);
    });
    // 比例跟「目前這個 layout」的框差 ≥ 1.5 倍的圖層：拿掉真實素材的圖，下面改用母版的假色圖。
    // 每次切 layout 都重算（傳進來的 cache 是原始擷取結果，切回比例合適的 layout 真圖會再出現）
    let mismatched = new Set();
    try {
      mismatched = new Set(ratioMismatches(materialFor(), RATIO_PLACEHOLDER).map((item) => layerNameKey(item.name)));
    } catch (_error) {
      mismatched = new Set();
    }
    if (mismatched.size) {
      Object.keys(out.images).forEach((name) => {
        if (mismatched.has(layerNameKey(name))) {
          delete out.images[name];
          out.order = out.order.filter((item) => item !== name);
        }
      });
      setStatus(
        `比例跟這個 layout 的框差很多，先用假圖：${[...mismatched].length} 個圖層（可在 AI面板 → 圖層重製 重做）`,
      );
    }
    // 真實素材沒提供的圖層（上傳缺少圖層時按「略過」的）：沿用母版的假色圖，
    // 依母版的上下順序插在它下面那層之後
    const fallback = state.fallbackCache;
    if (fallback && fallback.images) {
      const fallbackNames = Object.keys(fallback.images);
      wanted.forEach((name) => {
        if (out.images[name]) {
          return;
        }
        const from = matchLayerName(fallbackNames, name);
        if (!from) {
          return;
        }
        out.images[name] = fallback.images[from];
        const below = fallback.order
          .slice(0, fallback.order.indexOf(from))
          .reverse()
          .map((item) => out.order.find((have) => sameLayerName(have, item)))
          .find(Boolean);
        out.order.splice(below ? out.order.indexOf(below) + 1 : 0, 0, name);
        out.aliases.add(name);
      });
    }
    // 真實素材裡有、但這個模板沒有設定的圖層（例如多出來的 $Title）：不畫。
    // 模板用另一種大小寫（$Logo）時，真實素材原名（$LOGO）也不畫，只畫模板的名稱
    const used = templateLayerSet();
    const variantKeys = variant ? Object.keys(variant.elements) : [];
    out.order = out.order.filter((name) => {
      if (!used.has(name)) {
        return false;
      }
      const spec = variant && variant.elements[name];
      const otherCase = variantKeys.some(
        (key) => key !== name && sameLayerName(key, name),
      );
      return !(otherCase && (!spec || spec.hidden));
    });
    return out;
  }

  // 預覽用的圖層圖片：套圖選了某一組時，勾選圖層改用那一組的圖（含寬高）
  // ----- 右邊「圖層重製」正在調整的圖層：左邊直接用它的子圖層疊出來，不用等 Photoshop -----
  // state.live：{ template（名稱）, name, width, height, items: [{ id, src, left, top, width, height（佔整體的 %） }] }

  // 這個圖層現在要不要用右邊的即時畫面；旋轉、拉伸的要 Photoshop 算，照舊用擷取的圖
  function liveFor(name) {
    const { live } = state;
    const template = currentTemplate();
    if (isApply || !live || !template || template.name !== live.template || !sameLayerName(name, live.name)) {
      return null;
    }
    const variant = currentVariant();
    const spec = variant && variant.elements[name];
    return spec && (spec.rotation || isStretched(name, spec)) ? null : live;
  }

  // 子圖層疊進容器；圖沒換就只改位置，拖拉時才順
  function fillLive(node, live) {
    const same =
      node._parts &&
      node._parts.length === live.items.length &&
      node._parts.every((part, i) => part.src === live.items[i].src);
    if (!same) {
      node.innerHTML = "";
      node._parts = live.items.map((item) => {
        const img = document.createElement("img");
        img.className = "live-part";
        img.src = item.src;
        node.appendChild(img);
        return { src: item.src, img };
      });
    }
    live.items.forEach((item, i) => {
      const { style } = node._parts[i].img;
      style.left = `${item.left}%`;
      style.top = `${item.top}%`;
      style.width = `${item.width}%`;
      style.height = `${item.height}%`;
    });
  }

  // live 給 null＝右邊沒有還沒寫入的調整，回到擷取的圖
  function setLive(live) {
    const before = state.live;
    if (!before && !live) {
      return;
    }
    state.live = live;
    renderLiveNote();
    const shown = (item) => item && Object.keys(state.images || {}).find((name) => sameLayerName(name, item.name));
    const key = shown(live);
    const node = key && state.images[key];
    if (key && node._isLive && liveFor(key)) {
      fillLive(node, live);
      applyElementStyle(key, specForPreview(key));
      if (key === state.elementName) {
        updateSelectionBox();
      }
      return;
    }
    if (state.previewCache && (key || shown(before))) {
      renderPreview(); // 開始或結束即時畫面：換成對的元素
    }
  }

  function renderLiveNote() {
    const note = el("live-note");
    if (note) {
      const template = currentTemplate();
      const { live } = state;
      note.style.display = live ? "" : "none";
      el("live-note-text").textContent = live
        ? `⚠️ ${template && template.name === live.template ? "" : `「${live.template}」的 `}${live.name} 有調整，還沒寫入（下載時會自動寫入）`
        : "";
    }
  }

  function layerImage(name) {
    const cache = state.previewCache;
    if (isApply && applyExtras) {
      const replaced = applyExtras.replacementFor(name);
      if (replaced) {
        return replaced;
      }
    }
    const own = overrideImage(name);
    if (own) {
      return own;
    }
    return liveFor(name) || longImageFor(name) || (cache && cache.images[name]) || null;
  }

  // 素材有長版（$Product_L）、而且這個版型是直式畫布時，回傳長版的圖；否則 null
  function longImageFor(name) {
    const cache = state.previewCache;
    if (isApply || !cache || name === "$BG" || !cache.images[name]) {
      return null;
    }
    const canvas = canvasSize();
    if (!useLongLayerFor(canvas.width, canvas.height)) {
      return null;
    }
    const longKey = Object.keys(cache.images).find((key) =>
      sameLayerName(key, longLayerNameOf(name)),
    );
    return longKey ? cache.images[longKey] : null;
  }

  // ----- 獨立樣板自己的文字 -----

  // 目前選的是獨立樣板（Resize）才回傳它
  function verticalVariant() {
    const variant = isApply ? null : currentVariant();
    return isIndependentVariant(variant) ? variant : null;
  }

  function textOverrideOf(variant, name, create) {
    if (!variant) {
      return null;
    }
    if (!variant.textOverrides && create) {
      variant.textOverrides = {};
    }
    const overrides = variant.textOverrides;
    if (overrides && !overrides[name] && create) {
      overrides[name] = {};
    }
    return overrides ? overrides[name] || null : null;
  }

  // 獨立樣板有自己的文字時，預覽改用套上那些文字後匯出的圖（第一次需要時在背景產生）
  function overrideImage(name) {
    const variant = verticalVariant();
    const override = textOverrideOf(variant, name, false);
    // 用真實素材預覽時顯示真圖本身的文字
    if (!override || usingRealMaterial()) {
      return null;
    }
    const masterKey = sourceKey();
    if (!masterKey) {
      return null;
    }
    const key = `${masterKey}|${name}|${JSON.stringify(override)}`;
    const hit = state.overrideImages[key];
    if (hit) {
      return hit.image || null;
    }
    if (!isDocumentOpen(state.master)) {
      requestReopen();
      return null;
    }
    state.overrideImages[key] = { pending: true };
    const master = state.master;
    whilePhotoshopBusy(() =>
      buildTextOverridePreview(
        master,
        name,
        mode.required(),
        layerNames(),
        override,
      ),
    )
      .then((image) => {
        state.overrideImages[key] = { image };
        if (sourceKey() === masterKey) {
          renderPreview();
        }
      })
      .catch((error) => {
        state.overrideImages[key] = { image: null };
        setStatus(`獨立樣板的文字預覽失敗：${describeModalError(error)}`);
      });
    return null;
  }

  // 旋轉後的預覽圖：有就回傳；沒有就排程請 Photoshop 產生（拖曳中先不產生）
  function rotatedImage(name, rotation) {
    const masterKey = rotation ? sourceKey() : "";
    if (!masterKey) {
      return null;
    }
    if (isApply && applyExtras && applyExtras.replacementFor(name)) {
      return null; // 換上的套圖圖檔不在 PSD 裡，預覽不轉（產出時會轉）
    }
    const override = textOverrideOf(verticalVariant(), name, false);
    const key = `${masterKey}|${name}|${rotation}|${JSON.stringify(override || null)}`;
    const hit = state.rotatedImages[key];
    if (hit) {
      return hit.image || null;
    }
    if (!isDocumentOpen(sourceDoc())) {
      requestReopen();
      return null;
    }
    if (!state.drag) {
      scheduleRotatedImage(name, rotation, override, key);
    }
    return null;
  }

  function scheduleRotatedImage(name, rotation, override, key) {
    state.rotateTimers = state.rotateTimers || {};
    clearTimeout(state.rotateTimers[name]);
    state.rotateTimers[name] = setTimeout(() => {
      if (state.rotatedImages[key]) {
        return;
      }
      const master = sourceDoc();
      if (!isDocumentOpen(master)) {
        return; // 複本已關掉，下次重畫會再開
      }
      const masterKey = sourceKey();
      state.rotatedImages[key] = { pending: true };
      setStatus(`產生 ${name} 旋轉 ${rotation} 度的預覽中…`);
      whilePhotoshopBusy(() =>
        buildRotatedPreview(
          master,
          sourceLayerName(name),
          mode.required(),
          sourceLayerNames(),
          rotation,
          override,
        ),
      )
        .then((image) => {
          state.rotatedImages[key] = { image: { ...image, rotation } };
          setStatus("");
          if (sourceKey() === masterKey) {
            applyElementStyle(name, specForPreview(name));
          }
        })
        .catch((error) => {
          state.rotatedImages[key] = { image: null };
          setStatus(`旋轉預覽失敗：${describeModalError(error)}`);
        });
    }, 300);
  }

  // 拉伸的群組裡有文字：色塊與文字分開的預覽圖（第一次需要時請 Photoshop 產生）
  // 拉伸用的底色／文字分開檢查已經做完（不論有沒有分出文字）
  function stretchPartsSettled(name) {
    const masterKey = sourceKey();
    if (!masterKey) {
      return false;
    }
    const hit = state.stretchParts[`${masterKey}|${name}`];
    return Boolean(hit && !hit.pending);
  }

  function stretchPartsFor(name) {
    const masterKey = sourceKey();
    if (
      !masterKey ||
      (isApply && applyExtras && applyExtras.replacementFor(name))
    ) {
      return null;
    }
    const key = `${masterKey}|${name}`;
    const hit = state.stretchParts[key];
    if (hit) {
      return hit.parts || null;
    }
    if (!isDocumentOpen(sourceDoc())) {
      requestReopen();
      return null;
    }
    state.stretchParts[key] = { pending: true };
    const master = sourceDoc();
    // 重新擷取（例如改完文字）之後，之前還在跑的結果是舊的，不要寫回來
    const generation = state.stretchGeneration;
    whilePhotoshopBusy(() =>
      buildStretchParts(
        master,
        sourceLayerName(name),
        mode.required(),
        sourceLayerNames(),
      ),
    )
      .then((parts) => {
        if (generation !== state.stretchGeneration) {
          return;
        }
        state.stretchParts[key] = { parts };
        delete state.stretchFailures[key];
        if (sourceKey() === masterKey) {
          applyElementStyle(name, specForPreview(name));
        }
      })
      .catch((error) => {
        if (generation !== state.stretchGeneration) {
          return;
        }
        const failures = (state.stretchFailures[key] || 0) + 1;
        state.stretchFailures[key] = failures;
        if (failures >= STRETCH_MAX_TRIES) {
          // 一直失敗就不再重試：先整張拉伸（字會稍微變形），並把原因告訴使用者
          state.stretchParts[key] = { parts: null, failed: true };
          applyElementStyle(name, specForPreview(name));
          app.showAlert(
            `${name} 的拉伸預覽產生失敗，預覽先整張拉伸（輸出不受影響）：${describeModalError(error)}`,
          );
          return;
        }
        // 失敗的不快取，下次重畫會再試
        delete state.stretchParts[key];
        setStatus(`拉伸預覽失敗（將再試一次）：${describeModalError(error)}`);
        if (!state.stretchRetry) {
          state.stretchRetry = setTimeout(() => {
            state.stretchRetry = null;
            if (sourceKey() === masterKey) {
              applyElementStyle(name, specForPreview(name));
            }
          }, 1000);
        }
      });
    return null;
  }

  // 預覽 PSD 裡這個 $ 圖層是不是含文字的群組（拉伸時要分開處理）
  function isGroupLayerName(name) {
    const masterKey = sourceKey();
    const key = masterKey ? `${masterKey}|${name}` : "";
    const hit = key && state.stretchParts[key];
    // 失敗放棄（failed）時 parts 是 null，回傳 false，預覽就整張拉伸
    return Boolean(!hit || hit.pending || (hit.parts && hit.parts.text));
  }

  // 圖片上面疊一張只有文字的圖（拉伸群組用）
  function textOverlayFor(img, show) {
    if (!show) {
      if (img._overlay) {
        img._overlay.style.display = "none";
      }
      return null;
    }
    if (!img._overlay) {
      const overlay = document.createElement("img");
      overlay.className = "preview-layer";
      overlay.style.pointerEvents = "none";
      img._overlay = overlay;
    }
    const overlay = img._overlay;
    if (overlay.parentNode !== stage || overlay.previousSibling !== img) {
      stage.insertBefore(overlay, img.nextSibling);
    }
    overlay.style.zIndex = img.style.zIndex;
    overlay.style.display = "block";
    return overlay;
  }

  function isDraftSelected() {
    return state.templateIndex < 0 && Boolean(state.draft);
  }

  // 一開始（還沒按「上傳.psd」、也沒選模板）什麼都不帶入
  function isNothingSelected() {
    return state.templateIndex < 0 && !state.draft;
  }

  function currentVariant() {
    const template = currentTemplate();
    return template
      ? template.values.variants[state.variantIndex] || null
      : null;
  }

  function coverSpec() {
    // 與 layoutObjectFitCover 相同：等比放大到鋪滿畫布並置中，換算成百分比
    const info = layerImage("$BG");
    if (!info) {
      return { leftPercent: 0, topPercent: 0, widthPercent: 100 };
    }
    const canvas = canvasSize();
    const scale = Math.max(
      canvas.width / info.width,
      canvas.height / info.height,
    );
    const w = info.width * scale;
    const h = info.height * scale;
    return {
      leftPercent: roundTo(((canvas.width - w) / 2 / canvas.width) * 100, 2),
      topPercent: roundTo(((canvas.height - h) / 2 / canvas.height) * 100, 2),
      widthPercent: roundTo((w / canvas.width) * 100, 2),
    };
  }

  function elementSpec(variant, name) {
    if (!variant) {
      return name === "$BG" ? coverSpec() : DEFAULT_VARIANT_ELEMENTS[name];
    }
    if (name === "$BG" && !variant.elements.$BG) {
      return coverSpec();
    }
    return variant.elements[name] || defaultSpecFor(name);
  }

  // 套圖新增的圖層在舊的版面裡沒有設定值：有母版就用 PSD 原稿位置，否則用預設框
  // Resize：只補「新增文字」的 $TEXTn（依母版上的位置）
  function ensureVariantElements(template) {
    if (!template || !template.values) {
      return;
    }
    let measured = null;
    for (const variant of template.values.variants) {
      for (const name of positionNames()) {
        if (variant.elements[name]) {
          continue;
        }
        if (!measured) {
          measured = measuredSpecs();
        }
        variant.elements[name] = measured[name]
          ? deepClone(measured[name])
          : defaultSpecFor(name);
        if (!isApply) {
          // 母版之後才多出來的圖層（例如上傳別的樣板時複製進來的 $Headline2）：
          // 舊樣板當初沒有它，一律先隱藏，要用再到「顯示」取消勾選
          variant.elements[name].hidden = true;
        }
      }
    }
  }

  function measuredSpecs() {
    if (!isDocumentOpen(state.master)) {
      const snapshot = currentSnapshot();
      return snapshot && snapshot.measured ? deepClone(snapshot.measured) : {};
    }
    try {
      if (isApply) {
        return mode.initialValues(state.master).variants[0].elements;
      }
      const { frames } = measureLayerFrames(
        state.master,
        mode.required(),
        layerNames(),
      );
      const out = {};
      Object.keys(frames).forEach((name) => {
        out[name] = {
          leftPercent: roundTo(frames[name].left, 2),
          topPercent: roundTo(frames[name].top, 2),
          widthPercent: roundTo(frames[name].width, 2),
        };
      });
      return out;
    } catch (_error) {
      return {}; // 量不到就用預設框
    }
  }

  function currentSpec() {
    const variant = currentVariant();
    return variant ? elementSpec(variant, state.elementName) : null;
  }

  function canvasSize() {
    const template = currentTemplate();
    if (!template) {
      return BUILTIN_RESIZE_VALUES;
    }
    // 預設是模板的寬高（套圖＝PSD 原稿）；「調整版面尺寸」可以讓每個樣板／每組套圖各自設定
    return variantCanvasSize(template.values, currentVariant());
  }

  function variantLabel(variant) {
    return variant && variant.outputDocument
      ? variant.outputDocument
      : "（未命名版型）";
  }

  function clampSelection() {
    const count = templates().length;
    if (state.templateIndex >= 0) {
      state.templateIndex = count
        ? Math.min(state.templateIndex, count - 1)
        : -1;
    }
    const template = currentTemplate();
    const editable = editableNames();
    if (!editable.includes(state.elementName)) {
      state.elementName = editable[0];
    }
    // Resize 的空模板（還沒上傳樣板、沒有母版）維持空的，等「上傳」加樣板
    const emptyResizeModule =
      !isApply && template && !template.source && !template.builtin;
    if (template && !template.values.variants.length && !emptyResizeModule) {
      // 沒有任何版型時先放一個未命名草稿，讓使用者可以直接拖拉再命名
      template.values.variants.push(newDraftVariant());
    }
    ensureVariantElements(template);
    const variants = template ? template.values.variants.length : 0;
    state.variantIndex = variants
      ? Math.min(Math.max(state.variantIndex, 0), variants - 1)
      : 0;
    if (isHiddenHere(state.elementName)) {
      state.elementName = visibleNames()[0] || state.elementName;
    }
  }

  function setStatus(text) {
    el("preview-status").textContent = text;
  }

  // ----- 欄位 -----

  // 寬度／長度欄位顯示像素（存檔仍是 %）。記住寫進去的精確 %，
  // 欄位沒改過就沿用，免得像素四捨五入讓數值每存一次就偏一點
  const PX_FIELDS = { widthPercent: "width", heightPercent: "height" };

  function percentToPx(key, percent) {
    return (percent / 100) * canvasSize()[PX_FIELDS[key]];
  }

  function writePxField(key, percent) {
    const input = fields[key];
    input.value = String(roundTo(percentToPx(key, percent), 1));
    input._shown = input.value;
    input._percent = percent;
  }

  function readPxField(key) {
    const input = fields[key];
    const px = parseFloat(input.value);
    if (!Number.isFinite(px)) {
      return NaN;
    }
    if (input.value === input._shown) {
      return input._percent;
    }
    return (px / Math.max(canvasSize()[PX_FIELDS[key]], 1)) * 100;
  }

  function readFieldsAsSpec() {
    const spec = currentSpec() || elementSpec(null, state.elementName);
    const out = {};
    for (const key of SPEC_KEYS) {
      const n = PX_FIELDS[key]
        ? readPxField(key)
        : parseFloat(fields[key].value);
      out[key] = Number.isFinite(n) ? n : spec[key];
    }
    const h = readPxField("heightPercent");
    if (state.elementName !== "$BG" && Number.isFinite(h) && h > 0) {
      out.heightPercent = h;
    }
    if (state.elementName !== "$BG" && hiddenCheck && hiddenCheck.checked) {
      out.hidden = true;
    }
    if (out.heightPercent > 0) {
      if (state.fitChoice) {
        // 剛在下拉選了填滿方式
        out.fit = state.fitChoice;
      } else {
        // 沒選過就沿用原本的設定（沒設定時依圖層名稱決定，見 fitModeOf）
        if (FIT_MODES.includes(spec.fit)) {
          out.fit = spec.fit;
        }
      }
    }
    // 背景要鋪滿，不旋轉
    const r = normalizeAngle(parseFloat(fields.rotation.value));
    if (state.elementName !== "$BG" && Number.isFinite(r) && r) {
      out.rotation = r;
    }
    if (spec.centered) {
      out.centered = true;
    }
    return out;
  }

  function writeFields(spec) {
    for (const key of SPEC_KEYS) {
      if (PX_FIELDS[key]) {
        writePxField(key, spec[key]);
      } else {
        fields[key].value = roundTo(spec[key], 2);
      }
    }
    if (hasFrameHeight(spec)) {
      writePxField("heightPercent", spec.heightPercent);
    } else {
      fields.heightPercent.value = "";
    }
    fields.rotation.value = String(normalizeAngle(spec.rotation || 0));
    if (hiddenCheck) {
      hiddenCheck.checked = spec.hidden === true;
      hiddenCheck.disabled = state.elementName === "$BG";
    }
    if (fitPicker) {
      state.fitChoice = null;
      const index = FIT_MODES.indexOf(fitModeOf(state.elementName, spec));
      if (fitPicker._shownIndex !== index) {
        fitPicker._shownIndex = index; // 拖拉時每次移動都會寫欄位，沒變就不重設下拉
        setPickerIndex(fitPicker, index);
      }
      fitPicker.disabled = state.elementName === "$BG";
    }
    fields.rotation.disabled = state.elementName === "$BG";
  }

  // $BG 欄位顯示實際滿版後的位置與大小（舊資料若會露白邊，存檔時一併修正）
  function coveredBackgroundSpec(spec) {
    const ratio = heightRatio("$BG");
    if (!ratio) {
      return {
        leftPercent: spec.leftPercent,
        topPercent: spec.topPercent,
        widthPercent: spec.widthPercent,
      };
    }
    const rect = fitInFrame("$BG", spec, ratio);
    return {
      leftPercent: roundTo(rect.left, 2),
      topPercent: roundTo(rect.top, 2),
      widthPercent: roundTo(rect.width, 2),
    };
  }

  // 「獨立」勾選框跟著目前的 Resize 樣板
  function updateIndependentCheck() {
    const check = el("independent-check");
    if (!check) {
      return;
    }
    const variant = currentVariant();
    check.checked = isIndependentVariant(variant);
    check.disabled = !variant;
  }

  function loadFields() {
    updateIndependentCheck();
    updateLayerBlackoutButton(); // 換了選取的圖層：按鈕文字跟著這個圖層（調黑／原色）
    const rawSpec = currentSpec();
    const spec =
      rawSpec && state.elementName === "$BG"
        ? coveredBackgroundSpec(rawSpec)
        : rawSpec;
    if (!spec) {
      for (const key of FIELD_KEYS) {
        fields[key].value = "";
      }
      return;
    }
    writeFields(spec);
  }

  function commitFields() {
    if (applyExtras) {
      applyExtras.commit();
    }
    const variant = currentVariant();
    if (!variant) {
      return;
    }
    const next = readFieldsAsSpec();
    if (state.elementName === "$BG" && !variant.elements.$BG) {
      // 沒動過就維持自動 cover，換母版時仍會鋪滿
      const cover = coverSpec();
      const changed =
        hasFrameHeight(next) ||
        SPEC_KEYS.some((key) => Math.abs(next[key] - cover[key]) > 0.005);
      if (changed) {
        variant.elements.$BG = next;
      }
      return;
    }
    // 樣板裡還沒有這個圖層的設定（例如舊樣板之後才加的圖層）就新建一筆，避免拖拉失效
    if (!variant.elements[state.elementName]) {
      variant.elements[state.elementName] = {};
    }
    const target = variant.elements[state.elementName];
    delete target.heightPercent;
    delete target.rotation;
    delete target.stretch;
    delete target.fit;
    delete target.hidden;
    delete target.alignX;
    delete target.alignY;
    Object.assign(target, next);
    if (state.elementName === "$BG" && isAutoCoverSpec(target)) {
      Object.assign(target, AUTO_COVER); // 欄位顯示的是鋪滿後的大小，不要把倍率存進模板
    }
    refreshProgress(); // 框的比例可能改了
    clearTimeout(state.frameTimer); // 拖拉、連按時只通知最後一次
    state.frameTimer = setTimeout(notifyLayoutChanged, 300);
  }

  function naturalHeightPercent(name, spec) {
    return spec.widthPercent * heightRatio(name);
  }

  // 等比放入的圖不能變形：寬、高要一起變，只改一邊會留白或放不大。
  // 回傳圖的比例（高% ÷ 寬%）；不用鎖比例時回傳 0：
  //   $BG、裁切填滿（框跟圖的比例本來就可以不同）、套圖（一個框要放好幾張不同比例的圖）、
  //   還在用假圖的（框是要給重製後的圖用的，形狀要能自由改）
  function lockedRatio(name) {
    const cache = state.previewCache;
    if (isApply || name === "$BG" || fitModeOf(name, readFieldsAsSpec()) === "cover") {
      return 0;
    }
    return cache && cache.aliases && cache.aliases.has(name) ? 0 : heightRatio(name);
  }

  // 剛改了寬度（長度）：另一邊照圖的比例跟著改
  function syncRatioFields(key) {
    const ratio = PX_FIELDS[key] ? lockedRatio(state.elementName) : 0;
    const percent = ratio ? readPxField(key) : 0;
    if (!(percent > 0)) {
      return; // 還沒打完、或清空了
    }
    if (key === "widthPercent") {
      writePxField("heightPercent", percent * ratio);
    } else {
      writePxField("widthPercent", percent / ratio);
    }
  }

  function stepField(key, direction) {
    const input = fields[key];
    if (key === "rotation") {
      const current = parseFloat(input.value);
      input.value = String(
        normalizeAngle(
          (Number.isFinite(current) ? current : 0) + direction * ROTATION_STEP,
        ),
      );
      return;
    }
    const current = parseFloat(input.value);
    if (PX_FIELDS[key]) {
      // 寬度／長度以像素調，每次 1px
      let base = Number.isFinite(current) ? current : 0;
      if (key === "heightPercent" && !Number.isFinite(current)) {
        // 不限高度時從圖層目前的高度開始調
        base = percentToPx(
          key,
          naturalHeightPercent(state.elementName, readFieldsAsSpec()),
        );
      }
      const max = canvasSize()[PX_FIELDS[key]];
      input.value = String(
        roundTo(clampNumber(base + direction * SIZE_STEP_PX, 1, max), 1),
      );
      return;
    }
    const base = Number.isFinite(current) ? current : 0;
    const next = Math.min(100, Math.max(0, base + direction * SETTING_STEP));
    input.value = roundTo(next, 2);
  }

  // ----- 下拉選單 -----

  // 有草稿時下拉第 0 項是「（未新增）」草稿；什麼都沒選時第 0 項是提示；其後才是各模板。
  // 畫下拉時記住每一項對應的模板（templateIndex，草稿／提示為 -1），
  // 選擇時直接查表，不必在選完之後重畫下拉，位置也不會差一格
  function renderTemplatePicker() {
    // Resize 不列內建「預設」模板（只是舊版新模板的複製來源）
    const hideBuiltin = (template) => !isApply && template.builtin;
    if (currentTemplate() && hideBuiltin(currentTemplate())) {
      state.templateIndex = -1;
    }
    const entries = templates()
      .map((template, index) => ({
        label: template.name || "（未命名模板）",
        index,
        template,
      }))
      .filter((entry) => !hideBuiltin(entry.template));
    // Resize：有固定模板時分兩組（標題列不能選）
    if (!isApply && entries.some((entry) => entry.template.pinned === true)) {
      const pinned = entries.filter((entry) => entry.template.pinned === true);
      const others = entries.filter((entry) => entry.template.pinned !== true);
      entries.splice(
        0,
        entries.length,
        {
          label: `── 固定模板(${pinned.length}組) ──`,
          index: -1,
          header: true,
        },
        ...pinned,
        ...(others.length
          ? [
              {
                label: `── 新模板(${others.length}組) ──`,
                index: -1,
                header: true,
              },
              ...others,
            ]
          : []),
      );
    }
    renderExportList();
    if (state.draft) {
      entries.unshift({ label: state.draft.label, index: -1 });
    } else if (isNothingSelected()) {
      entries.unshift({
        label: isApply ? EMPTY_TEMPLATE_LABEL : "（請輸入名稱新增模板）",
        index: -1,
      });
    }
    state.templateEntries = entries;
    fillPicker(
      templatePicker,
      entries.map((entry) => entry.label),
    );
    templatePicker.querySelectorAll("sp-menu-item").forEach((item, i) => {
      if (entries[i] && entries[i].header) {
        item.setAttribute("disabled", "");
        item.classList.add("menu-group-head");
      }
    });
    if (entries.length) {
      const found = entries.findIndex(
        (entry) => !entry.header && entry.index === state.templateIndex,
      );
      const fallback = entries.findIndex((entry) => !entry.header);
      setPickerIndex(
        templatePicker,
        Math.max(found >= 0 ? found : fallback, 0),
      );
    }
    updateTemplateHint();
  }

  function renderVariantPicker() {
    const template = currentTemplate();
    const variants = template ? template.values.variants : [];
    // 套圖：預設 + 各組（每組有自己的版面，存在同名的 variant）
    const labels = isApply
      ? variants.length
        ? [variantLabel(variants[0]), ...state.sets.map((set) => set.name)]
        : []
      : variants.map(variantLabel);
    // UXP 的下拉一旦是空的，之後加進去的選項常常不會出現：沒有樣板時放一個提示項目
    fillPicker(
      variantPicker,
      labels.length
        ? labels
        : [isApply ? "（尚無樣板）" : "（請按「上傳」加入樣板）"],
    );
    if (labels.length) {
      setPickerIndex(
        variantPicker,
        isApply ? state.outputIndex : state.variantIndex,
      );
    }
    if (variantBasePicker) {
      // 母體預設跟著目前選的 Resize 樣板，可以另外選
      fillPicker(
        variantBasePicker,
        labels.length ? labels : ["（請先上傳樣板）"],
      );
      setPickerIndex(variantBasePicker, labels.length ? state.variantIndex : 0);
    }
    updateVariantNameValidity();
  }

  // 這個樣板有沒有隱藏這個圖層
  function isHiddenHere(name) {
    const variant = currentVariant();
    const spec = variant && variant.elements[name];
    return Boolean(spec && spec.hidden);
  }

  // 「圖層」下拉列的圖層：這個樣板隱藏的不列（在「顯示」下面的「已隱藏」加回來）
  function visibleNames() {
    return editableNames().filter((name) => !isHiddenHere(name));
  }

  // 剛把選到的圖層隱藏起來：改選第一個看得到的
  function leaveHiddenElement() {
    const next = visibleNames()[0];
    if (next && isHiddenHere(state.elementName)) {
      selectElement(next);
    }
  }

  // 「顯示」下面：這個樣板隱藏的圖層，點一下加回來
  function renderHiddenNames() {
    const box = el("hidden-names");
    if (!box) {
      return;
    }
    const names = editableNames().filter((name) => name !== "$BG" && isHiddenHere(name));
    box.innerHTML = "";
    box.style.display = names.length ? "" : "none";
    if (!names.length) {
      return;
    }
    const label = document.createElement("div");
    label.className = "progress-hidden-label";
    label.textContent = "已隱藏（點一下加回來）：";
    box.appendChild(label);
    names.forEach((name) => {
      const item = document.createElement("div");
      item.className = "progress-restore";
      item.textContent = `＋ ${name}`;
      item.addEventListener("click", () => showHiddenElement(name));
      box.appendChild(item);
    });
  }

  function showHiddenElement(name) {
    const variant = currentVariant();
    if (state.drag || !variant || !isHiddenHere(name)) {
      return;
    }
    commitFields();
    delete variant.elements[name].hidden;
    state.elementName = name;
    renderElementPicker();
    loadFields();
    renderPreview();
    updateHighlight();
    refreshProgress();
    setStatus(`${name} 已加回「${variantLabel(variant)}」，記得按「儲存設定值」`);
  }

  function renderElementPicker() {
    const shown = editableNames().filter((name) => name === state.elementName || !isHiddenHere(name));
    state.pickerNames = shown; // 選單第幾項是哪個圖層
    renderHiddenNames();
    fillPicker(
      elementPicker,
      shown.map((name) => {
        const longKey =
          state.previewCache &&
          Object.keys(state.previewCache.images).find((key) =>
            sameLayerName(key, longLayerNameOf(name)),
          );
        return longKey && longImageFor(name)
          ? `${name}（使用 ${longKey}）`
          : name;
      }),
    );
    setPickerIndex(elementPicker, shown.indexOf(state.elementName));
  }

  function updateVariantNameValidity() {
    // 目前版型還沒命名時，版型名稱欄位顯示紅框提醒
    const variant = currentVariant();
    const needsName =
      Boolean(variant) &&
      !variant.outputDocument &&
      !variantNameInput.value.trim();
    variantNameInput.classList.toggle("is-invalid", needsName);
  }

  function renderAll() {
    refreshExtraNames();
    clampSelection();
    renderTemplatePicker();
    renderVariantPicker();
    renderElementPicker();
    loadFields();
    if (applyExtras) {
      applyExtras.load();
    }
    renderPreview();
  }

  // ----- 預覽 -----

  function heightRatio(name) {
    // 高度% ÷ 寬度%：圖層長寬比 × 畫布寬高比
    const info = layerImage(name);
    if (!info) {
      return 0;
    }
    const canvas = canvasSize();
    return (info.height / info.width) * (canvas.width / canvas.height);
  }

  function specForPreview(name) {
    if (name === state.elementName) {
      return readFieldsAsSpec();
    }
    return elementSpec(currentVariant(), name);
  }

  function applyElementStyle(name, spec) {
    drawElement(name, spec);
    updateSizeLabels(name, spec);
  }

  // 每個圖層的上方標寬度、右方標高度（版面像素），拖拉、縮放時跟著變
  // 每個圖層外圍的黑框＋名稱：用版面數值畫，不靠 PSD 內容（色塊沒填上、或真實素材時也看得出每塊位置）
  function updateOutline(name, spec) {
    state.outlines = state.outlines || {};
    let box = state.outlines[name];
    const ratio = heightRatio(name);
    const shown =
      readOutlinesVisible() &&
      name !== "$BG" &&
      !spec.hidden &&
      state.images[name];
    if (!shown) {
      if (box) {
        box.style.display = "none";
      }
      return;
    }
    if (!box || box.parentNode !== stage) {
      box = document.createElement("div");
      box.className = "preview-outline";
      box.style.zIndex = String(SIZE_LABEL_Z_INDEX - 1);
      const label = document.createElement("span");
      label.className = "preview-outline-name";
      box.appendChild(label);
      box._label = label;
      const anchor = state.selection ? state.selection.box : null;
      if (anchor) {
        stage.insertBefore(box, anchor);
      } else {
        stage.appendChild(box);
      }
      state.outlines[name] = box;
    }
    // 框的位置：有框高就畫框（裁切、拉伸）；等比放入畫實際看得到的範圍
    const rect =
      hasFrameHeight(spec) && fitModeOf(name, spec) !== "contain"
        ? frameRectOf(spec)
        : ratio > 0
          ? fitInFrame(name, spec, ratio)
          : frameRectOf({
              ...spec,
              heightPercent: frameHeightPercent(name, spec),
            });
    box._label.textContent = name;
    box.style.display = "block";
    box.style.left = `${rect.left}%`;
    box.style.top = `${rect.top}%`;
    box.style.width = `${rect.width}%`;
    box.style.height = `${rect.height}%`;
  }

  function updateSizeLabels(name, spec) {
    updateOutline(name, spec);
    state.sizeLabels = state.sizeLabels || {};
    let labels = state.sizeLabels[name];
    const ratio = heightRatio(name);
    const shown =
      readSizeLabelsVisible() &&
      name !== "$BG" &&
      !spec.hidden &&
      ratio > 0 &&
      state.images[name];
    if (!shown) {
      if (labels) {
        labels.top.style.display = "none";
        labels.right.style.display = "none";
      }
      return;
    }
    if (!labels || labels.top.parentNode !== stage) {
      const make = (side) => {
        const label = document.createElement("div");
        label.className = `preview-size-label is-${side}`;
        label.style.zIndex = String(SIZE_LABEL_Z_INDEX);
        const anchor = state.selection ? state.selection.box : null;
        if (anchor) {
          stage.insertBefore(label, anchor);
        } else {
          stage.appendChild(label);
        }
        return label;
      };
      labels = { top: make("top"), right: make("right") };
      state.sizeLabels[name] = labels;
    }
    // 裁切填滿時標框的大小（看得到的範圍），不是放大後的圖
    const rect = isCovered(name, spec)
      ? frameRectOf(spec)
      : fitInFrame(name, spec, ratio);
    const canvas = canvasSize();
    const stageW = Math.max(stage.clientWidth, 1);
    const stageH = Math.max(stage.clientHeight, 1);
    const left = (rect.left / 100) * stageW;
    const top = (rect.top / 100) * stageH;
    const right = ((rect.left + rect.width) / 100) * stageW;
    const middle = ((rect.top + rect.height / 2) / 100) * stageH;
    labels.top.textContent = `${Math.round((rect.width / 100) * canvas.width)}px`;
    labels.right.textContent = `${Math.round((rect.height / 100) * canvas.height)}px`;
    labels.top.style.display = "block";
    labels.right.style.display = "block";
    // 寬度標在上緣外側（貼齊預覽區頂端時改放在框內）
    labels.top.style.left = `${clampNumber(left, 0, Math.max(stageW - SIZE_LABEL_WIDTH, 0))}px`;
    labels.top.style.top = `${clampNumber(top - SIZE_LABEL_HEIGHT - 1, 0, stageH - SIZE_LABEL_HEIGHT)}px`;
    // 高度標在右緣外側（超出預覽區時改放在框內靠右）
    const outside = right + 2 + SIZE_LABEL_WIDTH <= stageW;
    labels.right.style.left = outside ? `${right + 2}px` : "auto";
    labels.right.style.right = outside
      ? "auto"
      : `${Math.max(stageW - right, 0) + 2}px`;
    labels.right.style.top = `${clampNumber(middle - SIZE_LABEL_HEIGHT / 2, 0, stageH - SIZE_LABEL_HEIGHT)}px`;
  }

  function drawElement(name, spec) {
    const img = state.images[name];
    if (!img) {
      return;
    }
    // 這個樣板隱藏的圖層：預覽不顯示（選到時只看得到選取框）
    img.style.display = spec.hidden ? "none" : "block";
    if (spec.hidden) {
      textOverlayFor(img, false);
      return;
    }
    let rect = fitInFrame(name, spec, heightRatio(name));
    // 裁切填滿：圖片放進跟框一樣大、超出就藏起來的盒子裡（旋轉時不裁）
    const clip =
      isCovered(name, spec) && !spec.rotation ? frameRectOf(spec) : null;
    placeInClip(img, clip);
    const stretched = isStretched(name, spec);
    let parts = stretched ? stretchPartsFor(name) : null;
    let textOnly = false;
    // 已經檢查完、確定沒有文字（一般圖片）：parts 是 null，整張照框拉伸，不要退回等比放入
    const plainImage = stretched && !parts && stretchPartsSettled(name);
    if (stretched && !plainImage && (!parts || parts.textOnly)) {
      // 只有文字的圖層：跟產出一樣改成等比放入，字不變形。
      // 底色／文字分開的圖還沒準備好時也先等比放入——不能先把整張圖拉伸，字會變形
      rect = fitInFrame(name, { ...spec, fit: "contain" }, heightRatio(name));
      parts = null;
      textOnly = true;
    }
    const overlay = textOverlayFor(img, Boolean(parts));
    if (parts) {
      // 色塊照框拉伸
      if (img._dataUrl !== parts.bg.dataUrl) {
        img._dataUrl = parts.bg.dataUrl;
        img.src = parts.bg.dataUrl;
      }
      img.style.left = `${rect.left}%`;
      img.style.top = `${rect.top}%`;
      img.style.width = `${rect.width}%`;
      img.style.height = `${rect.height}%`;
      // 文字等比縮放（倍率取寬高較小的），位置照在群組裡的比例
      const stageW = Math.max(stage.clientWidth, 1);
      const stageH = Math.max(stage.clientHeight, 1);
      const frameW = (rect.width / 100) * stageW;
      const frameH = (rect.height / 100) * stageH;
      const unit = Math.min(
        frameW / parts.group.width,
        frameH / parts.group.height,
      );
      const { textBox } = parts;
      const textW = textBox.w * parts.group.width * unit;
      const textH = textBox.h * parts.group.height * unit;
      const cx = (rect.left / 100) * stageW + textBox.cx * frameW;
      const cy = (rect.top / 100) * stageH + textBox.cy * frameH;
      if (overlay._dataUrl !== parts.text.dataUrl) {
        overlay._dataUrl = parts.text.dataUrl;
        overlay.src = parts.text.dataUrl;
      }
      overlay.style.left = `${((cx - textW / 2) / stageW) * 100}%`;
      overlay.style.top = `${((cy - textH / 2) / stageH) * 100}%`;
      overlay.style.width = `${(textW / stageW) * 100}%`;
      overlay.style.height = `${(textH / stageH) * 100}%`;
      return;
    }
    const base = layerImage(name);
    // 新角度的圖還沒好之前，先沿用上一張轉好的圖（依它自己的角度擺），不要跳回沒轉的樣子
    const exact = rotatedImage(name, spec.rotation);
    if (exact) {
      img._lastTurned = exact;
    }
    const turned = exact || (spec.rotation && img._lastTurned) || null;
    const source = turned || base;
    const autoHeight = (percent) => (img._isLive ? `${percent}%` : "auto"); // 疊出來的容器沒有自己的高度
    if (source && !img._isLive && img._dataUrl !== source.dataUrl) {
      img._dataUrl = source.dataUrl;
      img.src = source.dataUrl;
    }
    if (clip) {
      // 位置、大小都相對於框（盒子）
      img.style.left = `${((rect.left - clip.left) / clip.width) * 100}%`;
      img.style.top = `${((rect.top - clip.top) / clip.height) * 100}%`;
      img.style.width = `${(rect.width / clip.width) * 100}%`;
      img.style.height = autoHeight((rect.height / clip.height) * 100);
      return;
    }
    if (!turned) {
      img.style.left = `${rect.left}%`;
      img.style.top = `${rect.top}%`;
      img.style.width = `${rect.width}%`;
      // 拉伸：高度也照框，不維持比例（含文字的群組在分開的圖還沒好之前先不拉伸，免得字變形）
      const waiting =
        isStretched(name, spec) && (textOnly || isGroupLayerName(name));
      img.style.height =
        isStretched(name, spec) && !waiting ? `${rect.height}%` : autoHeight(rect.height);
      return;
    }
    img.style.height = "auto";
    // 旋轉後的圖比原本大：以圖層中心為準，寬度＝轉完的外框寬
    const stageW = Math.max(stage.clientWidth, 1);
    const stageH = Math.max(stage.clientHeight, 1);
    const rad = (turned.rotation * Math.PI) / 180;
    const w = (rect.width / 100) * stageW;
    const h = (rect.height / 100) * stageH;
    const outerW = Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad));
    const outerH = turned.width ? (outerW * turned.height) / turned.width : h;
    const cx = (rect.left / 100) * stageW + w / 2;
    const cy = (rect.top / 100) * stageH + h / 2;
    img.style.left = `${((cx - outerW / 2) / stageW) * 100}%`;
    img.style.top = `${((cy - outerH / 2) / stageH) * 100}%`;
    img.style.width = `${(outerW / stageW) * 100}%`;
  }

  // 把圖層圖片放進（或移出）裁切用的盒子；盒子取代圖片在預覽區裡的位置與層級
  function placeInClip(img, clip) {
    if (!clip) {
      if (img._clip) {
        stage.insertBefore(img, img._clip);
        img._clip.parentNode.removeChild(img._clip);
        img._clip = null;
      }
      return;
    }
    if (!img._clip) {
      const box = document.createElement("div");
      box.className = "preview-clip";
      stage.insertBefore(box, img);
      box.appendChild(img);
      img._clip = box;
    }
    const box = img._clip;
    box.style.zIndex = img.style.zIndex;
    box.style.left = `${clip.left}%`;
    box.style.top = `${clip.top}%`;
    box.style.width = `${clip.width}%`;
    box.style.height = `${clip.height}%`;
  }

  function frameHeightPercent(name, spec) {
    return hasFrameHeight(spec)
      ? spec.heightPercent
      : naturalHeightPercent(name, spec);
  }

  function updateSelectionBox() {
    const sel = state.selection;
    if (!sel) {
      return;
    }
    const ratio = heightRatio(state.elementName);
    // 沒有圖、或這個樣板勾了「隱藏這個圖層」：不顯示藍色選取框和控制點
    const hidden =
      !ratio ||
      (state.elementName !== "$BG" && Boolean(readFieldsAsSpec().hidden));
    sel.box.style.display = hidden ? "none" : "block";
    sel.handles.forEach(({ node }) => {
      node.style.display = hidden ? "none" : "block";
    });
    // 已在這個樣板隱藏的圖層不再顯示 ×
    const deletable =
      !hidden &&
      isDeletableLayer(state.elementName) &&
      !readFieldsAsSpec().hidden;
    if (sel.remove) {
      sel.remove.style.display = deletable ? "block" : "none";
    }
    const rotatable = !hidden && state.elementName !== "$BG";
    if (sel.rotate) {
      sel.rotate.style.display = rotatable ? "block" : "none";
    }
    if (hidden) {
      drawRotatedOutline(sel, []);
      return;
    }
    const spec = readFieldsAsSpec();
    const heightPercent = frameHeightPercent(state.elementName, spec);
    sel.box.classList.toggle("is-limited", hasFrameHeight(spec));
    sel.box.style.left = `${spec.leftPercent}%`;
    sel.box.style.top = `${spec.topPercent}%`;
    sel.box.style.width = `${spec.widthPercent}%`;
    sel.box.style.height = `${heightPercent}%`;

    // 有角度時框和控制點一起繞圖層中心轉
    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    const pivot = rotationPivot(state.elementName, spec);
    const angle = spec.rotation || 0;
    const turn = (x, y) => rotatePoint(x, y, pivot.x, pivot.y, angle);
    // UXP 不支援 CSS 旋轉：有角度時框線改用小點畫出轉過的四邊
    sel.box.style.display = angle ? "none" : "block";
    drawRotatedOutline(
      sel,
      angle
        ? [
            [spec.leftPercent, spec.topPercent],
            [spec.leftPercent + spec.widthPercent, spec.topPercent],
            [
              spec.leftPercent + spec.widthPercent,
              spec.topPercent + heightPercent,
            ],
            [spec.leftPercent, spec.topPercent + heightPercent],
          ].map(([x, y]) => turn((x / 100) * stageW, (y / 100) * stageH))
        : [],
    );

    // 控制點夾在預覽範圍內：$BG 等超出畫布的圖層也拉得到角落
    const half = HANDLE_SIZE / 2;
    sel.handles.forEach(({ corner, node }) => {
      const fx = corner.includes("e") ? 1 : corner.includes("w") ? 0 : 0.5;
      const fy = corner.includes("s") ? 1 : corner.includes("n") ? 0 : 0.5;
      const xPercent = spec.leftPercent + spec.widthPercent * fx;
      const yPercent = spec.topPercent + heightPercent * fy;
      const point = turn((xPercent / 100) * stageW, (yPercent / 100) * stageH);
      const x = clampNumber(point.x, half, stageW - half);
      const y = clampNumber(point.y, half, stageH - half);
      node.style.left = `${x - half}px`;
      node.style.top = `${y - half}px`;
    });
    if (rotatable && sel.rotate) {
      // 放在右下角控制點的外側斜下方，跟著角度轉
      const size = ROTATE_HANDLE_SIZE;
      const offset = ROTATE_HANDLE_GAP + size / 2;
      const cornerX = ((spec.leftPercent + spec.widthPercent) / 100) * stageW;
      const cornerY = ((spec.topPercent + heightPercent) / 100) * stageH;
      const point = turn(cornerX + offset, cornerY + offset);
      sel.rotate.style.left = `${clampNumber(point.x - size / 2, 0, stageW - size)}px`;
      sel.rotate.style.top = `${clampNumber(point.y - size / 2, 0, stageH - size)}px`;
    }
    if (deletable && sel.remove) {
      // 放在右上角控制點的右上方，不擋到縮放
      const size = DELETE_BUTTON_SIZE;
      const right = ((spec.leftPercent + spec.widthPercent) / 100) * stageW;
      const top = (spec.topPercent / 100) * stageH;
      sel.remove.style.left = `${clampNumber(right + 4, 0, stageW - size)}px`;
      sel.remove.style.top = `${clampNumber(top - size - 4, 0, stageH - size)}px`;
    }
  }

  const OUTLINE_DOT_GAP = 6;
  const OUTLINE_MAX_DOTS = 400;

  function drawRotatedOutline(sel, corners) {
    const points = [];
    corners.forEach((from, i) => {
      const to = corners[(i + 1) % corners.length];
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const steps = Math.max(1, Math.floor(length / OUTLINE_DOT_GAP));
      for (let k = 0; k < steps; k++) {
        points.push({
          x: from.x + ((to.x - from.x) * k) / steps,
          y: from.y + ((to.y - from.y) * k) / steps,
        });
      }
    });
    const shown = points.slice(0, OUTLINE_MAX_DOTS);
    sel.dots = sel.dots || [];
    while (sel.dots.length < shown.length) {
      const dot = document.createElement("div");
      dot.className = "preview-outline-dot";
      dot.style.zIndex = sel.box.style.zIndex;
      stage.appendChild(dot);
      sel.dots.push(dot);
    }
    sel.dots.forEach((dot, i) => {
      const point = shown[i];
      if (!point) {
        dot.style.display = "none";
        return;
      }
      dot.style.display = "block";
      dot.style.left = `${point.x - 1}px`;
      dot.style.top = `${point.y - 1}px`;
    });
  }

  // 旋轉中心＝圖層中心（預覽座標，px）
  function rotationPivot(name, spec) {
    const ratio = heightRatio(name);
    const rect = ratio
      ? fitInFrame(name, spec, ratio)
      : {
          left: spec.leftPercent,
          top: spec.topPercent,
          width: spec.widthPercent,
          height: 0,
        };
    return {
      x: ((rect.left + rect.width / 2) / 100) * stage.clientWidth,
      y: ((rect.top + rect.height / 2) / 100) * stage.clientHeight,
    };
  }

  function rotatePoint(x, y, cx, cy, degrees) {
    if (!degrees) {
      return { x, y };
    }
    const rad = (degrees * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return {
      x: cx + (x - cx) * cos - (y - cy) * sin,
      y: cy + (x - cx) * sin + (y - cy) * cos,
    };
  }

  function updateHighlight() {
    updateSelectionBox();
    updateLayerButtons();
  }

  // 預覽區兩種大小：
  // 放到最大：橫式／正方形撐滿面板寬；直式（高 > 寬）高度最多等於面板寬，寬度等比縮小並置中
  // 實際尺寸：寬高等於版面像素。比面板大時只在預覽區裡捲動，不把整頁撐開
  function resizeStage() {
    const canvas = canvasSize();
    const viewport = stage.parentElement;
    const actual = Boolean(state.previewActualSize);
    if (viewport && viewport.classList.contains("preview-viewport")) {
      viewport.style.overflow = actual ? "auto" : "hidden";
      viewport.style.maxHeight = actual
        ? `${Math.max(Math.round(window.innerHeight * 0.7), 160)}px`
        : "";
      // 回到放到最大時清掉捲動位置，避免預覽停在裁切過的位置
      if (!actual) {
        viewport.scrollLeft = 0;
        viewport.scrollTop = 0;
      }
    }
    const available = (viewport && viewport.clientWidth) || stage.clientWidth;
    // 放到最大時高度也有上限：面板拉很大（全螢幕）時，整個預覽框要留在畫面內、不必捲動
    const maxHeight = Math.min(available, previewMaxHeight(viewport || stage));
    // 預覽框有 1px 邊框（box-sizing: border-box）：比例要算在框「內」的區域，
    // 否則細長的版面（例如 160×600）內框比例會偏掉，滿版的 $BG 底下露出一條白邊
    const border = Math.max(stage.offsetWidth - stage.clientWidth, 0) || 2;
    const ratio = canvas.height / Math.max(canvas.width, 1);
    let innerWidth = Math.max(available - border, 1);
    let innerHeight = innerWidth * ratio;
    if (actual) {
      innerWidth = Math.max(Math.round(canvas.width), 1);
      innerHeight = Math.max(Math.round(canvas.height), 1);
    } else if (innerHeight + border > maxHeight) {
      innerHeight = Math.max(maxHeight - border, 1);
      innerWidth = innerHeight / ratio;
    }
    stage.style.width = `${innerWidth + border}px`;
    stage.style.height = `${innerHeight + border}px`;
    stage.style.marginLeft = "auto";
    stage.style.marginRight = "auto";
    updatePreviewScaleButton();
  }

  // 預覽框最多能多高：面板可視高度扣掉預覽框上方的控制列與底部留白；
  // 面板很矮時至少保留可視高度的一半（再往下捲就看得到），最少 160px
  function previewMaxHeight(node) {
    const viewHeight =
      window.innerHeight || document.documentElement.clientHeight || 0;
    if (!viewHeight) {
      return Infinity;
    }
    let top = 0;
    for (let current = node; current; current = current.offsetParent) {
      top += current.offsetTop || 0;
    }
    const fitted = viewHeight - top - 24;
    return Math.max(fitted, Math.round(viewHeight * 0.5), 160);
  }

  function layoutPreview() {
    resizeStage();
    renderGrid(); // 格線圖依預覽區實際大小重畫
    el("size-label-check").checked = readSizeLabelsVisible();
    // 文字疊圖、旋轉圖和尺寸標籤是用預覽區的 px 算的：預覽區大小變了（例如換模板、版面尺寸不同）要整個重排，
    // 不然會沿用舊預覽區的長寬比，看起來像被壓扁
    Object.keys(state.images).forEach((name) => {
      applyElementStyle(name, specForPreview(name));
    });
    updateHighlight();
    if (state.textEditor && state.textEditor.box) {
      positionTextEditor(state.textEditor.box, state.textEditor.name);
    }
  }

  function updatePreviewScaleButton() {
    const button = el("btn-preview-scale");
    if (!button) {
      return;
    }
    const actual = Boolean(state.previewActualSize);
    button.textContent = !actual ? "看實際尺寸" : "滿版檢視";
    button.title = actual
      ? "目前以版面像素顯示，點一下改為放到最大"
      : "目前預覽撐滿面板，點一下改為實際尺寸";
    button.classList.toggle("is-actual-size", actual);
  }

  function createSelection(zIndex) {
    const box = document.createElement("div");
    box.className = "preview-selection";
    box.style.zIndex = String(zIndex);
    stage.appendChild(box);
    const handles = RESIZE_CORNERS.map((corner) => {
      const node = document.createElement("div");
      node.className = `preview-handle is-${corner}`;
      node.style.zIndex = String(zIndex + 1);
      node.addEventListener("mousedown", (event) => {
        startResize(corner, event);
      });
      stage.appendChild(node);
      return { corner, node };
    });
    // 選到的圖層右上角有 ×，可以刪除
    const remove = document.createElement("div");
    remove.className = "preview-delete";
    remove.textContent = "×";
    remove.style.zIndex = String(zIndex + 2);
    remove.style.display = "none";
    remove.addEventListener("mousedown", (event) => {
      event.stopPropagation();
      event.preventDefault();
    });
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteTextBlock();
    });
    stage.appendChild(remove);
    // 右下角外側的 ↻：拖曳旋轉（順時針、逆時針都可以）
    const rotate = document.createElement("div");
    rotate.className = "preview-rotate";
    rotate.textContent = "↻";
    rotate.title = "拖曳旋轉（按住 Shift 每 15 度）";
    rotate.style.zIndex = String(zIndex + 2);
    rotate.addEventListener("mousedown", (event) => {
      event.stopPropagation();
      startRotate(event);
    });
    stage.appendChild(rotate);
    return { box, handles, remove, rotate };
  }

  // ----- 圖層前後順序 -----

  function effectiveLayerOrder() {
    const variant = currentVariant();
    const names = positionNames();
    if (variant && variant.order) {
      // 套圖的圖層清單可能改過：去掉已刪除的、新增的放最上面
      const kept = variant.order.filter((name) => names.includes(name));
      return [...kept, ...names.filter((name) => !kept.includes(name))];
    }
    // 未設定時：依圖層類型的預設前後順序（LAYER_STACK_RANK），同一級照母版的堆疊順序
    const fromMaster = state.previewCache ? state.previewCache.order : [];
    return defaultLayerOrder(names, fromMaster);
  }

  function zIndexFor(name, fallbackIndex) {
    if (name === "$BG") {
      return 1;
    }
    const index = effectiveLayerOrder().indexOf(name);
    return index >= 0 ? index + 2 : fallbackIndex + 1;
  }

  // UXP 不支援 z-index，疊放只看 DOM 先後：依層級由下往上把圖片重新排進預覽區，
  // 並插在選取框之前，讓選取框與控制點永遠在最上面
  function applyLayerOrder() {
    const names = Object.keys(state.images).sort(
      (a, b) => zIndexFor(a, 0) - zIndexFor(b, 0),
    );
    const anchor = state.selection ? state.selection.box : null;
    names.forEach((name) => {
      const img = state.images[name];
      img.style.zIndex = String(zIndexFor(name, 0));
      // 裁切填滿的圖層在盒子裡：排盒子
      const node = img._clip || img;
      node.style.zIndex = img.style.zIndex;
      if (anchor) {
        stage.insertBefore(node, anchor);
      } else {
        stage.appendChild(node);
      }
      if (img._overlay && img._overlay.style.display !== "none") {
        img._overlay.style.zIndex = img.style.zIndex;
        stage.insertBefore(img._overlay, img.nextSibling);
      }
    });
    // 格線要在圖片上面：圖片重新排過後再畫一次
    renderGrid();
  }

  const LAYER_MOVES = {
    front: (order, i) => [
      ...order.slice(0, i),
      ...order.slice(i + 1),
      order[i],
    ],
    back: (order, i) => [order[i], ...order.slice(0, i), ...order.slice(i + 1)],
    forward: (order, i) => swapAt(order, i, i + 1),
    backward: (order, i) => swapAt(order, i, i - 1),
  };

  function swapAt(order, i, j) {
    if (j < 0 || j >= order.length) {
      return order;
    }
    const next = order.slice();
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  }

  function moveLayer(direction) {
    const variant = currentVariant();
    const name = state.elementName;
    if (!variant || name === "$BG") {
      setStatus("$BG 固定在最底層。");
      return;
    }
    const order = effectiveLayerOrder();
    const next = LAYER_MOVES[direction](order, order.indexOf(name));
    variant.order = next;
    applyLayerOrder();
    const position = next.length - next.indexOf(name);
    setStatus(
      `${name} 目前在第 ${position} 層（由上往下數），按「儲存設定值」保存。`,
    );
  }

  /**
   * 同步圖層大小：以目前樣板各圖層的寬度%／高度% 為準，套到同模板的其他樣板。
   * 只改大小，各樣板原本的靠左%、靠上% 不變。
   * $BG 若目前是自動鋪滿，其他樣板也改回自動鋪滿。
   */
  async function syncLayerSizes() {
    const template = currentTemplate();
    const source = currentVariant();
    if (!template || !source) {
      return;
    }
    if (isApply) {
      await syncApplyLayers(template, source);
      return;
    }
    // 勾選「獨立」的樣板自己設定，不跟其他樣板同步
    if (isIndependentVariant(source)) {
      setStatus(
        `「${variantLabel(source)}」是獨立樣板，不與其他樣板同步圖層大小。`,
      );
      await app.showAlert(
        `「${variantLabel(source)}」勾選了「獨立」，大小自己設定，不會同步到其他樣板。`,
      );
      return;
    }
    const targets = template.values.variants.filter(
      (variant) => variant !== source && !isIndependentVariant(variant),
    );
    const skipped = template.values.variants.filter(
      (variant) => variant !== source && isIndependentVariant(variant),
    );
    el("sync-dialog-text").textContent = skipped.length
      ? `請問要同步全部的圖層大小嗎?（獨立樣板 ${skipped.map(variantLabel).join("、")} 不會同步）`
      : "請問要同步全部的圖層大小嗎?";
    if (!(await showDialog(el("sync-dialog"), "同步大小"))) {
      return;
    }
    commitFields();
    for (const variant of targets) {
      for (const name of positionNames()) {
        if (source.elements[name] && variant.elements[name]) {
          copyFrameSize(source.elements[name], variant.elements[name]);
        }
      }
      if (!source.elements.$BG) {
        delete variant.elements.$BG;
      } else if (!variant.elements.$BG) {
        variant.elements.$BG = deepClone(source.elements.$BG);
      } else {
        copyFrameSize(source.elements.$BG, variant.elements.$BG);
      }
    }
    await persist(
      skipped.length
        ? `已將「${variantLabel(source)}」的圖層大小同步到其他樣板（獨立樣板不同步）`
        : `已將「${variantLabel(source)}」的圖層大小同步到其他樣板`,
      "已同步圖層大小",
    );
  }

  /**
   * 套圖的同步圖層：目前這組的各圖層大小與位置（含 $BG），
   * 套到預設與其他所有套圖。
   */
  async function syncApplyLayers(template, source) {
    commitFields();
    for (const set of state.sets) {
      applyExtras.variantForSet(set);
    }
    if (!template.values.variants.some((variant) => variant !== source)) {
      await app.showAlert(
        "目前沒有其他套圖可以同步。請先在「圖檔 src」選擇放有套圖圖檔的資料夾。",
      );
      return;
    }
    if (!(await showDialog(el("sync-dialog"), "同步圖層"))) {
      return;
    }
    for (const variant of template.values.variants) {
      if (variant === source) {
        continue;
      }
      for (const name of positionNames()) {
        if (source.elements[name]) {
          variant.elements[name] = deepClone(source.elements[name]);
        }
      }
      if (source.elements.$BG) {
        variant.elements.$BG = deepClone(source.elements.$BG);
      } else {
        delete variant.elements.$BG;
      }
    }
    await persist(
      `已將「${variantLabel(source)}」的圖層大小與位置同步到全部套圖`,
      "已同步圖層",
    );
  }

  function copyFrameSize(from, to) {
    to.widthPercent = from.widthPercent;
    if (hasFrameHeight(from)) {
      to.heightPercent = from.heightPercent;
    } else {
      delete to.heightPercent;
    }
  }

  function updateLayerButtons() {
    root.querySelectorAll("[data-layer-move]").forEach((button) => {
      button.disabled = state.elementName === "$BG";
    });
  }

  /**
   * 「等比放入」的框貼齊圖片：框的比例跟圖不一樣時（例如樣板 PSD 的 Logo 比較寬），
   * 圖等比縮進框後旁邊會留白。這裡把框直接改成圖實際所在的位置與大小——
   * 圖在產出 PSD 裡的位置、大小完全不變，只是框不再多出空白（跟在「填滿」重選等比放入一樣）。
   * 只改記憶體裡的樣板，按儲存時才寫進 module.json。
   */
  function snapContainFrames(variant) {
    if (isApply || !variant || !variant.elements) {
      return;
    }
    // 目前選的圖層：欄位值跟樣板存的一樣才貼齊（不一樣代表正在編輯、或欄位還是上一個樣板的值，這次先不動）
    const currentStored = variant.elements[state.elementName];
    const fieldsMatchStored = (() => {
      if (!currentStored) {
        return false;
      }
      const shown = readFieldsAsSpec();
      return SPEC_KEYS.concat("heightPercent").every(
        (key) =>
          Math.abs(
            (Number(shown[key]) || 0) - (Number(currentStored[key]) || 0),
          ) <= 0.05,
      );
    })();
    let currentChanged = false;
    for (const name of Object.keys(variant.elements)) {
      const spec = variant.elements[name];
      if (
        name === "$BG" ||
        liveFor(name) || // 右邊還在調整：寫入後再貼齊
        (name === state.elementName && !fieldsMatchStored) ||
        !spec ||
        spec.hidden ||
        !hasFrameHeight(spec) ||
        fitModeOf(name, spec) !== "contain"
      ) {
        continue;
      }
      const ratio = heightRatio(name);
      if (!(ratio > 0)) {
        continue; // 這張圖還沒擷取到，不知道比例
      }
      // 已經貼齊過、之後沒被改過：從原本存的框重新算，不要拿貼齊後的框再貼一次
      // （換預覽來源時，例如上傳／取消真實素材，圖片比例不同，框會越縮越小）
      const record = SNAPPED_FRAMES.get(spec);
      const untouched =
        record &&
        Object.keys(record.after).every(
          (key) =>
            Math.abs((Number(spec[key]) || 0) - record.after[key]) <= 0.01,
        );
      const base = untouched ? { ...spec, ...record.before } : spec;
      const rect = fitInFrame(name, base, ratio);
      const next = {
        leftPercent: roundTo(rect.left, 2),
        topPercent: roundTo(rect.top, 2),
        widthPercent: roundTo(rect.width, 4),
        heightPercent: roundTo(rect.height, 4),
      };
      const changed = Object.keys(next).some(
        (key) => Math.abs((Number(spec[key]) || 0) - next[key]) > 0.01,
      );
      if (!changed) {
        continue;
      }
      // 只是畫面上貼齊：記住原本的數值，存檔時寫回原值（見 serializeModuleFile），
      // 否則按任何會存檔的按鈕（例如匯入模板）都會把其他樣板被貼齊的框一起寫進 module.json。
      // 貼齊後被改過（拖拉、輸入數值）的，以改過的數值當原值
      const before = untouched ? record.before : {};
      if (!untouched) {
        Object.keys(next).forEach((key) => {
          before[key] = spec[key];
        });
      }
      Object.assign(spec, next);
      SNAPPED_FRAMES.set(spec, { before, after: { ...next } });
      if (name === state.elementName) {
        currentChanged = true;
      }
    }
    if (currentChanged) {
      loadFields();
    }
  }

  // 「圖層調黑／圖層原色」：有真實素材、選的圖層在真實素材裡才顯示。回傳素材裡的圖層名稱
  function realLayerForSelection() {
    if (!usingRealMaterial() || !state.elementName || state.elementName === "$BG") {
      return null;
    }
    return matchLayerName(materialFor().names, sourceLayerName(state.elementName)) || null;
  }

  function updateLayerBlackoutButton() {
    const button = el("btn-layer-blackout");
    if (!button) {
      return;
    }
    const name = realLayerForSelection();
    // 「圖層調黑」目前用不到，先隱藏；之前就調黑的圖層還是要能還原
    button.style.display = name && isLayerBlackedOut({ name }) ? "" : "none";
    button.textContent = "圖層原色";
  }

  function renderPreview() {
    updateLayerBlackoutButton();
    stage.innerHTML = "";
    state.images = {};
    state.sizeLabels = {};
    state.selection = null;
    const cache = state.previewCache;
    if (!cache) {
      return;
    }

    const variant = currentVariant();
    snapContainFrames(variant);
    cache.order.forEach((name, index) => {
      // 長版（$Product_L）不單獨畫：由 $Product 依框的形狀決定要不要改用它的圖
      if (isLongLayerName(name, cache.order)) {
        return;
      }
      // 借圖的編號圖層（$Product2 用 $Product 的圖）只畫在有設定它、而且沒隱藏的樣板
      if (cache.aliases && cache.aliases.has(name)) {
        const spec = variant && variant.elements[name];
        if (!spec || spec.hidden) {
          return;
        }
      }
      const live = overrideImage(name) ? null : liveFor(name);
      const img = document.createElement(live ? "div" : "img");
      img.className = "preview-layer";
      if (live) {
        img._isLive = true;
        img.style.overflow = "hidden";
        fillLive(img, live);
      }
      img.setAttribute("data-layer", name);
      img.style.zIndex = String(zIndexFor(name, index));
      stage.appendChild(img);
      state.images[name] = img;
      img.classList.add("is-draggable");
      img.addEventListener("mousedown", (event) => {
        startMove(name, event);
      });
      applyElementStyle(name, specForPreview(name));
    });

    state.selection = createSelection(SELECTION_Z_INDEX);
    applyLayerOrder();
    layoutPreview();
  }

  // ----- 預覽上雙擊圖層改文字（改完直接存 PSD） -----

  async function openTextEditor(name) {
    if (state.textEditor || !(await ensureMasterOpen(true))) {
      return;
    }
    const master = state.master;
    state.textEditor = { name, master };
    setStatus(`讀取 ${name} 的文字中…`);
    let texts;
    try {
      texts = await whilePhotoshopBusy(() =>
        readEditableTexts(master, name, mode.required(), layerNames()),
      );
    } catch (error) {
      state.textEditor = null;
      setStatus(`無法讀取 ${name} 的文字：${describeModalError(error)}`);
      return;
    }
    if (!texts.length) {
      state.textEditor = null;
      setStatus(`${name} 沒有可編輯的文字`);
      return;
    }
    // 獨立樣板有自己的文字就顯示它的（文字圖層數量要一致）
    const variant = verticalVariant();
    const own = textOverrideOf(variant, name, false);
    if (own && own.texts && own.texts.length === texts.length) {
      texts = texts.map((item, i) => ({ name: item.name, text: own.texts[i] }));
    }
    if (state.textEditor && state.master && state.master.id === master.id) {
      showTextEditor(name, texts, variant);
    } else {
      state.textEditor = null;
    }
  }

  function textEditorPosition(name) {
    const ratio = heightRatio(name);
    const rect = ratio
      ? fitInFrame(name, specForPreview(name), ratio)
      : { left: 10, top: 10, width: 40, height: 10 };
    const below = rect.top + rect.height;
    return {
      left: clampNumber(rect.left, 0, 55),
      top: below < 70 ? Math.max(below, 0) : clampNumber(rect.top - 30, 0, 70),
    };
  }

  function showTextEditor(name, texts, variant) {
    const box = document.createElement("div");
    box.className = "text-editor";
    // 預覽圖片各有 z-index（層級），編輯框要比全部都高才不會被蓋住、點得到按鈕
    box.style.zIndex = String(TEXT_EDITOR_Z_INDEX);
    box.addEventListener("mousedown", (event) => event.stopPropagation());

    const inputs = texts.map((item) => {
      if (texts.length > 1) {
        const label = document.createElement("div");
        label.className = "text-editor-label";
        label.textContent = item.name;
        box.appendChild(label);
      }
      // Photoshop 的換行是 \r；一律用 textarea，Enter 確認、Shift／Alt＋Enter 換行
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
          insertLineBreak(input);
        } else if (event.key === "Enter") {
          event.preventDefault();
          confirmTextEditor();
        }
      });
      box.appendChild(input);
      return input;
    });

    const hint = document.createElement("div");
    hint.className = "text-editor-hint";
    hint.textContent = "Enter 確認；Shift＋Enter 或 Alt＋Enter 換行";
    box.appendChild(hint);

    const actions = document.createElement("div");
    actions.className = "text-editor-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "small-btn";
    cancel.textContent = "取消";
    cancel.addEventListener("click", closeTextEditor);
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "small-btn";
    confirm.textContent = "確認";
    confirm.addEventListener("click", confirmTextEditor);
    // 左下角「編輯」：開文字樣式（字型／大小／對齊／顏色）
    const style = document.createElement("button");
    style.type = "button";
    style.className = "small-btn text-editor-style";
    style.textContent = "編輯";
    style.addEventListener("click", openStyleFromEditor);
    // 「轉向」：橫排 ↔ 直排
    const turn = document.createElement("button");
    turn.type = "button";
    turn.className = "small-btn";
    turn.textContent = "轉向";
    turn.addEventListener("click", toggleOrientationFromEditor);
    actions.appendChild(turn);
    actions.appendChild(style);
    actions.appendChild(cancel);
    actions.appendChild(confirm);
    box.appendChild(actions);

    state.textEditor = {
      name,
      master: state.master,
      texts,
      inputs,
      box,
      variant: variant || null,
    };
    // 放在預覽區裡會被圖層圖片蓋住（UXP 的 z-index 不可靠）：
    // 跟「套圖圖層」下拉一樣移到分頁最後，再依預覽區位置擺到圖層旁邊
    root.appendChild(box);
    positionTextEditor(box, name);
    setStatus(
      variant
        ? `修改「${variantLabel(variant)}」自己的 ${name} 文字（獨立樣板，不改 PSD 與其他樣板）`
        : `修改 ${name} 的文字，按「確認」寫回 PSD 並存檔`,
    );
    try {
      inputs[0].focus();
    } catch (_error) {
      // 無法聚焦就略過
    }
  }

  function insertLineBreak(input) {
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
      // 無法移動游標就停在最後
    }
    input.rows = input.value.split("\n").length + 1;
  }

  function positionTextEditor(box, name) {
    const position = textEditorPosition(name);
    const rootRect = root.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const stageW = stageRect.width || stage.clientWidth;
    const stageH = stageRect.height || stage.clientHeight;
    // 寬度依面板（不是預覽區）：直式版面的預覽很窄，按鈕才不會擠出框外
    const rootW = rootRect.width || root.clientWidth || stageW;
    const width = Math.min(Math.max(rootW * 0.5, 280), rootW);
    const left =
      stageRect.left - rootRect.left + (stageW * position.left) / 100;
    box.style.left = `${clampNumber(left, 0, Math.max(rootW - width, 0))}px`;
    box.style.top = `${stageRect.top - rootRect.top + (stageH * position.top) / 100}px`;
    box.style.width = `${width}px`;
  }

  // 已經改了文字就先寫回存檔，再切換橫排／直排
  async function toggleOrientationFromEditor() {
    const editor = state.textEditor;
    if (!editor || !editor.inputs || editor.saving) {
      return;
    }
    const changed = editor.inputs.some(
      (input, i) =>
        input.value.replace(/\r\n?|\n/g, "\r") !==
        editor.texts[i].text.replace(/\r\n?|\n/g, "\r"),
    );
    if (changed) {
      await confirmTextEditor();
    } else {
      closeTextEditor();
    }
    await toggleOrientation(editor.name);
  }

  async function toggleOrientation(name) {
    if (!(await ensureMasterOpen(true))) {
      return;
    }
    const master = state.master;
    let style;
    try {
      style = await whilePhotoshopBusy(() =>
        readTextStyle(master, name, mode.required(), layerNames()),
      );
    } catch (error) {
      setStatus(`無法讀取文字方向：${describeModalError(error)}`);
      return;
    }
    if (!style) {
      setStatus(`${name} 沒有文字`);
      return;
    }
    let psdTexts;
    try {
      psdTexts = (
        await whilePhotoshopBusy(() =>
          readEditableTexts(master, name, mode.required(), layerNames()),
        )
      ).map((item) => item.text);
    } catch (error) {
      setStatus(`無法讀取 ${name} 的文字：${describeModalError(error)}`);
      return;
    }
    const variant = verticalVariant();
    const own = textOverrideOf(variant, name, false);
    const current =
      (own && own.style && own.style.orientation) ||
      style.orientation ||
      "horizontal";
    const next = current === "vertical" ? "horizontal" : "vertical";
    const label = next === "vertical" ? "直排" : "橫排";
    // 直排：半形數字／英文轉全形才會直立；橫排：換回半形
    const convert = next === "vertical" ? toFullWidth : toHalfWidth;
    if (variant) {
      // 獨立樣板：方向與文字存在這個樣板，不改 PSD
      const override = textOverrideOf(variant, name, true);
      const base =
        override.texts && override.texts.length === psdTexts.length
          ? override.texts
          : psdTexts;
      override.texts = base.map(convert);
      override.style = { ...(override.style || {}), orientation: next };
      renderPreview();
      await saveOverride(
        `已將「${variantLabel(variant)}」的 ${name} 改為${label}`,
      );
      return;
    }
    // 共用樣板要改 PSD：獨立樣板先記下原本的樣式與文字
    const frozen =
      freezeIndependent(name, "style", style) +
      freezeIndependent(name, "texts", psdTexts);
    setStatus(`將 ${name} 改為${label}並存檔中…`);
    try {
      await whilePhotoshopBusy(() =>
        writeTextsAndStyle(
          master,
          name,
          mode.required(),
          layerNames(),
          psdTexts.map(convert),
          {
            orientation: next,
          },
        ),
      );
    } catch (error) {
      setStatus(`轉向失敗：${describeModalError(error)}`);
      await app.showAlert(`轉向失敗：${describeModalError(error)}`);
      return;
    }
    if (frozen) {
      await persist(`獨立樣板保留原本的 ${name} 方向`);
    }
    if (state.master && state.master.id === master.id) {
      await refreshPreview(true);
    }
    setStatus(`已將 ${name} 改為${label}並存檔`);
    await showToast(`已改為${label}`);
  }

  // 已經改了文字就先寫回存檔，再開文字樣式
  async function openStyleFromEditor() {
    const editor = state.textEditor;
    if (!editor || !editor.inputs || editor.saving) {
      return;
    }
    const changed = editor.inputs.some(
      (input, i) =>
        input.value.replace(/\r\n?|\n/g, "\r") !==
        editor.texts[i].text.replace(/\r\n?|\n/g, "\r"),
    );
    if (changed) {
      await confirmTextEditor();
    } else {
      closeTextEditor();
    }
    await openTextStyle(editor.name);
  }

  function closeTextEditor() {
    const editor = state.textEditor;
    state.textEditor = null;
    if (editor && editor.box && editor.box.parentNode) {
      editor.box.parentNode.removeChild(editor.box);
    }
    setStatus("");
  }

  async function confirmTextEditor() {
    const editor = state.textEditor;
    if (!editor || !editor.inputs || editor.saving) {
      return;
    }
    const values = editor.inputs.map((input) =>
      input.value.replace(/\r\n?|\n/g, "\r"),
    );
    if (editor.variant) {
      // 獨立樣板：文字存在這個樣板（module.json），不改 PSD
      textOverrideOf(editor.variant, editor.name, true).texts = values;
      if (editor.box && editor.box.parentNode) {
        editor.box.parentNode.removeChild(editor.box);
      }
      state.textEditor = null;
      renderPreview();
      await saveOverride(
        `已更新「${variantLabel(editor.variant)}」自己的 ${editor.name} 文字`,
      );
      return;
    }
    // 共用樣板要改 PSD 了：還沒有自己文字的獨立樣板先記下「改之前」的文字，不被這次修改影響
    const frozen = freezeIndependent(
      editor.name,
      "texts",
      editor.texts.map((item) => item.text.replace(/\r\n?|\n/g, "\r")),
    );
    // 文字沒改也照樣寫回存檔：順便把之前被裁掉的智慧型物件畫布放大
    editor.saving = true;
    if (editor.box.parentNode) {
      editor.box.parentNode.removeChild(editor.box);
    }
    editor.box = null;
    setStatus(`更新 ${editor.name} 的文字並存檔中…`);
    try {
      await whilePhotoshopBusy(() =>
        writeEditableTexts(
          editor.master,
          editor.name,
          mode.required(),
          layerNames(),
          values,
        ),
      );
    } catch (error) {
      state.textEditor = null;
      setStatus(`更新文字失敗：${describeModalError(error)}`);
      await app.showAlert(`更新文字失敗：${describeModalError(error)}`);
      return;
    }
    state.textEditor = null;
    if (frozen) {
      await persist(`獨立樣板保留原本的 ${editor.name} 文字`);
    }
    if (state.master && state.master.id === editor.master.id) {
      await refreshPreview(true);
    }
    setStatus(`已更新 ${editor.name} 的文字並存檔`);
    await showToast("已更新文字並存檔");
  }

  // 同一份 PSD 的模板裡，勾了「獨立」但這個圖層還沒有自己 key（texts／style）的樣板：
  // 存一份目前（改之前）的值，之後共用樣板改 PSD 就不會影響它。回傳記了幾個樣板
  function freezeIndependent(name, key, value) {
    const path = readDocumentPath(state.master);
    const owners = templates().filter(
      (template) =>
        template === currentTemplate() ||
        (template.source && path && template.source.path === path),
    );
    if (state.draft && state.draft.values) {
      owners.push(state.draft);
    }
    let count = 0;
    owners.forEach((template) => {
      (template.values ? template.values.variants : []).forEach((variant) => {
        if (!isIndependentVariant(variant)) {
          return;
        }
        const existing = textOverrideOf(variant, name, false);
        if (existing && existing[key] !== undefined) {
          return;
        }
        textOverrideOf(variant, name, true)[key] = deepClone(value);
        count += 1;
      });
    });
    return count;
  }

  async function saveOverride(message) {
    if (isDraftSelected()) {
      setStatus(`${message}（按「新增」後存進 module.json）`);
      await showToast("已更新獨立樣板文字");
      return;
    }
    await persist(message, "已更新獨立樣板文字");
  }

  // ----- 格線：直 N 條、橫 N 條等分參考線（畫在圖層上面、選取框下面，不擋拖拉） -----

  function renderGrid() {
    stage
      .querySelectorAll(".preview-grid-line, .preview-grid-image")
      .forEach((line) => {
        line.parentNode.removeChild(line);
      });
    const grid = readGridSettings();
    if (el("grid-check")) {
      el("grid-check").checked = grid.visible;
    }
    if (!grid.visible || !state.previewCache) {
      return;
    }
    drawGridLines(
      stage,
      grid,
      state.selection ? state.selection.box : null,
      stage.clientWidth,
      stage.clientHeight,
    );
  }

  function showGridView(confirm) {
    el("grid-edit-view").style.display = confirm ? "none" : "block";
    el("grid-confirm-view").style.display = confirm ? "block" : "none";
  }

  function readGridFields() {
    const vertical = Number(el("grid-vertical").value.trim());
    const horizontal = Number(el("grid-horizontal").value.trim());
    const valid = (n) => Number.isInteger(n) && n >= 0 && n <= GRID_MAX_LINES;
    if (!valid(vertical) || !valid(horizontal)) {
      el("grid-error").textContent = `請輸入 0～${GRID_MAX_LINES} 的整數`;
      return null;
    }
    el("grid-error").textContent = "";
    return { vertical, horizontal };
  }

  let gridDraft = null;

  async function openGridSettings() {
    const grid = readGridSettings();
    el("grid-vertical").value = String(grid.vertical);
    el("grid-horizontal").value = String(grid.horizontal);
    el("grid-error").textContent = "";
    gridDraft = null;
    showGridView(false);
    if (!(await showDialog(el("grid-dialog"), "格線"))) {
      return;
    }
    if (!gridDraft) {
      return;
    }
    writeGridSettings({ ...readGridSettings(), ...gridDraft });
    renderGrid();
    setStatus(
      `格線：直 ${gridDraft.vertical} 條、橫 ${gridDraft.horizontal} 條`,
    );
    await showToast("已儲存格線設定");
  }

  function updatePreviewFromFields() {
    applyElementStyle(state.elementName, readFieldsAsSpec());
    updateSelectionBox();
  }

  // 現在不能擷取：記下來，之後補做
  function deferRefresh(force) {
    state.deferredRefresh = {
      force:
        Boolean(force) ||
        Boolean(state.deferredRefresh && state.deferredRefresh.force),
    };
  }

  // 顯示素材的預覽；cache：原始擷取結果。素材缺的圖層用母版的假色圖代替
  async function showMaterialPreview(material, cache, force) {
    let fallback = null;
    if (isDocumentOpen(state.master)) {
      try {
        fallback = await getPreviewCache(
          state.master,
          force,
          [],
          withExtraNames(mode.layerNames(), dollarLayerNames(state.master)),
        );
      } catch (_error) {
        fallback = null; // 失敗就不代替
      }
    } else {
      // 母版複本已關掉：用記住的預覽當假色圖
      const parked = currentSnapshot();
      fallback = parked ? parked.cache : null;
    }
    if (materialFor() !== material) {
      return; // 擷取期間已切換尺寸或換了素材
    }
    state.fallbackCache = fallback;
    refreshExtraNames(); // 加上用假色圖代替的圖層
    state.realCacheRaw = cache; // 原始擷取結果：切 layout 時從這份重算代替圖
    state.previewCache = withAliasImages(cache);
    renderElementPicker(); // 圖層清單跟著預覽來源更新
    renderPreview();
    const failed = (cache.failed || []).length;
    setStatus(
      `預覽來源：${material.fileName}${failed ? `（有 ${failed} 個圖層沒擷取到，可切換樣板再試）` : ""}`,
    );
    scheduleParkMaster(); // 擷取完：複本記住預覽後收起來
  }

  async function refreshPreview(force) {
    if (!isApply) {
      renderRealMaterialLabel(); // 每個尺寸的素材不同，切換尺寸時一起更新
    }
    refreshExtraNames();
    if (force) {
      state.overrideImages = {};
      state.rotatedImages = {};
      state.stretchParts = {};
      state.stretchFailures = {};
      state.stretchGeneration += 1;
    }
    // 有真實素材就預覽真圖，否則預覽模板的母版
    let master = sourceDoc();
    const material = usingRealMaterial() ? materialFor() : null;
    if (material) {
      if (force) {
        material.cache = null;
        material.captured = false;
      }
      if (material.cache) {
        await showMaterialPreview(material, material.cache, false); // 複本收起來了也有記住的預覽
        return;
      }
      if (!isDocumentOpen(master)) {
        if (resizeViewHidden()) {
          deferRefresh(force);
          return;
        }
        setStatus("開啟素材中…");
        try {
          master = await openRealMaterial(currentTemplate());
        } catch (error) {
          state.previewCache = null;
          renderPreview();
          setStatus(`素材複本打不開，請重新套用：${describeModalError(error)}`);
          return;
        }
        if (materialFor() !== material) {
          return; // 期間又選了別的尺寸
        }
      }
    }
    const snapshot =
      !material && !isDocumentOpen(master) ? currentSnapshot() : null;
    if (snapshot) {
      if (!force && snapshot.cache) {
        // 樣板複本已關掉：用記住的預覽
        state.previewCache = snapshot.cache;
        renderElementPicker();
        renderPreview();
        setStatus(`預覽來源：${snapshot.name}`);
        return;
      }
      if (!isApply && resizeViewHidden()) {
        // Resize 面板藏著（在 Prompt模板／工具分頁）：先不在背景開 PSD，切回 Resize 面板時再做
        deferRefresh(force);
        return;
      }
      master = await ensureMasterOpen(false);
    }
    if (!isDocumentOpen(master)) {
      state.previewCache = null;
      renderPreview();
      setStatus(EMPTY_STATUS);
      return;
    }
    if (
      !force &&
      state.previewCache &&
      state.previewCache.masterId === master.id
    ) {
      renderPreview();
      return;
    }

    setStatus("擷取圖層中，請稍候…");
    try {
      let cache = await getPreviewCache(
        master,
        force,
        material ? [] : mode.required(),
        sourceLayerNames(),
      );
      if (
        cache &&
        cache.failed &&
        cache.failed.length &&
        sourceDoc() &&
        sourceDoc().id === master.id
      ) {
        // 有圖層沒擷取到：再重新擷取一次（常見是擷取途中被跳窗打斷）
        cache = await getPreviewCache(
          master,
          true,
          material ? [] : mode.required(),
          sourceLayerNames(),
        );
      }
      if (material) {
        if (materialFor() === material) {
          if (!(cache.failed && cache.failed.length)) {
            material.cache = cache;
          }
          material.captured = true;
          refreshProgress();
          await showMaterialPreview(material, cache, force);
        }
        return;
      }
      // UXP 每次取得的文件物件不一定是同一個，用 id 判斷是否已切換母版
      if (!sourceDoc() || sourceDoc().id !== master.id) {
        return; // 擷取期間已切換母版或真實素材
      }
      state.realCacheRaw = null;
      state.fallbackCache = null;
      state.previewCache = cache;
      renderElementPicker(); // 圖層清單跟著預覽來源更新
      renderPreview();
      setStatus(
        cache.failed && cache.failed.length
          ? `預覽來源：${master.name}（有 ${cache.failed.length} 個圖層沒擷取到，可切換樣板再試）`
          : `預覽來源：${master.name}`,
      );
      scheduleParkMaster(); // 擷取完：樣板複本記住預覽後關掉
    } catch (error) {
      state.previewCache = null;
      renderPreview();
      setStatus(`預覽擷取失敗：${describeModalError(error)}`);
    } finally {
      scheduleCloseLeftoverPreviewDocuments(); // 不留 preview-temp 在 Photoshop
    }
  }

  // ----- 預覽拖拉：點圖層切換下拉並移動；拉四個角等比縮放 -----

  function selectElement(name) {
    if (name === state.elementName) {
      return;
    }
    commitFields();
    state.elementName = name;
    // 清單可能已經變了（例如換成真實素材），整個重畫，名稱才不會對錯行
    renderElementPicker();
    loadFields();
    updateHighlight();
  }

  if (!isApply) {
    // AI面板選了圖層 → Resize 也選它；Resize 沒有這個圖層回傳 false。
    // 只有這個方向會同步：在 Resize 點圖層只是看或調整，要按「AI重製」右邊才會換
    window.resizeSelectLayer = (name) => {
      const target = editableNames().find((item) => sameLayerName(item, name));
      if (!target) {
        return false;
      }
      selectElement(target);
      return true;
    };
  }

  function beginDrag(mode, corner, event) {
    event.preventDefault();
    const spec = readFieldsAsSpec();
    state.drag = {
      mode,
      corner,
      startX: event.clientX,
      startY: event.clientY,
      start: spec,
      startHeight: frameHeightPercent(state.elementName, spec),
      stageW: Math.max(stage.clientWidth, 1),
      stageH: Math.max(stage.clientHeight, 1),
    };
    stage.classList.add("is-dragging");
  }

  function startMove(name, event) {
    selectElement(name);
    beginDrag("move", null, event);
    state.drag.name = name;
  }

  function startResize(corner, event) {
    event.stopPropagation();
    beginDrag("resize", corner, event);
  }

  function startRotate(event) {
    beginDrag("rotate", null, event);
    const rect = stage.getBoundingClientRect();
    const pivot = rotationPivot(state.elementName, state.drag.start);
    state.drag.pivotX = rect.left + pivot.x;
    state.drag.pivotY = rect.top + pivot.y;
    state.drag.startAngle = pointerAngle(state.drag, event);
  }

  function pointerAngle(drag, event) {
    return (
      (Math.atan2(event.clientY - drag.pivotY, event.clientX - drag.pivotX) *
        180) /
      Math.PI
    );
  }

  /**
   * 框的縮放（對邊／對角固定不動）：
   *   四個角：框等比縮放；不限高度時高度維持「不限」，圖層照舊以寬度等比放大縮小
   *   上下邊：只改框高（會設定高度%）
   *   左右邊：只改框寬
   * 角落以水平或垂直拖曳量中變化較大者為準，拖斜線時比較順手。
   */
  function resizeSpecFromDrag(drag, dxPercent, dyPercent) {
    const { start, startHeight, corner } = drag;
    const sx = corner.includes("e") ? 1 : corner.includes("w") ? -1 : 0;
    const sy = corner.includes("s") ? 1 : corner.includes("n") ? -1 : 0;
    let width = start.widthPercent;
    let height = startHeight;
    const locked = sx && sy ? 0 : lockedRatio(state.elementName); // 拉單邊也等比縮放

    if (sx && sy) {
      const ratio = startHeight / Math.max(start.widthPercent, 0.01);
      const widthFromX = start.widthPercent + sx * dxPercent;
      const widthFromY = ratio
        ? (startHeight + sy * dyPercent) / ratio
        : widthFromX;
      const useX =
        Math.abs(widthFromX - start.widthPercent) >=
        Math.abs(widthFromY - start.widthPercent);
      width = Math.max(MIN_WIDTH_PERCENT, useX ? widthFromX : widthFromY);
      height = width * ratio;
    } else if (sx) {
      width = Math.max(MIN_WIDTH_PERCENT, start.widthPercent + sx * dxPercent);
      height = locked ? width * locked : height;
    } else {
      height = Math.max(MIN_WIDTH_PERCENT, startHeight + sy * dyPercent);
      width = locked ? height / locked : width;
    }

    const next = {
      ...start,
      leftPercent:
        sx < 0
          ? start.leftPercent + (start.widthPercent - width)
          : start.leftPercent,
      topPercent:
        sy < 0 ? start.topPercent + (startHeight - height) : start.topPercent,
      widthPercent: width,
    };
    if (hasFrameHeight(start) || (sy && !sx)) {
      next.heightPercent = height;
    }
    return next;
  }

  // ----- 智慧參考線：拖曳時對齊畫布中線／邊緣、其他圖層的邊與中心，出現黃線並吸附 -----

  // 圖層在預覽上實際看得到的範圍（%）
  function visibleRectOf(name, spec) {
    if (!hasFrameHeight(spec)) {
      return {
        left: spec.leftPercent,
        top: spec.topPercent,
        width: spec.widthPercent,
        height: naturalHeightPercent(name, spec),
      };
    }
    const ratio = heightRatio(name);
    if (fitModeOf(name, spec) === "contain" && ratio > 0) {
      return fitInFrame(name, spec, ratio);
    }
    return frameRectOf(spec);
  }

  // 可以對齊的位置：畫布 0／50／100，加上其他看得到的圖層的左、中、右（上、中、下）
  function snapTargetsFor(movingName) {
    const xs = [{ at: 0 }, { at: 50, center: true }, { at: 100 }];
    const ys = [{ at: 0 }, { at: 50, center: true }, { at: 100 }];
    const variant = currentVariant();
    if (variant && variant.elements) {
      for (const name of Object.keys(variant.elements)) {
        const spec = variant.elements[name];
        if (
          name === movingName ||
          name === "$BG" ||
          !spec ||
          spec.hidden ||
          !(heightRatio(name) > 0)
        ) {
          continue;
        }
        const r = visibleRectOf(name, spec);
        if (!(r.width > 0) || !(r.height > 0)) {
          continue;
        }
        xs.push(
          { at: r.left },
          { at: r.left + r.width / 2 },
          { at: r.left + r.width },
        );
        ys.push(
          { at: r.top },
          { at: r.top + r.height / 2 },
          { at: r.top + r.height },
        );
      }
    }
    return { xs, ys };
  }

  function showGuides(xs, ys) {
    const guides = state.guides || (state.guides = []);
    drawSnapGuides(stage, guides, xs, ys, stage.clientWidth, stage.clientHeight);
  }

  function hideGuides() {
    hideSnapGuides(state.guides || []);
  }

  // 移動：吸附到最近的對齊位置（按住 Ctrl／⌘ 暫時不吸附）
  function snapMove(drag, dxPercent, dyPercent, event) {
    if (!drag.snapTargets) {
      drag.snapTargets = snapTargetsFor(drag.name || state.elementName);
      drag.startRect = visibleRectOf(state.elementName, drag.start);
    }
    const r = drag.startRect;
    let left = r.left + dxPercent;
    let top = r.top + dyPercent;
    if (event.ctrlKey || event.metaKey) {
      hideGuides();
      return { dx: dxPercent, dy: dyPercent, snapped: false };
    }
    const sx = nearestSnap(
      left,
      r.width,
      drag.snapTargets.xs,
      (SNAP_PX / drag.stageW) * 100,
    );
    const sy = nearestSnap(
      top,
      r.height,
      drag.snapTargets.ys,
      (SNAP_PX / drag.stageH) * 100,
    );
    if (sx) {
      left += sx.delta;
    }
    if (sy) {
      top += sy.delta;
    }
    showGuides(
      sx ? matchedLines(left, r.width, drag.snapTargets.xs) : [],
      sy ? matchedLines(top, r.height, drag.snapTargets.ys) : [],
    );
    return {
      dx: left - r.left,
      dy: top - r.top,
      snapped: Boolean(sx || sy),
    };
  }

  // 縮放：不吸附，邊剛好對齊（1 個螢幕像素內）時顯示黃線
  function guidesForResize(drag) {
    if (!drag.snapTargets) {
      drag.snapTargets = snapTargetsFor(state.elementName);
    }
    const r = visibleRectOf(state.elementName, readFieldsAsSpec());
    showGuides(
      matchedLines(r.left, r.width, drag.snapTargets.xs, 100 / drag.stageW),
      matchedLines(r.top, r.height, drag.snapTargets.ys, 100 / drag.stageH),
    );
  }

  function onMouseMove(event) {
    const drag = state.drag;
    if (!drag) {
      return;
    }
    const dxPercent = ((event.clientX - drag.startX) / drag.stageW) * 100;
    const dyPercent = ((event.clientY - drag.startY) / drag.stageH) * 100;
    if (
      Math.abs(event.clientX - drag.startX) > 2 ||
      Math.abs(event.clientY - drag.startY) > 2
    ) {
      drag.moved = true;
    }

    if (drag.mode === "rotate") {
      let angle =
        (drag.start.rotation || 0) +
        pointerAngle(drag, event) -
        drag.startAngle;
      if (event.shiftKey) {
        angle = Math.round(angle / ROTATION_SNAP) * ROTATION_SNAP;
      }
      fields.rotation.value = String(
        normalizeAngle(Math.round(angle * 10) / 10),
      );
    } else if (state.elementName === "$BG") {
      // 背景拖拉／縮放時即時夾在滿版範圍內（可為負值，但不會露出白邊）
      const next =
        drag.mode === "move"
          ? {
              ...drag.start,
              leftPercent: drag.start.leftPercent + dxPercent,
              topPercent: drag.start.topPercent + dyPercent,
            }
          : resizeSpecFromDrag(drag, dxPercent, dyPercent);
      writeFields(coveredBackgroundSpec(next));
    } else if (drag.mode === "move") {
      const snap = snapMove(drag, dxPercent, dyPercent, event);
      // 圖層可以拖出畫布（例如放大後只露出一部分，跟設計稿一樣被畫布切掉），
      // 只要求至少留 1% 在畫面內，免得整個拖不見、選不回來。
      // 吸附時保留兩位小數，置中／對齊才會剛好；沒吸附維持一位小數
      const width = Number(drag.start.widthPercent) || 0;
      const height = frameHeightPercent(state.elementName, drag.start) || 0;
      const place = (value, size) => {
        const kept = Math.min(99, Math.max(1 - size, value));
        return snap.snapped ? roundTo(kept, 2) : Math.round(kept * 10) / 10;
      };
      fields.leftPercent.value = place(drag.start.leftPercent + snap.dx, width);
      fields.topPercent.value = place(drag.start.topPercent + snap.dy, height);
    } else {
      writeFields(resizeSpecFromDrag(drag, dxPercent, dyPercent));
      guidesForResize(drag);
    }
    updatePreviewFromFields();
  }

  function onMouseUp() {
    const drag = state.drag;
    if (!drag) {
      return;
    }
    state.drag = null;
    hideGuides();
    stage.classList.remove("is-dragging");
    commitFields();
    if (drag.mode === "rotate") {
      applyElementStyle(state.elementName, readFieldsAsSpec()); // 放開後才請 Photoshop 產生旋轉預覽
    }
    noteClick(drag);
  }

  // 雙擊圖層改文字：同一圖層、兩次都沒拖動、間隔夠短才算（UXP 不一定有 dblclick 事件）
  function noteClick(drag) {
    if (drag.mode !== "move" || drag.moved) {
      state.lastClick = null;
      return;
    }
    const now = Date.now();
    const last = state.lastClick;
    if (last && last.name === drag.name && now - last.time < DOUBLE_CLICK_MS) {
      state.lastClick = null;
      openTextEditor(drag.name);
      return;
    }
    state.lastClick = { name: drag.name, time: now };
  }

  // 預覽區不吃滑鼠滾輪：避免誤滑讓圖片左右位移，滾輪改為捲動整個面板
  stage.addEventListener("scroll", () => {
    if (stage.scrollLeft || stage.scrollTop) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
  });

  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("mouseup", onMouseUp);

  // ----- 儲存 -----

  async function persist(message, toast) {
    try {
      await saveModuleStore();
      notifyModuleStoreChanged(workspace);
      setStatus(message);
      if (toast) {
        await showToast(toast);
      }
      return true;
    } catch (error) {
      await app.showAlert(`module.json 寫入失敗：${error.message || error}`);
      return false;
    }
  }

  // ----- 文字樣式（圖層旁的「編輯」） -----

  const textStyle = {
    fonts: null,
    families: [],
    familiesKey: "",
    styles: [],
    pickedFamily: "",
    align: "left",
    missing: "",
  };
  let canvasSizeDraft = null;

  // 樣式列出 100～900 全部粗細：字型有的可以選，沒有的變灰（Photoshop 做不出字型沒有的粗細）
  // 同一個粗細有好幾種樣式（例如 Bold、Bold Italic）就各列一項
  function fillFontStyles(family, preferred) {
    const available = (textStyle.fonts || [])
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
    textStyle.styles = styles;
    textStyle.styleWeights = weights;
    textStyle.availableStyles = available;
    const picker = el("text-font-style");
    fillPicker(picker, labels.length ? labels : ["—"]);
    picker.querySelectorAll("sp-menu-item").forEach((item, i) => {
      if (styles[i] === null) {
        item.setAttribute("disabled", "");
      }
    });
    let index = styles.indexOf(preferred);
    if (index < 0) {
      index = styles.indexOf("Regular");
    }
    if (index < 0) {
      index = Math.max(
        styles.findIndex((style) => style !== null),
        0,
      );
    }
    setPickerIndex(picker, index);
    return available;
  }

  // 選到沒有的粗細（變灰的項目）時，改用字型裡最接近的粗細
  function pickedFontStyle() {
    const index = el("text-font-style").selectedIndex;
    const style = textStyle.styles[index];
    if (
      style ||
      !textStyle.availableStyles ||
      !textStyle.availableStyles.length
    ) {
      return style || "";
    }
    const target = textStyle.styleWeights[index] || 400;
    return textStyle.availableStyles.reduce((best, s) =>
      Math.abs(fontWeightOf(s) - target) < Math.abs(fontWeightOf(best) - target)
        ? s
        : best,
    );
  }

  function renderAlignButtons() {
    root.querySelectorAll("[data-text-align]").forEach((button) => {
      const value = button.getAttribute("data-text-align");
      const label = { left: "靠左", center: "置中", right: "靠右" }[value];
      button.textContent = value === textStyle.align ? `✓ ${label}` : label;
    });
  }

  function updateColorSwatch() {
    const value = el("text-color").value.trim();
    const parsed = parseColor(value);
    el("text-color-swatch").style.background = parsed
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
    el("text-color-hint").textContent = hint;
  }

  // 色塊點兩下開 Photoshop 檢色器
  async function onSwatchClick() {
    const now = Date.now();
    const last = textStyle.swatchClick || 0;
    textStyle.swatchClick = now;
    if (now - last >= DOUBLE_CLICK_MS || textStyle.picking) {
      return;
    }
    textStyle.swatchClick = 0;
    textStyle.picking = true;
    try {
      const picked = await whilePhotoshopBusy(() =>
        pickColorInPhotoshop(el("text-color").value.trim()),
      );
      if (picked) {
        el("text-color").value = picked;
        updateColorSwatch();
      }
    } catch (error) {
      await app.showAlert(`無法開啟檢色器：${describeModalError(error)}`);
    } finally {
      textStyle.picking = false;
    }
  }

  // ----- 調整版面尺寸（目前選的 Resize 樣板的輸出寬高） -----

  function showCanvasSizeView(confirm) {
    el("canvas-size-edit-view").style.display = confirm ? "none" : "block";
    el("canvas-size-confirm-view").style.display = confirm ? "block" : "none";
  }

  async function openCanvasSize() {
    const variant = currentVariant();
    if (!variant) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    commitFields();
    const size = canvasSize();
    el("canvas-width").value = String(size.width);
    el("canvas-height").value = String(size.height);
    el("canvas-size-error").textContent = "";
    showCanvasSizeView(false);
    canvasSizeDraft = null;
    if (
      !(await showDialog(
        el("canvas-size-dialog"),
        `調整版面尺寸：${variantLabel(variant)}`,
      ))
    ) {
      return;
    }
    if (!canvasSizeDraft || currentVariant() !== variant) {
      return;
    }
    variant.width = canvasSizeDraft.width;
    variant.height = canvasSizeDraft.height;
    renderPreview();
    const message = `已將「${variantLabel(variant)}」版面尺寸改為 ${variant.width} × ${variant.height} 像素`;
    if (isDraftSelected()) {
      setStatus(`${message}（按「新增」後存進 module.json）`);
      await showToast("已更改版面尺寸");
    } else {
      await persist(message, "已更改版面尺寸");
    }
  }

  function readCanvasSizeFields() {
    const width = Number(el("canvas-width").value.trim());
    const height = Number(el("canvas-height").value.trim());
    const valid = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CANVAS_SIZE;
    if (!valid(width) || !valid(height)) {
      el("canvas-size-error").textContent =
        `寬度與高度請輸入 1～${MAX_CANVAS_SIZE} 的整數（像素）`;
      return null;
    }
    return { width, height };
  }

  async function openTextStyle(layerName) {
    const name = layerName || state.elementName;
    if (!(await ensureMasterOpen(true))) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    commitFields();
    const master = state.master;
    setStatus(`讀取 ${name} 的文字樣式中…`);
    const loading = startLoading("讀取文字樣式…");
    let style;
    try {
      style = await whilePhotoshopBusy(() =>
        readTextStyle(master, name, mode.required(), layerNames()),
      );
      loading.update(10, "載入字型清單…");
      // 字型清單只讀一次（兩個分頁共用），第一次讀會比較久
      textStyle.fonts =
        textStyle.fonts ||
        (await loadFonts((ratio) => loading.update(10 + ratio * 80)));
      loading.update(90, "建立選單…");
    } catch (error) {
      await loading.done();
      setStatus(`無法讀取文字樣式：${describeModalError(error)}`);
      await app.showAlert(`無法讀取文字樣式：${describeModalError(error)}`);
      return;
    }
    if (!style) {
      await loading.done();
      setStatus(`${name} 沒有文字`);
      await app.showAlert(
        `${name} 不是文字，請在「圖層」選擇文字圖層（例如 $Body、$TEXT1）。`,
      );
      return;
    }
    const psdStyle = { ...style };
    // 獨立樣板：顯示它自己的樣式（沒有就從 PSD 的開始改）
    const variant = verticalVariant();
    const own = textOverrideOf(variant, name, false);
    if (own && own.style) {
      style = { ...style, ...own.style };
    }

    // 字型清單：目前字型找不到時（缺字型）放在第一項，代表維持不變
    if (!textStyle.sortedFamilies) {
      textStyle.sortedFamilies = [
        ...new Set(textStyle.fonts.map((font) => font.family)),
      ].sort((a, b) => a.localeCompare(b));
    }
    const families = textStyle.sortedFamilies;
    const current =
      textStyle.fonts.find((font) => font.postScriptName === style.font) ||
      null;
    textStyle.missing = current ? "" : style.font;
    textStyle.families = textStyle.missing
      ? [`（目前字型）${style.font || "未知"}`, ...families]
      : families;
    // 字型很多時重建選單很慢：清單沒變就沿用
    const familiesKey = textStyle.missing
      ? `missing:${textStyle.missing}`
      : "all";
    if (textStyle.familiesKey !== familiesKey) {
      fillPicker(el("text-font-family"), textStyle.families);
      textStyle.familiesKey = familiesKey;
    }
    const familyIndex = current
      ? textStyle.families.indexOf(current.family)
      : 0;
    setPickerIndex(el("text-font-family"), Math.max(familyIndex, 0));
    textStyle.pickedFamily = current ? current.family : "";
    fillFontStyles(textStyle.pickedFamily, current ? current.style : "");
    el("text-font-size").value = style.size > 0 ? String(style.size) : "";
    el("text-color").value = style.color;
    textStyle.align = style.align;
    renderAlignButtons();
    updateColorSwatch();
    loading.update(100);
    await loading.done();
    setStatus(`編輯 ${name} 的文字樣式`);

    if (!(await showDialog(el("text-style-dialog"), `文字樣式：${name}`))) {
      setStatus("");
      return;
    }
    const size = parseFloat(el("text-font-size").value);
    const color = parseColor(el("text-color").value);
    if (!(size > 0)) {
      await app.showAlert("請輸入大於 0 的文字大小（pt）。");
      return;
    }
    if (!color) {
      await app.showAlert(
        "看不懂這個顏色，例如 #000000、#000、rgb(0, 0, 0)、rgba(0, 0, 0, 1)、hsl(0, 0%, 0%)。",
      );
      return;
    }
    const familyIndex2 = el("text-font-family").selectedIndex;
    const styleName = pickedFontStyle();
    const family = textStyle.families[familyIndex2];
    const picked = textStyle.fonts.find(
      (font) => font.family === family && font.style === styleName,
    );
    const next = {
      font: picked ? picked.postScriptName : "",
      size,
      color: color.hex,
      align: textStyle.align,
    };
    if (variant) {
      // 獨立樣板：樣式存在這個樣板，不改 PSD
      const override = textOverrideOf(variant, name, true);
      override.style = {
        ...(override.style || {}),
        ...next,
        font: next.font || (override.style && override.style.font) || "",
      };
      if (!override.style.font) {
        delete override.style.font;
      }
      renderPreview();
      await saveOverride(
        `已更新「${variantLabel(variant)}」自己的 ${name} 文字樣式`,
      );
      return;
    }
    // 共用樣板要改 PSD：還沒有自己樣式的獨立樣板先記下改之前的樣式
    const frozen = freezeIndependent(name, "style", psdStyle);
    setStatus(`更新 ${name} 的文字樣式並存檔中…`);
    try {
      await whilePhotoshopBusy(() =>
        writeTextStyle(master, name, mode.required(), layerNames(), next),
      );
    } catch (error) {
      setStatus(`更新文字樣式失敗：${describeModalError(error)}`);
      await app.showAlert(`更新文字樣式失敗：${describeModalError(error)}`);
      return;
    }
    if (frozen) {
      await persist(`獨立樣板保留原本的 ${name} 文字樣式`);
    }
    if (state.master && state.master.id === master.id) {
      await refreshPreview(true);
    }
    setStatus(`已更新 ${name} 的文字樣式並存檔`);
    await showToast("已更新文字樣式");
  }

  // ----- 移除圖層（選到的圖層右上角的 ×）：只在目前的樣板隱藏，PSD 和其他樣板都不動 -----

  // PSD 裡有的 $ 圖層都可以移除（背景 $BG 除外）
  function isDeletableLayer(name) {
    return name !== "$BG" && (state.extraNames || []).includes(name);
  }

  async function deleteTextBlock() {
    const name = state.elementName;
    const variant = currentVariant();
    if (!variant || !isDeletableLayer(name)) {
      return;
    }
    el("delete-text-message").textContent =
      `確認要在「${variantLabel(variant)}」移除圖層「${name}」嗎？（只影響這個樣板，其他樣板不變；之後可在「顯示」那欄的「已隱藏」加回來）`;
    if (!(await showDialog(el("delete-text-dialog"), "移除圖層"))) {
      return;
    }
    if (hiddenCheck) {
      hiddenCheck.checked = true;
    }
    commitFields();
    leaveHiddenElement();
    loadFields();
    renderPreview();
    const message = `已在「${variantLabel(variant)}」移除圖層 ${name}`;
    if (currentTemplate() && !isDraftSelected()) {
      await persist(message, "已移除圖層");
    } else {
      setStatus(message);
      await showToast("已移除圖層");
    }
  }

  // ----- 新增文字 -----

  async function addText() {
    if (!(await ensureMasterOpen(true))) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    commitFields();
    const master = state.master;
    setStatus("新增文字中…");
    let name;
    try {
      name = await whilePhotoshopBusy(() =>
        addTextLayerToMaster(
          master,
          mode.required(),
          layerNames(),
          DEFAULT_NEW_TEXT,
        ),
      );
    } catch (error) {
      setStatus(`新增文字失敗：${describeModalError(error)}`);
      await app.showAlert(`新增文字失敗：${describeModalError(error)}`);
      return;
    }
    if (!state.master || state.master.id !== master.id) {
      return;
    }
    refreshExtraNames();
    state.elementName = name;
    renderAll();
    // 新的文字只在目前的樣板顯示（其他樣板補上的設定是隱藏的）
    const variant = currentVariant();
    if (variant && variant.elements[name]) {
      delete variant.elements[name].hidden;
      loadFields();
    }
    await refreshPreview(true);
    const message = `已新增 ${name}（雙擊預覽上的文字可修改）`;
    if (currentTemplate() && !isDraftSelected()) {
      await persist(message, "已新增文字");
    } else {
      setStatus(message);
      await showToast("已新增文字");
    }
  }

  // ----- 複製圖層：PSD 裡多一個一模一樣的圖層，只在目前的樣板顯示 -----

  async function duplicateLayer() {
    const name = state.elementName;
    if (!name || !(await ensureMasterOpen(true))) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    if (name === "$BG") {
      await app.showAlert("背景 $BG 不能複製。");
      return;
    }
    commitFields();
    const master = state.master;
    const current = currentVariant();
    setStatus(`複製 ${name} 中…`);
    let newName;
    try {
      newName = await whilePhotoshopBusy(() =>
        duplicateLayerInMaster(master, name, mode.required(), layerNames()),
      );
    } catch (error) {
      setStatus(`複製圖層失敗：${describeModalError(error)}`);
      await app.showAlert(`複製圖層失敗：${describeModalError(error)}`);
      return;
    }
    // 每個樣板：新圖層用原圖層在該樣板的位置；只有目前的樣板顯示，其他樣板先隱藏
    const path = readDocumentPath(master);
    const owners = templates().filter(
      (template) =>
        template === currentTemplate() ||
        (template.source && path && template.source.path === path),
    );
    if (state.draft && !owners.includes(state.draft)) {
      owners.push(state.draft);
    }
    owners.forEach((template) => {
      (template.values ? template.values.variants : []).forEach((variant) => {
        const spec = variant.elements[name]
          ? deepClone(variant.elements[name])
          : null;
        if (spec) {
          if (variant === current) {
            delete spec.hidden;
          } else {
            spec.hidden = true;
          }
          variant.elements[newName] = spec;
        }
        if (variant.textOverrides && variant.textOverrides[name]) {
          variant.textOverrides[newName] = deepClone(
            variant.textOverrides[name],
          );
        }
        if (Array.isArray(variant.order) && variant.order.includes(name)) {
          variant.order.splice(variant.order.indexOf(name) + 1, 0, newName);
        }
      });
    });
    if (!state.master || state.master.id !== master.id) {
      return;
    }
    refreshExtraNames();
    state.elementName = newName;
    renderAll();
    await refreshPreview(true);
    const message = `已複製 ${name} → ${newName}（其他樣板預設隱藏，可在「顯示」取消）`;
    if (currentTemplate() && !isDraftSelected()) {
      await persist(message, "已複製圖層");
    } else {
      setStatus(message);
      await showToast("已複製圖層");
    }
  }

  // ----- 左右對調：以畫面中線為準，目前樣板的圖層左右鏡射（圖片本身不翻轉） -----

  async function mirrorLayout() {
    const variant = currentVariant();
    if (!variant) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    commitFields();
    Object.keys(variant.elements).forEach((name) => {
      const spec = variant.elements[name];
      if (
        !spec ||
        !Number.isFinite(spec.leftPercent) ||
        !Number.isFinite(spec.widthPercent)
      ) {
        return;
      }
      // 框的左右對調：新的靠左% ＝ 100 − 靠左% − 寬度%
      spec.leftPercent = roundTo(100 - spec.leftPercent - spec.widthPercent, 2);
    });
    loadFields();
    renderPreview();
    const message = `已將「${variantLabel(variant)}」的圖層左右對調`;
    if (currentTemplate() && !isDraftSelected()) {
      await persist(message, "已左右對調");
    } else {
      setStatus(message);
      await showToast("已左右對調");
    }
  }

  // ----- 模板（template）-----

  function selectTemplate(index) {
    commitFields();
    state.templateIndex = index;
    state.variantIndex = 0;
    if (applyExtras) {
      applyExtras.resetOutputs();
      applyExtras.load();
    }
    clampSelection();
    // 不在下拉自己的 change 事件裡重畫它（UXP 會讓下拉卡住點不了）
    renderVariantPicker();
    loadFields();
    renderLiveNote();
    loadTemplateSource(currentTemplate());
    notifyLayoutChanged();
  }

  /**
   * 每個模板記得自己的 PSD：選模板時預覽改用該模板的來源 PSD。
   * 已在 Photoshop 開啟就直接用（不切換 Photoshop 文件）；沒開就依記錄的路徑開啟，
   * 開不了（沒有權限或檔案已移動）時清空預覽並提示重新「上傳.psd」。
   * 沒有來源的模板（內建「預設」）沿用目前的預覽 PSD。
   */
  async function loadTemplateSource(template) {
    const request = (state.sourceRequest = (state.sourceRequest || 0) + 1);
    if (!isApply) {
      renderRealMaterialLabel();
      // 上一個尺寸的擷取結果，不能拿來當這個尺寸的代替圖
      state.fallbackCache = null;
      state.realCacheRaw = null;
    }
    if (template && template === state.draft) {
      const doc = findOpenDocumentById(state.draft.draftFor);
      if (doc) {
        state.master = doc;
      }
      refreshPreview(false);
      return;
    }
    if (!isApply && template && !template.source && !template.builtin) {
      // 沒有樣板 PSD 的模板（例如「新增模板(json)」匯入的）：有真實素材就直接預覽真圖
      if (template.values.variants.length && usingRealMaterial()) {
        state.master = null;
        refreshPreview(false);
        return;
      }
      if (template.values.variants.length) {
        setStatus("這個模板沒有樣板 PSD，請按「上傳kv.psd」預覽與產出。");
        // 之前匯入、還沒設樣板 PSD 的模板：這次開面板第一次選到時問一次
        state.offeredMaster = state.offeredMaster || new WeakSet();
        if (!state.offeredMaster.has(template)) {
          // 其他也還沒有樣板 PSD 的模板一起問（例如一次匯入好幾個），選一次套用到全部
          const missing = templates().filter(
            (item) =>
              item === template ||
              (!item.source &&
                !item.builtin &&
                item.values.variants.length &&
                !state.offeredMaster.has(item)),
          );
          missing.forEach((item) => state.offeredMaster.add(item));
          setTimeout(() => {
            if (currentTemplate() === template && !template.source) {
              offerImportMaster(missing);
            }
          }, 0);
        }
      }
      // 還沒上傳樣板的空模板：沒有母版，預覽清空
      state.master = null;
      state.previewCache = null;
      renderPreview();
      return;
    }
    if (!template || !template.source) {
      refreshPreview(false);
      return;
    }
    const opened = findOpenDocumentForTemplate(template);
    if (opened) {
      useTemplateMaster(opened, template);
      return;
    }
    if (!isApply && masterSnapshots.has(templateCopyKey(template.source))) {
      // 之前開過、已記住預覽：不用再開 PSD
      state.master = null;
      refreshPreview(false);
      scheduleParkMaster();
      return;
    }
    state.master = null;
    state.previewCache = null;
    renderPreview();
    const fileName = template.source.fileName || "PSD";
    setStatus(`開啟 ${fileName} 中…`);
    const file = await resolveTemplateSourceFile(template.source);
    if (request !== state.sourceRequest) {
      return; // 期間又選了別的模板
    }
    if (!file) {
      if (!isApply && usingRealMaterial()) {
        refreshPreview(false); // 樣板 PSD 不在，但素材還在
        return;
      }
      setStatus(
        `找不到 ${fileName}：請把它放到存取資料夾${moduleStore.folder ? `（${moduleStore.folder.nativePath}）` : ""}，或按「上傳.psd」重新選擇。`,
      );
      return;
    }
    try {
      const doc = await openTemplateWorkingCopy(file, template);
      if (!isApply) {
        autoCloseCopyIds.add(doc.id);
      }
      if (request === state.sourceRequest) {
        useTemplateMaster(doc, template);
      } else {
        scheduleParkMaster(); // 期間又選了別的模板：這份用不到，關掉
      }
    } catch (error) {
      if (request === state.sourceRequest) {
        setStatus(`無法開啟 ${fileName}：${error.message || error}`);
      }
    }
  }

  async function useTemplateMaster(doc, template) {
    const problem = mode.masterProblem(doc);
    if (problem) {
      state.master = null;
      state.previewCache = null;
      renderPreview();
      setStatus(`${template.source.fileName}：${problem}`);
      return;
    }
    if (!state.master || state.master.id !== doc.id) {
      state.previewCache = null;
    }
    state.master = doc;
    await mode.onMaster(doc);
    if (applyExtras) {
      applyExtras.load();
    }
    refreshPreview(false);
  }

  async function uploadPsd() {
    // 已帶入 PSD、模板名稱也填好但還沒按「新增」才提醒；其餘直接開啟選擇檔案
    const pendingDraft =
      isDraftSelected() &&
      templateNameInput.value.trim() &&
      isDocumentOpen(state.master) &&
      state.draft.draftFor === state.master.id;
    if (pendingDraft) {
      await app.showAlert("請點選新增模板");
      return;
    }
    let file;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["psd", "psb"] });
    } catch (error) {
      await app.showAlert(`無法選擇檔案：${error.message || error}`);
      return;
    }
    if (!file) {
      return;
    }
    try {
      // 記住這份 PSD 的授權，之後選它的模板時可以直接重新開啟
      rememberSrcFolder(
        file.nativePath,
        await localFileSystem.createPersistentToken(file),
      );
    } catch (_error) {
      // 記不住就等下次再上傳
    }

    try {
      state.sourceRequest = (state.sourceRequest || 0) + 1;
      const doc = await openPsdAsMaster(file);
      const problem = mode.masterProblem(doc);
      if (problem) {
        throw new Error(problem);
      }
      state.master = doc;
      await mode.onMaster(doc);
      const existing = findTemplateIndexIn(templates(), doc);
      if (existing >= 0) {
        templateNameInput.value = "";
        templateNameInput.classList.remove("is-suggested");
        state.draft = null;
        state.templateIndex = existing;
        state.variantIndex = 0;
        renderAll();
        setStatus(`${doc.name} 已有模板「${templates()[existing].name}」。`);
      } else {
        suggestTemplate(doc);
      }
      templateNameInput.classList.remove("is-invalid");
      showNameError(templateNameInput, "template-name-error", "");
      await refreshPreview(false);
    } catch (error) {
      await app.showAlert(error.message || String(error));
    }
  }

  // 名稱輸入框下方的紅字提醒；text 空字串＝清掉
  function showNameError(input, role, text) {
    input.classList.toggle("is-invalid", Boolean(text));
    if (el(role)) {
      el(role).textContent = text;
    }
  }

  function isTemplateNameTaken(name) {
    return templates().some((template) => template.name === name);
  }

  function isVariantNameTaken(name) {
    const template = currentTemplate();
    return (
      Boolean(template) &&
      template.values.variants.some((variant) =>
        isSameVariantName(variant.outputDocument || "", name),
      )
    );
  }

  // 「新增模板(json)」：選 .json，把裡面的模板接在模板清單最後面並存進 module.json
  async function importTemplateJson() {
    let file;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["json"] });
    } catch (_error) {
      file = null;
    }
    if (!file) {
      return;
    }
    let data;
    try {
      data = JSON.parse(stripJsonComments(await file.read()));
    } catch (error) {
      await app.showAlert(
        `無法讀取 ${file.name}：JSON 格式有誤（${error.message || error}）`,
      );
      return;
    }
    await importTemplatesFromData(data, file.name);
  }

  // 「新增模板(json)」的匯入本體：data 是已經 parse 好的 JSON（檔案或 AI 回傳都走這裡）
  // 回傳新增了幾個模板（0＝沒新增）
  // options.masterFile：已經知道要用哪份 PSD（例如 AI 匯入時「圖層製作」上傳的那份）→ 不跳「樣板 PSD」詢問，
  // 直接產生色塊樣板並把這份 PSD 當真實素材（同選「上傳 PSD」）
  async function importTemplatesFromData(data, sourceLabel, options = {}) {
    const label = sourceLabel || "JSON";
    let imported = templatesFromImportedJson(data);
    if (!imported.length) {
      await app.showAlert(
        `${label} 裡沒有可新增的模板。\n需要 { "name": …, "values": { "width", "height", "variants": [ { "outputDocument", "elements" } ] } }`,
      );
      return 0;
    }
    // 已有同名模板的一律略過（不自動改名加「(2)」），
    // 避免選到整份 module.json 或重複匯入同一個檔時，整批模板又被複製一次
    const skipped = imported.filter((template) =>
      isTemplateNameTaken(template.name),
    );
    imported = imported.filter(
      (template) => !isTemplateNameTaken(template.name),
    );
    if (!imported.length) {
      const list = skipped.map((template) => `「${template.name}」`).join("、");
      await app.showAlert(
        `沒有新增任何模板：${list} 已經在模板清單裡了。\n` +
          `要更新同名模板，請先在「編輯」刪掉舊的再匯入；` +
          `若選到的是整份 module.json，請改選只放要新增模板的 .json。`,
      );
      return 0;
    }
    commitFields();
    state.draft = null;
    for (const template of imported) {
      templates().push(template);
    }
    state.templateIndex = templates().length - 1;
    state.variantIndex = 0;
    state.master = null;
    state.previewCache = null;
    // Excel 比對時「需要Prompt新增模板」的尺寸：匯入的模板是這些尺寸的，「下載圖檔」清單預先勾起
    if (!isApply) {
      const picked = takePendingExcelSizes(imported);
      if (picked.length) {
        const next = readExportNames();
        picked.forEach((template) => next.add(template.name));
        writeExportNames(next);
      }
    }
    renderAll();
    // 匯入完會直接問樣板 PSD，選到時不用再問一次
    state.offeredMaster = state.offeredMaster || new WeakSet();
    imported.forEach((template) => state.offeredMaster.add(template));
    loadTemplateSource(currentTemplate());
    const names = imported.map((template) => `「${template.name}」`).join("、");
    const note = skipped.length
      ? `（已有同名模板、略過 ${skipped.length} 個：${skipped.map((template) => `「${template.name}」`).join("、")}）`
      : "";
    await persist(
      `已新增模板 ${names}${note}。這個模板沒有樣板 PSD，請按「上傳kv.psd」預覽與產出`,
      `成功新增 ${imported.length} 個模板`,
    );
    // 一次匯入好幾個模板：問一次，選的方式套用到全部（不然只有最後一個有樣板 PSD，其他預覽都空白）
    if (options.masterFile && !isApply) {
      try {
        await attachPickedMaster(imported, options.masterFile);
      } catch (error) {
        await app.showAlert(`設定樣板 PSD 失敗：${describeModalError(error)}`);
      }
    } else {
      await offerImportMaster(imported);
    }
    return imported.length;
  }
  // 給 claude.js（AI工具）把 AI 回傳的 JSON 直接匯入 Resize 面板
  if (!isApply) {
    window.importResizeModuleJson = importTemplatesFromData;
  }

  // 匯入的模板沒有樣板 PSD：問要選現有 PSD 當母版、自動產生色塊示意 PSD，或略過
  // list：這次匯入的模板（一個或多個），選的方式套用到全部
  async function offerImportMaster(list) {
    const needs = (template) =>
      template &&
      !template.source &&
      !template.builtin &&
      templates().includes(template);
    if (isApply || !(Array.isArray(list) ? list : [list]).some(needs)) {
      return;
    }
    const dialog = document.getElementById("import-master-dialog");
    if (!dialog) {
      return;
    }
    // 別的跳窗（例如「編輯模板」）還開著時先等它關掉：兩個跳窗同時開會卡住，按鈕都沒反應
    await whenDialogsClosed();
    // 等待期間已設定樣板或模板被刪掉的不算
    const pending = (Array.isArray(list) ? list : [list]).filter(needs);
    if (!pending.length) {
      return;
    }
    // 說明分段放（每段一個 <p>，自動換行）；模板多時一個一行
    const box = document.getElementById("import-master-text");
    box.innerHTML = "";
    const para = (text) => {
      const p = document.createElement("p");
      p.textContent = text;
      box.appendChild(p);
      return p;
    };
    if (pending.length === 1) {
      para(`「${pending[0].name}」沒有樣板 PSD，預覽會是空白的。`);
    } else {
      para(
        `這次匯入的 ${pending.length} 個模板沒有樣板 PSD，預覽會是空白的。下面的選擇會套用到全部：`,
      );
      pending.forEach(
        (t) => (para(`・${t.name}`).style.margin = "0 0 2px 12px"),
      );
    }
    para(
      "「上傳 PSD」：依 JSON 自動產生色塊樣板，並把你選的 PSD 當成真實素材（可隨時「取消真實素材」回到色塊樣板）。",
    ).style.marginTop = "8px";
    para("「套用假圖」：只產生色塊樣板（存在 module.json 同一個資料夾）。");
    openDialogCount += 1;
    let result;
    try {
      result = await (dialog.uxpShowModal
        ? dialog.uxpShowModal({
            title: "樣板 PSD",
            resize: "none",
            size: { width: 600, height: 400 },
          })
        : dialog.showModal());
    } finally {
      releaseDialog();
    }
    try {
      if (result === "pick") {
        await attachPickedMaster(pending);
      } else if (result === "build") {
        await attachBuiltMasters(pending);
      }
    } catch (error) {
      await app.showAlert(`設定樣板 PSD 失敗：${describeModalError(error)}`);
    }
  }

  // 幫好幾個模板各產生一份色塊樣板 PSD；目前選的模板最後做、留著當母版，其他的存好就關掉
  // 回傳成功的數量
  async function attachBuiltMasters(list) {
    const current = currentTemplate();
    const ordered = list
      .filter((template) => template !== current)
      .concat(list.includes(current) ? [current] : []);
    let folder = moduleStore.folder;
    if (!folder) {
      folder = await localFileSystem.getFolder();
      if (!folder) {
        return 0;
      }
    }
    const failed = [];
    let done = 0;
    for (let i = 0; i < ordered.length; i++) {
      const template = ordered[i];
      if (template.source || !templates().includes(template)) {
        continue;
      }
      setStatus(`套用假圖中…（${i + 1}／${ordered.length}）${template.name}`);
      try {
        await attachBuiltMaster(template, { folder, quiet: true });
        done += 1;
      } catch (error) {
        failed.push(`「${template.name}」：${describeModalError(error)}`);
      }
    }
    if (done) {
      await persist(
        `已幫 ${done} 個模板產生樣板 PSD${failed.length ? `，${failed.length} 個失敗` : ""}`,
        "已設定樣板 PSD",
      );
    }
    if (failed.length) {
      await app.showAlert(
        `以下模板的樣板 PSD 沒產生成功：\n${failed.join("\n")}`,
      );
    }
    return done;
  }

  async function bindTemplateMaster(template, doc, path, quiet = false) {
    const problem = mode.masterProblem(doc);
    if (problem) {
      throw new Error(problem);
    }
    template.source = { fileName: doc.name, path: toStoredSourcePath(path) };
    // PSD 裡有、但 JSON 沒寫到的 $ 圖層（例如借來的 PSD 多了 $Headline、$discount）：每個樣板都先隱藏
    const psdNames = dollarLayerNames(doc).filter((name) => name !== "$BG");
    template.values.variants.forEach((variant) => {
      psdNames.forEach((name) => {
        if (
          !Object.keys(variant.elements).some((key) => sameLayerName(key, name))
        ) {
          variant.elements[name] = {
            leftPercent: 0,
            topPercent: 0,
            widthPercent: 10,
            hidden: true,
          };
        }
      });
    });
    state.master = null;
    state.previewCache = null;
    refreshExtraNames();
    if (template === currentTemplate()) {
      await useTemplateMaster(doc, template);
    } else {
      // 不是目前選的模板：PSD 已存檔，先關掉，選到這個模板時會自動再開
      try {
        await runModal(() => closeDocumentQuietly(doc), "關閉樣板 PSD");
      } catch (_error) {
        // 關不掉就留著
      }
    }
    if (!quiet) {
      await persist(
        `「${template.name}」的樣板 PSD：${doc.name}`,
        "已設定樣板 PSD",
      );
    }
  }

  // options.folder：存放位置（沒給就用存取資料夾）；options.quiet：先不存 module.json（批次時最後一起存）
  async function attachBuiltMaster(template, options = {}) {
    let folder = options.folder || moduleStore.folder;
    if (!folder) {
      folder = await localFileSystem.getFolder();
      if (!folder) {
        return;
      }
    }
    const safe =
      String(template.name)
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim() || "module";
    const file = await folder.createFile(`${safe}.psd`, { overwrite: true });
    try {
      rememberSrcFolder(
        file.nativePath,
        await localFileSystem.createPersistentToken(file),
      );
    } catch (_error) {
      // 記不住授權就等下次再選
    }
    setStatus("套用假圖中…");
    const doc = await whilePhotoshopBusy(() =>
      buildMasterPsdFromJson(template, file),
    );
    await bindTemplateMaster(
      template,
      doc,
      file.nativePath,
      Boolean(options.quiet),
    );
  }

  // 「上傳 PSD」：模板的樣板一律是依 JSON 產生的色塊 PSD；選的 PSD 當成真實素材（有「取消真實素材」，
  // 取消後回到色塊樣板），跟按「上傳真實素材」一樣
  // picked：已經知道的 PSD 檔（沒給就跳選檔視窗）
  async function attachPickedMaster(list, picked) {
    const file =
      picked ||
      (await localFileSystem.getFileForOpening({
        types: ["psd", "psb"],
      }));
    if (!file) {
      return;
    }
    const done = await attachBuiltMasters(list);
    if (!done || !currentTemplate() || !currentTemplate().source) {
      return; // 色塊樣板沒產生（例如沒選資料夾）
    }
    await uploadRealMaterial(file);
  }

  async function addTemplate() {
    const name = templateNameInput.value.trim();
    if (!name) {
      showNameError(templateNameInput, "template-name-error", "請輸入模板名稱");
      return;
    }
    if (isTemplateNameTaken(name)) {
      showNameError(templateNameInput, "template-name-error", "此命名已被使用");
      return;
    }
    if (!isApply) {
      // Resize：模板先建成空的，之後用「上傳」加樣板（第一個上傳的 PSD 當母版）
      commitFields();
      state.draft = null;
      templates().push({
        name,
        values: {
          width: BUILTIN_RESIZE_VALUES.width,
          height: BUILTIN_RESIZE_VALUES.height,
          variants: [],
        },
      });
      state.templateIndex = templates().length - 1;
      state.variantIndex = 0;
      state.master = null;
      state.previewCache = null;
      templateNameInput.value = "";
      templateNameInput.classList.remove("is-invalid", "is-suggested");
      showNameError(templateNameInput, "template-name-error", "");
      renderAll();
      await persist(
        `已新增模板「${name}」，請按「上傳」加入樣板`,
        "成功新增模板",
      );
      return;
    }
    if (!isDocumentOpen(state.master)) {
      setStatus("請先按「上傳.psd」選擇母版。");
      return;
    }

    commitFields();
    // 有這份 PSD 的草稿就照畫面上的草稿存；否則用內建樣板、寬度依基準換算
    const draft =
      state.draft && state.draft.draftFor === state.master.id
        ? state.draft
        : null;
    const values = draft ? draft.values : mode.initialValues(state.master);
    const variantIndex = draft && isDraftSelected() ? state.variantIndex : 0;
    state.draft = null;
    templates().push({
      name,
      source: {
        fileName: state.master.name,
        path: readDocumentPath(state.master),
      },
      values,
      ...(isApply
        ? {
            layers: draft ? draft.layers : [],
            srcPath: draft ? draft.srcPath : "",
          }
        : {}),
    });
    state.templateIndex = templates().length - 1;
    state.variantIndex = variantIndex;
    templateNameInput.value = "";
    templateNameInput.classList.remove("is-invalid", "is-suggested");
    showNameError(templateNameInput, "template-name-error", "");

    renderAll();
    await persist(`已新增模板「${name}」`, "成功新增模板");
  }

  // ----- 版型（variant / outputDocument）-----

  async function addVariant() {
    const template = currentTemplate();
    if (!template) {
      setStatus("請先選擇或新增模板。");
      return;
    }
    if (!isApply) {
      await ensureMasterOpen(false); // 新版型的位置照 PSD 原稿量
    }
    const name = variantNameInput.value.trim();
    if (!name) {
      variantNameInput.classList.add("is-invalid");
      setStatus("請輸入版型名稱。");
      return;
    }
    const variants = template.values.variants;
    if (isVariantNameTaken(name)) {
      showNameError(variantNameInput, "variant-name-error", "此命名已被使用");
      return;
    }

    commitFields();
    // 有未命名的草稿（剛新增模板時的第 0 筆）就直接替它命名，保留使用者拖拉過的位置
    const draft = variants.find((variant) => !variant.outputDocument);
    const baseIndex = variantBasePicker ? variantBasePicker.selectedIndex : -1;
    const base = variantBasePicker ? variants[baseIndex] : null;
    if (variantBasePicker && !base) {
      await app.showAlert("請先按「上傳」加入樣板，再選一個母體樣板。");
      return;
    }
    if (base) {
      // 以選的母體樣板複製一份（位置、大小、版面尺寸、層級、文字都一樣），再從這裡開始改
      const copy = deepClone(base);
      copy.outputDocument = name;
      variants.push(copy);
      state.variantIndex = variants.length - 1;
    } else if (draft) {
      draft.outputDocument = name;
      state.variantIndex = variants.indexOf(draft);
    } else {
      // 新樣板＝PSD 原稿的位置、大小與畫布尺寸，再從這裡開始改
      variants.push({
        ...originalLayoutFor(template, variants[state.variantIndex]),
        outputDocument: name,
      });
      state.variantIndex = variants.length - 1;
    }
    ensureVariantElements(template);
    variantNameInput.value = "";
    showNameError(variantNameInput, "variant-name-error", "");

    renderVariantPicker();
    loadFields();
    renderPreview();
    await persist(`已新增樣板「${name}」`, "成功新增樣板");
  }

  function documentForTemplate(template) {
    return template === state.draft
      ? state.master
      : findOpenDocumentForTemplate(template);
  }

  // PSD 原稿的版面（畫布＝PSD 尺寸）；PSD 沒開時複製目前選的樣板
  function originalLayoutFor(template, fallback) {
    const doc = documentForTemplate(template);
    if (isDocumentOpen(doc)) {
      try {
        const original = originalVariantFor(doc);
        return {
          width: original.width,
          height: original.height,
          elements: original.elements,
        };
      } catch (_error) {
        // 量不到就改用目前的樣板
      }
    }
    const copy = fallback
      ? deepClone(fallback)
      : { elements: deepClone(DEFAULT_VARIANT_ELEMENTS) };
    delete copy.outputDocument;
    delete copy.independent;
    delete copy.textOverrides;
    return copy;
  }

  function defaultElementsFor(template, variant) {
    if (isApply) {
      const doc = isDocumentOpen(state.master) ? state.master : null;
      if (doc) {
        try {
          return mode.initialValues(doc).variants[0].elements;
        } catch (_error) {
          // 量不到就沿用目前的數值
        }
      }
      return deepClone(variant.elements);
    }
    // 「原稿」還原成 PSD 目前的位置與大小
    if (
      isSameVariantName(variant.outputDocument || "", ORIGINAL_VARIANT_NAME)
    ) {
      const doc =
        template === state.draft
          ? state.master
          : findOpenDocumentForTemplate(template);
      if (isDocumentOpen(doc)) {
        try {
          return originalVariantFor(doc).elements;
        } catch (_error) {
          // 量不到就沿用目前的數值
        }
      }
      return deepClone(variant.elements);
    }
    // 與內建樣板同名就還原成內建數值（寬度依基準換算成這份 PSD 的比例），其餘還原成置中預設值
    const match = BUILTIN_RESIZE_VALUES.variants.find((item) =>
      isSameVariantName(item.outputDocument, variant.outputDocument || ""),
    );
    if (!match) {
      // 自己新增的樣板：還原成 PSD 原稿的位置與大小
      return originalLayoutFor(template, variant).elements;
    }
    const elements = deepClone(match.elements);
    delete elements.$BG;
    const doc =
      template === state.draft
        ? state.master
        : findOpenDocumentForTemplate(template);
    return template.builtin
      ? elements
      : scaleElementsForDocument(elements, doc);
  }

  async function resetVariant() {
    const template = currentTemplate();
    const variant = currentVariant();
    if (!template || !variant) {
      return;
    }
    const saved = variant.savedDefault;
    el("reset-dialog-text").textContent = saved
      ? `確認要將「${variantLabel(variant)}」還原成你儲存的預設值嗎？`
      : `確認要將「${variantLabel(variant)}」還原預設值嗎？`;
    if (!(await showDialog(el("reset-dialog"), "還原預設值"))) {
      return;
    }
    if (!isApply) {
      await ensureMasterOpen(false); // 還原值要量 PSD 原稿
    }
    if (saved) {
      // 有按過「儲存預設值」：回到那時存的數值
      const copy = deepClone(saved);
      variant.elements = copy.elements;
      if (copy.order) {
        variant.order = copy.order;
      } else {
        delete variant.order;
      }
      if (copy.width > 0 && copy.height > 0) {
        variant.width = copy.width;
        variant.height = copy.height;
      }
      resizeStage();
      loadFields();
      renderPreview();
      await persist(`已將「${variantLabel(variant)}」還原為儲存的預設值。`);
      return;
    }
    // $BG 不在預設值內，還原後回到自動 cover
    variant.elements = defaultElementsFor(template, variant);
    delete variant.order;
    // 自己新增、還沒設過畫布尺寸的樣板：畫布也改成 PSD 原稿的尺寸
    const builtin = BUILTIN_RESIZE_VALUES.variants.some((item) =>
      isSameVariantName(item.outputDocument, variant.outputDocument || ""),
    );
    if (!builtin && !(variant.width > 0 && variant.height > 0)) {
      const layout = originalLayoutFor(template, variant);
      if (layout.width > 0 && layout.height > 0) {
        variant.width = layout.width;
        variant.height = layout.height;
        resizeStage();
      }
    }
    loadFields();
    renderPreview();
    await persist(`已將「${variantLabel(variant)}」還原為預設值。`);
  }

  const variantManager = createListManager(
    {
      prefix: "variant-manager",
      title: "編輯 Resize 樣板",
      itemLabel: "樣板",
      emptyLabel: "（未命名版型）",
      listItems: () =>
        currentTemplate() ? currentTemplate().values.variants : [],
      getName: (variant) => variant.outputDocument,
      setName: (variant, name) => {
        variant.outputDocument = name;
      },
      isSameName: isSameVariantName,
      remove: (variant) => {
        const variants = currentTemplate().values.variants;
        const index = variants.indexOf(variant);
        if (index < 0) {
          return;
        }
        variants.splice(index, 1);
        if (
          state.variantIndex > index ||
          state.variantIndex >= variants.length
        ) {
          state.variantIndex = Math.max(state.variantIndex - 1, 0);
        }
      },
      afterChange: () => {
        clampSelection();
        renderVariantPicker();
        loadFields();
        renderPreview();
      },
      deletedMessage: (variant) => `已刪除樣板「${variantLabel(variant)}」`,
      // 照視窗裡的順序重排，目前選的樣板維持選取
      reorder: (items) => {
        const variants = currentTemplate().values.variants;
        const selected = variants[state.variantIndex];
        variants.splice(0, variants.length, ...items);
        state.variantIndex = Math.max(variants.indexOf(selected), 0);
      },
    },
    { el, beforeOpen: commitFields, persist },
  );

  // ----- 上傳 PSD 新增 Resize 樣板：檔名（去掉 .psd）＝樣板名稱，位置、大小、畫布照那份 PSD -----

  async function uploadVariants() {
    const template = currentTemplate();
    if (!template) {
      await app.showAlert("請先選擇或新增模板。");
      return;
    }
    let files;
    try {
      files = await localFileSystem.getFileForOpening({
        allowMultiple: true,
        types: ["psd", "psb"],
      });
    } catch (error) {
      await app.showAlert(`無法選擇檔案：${error.message || error}`);
      return;
    }
    files = (Array.isArray(files) ? files : [files]).filter(Boolean);
    if (!files.length) {
      return;
    }
    commitFields();
    const variants = template.values.variants;
    let master = template.source
      ? (template === currentTemplate() && (await ensureMasterOpen(true))) ||
        findOpenDocumentForTemplate(template)
      : null;
    if (master && workingCopyIds.has(master.id)) {
      pinnedCopyIds.add(master.id); // 會複製圖層進來，不自動關
    }
    if (template.source && !isDocumentOpen(master)) {
      await app.showAlert(
        `請先在面板選這個模板（會開啟母版 ${template.source.fileName || "PSD"} 的複本），再上傳樣板。`,
      );
      return;
    }
    if (master) {
      state.master = master;
      refreshExtraNames();
    }
    let newMaster = false;
    let base = null;
    const added = [];
    const updated = [];
    const failed = [];
    const copied = {}; // 複製進母版的圖層 → 樣板 PSD 裡的位置
    const warnings = [];
    const uploadedVariants = new Set();
    for (const file of files) {
      const name = String(file.name)
        .replace(/\.(psd|psb)$/i, "")
        .trim();
      try {
        if (!master) {
          // 空模板：第一個上傳的 PSD 當母版（預覽、產出都從它拿圖層）
          try {
            rememberSrcFolder(
              file.nativePath,
              await localFileSystem.createPersistentToken(file),
            );
          } catch (_error) {
            // 記不住授權就等下次再開
          }
          const doc = await openPsdAsMaster(file);
          const problem = mode.masterProblem(doc);
          if (problem) {
            throw new Error(problem);
          }
          template.source = {
            fileName: doc.name,
            path: toStoredSourcePath(readDocumentPath(doc)),
          };
          master = doc;
          state.master = doc;
          state.previewCache = null;
          await mode.onMaster(doc);
          refreshExtraNames();
          newMaster = true;
        }
        // 樣板 PSD 裡沒有、但模板母版有的圖層：在新樣板隱藏（位置先照母版）
        if (!base) {
          base = originalLayoutFor(template, currentVariant());
        }
        const layout = await whilePhotoshopBusy(() =>
          measurePsdLayout(file, master, [
            ...layerNames(),
            ...Object.keys(copied),
          ]),
        );
        if (newMaster && !variants.length) {
          template.values.width = layout.width;
          template.values.height = layout.height;
        }
        const elements = canonicalizeLayerKeys(layout.elements, template);
        if (layout.renamed.length) {
          warnings.push(
            `${name}：同名圖層自動編號 ${layout.renamed.join("、")}`,
          );
        }
        layout.copied.forEach((layerName) => {
          copied[layerName] = elements[layerName];
        });
        positionNames().forEach((layerName) => {
          if (!elements[layerName] && layerName !== "$BG") {
            elements[layerName] = {
              ...(base.elements && base.elements[layerName]
                ? deepClone(base.elements[layerName])
                : { leftPercent: 0, topPercent: 0, widthPercent: 10 }),
              hidden: true,
            };
          }
        });
        const existing = variants.find((variant) =>
          isSameVariantName(variant.outputDocument || "", name),
        );
        if (existing) {
          // 同名就更新版面，其他設定（獨立、文字…）保留
          existing.width = layout.width;
          existing.height = layout.height;
          existing.elements = elements;
          uploadedVariants.add(existing);
          updated.push(name);
        } else {
          const variant = {
            outputDocument: name,
            width: layout.width,
            height: layout.height,
            elements,
          };
          variants.push(variant);
          uploadedVariants.add(variant);
          added.push(name);
        }
      } catch (error) {
        failed.push(`${name}：${describeModalError(error)}`);
      }
    }
    if (state.master) {
      await activateDocument(state.master);
    }
    const copiedNames = Object.keys(copied);
    if (copiedNames.length) {
      // 新複製進母版的圖層：這次上傳以外的樣板一律隱藏（包含同一份 PSD 的其他模板）。
      // 上傳期間面板可能已先替舊樣板補上「顯示」的設定，所以已經有設定的也要改成隱藏
      const path = readDocumentPath(state.master);
      templates()
        .filter(
          (item) =>
            item === template ||
            (item.source && path && item.source.path === path),
        )
        .forEach((item) => {
          item.values.variants.forEach((variant) => {
            const uploaded = uploadedVariants.has(variant);
            copiedNames.forEach((layerName) => {
              const spec = variant.elements[layerName];
              if (!spec) {
                variant.elements[layerName] = {
                  ...deepClone(copied[layerName]),
                  hidden: true,
                };
              } else if (!uploaded) {
                spec.hidden = true;
              }
            });
          });
        });
      refreshExtraNames();
    }
    const last = added[added.length - 1] || updated[updated.length - 1];
    if (last) {
      state.variantIndex = variants.findIndex((variant) =>
        isSameVariantName(variant.outputDocument || "", last),
      );
      ensureVariantElements(template);
      renderVariantPicker();
      resizeStage();
      loadFields();
      renderPreview();
      const parts = [
        added.length ? `新增 ${added.join("、")}` : "",
        updated.length ? `更新 ${updated.join("、")}` : "",
      ].filter(Boolean);
      if (copiedNames.length) {
        parts.push(`母版新增圖層 ${copiedNames.join("、")}`);
      }
      if (copiedNames.length || newMaster) {
        await refreshPreview(copiedNames.length > 0); // 重新擷取母版，新圖層才有預覽圖
      }
      await persist(`已${parts.join("，")}`, "已上傳樣板");
    }
    if (failed.length) {
      await app.showAlert(`以下 PSD 無法讀取：\n${failed.join("\n")}`);
    }
    if (warnings.length) {
      await app.showAlert(warnings.join("\n"));
    }
  }

  const templateManager = createListManager(
    {
      prefix: "template-manager",
      title: "編輯模板",
      itemLabel: "模板",
      emptyLabel: "（未命名模板）",
      listItems: () => templates(),
      getName: (template) => template.name,
      setName: (template, name) => {
        template.name = name;
      },
      isSameName: (a, b) => a === b,
      // 「預設」模板是新模板複製的來源，不開放刪除（可改名）
      canDelete: (template) => !template.builtin,
      remove: (template) => {
        const index = templates().indexOf(template);
        if (index < 0) {
          return;
        }
        templates().splice(index, 1);
        if (
          state.templateIndex > index ||
          state.templateIndex >= templates().length
        ) {
          state.templateIndex = Math.max(state.templateIndex - 1, 0);
          state.variantIndex = 0;
        }
      },
      afterChange: () => {
        renderAll();
        // 視窗關掉之後再重新載入目前模板的預覽（跟重新選一次模板一樣）：
        // 視窗開著時重畫，預覽有時只剩白底，要切別的模板再切回來才會出現
        whenDialogsClosed().then(() => {
          setTimeout(() => {
            const template = currentTemplate();
            if (template) {
              loadTemplateSource(template);
            }
          }, 0);
        });
      },
      deletedMessage: (template) => `已刪除模板「${template.name}」`,
      // Resize：勾「固定模板」的排在上面，下拉也分「固定模板」「新模板」兩組
      pinned: isApply
        ? null
        : {
            title: "勾選＝固定模板（排在上面）",
            groups: ["固定模板", "新模板"],
            get: (template) => template.pinned === true,
            set: (template, value) => {
              if (value) {
                template.pinned = true;
              } else {
                delete template.pinned;
              }
            },
          },
      // 照視窗裡的順序重排「選擇模板」，目前選的模板維持選取
      reorder: (items) => {
        const list = templates();
        const selected = list[state.templateIndex];
        list.splice(0, list.length, ...items);
        if (selected) {
          state.templateIndex = list.indexOf(selected);
        }
      },
    },
    { el, beforeOpen: commitFields, persist },
  );

  // ----- 事件 -----

  root.querySelectorAll("[data-step-target]").forEach((button) => {
    button.addEventListener("click", () => {
      const direction = button.getAttribute("data-step-dir") === "up" ? 1 : -1;
      const key = button.getAttribute("data-step-target");
      stepField(key, direction);
      syncRatioFields(key);
      updatePreviewFromFields();
    });
  });

  for (const key of FIELD_KEYS) {
    fields[key].addEventListener("input", () => {
      syncRatioFields(key);
      updatePreviewFromFields();
    });
  }
  if (hiddenCheck) {
    hiddenCheck.addEventListener("change", () => {
      updatePreviewFromFields();
      commitFields();
      if (hiddenCheck.checked) {
        leaveHiddenElement(); // 隱藏的不列在選單裡
        renderPreview();
        return;
      }
      renderElementPicker();
      if (!state.images[state.elementName]) {
        renderPreview(); // 原本隱藏、沒有畫出來的借圖圖層，取消隱藏後要補畫
      }
    });
  }
  if (fitPicker) {
    fitPicker.addEventListener("change", (event) => {
      const choice = FIT_MODES[readPickerIndex(event)] || "contain";
      // 裁切要有框高：沒設高度就先用圖層目前的高度
      if (
        choice !== "contain" &&
        !(parseFloat(fields.heightPercent.value) > 0)
      ) {
        writePxField(
          "heightPercent",
          naturalHeightPercent(state.elementName, readFieldsAsSpec()),
        );
      }
      const ratio = heightRatio(state.elementName);
      if (choice === "contain" && ratio && state.elementName !== "$BG") {
        // 等比放入：框直接縮成圖片實際的大小（貼齊圖片邊緣，不留白）
        const rect = fitInFrame(
          state.elementName,
          { ...readFieldsAsSpec(), fit: "contain" },
          ratio,
        );
        fields.leftPercent.value = roundTo(rect.left, 2);
        fields.topPercent.value = roundTo(rect.top, 2);
        writePxField("widthPercent", rect.width);
        writePxField("heightPercent", rect.height);
      }
      state.fitChoice = choice;
      fitPicker._shownIndex = FIT_MODES.indexOf(choice);
      updatePreviewFromFields();
      commitFields();
    });
  }

  templatePicker.addEventListener("change", (event) => {
    const entry = (state.templateEntries || [])[readPickerIndex(event)];
    if (entry && entry.header) {
      renderTemplatePicker(); // 點到分組標題：維持原本選的模板
      return;
    }
    // 用程式換選單時也會發 change：已經是這個尺寸就不用再選一次（會跳回第一個 layout）
    if (entry && entry.index !== state.templateIndex) {
      selectTemplate(entry.index);
    }
  });

  variantPicker.addEventListener("change", async (event) => {
    commitFields();
    if (isApply) {
      // 第 0 項是預設版面，其餘是各組換圖（各自的版面）
      await applyExtras.showOutput(readPickerIndex(event));
      loadFields();
      return;
    }
    if (!currentTemplate() || !currentTemplate().values.variants.length) {
      return; // 選到的是「請按上傳」提示
    }
    showVariant(readPickerIndex(event));
  });

  function showVariant(index) {
    if (!currentTemplate().values.variants[index]) {
      return; // 換尺寸後，選單晚一步送來的是上一個尺寸的編號（例如 _5，但新尺寸只有 1 個）
    }
    state.variantIndex = index;
    if (usingRealMaterial()) {
      // 每個樣板用 $Product 代替的編號圖層不一樣，圖層清單和代替用的圖重算
      if (state.previewCache) {
        state.previewCache = withAliasImages(state.realCacheRaw || state.previewCache);
      }
      refreshExtraNames();
    }
    if (isHiddenHere(state.elementName)) {
      state.elementName = visibleNames()[0] || state.elementName;
    }
    renderElementPicker(); // 每個樣板隱藏的圖層不一樣
    updateVariantNameValidity();
    loadFields();
    renderPreview();
    refreshProgress();
    notifyLayoutChanged();
  }

  // AI面板 → 圖層重製：左邊換了尺寸或 layout，那邊的目標框要跟著換或提醒
  function notifyLayoutChanged() {
    if (!isApply && typeof window.onResizeLayoutChanged === "function") {
      window.onResizeLayoutChanged();
    }
  }

  // 進度表點格子：切到那個尺寸、layout、圖層；建議重製的直接帶到 AI面板 → 圖層重製
  async function openFromProgress(template, variant, name, status) {
    const index = templates().indexOf(template);
    const layout = template.values.variants.indexOf(variant);
    if (index < 0 || layout < 0 || state.drag || state.generating) {
      return;
    }
    const remake = status === "todo" && typeof window.openLayerRemake === "function";
    commitFields();
    if (remake) {
      resizePreviewPaused = true; // 圖層重製複製圖層時先不擷取預覽，做完再補
    }
    try {
      if (index !== state.templateIndex) {
        selectTemplate(index);
        renderTemplatePicker();
      }
      if (layout !== state.variantIndex) {
        showVariant(layout);
        setPickerIndex(variantPicker, layout);
      }
      if (name) {
        window.resizeSelectLayer(name);
      }
      if (status === "missing") {
        setStatus(`${name} 缺圖層或是空的：按「同步素材」或「上傳.psd」補上`);
      }
      if (remake) {
        await window.openLayerRemake({ template, variant, layers: [name], keep: true });
      }
    } finally {
      if (remake) {
        resizePreviewPaused = false;
        resumePreview();
      }
    }
  }

  if (!isApply) {
    window.resizeLive = { set: setLive };
    if (el("btn-live-write")) {
      el("btn-live-write").addEventListener("click", () => window.writeLiveLayer && window.writeLiveLayer());
    }
    window.exportCheckApi = {
      open: openFromProgress,
      // 會被下載的尺寸和它的問題：勾選的；都沒勾就是目前的 layout
      rows: () => {
        const checked = exportTemplates();
        const current = currentTemplate();
        const list = checked.length
          ? checked.map((template) => ({ template, variants: exportVariants(template) }))
          : current && !isDraftSelected() && currentVariant()
            ? [{ template: current, variants: [currentVariant()] }]
            : [];
        // 全部都沒套素材＝在做模板，不檢查；有些套了、有些沒套才提醒
        if (!list.some(({ template }) => hasRealMaterial(template))) {
          return [];
        }
        return list.map(({ template, variants }) => ({
          template,
          issues: hasRealMaterial(template)
            ? variants.flatMap((variant) => exportIssues(template, variant))
            : [{ level: "warn", variant: variants[0], name: "", text: "還沒套素材，會用樣板的圖產出", status: "ok" }],
        }));
      },
    };
    window.resizeProgressApi = {
      keyOf: layerNameKey,
      currentVariant,
      open: openFromProgress,
      // 已套素材的排前面，再來是有勾選下載、還沒套素材的
      rows: () =>
        exportableTemplates()
          .map((template) => {
            const ready = hasRealMaterial(template);
            const picked = exportVariants(template);
            if (!ready && !picked.length) {
              return null;
            }
            const current = template === currentTemplate() ? currentVariant() : template.values.variants[0];
            const variants = picked.length ? picked : [current].filter(Boolean);
            return {
              template,
              ready,
              variant: variants.includes(current) ? current : variants[0] || null, // 點尺寸名稱切到這個 layout
              layouts: ready ? variants.map((variant) => ({ variant, cells: progressCells(template, variant) })) : [],
            };
          })
          .filter(Boolean)
          .sort((a, b) => Number(b.ready) - Number(a.ready)),
    };
  }

  elementPicker.addEventListener("change", (event) => {
    commitFields();
    const name = (state.pickerNames || editableNames())[readPickerIndex(event)];
    if (!name) {
      return;
    }
    state.elementName = name;
    loadFields();
    updateHighlight();
  });

  // 一邊打字一邊檢查有沒有重名
  templateNameInput.addEventListener("input", () => {
    templateNameInput.classList.remove("is-suggested");
    const name = templateNameInput.value.trim();
    showNameError(
      templateNameInput,
      "template-name-error",
      name && isTemplateNameTaken(name) ? "此命名已被使用" : "",
    );
  });
  variantNameInput.addEventListener("input", () => {
    updateVariantNameValidity();
    const name = variantNameInput.value.trim();
    if (name && isVariantNameTaken(name)) {
      showNameError(variantNameInput, "variant-name-error", "此命名已被使用");
    } else if (el("variant-name-error")) {
      el("variant-name-error").textContent = "";
    }
  });

  if (el("btn-upload-psd")) {
    el("btn-upload-psd").addEventListener("click", uploadPsd);
  }
  el("btn-add-template").addEventListener("click", addTemplate);
  el("btn-add-variant").addEventListener("click", addVariant);
  el("btn-duplicate-layer").addEventListener("click", duplicateLayer);
  el("btn-mirror-layout").addEventListener("click", mirrorLayout);
  el("btn-reset-defaults").addEventListener("click", resetVariant);

  // 「儲存預設值」：只存目前這個樣板的數值，之後「還原預設值」回到這組
  async function saveVariantDefault() {
    commitFields();
    const template = currentTemplate();
    const variant = currentVariant();
    if (!template || !variant) {
      return;
    }
    el("reset-dialog-text").textContent =
      `請問要儲存目前數值為「${variantLabel(variant)}」的預設值嗎？`;
    if (!(await showDialog(el("reset-dialog"), "儲存預設值"))) {
      return;
    }
    const saved = { elements: deepClone(variant.elements) };
    if (variant.order) {
      saved.order = deepClone(variant.order);
    }
    if (variant.width > 0 && variant.height > 0) {
      saved.width = variant.width;
      saved.height = variant.height;
    }
    variant.savedDefault = saved;
    await persist(
      `已儲存「${variantLabel(variant)}」目前的數值為預設值，按「還原預設值」會回到這組數值。`,
    );
  }
  if (el("btn-save-defaults")) {
    el("btn-save-defaults").addEventListener("click", saveVariantDefault);
  }
  el("btn-add-text").addEventListener("click", addText);
  el("text-font-family").addEventListener("change", (event) => {
    const family = textStyle.families[readPickerIndex(event)];
    textStyle.pickedFamily = family;
    fillFontStyles(family, "");
  });
  root.querySelectorAll("[data-text-align]").forEach((button) => {
    button.addEventListener("click", () => {
      textStyle.align = button.getAttribute("data-text-align");
      renderAlignButtons();
    });
  });
  el("text-color").addEventListener("input", updateColorSwatch);
  el("text-color-swatch").addEventListener("click", onSwatchClick);
  el("grid-check").addEventListener("change", () => {
    writeGridSettings({
      ...readGridSettings(),
      visible: el("grid-check").checked,
    });
    renderGrid();
  });
  el("btn-grid").addEventListener("click", openGridSettings);
  if (el("btn-preview-scale")) {
    el("btn-preview-scale").addEventListener("click", () => {
      if (state.drag) {
        return;
      }
      state.previewActualSize = !state.previewActualSize;
      layoutPreview();
    });
  }
  if (el("btn-layer-blackout")) {
    el("btn-layer-blackout").addEventListener("click", async () => {
      if (state.drag) {
        return;
      }
      const button = el("btn-layer-blackout");
      button.disabled = true;
      try {
        await toggleLayerBlackout(realLayerForSelection());
      } finally {
        button.disabled = false;
        updateLayerBlackoutButton();
      }
    });
  }
  // Resize：「AI圖層重製」把目前選的圖層（含子圖層）帶到 AI面板 → 圖層重製，
  // 目標尺寸＝這個 layout 裡它的框；來源＝真實素材（有上傳時）或模板的母版 PSD，都只複製一份去做，不改原檔
  if (el("btn-ai-remake")) {
    el("btn-ai-remake").addEventListener("click", async () => {
      if (state.drag) {
        return;
      }
      commitFields();
      const name = state.elementName;
      const template = currentTemplate();
      const variant = currentVariant();
      if (!name || !template || !template.values || !variant) {
        await app.showAlert("請先在「圖層」選擇要重製的圖層");
        return;
      }
      if (typeof window.openLayerToolForKv !== "function") {
        await app.showAlert("AI面板還沒載入，請 Unload → Load 外掛");
        return;
      }
      if (typeof window.openLayerRemake !== "function") {
        await app.showAlert("AI面板還沒載入，請 Unload → Load 外掛");
        return;
      }
      // 母版沒開就先開（圖層重製會從這份 PSD 複製一份去做）
      if (!usingRealMaterial() && !(await ensureMasterOpen(false))) {
        await app.showAlert("找不到這個模板的 PSD：請確認母版在存取資料夾裡，或先按「上傳kv.psd」");
        return;
      }
      // 跟比例不符跳窗按「跳轉AI圖層重製」一樣：帶著模板、layout、這個圖層到 AI面板 → 圖層重製
      await window.openLayerRemake({ template, variant, layers: [name] });
    });
  }
  // Resize：把選的圖層換成目前工作區 PSD 裡的同名圖層
  if (el("btn-sync-layer")) {
    el("btn-sync-layer").addEventListener("click", async () => {
      const button = el("btn-sync-layer");
      if (state.drag || button.disabled) {
        return;
      }
      button.disabled = true;
      try {
        commitFields();
        await syncLayerFromPsd(state.elementName, currentTemplate());
      } finally {
        button.disabled = false;
      }
    });
  }
  // Resize：把選的圖層換成上傳的檔案（放進真實素材）
  if (el("btn-upload-layer")) {
    el("btn-upload-layer").addEventListener("click", async () => {
      if (state.drag) {
        return;
      }
      commitFields();
      await uploadRealLayer(state.elementName, currentTemplate());
    });
  }
  root.querySelectorAll("[data-grid-step]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = el(`grid-${button.getAttribute("data-grid-step")}`);
      const current = parseInt(input.value, 10);
      const step = button.getAttribute("data-grid-dir") === "up" ? 1 : -1;
      const next = (Number.isFinite(current) ? current : 0) + step;
      input.value = String(clampNumber(next, 0, GRID_MAX_LINES));
    });
  });
  ["grid-vertical", "grid-horizontal"].forEach((role) => {
    // 只能輸入數字
    el(role).addEventListener("input", () => {
      const digits = el(role).value.replace(/[^0-9]/g, "");
      if (digits !== el(role).value) {
        el(role).value = digits;
      }
    });
  });
  el("btn-grid-cancel").addEventListener("click", () =>
    el("grid-dialog").close("cancel"),
  );
  el("btn-grid-save").addEventListener("click", () => {
    const grid = readGridFields();
    if (!grid) {
      return;
    }
    gridDraft = grid;
    showGridView(true);
  });
  el("btn-grid-confirm-cancel").addEventListener("click", () => {
    gridDraft = null;
    showGridView(false);
  });
  el("btn-grid-confirm-ok").addEventListener("click", () =>
    el("grid-dialog").close("confirm"),
  );
  // 「寬高」勾選：顯示／隱藏每個圖層上方、右方的尺寸標籤（兩個分頁共用，記在本機）
  if (el("outline-check")) {
    el("outline-check").checked = readOutlinesVisible();
    el("outline-check").addEventListener("change", () => {
      writeOutlinesVisible(el("outline-check").checked);
      layoutPreview();
    });
  }
  el("size-label-check").checked = readSizeLabelsVisible();
  el("size-label-check").addEventListener("change", () => {
    writeSizeLabelsVisible(el("size-label-check").checked);
    layoutPreview();
  });
  if (el("independent-check")) {
    el("independent-check").addEventListener("change", () => {
      const variant = currentVariant();
      if (!variant) {
        updateIndependentCheck();
        return;
      }
      if (el("independent-check").checked) {
        variant.independent = true;
      } else {
        delete variant.independent;
      }
      renderPreview();
      setStatus(
        variant.independent
          ? `「${variantLabel(variant)}」設為獨立：文字與圖層大小只改這個樣板，按「儲存設定值」保存`
          : `「${variantLabel(variant)}」改回共用：按「儲存設定值」保存`,
      );
    });
  }
  if (el("btn-canvas-size")) {
    el("btn-canvas-size").addEventListener("click", openCanvasSize);
    el("btn-canvas-size-cancel").addEventListener("click", () =>
      el("canvas-size-dialog").close("cancel"),
    );
    el("btn-canvas-size-save").addEventListener("click", () => {
      const size = readCanvasSizeFields();
      if (!size) {
        return;
      }
      canvasSizeDraft = size;
      el("canvas-size-confirm-text").textContent =
        `確認要更改此版面尺寸？（${size.width} × ${size.height} 像素）`;
      showCanvasSizeView(true);
    });
    el("btn-canvas-size-confirm-cancel").addEventListener("click", () => {
      canvasSizeDraft = null;
      showCanvasSizeView(false);
    });
    el("btn-canvas-size-confirm-ok").addEventListener("click", () => {
      el("canvas-size-dialog").close("confirm");
    });
  }
  el("btn-text-style-save").addEventListener("click", () =>
    el("text-style-dialog").close("confirm"),
  );
  el("btn-text-style-cancel").addEventListener("click", () =>
    el("text-style-dialog").close("cancel"),
  );
  el("btn-delete-text-confirm").addEventListener("click", () =>
    el("delete-text-dialog").close("confirm"),
  );
  el("btn-delete-text-cancel").addEventListener("click", () =>
    el("delete-text-dialog").close("cancel"),
  );
  el("btn-sync-sizes").addEventListener("click", syncLayerSizes);
  el("btn-sync-confirm").addEventListener("click", () => {
    el("sync-dialog").close("confirm");
  });
  el("btn-sync-cancel").addEventListener("click", () => {
    el("sync-dialog").close("cancel");
  });
  root.querySelectorAll("[data-layer-move]").forEach((button) => {
    button.addEventListener("click", () =>
      moveLayer(button.getAttribute("data-layer-move")),
    );
  });

  if (el("btn-upload-variants")) {
    el("btn-upload-variants").addEventListener("click", uploadVariants);
  }
  el("btn-manage-variants").addEventListener("click", () => {
    if (!currentTemplate()) {
      setStatus("請先選擇或新增模板。");
      return;
    }
    variantManager.open();
  });
  el("btn-manage-templates").addEventListener("click", () =>
    templateManager.open(),
  );
  if (el("btn-import-template-json")) {
    el("btn-import-template-json").addEventListener(
      "click",
      importTemplateJson,
    );
  }

  el("btn-reset-confirm").addEventListener("click", () => {
    el("reset-dialog").close("confirm");
  });
  el("btn-reset-cancel").addEventListener("click", () => {
    el("reset-dialog").close("cancel");
  });

  el("btn-save-setting").addEventListener("click", async () => {
    commitFields();
    if (!currentTemplate()) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    if (isDraftSelected()) {
      await app.showAlert("請點選新增模板");
      return;
    }
    await persist(
      `已儲存 ${variantLabel(currentVariant())} 的設定值`,
      "成功儲存設定值",
    );
  });

  el("btn-start-generate").addEventListener("click", async () => {
    commitFields();
    const template = currentTemplate();
    if (!template) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    if (isApply && isDraftSelected()) {
      await app.showAlert("請點選新增模板");
      return;
    }
    if (!isApply && !FORMAT_KEYS.some((key) => exportFormats()[key])) {
      await app.showAlert("請至少勾選一種要存的格式（PSD／PNG／JPG）。");
      return;
    }
    if (!(await persist("設定已儲存"))) {
      return;
    }
    if (isApply) {
      await applyExtras.generate(template);
      return;
    }
    // 右邊圖層重製有還沒寫入的調整：先寫進素材，不然會下載到舊的
    const exporting = exportTemplates();
    if (
      typeof window.writeLiveLayer === "function" &&
      !(await window.writeLiveLayer((exporting.length ? exporting : [template]).map((item) => item.name)))
    ) {
      return;
    }
    if (window.exportCheck && !(await window.exportCheck.confirm())) {
      return; // 回去修改
    }
    // 產出後留在原本的面板，方便接著調整、再產出
    state.generating = true;
    try {
      await generateResizeFromPanel(template);
    } finally {
      state.generating = false;
      scheduleParkMaster(); // 產出時開的樣板複本關掉
    }
  });

  async function generateResizeFromPanel(template) {
    const checked = exportTemplates();
    if (checked.length) {
      await generateCheckedTemplates(checked);
      return;
    }
    // 沒勾任何模板：只產出目前選的樣板
    const only = currentVariant();
    if (!only) {
      await app.showAlert("請先選擇要下載的 layout，或勾選要下載的尺寸。");
      return;
    }
    let source = null;
    try {
      source = usingRealMaterial()
        ? await openRealMaterial(template)
        : await ensureMasterOpen(false);
    } catch (error) {
      await app.showAlert(`素材複本打不開，請重新套用素材：${describeModalError(error)}`);
      return;
    }
    if (!isDocumentOpen(source)) {
      await app.showAlert(EMPTY_STATUS);
      return;
    }
    try {
      const result = await whilePhotoshopBusy(() =>
        generateResizeDocuments(source, template.values, only, {
          formats: exportFormats(),
        }),
      );
      if (result && result.errors.length) {
        await app.showAlert(`Resize 產製失敗：\n${result.errors.join("\n")}`);
      } else if (result) {
        await showToast("產出完成");
      }
    } catch (error) {
      await app.showAlert(`Resize 產製失敗：${error.message || error}`);
    }
  }

  // ----- 產出：勾選的模板（勾一個＝產出它全部的樣板，展開可以只勾幾個） -----

  function readExportNames() {
    try {
      const saved = JSON.parse(localStorage.getItem(EXPORT_MODULES_KEY));
      return new Set(Array.isArray(saved) ? saved : []);
    } catch (_error) {
      return new Set();
    }
  }

  function writeExportNames(names) {
    try {
      localStorage.setItem(EXPORT_MODULES_KEY, JSON.stringify([...names]));
    } catch (_error) {
      // 存不了就只在這次使用
    }
    // 取消勾選的模板：之前只勾幾個 layout 的記錄一起清掉，下次勾回來是全部
    const layouts = readExportLayouts();
    Object.keys(layouts)
      .filter((name) => !names.has(name))
      .forEach((name) => delete layouts[name]);
    writeExportLayouts(layouts);
  }

  function readExportLayouts() {
    try {
      const saved = JSON.parse(localStorage.getItem(EXPORT_LAYOUTS_KEY));
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    } catch (_error) {
      return {};
    }
  }

  function writeExportLayouts(layouts) {
    try {
      localStorage.setItem(EXPORT_LAYOUTS_KEY, JSON.stringify(layouts));
    } catch (_error) {
      // 存不了就只在這次使用
    }
  }

  // 有名稱、可以產出的 layout
  function namedVariants(template) {
    return template.values.variants.filter((variant) => variant.outputDocument);
  }

  // 這個模板勾了哪些 layout；模板沒勾回傳空的
  function exportVariants(template) {
    if (!readExportNames().has(template.name)) {
      return [];
    }
    const picked = readExportLayouts()[template.name];
    const all = namedVariants(template);
    return Array.isArray(picked) ? all.filter((variant) => picked.includes(variant.outputDocument)) : all;
  }

  // 勾選／取消整個模板（全部 layout）
  function setExportTemplates(list, on) {
    const layouts = readExportLayouts();
    const names = readExportNames();
    list.forEach((template) => {
      delete layouts[template.name];
      names[on ? "add" : "delete"](template.name);
    });
    writeExportLayouts(layouts);
    writeExportNames(names);
    renderExportList();
  }

  // 勾選／取消一個 layout：全勾＝整個模板，全取消＝模板也取消
  function setExportVariant(template, variant, on) {
    const picked = new Set(exportVariants(template).map((item) => item.outputDocument));
    picked[on ? "add" : "delete"](variant.outputDocument);
    const all = namedVariants(template);
    if (!picked.size || all.every((item) => picked.has(item.outputDocument))) {
      setExportTemplates([template], picked.size > 0);
      return;
    }
    const layouts = readExportLayouts();
    layouts[template.name] = [...picked];
    writeExportLayouts(layouts);
    writeExportNames(readExportNames().add(template.name));
    renderExportList();
  }


  // 「下載圖檔」清單預先勾選這些模板（名稱）
  function preCheckExportNames(list) {
    const next = readExportNames();
    list.forEach((name) => next.add(name));
    writeExportNames(next);
    renderExportList();
    if (list.length) {
      setStatus(
        `下載圖檔已預先勾選：${list.map((name) => `「${name}」`).join("、")}`,
      );
    }
  }

  if (!isApply) {
    // 給 excelsizes.js：Excel 比對完按「新增到Prompt模板」時，預勾已有的模板
    window.preCheckExportModules = preCheckExportNames;
  }

  // 可以產出的模板（不含內建「預設」）
  function exportableTemplates() {
    return templates().filter(
      (template) => !template.builtin && template.values,
    );
  }

  function exportTemplates() {
    return exportableTemplates().filter((template) => exportVariants(template).length);
  }

  // 要存的格式（PSD／PNG／JPG 可複選）；勾選記在這台電腦
  const EXPORT_FORMATS_KEY = "bannerResizer.exportFormats";
  const FORMAT_KEYS = ["psd", "png", "jpg"];

  function exportFormats() {
    const out = {};
    FORMAT_KEYS.forEach((key) => {
      const check = el(`export-${key}-check`);
      // 套圖分頁沒有 PSD 勾選框：照舊一定存 PSD
      out[key] = check ? Boolean(check.checked) : key === "psd";
    });
    return out;
  }

  (function restoreExportFormats() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(EXPORT_FORMATS_KEY) || "null");
    } catch (_error) {
      saved = null;
    }
    FORMAT_KEYS.forEach((key) => {
      const check = el(`export-${key}-check`);
      if (!check) {
        return;
      }
      if (saved && typeof saved[key] === "boolean") {
        check.checked = saved[key];
      }
      check.addEventListener("change", () => {
        try {
          localStorage.setItem(
            EXPORT_FORMATS_KEY,
            JSON.stringify(exportFormats()),
          );
        } catch (_error) {
          // 存不了就算了
        }
      });
    });
  })();

  function exportCount(list) {
    return list.reduce((sum, template) => sum + exportVariants(template).length, 0);
  }

  function renderExportList() {
    const list = el("export-modules-list");
    if (!list) {
      return;
    }
    const all = exportableTemplates();
    const isFull = (template) => {
      const count = exportVariants(template).length;
      return count > 0 && count === namedVariants(template).length;
    };
    // 全部都勾了；還沒有 layout 的模板沒東西可勾，不算
    const allFull = (group) => {
      const usable = group.filter((template) => namedVariants(template).length);
      return usable.length > 0 && usable.every(isFull);
    };
    const scroll = list.scrollTop; // 重畫後停在原本的位置
    list.innerHTML = "";
    // UXP：勾選框還沒放進畫面就設 checked，畫面上有時不會打勾 → 記下來，全部放進畫面後再設一次
    const wanted = [];
    const makeCheck = (text, on, onChange) => {
      const label = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = on;
      wanted.push([check, on]);
      check.addEventListener("change", () => onChange(check.checked));
      label.appendChild(check);
      label.appendChild(document.createTextNode(text));
      return label;
    };
    const makeItem = (template) => {
      const variants = namedVariants(template);
      const picked = exportVariants(template);
      const partial = picked.length > 0 && picked.length < variants.length;
      const item = document.createElement("div");
      const row = document.createElement("div");
      row.className = "export-modules-row";
      row.appendChild(
        makeCheck(
          `${template.name}（${partial ? `${picked.length}/` : ""}${variants.length}）${!isApply && hasRealMaterial(template) ? "・已套素材" : ""}`,
          isFull(template),
          (on) => setExportTemplates([template], on),
        ),
      );
      item.appendChild(row);
      if (variants.length < 2) {
        return item; // 只有一個 layout：不用展開
      }
      const open = expandedExports.has(template.name);
      const arrow = document.createElement("div");
      arrow.className = "export-modules-arrow";
      arrow.textContent = open ? "▲" : "▼";
      arrow.title = open ? "收起" : "選擇要下載的 layout";
      arrow.addEventListener("click", () => {
        expandedExports[open ? "delete" : "add"](template.name);
        renderExportList();
      });
      row.appendChild(arrow);
      if (open) {
        const box = document.createElement("div");
        box.className = "export-modules-layouts";
        variants.forEach((variant) =>
          box.appendChild(
            makeCheck(variant.outputDocument, picked.includes(variant), (on) => setExportVariant(template, variant, on)),
          ),
        );
        item.appendChild(box);
      }
      return item;
    };
    const pinned = isApply
      ? []
      : all.filter((template) => template.pinned === true);
    if (!pinned.length) {
      // 沒有固定模板：一欄列全部（跟以前一樣）
      list.classList.remove("is-grouped");
      all.forEach((template) => list.appendChild(makeItem(template)));
    } else {
      // 分兩欄：左邊固定模板、右邊新模板，各自有一個「全選」
      list.classList.add("is-grouped");
      const others = all.filter((template) => template.pinned !== true);
      [
        ["固定模板", pinned],
        ["新模板", others],
      ].forEach(([title, group]) => {
        const column = document.createElement("div");
        column.className = "export-modules-column";
        const head = document.createElement("label");
        head.className = "export-modules-group";
        const groupCheck = document.createElement("input");
        groupCheck.type = "checkbox";
        groupCheck.checked =
          allFull(group);
        wanted.push([groupCheck, groupCheck.checked]);
        groupCheck.disabled = !group.length;
        groupCheck.addEventListener("change", () => setExportTemplates(group, groupCheck.checked));
        head.appendChild(groupCheck);
        head.appendChild(
          document.createTextNode(`${title}（${group.length}組）全選`),
        );
        column.appendChild(head);
        group.forEach((template) => column.appendChild(makeItem(template)));
        list.appendChild(column);
      });
    }
    const applyWanted = () =>
      wanted.forEach(([check, on]) => {
        if (check.checked !== on) {
          check.checked = on;
        }
        if (on) {
          check.setAttribute("checked", "");
        } else {
          check.removeAttribute("checked");
        }
      });
    applyWanted();
    list.scrollTop = scroll;
    setTimeout(applyWanted, 0);
    const checked = exportTemplates();
    el("export-all-check").checked =
      allFull(all);
    refreshProgress(); // 進度表列的尺寸、layout 跟著勾選
    el("export-count").textContent = checked.length
      ? `已勾 ${checked.length} 個模板，共 ${exportCount(checked)} 張`
      : "沒勾：只產出目前的樣板";
  }

  // 每個模板的圖層來源：有真實素材就用它，否則開啟那個模板的母版
  async function sourceForTemplate(template) {
    if (hasRealMaterial(template)) {
      return openRealMaterial(template);
    }
    if (template === currentTemplate() && isDocumentOpen(state.master)) {
      return state.master;
    }
    const opened = findOpenDocumentForTemplate(template);
    if (opened) {
      return opened;
    }
    const file = template.source
      ? await resolveTemplateSourceFile(template.source)
      : null;
    if (!file) {
      throw new Error(
        "找不到母版 PSD：請把它放到存取資料夾，或先按「上傳kv.psd」、開啟這個模板的母版",
      );
    }
    const doc = await openTemplateWorkingCopy(file, template);
    autoCloseCopyIds.add(doc.id); // 產出完會關掉
    return doc;
  }

  // 面板上的產出進度（不開視窗）；產出期間「產出Resize圖」按鈕停用，避免重複按
  function startExportProgress(text) {
    const box = el("export-progress");
    const button = el("btn-start-generate");
    const show = (percent, message) => {
      el("export-progress-text").textContent = message;
      el("export-progress-bar").style.width =
        `${clampNumber(percent, 0, 100)}%`;
    };
    box.style.display = "block";
    button.setAttribute("disabled", "");
    show(0, text);
    return {
      update: show,
      async done() {
        box.style.display = "none";
        button.removeAttribute("disabled");
      },
    };
  }

  // 資料夾名稱不能有的字元換成底線
  function safeFolderName(name) {
    return (
      String(name)
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim() || "未命名模板"
    );
  }

  async function subFolder(folder, name) {
    try {
      return await folder.createFolder(name);
    } catch (_error) {
      return folder.getEntry(name); // 已經有同名資料夾
    }
  }

  // 一次產出多個模板：每個模板一個資料夾，產完的文件直接關閉；單一個失敗就跳過，最後列出
  async function generateCheckedTemplates(list) {
    // 有些尺寸套了素材、有些沒有：沒套的會產出樣板的假圖，先問過
    const bare = isApply ? [] : list.filter((template) => !hasRealMaterial(template));
    if (bare.length && bare.length < list.length) {
      document.getElementById("export-bare-text").textContent =
        `這些尺寸還沒套用素材，會用樣板 PSD 的圖產出：\n${bare.map((template) => `・${template.name}`).join("\n")}`;
      const go = await showDialog(document.getElementById("export-bare-dialog"), "還沒套用素材").catch(() => false);
      if (!go) {
        return;
      }
    }
    const folder = await localFileSystem.getFolder();
    if (!folder) {
      return;
    }
    const picked = new Map(list.map((template) => [template, exportVariants(template)])); // 產出中改勾選不影響這次
    const total = exportCount(list);
    const formats = exportFormats();
    const errors = [];
    let finished = 0;
    // 不能用強制回應的讀取視窗：它開著時 Photoshop 不能建立／存檔文件，會一直卡住
    const loading = startExportProgress(`產出中 0 / ${total}`);
    try {
      for (const template of list) {
        try {
          const source = await sourceForTemplate(template);
          const target = await subFolder(folder, safeFolderName(template.name));
          const result = await whilePhotoshopBusy(() =>
            generateResizeDocuments(source, { ...template.values, variants: picked.get(template) }, null, {
              folder: target,
              formats,
              close: true,
              progress: (docName) => {
                finished += 1;
                loading.update(
                  (finished / total) * 100,
                  `產出中 ${finished} / ${total}：${docName}`,
                );
              },
            }),
          );
          if (result) {
            errors.push(
              ...result.errors.map((line) => `${template.name}／${line}`),
            );
          }
        } catch (error) {
          errors.push(`${template.name}：${error.message || error}`);
        }
      }
    } finally {
      await loading.done();
    }
    if (errors.length) {
      await app.showAlert(
        `產出完成，但有 ${errors.length} 個失敗：\n${errors.join("\n")}`,
      );
    } else {
      await showToast(`已產出 ${total} 張`);
    }
  }

  if (el("export-all-check")) {
    el("export-all-check").addEventListener("change", () => {
      setExportTemplates(exportableTemplates(), el("export-all-check").checked);
    });
  }

  // Resize 面板沒在畫面上（切到 Prompt模板／工具分頁）時不重排：那邊的版面變動（例如產生 prompt 後出現捲軸）
  // 也會觸發 resize，重排時會在背景重開已經關掉的樣板複本。切回 Resize 面板時再重排一次
  window.addEventListener("resize", () => {
    if (state.previewCache && !resizeViewHidden()) {
      layoutPreview();
    }
  });
  const resumePreview = () =>
    setTimeout(() => {
      const deferred = state.deferredRefresh;
      state.deferredRefresh = null;
      if (deferred) {
        refreshPreview(deferred.force);
      } else if (state.previewCache) {
        layoutPreview();
      }
    }, 0);
  if (!isApply) {
    window.resumeResizePreview = resumePreview; // 圖層重製做完、暫停的預覽補做
  }
  document.querySelectorAll('[data-main-tab="resize"]').forEach((button) => {
    button.addEventListener("click", resumePreview);
  });

  // 上傳／取消真實素材：Resize 的預覽改用真圖（或改回母版）
  if (!isApply) {
    currentResizeTemplate = () => currentTemplate();
    currentResizeVariant = () => currentVariant();
  }
  onRealMaterialChanged((force) => {
    if (!isApply) {
      renderExportList(); // 「已套素材」標示
      state.previewCache = null;
      refreshPreview(Boolean(force));
    }
  });

  onModuleStoreChanged((source) => {
    if (source === workspace) {
      return;
    }
    // 另一個分頁已替這份 PSD 新增模板：草稿換成該模板
    const registered = state.draft
      ? findTemplateIndexIn(templates(), state.master)
      : -1;
    if (registered >= 0) {
      state.draft = null;
      state.templateIndex = registered;
      templateNameInput.value = "";
      templateNameInput.classList.remove("is-suggested");
    }
    renderAll();
  });

  // ----- 對外 -----

  function suggestTemplate(doc) {
    // 尚未建立模板的 PSD：帶入「檔名-時間」，並建立草稿讓預覽立刻套用這份 PSD 的大小
    const name = suggestTemplateName(doc);
    state.draft = {
      name,
      label: `${stripExtension(doc.name)}（未新增）`,
      draftFor: doc.id,
      values: mode.initialValues(doc),
      ...(isApply ? { layers: [], srcPath: "" } : {}),
    };
    if (applyExtras) {
      applyExtras.resetOutputs();
    }
    state.templateIndex = -1;
    state.variantIndex = 0;
    renderAll();
    templateNameInput.value = name;
    templateNameInput.classList.add("is-suggested");
    setStatus(`${doc.name} 尚未建立模板，可先調整，確認名稱後按「新增」。`);
  }

  // 目前母版還沒建立模板（還沒按「新增」）
  function masterNeedsTemplate() {
    return (
      isDocumentOpen(state.master) &&
      Boolean(mode.validMaster(state.master)) &&
      findTemplateIndexIn(templates(), state.master) < 0
    );
  }

  function updateTemplateHint() {
    el("template-hint").style.display = masterNeedsTemplate()
      ? "block"
      : "none";
  }

  function open(master, note) {
    if (!master || !state.master || master.id !== state.master.id) {
      state.previewCache = null;
    }
    state.master = master;
    const existing = master ? findTemplateIndexIn(templates(), master) : -1;
    state.draft = null;
    // 沒有母版（剛按「開始執行」）時什麼都不選，等「上傳.psd」
    state.templateIndex = master ? Math.max(existing, 0) : -1;
    state.variantIndex = 0;
    state.elementName = editableNames()[0];
    templateNameInput.value = "";
    templateNameInput.classList.remove("is-invalid", "is-suggested");
    showNameError(templateNameInput, "template-name-error", "");
    variantNameInput.value = "";
    renderAll();
    setStatus(note || "");
    if (master && existing < 0) {
      suggestTemplate(master);
    }
  }

  function show() {
    // 每個分頁的 PSD 都只由自己的「上傳.psd」帶入，不沿用 Photoshop 作用中的文件
    if (!isDocumentOpen(state.master) && !currentSnapshot()) {
      return;
    }
    // 分頁隱藏時量不到寬度，切回來再重新擷取或排版
    refreshPreview(false);
  }

  // ----- 套圖專用：勾選換圖圖層、必選、圖檔 src、預覽套圖、產出套圖 -----

  function setupApplyExtras() {
    const layerToggle = el("layer-toggle");
    const layerPanel = el("layer-panel");
    const srcInput = el("src-path");
    // 套圖圖層下拉的勾選框依圖層清單產生：name -> checkbox
    let layerBoxes = new Map();

    // UXP 不支援 z-index：把下拉清單移到分頁最後，打開時依按鈕位置定位
    root.appendChild(layerPanel);

    function presentLayers() {
      const names = layerNames();
      if (!isDocumentOpen(state.master)) {
        return names;
      }
      try {
        const required = applyRequiredLayers();
        return Object.keys(
          requireMcdSmartLayers(
            getMcdSourceContainer(state.master, required, names),
            required,
            names,
          ),
        );
      } catch (_error) {
        return names;
      }
    }

    function checkedLayers() {
      return [...layerBoxes.keys()].filter((name) => {
        const box = layerBoxes.get(name);
        return box && box.checked;
      });
    }

    function onLayerChecked() {
      updateToggleLabel();
      commit();
      resetOutputs();
      renderVariantPicker();
      renderPreview();
    }

    // 套圖圖層的勾選清單：有 PSD 時＝PSD 裡的 $ 圖層，沒有 PSD 時＝圖層清單
    function panelLayerNames() {
      if (!isDocumentOpen(state.master)) {
        return applyLayerNames();
      }
      const present = presentLayers();
      return editableNames().filter((name) => present.includes(name));
    }

    function renderLayerPanel() {
      layerPanel.innerHTML = "";
      layerBoxes = new Map();
      for (const name of panelLayerNames()) {
        const label = document.createElement("label");
        label.className = "layer-check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.setAttribute("data-layer-name", name);
        box.addEventListener("change", onLayerChecked);
        label.appendChild(box);
        label.appendChild(document.createTextNode(name));
        layerPanel.appendChild(label);
        layerBoxes.set(name, box);
      }
    }

    function updateToggleLabel() {
      const layers = checkedLayers();
      layerToggle.textContent = layers.length
        ? layers.join("、")
        : "（尚未勾選圖層）";
    }

    function load() {
      const template = currentTemplate();
      const layers = (template && template.layers) || [];
      const present = presentLayers();
      renderLayerPanel();
      layerBoxes.forEach((box, name) => {
        box.checked = layers.includes(name);
        box.disabled = !present.includes(name);
        box.parentElement.classList.toggle("is-missing", box.disabled);
      });
      srcInput.value = (template && template.srcPath) || "";
      updateToggleLabel();
    }

    function commit() {
      const template = currentTemplate();
      if (!template) {
        return;
      }
      template.layers = checkedLayers();
      template.srcPath = srcInput.value.trim();
    }

    function resetOutputs() {
      state.sets = [];
      state.outputIndex = 0;
      state.variantIndex = 0;
    }

    // 每組套圖有自己的版面（同名 variant）；第一次選到時從預設複製一份
    function variantForSet(set) {
      const template = currentTemplate();
      if (!template) {
        return null;
      }
      const variants = template.values.variants;
      let variant = variants.find((item) => item.outputDocument === set.name);
      if (!variant) {
        variant = deepClone(variants[0]);
        variant.outputDocument = set.name;
        variants.push(variant);
      }
      return variant;
    }

    function currentSet() {
      return state.outputIndex > 0
        ? state.sets[state.outputIndex - 1] || null
        : null;
    }

    function imageKey(file) {
      return file.nativePath || file.name;
    }

    function replacementFor(name) {
      const set = currentSet();
      const file = set && set.files[name];
      const info = file && state.imageInfos[imageKey(file)];
      return info && info.width > 0
        ? { dataUrl: info.url, width: info.width, height: info.height }
        : null;
    }

    async function preloadSet(set) {
      if (!set) {
        return;
      }
      for (const file of Object.values(set.files)) {
        const key = imageKey(file);
        if (!state.imageInfos[key]) {
          try {
            state.imageInfos[key] = await readTrimmedImageInfo(
              file,
              state.master,
            );
          } catch (error) {
            setStatus(`無法讀取 ${file.name}：${error.message || error}`);
          }
        }
      }
    }

    async function showOutput(index) {
      state.outputIndex = index;
      const set = currentSet();
      const variant = set ? variantForSet(set) : null;
      const variants = currentTemplate()
        ? currentTemplate().values.variants
        : [];
      state.variantIndex = variant ? variants.indexOf(variant) : 0;
      await preloadSet(set);
      if (state.outputIndex === index) {
        renderPreview();
      }
    }

    async function buildSets() {
      const template = currentTemplate();
      const present = presentLayers();
      const layers =
        template && template.layers
          ? template.layers.filter((name) => present.includes(name))
          : [];
      if (!layers.length) {
        await app.showAlert(
          "請先在「套圖圖層」勾選要換圖的圖層（PSD 裡要有這個圖層）。",
        );
        return null;
      }
      if (!template.srcPath) {
        await app.showAlert("請輸入圖檔 src 或按「選擇資料夾」。");
        return null;
      }
      const folder = await resolveSrcFolder(template.srcPath);
      if (!folder) {
        await app.showAlert(
          "找不到圖檔資料夾（或 Photoshop 不允許直接讀取這個路徑），請按「選擇資料夾」選一次。",
        );
        return null;
      }
      const { sets, perLayer } = await collectApplySets(folder, layers);
      const summary = layers
        .map((name) => `${name} ${perLayer[name].length} 張`)
        .join("、");
      if (!sets.length) {
        await app.showAlert(
          `資料夾裡找不到圖檔（${summary}）。子資料夾名稱需為圖層名去掉 $，例如 Product、CTA。`,
        );
        return null;
      }
      return { sets, summary };
    }

    async function previewApply() {
      commitFields();
      const result = await buildSets();
      if (!result) {
        return;
      }
      state.sets = result.sets;
      // 每一組的版面都記錄到 module.json（尚未新增的模板等按「新增」時一起存）
      state.sets.forEach(variantForSet);
      await showOutput(1);
      renderVariantPicker();
      loadFields();
      const message = `找到 ${result.sets.length} 組（${result.summary}）`;
      if (isDraftSelected()) {
        setStatus(`${message}；請按「新增」把這個模板存進 module.json`);
      } else {
        await persist(message);
      }
    }

    async function generate(template) {
      if (!state.sets.length) {
        const result = await buildSets();
        if (!result) {
          return;
        }
        state.sets = result.sets;
        await showOutput(1);
        renderVariantPicker();
      }
      if (!(await persist("設定已儲存"))) {
        return;
      }
      try {
        const done = await whilePhotoshopBusy(() =>
          generateApplyDocuments(state.master, state.sets, (set) => {
            const variants = template.values.variants;
            return (
              variants.find((item) => item.outputDocument === set.name) ||
              variants[0]
            );
          }),
        );
        if (done) {
          setStatus(`已產出 ${done} 個套圖檔案`);
          await showToast(`已產出 ${done} 個套圖檔案`);
        }
      } catch (error) {
        await app.showAlert(`套圖產製失敗：${error.message || error}`);
      }
      refreshPreview(false);
    }

    async function pickSrcFolder() {
      let folder;
      try {
        folder = await localFileSystem.getFolder();
      } catch (error) {
        await app.showAlert(`無法選擇資料夾：${error.message || error}`);
        return;
      }
      if (!folder) {
        return;
      }
      try {
        rememberSrcFolder(
          folder.nativePath,
          await localFileSystem.createPersistentToken(folder),
        );
      } catch (_error) {
        // 無法記住授權，下次需要再選一次
      }
      srcInput.value = folder.nativePath;
      commit();
      resetOutputs();
      renderVariantPicker();
      renderPreview();
    }

    // ----- 圖層「編輯」：套圖可用的圖層清單；勾選＝PSD 必須有（必選） -----

    const layerList = {
      dialog: el("layer-list-dialog"),
      list: el("layer-list"),
      listView: el("layer-list-view"),
      deleteView: el("layer-delete-view"),
      deleteText: el("layer-delete-text"),
      rows: [],
      pendingDelete: null,
    };

    function showLayerListView(confirmDelete) {
      layerList.listView.style.display = confirmDelete ? "none" : "block";
      layerList.deleteView.style.display = confirmDelete ? "block" : "none";
    }

    function layerRowButton(label, disabled, onClick) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "small-btn";
      button.textContent = label;
      button.disabled = disabled;
      button.addEventListener("click", onClick);
      return button;
    }

    function renderLayerList() {
      layerList.list.innerHTML = "";
      const { rows } = layerList;
      rows.forEach((row) => {
        const line = document.createElement("div");
        line.className = "manager-row";

        if (row.editing) {
          const input = document.createElement("input");
          input.type = "text";
          input.className = "text-input manager-name";
          input.placeholder = "輸入圖層名稱";
          input.value = row.name;
          input.classList.toggle("is-invalid", row.invalid);
          input.addEventListener("input", () => {
            row.name = input.value;
            row.invalid = false;
            input.classList.remove("is-invalid");
          });
          line.appendChild(input);
        } else {
          const label = document.createElement("span");
          label.className = "manager-name";
          label.textContent = row.name;
          // 點名稱也可以直接改名
          label.addEventListener("click", () => {
            row.editing = true;
            renderLayerList();
          });
          line.appendChild(label);
        }

        line.appendChild(
          layerRowButton("編輯", row.editing, () => {
            row.editing = true;
            renderLayerList();
          }),
        );
        line.appendChild(
          layerRowButton("刪除", rows.length <= 1, () => {
            if (!row.original) {
              // 還沒儲存的新圖層直接拿掉
              layerList.rows = rows.filter((item) => item !== row);
              renderLayerList();
              return;
            }
            layerList.pendingDelete = row;
            layerList.deleteText.textContent = `請問確認刪除圖層「${row.original}」嗎？`;
            showLayerListView(true);
          }),
        );
        layerList.list.appendChild(line);
      });
    }

    function openLayerList() {
      commitFields();
      const required = applyRequiredLayers();
      layerList.rows = applyLayerNames().map((name) => ({
        original: name,
        name,
        required: required.includes(name),
        editing: false,
        invalid: false,
      }));
      layerList.pendingDelete = null;
      renderLayerList();
      showLayerListView(false);
      showDialog(layerList.dialog, "編輯圖層", {
        resize: "both",
        size: { width: 460, height: 380 },
      });
    }

    function addLayerRow() {
      layerList.rows.push({
        original: null,
        name: "",
        required: false,
        editing: true,
        invalid: false,
      });
      renderLayerList();
    }

    // 模板資料（含尚未新增的草稿）裡的圖層名稱一起改／刪
    function eachApplyTemplate(callback) {
      const list = templates().slice();
      if (state.draft && !list.includes(state.draft)) {
        list.push(state.draft);
      }
      list.forEach(callback);
    }

    function renameLayerData(renames) {
      const mapName = (name) => (renames.has(name) ? renames.get(name) : name);
      eachApplyTemplate((template) => {
        if (Array.isArray(template.layers)) {
          template.layers = template.layers.map(mapName);
        }
        const variants = template.values ? template.values.variants : [];
        variants.forEach((variant) => {
          const elements = {};
          Object.keys(variant.elements).forEach((name) => {
            elements[mapName(name)] = variant.elements[name];
          });
          variant.elements = elements;
          if (Array.isArray(variant.order)) {
            variant.order = variant.order.map(mapName);
          }
        });
      });
      state.elementName = mapName(state.elementName);
    }

    function removeLayerData(name) {
      eachApplyTemplate((template) => {
        if (Array.isArray(template.layers)) {
          template.layers = template.layers.filter((item) => item !== name);
        }
        const variants = template.values ? template.values.variants : [];
        variants.forEach((variant) => {
          delete variant.elements[name];
          if (Array.isArray(variant.order)) {
            variant.order = variant.order.filter((item) => item !== name);
          }
        });
      });
    }

    async function confirmDeleteLayer() {
      const row = layerList.pendingDelete;
      layerList.pendingDelete = null;
      showLayerListView(false);
      if (!row) {
        return;
      }
      layerList.rows = layerList.rows.filter((item) => item !== row);
      moduleStore.applyLayers = applyLayerNames().filter(
        (name) => name !== row.original,
      );
      moduleStore.applyRequiredLayers = (
        moduleStore.applyRequiredLayers || []
      ).filter((name) => name !== row.original);
      removeLayerData(row.original);
      renderLayerList();
      await persist(`已刪除圖層「${row.original}」`);
      reopenAfterLayerChange();
    }

    async function saveLayerList() {
      const { rows } = layerList;
      let valid = true;
      rows.forEach((row, i) => {
        const name = row.name.trim();
        const duplicate = rows.some(
          (other, j) => j !== i && other.name.trim() === name,
        );
        row.invalid = !name || duplicate;
        if (row.invalid) {
          row.editing = true;
          valid = false;
        }
      });
      if (!valid || !rows.length) {
        renderLayerList();
        return;
      }
      const renames = new Map();
      rows.forEach((row) => {
        const name = row.name.trim();
        if (row.original && row.original !== name) {
          renames.set(row.original, name);
        }
      });
      const added = rows.filter((row) => !row.original).length;
      renameLayerData(renames);
      moduleStore.applyLayers = rows.map((row) => row.name.trim());
      moduleStore.applyRequiredLayers = rows
        .filter((row) => row.required)
        .map((row) => row.name.trim());
      layerList.dialog.close("save");
      await persist(
        added ? `已新增 ${added} 個圖層` : "已儲存圖層設定",
        added ? "新增成功" : "已儲存圖層設定",
      );
      reopenAfterLayerChange();
    }

    // 圖層清單或必選改了：重新檢查母版並重新擷取預覽
    function reopenAfterLayerChange() {
      const candidate = isDocumentOpen(state.master) ? state.master : null;
      const doc = mode.validMaster(candidate);
      if (doc) {
        open(doc, "");
        refreshPreview(true);
      } else {
        renderAll();
        if (candidate) {
          setStatus(mode.masterProblem(candidate));
        }
      }
    }

    layerToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      if (layerPanel.style.display === "block") {
        layerPanel.style.display = "none";
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const rect = layerToggle.getBoundingClientRect();
      layerPanel.style.left = `${rect.left - rootRect.left}px`;
      layerPanel.style.top = `${rect.bottom - rootRect.top + 2}px`;
      layerPanel.style.width = `${rect.width}px`;
      layerPanel.style.display = "block";
    });
    layerPanel.addEventListener("click", (event) => event.stopPropagation());
    document.addEventListener("click", () => {
      layerPanel.style.display = "none";
    });
    srcInput.addEventListener("change", () => {
      commit();
      resetOutputs();
      renderVariantPicker();
      renderPreview();
    });
    el("btn-pick-src").addEventListener("click", pickSrcFolder);
    el("btn-preview-apply").addEventListener("click", previewApply);
    el("btn-edit-layers").addEventListener("click", openLayerList);
    el("btn-layer-add").addEventListener("click", addLayerRow);
    el("btn-layer-list-save").addEventListener("click", saveLayerList);
    el("btn-layer-list-cancel").addEventListener("click", () =>
      layerList.dialog.close("cancel"),
    );
    el("btn-layer-delete-confirm").addEventListener(
      "click",
      confirmDeleteLayer,
    );
    el("btn-layer-delete-cancel").addEventListener("click", () => {
      layerList.pendingDelete = null;
      showLayerListView(false);
    });

    return {
      load,
      commit,
      resetOutputs,
      replacementFor,
      showOutput,
      generate,
      variantForSet,
    };
  }

  if (isApply) {
    applyExtras = setupApplyExtras();
  }

  return workspace;
}

// ---------- 套圖：依 PSD 原稿位置，把勾選的圖層換成資料夾裡的圖 ----------
//
// 套圖模板（module.json 的 image-set，與 Resize 分開）：
//   { name, source: { fileName, path }, layers: ["$Product", "$CTA"], srcPath: "…/MCD" }
// 圖檔資料夾結構：srcPath/Product/01.jpg、02.jpg…；srcPath/CTA/01.jpg…（資料夾名稱＝圖層名去掉 $）
// 第 n 組＝各圖層資料夾排序後的第 n 張，產出「套圖0n.psd」；某圖層沒有第 n 張時保留原圖。

const APPLY_LAYER_NAMES = [
  "$Logo",
  "$Product",
  "$Headline",
  "$CTA",
  "$Thumb",
  "$BG",
];
const APPLY_IMAGE_PATTERN = /\.(jpe?g|png|psd|psb|tiff?|webp|gif|bmp)$/i;
const SRC_FOLDER_TOKENS_KEY = "bannerResizer.srcFolderTokens";

// 套圖的圖層清單：不重複、非空白的名稱；未設定（舊的 module.json）時用預設六個
function normalizeApplyLayers(raw) {
  if (!Array.isArray(raw)) {
    return APPLY_LAYER_NAMES.slice();
  }
  const out = [];
  for (const item of raw) {
    const name = String(item == null ? "" : item).trim();
    if (name && !out.includes(name)) {
      out.push(name);
    }
  }
  return out.length ? out : APPLY_LAYER_NAMES.slice();
}

function applyLayerNames() {
  return moduleStore.applyLayers || APPLY_LAYER_NAMES;
}

// 套圖的可設定位置圖層（$BG 另外處理）
function applyPositionNames() {
  return applyLayerNames().filter((name) => name !== "$BG");
}

// 未設定（舊的 module.json）時六個都必須；設定過就照清單（可以是空的）
function normalizeRequiredLayers(raw, names = APPLY_LAYER_NAMES) {
  if (!Array.isArray(raw)) {
    return MCD_SMART_LAYER_NAMES.filter((name) => names.includes(name));
  }
  return names.filter((name) => raw.includes(name));
}

function applyRequiredLayers() {
  // 不再要求必選圖層：PSD 裡有哪些 $ 圖層就用哪些
  return [];
}

// 套圖用的母版檢查：PSD 裡要有 $ 開頭的圖層
function validApplyMasterOrNull(doc) {
  return validMasterOrNull(doc);
}

function applyMasterProblem(doc) {
  return dollarMasterProblem(doc);
}

function normalizeApplyTemplate(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const layers = Array.isArray(raw.layers)
    ? normalizeApplyLayers(raw.layers).filter((name) =>
        raw.layers.includes(name),
      )
    : [];
  const out = {
    name: String(raw.name || "").trim(),
    source:
      raw.source && typeof raw.source === "object" ? { ...raw.source } : null,
    layers,
    srcPath: String(raw.srcPath || "").trim(),
  };
  // 版面（與 Resize 相同格式）；舊的套圖模板沒有，開啟母版時依 PSD 原稿補上
  if (raw.values && typeof raw.values === "object") {
    const normalized = normalizeTemplate({
      name: out.name,
      values: raw.values,
    });
    out.values = normalized.values;
    if (!out.values.variants.length) {
      out.values.variants.push({
        outputDocument: "預設",
        elements: deepClone(DEFAULT_VARIANT_ELEMENTS),
      });
    }
    // 層級順序可含自訂圖層，不套用 Resize 的五個圖層限制
    const rawVariants = Array.isArray(raw.values.variants)
      ? raw.values.variants
      : [];
    out.values.variants.forEach((variant, index) => {
      const order = rawVariants[index] && rawVariants[index].order;
      if (
        Array.isArray(order) &&
        order.every((name) => typeof name === "string")
      ) {
        variant.order = order.filter((name, i) => order.indexOf(name) === i);
      }
    });
  }
  return out;
}

/**
 * 套圖的預設版面：PSD 原稿各圖層的位置與大小（畫布百分比），畫布＝原稿尺寸。
 * 各組換圖第一次選到時從「預設」複製一份自己的版面，可再用「同步圖層」統一。
 */
function applyInitialValues(doc) {
  const measured = measureLayerFrames(
    doc,
    applyRequiredLayers(),
    applyLayerNames(),
  );
  const elements = {};
  for (const name of applyPositionNames()) {
    const frame = measured.frames[name];
    // 框＝原圖層的位置與大小：換上的圖等比塞進這個框並置中
    elements[name] = frame
      ? {
          leftPercent: roundTo(frame.left, 2),
          topPercent: roundTo(frame.top, 2),
          widthPercent: roundTo(frame.width, 2),
          heightPercent: roundTo(frame.height, 2),
          centered: true,
        }
      : defaultSpecFor(name);
  }
  if (measured.frames.$BG) {
    elements.$BG = {
      leftPercent: roundTo(measured.frames.$BG.left, 2),
      topPercent: roundTo(measured.frames.$BG.top, 2),
      widthPercent: roundTo(measured.frames.$BG.width, 2),
    };
  }
  return {
    width: Math.round(measured.width),
    height: Math.round(measured.height),
    variants: [{ outputDocument: "預設", elements }],
  };
}

function readSrcFolderTokens() {
  try {
    return JSON.parse(localStorage.getItem(SRC_FOLDER_TOKENS_KEY)) || {};
  } catch (_error) {
    return {};
  }
}

function rememberSrcFolder(path, token) {
  const tokens = readSrcFolderTokens();
  tokens[path] = token;
  try {
    localStorage.setItem(SRC_FOLDER_TOKENS_KEY, JSON.stringify(tokens));
  } catch (_error) {
    // 記不住就下次再選
  }
}

/**
 * 找到圖檔資料夾（或上傳過的 PSD 檔）：先用「選擇資料夾」／「上傳.psd」記住的授權，
 * 再試直接用路徑開啟（需要 manifest 給 localFileSystem 完整權限，否則會被拒絕）。
 */
// 模板的樣板 PSD：先找共用資料夾（module.json 所在的「存取資料夾」）裡同檔名的 PSD，
// 找不到才用 module.json 記錄的路徑。樣板 PSD 統一放在共用資料夾，換電腦或搬資料夾也找得到
async function resolveTemplateSourceFile(source) {
  const fileName = String((source && source.fileName) || "").trim();
  const folder = moduleStore.folder;
  if (folder && typeof folder.getEntry === "function") {
    // 1. path 在共用資料夾底下（例如 套圖img/figma/…/output/x.psd）：從共用資料夾一層一層往下找。
    //    manifest 第 5 版只能開使用者授權過的資料夾裡的檔案，直接用路徑字串開會被擋
    const inside = await entryUnderFolder(folder, source && source.path);
    if (inside) {
      return inside;
    }
    // 2. 共用資料夾第一層同檔名的 PSD
    if (fileName) {
      try {
        const entry = await folder.getEntry(fileName);
        if (entry && entry.isFile) {
          return entry;
        }
      } catch (_error) {
        // 共用資料夾裡沒有這個檔案
      }
    }
  }
  // 3. 記錄的路徑（之前選過、有記住授權的才開得到）
  return resolveSrcFolder(source && source.path);
}

// path 在 folder 底下時，照相對路徑一層一層找到檔案；不在底下或找不到回傳 null
function normalizePath(value) {
  return String(value || "")
    .replace(/\\/g, "/")
    .normalize("NFC")
    .replace(/\/+$/, "");
}

function isAbsolutePath(value) {
  return /^(\/|[A-Za-z]:\/)/.test(normalizePath(value));
}

// 存進 module.json 的 source.path：在存取資料夾底下就存相對路徑（例如 figma/…/output/x.psd），
// 換電腦、公槽掛載名稱不同、整個資料夾搬家都找得到；不在底下就存完整路徑
function toStoredSourcePath(path) {
  const folder = moduleStore.folder;
  const target = normalizePath(path);
  const base = folder ? normalizePath(folder.nativePath) : "";
  if (base && target.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
    return target.slice(base.length + 1);
  }
  return target;
}

async function walkEntry(folder, parts) {
  let node = folder;
  try {
    for (const part of parts) {
      if (!node || typeof node.getEntry !== "function") {
        return null;
      }
      node = await node.getEntry(part);
    }
  } catch (_error) {
    return null;
  }
  return node && node.isFile ? node : null;
}

// 在存取資料夾裡找 path 指的檔案：
//   相對路徑 → 直接從存取資料夾往下找
//   完整路徑在存取資料夾底下 → 去掉前面那段再找
//   完整路徑在別的地方（例如舊的 /Users/…/套圖img/figma/…，資料夾搬到公槽後）→
//     從長到短試路徑的後半段（figma/…/x.psd、…/x.psd），找到就用
async function entryUnderFolder(folder, path) {
  const base = normalizePath(folder.nativePath);
  const target = normalizePath(path);
  if (!target) {
    return null;
  }
  if (!isAbsolutePath(target)) {
    return walkEntry(folder, target.split("/").filter(Boolean));
  }
  if (base && target.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
    return walkEntry(
      folder,
      target
        .slice(base.length + 1)
        .split("/")
        .filter(Boolean),
    );
  }
  const parts = target.split("/").filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    const found = await walkEntry(folder, parts.slice(i));
    if (found) {
      return found;
    }
  }
  return null;
}

async function resolveSrcFolder(path) {
  const trimmed = String(path || "").trim();
  if (!trimmed) {
    return null;
  }
  const token = readSrcFolderTokens()[trimmed];
  if (token) {
    try {
      return await localFileSystem.getEntryForPersistentToken(token);
    } catch (_error) {
      // 授權失效，改試路徑
    }
  }
  if (typeof localFileSystem.getEntryWithUrl === "function") {
    const normalized = trimmed.replace(/\\/g, "/");
    try {
      return await localFileSystem.getEntryWithUrl(
        `file:${normalized.startsWith("/") ? "" : "/"}${normalized}`,
      );
    } catch (_error) {
      return null;
    }
  }
  return null;
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

// 讀圖檔資料夾，依勾選圖層組出每一組要替換的圖
async function collectApplySets(folder, layerNames) {
  const entries = await folder.getEntries();
  const perLayer = {};
  for (const name of layerNames) {
    // 資料夾名稱＝圖層名去掉 $（不分大小寫；舊名資料夾 SM 也對得上 $Thumb）
    const sub = entries.find(
      (entry) => entry.isFolder && sameLayerName(`$${entry.name}`, name),
    );
    const files = sub
      ? (await sub.getEntries())
          .filter(
            (entry) => entry.isFile && APPLY_IMAGE_PATTERN.test(entry.name),
          )
          .sort((a, b) => naturalCompare(a.name, b.name))
      : [];
    perLayer[name] = files;
  }
  const count = Math.max(0, ...layerNames.map((name) => perLayer[name].length));
  const sets = [];
  for (let i = 0; i < count; i++) {
    const files = {};
    layerNames.forEach((name) => {
      if (perLayer[name][i]) {
        files[name] = perLayer[name][i];
      }
    });
    sets.push({ name: `套圖${String(i + 1).padStart(2, "0")}.psd`, files });
  }
  return { sets, perLayer };
}

// 各圖層在原稿畫布上的位置（百分比），畫布＝含齊圖層的工作區域或整份文件
function measureLayerFrames(
  master,
  required = MCD_SMART_LAYER_NAMES,
  names = MCD_SMART_LAYER_NAMES,
) {
  const container = getMcdSourceContainer(master, required, names);
  const layers = requireMcdSmartLayers(container, required, names);
  const frame =
    container === master
      ? {
          left: 0,
          top: 0,
          right: unitNumber(master.width),
          bottom: unitNumber(master.height),
        }
      : readLayerBounds(container);
  const width = Math.max(frame.right - frame.left, 1);
  const height = Math.max(frame.bottom - frame.top, 1);
  const frames = {};
  for (const name of Object.keys(layers)) {
    const b = clipBackgroundBounds(name, readLayerBounds(layers[name]), frame, master);
    frames[name] = {
      left: ((b.left - frame.left) / width) * 100,
      top: ((b.top - frame.top) / height) * 100,
      width: ((b.right - b.left) / width) * 100,
      height: ((b.bottom - b.top) / height) * 100,
    };
  }
  return { frames, width, height };
}

function imageMimeType(fileName) {
  const ext = String(fileName).split(".").pop().toLowerCase();
  if (ext === "png") {
    return "image/png";
  }
  if (ext === "gif") {
    return "image/gif";
  }
  if (ext === "webp") {
    return "image/webp";
  }
  return "image/jpeg";
}

/**
 * 直接從圖檔檔頭讀寬高（JPEG / PNG / GIF / WebP / BMP）。
 * UXP 面板裡的 <img> 不一定會觸發 load、也不一定有 naturalWidth，
 * 所以預覽定位不依賴瀏覽器載入圖片。讀不到時回傳 null。
 */
function readImageSize(bytes) {
  const u16be = (i) => (bytes[i] << 8) | bytes[i + 1];
  const u16le = (i) => bytes[i] | (bytes[i + 1] << 8);
  const u24le = (i) => bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16);
  const u32be = (i) =>
    ((bytes[i] << 24) >>> 0) +
    (bytes[i + 1] << 16) +
    (bytes[i + 2] << 8) +
    bytes[i + 3];
  const ascii = (i, n) => String.fromCharCode(...bytes.slice(i, i + n));
  if (bytes.length < 26) {
    return null;
  }
  if (bytes[0] === 0x89 && ascii(1, 3) === "PNG") {
    return { width: u32be(16), height: u32be(20) };
  }
  if (ascii(0, 3) === "GIF") {
    return { width: u16le(6), height: u16le(8) };
  }
  if (ascii(0, 2) === "BM") {
    const height =
      bytes[22] | (bytes[23] << 8) | (bytes[24] << 16) | (bytes[25] << 24);
    return { width: u16le(18) + (bytes[20] << 16), height: Math.abs(height) };
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 " && bytes.length >= 30) {
      return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      return {
        width: 1 + (((b1 & 0x3f) << 8) | bytes[21]),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      };
    }
    if (chunk === "VP8X" && bytes.length >= 30) {
      return { width: 1 + u24le(24), height: 1 + u24le(27) };
    }
    return null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = bytes[i + 1];
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (
        marker === 0xd8 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        i += 2;
        continue;
      }
      // SOF0–SOF15（排除 DHT C4、JPG C8、DAC CC）記錄影像寬高
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return { width: u16be(i + 7), height: u16be(i + 5) };
      }
      i += 2 + u16be(i + 2);
    }
  }
  return null;
}

async function readImageInfo(file) {
  const buffer = await file.read({ format: formats.binary });
  const bytes = new Uint8Array(buffer);
  const size = readImageSize(bytes);
  return {
    url: `data:${imageMimeType(file.name)};base64,${arrayBufferToBase64(buffer)}`,
    width: size ? size.width : 0,
    height: size ? size.height : 0,
  };
}

/**
 * 套圖預覽用的換圖資訊，去掉透明邊。
 * Photoshop 換圖後量到的圖層範圍不含透明像素，產出時是「看得到的部分」塞進框；
 * 預覽若用整張檔案（含透明邊）的寬高，圖會顯得比產出小很多。
 * 有透明圖層的圖檔先在 Photoshop 開啟、裁掉透明邊再匯出預覽；
 * 不透明（背景圖層）或讀不到時直接讀檔頭寬高。
 */
async function readTrimmedImageInfo(imageFile, master) {
  let trimmed = null;
  try {
    const tempFolder = await localFileSystem.getTemporaryFolder();
    const out = await tempFolder.createFile(`apply-preview-${Date.now()}.png`, {
      overwrite: true,
    });
    await whilePhotoshopBusy(() =>
      runModal(async () => {
        try {
          trimmed = await exportTrimmedImagePng(imageFile, out);
        } finally {
          if (isDocumentOpen(master)) {
            app.activeDocument = master;
          }
        }
      }, "擷取套圖預覽"),
    );
    if (trimmed) {
      const buffer = await out.read({ format: formats.binary });
      return {
        url: `data:image/png;base64,${arrayBufferToBase64(buffer)}`,
        width: trimmed.width,
        height: trimmed.height,
      };
    }
  } catch (_error) {
    // 改讀檔頭
  }
  return readImageInfo(imageFile);
}

// 回傳裁掉透明邊後的寬高；不需要裁（不透明、多圖層）時回傳 null
async function exportTrimmedImagePng(imageFile, outFile) {
  const doc = await app.open(imageFile);
  try {
    const layers = doc.layers || [];
    if (layers.length !== 1 || layers[0].isBackgroundLayer) {
      return null;
    }
    const layer = layers[0];
    const b = readLayerBounds(layer);
    const width = Math.round(b.right - b.left);
    const height = Math.round(b.bottom - b.top);
    const fullWidth = Math.round(unitNumber(doc.width));
    const fullHeight = Math.round(unitNumber(doc.height));
    if (
      !(width >= 1 && height >= 1) ||
      (width >= fullWidth && height >= fullHeight)
    ) {
      return null;
    }
    await translateLayer(layer, -b.left, -b.top);
    await doc.resizeCanvas(width, height, constants.AnchorPosition.TOPLEFT);
    if (width > PREVIEW_MAX_LAYER_WIDTH) {
      await doc.resizeImage(
        PREVIEW_MAX_LAYER_WIDTH,
        Math.max(Math.round((height * PREVIEW_MAX_LAYER_WIDTH) / width), 1),
      );
    }
    await doc.saveAs.png(outFile, { compression: 6 }, true);
    return { width, height };
  } finally {
    await closeDocumentQuietly(doc);
  }
}

/**
 * 替換智慧型物件內容，並把新圖等比縮放塞回原本圖層的框內、置中，
 * 所以位置與大小都和原稿一致。
 */
async function replaceLayerImage(layer, imageFile) {
  if (!isSmartObject(layer)) {
    throw new Error(`${layer.name} 不是智慧型物件，無法替換圖片`);
  }
  const originalName = layer.name;
  const before = boundsBox(layer);
  await selectOnlyLayer(layer);
  const token = localFileSystem.createSessionToken(imageFile);
  await action.batchPlay(
    [
      {
        _obj: "placedLayerReplaceContents",
        null: { _path: token, _kind: "local" },
      },
    ],
    { synchronousExecution: true },
  );
  // 「取代內容」會把圖層改名成新圖檔的檔名（$CTA → 01），改回原名，後續才找得到
  await action.batchPlay(
    [
      {
        _obj: "set",
        _target: [{ _ref: "layer", _id: layer.id }],
        to: { _obj: "layer", name: originalName },
      },
    ],
    { synchronousExecution: true },
  );
  const after = boundsBox(layer);
  const scale = Math.min(
    before.width / after.width,
    before.height / after.height,
  );
  await scaleLayerUniform(layer, Math.max(scale, 0.01));
  const fitted = boundsBox(layer);
  await translateLayer(
    layer,
    before.centerX - fitted.centerX,
    before.centerY - fitted.centerY,
  );
}

// 每一組：複製原始 PSD → 換圖 → 另存 → 關閉副本（不修改原稿）
// variantFor(set)：這一組要用的版面
async function generateApplyDocuments(master, sets, variantFor) {
  if (!isDocumentOpen(master)) {
    throw new Error("母版已關閉，請重新開啟或上傳母版。");
  }
  const folder = await localFileSystem.getFolder();
  if (!folder) {
    return 0;
  }
  const errors = [];
  let done = 0;
  for (const set of sets) {
    try {
      const file = await folder.createFile(set.name, { overwrite: true });
      await runModal(async () => {
        app.activeDocument = master;
        const copy = await master.duplicate(stripExtension(set.name));
        app.activeDocument = copy;
        try {
          const required = applyRequiredLayers();
          const names = withExtraNames(
            applyLayerNames(),
            dollarLayerNames(copy),
          );
          const container = getMcdSourceContainer(copy, required, names);
          for (const name of Object.keys(set.files)) {
            const layer = findNamedLayer(container, name);
            if (!layer) {
              throw new Error(`找不到圖層 ${name}`);
            }
            await replaceLayerImage(layer, set.files[name]);
          }
          // 再依面板上這一組的版面（靠左／靠上／寬度／高度）擺放每個圖層
          const variant = variantFor(set);
          if (variant && variant.width > 0 && variant.height > 0) {
            // 「調整版面尺寸」：先把畫布改成這一組的尺寸（置中），再照百分比排版
            if (container !== copy) {
              throw new Error("PSD 使用工作區域，暫不支援調整版面尺寸");
            }
            await copy.resizeCanvas(
              variant.width,
              variant.height,
              constants.AnchorPosition.MIDDLECENTER,
            );
          }
          if (variant) {
            const frame =
              container === copy
                ? {
                    left: 0,
                    top: 0,
                    right: unitNumber(copy.width),
                    bottom: unitNumber(copy.height),
                  }
                : readLayerBounds(container);
            const layers = requireMcdSmartLayers(container, required, names);
            for (const name of Object.keys(layers)) {
              const spec = variant.elements[name];
              if (spec) {
                await layoutInFrame(layers[name], frame, spec, name);
              }
            }
          }
          await saveDocumentAsPsd(copy, file);
        } finally {
          await closeDocumentQuietly(copy);
        }
      }, `產製 ${set.name}`);
      done += 1;
    } catch (error) {
      errors.push(`${set.name}：${error.message || error}`);
    }
  }
  try {
    await activateDocument(master);
  } catch (_error) {
    // 母版可能已被關閉
  }
  if (errors.length) {
    throw new Error(errors.join("\n"));
  }
  return done;
}

// ---------- 預覽上雙擊改文字 ----------
//
// 圖層本身是文字圖層就直接改；群組找裡面的文字圖層；
// 智慧型物件（例如 $SM 內含 TEXT 123.psb）先「編輯內容」打開，改完存檔關閉，
// 外層的智慧型物件就會跟著更新。改完把 PSD 存檔。

function isTextLayer(layer) {
  return Boolean(layer && layer.kind === constants.LayerKind.TEXT);
}

// 由上往下找出容器內所有文字圖層
function collectTextLayers(container) {
  const out = [];
  (function walk(node) {
    for (const layer of listLayers(node)) {
      if (isTextLayer(layer)) {
        out.push(layer);
      } else if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(container);
  return out;
}

async function readLayerText(doc, layer) {
  try {
    if (layer.textItem && typeof layer.textItem.contents === "string") {
      return layer.textItem.contents;
    }
  } catch (_error) {
    // 舊版 Photoshop 沒有 textItem，改用 batchPlay
  }
  const result = await action.batchPlay(
    [
      {
        _obj: "get",
        _target: [
          { _property: "textKey" },
          { _ref: "layer", _id: layer.id },
          { _ref: "document", _id: doc.id },
        ],
      },
    ],
    { synchronousExecution: true },
  );
  const key = result && result[0] && result[0].textKey;
  return key && typeof key.textKey === "string" ? key.textKey : "";
}

async function writeLayerText(layer, text) {
  try {
    // 文字一樣就不要重寫：重寫會讓整段變成第一個字的樣式（混合的字型／粗細會不見）
    if (layer.textItem && sameText(layer.textItem.contents, text)) {
      return;
    }
  } catch (_error) {
    // 讀不到就照寫
  }
  try {
    if (layer.textItem) {
      // 用 DOM 改內容會保留原本的字型與樣式
      layer.textItem.contents = text;
      return;
    }
  } catch (_error) {
    // 改用 batchPlay
  }
  await action.batchPlay(
    [
      {
        _obj: "set",
        _target: [{ _ref: "textLayer", _id: layer.id }],
        to: { _obj: "textLayer", textKey: text },
      },
    ],
    { synchronousExecution: true },
  );
}

// 影像 > 全部顯現：畫布放大到容得下所有圖層（作用中文件）
async function revealAllCanvas() {
  try {
    await action.batchPlay(
      [{ _obj: "revealAll", _options: { dialogOptions: "dontDisplay" } }],
      {
        synchronousExecution: true,
      },
    );
  } catch (_error) {
    // 已經都在畫布內時 Photoshop 可能不給執行，略過
  }
}

// 打開智慧型物件的內容（.psb），回傳打開的文件
async function openSmartObjectContents(master, layer) {
  await selectOnlyLayer(layer);
  await action.batchPlay(
    [
      {
        _obj: "placedLayerEditContents",
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
  const inner = app.activeDocument;
  if (!inner || inner.id === master.id) {
    throw new Error(`${layer.name} 的內容無法開啟`);
  }
  return inner;
}

/**
 * 對母版的某個 $ 圖層裡的文字做事：
 *   task(doc, textLayers) 拿到文字所在的文件與文字圖層（由上往下）。
 *   save = true 時，改完存檔（智慧型物件內容與 PSD 本身）。
 */
async function withLayerTexts(master, layerName, required, names, task, save) {
  app.activeDocument = master;
  const container = getMcdSourceContainer(master, required, names);
  const layer = findNamedLayer(container, layerName);
  if (!layer) {
    throw new Error(`找不到圖層 ${layerName}`);
  }
  if (
    isTextLayer(layer) ||
    (!isSmartObject(layer) && canSearchChildren(layer))
  ) {
    const texts = isTextLayer(layer) ? [layer] : collectTextLayers(layer);
    const result = await task(master, texts);
    if (save && texts.length) {
      await saveMasterDocument(master);
    }
    return result;
  }
  if (!isSmartObject(layer)) {
    return task(master, []);
  }
  const inner = await openSmartObjectContents(master, layer);
  let result;
  try {
    result = await task(inner, collectTextLayers(inner));
    if (save) {
      // 智慧型物件的畫布只有原本文字那麼大，字變長會被裁掉：先「全部顯現」把畫布放大到容得下
      await revealAllCanvas();
      await inner.save();
    }
  } finally {
    await closeDocumentQuietly(inner);
    if (isDocumentOpen(master)) {
      app.activeDocument = master;
    }
  }
  if (save) {
    await saveMasterDocument(master);
  }
  return result;
}

// 把獨立樣板自己的文字／樣式套到某文件裡的圖層（預覽暫存文件或產出的文件，不碰母版）
async function applyTextOverride(doc, layer, override) {
  if (!override || (!override.texts && !override.style)) {
    return;
  }
  app.activeDocument = doc;
  const apply = async (layers) => {
    for (let i = 0; i < layers.length; i++) {
      if (override.texts && i < override.texts.length) {
        await writeLayerText(layers[i], override.texts[i]);
      }
      if (override.style) {
        await applyTextStyle(layers[i], override.style);
      }
    }
  };
  if (
    isTextLayer(layer) ||
    (!isSmartObject(layer) && canSearchChildren(layer))
  ) {
    await apply(isTextLayer(layer) ? [layer] : collectTextLayers(layer));
    return;
  }
  if (!isSmartObject(layer)) {
    return;
  }
  const inner = await openSmartObjectContents(doc, layer);
  try {
    await apply(collectTextLayers(inner));
    await revealAllCanvas();
    await inner.save();
  } finally {
    await closeDocumentQuietly(inner);
    app.activeDocument = doc;
  }
}

// 獨立樣板的文字預覽：在暫存文件複製圖層、套上自己的文字後匯出
async function buildTextOverridePreview(
  master,
  layerName,
  required,
  names,
  override,
) {
  const tempFolder = await localFileSystem.getTemporaryFolder();
  const file = await tempFolder.createFile(
    `preview-override-${master.id}-${Date.now()}.png`,
    {
      overwrite: true,
    },
  );
  let size = null;
  await runModal(async () => {
    await closeLeftoverPreviewDocuments();
    const container = getMcdSourceContainer(master, required, names);
    const layer = findNamedLayer(container, layerName);
    if (!layer) {
      throw new Error(`找不到圖層 ${layerName}`);
    }
    try {
      size = await exportLayerPreviewPng(
        master,
        layer,
        file,
        layerName,
        (temp, copy) => applyTextOverride(temp, copy, override),
      );
    } finally {
      // 不管成功或失敗，暫存文件（以及打開的智慧型物件內容）都要關掉，不留在 Photoshop
      await closeLeftoverPreviewDocuments();
      if (isDocumentOpen(master)) {
        app.activeDocument = master;
      }
    }
  }, "擷取獨立樣板的文字");
  const buffer = await file.read({ format: formats.binary });
  return {
    ...size,
    dataUrl: `data:image/png;base64,${arrayBufferToBase64(buffer)}`,
  };
}

// 旋轉後的圖層預覽（UXP 不支援 CSS transform，改由 Photoshop 轉好再匯出）；
// 同時只跑一個，避免 executeAsModal 互相衝突
let rotatedPreviewQueue = Promise.resolve();

function buildRotatedPreview(
  master,
  layerName,
  required,
  names,
  rotation,
  override,
) {
  const job = rotatedPreviewQueue.then(() =>
    buildRotatedPreviewNow(
      master,
      layerName,
      required,
      names,
      rotation,
      override,
    ),
  );
  rotatedPreviewQueue = job.catch(() => {});
  return job;
}

async function buildRotatedPreviewNow(
  master,
  layerName,
  required,
  names,
  rotation,
  override,
) {
  const tempFolder = await localFileSystem.getTemporaryFolder();
  const file = await tempFolder.createFile(
    `preview-rotate-${master.id}-${Date.now()}.png`,
    {
      overwrite: true,
    },
  );
  let size = null;
  await runModal(async () => {
    await closeLeftoverPreviewDocuments();
    const container = getMcdSourceContainer(master, required, names);
    const layer = findNamedLayer(container, layerName);
    if (!layer) {
      throw new Error(`找不到圖層 ${layerName}`);
    }
    try {
      size = await exportLayerPreviewPng(
        master,
        layer,
        file,
        layerName,
        async (temp, copy) => {
          if (override) {
            await applyTextOverride(temp, copy, override);
            app.activeDocument = temp;
          }
          await rotateLayer(copy, rotation);
        },
      );
    } finally {
      await closeLeftoverPreviewDocuments();
      if (isDocumentOpen(master)) {
        app.activeDocument = master;
      }
    }
  }, "產生旋轉預覽");
  const buffer = await file.read({ format: formats.binary });
  return {
    ...size,
    dataUrl: `data:image/png;base64,${arrayBufferToBase64(buffer)}`,
  };
}

let stretchPartsSeq = 0;

function unionBounds(list) {
  return list.reduce((a, b) => ({
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  }));
}

// 智慧型物件轉成一般圖層（需在 modal 內、圖層所在文件為作用中）；
// 裡面有多個圖層會變成群組，名稱改回原本的。失敗回傳 null
async function convertSmartObjectToLayers(layer) {
  const name = layer.name;
  await selectOnlyLayer(layer);
  try {
    await action.batchPlay(
      [
        {
          _obj: "placedLayerConvertToLayers",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        },
      ],
      { synchronousExecution: true },
    );
  } catch (_error) {
    return null;
  }
  const active = app.activeDocument && app.activeDocument.activeLayers;
  const converted = active && active.length ? active[0] : null;
  if (converted) {
    try {
      converted.name = name;
    } catch (_error) {
      // 改不了名稱不影響排版
    }
  }
  return converted;
}
const STRETCH_MAX_TRIES = 3;

// 存檔（例如改完文字）之後手上的文件物件可能過期，依 id 重新從 app.documents 拿一份
function freshDocument(doc) {
  for (let i = 0; i < app.documents.length; i++) {
    if (app.documents[i].id === doc.id) {
      return app.documents[i];
    }
  }
  return doc;
}

// 拉伸的群組：分開匯出「只有色塊」和「只有文字」兩張預覽圖（文字要等比縮放，不能跟著拉伸）；
// 不是含文字的群組回傳 null
async function buildStretchParts(staleMaster, layerName, required, names) {
  const master = freshDocument(staleMaster);
  const tempFolder = await localFileSystem.getTemporaryFolder();
  stretchPartsSeq += 1;
  const stamp = `${master.id}-${Date.now()}-${stretchPartsSeq}`;
  const bgFile = await tempFolder.createFile(
    `preview-stretch-bg-${stamp}.png`,
    { overwrite: true },
  );
  const textFile = await tempFolder.createFile(
    `preview-stretch-text-${stamp}.png`,
    { overwrite: true },
  );
  let result = null;
  let textOnly = false; // 只有文字、沒有底色（拉伸沒意義，預覽改等比放入）
  await runModal(async () => {
    await closeLeftoverPreviewDocuments();
    const container = getMcdSourceContainer(master, required, names);
    const layer = findNamedLayer(container, layerName);
    if (!layer) {
      throw new Error(`找不到圖層 ${layerName}`);
    }
    // 智慧型物件看不到裡面的文字：在暫存文件裡轉成圖層後再量、再分開
    if (isTextLayer(layer)) {
      textOnly = true; // 只有文字：預覽改成等比放入
      return;
    }
    const smart = isSmartObject(layer);
    const texts = smart
      ? []
      : canSearchChildren(layer)
        ? collectTextLayers(layer)
        : [];
    if (!smart && !texts.length) {
      return;
    }
    let group = smart ? null : boundsBox(layer);
    let box = smart ? null : unionBounds(texts.map(readLayerBounds));
    let noText = false;
    // 在暫存文件的複本裡刪掉不要的圖層
    const removeFrom = (keepText) => async (temp, copy) => {
      if (isSmartObject(copy)) {
        copy = await convertSmartObjectToLayers(copy);
        if (!copy) {
          throw new Error(`${layerName} 無法轉換成圖層`);
        }
        if (!group) {
          if (isTextLayer(copy)) {
            textOnly = true; // 智慧型物件裡只有一個文字圖層
            return { replacedLayer: copy };
          }
          const inner = canSearchChildren(copy) ? collectTextLayers(copy) : [];
          if (!inner.length) {
            noText = true; // 裡面沒有文字（例如純圖片）：整張拉伸就好
            return { replacedLayer: copy };
          }
          group = boundsBox(copy);
          box = unionBounds(inner.map(readLayerBounds));
        }
      }
      const ids = [];
      (function walk(node) {
        for (const child of listLayers(node)) {
          if (isTextLayer(child)) {
            if (!keepText) {
              ids.push(child.id);
            }
          } else if (canSearchChildren(child)) {
            walk(child);
          } else if (keepText) {
            ids.push(child.id);
          }
        }
      })(copy);
      if (ids.length) {
        await action.batchPlay(
          ids.map((id) => ({
            _obj: "delete",
            _target: [{ _ref: "layer", _id: id }],
          })),
          { synchronousExecution: true },
        );
      }
      app.activeDocument = temp;
      return { replacedLayer: copy };
    };
    try {
      const bg = await exportLayerPreviewPng(
        master,
        layer,
        bgFile,
        layerName,
        removeFrom(false),
      );
      if (noText || textOnly) {
        return;
      }
      const text = await exportLayerPreviewPng(
        master,
        layer,
        textFile,
        layerName,
        removeFrom(true),
      );
      result = {
        bg,
        text,
        group: { width: group.width, height: group.height },
        // 文字在群組裡的位置（0～1）與大小（佔群組的比例）
        textBox: {
          cx: ((box.left + box.right) / 2 - group.left) / group.width,
          cy: ((box.top + box.bottom) / 2 - group.top) / group.height,
          w: (box.right - box.left) / group.width,
          h: (box.bottom - box.top) / group.height,
        },
      };
    } finally {
      await closeLeftoverPreviewDocuments();
      if (isDocumentOpen(master)) {
        app.activeDocument = master;
      }
    }
  }, "擷取拉伸預覽");
  if (textOnly) {
    return { textOnly: true };
  }
  if (!result) {
    return null;
  }
  const toImage = async (file, size) => {
    const buffer = await file.read({ format: formats.binary });
    return {
      ...size,
      dataUrl: `data:image/png;base64,${arrayBufferToBase64(buffer)}`,
    };
  };
  result.bg = await toImage(bgFile, result.bg);
  result.text = await toImage(textFile, result.text);
  return result;
}

// 讀出圖層裡的文字：[{ name, text }]，沒有文字回傳空陣列
async function readEditableTexts(master, layerName, required, names) {
  let texts = [];
  await runModal(async () => {
    texts = await withLayerTexts(
      master,
      layerName,
      required,
      names,
      async (doc, layers) => {
        const out = [];
        for (const layer of layers) {
          out.push({ name: layer.name, text: await readLayerText(doc, layer) });
        }
        return out;
      },
      false,
    );
  }, "讀取文字");
  return texts;
}

// 依讀取時的順序寫回文字並存檔
async function writeEditableTexts(master, layerName, required, names, values) {
  await runModal(async () => {
    await withLayerTexts(
      master,
      layerName,
      required,
      names,
      async (_doc, layers) => {
        if (layers.length !== values.length) {
          throw new Error(`${layerName} 的文字圖層數量已改變，請重新雙擊編輯`);
        }
        for (let i = 0; i < layers.length; i++) {
          await writeLayerText(layers[i], values[i]);
        }
      },
      true,
    );
  }, "更新文字");
}

// ---------- 新增文字：在 PSD 加一個文字智慧型物件 $TEXT1、$TEXT2… ----------

const EXTRA_TEXT_PATTERN = /^\$TEXT\d+$/;
const DEFAULT_NEW_TEXT = "新增文字";

// PSD 裡所有名稱開頭是 $ 的圖層（含群組／工作區域裡的，不看智慧型物件內部），依圖層面板由上往下
function dollarLayerNames(doc) {
  const found = [];
  (function walk(node) {
    for (const layer of listLayers(node)) {
      const name = String(layer.name || "").trim();
      if (name.startsWith("$") && name.length > 1 && !found.includes(name)) {
        found.push(name);
      }
      if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(doc);
  return found;
}

function withExtraNames(names, extras) {
  return [...names, ...extras.filter((name) => !names.includes(name))];
}

function allLayerNamesIn(doc) {
  const out = new Set();
  (function walk(node) {
    for (const layer of listLayers(node)) {
      out.add(String(layer.name));
      if (canSearchChildren(layer)) {
        walk(layer);
      }
    }
  })(doc);
  return out;
}

/**
 * 在母版加一段文字：建立文字圖層（預設「新增文字」）→ 轉成智慧型物件（跟 $SM 一樣是一個 .psb）
 * → 命名為下一個 $TEXTn → 放在畫布上方置中 → 存檔。回傳新圖層名稱。
 */
async function addTextLayerToMaster(master, required, names, text) {
  let newName = "";
  await runModal(async () => {
    app.activeDocument = master;
    const container = getMcdSourceContainer(master, required, names);
    const existing = allLayerNamesIn(master);
    let n = 1;
    while (existing.has(`$TEXT${n}`)) {
      n += 1;
    }
    newName = `$TEXT${n}`;

    const frame =
      container === master
        ? {
            left: 0,
            top: 0,
            right: unitNumber(master.width),
            bottom: unitNumber(master.height),
          }
        : readLayerBounds(container);
    const frameW = Math.max(frame.right - frame.left, 1);
    const frameH = Math.max(frame.bottom - frame.top, 1);
    const resolution = unitNumber(master.resolution) || 72;
    const sizePx = Math.max(Math.round(frameH * 0.08), 12);

    // 先選容器裡最上面的 $ 圖層：新圖層會建在它上面（同一個工作區域裡）
    const found = requireMcdSmartLayers(container, [], names);
    const top = listMcdLayersBottomToTop(container, found).slice(-1)[0] || null;
    if (top) {
      await selectOnlyLayer(top);
    }
    let textLayer = null;
    if (typeof master.createTextLayer === "function") {
      textLayer = await master.createTextLayer({
        contents: text,
        fontSize: (sizePx * 72) / resolution,
        position: { x: frame.left + frameW * 0.1, y: frame.top + frameH * 0.2 },
      });
    } else {
      await action.batchPlay(
        [
          {
            _obj: "make",
            _target: [{ _ref: "textLayer" }],
            using: {
              _obj: "textLayer",
              textKey: text,
              textClickPoint: {
                _obj: "paint",
                horizontal: {
                  _unit: "percentUnit",
                  _value:
                    ((frame.left + frameW * 0.1) / unitNumber(master.width)) *
                    100,
                },
                vertical: {
                  _unit: "percentUnit",
                  _value:
                    ((frame.top + frameH * 0.2) / unitNumber(master.height)) *
                    100,
                },
              },
              textStyleRange: [
                {
                  _obj: "textStyleRange",
                  from: 0,
                  to: text.length,
                  textStyle: {
                    _obj: "textStyle",
                    size: {
                      _unit: "pointsUnit",
                      _value: (sizePx * 72) / resolution,
                    },
                    color: { _obj: "RGBColor", red: 0, grain: 0, blue: 0 },
                  },
                },
              ],
            },
          },
        ],
        { synchronousExecution: true },
      );
      textLayer = master.activeLayers && master.activeLayers[0];
    }
    if (!textLayer) {
      throw new Error("無法建立文字圖層");
    }
    if (top && container !== master) {
      try {
        // 確保在同一個工作區域裡
        textLayer.move(top, constants.ElementPlacement.PLACEBEFORE);
      } catch (_error) {
        // 已在正確位置
      }
    }

    // 轉成智慧型物件
    await selectOnlyLayer(textLayer);
    await action.batchPlay(
      [{ _obj: "newPlacedLayer", _options: { dialogOptions: "dontDisplay" } }],
      {
        synchronousExecution: true,
      },
    );
    const placed = (master.activeLayers && master.activeLayers[0]) || textLayer;
    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "layer", _id: placed.id }],
          to: { _obj: "layer", name: newName },
        },
      ],
      { synchronousExecution: true },
    );
    try {
      placed.name = newName;
    } catch (_error) {
      // 已由 batchPlay 改名
    }

    // 水平置中、放在上方
    const b = boundsBox(placed);
    await translateLayer(
      placed,
      frame.left + (frameW - b.width) / 2 - b.left,
      frame.top + frameH * 0.15 - b.top,
    );
    await saveMasterDocument(master);
  }, "新增文字");
  return newName;
}

// ---------- 文字樣式（字型／樣式／大小／對齊／顏色，像 Photoshop 上方的文字列） ----------

const TEXT_ALIGNS = ["left", "center", "right"];

function textStyleOf(layer) {
  const item = layer.textItem;
  if (!item || !item.characterStyle) {
    throw new Error("這個版本的 Photoshop 讀不到文字樣式");
  }
  const cs = item.characterStyle;
  let color = "#000000";
  try {
    color = `#${String(cs.color.rgb.hexValue).toUpperCase()}`;
  } catch (_error) {
    // 讀不到顏色就當黑色
  }
  let align = "left";
  try {
    const value = String(item.paragraphStyle.justification).toLowerCase();
    align = value.includes("center")
      ? "center"
      : value.includes("right")
        ? "right"
        : "left";
  } catch (_error) {
    // 讀不到對齊就當靠左
  }
  let orientation = "horizontal";
  try {
    orientation = String(item.orientation).toLowerCase().includes("vertical")
      ? "vertical"
      : "horizontal";
  } catch (_error) {
    // 讀不到就當橫排
  }
  return {
    font: String(cs.font || ""),
    size: roundTo(unitNumber(cs.size), 2),
    color,
    align,
    orientation,
  };
}

// 直排時半形字（數字、英文、$ + 等）會被 Photoshop 橫躺：轉成全形才會直立；轉回橫排時換回半形
function toFullWidth(text) {
  return String(text)
    .replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
    .replace(/ /g, "\u3000");
}

function toHalfWidth(text) {
  return String(text)
    .replace(/[\uff01-\uff5e]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/\u3000/g, " ");
}

function sameText(a, b) {
  const norm = (value) =>
    String(value == null ? "" : value).replace(/\r\n?|\n/g, "\r");
  return norm(a) === norm(b);
}

// 只改跟目前不同的樣式：設定一次就會套到整段文字，原本混合的樣式會被統一
async function applyTextStyle(layer, style) {
  const item = layer.textItem;
  if (!item || !item.characterStyle) {
    throw new Error("這個版本的 Photoshop 無法修改文字樣式");
  }
  const cs = item.characterStyle;
  let current = {};
  try {
    current = textStyleOf(layer);
  } catch (_error) {
    // 讀不到就全部照設
  }
  if (style.font && style.font !== current.font) {
    cs.font = style.font;
  }
  if (style.size > 0 && !(Math.abs(style.size - current.size) < 0.01)) {
    cs.size = style.size;
  }
  if (
    style.color &&
    String(style.color).toUpperCase() !== String(current.color).toUpperCase()
  ) {
    const color = new app.SolidColor();
    color.rgb.hexValue = style.color.replace("#", "");
    cs.color = color;
  }
  if (style.align && style.align !== current.align && constants.Justification) {
    item.paragraphStyle.justification =
      constants.Justification[style.align.toUpperCase()];
  }
  if (style.orientation && style.orientation === current.orientation) {
    return; // 方向沒變
  }
  if (style.orientation === "vertical") {
    // 段落文字（固定大小的文字框）轉直排會照舊框的大小折行，每行只剩幾個字：先轉成點文字，只在換行處分行
    try {
      if (
        item.isParagraphText &&
        typeof item.convertToPointText === "function"
      ) {
        await item.convertToPointText();
      }
    } catch (_error) {
      // 不支援就維持原樣
    }
  }
  if (style.orientation) {
    // 橫排／直排
    let done = false;
    const value =
      constants.Orientation &&
      constants.Orientation[style.orientation.toUpperCase()];
    if (value !== undefined) {
      try {
        item.orientation = value;
        done = true;
      } catch (_error) {
        // 改用 batchPlay
      }
    }
    if (!done) {
      await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "textLayer", _id: layer.id }],
            to: {
              _obj: "textLayer",
              orientation: { _enum: "orientation", _value: style.orientation },
            },
          },
        ],
        { synchronousExecution: true },
      );
    }
  }
}

// 讀第一個文字圖層的樣式；圖層沒有文字回傳 null
async function readTextStyle(master, layerName, required, names) {
  let style = null;
  await runModal(async () => {
    style = await withLayerTexts(
      master,
      layerName,
      required,
      names,
      async (_doc, layers) => (layers.length ? textStyleOf(layers[0]) : null),
      false,
    );
  }, "讀取文字樣式");
  return style;
}

// 套用到圖層裡所有文字圖層並存檔
async function writeTextStyle(master, layerName, required, names, style) {
  await runModal(async () => {
    await withLayerTexts(
      master,
      layerName,
      required,
      names,
      async (_doc, layers) => {
        if (!layers.length) {
          throw new Error(`${layerName} 沒有文字`);
        }
        for (const layer of layers) {
          await applyTextStyle(layer, style);
        }
      },
      true,
    );
  }, "更新文字樣式");
}

function hexToRgb(hex) {
  const parsed = parseColor(hex);
  if (!parsed) {
    return null;
  }
  const value = parsed.hex.slice(1);
  return {
    red: parseInt(value.slice(0, 2), 16),
    green: parseInt(value.slice(2, 4), 16),
    blue: parseInt(value.slice(4, 6), 16),
  };
}

function rgbToHex(red, green, blue) {
  return `#${[red, green, blue]
    .map((n) =>
      Math.round(clampNumber(Number(n) || 0, 0, 255))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")
    .toUpperCase()}`;
}

// 打開 Photoshop 內建的檢色器；按取消回傳 null
async function pickColorInPhotoshop(hex) {
  const rgb = hexToRgb(hex) || { red: 0, green: 0, blue: 0 };
  let picked = null;
  await runModal(async () => {
    const result = await action.batchPlay(
      [
        {
          _obj: "showColorPicker",
          _target: [{ _ref: "application" }],
          context: "文字顏色",
          color: {
            _obj: "RGBColor",
            red: rgb.red,
            grain: rgb.green,
            blue: rgb.blue,
          },
        },
      ],
      {},
    );
    const first = result && result[0];
    picked = pickerColorToHex(first && (first.RGBFloatColor || first.color));
  }, "選擇顏色");
  return picked;
}

// 檢色器回傳的顏色依使用者選的模式不同（RGB／HSB／Lab／CMYK／灰階），統一轉成 #RRGGBB
function pickerColorToHex(color) {
  if (!color) {
    return null;
  }
  const n = (value) =>
    Number(value && typeof value === "object" ? value._value : value);
  const kind = String(color._obj || "").toLowerCase();
  if (Number.isFinite(n(color.red))) {
    return rgbToHex(
      n(color.red),
      n(color.grain !== undefined ? color.grain : color.green),
      n(color.blue),
    );
  }
  if (kind.startsWith("hsb") || Number.isFinite(n(color.brightness))) {
    const rgb = hsbToRgb(
      (((n(color.hue) % 360) + 360) % 360) / 360,
      n(color.saturation) / 100,
      n(color.brightness) / 100,
    );
    return rgbToHex(rgb[0], rgb[1], rgb[2]);
  }
  try {
    const solid = new app.SolidColor();
    if (Number.isFinite(n(color.luminance))) {
      solid.lab.l = n(color.luminance);
      solid.lab.a = n(color.a);
      solid.lab.b = n(color.b);
    } else if (Number.isFinite(n(color.cyan))) {
      solid.cmyk.cyan = n(color.cyan);
      solid.cmyk.magenta = n(color.magenta);
      solid.cmyk.yellow = n(color.yellowColor);
      solid.cmyk.black = n(color.black);
    } else if (Number.isFinite(n(color.gray))) {
      solid.gray.gray = n(color.gray);
    } else {
      return null;
    }
    return `#${String(solid.rgb.hexValue).toUpperCase()}`;
  } catch (_error) {
    return null;
  }
}

// 文字與樣式一起改、只存一次（轉向用）
async function writeTextsAndStyle(
  master,
  layerName,
  required,
  names,
  values,
  style,
) {
  await runModal(async () => {
    await withLayerTexts(
      master,
      layerName,
      required,
      names,
      async (_doc, layers) => {
        if (layers.length !== values.length) {
          throw new Error(`${layerName} 的文字圖層數量已改變，請重新雙擊編輯`);
        }
        for (let i = 0; i < layers.length; i++) {
          await writeLayerText(layers[i], values[i]);
          await applyTextStyle(layers[i], style);
        }
      },
      true,
    );
  }, "轉向");
}

// 字型清單：一次用 batchPlay 讀完（很快）；不行才逐一讀 app.fonts（每個屬性都要跟 Photoshop 來回，幾千個字型會很久）
let fontListPromise = null;

function loadFonts(onProgress) {
  if (!fontListPromise) {
    fontListPromise = readFontList(onProgress).catch((error) => {
      fontListPromise = null;
      throw error;
    });
  } else if (onProgress) {
    fontListPromise.then(() => onProgress(1));
  }
  return fontListPromise;
}

async function readFontList(onProgress) {
  const report = (ratio) => {
    if (onProgress) {
      onProgress(ratio);
    }
  };
  try {
    const fonts = await readFontListByBatchPlay();
    if (fonts.length) {
      report(1);
      return fonts;
    }
  } catch (_error) {
    // 改逐一讀
  }
  return readFontListByDom(report);
}

async function readFontListByBatchPlay() {
  const result = await action.batchPlay(
    [
      {
        _obj: "get",
        _target: [
          { _property: "fontList" },
          { _ref: "application", _enum: "ordinal", _value: "targetEnum" },
        ],
      },
    ],
    {},
  );
  const list = result && result[0] && result[0].fontList;
  if (!list || !Array.isArray(list.fontPostScriptName)) {
    return [];
  }
  const names = list.fontName || [];
  const styles = list.fontStyleName || [];
  const families = list.fontFamilyName || [];
  return list.fontPostScriptName.map((postScriptName, i) => {
    const style = String(styles[i] || "Regular");
    let family = String(families[i] || "");
    if (!family) {
      // 沒有字族名稱：從完整名稱去掉樣式（例如「Arial Bold」→「Arial」）
      const name = String(names[i] || postScriptName || "");
      family = name.endsWith(` ${style}`)
        ? name.slice(0, -style.length - 1)
        : name;
    }
    return { family, style, postScriptName: String(postScriptName || "") };
  });
}

const FONT_READ_CHUNK = 100;

async function readFontListByDom(report) {
  const out = [];
  try {
    const fonts = app.fonts || [];
    const total = fonts.length;
    for (let i = 0; i < total; i++) {
      const font = fonts[i];
      out.push({
        family: String(font.family || font.name || ""),
        style: String(font.style || "Regular"),
        postScriptName: String(font.postScriptName || font.name || ""),
      });
      if ((i + 1) % FONT_READ_CHUNK === 0) {
        report((i + 1) / total);
        await new Promise((resolve) => setTimeout(resolve, 0)); // 讓畫面更新進度
      }
    }
  } catch (_error) {
    // 讀不到字型清單：只能沿用目前字型
  }
  report(1);
  return out;
}

const FONT_WEIGHTS = [
  [100, "Thin"],
  [200, "ExtraLight"],
  [300, "Light"],
  [400, "Regular"],
  [500, "Medium"],
  [600, "SemiBold"],
  [700, "Bold"],
  [800, "ExtraBold"],
  [900, "Black"],
];

// 樣式名稱 → 粗細數字（100～900，跟 CSS font-weight 一樣）
function fontWeightOf(style) {
  const value = String(style || "")
    .toLowerCase()
    .replace(/[\s_-]/g, "");
  const w = value.match(/(?:^|[^a-z])w([1-9])(?![0-9])/);
  if (w) {
    return Number(w[1]) * 100; // 日文字型的 W3、W6…
  }
  const rules = [
    [/extralight|ultralight/, 200],
    [/extrabold|ultrabold/, 800],
    [/semibold|demibold|demi/, 600],
    [/thin|hairline/, 100],
    [/light/, 300],
    [/medium/, 500],
    [/black|heavy/, 900],
    [/bold/, 700],
  ];
  const hit = rules.find(([pattern]) => pattern.test(value));
  return hit ? hit[1] : 400;
}

// ---------- 顏色字串（#hex、rgb()、rgba()、hsl()、hsla()、hsb()、顏色名稱） ----------

const NAMED_COLORS = {
  black: "000000",
  white: "FFFFFF",
  red: "FF0000",
  green: "008000",
  lime: "00FF00",
  blue: "0000FF",
  yellow: "FFFF00",
  cyan: "00FFFF",
  aqua: "00FFFF",
  magenta: "FF00FF",
  fuchsia: "FF00FF",
  gray: "808080",
  grey: "808080",
  silver: "C0C0C0",
  maroon: "800000",
  olive: "808000",
  navy: "000080",
  purple: "800080",
  teal: "008080",
  orange: "FFA500",
  pink: "FFC0CB",
  brown: "A52A2A",
  gold: "FFD700",
};

// 回傳 { hex: "#RRGGBB", alpha: 0～1 }；看不懂回傳 null
function parseColor(input) {
  const text = String(input || "")
    .trim()
    .toLowerCase();
  if (!text) {
    return null;
  }
  if (NAMED_COLORS[text]) {
    return { hex: `#${NAMED_COLORS[text]}`, alpha: 1 };
  }
  const hexMatch = text.match(/^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    let digits = hexMatch[1];
    if (digits.length <= 4) {
      digits = digits
        .split("")
        .map((ch) => ch + ch)
        .join("");
    }
    const alpha = digits.length === 8 ? parseInt(digits.slice(6), 16) / 255 : 1;
    return { hex: `#${digits.slice(0, 6).toUpperCase()}`, alpha };
  }
  const fn = text.match(/^(rgba?|hsla?|hsb|hsv)\s*\(([^)]*)\)$/);
  if (!fn) {
    return null;
  }
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) {
    return null;
  }
  const num = (part) => parseFloat(part);
  if (parts.some((part) => !Number.isFinite(num(part)))) {
    return null;
  }
  const alphaOf = (part) => {
    if (part === undefined) {
      return 1;
    }
    const n = part.endsWith("%") ? num(part) / 100 : num(part);
    return clampNumber(n, 0, 1);
  };
  const percent = (part, scale) =>
    part.endsWith("%") ? (num(part) / 100) * scale : num(part);
  const alpha = alphaOf(parts[3]);
  if (fn[1].startsWith("rgb")) {
    const [r, g, b] = parts.slice(0, 3).map((part) => percent(part, 255));
    return { hex: rgbToHex(r, g, b), alpha };
  }
  const hue = (((num(parts[0]) % 360) + 360) % 360) / 360;
  const sat = clampNumber(
    parts[1].endsWith("%")
      ? num(parts[1]) / 100
      : num(parts[1]) > 1
        ? num(parts[1]) / 100
        : num(parts[1]),
    0,
    1,
  );
  const third = clampNumber(
    parts[2].endsWith("%")
      ? num(parts[2]) / 100
      : num(parts[2]) > 1
        ? num(parts[2]) / 100
        : num(parts[2]),
    0,
    1,
  );
  const rgb = fn[1].startsWith("hsl")
    ? hslToRgb(hue, sat, third)
    : hsbToRgb(hue, sat, third);
  return { hex: rgbToHex(rgb[0], rgb[1], rgb[2]), alpha };
}

function hslToRgb(h, s, l) {
  if (s === 0) {
    return [l * 255, l * 255, l * 255];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t) => {
    const x = (t + 1) % 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [channel(h + 1 / 3) * 255, channel(h) * 255, channel(h - 1 / 3) * 255];
}

function hsbToRgb(h, s, v) {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  const [r, g, b] = [
    [v, t, p],
    [q, v, p],
    [p, v, t],
    [p, q, v],
    [t, p, v],
    [v, p, q],
  ][i % 6];
  return [r * 255, g * 255, b * 255];
}

// 複製圖層（放在原圖層正上方）並存檔；新名稱＝去掉結尾數字＋下一個沒用過的號碼（$SUBTEXT1 → $SUBTEXT2）
async function duplicateLayerInMaster(master, layerName, required, names) {
  let newName = "";
  await runModal(async () => {
    app.activeDocument = master;
    const container = getMcdSourceContainer(master, required, names);
    const layer = findNamedLayer(container, layerName);
    if (!layer) {
      throw new Error(`找不到圖層 ${layerName}`);
    }
    const existing = allLayerNamesIn(master);
    const base = layerName.replace(/\d+$/, "");
    let n = 2;
    while (existing.has(`${base}${n}`)) {
      n += 1;
    }
    newName = `${base}${n}`;
    let copy = null;
    if (typeof layer.duplicate === "function") {
      copy = await layer.duplicate();
    }
    if (copy) {
      copy.name = newName;
    } else {
      await selectOnlyLayer(layer);
      await action.batchPlay(
        [
          {
            _obj: "duplicate",
            _target: [{ _ref: "layer", _id: layer.id }],
            name: newName,
          },
        ],
        { synchronousExecution: true },
      );
    }
    await saveMasterDocument(master);
  }, "複製圖層");
  return newName;
}

// ---------- 預覽格線（等分參考線；存在這台電腦，兩個分頁共用） ----------

const GRID_SETTINGS_KEY = "bannerResizer.grid";
const GRID_MAX_LINES = 50;
const DEFAULT_GRID = { vertical: 9, horizontal: 9, visible: false };

// ---------- 智慧參考線（拖曳時的黃線）：Resize、AI面板的圖層重製共用；位置都是畫布的 % ----------
const SNAP_PX = 5; // 距離幾個螢幕像素內就吸附
const GUIDE_COLOR = "#ffd400";

// 圖層的三條線（起點、中心、終點）中，離某個對齊目標最近的；回傳要補的位移
function nearestSnap(start, size, targets, threshold) {
  const edges = [start, start + size / 2, start + size];
  let best = null;
  for (const target of targets) {
    for (const edge of edges) {
      const delta = target.at - edge;
      if (
        Math.abs(delta) <= threshold &&
        (!best || Math.abs(delta) < Math.abs(best.delta))
      ) {
        best = { delta, at: target.at };
      }
    }
  }
  return best;
}

// 吸附後，所有剛好對齊的線都畫出來（例如同時對齊畫布中線和另一個圖層的中心）
function matchedLines(start, size, targets, tolerance = 0.05) {
  const edges = [start, start + size / 2, start + size];
  const lines = [];
  for (const target of targets) {
    if (
      edges.some((edge) => Math.abs(target.at - edge) <= tolerance) &&
      !lines.includes(target.at)
    ) {
      lines.push(target.at);
    }
  }
  return lines;
}

// 畫出黃線；guides：重複使用的線（呼叫的人保存）；w、h：預覽區大小
function drawSnapGuides(stage, guides, xs, ys, w, h) {
  const wanted = [
    ...xs.map((at) => ({ vertical: true, at })),
    ...ys.map((at) => ({ vertical: false, at })),
  ];
  while (guides.length < wanted.length) {
    const line = document.createElement("div");
    line.className = "snap-guide";
    line.style.position = "absolute";
    line.style.background = GUIDE_COLOR;
    line.style.pointerEvents = "none";
    line.style.zIndex = "9999";
    guides.push(line);
  }
  guides.forEach((line, index) => {
    const item = wanted[index];
    if (line.parentNode !== stage) {
      stage.appendChild(line); // 預覽重畫後要重新放回
    }
    if (!item) {
      line.style.display = "none";
      return;
    }
    line.style.display = "block";
    if (item.vertical) {
      const x = Math.round((Math.min(100, Math.max(0, item.at)) / 100) * w);
      line.style.left = `${Math.min(x, w - 1)}px`;
      line.style.top = "0px";
      line.style.width = "1px";
      line.style.height = `${h}px`;
    } else {
      const y = Math.round((Math.min(100, Math.max(0, item.at)) / 100) * h);
      line.style.left = "0px";
      line.style.top = `${Math.min(y, h - 1)}px`;
      line.style.width = `${w}px`;
      line.style.height = "1px";
    }
  });
}

function hideSnapGuides(guides) {
  guides.forEach((line) => {
    line.style.display = "none";
  });
}

// 把格線畫進預覽區（Resize、AI面板的圖層重製共用）；anchor：畫在這個元素下面（選取框），沒有就放最後
function drawGridLines(stage, grid, anchor, width, height) {
  const addLine = (vertical, percent) => {
    const line = document.createElement("div");
    line.className = `preview-grid-line ${vertical ? "is-vertical" : "is-horizontal"}`;
    line.style[vertical ? "left" : "top"] = `${percent}%`;
    // 在所有圖層之上、選取框之下（圖層的 z-index 會隨層級變大，所以用固定的高值）
    line.style.zIndex = String(GRID_Z_INDEX);
    if (anchor) {
      stage.insertBefore(line, anchor);
    } else {
      stage.appendChild(line);
    }
  };
  for (let i = 1; i <= grid.vertical; i++) {
    addLine(true, (i * 100) / (grid.vertical + 1));
  }
  for (let i = 1; i <= grid.horizontal; i++) {
    addLine(false, (i * 100) / (grid.horizontal + 1));
  }
  // UXP 裡有些圖片會蓋過邊框畫的線；圖片之間的上下一定照 DOM 順序，
  // 所以再疊一張畫好格線的 SVG 圖，放在所有圖層圖片之後，線就一定在圖層上面
  const w = Math.max(Math.round(width), 1);
  const h = Math.max(Math.round(height), 1);
  const lines = [];
  for (let i = 1; i <= grid.vertical; i++) {
    const x = Math.round((i * w) / (grid.vertical + 1)) + 0.5;
    lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${h}"/>`);
  }
  for (let i = 1; i <= grid.horizontal; i++) {
    const y = Math.round((i * h) / (grid.horizontal + 1)) + 0.5;
    lines.push(`<line x1="0" y1="${y}" x2="${w}" y2="${y}"/>`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><g stroke="#3ee6f0" stroke-width="1">${lines.join("")}</g></svg>`;
  const image = document.createElement("img");
  image.className = "preview-grid-image";
  image.src = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  image.style.zIndex = String(GRID_Z_INDEX);
  if (anchor) {
    stage.insertBefore(image, anchor);
  } else {
    stage.appendChild(image);
  }
}

// key：圖層重製的格線另外存，不影響 Resize
function readGridSettings(key = GRID_SETTINGS_KEY) {
  try {
    const raw = JSON.parse(localStorage.getItem(key)) || {};
    const clampLines = (n, fallback) =>
      Number.isInteger(n) && n >= 0 && n <= GRID_MAX_LINES ? n : fallback;
    return {
      vertical: clampLines(raw.vertical, DEFAULT_GRID.vertical),
      horizontal: clampLines(raw.horizontal, DEFAULT_GRID.horizontal),
      visible: raw.visible === true,
    };
  } catch (_error) {
    return { ...DEFAULT_GRID };
  }
}

const SIZE_LABELS_KEY = "bannerResizer.sizeLabels";

// 預覽「邊界線」：預設關，手動勾選才顯示（這台電腦記住）
const OUTLINES_KEY = "bannerResizer.outlines";

function readOutlinesVisible() {
  try {
    return localStorage.getItem(OUTLINES_KEY) === "1";
  } catch (_error) {
    return false;
  }
}

function writeOutlinesVisible(visible) {
  try {
    localStorage.setItem(OUTLINES_KEY, visible ? "1" : "0");
  } catch (_error) {
    // 記不住就下次再勾
  }
}

function readSizeLabelsVisible() {
  try {
    return localStorage.getItem(SIZE_LABELS_KEY) === "1";
  } catch (_error) {
    return false;
  }
}

function writeSizeLabelsVisible(visible) {
  try {
    localStorage.setItem(SIZE_LABELS_KEY, visible ? "1" : "0");
  } catch (_error) {
    // 存不了就只在這次使用
  }
}

function writeGridSettings(settings, key = GRID_SETTINGS_KEY) {
  try {
    localStorage.setItem(key, JSON.stringify(settings));
  } catch (_error) {
    // 存不了就只在這次使用
  }
}

// ---------- 分頁與面板 ----------

const RESIZE_MODE = {
  kind: "resize",
  templates: () => moduleStore.templates,
  // 不檢查必要圖層：PSD 裡有哪些 $ 圖層就用哪些
  required: () => [],
  layerNames: () => MCD_SMART_LAYER_NAMES,
  positionNames: () => MCD_POSITION_ELEMENT_NAMES,
  editableNames: () => EDITABLE_ELEMENT_NAMES,
  validMaster: validMasterOrNull,
  masterProblem: dollarMasterProblem,
  // 內建樣板，寬度依 MCD-SMART 比例基準換算
  initialValues: initialValuesForDocument,
  onMaster: captureReferenceIfNeeded,
};

const APPLY_MODE = {
  kind: "apply",
  templates: () => moduleStore.applyTemplates,
  required: applyRequiredLayers,
  layerNames: applyLayerNames,
  positionNames: applyPositionNames,
  // 面板「圖層」下拉＝圖層清單的順序
  editableNames: applyLayerNames,
  validMaster: validApplyMasterOrNull,
  masterProblem: applyMasterProblem,
  // 套圖的預設版面＝PSD 原稿的位置與大小
  initialValues: applyInitialValues,
  onMaster: async () => {},
};

const workspaces = {
  resize: createResizeWorkspace(
    document.querySelector('[data-workspace="resize"]'),
    RESIZE_MODE,
  ),
  apply: createResizeWorkspace(
    document.querySelector('[data-workspace="apply"]'),
    APPLY_MODE,
  ),
};
const START_TAB_KEY = "bannerResizer.startTab";

function readStartTab() {
  try {
    const saved = localStorage.getItem(START_TAB_KEY);
    return saved === "apply" ? "apply" : "resize";
  } catch (_error) {
    return "resize";
  }
}

// 啟動畫面的「Resize／套圖」選擇：決定按「開始執行」後預選哪個分頁，並記住上次的選擇
let activeTab = readStartTab();
const startModePicker = document.getElementById("start-mode-picker");
fillPicker(startModePicker, ["Resize", "套圖"]);
setPickerIndex(startModePicker, activeTab === "apply" ? 1 : 0);
startModePicker.addEventListener("change", (event) => {
  activeTab = readPickerIndex(event) === 1 ? "apply" : "resize";
  try {
    localStorage.setItem(START_TAB_KEY, activeTab);
  } catch (_error) {
    // 記不住就每次預設 Resize
  }
});

function selectTab(name) {
  activeTab = name;
  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.classList.toggle(
      "is-active",
      button.getAttribute("data-tab") === name,
    );
  });
  Object.keys(workspaces).forEach((key) => {
    workspaces[key].root.style.display = key === name ? "block" : "none";
  });
  workspaces[name].show();
}

document.querySelectorAll("[data-tab]").forEach((button) => {
  button.addEventListener("click", () => {
    selectTab(button.getAttribute("data-tab"));
  });
});

function updateModuleFolderLabel() {
  const label = document.getElementById("module-folder-label");
  label.textContent = moduleStore.folder
    ? `資料夾：${moduleStore.folder.nativePath}`
    : "資料夾：尚未選擇（儲存時會詢問）";
}

onModuleStoreChanged(updateModuleFolderLabel);

// ---------- module.json 編輯視窗 ----------

/**
 * 驗證使用者改寫的 JSON：需為 { "templates": [...] }，每個模板要有不重複的名稱。
 * 數值欄位經 normalizeTemplate 補齊，錯誤時丟出可讀的訊息。
 */
function parseModuleJsonText(text) {
  let data;
  try {
    data = unpackModuleData(JSON.parse(text));
  } catch (error) {
    throw new Error(`JSON 格式錯誤：${error.message}`);
  }
  if (!Array.isArray(data.templates)) {
    throw new Error(
      '最外層需為 { "resize": { "templates": [ ... ] }, "image-set": [ ... ] }',
    );
  }
  const names = new Set();
  const templates = data.templates.map((raw, index) => {
    const template = normalizeTemplate(raw);
    if (!template || !template.name) {
      throw new Error(`第 ${index + 1} 個模板缺少 name`);
    }
    if (names.has(template.name)) {
      throw new Error(`模板名稱重複：${template.name}`);
    }
    names.add(template.name);
    return template;
  });
  const applyNames = new Set();
  const applyTemplates = (
    Array.isArray(data.applyTemplates) ? data.applyTemplates : []
  ).map((raw, index) => {
    const template = normalizeApplyTemplate(raw);
    if (!template || !template.name) {
      throw new Error(`image-set 第 ${index + 1} 個模板缺少 name`);
    }
    if (applyNames.has(template.name)) {
      throw new Error(`套圖模板名稱重複：${template.name}`);
    }
    applyNames.add(template.name);
    return template;
  });
  return {
    templates,
    applyTemplates,
    applyLayers: normalizeApplyLayers(data.applyLayers),
    applyRequiredLayers: normalizeRequiredLayers(
      data.applyRequiredLayers,
      normalizeApplyLayers(data.applyLayers),
    ),
    reference: normalizeReference(data.reference),
  };
}

const jsonEditor = {
  dialog: document.getElementById("json-editor-dialog"),
  text: document.getElementById("json-editor-text"),
  error: document.getElementById("json-editor-error"),
  editView: document.getElementById("json-editor-edit-view"),
  confirmView: document.getElementById("json-editor-confirm-view"),
  pending: null,
};

function showJsonEditorView(confirm) {
  jsonEditor.editView.style.display = confirm ? "none" : "block";
  jsonEditor.confirmView.style.display = confirm ? "block" : "none";
}

async function openJsonEditor() {
  await ensureModuleStore();
  // 面板上尚未寫回的欄位先寫進資料，編輯視窗才會看到最新數值
  Object.keys(workspaces).forEach((key) => workspaces[key].commit());
  jsonEditor.text.value = serializeModuleFile();
  jsonEditor.error.textContent = "";
  jsonEditor.pending = null;
  showJsonEditorView(false);
  showDialog(jsonEditor.dialog, "編輯 module.json", {
    resize: "both",
    size: { width: 640, height: 540 },
  });
}

document
  .getElementById("btn-edit-module-json")
  .addEventListener("click", openJsonEditor);

document.getElementById("btn-json-cancel").addEventListener("click", () => {
  jsonEditor.dialog.close("cancel");
});

document.getElementById("btn-json-save").addEventListener("click", () => {
  try {
    jsonEditor.pending = parseModuleJsonText(jsonEditor.text.value);
  } catch (error) {
    jsonEditor.error.textContent = error.message || String(error);
    return;
  }
  jsonEditor.error.textContent = "";
  showJsonEditorView(true);
});

document
  .getElementById("btn-json-confirm-cancel")
  .addEventListener("click", () => {
    jsonEditor.pending = null;
    showJsonEditorView(false);
  });

document
  .getElementById("btn-json-confirm-ok")
  .addEventListener("click", async () => {
    const pending = jsonEditor.pending;
    if (!pending) {
      return;
    }
    const previous = {
      templates: moduleStore.templates,
      applyTemplates: moduleStore.applyTemplates,
      applyLayers: moduleStore.applyLayers,
      applyRequiredLayers: moduleStore.applyRequiredLayers,
      reference: moduleStore.reference,
    };
    moduleStore.templates = pending.templates;
    moduleStore.applyTemplates = pending.applyTemplates;
    moduleStore.applyLayers = pending.applyLayers;
    moduleStore.applyRequiredLayers = pending.applyRequiredLayers;
    moduleStore.reference = pending.reference;
    try {
      await saveModuleStore();
    } catch (error) {
      moduleStore.templates = previous.templates;
      moduleStore.applyTemplates = previous.applyTemplates;
      moduleStore.applyLayers = previous.applyLayers;
      moduleStore.applyRequiredLayers = previous.applyRequiredLayers;
      moduleStore.reference = previous.reference;
      jsonEditor.error.textContent = `寫入失敗：${error.message || error}`;
      showJsonEditorView(false);
      return;
    }
    jsonEditor.pending = null;
    jsonEditor.dialog.close("save");
    notifyModuleStoreChanged(null);
    await showToast("已儲存 module.json");
  });

async function openResizeSettingsPanel() {
  await ensureModuleStore();

  // 一開始兩個分頁都是空的，不帶入 Photoshop 裡已開啟的檔案；PSD 一律由「上傳.psd」帶入
  workspaces.resize.open(null, EMPTY_STATUS);
  workspaces.apply.open(null, EMPTY_STATUS);
  updateModuleFolderLabel();
  document.getElementById("btn-resize-1200x629").style.display = "none";
  document.getElementById("start-screen").style.display = "none";
  document.getElementById("resize-settings-panel").style.display = "block";
  selectTab(activeTab);
}

document.getElementById("btn-resize-1200x629").addEventListener("click", () => {
  openWorkspaceOnce();
});

let workspaceOpening = null;
function openWorkspaceOnce() {
  if (!workspaceOpening) {
    workspaceOpening = openResizeSettingsPanel().finally(() => {
      workspaceOpening = null;
    });
  }
  return workspaceOpening;
}

// 外掛一開啟就直接進 Resize 面板（startup.js 在所有程式載入後呼叫）。
// 還沒選過存取資料夾（第一次用），或開啟失敗：顯示「開始執行」，由使用者按了才跳選資料夾的視窗
window.startResizePanel = async () => {
  try {
    if (moduleStore.ready || (await restoreModuleFolder())) {
      activeTab = "resize"; // 固定從 Resize 開始，要套圖再點上方分頁
      await openWorkspaceOnce();
      return;
    }
  } catch (_error) {
    // 改顯示「開始執行」
  }
  document.getElementById("btn-resize-1200x629").style.display = "";
  document.getElementById("start-screen").style.display = "";
};

// 給 claude.js（AI工具）：匯入前確定 Resize 工作區已經開好——
// 還在啟動畫面就等同按「開始執行」（會先載入 module.json），停在「套圖」分頁就切回 Resize
window.openResizeWorkspace = async () => {
  const panel = document.getElementById("resize-settings-panel");
  if (!panel || panel.style.display !== "block") {
    activeTab = "resize";
    await openWorkspaceOnce();
  } else if (activeTab !== "resize") {
    selectTab("resize");
  }
  await ensureModuleStore();
};

document
  .getElementById("btn-change-module-folder")
  .addEventListener("click", async () => {
    await changeModuleFolder();
    updateModuleFolderLabel();
  });

document
  .getElementById("btn-upload-real-material")
  .addEventListener("click", () => uploadRealMaterial());
document
  .getElementById("btn-use-active-psd")
  .addEventListener("click", applyActivePsd);
["cancel", "confirm"].forEach((value) => {
  document
    .getElementById(`btn-export-bare-${value}`)
    .addEventListener("click", () => document.getElementById("export-bare-dialog").close(value));
});
document
  .getElementById("btn-clear-real-material")
  .addEventListener("click", clearRealMaterial);
document
  .getElementById("btn-blackout-real-material")
  .addEventListener("click", toggleRealMaterialBlackout);
(() => {
  const dialog = document.getElementById("import-master-dialog");
  [
    ["btn-import-master-pick", "pick"],
    ["btn-import-master-build", "build"],
  ].forEach(([id, value]) => {
    const button = document.getElementById(id);
    if (dialog && button) {
      button.addEventListener("click", () => dialog.close(value));
    }
  });
})();
(() => {
  const dialog = document.getElementById("kv-ratio-dialog");
  const cancel = document.getElementById("btn-kv-ratio-cancel");
  const ok = document.getElementById("btn-kv-ratio-ok");
  if (dialog && cancel && ok) {
    cancel.addEventListener("click", () => dialog.close("cancel"));
    ok.addEventListener("click", () => dialog.close("confirm"));
  }
})();
(() => {
  const dialog = document.getElementById("missing-layers-dialog");
  const skip = document.getElementById("btn-missing-layers-skip");
  const apply = document.getElementById("btn-missing-layers-apply");
  if (dialog && skip && apply) {
    skip.addEventListener("click", () => dialog.close("cancel"));
    apply.addEventListener("click", () => dialog.close("confirm"));
  }
})();

const btnOpenCsv = document.getElementById("btn-open-csv");
const btnGenBanner1 = document.getElementById("btn-gen-banner1");

btnOpenCsv &&
  btnOpenCsv.addEventListener("click", async () => {
    try {
      const text = await readCsvText();
      if (text === null) {
        return;
      }

      const jobs = parseCsvJobs(text);
      if (!jobs.length) {
        await app.showAlert(
          "CSV 中找不到有效資料。第一欄需為尺寸（例如 300x300）。",
        );
        return;
      }

      await createArtboardDocumentFromCsvJobs(jobs);
    } catch (error) {
      await app.showAlert(`開檔失敗：${error.message || error}`);
    }
  });

btnGenBanner1 &&
  btnGenBanner1.addEventListener("click", async () => {
    const master = app.activeDocument;
    if (!master) {
      await app.showAlert("請先開啟帶有標準圖層命名的 PSD 母版。");
      return;
    }

    let sourceLayers;
    try {
      sourceLayers = requireBannerLayers(master);
    } catch (error) {
      await app.showAlert(error.message || String(error));
      return;
    }

    try {
      const text = await readCsvText("input-banner-csv");
      if (text === null) {
        return;
      }

      const jobs = parseCsvSizes(text);
      if (!jobs.length) {
        await app.showAlert("CSV 中找不到尺寸（例如 300x300）。");
        return;
      }

      const masterSize = {
        width: unitNumber(master.width),
        height: unitNumber(master.height),
      };

      const errors = [];
      for (const job of jobs) {
        try {
          // 同一 modal 內完成「開檔 + 排版」，避免巢狀 executeAsModal 讓後續尺寸中斷
          await core.executeAsModal(
            async () => {
              const newDoc = await createBannerCanvasFromMaster(
                master,
                sourceLayers,
                job.width,
                job.height,
              );
              await applyBannerLayout(
                newDoc,
                job.width,
                job.height,
                masterSize,
              );
            },
            { commandName: `產製 ${job.width}x${job.height}` },
          );
        } catch (error) {
          errors.push(`${job.width}x${job.height}：${error.message || error}`);
        }
      }

      if (errors.length) {
        await app.showAlert(`部分尺寸失敗：\n${errors.join("\n")}`);
      }
    } catch (error) {
      await app.showAlert(`Banner 產製失敗：${error.message || error}`);
    }
  });

// 面板開好後先在背景讀字型清單，第一次按「編輯」就不用等
setTimeout(() => {
  loadFonts().catch(() => {});
}, 2000);
