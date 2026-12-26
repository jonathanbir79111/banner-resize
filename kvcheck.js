// 素材健檢：「上傳kv.psd」「套用工作區psd」開好複本後先檢查一遍，列在同一個跳窗。
//   1 缺圖層　2 空圖層 → 預覽先用模板的假圖代替，可以在跳窗裡上傳
//   3 只有 1 個圖層 → 提醒 AI 只能整塊縮放
//   4 缺字型 → 複本先換成預設字型（原本的 PSD 不會改到）
//   5 解析度不足 → 提醒放大後可能會模糊
//   6 比例差太多 → 這裡先列出來，下一個跳窗（圖層比例不符）再勾選要不要重製
// 只列事實，不擋流程。用到的函式（runModal、readLayerBounds…）在 index.js
(() => {
  const BLUR_SCALE = 1.2; // 要放大超過這個倍數才提醒
  const MIN_PART = 0.1; // 群組裡的小點綴（不到群組面積一成）不看解析度
  const VECTOR_FILE = /\.(ai|svg|pdf|eps)$/i;

  // 預設字型：由上往下找這台電腦有的（中文優先，最後才是只有英文的）
  const DEFAULT_FONTS = [
    /^NotoSansTC/i,
    /^NotoSansCJKtc/i,
    /^SourceHanSansTC/i,
    /^SourceHanSansHWTC/i,
    /^PingFangTC/i,
    /^MicrosoftJhengHei/i,
    /^STHeitiTC/i,
    /^HiraginoSans/i,
    /^Arial(-|MT|$)/i,
  ];
  const HEAVY = /black|heavy|extrabold|bold|semibold|demi|w[6-9]\b/i;

  const messageOf = (error) => (error && error.message) || String(error);

  // ---------- 字型 ----------

  async function getProperty(doc, layer, property) {
    const [result] = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _property: property },
            { _ref: "layer", _id: layer.id },
            { _ref: "document", _id: doc.id },
          ],
        },
      ],
      { synchronousExecution: true },
    );
    return (result && result[property]) || null;
  }

  function fontBook(fonts) {
    const names = new Set(fonts.map((font) => String(font.postScriptName).toLowerCase()));
    return {
      fonts,
      // 清單讀不到就不判斷，免得全部誤報
      missing: (style) =>
        Boolean(
          fonts.length &&
            style &&
            style.fontPostScriptName &&
            !names.has(String(style.fontPostScriptName).toLowerCase()) &&
            style.fontAvailable !== true,
        ),
      // 同一家族有別的粗細就用同家族，否則用預設字型；粗的換粗的
      substitute(postScriptName) {
        const family = `${String(postScriptName).split("-")[0].toLowerCase()}-`;
        const heavy = HEAVY.test(postScriptName);
        const groups = [
          fonts.filter((font) => String(font.postScriptName).toLowerCase().startsWith(family)),
          ...DEFAULT_FONTS.map((pattern) => fonts.filter((font) => pattern.test(font.postScriptName))),
        ];
        const group = groups.find((list) => list.length);
        if (!group) {
          return null;
        }
        const nameOf = (font) => `${font.style} ${font.postScriptName}`;
        const pick = heavy
          ? group.find((font) => /bold/i.test(nameOf(font)) && !/semi|demi|extra|italic/i.test(nameOf(font))) ||
            group.find((font) => HEAVY.test(nameOf(font)))
          : group.find((font) => /regular|normal|w3\b/i.test(nameOf(font)));
        return pick || group[0];
      },
    };
  }

  const rangesOf = (key) => (key && Array.isArray(key.textStyleRange) ? key.textStyleRange : []);

  function missingIn(key, book) {
    return [
      ...new Set(
        rangesOf(key)
          .map((range) => range.textStyle)
          .filter(book.missing)
          .map((style) => String(style.fontPostScriptName)),
      ),
    ];
  }

  // 這些文字圖層缺的字型換掉（只換缺的那幾段，其他字的樣式不動）。回傳有沒有改到
  async function replaceFonts(doc, texts, book, report) {
    let changed = false;
    for (const layer of texts) {
      const key = await getProperty(doc, layer, "textKey");
      const missing = missingIn(key, book);
      if (!missing.length) {
        continue;
      }
      const swaps = {};
      missing.forEach((name) => {
        swaps[name] = book.substitute(name);
      });
      let left = missing;
      try {
        const ranges = rangesOf(key).map((range) => {
          const to = book.missing(range.textStyle) && swaps[range.textStyle.fontPostScriptName];
          if (!to) {
            return range;
          }
          const textStyle = {
            ...range.textStyle,
            fontPostScriptName: to.postScriptName,
            fontName: to.family,
            fontStyleName: to.style,
          };
          delete textStyle.fontAvailable;
          return { ...range, textStyle };
        });
        await action.batchPlay(
          [
            {
              _obj: "set",
              _target: [{ _ref: "textLayer", _id: layer.id }],
              to: { _obj: "textLayer", textStyleRange: ranges },
              _options: { dialogOptions: "dontDisplay" },
            },
          ],
          { synchronousExecution: true },
        );
        left = missingIn(await getProperty(doc, layer, "textKey"), book); // 重讀一次，確定真的換了
      } catch (_error) {
        // 換不了：下面照實列出來
      }
      missing.forEach((name) => {
        const done = !left.includes(name);
        changed = changed || done;
        report.set(name, done && swaps[name] ? `${swaps[name].family} ${swaps[name].style}` : "");
      });
    }
    return changed;
  }

  // ---------- 圖層內容 ----------

  function sizeOf(layer) {
    const b = readLayerBounds(layer);
    return { w: b.right - b.left, h: b.bottom - b.top };
  }

  async function isEmpty(doc, layer) {
    try {
      const size = sizeOf(layer);
      if (size.w >= 1 && size.h >= 1) {
        return false;
      }
    } catch (_error) {
      // 改用 batchPlay 再確認
    }
    const b = await readLayerBoundsByIds(doc.id, layer.id);
    return !(b && b.right - b.left >= 1 && b.bottom - b.top >= 1);
  }

  // 智慧型物件還能放大幾倍才會用完原本的像素；向量或讀不到回傳 null（不判斷）
  async function smartReserve(doc, layer) {
    const file = (await getProperty(doc, layer, "smartObject")) || {};
    if (VECTOR_FILE.test(String(file.fileReference || ""))) {
      return null;
    }
    const more = (await getProperty(doc, layer, "smartObjectMore")) || {};
    const px = more.size && unitNumber(more.size.width);
    const t = Array.isArray(more.transform) ? more.transform.map(unitNumber) : [];
    const shown = Math.hypot(t[2] - t[0], t[3] - t[1]);
    return px > 0 && shown > 0 ? px / shown : null;
  }

  // 圖層還能放大幾倍才會糊；沒有點陣圖（文字、向量）回傳 null
  async function reserveOf(doc, layer) {
    if (isSmartObject(layer)) {
      return smartReserve(doc, layer);
    }
    if (!canSearchChildren(layer)) {
      return layer.kind === constants.LayerKind.NORMAL ? 1 : null;
    }
    const whole = sizeOf(layer);
    let least = null;
    const walk = async (group) => {
      for (const child of listLayers(group)) {
        if (!child.visible) {
          continue;
        }
        if (canSearchChildren(child)) {
          await walk(child);
          continue;
        }
        const size = sizeOf(child);
        if (size.w * size.h < whole.w * whole.h * MIN_PART) {
          continue;
        }
        const reserve = await reserveOf(doc, child);
        if (reserve && (least === null || reserve < least)) {
          least = reserve;
        }
      }
    };
    await walk(layer);
    return least;
  }

  // 放進目前樣板的框要放大幾倍（$BG 蓋滿畫布，其他等比放進框）
  function neededScale(doc, template, variant, name, layer) {
    const info = remakeInfoFor(doc, template, variant, name);
    if (!info) {
      return 0;
    }
    const size = sizeOf(layer);
    if (sameLayerName(name, "$BG")) {
      const container = getMcdSourceContainer(doc, [], dollarLayerNames(doc));
      const board = container === doc ? { w: unitNumber(doc.width), h: unitNumber(doc.height) } : sizeOf(container);
      return Math.max(info.canvasW / Math.min(size.w, board.w), info.canvasH / Math.min(size.h, board.h));
    }
    return Math.min(info.frameW / size.w, info.frameH / size.h);
  }

  // 要檢查的圖層：模板有用到、素材裡也有的 → [{ layer, name, current }]（current＝目前這個樣板有用到）
  function layersToCheck(doc, template, variant) {
    const out = [];
    const add = (name, layer, current) => {
      const same = layer && out.find((item) => item.layer.id === layer.id);
      if (same) {
        same.current = same.current || current;
      } else if (layer) {
        out.push({ layer, name: String(layer.name).trim(), element: name, current });
      }
    };
    const variants = [variant, ...((template.values && template.values.variants) || []).filter((item) => item !== variant)].filter(Boolean);
    variants.forEach((item) => {
      Object.keys(item.elements || {}).forEach((name) => {
        const spec = item.elements[name];
        if (!spec || spec.hidden) {
          return;
        }
        // 直式畫布會改用長版（$Product_L）
        const canvas = variantCanvasSize(template.values, item);
        const long = name !== "$BG" && useLongLayerFor(canvas.width, canvas.height)
          ? findLayerByName(doc, longLayerNameOf(name))
          : null;
        add(name, long || findRealLayerFor(doc, name), item === variant);
      });
    });
    return out;
  }

  // 檢查一遍，順便把缺的字型換掉。單一圖層檢查失敗只略過那一項
  async function inspect(doc, template, variant) {
    const items = layersToCheck(doc, template, variant);
    let fonts = [];
    try {
      fonts = await loadFonts();
    } catch (_error) {
      // 讀不到字型清單：不檢查字型
    }
    const book = fontBook(fonts);
    const result = { empty: [], fonts: [], blurry: [], single: [], skipped: [], total: items.length };
    const check = async () => {
      app.activeDocument = doc;
      for (const { layer, name, element, current } of items) {
        const swaps = new Map();
        try {
          if (await isEmpty(doc, layer)) {
            result.empty.push(name);
            continue;
          }
          if (current) {
            const scale = neededScale(doc, template, variant, element, layer);
            const reserve = scale > 1 ? await reserveOf(doc, layer) : null;
            if (reserve && scale / reserve >= BLUR_SCALE) {
              result.blurry.push({ name, times: Math.round((scale / reserve) * 10) / 10 });
            }
          }
          let count = 1;
          if (isTextLayer(layer)) {
            await replaceFonts(doc, [layer], book, swaps);
            count = 0; // 文字圖層本來就只有一層，不用提醒
          } else if (isSmartObject(layer)) {
            count = await inspectSmart(doc, layer, book, swaps);
          } else if (canSearchChildren(layer)) {
            await replaceFonts(doc, collectTextLayers(layer), book, swaps);
            count = countVisibleChildren(layer);
          }
          if (current && count === 1) {
            result.single.push(name);
          }
        } catch (error) {
          result.skipped.push({ name, message: messageOf(error) });
        } finally {
          swaps.forEach((to, font) => result.fonts.push({ name, font, to }));
          if (isDocumentOpen(doc)) {
            app.activeDocument = doc;
          }
        }
      }
    };
    try {
      await runModal(check, "素材健檢");
    } catch (error) {
      result.skipped.push({ name: "素材健檢", message: messageOf(error) }); // 例如按 Esc 中斷：照常套用
    }
    return result;
  }

  // 打開智慧型物件看裡面有幾層、缺不缺字型。連結的檔案只看不改（存檔會改到使用者的原檔）。
  // 不是 PSD 的內容（png、jpg、ai）不用打開，就是一張圖
  async function inspectSmart(doc, layer, book, swaps) {
    const file = (await getProperty(doc, layer, "smartObject")) || {};
    const reference = String(file.fileReference || "");
    if (/\.[a-z0-9]{2,4}$/i.test(reference) && !/\.(psd|psb)$/i.test(reference)) {
      return 1;
    }
    const inner = await openSmartObjectContents(doc, layer);
    try {
      const texts = collectTextLayers(inner);
      if (file.linked) {
        for (const text of texts) {
          missingIn(await getProperty(inner, text, "textKey"), book).forEach((font) => swaps.set(font, ""));
        }
      } else if (await replaceFonts(inner, texts, book, swaps)) {
        await inner.save(); // 存回複本裡的智慧型物件
      }
      const only = listLayers(inner);
      return only.length === 1 && isTextLayer(only[0]) ? 0 : countVisibleChildren(inner);
    } finally {
      await closeDocumentQuietly(inner);
    }
  }

  // ---------- 跳窗 ----------

  // 檢查結果 → 每行一句；upload：可以在這一行上傳的圖層名稱
  function healthLines({ missing, result, ratios, hasFake }) {
    const fake = hasFake ? "，預覽先用假圖代替" : "";
    const lines = [];
    const touched = new Set();
    const add = (icon, names, text, upload) => {
      names.forEach((name) => touched.add(layerNameKey(name)));
      lines.push({ text: `${icon} ${names.join("、")}：${text}`, upload });
    };
    missing.forEach((name) => add("⚠️", [name], `缺少圖層${fake}`, name));
    result.empty.forEach((name) => add("⚠️", [name], `是空的${fake}`, name));
    result.fonts.forEach(({ name, font, to }) =>
      add("⚠️", [name], `缺字型 ${font}${to ? `，先用 ${to} 代替` : "（沒辦法自動換，維持原樣）"}`));
    result.blurry.forEach(({ name, times }) => add("⚠️", [name], `解析度不足，要放大約 ${times} 倍，可能會模糊`));
    const problems = lines.length;
    ratios.forEach((item) => add("⚠️", [item.layerName || item.name], "比例差很多，建議重製"));
    if (result.single.length) {
      add("💡", result.single, "只有 1 個圖層，AI 只能整塊縮放");
    }
    result.skipped.forEach(({ name, message }) => add("💡", [name], `沒檢查完（${message}）`));
    // 缺的圖層不在素材裡，不算在總數；其他依圖層名稱扣掉
    const missed = new Set(missing.map(layerNameKey));
    const bad = [...touched].filter((key) => !missed.has(key)).length;
    const fine = Math.max(result.total - bad, 0);
    if (fine) {
      lines.push({ text: `✅ ${lines.length ? "其他 " : ""}${fine} 個圖層沒問題` });
    }
    // 只有比例問題時不跳：下一個跳窗就在問比例，不重複
    return { lines, show: problems > 0 || result.single.length > 0 || result.skipped.length > 0 };
  }

  // sizes：可以上傳的圖層 → 建議大小。回傳 { 名稱: 檔案 }（沒選就是空的）
  async function show(title, lines, sizes) {
    const dialog = document.getElementById("kv-health-dialog");
    const box = document.getElementById("kv-health-list");
    const chosen = {};
    if (!dialog || !box) {
      return chosen;
    }
    box.innerHTML = "";
    lines.forEach(({ text, upload }) => {
      const row = document.createElement("div");
      row.className = "kv-health-row";
      const label = document.createElement("div");
      label.className = "kv-health-text";
      label.textContent = text;
      row.appendChild(label);
      box.appendChild(row);
      if (!upload) {
        return;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "上傳";
      row.appendChild(button);
      const note = document.createElement("div");
      note.className = "kv-health-note";
      note.textContent = describeMissingSize(sizes[upload] || {});
      box.appendChild(note);
      button.addEventListener("click", async () => {
        try {
          const file = await pickLayerFile();
          if (file) {
            chosen[upload] = file;
            note.textContent = `✓ 已選擇：${file.name}`;
            button.textContent = "重新選擇";
          }
        } catch (error) {
          note.textContent = `無法選擇：${messageOf(error)}`;
        }
      });
    });
    document.getElementById("kv-health-hint").style.display = lines.some((line) => line.upload) ? "" : "none";
    const ok = await showDialog(dialog, title);
    return ok ? chosen : {};
  }

  const confirm = document.getElementById("btn-kv-health-ok");
  if (confirm) {
    confirm.addEventListener("click", () => document.getElementById("kv-health-dialog").close("confirm"));
  }

  window.kvCheck = { inspect, healthLines, show, fontBook };
})();
