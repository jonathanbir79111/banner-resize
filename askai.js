// ---------- 請 AI 幫忙寫 Prompt：共用元件 ----------
// 「新增尺寸版型」（claude.js）和「圖層重製」（layerai.js）共用：
//   requestAI       送給 AI 並把過程寫進記錄
//   setupAskDialog  「先問 AI 再確認」的跳窗
//   matchPicker     圖層配對的下拉清單
//   createAuto      一鍵流程（一步一步跑，失敗可以從那一步繼續）
//   descStore       記住圖層說明
// AI 服務、API Key、附圖說明用 window.aiShared（claude.js 提供，呼叫時才讀）

(function setupAskAi() {
  const $ = (id) => document.getElementById(id);
  const BUSY_RETRY_WAITS = [8, 20, 40]; // 一鍵流程、送出：伺服器忙碌時的重試間隔（秒）

  const pad2 = (n) => String(n).padStart(2, "0");
  function clock() {
    const d = new Date();
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  const messageOf = (error) => String(error && error.message ? error.message : error);

  const formatTokens = (n) => String(Math.round(n || 0)).replace(/\B(?=(\d{3})+$)/g, ",");

  // 這一次的用量；輸出已經包含思考
  function usageLine(result) {
    const thought = result.thoughtTokens ? `（其中思考 ${formatTokens(result.thoughtTokens)}）` : "";
    return (
      `📊 本次 token：輸入 ${formatTokens(result.inputTokens)}、輸出 ${formatTokens(result.outputTokens)}${thought}，` +
      `合計 ${formatTokens(result.inputTokens + result.outputTokens)}`
    );
  }

  function newController() {
    return typeof AbortController === "function" ? new AbortController() : null;
  }

  function abortRequest(current) {
    try {
      if (current.controller) {
        current.controller.abort();
      }
    } catch (_error) {
      // 忽略
    }
  }

  // 送給 AI 並把過程寫進 log
  // settings：{ provider, label, model, thinkingLevel }；controller：取消用
  // stillCurrent()＝false（已取消）時不再寫記錄，回傳 null；失敗丟出錯誤。太久沒回應 callAI 會自動停止
  async function requestAI({ settings, prompt, images, controller, stillCurrent, log, onText, onRetry, retryWaits }) {
    const ai = window.aiShared;
    const apiKey = await ai.loadKey(settings.provider);
    if (!stillCurrent()) {
      return null;
    }
    if (!apiKey) {
      throw new Error(`還沒有 ${settings.label} 的 API Key：請到「AI面板 → 新增尺寸版型」輸入並儲存`);
    }
    log(`🚀 送出到 ${settings.label}（${settings.model}），Prompt 約 ${prompt.length} 字${images.length ? `＋圖片 ${images.length} 張` : ""}`);
    let writing = false;
    const result = await ai.callAI({
      provider: settings.provider,
      apiKey,
      model: settings.model,
      prompt,
      images,
      signal: controller ? controller.signal : undefined,
      thinkingLevel: settings.thinkingLevel,
      retryWaits,
      onRetry: (n, wait, reason) => {
        if (stillCurrent()) {
          log(`⚠️ ${reason}，${wait} 秒後第 ${n} 次重試`);
          writing = false;
          if (onRetry) {
            onRetry();
          }
        }
      },
      onRetryStart: (n) => {
        if (stillCurrent()) {
          log(`🔁 第 ${n} 次重試已送出，等待回傳…`);
        }
      },
      onEvent: (event) => {
        if (!stillCurrent()) {
          return;
        }
        if (event.type === "thought") {
          const clean = String(event.text).replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
          log(`💭 ${clean.length > 160 ? `${clean.slice(0, 160)}…` : clean}`);
        } else if (event.type === "text") {
          if (!writing) {
            writing = true;
            log("✍️ 思考完成，開始寫回答…");
          }
          if (onText) {
            onText(event.text);
          }
        } else if (event.type === "info") {
          log(event.text);
        }
      },
    });
    return stillCurrent() ? result : null;
  }

  // ----- 「先問 AI 再確認」的跳窗：Prompt 輸入框＋送出／停止＋訊息面板＋取消／確定 -----
  // 元件 id：`btn-${prefix}`（開跳窗的按鈕）、`${prefix}-dialog`、`${prefix}-log`、`btn-${prefix}-send／stop／cancel／ok`
  // host：{ settings()、busy()、status(文字)、openContext() }；
  //   openContext()：擷取好要給 AI 的資料（{ layout, names（上層在前）, attached, images }），不能開就丟出錯誤
  // onOpen(context)：開跳窗前填內容；request(context)：送出的 prompt；images(context)：要附的圖；
  // onResult(文字, context)：讀回傳，讀不懂就丟錯誤，回傳要補充的訊息；onConfirm(context)：按確定
  function setupAskDialog({ prefix, title, height, host, onOpen, request, images = (context) => context.images, onResult, onConfirm }) {
    const openButton = $(`btn-${prefix}`);
    const dialog = $(`${prefix}-dialog`);
    const logBox = $(`${prefix}-log`);
    const send = $(`btn-${prefix}-send`);
    const stop = $(`btn-${prefix}-stop`);
    let context = null;
    let lines = [];
    let asking = null; // { controller, started, stopped }
    let timer = null;
    let opening = false;

    function renderAskLog() {
      let body = lines.join("\n");
      if (asking) {
        body += `\n◐ 等待 AI 回傳中…… ${Math.round((Date.now() - asking.started) / 1000)} 秒`;
      }
      logBox.value = body;
      try {
        logBox.scrollTop = logBox.scrollHeight;
      } catch (_error) {
        // 忽略
      }
    }

    function askLog(message) {
      lines.push(`[${clock()}] ${message}`);
      renderAskLog();
    }

    function setAsking(next) {
      asking = next;
      clearInterval(timer);
      timer = next ? setInterval(renderAskLog, 1000) : null;
      send.style.display = next ? "none" : "";
      stop.style.display = next ? "" : "none";
    }

    function abortAsk() {
      const current = asking;
      if (!current) {
        return;
      }
      current.stopped = true;
      setAsking(null);
      abortRequest(current);
    }

    async function ask() {
      if (asking) {
        return;
      }
      const current = { started: Date.now(), controller: newController() };
      lines = [];
      setAsking(current);
      renderAskLog();
      try {
        const result = await requestAI({
          settings: host.settings(),
          prompt: request(context),
          images: images(context),
          controller: current.controller,
          stillCurrent: () => asking === current,
          log: askLog,
        });
        if (!result) {
          return; // 已停止或關掉跳窗
        }
        setAsking(null);
        askLog(usageLine(result));
        if (result.truncated) {
          askLog("⚠️ 回答被截斷（超過輸出上限），內容可能不完整");
        }
        const notes = onResult(result.text || "", context);
        askLog(`✅ 完成（${Math.round((Date.now() - current.started) / 1000)} 秒）：請看下面的結果，沒問題按「確定」`);
        if (notes) {
          askLog(notes);
        }
      } catch (error) {
        if (current.stopped) {
          return; // 停止或關掉跳窗後才回來的錯誤不顯示
        }
        setAsking(null);
        askLog(`❌ 失敗：${messageOf(error)}`);
      }
    }

    send.addEventListener("click", ask);
    stop.addEventListener("click", () => {
      abortAsk();
      askLog("⛔ 已停止（可以修改 Prompt 後再送出）");
    });
    $(`btn-${prefix}-cancel`).addEventListener("click", () => dialog.close("cancel"));
    $(`btn-${prefix}-ok`).addEventListener("click", () => dialog.close("confirm"));

    openButton.addEventListener("click", async () => {
      if (opening) {
        return;
      }
      if (host.busy()) {
        host.status(`AI 正在執行，完成後再開「${title}」`);
        return;
      }
      opening = true;
      openButton.textContent = "擷取中…";
      try {
        // 跳窗開著時 Photoshop 不能擷取（runModal 會等跳窗關掉）：先擷取好再開
        context = await host.openContext();
        lines = [];
        onOpen(context);
        renderAskLog();
        openButton.textContent = title;
        const ok = await showDialog(dialog, title, { resize: "both", size: { width: 620, height } }).catch(() => false);
        if (ok) {
          onConfirm(context);
        }
      } catch (error) {
        host.status(`${title}無法開啟：${messageOf(error)}`);
      } finally {
        abortAsk();
        opening = false;
        openButton.textContent = title;
      }
    });
  }

  // ----- 圖層配對：AI 看原圖＋示意圖，寫出每個圖層是什麼 → 下拉確認 -----

  const MATCH_PROMPT =
    "請幫我針對這個上傳的「原圖」與「示意圖」，將各圖層裡面的內容轉成文字說明，顯示在每個圖層的下拉選單。";

  // 每個圖層一列：名稱＋下拉（全部說明都列出來，預選 AI 配的那一個）
  function matchPicker(listId) {
    let names = [];
    let picks = new Map(); // 小寫名稱 → 選的說明
    let quietUntil = 0;

    function render() {
      const options = [];
      names.forEach((name) => {
        const desc = picks.get(name.toLowerCase());
        if (desc && !options.includes(desc)) {
          options.push(desc);
        }
      });
      const box = $(listId);
      box.innerHTML = "";
      quietUntil = Date.now() + 400;
      names.forEach((name) => {
        const key = name.toLowerCase();
        const row = document.createElement("div");
        row.className = "ai-match-row";
        const label = document.createElement("span");
        label.className = "ai-match-name";
        label.textContent = `${name}：`;
        const picker = document.createElement("sp-picker");
        picker.setAttribute("size", "s");
        const menu = document.createElement("sp-menu");
        menu.setAttribute("slot", "options");
        picker.appendChild(menu);
        row.appendChild(label);
        row.appendChild(picker);
        box.appendChild(row);
        fillPicker(picker, ["（不填）", ...options]);
        setPickerIndex(picker, options.indexOf(picks.get(key) || "") + 1);
        picker.addEventListener("change", (event) => {
          // 程式設定下拉時 sp-picker 也會發 change：剛畫好的一小段時間內不算使用者選的
          if (Date.now() < quietUntil) {
            return;
          }
          picks.set(key, options[readPickerIndex(event) - 1] || "");
        });
      });
    }

    return {
      // known：已經寫過的說明，先帶進下拉
      open(list, known) {
        names = list;
        picks = new Map(names.map((name) => [name.toLowerCase(), known.get(name.toLowerCase()) || ""]));
        render();
      },
      // AI 的回傳；AI 沒寫的圖層保留原本的說明。回傳要補充的訊息
      read(body) {
        const found = readMatchResult(body, names);
        picks = new Map(names.map((name) => {
          const key = name.toLowerCase();
          return [key, found.get(key) || picks.get(key) || ""];
        }));
        render();
        const missed = names.filter((name) => !found.get(name.toLowerCase()));
        return missed.length ? `⚠️ AI 沒有寫出說明：${missed.join("、")}` : "";
      },
      descOf: (name) => picks.get(name.toLowerCase()) || "",
    };
  }

  const LAYOUT_MARKER = "【原本的版面 JSON】";
  function layoutBlock(layout) {
    const elements = {};
    Object.keys(layout.elements).forEach((name) => {
      const e = layout.elements[name];
      elements[name] = { x: e.x, y: e.y, w: e.w, h: e.h };
    });
    const { width, height, order } = layout;
    return ["", LAYOUT_MARKER, JSON.stringify({ width, height, order, elements }, null, 2)];
  }

  // 使用者的 prompt 後面固定接上圖層清單和回傳格式，改了 prompt 也不會讀不到結果
  // extra：另外要 AI 一起判斷的事 { rules: [說明…], example: { 欄位: 範例 } }
  function matchRequest({ layout, names, attached }, instruction, extra = { rules: [], example: {} }) {
    const example = {};
    names.forEach((name) => {
      example[name] = "說明";
    });
    return [
      window.aiShared.previewNote(attached, null, "圖層說明") + instruction,
      "",
      "## 怎麼對",
      "- 用「示意圖」的名稱和下面 JSON 的位置（x、y、w、h）找到每個圖層，再看「原圖」同一個位置是什麼內容。",
      "- 每個圖層寫一句簡短的繁體中文說明：先寫它是什麼，需要時再用逗號接位置或跟其他圖層的關係。",
      "- 文字圖層照抄圖上看得到的字，用「」框起來；圖示、商品、外框、背景就描述外觀。",
      "- 看不清楚或不確定的，說明留空字串，不要猜。",
      ...extra.rules,
      "",
      "## 輸出",
      "只回一個 ```json 程式碼區塊，圖層名稱照抄，每個都要有：",
      JSON.stringify({ layers: example, ...extra.example }, null, 2),
      ...layoutBlock(layout),
    ].join("\n");
  }

  // 回傳 Map(小寫名稱 → 說明)
  function readMatchResult(body, names) {
    const data = window.aiShared.extractJson(body);
    const layers = data && data.layers && typeof data.layers === "object" ? data.layers : data;
    const found = new Map();
    Object.keys(layers || {}).forEach((name) => {
      if (typeof layers[name] === "string") {
        // 圖層說明一行一個圖層：說明裡的換行改成空白
        found.set(name.trim().toLowerCase(), layers[name].replace(/\s+/g, " ").trim());
      }
    });
    if (!names.some((name) => found.has(name.toLowerCase()))) {
      throw new Error("回傳裡沒有這些圖層的說明，請再送出一次");
    }
    return found;
  }

  // AI 寫的規則（純文字）：有些模型還是會包程式碼區塊，拿掉外層的 ```
  function readRules(body) {
    const rules = body.trim().replace(/^```[^\n]*\n([\s\S]*?)\n?```$/, "$1").trim();
    if (!rules) {
      throw new Error("AI 沒有寫出規則，請再送出一次");
    }
    return rules;
  }

  // ----- 一鍵流程：依序跑 steps，停在送出前讓使用者看過、修改 -----
  // 某一步失敗就停在那一步，再按一次從那一步繼續（前面的結果已經在欄位裡）
  // steps：[{ title, work(context, alive) }]，alive()＝false 代表已停止，不要再寫入欄位
  // begin(first)：開始前檢查並準備 context，不能開始就丟出錯誤（error.restart＝下次從頭）；
  // log：寫過程；cancel()：中斷正在跑的請求；onDone()：全部完成
  // 按鈕平常的文字以 HTML 寫的為準
  function createAuto({ button, status, steps, begin, log, cancel, onDone }) {
    const label = String(button.textContent || "").replace(/\s+/g, " ").trim();
    let token = null;
    let next = 1;
    let started = 0;
    let note = "";
    let timer = null;
    const DONE_NOTE = "Prompt 準備好了：看過、改好後按「送出」";
    const titleOf = (n) => `${n}/${steps.length} ${steps[n - 1].title}`;

    function render() {
      button.textContent = token ? "停止" : next > 1 ? `從第 ${next} 步繼續` : label;
      status.textContent = token ? `${titleOf(next)}…… ${Math.round((Date.now() - started) / 1000)} 秒` : note;
    }

    function end(text) {
      token = null;
      note = text;
      clearInterval(timer);
      render();
    }

    async function start() {
      if (token) {
        return;
      }
      const mine = {};
      const alive = () => token === mine;
      let context;
      try {
        context = begin(next === 1);
      } catch (error) {
        if (error.restart) {
          next = 1;
        }
        end(messageOf(error));
        return;
      }
      token = mine;
      started = Date.now();
      timer = setInterval(render, 1000);
      try {
        for (; next <= steps.length; next += 1) {
          started = Date.now();
          render();
          log(`▶️ ${titleOf(next)}`);
          await steps[next - 1].work(context, alive);
          if (!alive()) {
            return; // 按了停止或換了圖層
          }
          log(`✅ ${titleOf(next)} 完成`);
        }
        next = 1;
        log(`👉 ${DONE_NOTE}`);
        end(`✅ ${DONE_NOTE}`);
        onDone();
      } catch (error) {
        if (!alive()) {
          return;
        }
        const message = messageOf(error);
        log(`❌ ${titleOf(next)} 失敗：${message}`);
        log(`👉 按「從第 ${next} 步繼續」再試一次；一直忙碌的話可以先換模型`);
        end(`❌ 第 ${next} 步失敗：${message.split("\n")[0]}`);
      }
    }

    button.addEventListener("click", () => {
      if (token) {
        cancel();
        log("⛔ 已停止");
        end("已停止");
      } else {
        start();
      }
    });

    return {
      start,
      running: () => Boolean(token),
      stop: end,
      reset() {
        next = 1;
        end("");
      },
    };
  }

  // ----- AI 設定（服務、Key、模型、思考程度）收合：平常只留一行摘要，點一下展開 -----
  // id：`${prefix}-head`（點的那一行）、`${prefix}-title`、`${prefix}-body`；展開／收合記在這台電腦
  const THINKING_LABELS = { LOW: "低", MEDIUM: "中", HIGH: "高", "": "模型預設" };
  function settingsFold(prefix) {
    const PREF = `${prefix}-open`;
    let open = false;
    try {
      open = localStorage.getItem(PREF) === "1";
    } catch (_error) {
      // 讀不到就先收起來
    }
    let line = "";
    let hadKey = null;

    function render() {
      $(`${prefix}-title`).textContent = `${open ? "▼" : "▶"} AI 設定${line ? `：${line}` : ""}`;
      $(`${prefix}-body`).style.display = open ? "" : "none";
    }

    $(`${prefix}-head`).addEventListener("click", () => {
      open = !open;
      try {
        localStorage.setItem(PREF, open ? "1" : "0");
      } catch (_error) {
        // 記不住就算了
      }
      render();
    });
    render();

    return {
      // settings：目前的設定；hasKey：這個服務有沒有存 Key。發現還沒有 Key 就展開，讓人知道要先填
      update({ provider, label, model, thinkingLevel }, hasKey) {
        const parts = [label, model];
        if (provider === "gemini") {
          parts.push(`思考程度 ${THINKING_LABELS[thinkingLevel] || thinkingLevel}`);
        }
        line = `${parts.join("／")}${hasKey ? "" : "　⚠️ 還沒有 API Key"}`;
        if (!hasKey && hadKey !== false) {
          open = true;
        }
        hadKey = hasKey;
        render();
      },
    };
  }

  // 右欄捲到 Prompt 輸入框（「送出」就在它下面）
  function scrollToPrompt(box) {
    const column = document.querySelector(".split-col-ai");
    if (column) {
      column.scrollTop += box.getBoundingClientRect().top - column.getBoundingClientRect().top - 40;
    }
  }

  // ----- 記住圖層說明：同一個 key（同一份 KV…）下次直接帶入，只記在這台電腦 -----
  const DESC_STORE_KEY = "layerAiDescriptions";
  const DESC_STORE_MAX = 60; // 最多記幾組，超過就丟掉最久沒用的
  const descStore = {
    list() {
      try {
        const list = JSON.parse(window.aiShared.readPref(DESC_STORE_KEY, "[]"));
        return Array.isArray(list) ? list : [];
      } catch (_error) {
        return [];
      }
    },
    // entries：[[小寫名稱, 說明], …]
    save(key, entries) {
      const written = entries.filter(([, desc]) => desc);
      if (written.length) {
        const others = this.list().filter((item) => item.key !== key);
        window.aiShared.writePref(DESC_STORE_KEY, JSON.stringify([{ key, written }, ...others].slice(0, DESC_STORE_MAX)));
      }
    },
    // 回傳 Map(小寫名稱 → 說明)，沒記過回傳 null
    load(key) {
      const saved = this.list().find((item) => item.key === key);
      return saved ? new Map(saved.written) : null;
    },
  };

  window.askAi = {
    BUSY_RETRY_WAITS,
    MATCH_PROMPT,
    abortRequest,
    clock,
    createAuto,
    descStore,
    formatTokens,
    layoutBlock,
    matchPicker,
    matchRequest,
    messageOf,
    newController,
    readMatchResult,
    readRules,
    requestAI,
    scrollToPrompt,
    settingsFold,
    setupAskDialog,
    usageLine,
  };
})();
