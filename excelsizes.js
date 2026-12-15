// 上傳 Excel（.xlsx）比對尺寸：讀出「尺寸」欄的所有尺寸，跟現有尺寸模組比對
//   - 已有模組（名稱開頭「寬x高」一樣）→ 符合情況四
//   - 還沒有模組 → 需要 Prompt 新增模組
// 需要 index.js 的 moduleStore、ensureModuleStore、localFileSystem、formats、openDialogCount、releaseDialog
(function () {
  "use strict";

  // ===================== 解 zip（.xlsx 就是 zip） =====================

  const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function buildHuffman(lengths) {
    const count = new Uint16Array(16);
    const symbol = new Uint16Array(lengths.length);
    for (let i = 0; i < lengths.length; i++) {
      count[lengths[i]]++;
    }
    count[0] = 0;
    const offs = new Uint16Array(16);
    for (let i = 1; i < 15; i++) {
      offs[i + 1] = offs[i] + count[i];
    }
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i]) {
        symbol[offs[lengths[i]]++] = i;
      }
    }
    return { count, symbol };
  }

  let fixedTables = null;
  function getFixedTables() {
    if (!fixedTables) {
      const lit = new Uint8Array(288);
      lit.fill(8, 0, 144);
      lit.fill(9, 144, 256);
      lit.fill(7, 256, 280);
      lit.fill(8, 280, 288);
      const dist = new Uint8Array(30).fill(5);
      fixedTables = { lit: buildHuffman(lit), dist: buildHuffman(dist) };
    }
    return fixedTables;
  }

  // raw deflate 解壓（zip 的 method 8）；size：解壓後大小（zip 標頭有寫）
  function inflateRaw(src, size) {
    let out = new Uint8Array(Math.max(size || 0, 1024));
    let outPos = 0;
    let pos = 0;
    let bitBuf = 0;
    let bitCnt = 0;

    function ensure(n) {
      if (outPos + n > out.length) {
        const bigger = new Uint8Array(Math.max(out.length * 2, outPos + n));
        bigger.set(out);
        out = bigger;
      }
    }
    function bits(n) {
      while (bitCnt < n) {
        if (pos >= src.length) {
          throw new Error("壓縮資料不完整");
        }
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
      const value = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return value;
    }
    function decode(h) {
      let code = 0;
      let first = 0;
      let index = 0;
      for (let len = 1; len < 16; len++) {
        code |= bits(1);
        const c = h.count[len];
        if (code - c < first) {
          return h.symbol[index + (code - first)];
        }
        index += c;
        first += c;
        first <<= 1;
        code <<= 1;
      }
      throw new Error("壓縮資料格式錯誤");
    }
    function codes(lit, dist) {
      for (;;) {
        let sym = decode(lit);
        if (sym < 256) {
          ensure(1);
          out[outPos++] = sym;
        } else if (sym === 256) {
          return;
        } else {
          sym -= 257;
          if (sym >= 29) {
            throw new Error("壓縮資料格式錯誤");
          }
          const len = LEN_BASE[sym] + bits(LEN_EXTRA[sym]);
          const dsym = decode(dist);
          const d = DIST_BASE[dsym] + bits(DIST_EXTRA[dsym]);
          if (d > outPos) {
            throw new Error("壓縮資料格式錯誤");
          }
          ensure(len);
          for (let i = 0; i < len; i++) {
            out[outPos] = out[outPos - d];
            outPos++;
          }
        }
      }
    }

    let last = 0;
    while (!last) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitBuf = 0;
        bitCnt = 0;
        const len = src[pos] | (src[pos + 1] << 8);
        pos += 4;
        ensure(len);
        out.set(src.subarray(pos, pos + len), outPos);
        pos += len;
        outPos += len;
      } else if (type === 1) {
        const t = getFixedTables();
        codes(t.lit, t.dist);
      } else if (type === 2) {
        const nlen = bits(5) + 257;
        const ndist = bits(5) + 1;
        const ncode = bits(4) + 4;
        const clens = new Uint8Array(19);
        for (let i = 0; i < ncode; i++) {
          clens[CLEN_ORDER[i]] = bits(3);
        }
        const clh = buildHuffman(clens);
        const lengths = new Uint8Array(nlen + ndist);
        let i = 0;
        while (i < nlen + ndist) {
          const sym = decode(clh);
          if (sym < 16) {
            lengths[i++] = sym;
          } else {
            let repeat = 0;
            let value = 0;
            if (sym === 16) {
              if (!i) {
                throw new Error("壓縮資料格式錯誤");
              }
              value = lengths[i - 1];
              repeat = 3 + bits(2);
            } else if (sym === 17) {
              repeat = 3 + bits(3);
            } else {
              repeat = 11 + bits(7);
            }
            while (repeat-- && i < nlen + ndist) {
              lengths[i++] = value;
            }
          }
        }
        codes(buildHuffman(lengths.subarray(0, nlen)), buildHuffman(lengths.subarray(nlen)));
      } else {
        throw new Error("壓縮資料格式錯誤");
      }
    }
    return out.subarray(0, outPos);
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== "undefined") {
      try {
        return new TextDecoder("utf-8").decode(bytes);
      } catch (_error) {
        // 改用下面的
      }
    }
    let s = "";
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i++];
      let cp = b;
      if (b >= 0xf0) {
        cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      } else if (b >= 0xe0) {
        cp = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      } else if (b >= 0xc0) {
        cp = ((b & 31) << 6) | (bytes[i++] & 63);
      }
      s += String.fromCodePoint(cp);
    }
    return s;
  }

  // 回傳 { 檔名: () => 文字 }（用到才解壓）
  function readZip(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      throw new Error("不是 .xlsx 檔（讀不到 zip 結構）");
    }
    const total = view.getUint16(eocd + 10, true);
    let p = view.getUint32(eocd + 16, true);
    const entries = {};
    for (let n = 0; n < total; n++) {
      if (view.getUint32(p, true) !== 0x02014b50) {
        break;
      }
      const method = view.getUint16(p + 10, true);
      const compSize = view.getUint32(p + 20, true);
      const size = view.getUint32(p + 24, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const local = view.getUint32(p + 42, true);
      const name = utf8Decode(bytes.subarray(p + 46, p + 46 + nameLen));
      entries[name] = () => {
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = bytes.subarray(start, start + compSize);
        if (method === 0) {
          return utf8Decode(data);
        }
        if (method === 8) {
          return utf8Decode(inflateRaw(data, size));
        }
        throw new Error(`不支援的壓縮方式（${method}）`);
      };
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  // ===================== 讀 xlsx =====================

  function decodeXml(text) {
    return String(text)
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(parseInt(d, 10)))
      .replace(/&amp;/g, "&");
  }

  function attrsOf(tag) {
    const attrs = {};
    tag.replace(/([\w:]+)\s*=\s*"([^"]*)"/g, (_m, key, value) => {
      attrs[key] = decodeXml(value);
      return "";
    });
    return attrs;
  }

  // 一段 <si> / <is> 裡的文字（略過注音 <rPh>）
  function richText(xml) {
    const clean = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
    let text = "";
    clean.replace(/<t\b[^>]*>([\s\S]*?)<\/t>/g, (_m, t) => {
      text += decodeXml(t);
      return "";
    });
    return text;
  }

  function resolvePath(target) {
    const t = target.replace(/^\//, "");
    return t.startsWith("xl/") ? t : `xl/${t}`;
  }

  // 回傳 [{ name, hidden, cells: [{ col, row, text }] }]
  function readWorkbook(buffer) {
    const zip = readZip(buffer);
    const read = (path) => (zip[path] ? zip[path]() : "");
    const workbook = read("xl/workbook.xml");
    if (!workbook) {
      throw new Error("不是 .xlsx 檔（沒有 workbook.xml）");
    }
    const rels = {};
    (read("xl/_rels/workbook.xml.rels").match(/<Relationship\b[^>]*>/g) || []).forEach((tag) => {
      const a = attrsOf(tag);
      rels[a.Id] = a.Target;
    });
    const shared = [];
    (read("xl/sharedStrings.xml").match(/<si\b[\s\S]*?<\/si>/g) || []).forEach((si) => shared.push(richText(si)));

    return (workbook.match(/<sheet\b[^>]*>/g) || []).map((tag) => {
      const a = attrsOf(tag);
      const target = rels[a["r:id"]];
      const xml = target ? read(resolvePath(target)) : "";
      const cells = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let m;
      while ((m = cellRe.exec(xml))) {
        const ca = attrsOf(m[1]);
        const body = m[2] || "";
        const ref = /^([A-Z]+)(\d+)$/.exec(ca.r || "");
        if (!ref) {
          continue;
        }
        let text = "";
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (ca.t === "s") {
          text = v ? shared[parseInt(v[1], 10)] || "" : "";
        } else if (ca.t === "inlineStr") {
          text = richText(body);
        } else {
          text = v ? decodeXml(v[1]) : "";
        }
        if (text !== "") {
          cells.push({ col: ref[1], row: parseInt(ref[2], 10), text });
        }
      }
      return { name: a.name || "", hidden: a.state === "hidden" || a.state === "veryHidden", cells };
    });
  }

  // ===================== 尺寸 =====================

  const SIZE_RE = /(\d{2,5})\s*[xX×*＊✕]\s*(\d{2,5})/g;
  const MODULE_SIZE_RE = /^\s*(\d{2,5})\s*[xX×*＊✕]\s*(\d{2,5})/;

  // 一格文字裡的所有尺寸（括號裡的說明不算，例如「2560x960 (安全範圍為2560x668)」只算 2560x960）
  function sizesInText(text) {
    const clean = String(text).replace(/\([^)]*\)|（[^）]*）/g, " ");
    const out = [];
    let m;
    SIZE_RE.lastIndex = 0;
    while ((m = SIZE_RE.exec(clean))) {
      out.push({ w: parseInt(m[1], 10), h: parseInt(m[2], 10), raw: m[0].replace(/\s+/g, "") });
    }
    return out;
  }

  // 每個分頁：找標題有「尺寸」的欄，往下收集所有尺寸（不重複，照出現順序）
  function sizesOfSheet(sheet) {
    const header = sheet.cells
      .filter((c) => /尺寸/.test(c.text) && !sizesInText(c.text).length)
      .sort((a, b) => a.row - b.row)[0];
    if (!header) {
      return [];
    }
    const seen = new Set();
    const sizes = [];
    sheet.cells
      .filter((c) => c.col === header.col && c.row > header.row)
      .sort((a, b) => a.row - b.row)
      .forEach((c) =>
        sizesInText(c.text).forEach((size) => {
          const key = `${size.w}x${size.h}`;
          if (!seen.has(key)) {
            seen.add(key);
            sizes.push(size);
          }
        }),
      );
    return sizes;
  }

  function moduleSizeKey(name) {
    const m = MODULE_SIZE_RE.exec(String(name || ""));
    return m ? `${parseInt(m[1], 10)}x${parseInt(m[2], 10)}` : null;
  }

  // 寬、高各差幾 px 以內也算符合（例如 Excel 寫 1200x629、模組是 1200 x 628）
  const SIZE_TOLERANCE_PX = 2;

  function compareWithModules(sizes) {
    const byKey = new Map();
    (moduleStore.templates || []).forEach((template) => {
      const key = moduleSizeKey(template && template.name);
      if (key) {
        if (!byKey.has(key)) {
          byKey.set(key, []);
        }
        byKey.get(key).push(template.name);
      }
    });
    const sizeOf = (key) => key.split("x").map((n) => parseInt(n, 10));
    const matched = [];
    const missing = [];
    sizes.forEach((size) => {
      const exact = byKey.get(`${size.w}x${size.h}`);
      if (exact) {
        matched.push({ ...size, modules: exact, diff: 0 });
        return;
      }
      // 沒有完全一樣的：找寬高差最小、而且都在容許範圍內的模組
      let best = null;
      byKey.forEach((modules, key) => {
        const [w, h] = sizeOf(key);
        const dw = Math.abs(w - size.w);
        const dh = Math.abs(h - size.h);
        if (dw <= SIZE_TOLERANCE_PX && dh <= SIZE_TOLERANCE_PX && (!best || dw + dh < best.diff)) {
          best = { modules, diff: dw + dh, dw, dh };
        }
      });
      if (best) {
        matched.push({ ...size, ...best });
      } else {
        missing.push({ ...size, modules: [], diff: 0 });
      }
    });
    return { matched, missing };
  }

  // 「差 1px」「寬差 1px、高差 2px」
  function diffText(size) {
    if (size.dw && size.dh) {
      return size.dw === size.dh ? `寬高各差 ${size.dw}px` : `寬差 ${size.dw}px、高差 ${size.dh}px`;
    }
    return `差 ${size.dw || size.dh}px`;
  }

  // 給測試用
  window.__excelSizes = { readWorkbook, sizesOfSheet, sizesInText, moduleSizeKey };

  // ===================== 畫面 =====================

  const workspace = document.querySelector('[data-workspace="resize"]');
  const byRole = (role) => workspace && workspace.querySelector(`[data-role="${role}"]`);
  const uploadBtn = byRole("btn-upload-excel");
  const viewBtn = byRole("btn-view-excel-sizes");
  const dialog = document.getElementById("excel-sizes-dialog");
  if (!uploadBtn || !viewBtn || !dialog) {
    return;
  }

  let excel = null; // { fileName, sheets: [{ name, sizes }], sheetIndex }

  function renderDialog() {
    const sheetBox = document.getElementById("excel-sizes-sheet-box");
    const picker = document.getElementById("excel-sizes-sheet");
    const body = document.getElementById("excel-sizes-body");
    document.getElementById("excel-sizes-file").textContent =
      `${excel.fileName}（${excel.hasDemo ? "有Demo圖" : "無Demo圖"}）`;

    sheetBox.style.display = excel.sheets.length > 1 ? "" : "none";
    const menu = picker.querySelector("sp-menu");
    menu.innerHTML = "";
    excel.sheets.forEach((sheet, i) => {
      const item = document.createElement("sp-menu-item");
      item.textContent = `${sheet.name}（${sheet.sizes.length} 個尺寸）`;
      if (i === excel.sheetIndex) {
        item.setAttribute("selected", "");
      }
      menu.appendChild(item);
    });

    const sheet = excel.sheets[excel.sheetIndex];
    const { matched, missing } = compareWithModules(sheet.sizes);
    body.innerHTML = "";
    const section = (title, list, showModules, action) => {
      const headRow = document.createElement("div");
      headRow.className = "excel-sizes-head-row";
      const head = document.createElement("div");
      head.className = "excel-sizes-head";
      head.textContent = title;
      headRow.appendChild(head);
      if (action) {
        headRow.appendChild(action);
      }
      body.appendChild(headRow);
      if (!list.length) {
        const none = document.createElement("div");
        none.className = "excel-sizes-item is-empty";
        none.textContent = "（無）";
        body.appendChild(none);
      }
      list.forEach((size) => {
        const row = document.createElement("div");
        row.className = "excel-sizes-item";
        row.textContent =
          `${size.raw}` +
          (showModules && size.diff
            ? `　≈ ${size.modules.join("、")}（${diffText(size)}）`
            : showModules && size.modules.length && size.modules[0] !== `${size.w}x${size.h}`
              ? `　→ ${size.modules.join("、")}`
              : "");
        body.appendChild(row);
      });
    };
    section(`符合情況四（共 ${matched.length} 組）:`, matched, true);
    let addBtn = null;
    if (missing.length) {
      addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "small-btn";
      addBtn.textContent = "新增到Prompt模板";
      addBtn.title = excel.hasDemo
        ? "切到「Prompt模板」情境一（有Demo圖延伸尺寸）"
        : "切到「Prompt模板」情境三，帶入這幾組尺寸";
      addBtn.addEventListener("click", () => {
        const sizes = missing.map((size) => ({ w: size.w, h: size.h }));
        // Resize「下載圖檔」清單：已有的模組先勾起；新尺寸記下來，之後匯入 JSON 時自動勾起
        if (typeof window.preCheckExportModules === "function") {
          const names = [];
          matched.forEach((size) => size.modules.forEach((name) => names.includes(name) || names.push(name)));
          window.preCheckExportModules(names);
        }
        if (typeof window.setPendingExcelSizes === "function") {
          window.setPendingExcelSizes(sizes);
        }
        dialog.close();
        const open = excel.hasDemo ? window.openPromptExtend : window.openPromptNoDemo;
        if (typeof open === "function") {
          open(sizes);
        }
      });
    }
    section(`需要Prompt新增模組（共 ${missing.length} 組）:`, missing, false, addBtn);
  }

  async function openDialog() {
    if (!excel) {
      return;
    }
    try {
      await ensureModuleStore();
    } catch (_error) {
      // 沒有模組也照樣列（全部都是要新增的）
    }
    renderDialog();
    openDialogCount += 1;
    const shown = dialog.uxpShowModal
      ? dialog.uxpShowModal({ title: "Excel 中的尺寸", resize: "none" })
      : dialog.showModal();
    try {
      await shown;
    } catch (_error) {
      // 關閉時的 reject 略過
    } finally {
      releaseDialog();
    }
  }

  // 上傳 Excel 後先問有沒有 Demo 圖：回傳 true／false，關掉視窗回傳 null
  const demoDialog = document.getElementById("excel-demo-dialog");
  [
    ["btn-excel-demo-yes", "yes"],
    ["btn-excel-demo-no", "no"],
  ].forEach(([id, value]) => {
    const button = document.getElementById(id);
    if (demoDialog && button) {
      button.addEventListener("click", () => demoDialog.close(value));
    }
  });

  async function askHasDemo() {
    if (!demoDialog) {
      return false;
    }
    openDialogCount += 1;
    let choice = null;
    try {
      choice = demoDialog.uxpShowModal
        ? await demoDialog.uxpShowModal({ title: "Demo 圖", resize: "none" })
        : await demoDialog.showModal();
    } catch (_error) {
      choice = null;
    } finally {
      releaseDialog();
    }
    return choice === "yes" ? true : choice === "no" ? false : null;
  }

  document.getElementById("btn-excel-sizes-close").addEventListener("click", () => dialog.close());
  document.getElementById("excel-sizes-sheet").addEventListener("change", (event) => {
    const index = event.target.selectedIndex;
    if (excel && typeof index === "number" && index >= 0 && index !== excel.sheetIndex) {
      excel.sheetIndex = index;
      renderDialog();
    }
  });

  uploadBtn.addEventListener("click", async () => {
    let file = null;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["xlsx"] });
    } catch (_error) {
      return;
    }
    if (!file) {
      return;
    }
    try {
      const buffer = await file.read({ format: formats.binary });
      const sheets = readWorkbook(buffer)
        .filter((sheet) => !sheet.hidden)
        .map((sheet) => ({ name: sheet.name, sizes: sizesOfSheet(sheet) }))
        .filter((sheet) => sheet.sizes.length);
      if (!sheets.length) {
        excel = null;
        viewBtn.style.display = "none";
        await app.showAlert(`「${file.name}」裡找不到「尺寸」欄（標題要有「尺寸」兩個字，下面填 寬x高 或 寬*高）。`);
        return;
      }
      const hasDemo = await askHasDemo();
      if (hasDemo === null) {
        return; // 關掉詢問視窗＝取消這次上傳
      }
      excel = { fileName: file.name, sheets, sheetIndex: 0, hasDemo };
      viewBtn.style.display = "";
      await openDialog();
    } catch (error) {
      await app.showAlert(`讀取 Excel 失敗：${error.message || error}`);
    }
  });

  viewBtn.addEventListener("click", openDialog);
})();
