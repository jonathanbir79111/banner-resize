// 進度表：每個尺寸 × 每個圖層做到哪裡了（只看外掛已經記下的資料，不用 AI）。
//   done ✅ 重製或換過圖　ok ● 原素材直接能用　todo ⚠️ 比例差很多，建議重製　missing ❌ 缺圖層或空圖層　none － 沒用到
// 列出已套素材、或已勾選下載的尺寸；每個尺寸看有勾選下載的 layout（沒勾就看目前的）。
// index.js 給資料（window.resizeProgressApi）並在有變動時呼叫 window.scheduleProgress()
(() => {
  const ICONS = { done: "✅", ok: "●", todo: "⚠️", missing: "❌", none: "－" };
  const LABELS = {
    done: "已重製／換過圖",
    ok: "原素材可以直接用",
    todo: "建議重製，或套入了還沒確認完成（點一下帶到圖層重製）",
    missing: "缺圖層或是空的（點一下切過去，再按「同步素材」或「上傳.psd」）",
    none: "這個尺寸沒用到",
  };
  const WORST = ["none", "ok", "done", "todo", "missing"]; // 越後面越需要處理
  const COLUMN_ORDER = ["$Logo", "$Headline", "$Subhead", "$Product", "$CTA", "$BG"];
  const OPEN_KEY = "bannerResizer.progressOpen";
  const HIDDEN_KEY = "bannerResizer.progressHidden"; // 按 × 從表格拿掉的尺寸名稱

  // ---------- 判斷（純計算） ----------

  const ratioDiff = (a, b) => Math.max((a.w / a.h) / (b.w / b.h), (b.w / b.h) / (a.w / a.h));

  // 一格的狀態。size＝素材裡這個圖層的大小（沒有是 null）；frame＝layout 裡的框（沒有框高是 null）
  // accepted＝重製或換過圖；pending＝套入了但使用者說還沒完成；madeFor＝當時照哪個框做的；free＝不用管比例（拉伸類、只有一張圖的背景）
  function statusOf({ size, frame, accepted, pending, madeFor, free, limit }) {
    if (!size || !(size.w >= 1 && size.h >= 1)) {
      return "missing";
    }
    if (accepted) {
      if (pending) {
        return "todo";
      }
      // 照別的 layout 的框做的，圖也真的放不進這個 layout 的框：提醒不合適。
      // 只看框不夠：做完後把框縮成跟圖一樣大，框的比例變了，圖還是剛好
      const other = madeFor && frame && ratioDiff(madeFor, frame) >= limit && ratioDiff(size, frame) >= limit;
      return other ? "todo" : "done";
    }
    return !free && frame && ratioDiff(size, frame) >= limit ? "todo" : "ok";
  }

  const worse = (a, b) => (WORST.indexOf(b) > WORST.indexOf(a) ? b : a);

  // rows：[{ template, ready, variant, layouts: [{ variant, cells: { 圖層名稱: 狀態 } }] }]
  // → 圖層欄位（常用的在前、其他接在後面）；大小寫、舊名不同的算同一欄
  function columnsOf(rows, keyOf) {
    const found = new Map();
    rows.forEach((row) =>
      row.layouts.forEach(({ cells }) =>
        Object.keys(cells).forEach((name) => {
          if (!found.has(keyOf(name))) {
            found.set(keyOf(name), name);
          }
        })));
    const front = COLUMN_ORDER.map(keyOf).filter((key) => found.has(key));
    const rest = [...found.keys()].filter((key) => !front.includes(key)).sort();
    return [...front, ...rest].map((key) => ({ key, title: found.get(key).replace(/^\$/, "") }));
  }

  // 這個尺寸某一欄的狀態：幾個 layout 裡最需要處理的；at＝要跳去的 layout（目前選的優先）
  function cellOf(layouts, key, keyOf, preferred) {
    let best = { status: "none", variant: null, name: "" };
    layouts.forEach(({ variant, cells }) => {
      const name = Object.keys(cells).find((item) => keyOf(item) === key);
      if (!name) {
        return;
      }
      const status = cells[name];
      const top = worse(best.status, status);
      if (top !== best.status || !best.variant || (status === best.status && variant === preferred)) {
        best = { status: top, variant, name };
      }
    });
    return best;
  }

  window.progressCheck = { statusOf, columnsOf, cellOf };

  // ---------- 畫面 ----------

  const $ = (id) => document.getElementById(id);
  const expanded = new Set(); // 展開各個 layout 的尺寸名稱
  let isOpen = true;
  let timer = null;
  let jumping = false;
  try {
    isOpen = localStorage.getItem(OPEN_KEY) !== "0";
  } catch (_error) {
    // 讀不到就預設展開
  }

  // 從表格拿掉的尺寸：只是不列出來，素材和下載勾選都不動
  let hidden = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_KEY));
    hidden = new Set(Array.isArray(saved) ? saved : []);
  } catch (_error) {
    // 讀不到就當作都沒拿掉
  }

  function setHidden(name, on) {
    if (hidden.has(name) === on) {
      return;
    }
    hidden[on ? "add" : "delete"](name);
    try {
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden]));
    } catch (_error) {
      // 記不住就只在這次使用
    }
    render();
  }

  function node(className, text) {
    const item = document.createElement("div");
    item.className = className;
    if (text !== undefined) {
      item.textContent = text;
    }
    return item;
  }

  async function jump(template, cell) {
    if (jumping || !cell.variant) {
      return;
    }
    jumping = true;
    try {
      await window.resizeProgressApi.open(template, cell.variant, cell.name, cell.status);
    } catch (error) {
      await app.showAlert(`切換失敗：${(error && error.message) || error}`);
    } finally {
      jumping = false;
      schedule();
    }
  }

  // variant：點名稱要切到的 layout
  function line({ title, note, cells, template, variant, arrow, sub, onRemove }) {
    const row = node(`progress-row${sub ? " is-sub" : ""}`);
    const head = node("progress-name");
    const name = node("progress-name-text", title);
    name.title = title;
    if (template) {
      name.addEventListener("click", () => jump(template, { variant, name: "", status: "ok" }));
    }
    head.appendChild(name);
    if (arrow) {
      head.appendChild(arrow);
    }
    row.appendChild(head);
    cells.forEach((cell) => {
      const box = node(`progress-cell is-${cell.status}`, cell.text || ICONS[cell.status]);
      if (template && cell.status !== "none") {
        box.title = `${cell.name}：${LABELS[cell.status]}`;
        box.addEventListener("click", () => jump(template, cell));
      }
      row.appendChild(box);
    });
    row.appendChild(node("progress-note", note));
    const remove = node("progress-remove", onRemove ? "✕" : "");
    if (onRemove) {
      remove.title = "不列在進度表（素材和下載勾選不受影響）";
      remove.addEventListener("click", onRemove);
    }
    row.appendChild(remove);
    return row;
  }

  function render() {
    const api = window.resizeProgressApi;
    const list = $("progress-list");
    if (!api || !list) {
      return;
    }
    const { keyOf } = api;
    const everyRow = api.rows();
    const rows = everyRow.filter((row) => !hidden.has(row.template.name));
    const removed = everyRow.filter((row) => hidden.has(row.template.name));
    const columns = columnsOf(rows, keyOf);
    const preferred = api.currentVariant();
    let left = 0;
    const summary = rows.map((row) => {
      const cells = columns.map((column) => cellOf(row.layouts, column.key, keyOf, preferred));
      const used = cells.filter((cell) => cell.status !== "none");
      const good = used.filter((cell) => cell.status === "ok" || cell.status === "done").length;
      if (row.ready) {
        left += used.length - good;
      }
      return { row, cells, note: !row.ready ? "沒套素材" : good === used.length ? "完成" : `${good}/${used.length}` };
    });
    const bare = rows.filter((row) => !row.ready).length;
    const text = !rows.length
      ? removed.length ? "目前沒有要追蹤的尺寸" : "套用素材或勾選下載的尺寸後會列在這裡"
      : `${rows.length} 個尺寸，${left ? `還有 ${left} 格要處理` : bare === rows.length ? "都還沒套素材" : "已套素材的都完成了"}` +
        (bare && bare < rows.length ? `，${bare} 個還沒套素材` : "");
    $("progress-title").textContent = `${isOpen ? "▼" : "▶"} 進度表：${text}`;
    $("progress-body").style.display = isOpen && everyRow.length ? "" : "none";
    renderHidden(removed);
    list.style.display = rows.length ? "" : "none";
    if (!isOpen || !rows.length) {
      list.innerHTML = "";
      return;
    }
    const scroll = list.scrollTop;
    list.innerHTML = "";
    const header = line({
      title: "尺寸",
      note: "進度",
      cells: columns.map((column) => ({ status: "none", text: column.title })),
    });
    header.className += " is-head";
    list.appendChild(header);
    summary.forEach(({ row, cells, note }) => {
      const { template, layouts } = row;
      let arrow = null;
      const open = expanded.has(template.name);
      if (row.ready && layouts.length > 1) {
        arrow = node("export-modules-arrow", open ? "▲" : "▼");
        arrow.title = open ? "收起" : `看 ${layouts.length} 個 layout`;
        arrow.addEventListener("click", () => {
          expanded[open ? "delete" : "add"](template.name);
          render();
        });
      }
      list.appendChild(line({ title: template.name, note, cells, template, variant: row.variant, arrow, onRemove: () => setHidden(template.name, true) }));
      if (arrow && open) {
        layouts.forEach((layout) =>
          list.appendChild(
            line({
              title: layout.variant.outputDocument || "（未命名）",
              note: "",
              cells: columns.map((column) => cellOf([layout], column.key, keyOf, null)),
              template,
              variant: layout.variant,
              sub: true,
            }),
          ));
      }
    });
    list.scrollTop = scroll;
  }

  // 表格下面列出拿掉的尺寸，點一下加回來
  function renderHidden(rows) {
    const box = $("progress-hidden");
    box.innerHTML = "";
    box.style.display = rows.length ? "" : "none";
    if (!rows.length) {
      return;
    }
    box.appendChild(node("progress-hidden-label", "已移除（點一下加回來）："));
    rows.forEach(({ template }) => {
      const item = node("progress-restore", `＋ ${template.name}`);
      item.addEventListener("click", () => setHidden(template.name, false));
      box.appendChild(item);
    });
  }

  // 短時間內很多變動只重畫一次；Photoshop 忙的時候讀不到圖層就保留原本的畫面
  function schedule(retry = 5) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const start = Date.now();
      try {
        render();
        if (Date.now() - start > 200 && typeof logSpeed === "function") {
          logSpeed("更新進度表", start);
        }
      } catch (_error) {
        if (retry > 0) {
          schedule(retry - 1); // 例如素材剛好正在收起來：等一下再畫
        }
      }
    }, 300);
  }

  if ($("progress-title")) {
    $("progress-title").addEventListener("click", () => {
      isOpen = !isOpen;
      try {
        localStorage.setItem(OPEN_KEY, isOpen ? "1" : "0");
      } catch (_error) {
        // 記不住就算了
      }
      render();
    });
  }
  window.scheduleProgress = () => schedule();
  window.showInProgress = (name) => setHidden(name, false); // 重新套用素材：又要做這個尺寸了
  schedule();
})();
