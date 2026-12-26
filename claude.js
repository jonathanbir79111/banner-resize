// ---------- 工具分頁：AI工具（Gemini／Claude） ----------
// 在 UXP 裡直接用 fetch 呼叫 AI 的 API，確認「送 prompt → 拿到回傳」這條路是通的；
// 之後「AI 產生 layout」會共用 window.callAI()。
//
// 需要 manifest.json 的 requiredPermissions.network.domains 有：
//   Gemini："https://generativelanguage.googleapis.com"
//   Claude："https://api.anthropic.com"
// API Key 存在 UXP 的 secureStorage（只在這台電腦），每個服務各存一把，不寫進程式碼、不進 git。

(function setupAiTest() {
  const $ = (id) => document.getElementById(id);
  if (!$("tool-claude")) {
    return;
  }

  // ----- 各家 AI 的設定 -----
  // 每家只差在：網址、Key 放哪、圖片怎麼包、回傳怎麼讀。對外都用 callAI() 統一
  const PROVIDERS = {
    gemini: {
      label: "Gemini",
      keyName: "geminiApiKey",
      defaultModel: "gemini-3.8-flash",
      keyHint: "AIza... 或 AI Studio 產生的 Key",
    },
    claude: {
      label: "Claude",
      keyName: "claudeApiKey",
      defaultModel: "claude-opus-5-5",
      keyHint: "sk-ant-...",
    },
  };
  const PROVIDER_ORDER = ["gemini", "claude"];

  // ----- API Key：secureStorage（沒有的話退回 localStorage） -----

  function secureStorage() {
    try {
      return require("uxp").storage.secureStorage || null;
    } catch (_error) {
      return null;
    }
  }

  // secureStorage.getItem 回傳 Uint8Array；API Key 都是 ASCII，直接轉字串
  function bytesToString(value) {
    if (value == null) {
      return "";
    }
    if (typeof value === "string") {
      return value;
    }
    let text = "";
    for (let i = 0; i < value.length; i += 1) {
      text += String.fromCharCode(value[i]);
    }
    return text;
  }

  async function loadApiKey(provider) {
    const name = PROVIDERS[provider].keyName;
    const store = secureStorage();
    try {
      if (store) {
        return bytesToString(await store.getItem(name)).trim();
      }
      return (localStorage.getItem(name) || "").trim();
    } catch (_error) {
      return "";
    }
  }

  async function saveApiKey(provider, key) {
    const name = PROVIDERS[provider].keyName;
    const store = secureStorage();
    if (store) {
      await store.setItem(name, key);
    } else {
      localStorage.setItem(name, key);
    }
  }

  async function clearApiKey(provider) {
    const name = PROVIDERS[provider].keyName;
    const store = secureStorage();
    try {
      if (store) {
        await store.removeItem(name);
      } else {
        localStorage.removeItem(name);
      }
    } catch (_error) {
      // 本來就沒有
    }
  }

  // 面板偏好（選哪家、各家用哪個模型）：只是方便用，存不了也沒關係
  function readPref(name, fallback) {
    try {
      return localStorage.getItem(name) || fallback;
    } catch (_error) {
      return fallback;
    }
  }
  function writePref(name, value) {
    try {
      localStorage.setItem(name, value);
    } catch (_error) {
      // 忽略
    }
  }

  // ----- token 累計用量（這台電腦、每個 AI 服務分開；失敗但伺服器有算 token 的也計入） -----
  const TOKEN_TOTALS_KEY = "aiTokenTotals";

  function readTokenTotals() {
    try {
      return JSON.parse(readPref(TOKEN_TOTALS_KEY, "{}")) || {};
    } catch (_error) {
      return {};
    }
  }

  function tokenTotal(key) {
    return { input: 0, output: 0, ...readTokenTotals()[key] };
  }

  function addTokens(key, input, output) {
    if (!input && !output) {
      return;
    }
    const total = tokenTotal(key);
    writePref(
      TOKEN_TOTALS_KEY,
      JSON.stringify({ ...readTokenTotals(), [key]: { input: total.input + input, output: total.output + output } })
    );
    if (typeof window.onTokenTotalsChanged === "function") {
      window.onTokenTotalsChanged();
    }
  }

  async function readJson(res) {
    try {
      return await res.json();
    } catch (_error) {
      return null;
    }
  }

  // 按「取消」時 fetch 會丟 AbortError（UXP 有支援 AbortController 時）
  function isAbort(error) {
    return Boolean(error && (error.name === "AbortError" || error.cancelled));
  }
  function cancelledError() {
    const error = new Error("已取消");
    error.cancelled = true;
    return error;
  }

  function networkError(host, error) {
    if (isAbort(error)) {
      return cancelledError();
    }
    const result = new Error(
      `連不到 ${host}：` +
        (error && error.message ? error.message : error) +
        "\n（請確認 manifest.json 的 network 權限有這個網域、外掛有 Unload→Load、網路正常）"
    );
    result.network = true;
    result.host = host;
    result.detail = error && error.message ? error.message : String(error);
    return result;
  }

  // ----- Gemini：POST /v1beta/models/{model}:generateContent -----

  const GEMINI_HOST = "https://generativelanguage.googleapis.com";

  function geminiHttpError(res, data) {
    const err = data && data.error ? data.error : {};
    const message = String(err.message || "");
    let hint = "";
    if (/api key/i.test(message) || res.status === 401) {
      hint = "API Key 錯誤或已失效";
    } else if (res.status === 403) {
      hint = "這把 Key 沒有權限（或這個模型沒開放給你的方案）";
    } else if (res.status === 404) {
      hint = "找不到模型：按「列出可用模型」看正確名稱";
    } else if (res.status === 429) {
      hint = "超過免費額度或每分鐘次數，等一下（或明天）再試";
    } else if (res.status >= 500) {
      hint = "Google 伺服器忙碌，稍後再試";
    }
    const error = new Error(`HTTP ${res.status}${hint ? "（" + hint + "）" : ""}\n${err.status || ""} ${message}`.trim());
    error.httpStatus = res.status;
    return error;
  }

  // Gemini 的 maxOutputTokens 包含「思考」用掉的 token：思考太多時 JSON 會寫到一半被截斷，所以給大一點
  // 用串流（streamGenerateContent?alt=sse）呼叫：Gemini 一邊想一邊回傳。
  // includeThoughts：回傳「思考摘要」（thought: true 的 part），面板拿來顯示進度。
  // onEvent({ type: "thought" | "text", text })：每收到一段就呼叫一次。
  // UXP 的 fetch 若不支援邊收邊讀（沒有 res.body.getReader），就等全部收完再一次處理（一樣拿得到結果，只是沒有即時進度）
  async function callGemini({ apiKey, model, prompt, images = [], maxTokens = 65536, signal, onEvent, thinkingLevel }) {
    // 圖片放在文字前面：{ inlineData: { mimeType, data(base64) } }
    const parts = images
      .map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.base64 } }))
      .concat([{ text: prompt }]);
    const url = `${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: {
            maxOutputTokens: maxTokens,
            // thinkingLevel：LOW／MEDIUM／HIGH（Gemini 3 以後才有；空的＝模型預設）
            thinkingConfig: thinkingLevel ? { includeThoughts: true, thinkingLevel } : { includeThoughts: true },
          },
        }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw networkError("generativelanguage.googleapis.com", error);
    }
    if (!res.ok) {
      throw geminiHttpError(res, await readJson(res));
    }

    const state = { text: "", finishReason: "", usage: {}, modelVersion: "", blockReason: "", chunks: 0 };
    const emit = (event) => {
      if (typeof onEvent === "function") {
        try {
          onEvent(event);
        } catch (_error) {
          // 顯示出錯不影響結果
        }
      }
    };
    // 一行 SSE：「data: {GenerateContentResponse}」
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) {
        return;
      }
      let chunk;
      try {
        chunk = JSON.parse(trimmed.slice(5).trim());
      } catch (_error) {
        return;
      }
      state.chunks += 1;
      if (chunk.usageMetadata) {
        state.usage = chunk.usageMetadata;
      }
      if (chunk.modelVersion) {
        state.modelVersion = chunk.modelVersion;
      }
      if (chunk.promptFeedback && chunk.promptFeedback.blockReason) {
        state.blockReason = chunk.promptFeedback.blockReason;
      }
      const candidate = chunk.candidates && chunk.candidates[0];
      if (!candidate) {
        return;
      }
      if (candidate.finishReason) {
        state.finishReason = candidate.finishReason;
      }
      ((candidate.content && candidate.content.parts) || []).forEach((part) => {
        if (typeof part.text !== "string" || !part.text) {
          return;
        }
        if (part.thought) {
          emit({ type: "thought", text: part.text });
        } else {
          state.text += part.text;
          emit({ type: "text", text: part.text });
        }
      });
    };

    let rawSample = ""; // 前 300 字：解析失敗時顯示，方便查原因
    // 收完整份回傳後一次處理：SSE（data: 開頭的行）；萬一不是 SSE，也接受一般 JSON（單一物件或陣列）
    const handleWhole = (raw) => {
      rawSample = raw.slice(0, 300);
      raw.split("\n").forEach(handleLine);
      if (!state.chunks) {
        try {
          const data = JSON.parse(raw);
          (Array.isArray(data) ? data : [data]).forEach((item) => handleLine(`data: ${JSON.stringify(item)}`));
        } catch (_error) {
          // 不是 JSON
        }
      }
    };
    try {
      // 邊收邊讀要有 TextDecoder（把位元組轉成文字）；UXP 沒有的話就等全部收完再處理
      const canStream =
        typeof TextDecoder === "function" && res.body && typeof res.body.getReader === "function";
      const reader = canStream ? res.body.getReader() : null;
      if (reader) {
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          const piece = typeof value === "string" ? value : decoder.decode(value, { stream: true });
          if (rawSample.length < 300) {
            rawSample += piece.slice(0, 300 - rawSample.length);
          }
          buffer += piece;
          let newline;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            handleLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
          }
        }
        if (buffer) {
          handleLine(buffer);
        }
      } else {
        emit({ type: "info", text: "（這個 UXP 版本不支援即時串流：Gemini 全部回完後才一次顯示）" });
        handleWhole(await res.text());
      }
    } catch (error) {
      if (isAbort(error) || (signal && signal.aborted)) {
        throw cancelledError();
      }
      throw new Error("讀取 Gemini 回傳時中斷：" + (error && error.message ? error.message : error));
    }

    const usage = state.usage || {};
    const outputTokens = (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
    addTokens("gemini", usage.promptTokenCount || 0, outputTokens);
    if (!state.chunks || (!state.text && state.blockReason)) {
      throw new Error(
        `Gemini 沒有回傳內容${state.blockReason ? "（被擋下：" + state.blockReason + "）" : ""}` +
          (state.chunks ? "" : `\n收到的原始內容（前 300 字）：${rawSample || "（空的）"}`)
      );
    }
    if (!state.text) {
      throw new Error(`Gemini 只有思考、沒有寫出回答（結束原因：${state.finishReason || "不明"}），請再送出一次`);
    }
    return {
      text: state.text,
      stopReason: state.finishReason || "",
      truncated: state.finishReason === "MAX_TOKENS",
      inputTokens: usage.promptTokenCount || 0,
      outputTokens,
      thoughtTokens: usage.thoughtsTokenCount || 0,
      model: state.modelVersion || model,
      raw: state,
    };
  }

  async function listGeminiModels(apiKey, signal) {
    let res;
    try {
      // UXP 的 fetch 看到 signal 欄位就會呼叫 signal.addEventListener：沒有 signal 時整個欄位都不能放
      const init = { headers: { "x-goog-api-key": apiKey } };
      if (signal) {
        init.signal = signal;
      }
      res = await fetch(`${GEMINI_HOST}/v1beta/models?pageSize=1000`, init);
    } catch (error) {
      throw networkError("generativelanguage.googleapis.com", error);
    }
    const data = await readJson(res);
    if (!res.ok) {
      throw geminiHttpError(res, data);
    }
    return ((data && data.models) || [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => ({
        id: String(m.name || "").replace(/^models\//, ""),
        displayName: String(m.displayName || ""),
        description: String(m.description || ""),
      }));
  }

  // ----- Claude：POST /v1/messages -----

  const CLAUDE_URL = "https://api.anthropic.com/v1/messages";

  function claudeHeaders(apiKey) {
    return {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "server-side-fallback-2026-07-01",
      // UXP 的請求可能帶 Origin，API 會當成瀏覽器直連而擋掉；這個 header 表示 Key 在用戶端（只在自己電腦）
      "anthropic-dangerous-direct-browser-access": "true",
    };
  }

  async function callClaude({ apiKey, model, prompt, images = [], maxTokens = 16000, effort = "medium", signal }) {
    const content = images
      .map((image) => ({
        type: "image",
        source: { type: "base64", media_type: image.mimeType, data: image.base64 },
      }))
      .concat([{ type: "text", text: prompt }]);
    let res;
    try {
      res = await fetch(CLAUDE_URL, {
        method: "POST",
        headers: claudeHeaders(apiKey),
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          output_config: { effort },
          // 被安全機制拒絕（stop_reason = refusal）時，由伺服器自動改用備用模型
          fallbacks: "default",
          messages: [{ role: "user", content }],
        }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw networkError("api.anthropic.com", error);
    }
    const data = await readJson(res);
    if (!res.ok) {
      const type = data && data.error ? data.error.type : "";
      const message = data && data.error ? data.error.message : "";
      const hints = {
        401: "API Key 錯誤或已失效",
        403: "這把 Key 沒有權限",
        404: "找不到模型（檢查模型名稱）",
        429: "超過速率限制或額度，稍後再試",
        529: "Claude 伺服器忙碌，稍後再試",
      };
      const error = new Error(
        `HTTP ${res.status}${hints[res.status] ? "（" + hints[res.status] + "）" : ""}\n${type} ${message}`.trim()
      );
      error.httpStatus = res.status;
      throw error;
    }
    const text = (data.content || [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    const usage = data.usage || {};
    addTokens("claude", usage.input_tokens || 0, usage.output_tokens || 0);
    return {
      text,
      stopReason: data.stop_reason || "",
      truncated: data.stop_reason === "max_tokens",
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      model: data.model || model,
      raw: data,
    };
  }

  // ----- 統一入口 -----
  // images：[{ mimeType: "image/png", base64: "..." }]（之後放反黑圖用）
  // 回傳 { text, stopReason, truncated, inputTokens, outputTokens, model, raw }；失敗丟出中文錯誤
  // 伺服器忙碌（500／502／503／504／Claude 的 529）時自動重試 1 次（等 8 秒）；
  // 免費方案每天有次數上限，失敗的請求也可能算次數，所以只重試 1 次，還是忙就讓使用者自己決定
  // onRetry(第幾次, 等幾秒, 原因文字) 給面板更新狀態；按「取消」（signal.aborted）就不再重試
  const RETRY_STATUSES = [500, 502, 503, 504, 529];
  const RETRY_WAITS = [8];
  const NETWORK_RETRY_WAITS = [3, 8]; // 連線瞬間中斷（Network request failed）：很快再試

  function sleep(seconds, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, seconds * 1000);
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(cancelledError());
        });
      }
    });
  }

  const ANSWER_TIMEOUT_MS = 180000; // 每次送出最多等 3 分鐘（重試會重新計時）

  // 跑一次請求；太久沒回來就中斷並丟出錯誤，按「取消」（options.signal）也會中斷
  async function callWithTimeout(call, options) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const abort = () => {
      try {
        if (controller) {
          controller.abort();
        }
      } catch (_error) {
        // 忽略
      }
    };
    const { signal } = options;
    if (signal && signal.aborted) {
      throw cancelledError();
    }
    let timer = null;
    // UXP 的 fetch 中斷後不一定會回報，所以跟計時器比誰先到，不等它
    const stopped = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `等了 ${ANSWER_TIMEOUT_MS / 60000} 分鐘 AI 還沒回應，已自動停止。可以再送一次，或把思考程度調低、換一個模型`
          )
        );
        abort();
      }, ANSWER_TIMEOUT_MS);
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", () => {
          reject(cancelledError());
          abort();
        });
      }
    });
    try {
      return await Promise.race([stopped, call({ ...options, signal: controller ? controller.signal : undefined })]);
    } finally {
      clearTimeout(timer);
    }
  }

  // options.retryWaits：自訂重試間隔（秒），例如一鍵重製多試幾次
  async function callAI(options) {
    const waits = options.retryWaits || RETRY_WAITS;
    const call = options.provider === "claude" ? callClaude : callGemini;
    let busy = 0; // 伺服器忙碌重試了幾次
    let dropped = 0; // 連線中斷重試了幾次
    for (let retry = 1; ; retry += 1) {
      try {
        return await callWithTimeout(call, options);
      } catch (error) {
        if (!error || (options.signal && options.signal.aborted)) {
          throw error;
        }
        let wait;
        if (RETRY_STATUSES.includes(error.httpStatus) && busy < waits.length) {
          wait = waits[busy];
          busy += 1;
        } else if (error.network && dropped < NETWORK_RETRY_WAITS.length) {
          wait = NETWORK_RETRY_WAITS[dropped];
          dropped += 1;
        } else if (error.network) {
          throw new Error(
            `連線一直中斷，試了 ${retry} 次都不行（${error.detail}）。` +
              `請確認網路、VPN 或公司防火牆有沒有擋 ${error.host}，過一會再試`
          );
        } else {
          throw error;
        }
        const reason = error.network ? "連線中斷" : `伺服器忙碌（HTTP ${error.httpStatus}）`;
        if (typeof options.onRetry === "function") {
          options.onRetry(retry, wait, reason);
        }
        await sleep(wait, options.signal);
        if (typeof options.onRetryStart === "function") {
          options.onRetryStart(retry);
        }
      }
    }
  }
  window.callAI = callAI;

  // ----- 面板 -----

  const providerPicker = $("ai-provider");
  const keyInput = $("claude-api-key");
  const keyStatus = $("claude-key-status");
  const modelInput = $("claude-model");
  // 狀態一律寫進「AI回傳內容」框的過程記錄（以面板為主）：送出鈕下面的狀態列不再顯示
  const statusBox = $("claude-status");
  if (statusBox) {
    statusBox.style.display = "none";
  }
  const statusEl = {
    style: {},
    title: "",
    get textContent() {
      return "";
    },
    set textContent(value) {
      const text = String(value == null ? "" : value).trim();
      if (text) {
        logStatus(text);
      }
    },
  };
  const output = $("claude-output");
  let provider = readPref("aiProvider", "gemini");
  if (!PROVIDERS[provider]) {
    provider = "gemini";
  }
  const sendButton = $("btn-claude-send");
  const cancelButton = $("btn-ai-cancel");

  // ----- 進行中的請求（送出／列出模型）：同一時間只有一個，可以按「取消」 -----
  // 取消時：能中斷就中斷連線（AbortController），並且把這次的編號作廢——
  // 就算 UXP 不支援中斷、回傳晚點才到，也會被丟掉，不會蓋掉畫面
  let job = null; // { id, controller, timer }
  let jobSeq = 0;

  function startJob(label) {
    jobSeq += 1;
    let controller = null;
    try {
      controller = typeof AbortController === "function" ? new AbortController() : null;
    } catch (_error) {
      controller = null;
    }
    const started = Date.now();
    job = { id: jobSeq, controller, started, timer: null, label };
    job.timer = null; // 經過秒數改顯示在過程記錄最下面的等待動畫那行
    sendButton.style.display = "none";
    cancelButton.style.display = "";
    return job;
  }

  // 這個請求還是不是目前的（沒被取消、沒被新的取代）
  function isCurrent(current) {
    return Boolean(job && current && job.id === current.id);
  }

  function endJob() {
    if (job && job.timer) {
      clearInterval(job.timer);
    }
    stopWaitAnim(); // 等待動畫（過程記錄最下面那行）一起停
    job = null;
    sendButton.style.display = "";
    cancelButton.style.display = "none";
  }

  function cancelJob() {
    const current = job;
    if (current) {
      endJob();
      window.askAi.abortRequest(current);
    }
  }

  cancelButton.addEventListener("click", () => {
    if (!job) {
      return;
    }
    const seconds = Math.round((Date.now() - job.started) / 1000);
    cancelJob();
    if (sizeAuto.running()) {
      sizeAuto.stop("已停止");
    }
    if (run.view === "log" && run.log.length) {
      addLog(`⏹ 已取消（等了 ${seconds} 秒）`); // 順便把等待動畫那行拿掉
    }
    statusEl.textContent = `已取消（等了 ${seconds} 秒）。可以修改 Prompt 後再送出`;
  });

  function modelPrefName(key) {
    return `aiModel_${key}`;
  }

  // 收合時的那一行摘要
  const settingsFold = window.askAi.settingsFold("ai-settings");
  let keySaved = true;
  function renderSettings(hasKey = keySaved) {
    keySaved = hasKey;
    settingsFold.update(window.aiShared.settings(), hasKey);
  }

  async function refreshKeyStatus() {
    const key = await loadApiKey(provider);
    const label = PROVIDERS[provider].label;
    renderSettings(Boolean(key));
    keyStatus.textContent = key ? `${label}：已儲存 Key（…${key.slice(-4)}）` : `${label}：尚未儲存 Key`;
  }

  function applyProvider(next) {
    provider = next;
    writePref("aiProvider", provider);
    keyInput.value = "";
    keyInput.placeholder = PROVIDERS[provider].keyHint;
    modelInput.value = readPref(modelPrefName(provider), PROVIDERS[provider].defaultModel);
    $("btn-ai-list-models").style.display = provider === "gemini" ? "" : "none";
    refreshKeyStatus();
  }

  if (providerPicker) {
    if (typeof setPickerIndex === "function") {
      setPickerIndex(providerPicker, PROVIDER_ORDER.indexOf(provider));
    }
    providerPicker.addEventListener("change", (event) => {
      const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
      applyProvider(PROVIDER_ORDER[index] || "gemini");
    });
  }
  applyProvider(provider);

  modelInput.addEventListener("change", () => {
    writePref(modelPrefName(provider), modelInput.value.trim() || PROVIDERS[provider].defaultModel);
    renderSettings();
  });

  $("btn-claude-save-key").addEventListener("click", async () => {
    const key = keyInput.value.trim();
    if (!key) {
      keyStatus.textContent = "請先貼上 API Key";
      return;
    }
    try {
      await saveApiKey(provider, key);
      keyInput.value = "";
      await refreshKeyStatus();
    } catch (error) {
      keyStatus.textContent = "儲存失敗：" + (error && error.message ? error.message : error);
    }
  });

  $("btn-claude-clear-key").addEventListener("click", async () => {
    await clearApiKey(provider);
    keyInput.value = "";
    await refreshKeyStatus();
  });

  // 輸入框有值就用輸入框的（不用先存），沒有就用存起來的
  async function currentKey() {
    return keyInput.value.trim() || (await loadApiKey(provider));
  }

  $("btn-ai-list-models").addEventListener("click", async () => {
    if (job) {
      return;
    }
    const apiKey = await currentKey();
    if (!apiKey) {
      statusEl.textContent = "請先輸入或儲存 API Key";
      return;
    }
    const current = startJob("讀取模型清單");
    try {
      const models = await listGeminiModels(apiKey, current.controller ? current.controller.signal : undefined);
      if (!isCurrent(current)) {
        return; // 已取消
      }
      endJob();
      let picked = "";
      try {
        picked = await pickModel(models, modelInput.value.trim());
      } catch (error) {
        statusEl.textContent = String(error && error.message ? error.message : error);
        return;
      }
      if (picked) {
        modelInput.value = picked;
        writePref(modelPrefName(provider), picked);
        renderSettings();
        statusEl.textContent = `模型換成 ${picked}`;
      }
    } catch (error) {
      if (!isCurrent(current)) {
        return;
      }
      endJob();
      statusEl.textContent = `列出可用模型失敗：${error && error.message ? error.message : error}`;
    }
  });

  // 「列出可用模型」：跳窗列出模型，點一個就回傳那個模型名稱（沒選回傳 ""）；AI工具和圖層製作共用
  async function pickModel(models, currentModel) {
    const dialog = $("ai-models-dialog");
    const list = $("ai-models-list");
    const filter = $("ai-models-filter");
    if (!dialog || !list) {
      // 只 Reload 沒 Unload→Load：HTML 還是舊的，退回顯示在回傳框
      run.resultText = models.map((m) => `${m.id}　${m.displayName}`).join("\n") || "（沒有可用的模型）";
      showView("result");
      return "";
    }
    const render = () => {
      const q = String(filter.value || "").trim().toLowerCase();
      const shown = models.filter(
        (m) => !q || m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q)
      );
      list.innerHTML = "";
      $("ai-models-count").textContent = `共 ${models.length} 個${q ? `，符合 ${shown.length} 個` : ""}；點一個就換成那個模型`;
      shown.forEach((m) => {
        const row = document.createElement("div");
        row.className = "ai-model-row" + (m.id === currentModel ? " is-current" : "");
        const id = document.createElement("div");
        id.className = "ai-model-id";
        id.textContent = m.id + (m.id === currentModel ? "（目前）" : "");
        const name = document.createElement("div");
        name.className = "ai-model-name";
        name.textContent = m.displayName;
        row.appendChild(id);
        row.appendChild(name);
        if (m.description) {
          row.title = m.description;
        }
        row.addEventListener("click", () => dialog.close(m.id));
        list.appendChild(row);
      });
    };
    // 跳窗原本放在 AI工具 區塊裡；從圖層製作打開時 AI工具 是隱藏的，跳窗會開不出來 → 移到 body 底下
    if (dialog.parentNode !== document.body) {
      document.body.appendChild(dialog);
    }
    filter.value = "flash";
    filter.oninput = render;
    render();
    openDialogCount += 1;
    let picked = "";
    try {
      picked = await (dialog.uxpShowModal
        ? dialog.uxpShowModal({ title: "可用模型", resize: "both", size: { width: 560, height: 620 } })
        : dialog.showModal());
    } catch (error) {
      // 跳窗開不起來：丟出去讓呼叫的地方改用別的方式顯示清單
      const failed = new Error(`模型清單跳窗開不起來：${error && error.message ? error.message : error}`);
      failed.dialogFailed = true;
      throw failed;
    } finally {
      releaseDialog();
    }
    return picked && typeof picked === "string" && models.some((m) => m.id === picked) ? picked : "";
  }

  // ----- AI 回傳的 JSON → Resize 模板 -----

  // 從回傳文字取出 JSON：優先 ```json 程式碼區塊，否則抓第一個 { 到最後一個 }
  function extractJson(text) {
    const source = String(text || "");
    const fence = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
    let body = fence ? fence[1] : "";
    if (!body) {
      const start = source.indexOf("{");
      const end = source.lastIndexOf("}");
      body = start >= 0 && end > start ? source.slice(start, end + 1) : "";
    }
    if (!body.trim()) {
      throw new Error("AI 回傳裡找不到 JSON");
    }
    const cleaned = typeof stripJsonComments === "function" ? stripJsonComments(body) : body;
    try {
      return JSON.parse(cleaned);
    } catch (_first) {
      // 小模型（例如 flash-lite）常見的小錯：最後多一個逗號、兩個屬性之間漏逗號、用單引號 → 修好再試一次
      try {
        return JSON.parse(repairJson(cleaned));
      } catch (_second) {
        // 修不好就照原本的錯誤回報
      }
    }
    try {
      return JSON.parse(cleaned);
    } catch (error) {
      // { 和 } 數量對不起來＝JSON 寫到一半就斷了（通常是超過輸出上限）
      const opens = (cleaned.match(/{/g) || []).length;
      const closes = (cleaned.match(/}/g) || []).length;
      if (opens > closes) {
        throw new Error("AI 回傳的 JSON 不完整（寫到一半被截斷），請再送出一次");
      }
      throw new Error("AI 回傳的 JSON 格式有誤：" + (error.message || error) + jsonErrorContext(cleaned, error));
    }
  }

  // 修常見的小格式錯誤（不動字串內容以外的東西）
  function repairJson(text) {
    return String(text)
      .replace(/,\s*([}\]])/g, "$1") // 結尾多的逗號：{ "a": 1, } → { "a": 1 }
      .replace(/([}\]"]|\d|true|false|null)(\s*\n\s*)(?=["{[])/g, "$1,$2") // 換行處漏的逗號
      .replace(/'([^'\n]*)'(\s*:)/g, '"$1"$2') // 單引號的屬性名稱
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, '$1"$2"$3'); // 沒加引號的屬性名稱
  }

  // 錯誤訊息附上出錯位置前後的文字，方便看 AI 寫錯了什麼
  function jsonErrorContext(text, error) {
    const match = String((error && error.message) || "").match(/position (\d+)/);
    if (!match) {
      return "";
    }
    const pos = Number(match[1]);
    const before = text.slice(Math.max(0, pos - 60), pos);
    const after = text.slice(pos, pos + 30);
    return `\n出錯位置附近：${before}⟦這裡⟧${after}`.replace(/\s+/g, " ");
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  // 版面.json 格式 { width, height, elements: { 名稱: { x, y, w, h, …Percent } } } → Resize 模板格式
  // 已經是模板格式（{ name, values }、陣列、{ templates }）就原樣回傳
  // 一個版面的 elements（x、y、w、h 像素，或百分比）→ Resize 的百分比 elements
  function layoutElementsToPercent(source, width, height) {
    const pct = (value, total) => Math.round((Number(value) / total) * 10000) / 100;
    const num = (value) => Number.isFinite(Number(value));
    const elements = {};
    Object.keys(source || {}).forEach((name) => {
      const spec = source[name] || {};
      const w = Number(spec.w != null ? spec.w : spec.width);
      const h = Number(spec.h != null ? spec.h : spec.height);
      // 有像素就以像素為準（版面.json 的規則），沒有才用百分比
      const out = {
        leftPercent: num(spec.x) ? pct(spec.x, width) : Number(spec.leftPercent) || 0,
        topPercent: num(spec.y) ? pct(spec.y, height) : Number(spec.topPercent) || 0,
        widthPercent: w > 0 ? pct(w, width) : Number(spec.widthPercent) || 0,
        heightPercent: h > 0 ? pct(h, height) : Number(spec.heightPercent) || 0,
      };
      if (spec.hidden === true) {
        out.hidden = true;
      }
      if (num(spec.rotation) && Number(spec.rotation) !== 0) {
        out.rotation = Number(spec.rotation);
      }
      elements[name] = out;
    });
    return elements;
  }

  // AI 回傳 → Resize 模板格式。接受：
  //   1. 單一版面：{ width, height, elements }（版面.json 格式）→ 1 組
  //   2. 多組版面：{ width, height, layouts: [ { name?, elements }, … ] } → 好幾組（_1、_2…）
  //   3. 版面陣列：[ { width, height, elements }, … ]（同尺寸）→ 好幾組
  //   4. 已經是模板格式（{ name, values }、模板陣列、{ templates }）→ 原樣
  // 模板名稱已經在 Resize 清單裡：後面加「_月日-時分」，避免匯入時被當成重複而略過
  function uniqueModuleName(name) {
    const taken = (n) =>
      typeof moduleStore !== "undefined" &&
      Array.isArray(moduleStore.templates) &&
      moduleStore.templates.some((t) => t && sameLayerName(String(t.name || ""), n));
    if (!taken(name)) {
      return name;
    }
    const now = new Date();
    return `${name}_${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  }

  function toResizeModule(data) {
    if (!data || typeof data !== "object") {
      return null;
    }
    if (data.values || data.templates || data.resize) {
      return data;
    }
    // 「確認prompt設定」產生的格式：{ modules: [ { name, width, height, layouts: [ { name, elements } ] } ] }
    if (Array.isArray(data.modules)) {
      const list = data.modules
        .map((mod) => {
          const one = toResizeModule({ width: mod.width, height: mod.height, layouts: mod.layouts });
          if (one && mod.name) {
            one.name = uniqueModuleName(String(mod.name).trim());
          }
          return one;
        })
        .filter(Boolean);
      return list.length === 1 ? list[0] : list.length ? list : null;
    }
    let width = Math.round(Number(data.width));
    let height = Math.round(Number(data.height));
    let layouts = null;
    if (Array.isArray(data)) {
      if (data.some((item) => item && item.values)) {
        return data; // 模板陣列
      }
      layouts = data.filter((item) => item && item.elements);
      if (layouts.length) {
        width = Math.round(Number(layouts[0].width));
        height = Math.round(Number(layouts[0].height));
      }
    } else if (Array.isArray(data.layouts)) {
      layouts = data.layouts.filter((item) => item && item.elements);
    } else if (data.elements) {
      layouts = [data];
    }
    if (!(width > 0 && height > 0) || !layouts || !layouts.length) {
      return null;
    }
    const variants = layouts.map((layout, index) => ({
      outputDocument: `${width}x${height}_${index + 1}`,
      elements: layoutElementsToPercent(unbindElements(layout.elements, width, height), width, height),
    }));
    const now = new Date();
    const stamp = `${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    return {
      name: `AI_${width}x${height}_${stamp}`,
      values: { width, height, variants },
    };
  }

  // 匯入用的回傳文字（下面「過程記錄」那段會換成：看過程時用回答本體）
  let currentResultText = () => output.value;

  async function importOutputToResize() {
    if (typeof window.importResizeModuleJson !== "function") {
      statusEl.textContent = "找不到 Resize 面板的匯入功能（請 Unload→Load 外掛）";
      return;
    }
    let module;
    try {
      module = toResizeModule(extractJson(currentResultText()));
    } catch (error) {
      statusEl.textContent = "無法匯入：" + (error.message || error);
      return;
    }
    if (!module) {
      statusEl.textContent = "無法匯入：JSON 不是版面.json（width、height、elements）也不是模板格式";
      return;
    }
    await importModuleToResize(module, "AI 回傳的 JSON");
  }

  // 模板（一個或陣列）匯入 Resize 面板；回傳新增了幾個
  async function importModuleToResize(module, label) {
    if (typeof window.importResizeModuleJson !== "function") {
      statusEl.textContent = "找不到 Resize 面板的匯入功能（請 Unload→Load 外掛）";
      return 0;
    }
    // 用點分頁按鈕的方式切過去，Resize 面板延後的預覽更新也會跟著跑
    const tab = document.querySelector('[data-main-tab="resize"]');
    if (tab) {
      tab.click();
    } else if (typeof window.showMainTab === "function") {
      window.showMainTab("resize");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Resize 還在「選擇功能／開始執行」的啟動畫面：自動按「開始執行」，等模板清單載入好再匯入
    if (typeof window.openResizeWorkspace === "function") {
      try {
        await window.openResizeWorkspace();
      } catch (error) {
        statusEl.textContent = "無法開啟 Resize 工作區：" + (error.message || error);
        return 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      // 送出時那份 PSD 還開著：直接當真實素材（Resize 會複製一份，原檔不動），不跳選檔視窗
      const masterFile = sourceDoc;
      const count = await window.importResizeModuleJson(module, label, { masterFile });
      statusEl.textContent = count
        ? `已匯入 Resize 面板：模板「${(Array.isArray(module) ? module : [module]).map((m) => m.name || "").join("」「")}」` +
          (masterFile ? `，真實素材用 ${masterFile.name}` : "（送出時的 PSD 沒有存過檔、找不到檔案：請在跳出的視窗選樣板 PSD，或之後按「上傳kv.psd」）")
        : "沒有匯入任何模板";
      return count;
    } catch (error) {
      statusEl.textContent = "匯入失敗：" + (error.message || error);
      return 0;
    }
  }

  // ----- 相似尺寸：照已經有的排版換算，不叫 AI（規則在 sizereuse.js） -----
  // 回傳 true＝處理完了（套用，或使用者關掉跳窗），不用再送出給 AI
  async function tryReuseSizes() {
    const targets = sizes.filter((size) => size.w > 0 && size.h > 0);
    if (!targets.length || targets.length !== sizes.length || typeof window.sizeReuse !== "object") {
      return false;
    }
    if (typeof ensureModuleStore === "function") {
      await ensureModuleStore();
    }
    const count = Math.max(1, Math.round(Number(layoutCountInput.value)) || 1);
    const layout = readLayoutJson(true);
    const layers = layout ? Object.keys(layout.elements).filter((name) => !layout.elements[name].hidden) : [];
    if (!layers.length) {
      return false; // 沒有開著的 PSD，不知道要排哪些圖層
    }
    const list = targets.map((size) => ({ size, match: window.sizeReuse.find(moduleStore.templates, size, layers, count) }));
    const found = list.filter(({ match }) => match && !match.reason);
    list
      .filter(({ match }) => match && match.reason)
      .forEach(({ size, match }) => addLog(`ℹ️ ${size.w}x${size.h}：${match.reason}，改由 AI 產生`));
    if (found.length < list.length) {
      // 一次好幾個尺寸、只有一部分相似：整批交給 AI，只提醒
      found.forEach(({ size, match }) =>
        addLog(`ℹ️ ${size.w}x${size.h} 可以沿用「${match.template.name}」：只填這個尺寸再送出，就不用花 token`));
      return false;
    }
    const choice = await window.sizeReuse.ask(list);
    if (choice === "ai") {
      addLog("➡️ 選擇透過 AI 產新尺寸");
      return false;
    }
    if (choice !== "reuse") {
      statusEl.textContent = "已取消，沒有送出";
      return true;
    }
    const aspectOf = (name) => {
      const box = layout.elements[name];
      return box && box.w > 0 ? box.h / box.w : 0;
    };
    const built = list.map(({ size, match }) => {
      const result = window.sizeReuse.build(match, size, uniqueModuleName(size.name || composeName(size)), layers, aspectOf);
      addLog(`♻️ ${size.w}x${size.h} 沿用「${match.template.name}」的 ${count} 組 layout，沒有使用 AI`);
      if (result.small.length) {
        addLog(`⚠️ ${size.w}x${size.h}：${result.small.join("、")} 縮小後很小，請檢查看不看得清楚`);
      }
      return result.module;
    });
    await importModuleToResize(built, "沿用相似尺寸的排版");
    statusEl.textContent = `♻️ 沿用相似尺寸，0 token\n${statusEl.textContent}`;
    return true;
  }

  $("btn-ai-import-resize").addEventListener("click", importOutputToResize);
  const autoImport = $("ai-auto-import");
  autoImport.checked = readPref("aiAutoImport", "") === "1";
  autoImport.addEventListener("change", () => writePref("aiAutoImport", autoImport.checked ? "1" : ""));

  // ----- Prompt 設定：版面 JSON、預覽圖／示意圖、尺寸、圖層、產生公版 -----

  const LAYOUT_MARKER = "【原本的版面 JSON】";

  // 勾選的圖層（null＝還沒讀取過 PSD，不過濾）
  let checkedLayers = null;
  // 「可改比例的圖層」：框的寬高比可以依新版面改（例：$Subhead 從兩直排變一列），
  // 裡面的子圖層之後用 Resize 的「AI圖層重製」重排
  let freeLayers = [];
  const isFree = (name) => freeLayers.some((item) => sameLayerName(item, name));

  // 一律讀 Photoshop 目前開著（最前面）的文件；只留 $ 開頭的圖層
  // （Resize 模板只認 $ 圖層；「背景」這類一般圖層送給 AI 只會多一個用不到的元素）。
  // onlyChecked：只留「請勾選預設圖層」有勾的
  function readLayoutJson(onlyChecked = true) {
    let layout = null;
    try {
      layout = typeof window.getActiveDocLayoutJson === "function" ? window.getActiveDocLayoutJson() : null;
    } catch (_error) {
      layout = null;
    }
    if (!layout || !layout.elements) {
      return layout;
    }
    const keep = (name) =>
      String(name).trim().startsWith("$") &&
      (!onlyChecked || !checkedLayers || checkedLayers.some((item) => sameLayerName(item, name)));
    const elements = {};
    Object.keys(layout.elements)
      .filter(keep)
      .forEach((name) => {
        elements[name] = layout.elements[name];
      });
    return { ...layout, order: (layout.order || []).filter(keep), elements };
  }

  function currentDoc() {
    try {
      return app.activeDocument || null;
    } catch (_error) {
      return null;
    }
  }

  // ----- 預覽圖（原圖）＋示意圖（色塊＋圖層名稱） -----
  // 原圖：複製目前文件 → 合併 → 長邊縮到 PREVIEW_MAX_SIDE → 暫存 PNG → base64 → 關掉複本（原檔不動）
  // 示意圖：開一份同尺寸的新文件，照版面 JSON 每個 $ 圖層畫一塊色塊、中間寫名稱 → 暫存 PNG → 關掉
  const PREVIEW_MAX_SIDE = 1024;
  // photo、wire：目前 PSD 的原圖、示意圖；demo：使用者上傳的「Demo圖」（想要的排版參考，選填，有就一起送）
  const shots = { photo: null, wire: null, demo: null }; // 各 { base64, mimeType, width, height, srcW, srcH, scale, name }
  let previewKind = "photo";

  function previewSize(doc) {
    const srcW = Math.round(unitNumber(doc.width));
    const srcH = Math.round(unitNumber(doc.height));
    const scale = Math.min(1, PREVIEW_MAX_SIDE / Math.max(srcW, srcH));
    return {
      srcW,
      srcH,
      scale: Math.round(scale * 10000) / 10000,
      width: Math.max(1, Math.round(srcW * scale)),
      height: Math.max(1, Math.round(srcH * scale)),
    };
  }

  async function readPng(file) {
    const buffer = await file.read({ format: formats.binary });
    return arrayBufferToBase64(buffer);
  }

  async function capturePhoto(doc) {
    const size = previewSize(doc);
    const folder = await localFileSystem.getTemporaryFolder();
    const file = await folder.createFile("ai-preview.png", { overwrite: true });
    await runModal(async () => {
      const copy = await doc.duplicate("AI預覽_暫存");
      try {
        await copy.flatten();
        if (size.scale < 1) {
          await copy.resizeImage(size.width, size.height);
        }
        await copy.saveAs.png(file, { compression: 6 }, true);
      } finally {
        await closeDocumentQuietly(copy);
        try {
          app.activeDocument = doc;
        } catch (_error) {
          // 忽略
        }
      }
    }, "匯出 AI 預覽圖");
    return { ...size, base64: await readPng(file), mimeType: "image/png", name: String(doc.name || "") };
  }

  async function captureWire(doc, layout) {
    const size = previewSize(doc);
    const names = Object.keys((layout && layout.elements) || {}).filter((name) => !sameLayerName(name, "$BG"));
    if (!names.length) {
      throw new Error("目前 PSD 沒有可以畫的 $ 圖層");
    }
    const rects = {};
    names.forEach((name) => {
      const spec = layout.elements[name];
      rects[name] = {
        left: Math.round(Number(spec.x) * size.scale),
        top: Math.round(Number(spec.y) * size.scale),
        width: Math.max(4, Math.round(Number(spec.w) * size.scale)),
        height: Math.max(4, Math.round(Number(spec.h) * size.scale)),
      };
    });
    // 面積大的先畫（在下面），小的疊在上面才不會被蓋住
    names.sort((a, b) => rects[b].width * rects[b].height - rects[a].width * rects[a].height);
    const colors = buildColorsFor(names);
    const folder = await localFileSystem.getTemporaryFolder();
    const file = await folder.createFile("ai-wireframe.png", { overwrite: true });
    await runModal(async () => {
      const wire = await createBlankDocument(size.width, size.height, "AI示意圖_暫存");
      try {
        app.activeDocument = wire;
        await makeNamedPixelLayer("底色");
        await fillSelectionRect({ left: 0, top: 0, width: size.width, height: size.height }, "EFEFEF");
        const layers = {};
        for (let i = 0; i < names.length; i += 1) {
          await makeNamedPixelLayer(`${names[i]} 色塊`);
          await fillSelectionRect(rects[names[i]], colors[i]);
          layers[names[i]] = wire.activeLayers && wire.activeLayers[0];
        }
        // 色塊全部畫完才加字（建字之後 batchPlay 會失敗）
        for (const name of names) {
          if (layers[name]) {
            await labelRectLayer(wire, layers[name], rects[name], name);
          }
        }
        await wire.saveAs.png(file, { compression: 6 }, true);
      } finally {
        await closeDocumentQuietly(wire);
        try {
          app.activeDocument = doc;
        } catch (_error) {
          // 忽略
        }
      }
    }, "產生 AI 示意圖");
    return { ...size, base64: await readPng(file), mimeType: "image/png", name: String(doc.name || "") };
  }

  let wireError = ""; // 示意圖最近一次產生失敗的原因（下拉選「示意圖」時顯示）
  let wireBusy = false;

  // 顯示下拉選單選的那一張；選「示意圖」但還沒有（或產生失敗）時不再偷偷改顯示原圖，
  // 而是顯示原因，並自動再產生一次
  function showShot() {
    const img = $("ai-preview-img");
    const info = $("ai-preview-info");
    const shot = shots[previewKind];
    if (shot) {
      img.src = `data:${shot.mimeType};base64,${shot.base64}`;
      img.style.display = "";
      if (previewKind === "demo") {
        info.textContent = `Demo圖：${shot.srcW}x${shot.srcH}`;
        info.title = shot.name;
      } else if (shots.photo) {
        info.textContent = `目前 PSD 尺寸：${shots.photo.srcW}x${shots.photo.srcH}`;
      }
      return;
    }
    img.style.display = "none";
    if (previewKind === "demo") {
      info.textContent = "還沒上傳 Demo圖（選填）";
      return;
    }
    if (previewKind === "wire") {
      info.textContent = wireBusy ? "示意圖產生中…" : `示意圖還沒產生${wireError ? `：${wireError}` : ""}`;
      if (!wireBusy && shots.photo) {
        generateWire();
      }
    }
  }

  async function generateWire() {
    const doc = currentDoc();
    if (!doc || wireBusy) {
      return;
    }
    wireBusy = true;
    showShot();
    try {
      shots.wire = await captureWire(doc, readLayoutJson(true));
      wireError = "";
    } catch (error) {
      shots.wire = null;
      wireError = String(error && error.message ? error.message : error);
      statusEl.textContent = `示意圖產生失敗：${wireError}`;
    } finally {
      wireBusy = false;
    }
    if (shots.wire || previewKind !== "wire") {
      showShot();
    } else {
      $("ai-preview-info").textContent = `示意圖產生失敗：${wireError}`;
    }
  }

  const previewPicker = $("ai-preview-kind");
  if (previewPicker) {
    previewPicker.addEventListener("change", (event) => {
      const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
      previewKind = index === 2 ? "demo" : index === 1 ? "wire" : "photo";
      showShot();
    });
  }

  // ----- Demo圖：想要的排版參考（png／jpg／psd…，選填）。用 Photoshop 打開、合併縮圖成 PNG，送出時一起附上 -----
  async function uploadDemo() {
    let file;
    try {
      file = await localFileSystem.getFileForOpening({ types: ["png", "jpg", "jpeg", "webp", "psd", "psb", "tif", "tiff"] });
    } catch (error) {
      statusEl.textContent = `無法選擇檔案：${error.message || error}`;
      return;
    }
    if (!file) {
      return;
    }
    statusEl.textContent = `讀取 Demo圖：${file.name}…`;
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
      const shot = await capturePhoto(doc); // 複製一份合併、縮圖，原檔不動
      shots.demo = { ...shot, name: file.name };
      previewKind = "demo";
      if (previewPicker && typeof setPickerIndex === "function") {
        setPickerIndex(previewPicker, 2);
      }
      showShot();
      // 選單換值的畫面更新有時比較慢：稍等再顯示一次，確定預覽是 Demo圖
      setTimeout(() => {
        previewKind = "demo";
        showShot();
      }, 80);
      // 新尺寸帶入 Demo圖 的尺寸（第一組；之後可以自己改）
      if (sizes.length && shot.srcW > 0 && shot.srcH > 0) {
        sizes[0].w = shot.srcW;
        sizes[0].h = shot.srcH;
        sizes[0].name = composeName(sizes[0]);
        renderSizeRows();
      }
      const swapped = applyRulesTemplate(false);
      statusEl.textContent =
        `已上傳 Demo圖：${file.name}（${shot.srcW}x${shot.srcH}），新尺寸已帶入 ${shot.srcW}x${shot.srcH}，送出時會一起附上` +
        (swapped ? "；排版說明換成 Demo圖 範本" : "；排版說明已經改過，沒有換範本（要換請按「還原預設」）");
    } catch (error) {
      statusEl.textContent = `Demo圖讀取失敗：${error && error.message ? error.message : error}`;
    } finally {
      // 外掛自己打開的就關掉（原本就開著的留著）
      if (doc && !opened) {
        await runModal(() => closeDocumentQuietly(doc), "關閉 Demo圖").catch(() => {});
      }
    }
    const clear = $("btn-ai-demo-clear");
    if (clear) {
      clear.style.display = shots.demo ? "" : "none";
    }
  }
  if ($("btn-ai-demo-upload")) {
    $("btn-ai-demo-upload").addEventListener("click", uploadDemo);
  }
  if ($("btn-ai-demo-clear")) {
    $("btn-ai-demo-clear").addEventListener("click", () => {
      shots.demo = null;
      $("btn-ai-demo-clear").style.display = "none";
      applyRulesTemplate(false); // 還是 Demo圖 範本（沒改過）就換回通用原則
      statusEl.textContent = "已移除 Demo圖";
      showShot();
    });
  }

  // 點縮圖：跳出放大的視窗
  $("ai-preview-img").addEventListener("click", async () => {
    const shot = shots[previewKind] || shots.photo || shots.wire;
    const dialog = $("ai-preview-dialog");
    if (!shot || !dialog) {
      return;
    }
    $("ai-preview-large").src = `data:${shot.mimeType};base64,${shot.base64}`;
    const title = `${previewKind === "wire" ? "示意圖" : previewKind === "demo" ? "Demo圖" : "原圖"}：${shot.name}（${shot.srcW}x${shot.srcH}）`;
    openDialogCount += 1;
    try {
      await (dialog.uxpShowModal
        ? dialog.uxpShowModal({ title, resize: "both", size: { width: 920, height: 820 } })
        : dialog.showModal());
    } finally {
      releaseDialog();
    }
  });
  $("btn-ai-preview-close").addEventListener("click", () => $("ai-preview-dialog").close());
  if ($("btn-ai-models-close")) {
    $("btn-ai-models-close").addEventListener("click", () => $("ai-models-dialog").close(""));
  }

  // ----- 尺寸（模板名稱＋寬 x 高，可以好幾組） -----

  // 新尺寸：每次打開外掛都從「1 組、全部空白」開始，由使用者自己填（不帶入上次的值、不寫死任何尺寸）
  let sizes = [{ name: "", w: 0, h: 0, suffix: "AI" }];

  // 只在這次開著外掛時記在 sizes 裡，不存到下次
  function saveSizes() {}

  // 模板名稱規則：「寬x高_命名」，例如 600x400_AI、960x1200_春節
  //   - 改寬或高：名稱前面的「寬x高」跟著變，「_」後面的命名不動
  //   - 改名稱：開頭是「數字x數字」就把寬、高帶進新尺寸欄位；「_」後面是命名（沒寫就用 AI）
  const DEFAULT_SUFFIX = "AI";
  const NAME_SIZE_RE = /^\s*(\d+)\s*[xX×]\s*(\d+)\s*(?:_(.*))?$/;

  function composeName(size) {
    return size.w > 0 && size.h > 0 ? `${size.w}x${size.h}_${size.suffix || DEFAULT_SUFFIX}` : "";
  }
  function autoName(size) {
    return composeName(size);
  }

  // 舊的存檔（AI_600x400 這種）換成新規則
  sizes.forEach((size) => {
    const m = NAME_SIZE_RE.exec(String(size.name || ""));
    if (m) {
      size.suffix = (m[3] || "").trim() || DEFAULT_SUFFIX;
    } else if (!size.name || /^AI_\d+x\d+$/.test(size.name) || size.autoName) {
      size.suffix = DEFAULT_SUFFIX;
    } else {
      size.suffix = size.suffix || DEFAULT_SUFFIX;
    }
    if (size.w > 0 && size.h > 0) {
      size.name = composeName(size);
    }
    delete size.autoName;
  });

  function renderSizeRows() {
    const box = $("ai-size-rows");
    box.innerHTML = "";
    sizes.forEach((size, index) => {
      const row = document.createElement("div");
      row.className = "ai-size-row";
      row.innerHTML =
        `<div class="ai-row"><span class="prompt-unit ai-row-label">模板名稱${sizes.length > 1 ? ` ${index + 1}` : ""}</span>` +
        `<input class="prompt-input" data-k="name" style="flex: 1" placeholder="寬x高_命名（例：600x400_AI）" /></div>` +
        `<div class="ai-row"><span class="prompt-unit ai-row-label">新尺寸</span>` +
        `<span class="prompt-unit">寬</span><input class="prompt-input prompt-input-size" data-k="w" type="number" min="1" />` +
        `<span class="prompt-unit">x 高</span><input class="prompt-input prompt-input-size" data-k="h" type="number" min="1" />` +
        `<span class="prompt-unit">px</span></div>`;
      const nameInput = row.querySelector('[data-k="name"]');
      const wInput = row.querySelector('[data-k="w"]');
      const hInput = row.querySelector('[data-k="h"]');
      nameInput.value = size.name || "";
      wInput.value = size.w || "";
      hInput.value = size.h || "";
      // 寬、高 → 名稱前面的「寬x高」
      const onSize = () => {
        size.w = Math.round(Number(wInput.value)) || 0;
        size.h = Math.round(Number(hInput.value)) || 0;
        size.name = composeName(size);
        nameInput.value = size.name;
        saveSizes();
      };
      wInput.addEventListener("input", onSize);
      hInput.addEventListener("input", onSize);
      // 名稱 → 寬、高（開頭是「寬x高」時）＋「_」後面的命名
      nameInput.addEventListener("input", () => {
        const text = String(nameInput.value || "");
        const m = NAME_SIZE_RE.exec(text);
        if (m) {
          size.w = Number(m[1]) || 0;
          size.h = Number(m[2]) || 0;
          wInput.value = size.w || "";
          hInput.value = size.h || "";
          size.suffix = (m[3] || "").trim();
        }
        size.name = text.trim();
        saveSizes();
      });
      // 離開名稱欄時補齊格式（例如只打了 960x1200 → 960x1200_AI）
      nameInput.addEventListener("change", () => {
        if (NAME_SIZE_RE.test(String(nameInput.value || "")) && size.w > 0 && size.h > 0) {
          size.name = composeName(size);
          nameInput.value = size.name;
          saveSizes();
        }
      });
      box.appendChild(row);
    });
    $("ai-size-count").value = sizes.length;
  }
  renderSizeRows();

  function applySizeCount() {
    const count = Math.max(1, Math.min(10, Math.round(Number($("ai-size-count").value)) || 1));
    while (sizes.length < count) {
      sizes.push({ name: "", w: 0, h: 0, suffix: DEFAULT_SUFFIX });
    }
    sizes = sizes.slice(0, count);
    saveSizes();
    renderSizeRows();
  }
  $("ai-size-count").addEventListener("change", applySizeCount);

  const layoutCountInput = $("ai-layout-count");
  layoutCountInput.value = "1"; // 每次打開都從 1 組開始
  function applyLayoutCount() {
    const count = Math.max(1, Math.min(20, Math.round(Number(layoutCountInput.value)) || 1));
    layoutCountInput.value = count;
  }
  layoutCountInput.addEventListener("change", applyLayoutCount);

  // 數量欄位右邊的 ▲▼：加減 1（不超過 min／max），再套用
  const COUNT_APPLY = { "ai-size-count": applySizeCount, "ai-layout-count": applyLayoutCount };
  document.querySelectorAll("#tool-claude [data-ai-step]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = $(button.getAttribute("data-ai-step"));
      const min = Number(input.getAttribute("min")) || 1;
      const max = Number(input.getAttribute("max")) || 99;
      const next = (Math.round(Number(input.value)) || min) + Number(button.getAttribute("data-dir"));
      input.value = Math.max(min, Math.min(max, next));
      COUNT_APPLY[input.id]();
    });
  });

  // ----- 圖層勾選＋圖層說明 -----

  const descBox = $("ai-layer-desc");

  // 「$Product：說明」→ { "$Product": "說明" }
  function parseDescriptions() {
    const map = {};
    String(descBox.value || "").split(/\r?\n/).forEach((line) => {
      const m = /^\s*[-－•]?\s*(\$[^：:\s]+)\s*[：:]\s*(.*)$/.exec(line);
      if (m) {
        map[m[1]] = m[2].trim();
      }
    });
    return map;
  }

  function syncDescriptions() {
    const old = parseDescriptions();
    descBox.value = (checkedLayers || []).map((name) => `${name}：${old[name] || ""}`).join("\n");
  }

  function renderLayerChecks(names) {
    const box = $("ai-layer-checks");
    box.innerHTML = "";
    const before = checkedLayers;
    // 之前讀過的圖層照之前的勾選；新的預設勾
    checkedLayers = names.filter((name) => !before || !allLayers.includes(name) || before.includes(name));
    allLayers = names.slice();
    names.forEach((name) => {
      const label = document.createElement("label");
      label.className = "prompt-unit";
      const box2 = document.createElement("input");
      box2.type = "checkbox";
      box2.checked = checkedLayers.includes(name);
      box2.addEventListener("change", () => {
        checkedLayers = allLayers.filter((item) =>
          item === name ? box2.checked : checkedLayers.includes(item)
        );
        syncDescriptions();
        renderFreeChecks();
        renderBinds();
      });
      label.appendChild(box2);
      label.appendChild(document.createTextNode(` ${name}`));
      box.appendChild(label);
    });
    syncDescriptions();
    renderFreeChecks();
    if (shots.demo) {
      applyRulesTemplate(false); // Demo圖 範本的圖層列點跟著目前的圖層
    }
  }

  // 勾「可改比例」：在「排版說明」最後加一行「N. $圖層：」讓使用者接著寫要怎麼排（編號接在最後一條後面）；
  // 取消勾：那一行還沒寫內容就拿掉（寫了內容的保留，不刪使用者寫的字）
  const freeAdded = new Set(); // 勾「可改比例」自動加的那幾行（取消勾時只拿掉這些，範本本來就有的不動）
  function syncFreeRule(name, on) {
    const input = $("ai-design-rules");
    if (!input) {
      return;
    }
    const untouched = input.value === rulesTemplate; // 使用者還沒改過：改完仍算範本，之後可以自動換
    const lines = String(input.value || "").split(/\r?\n/);
    const escaped = name.replace(/[$]/g, "\\$");
    const lineRe = new RegExp(`^\\s*\\d+\\s*[.．、]\\s*${escaped}(?![A-Za-z0-9_])`, "i");
    const stubRe = new RegExp(`^\\s*\\d+\\s*[.．、]\\s*${escaped}\\s*[：:]?\\s*$`, "i");
    if (on) {
      if (lines.some((line) => lineRe.test(line))) {
        return; // 已經有這個圖層的那一行
      }
      const numbers = lines.map((line) => /^\s*(\d+)\s*[.．、]/.exec(line)).filter(Boolean).map((m) => Number(m[1]));
      const next = numbers.length ? Math.max(...numbers) + 1 : 1;
      while (lines.length && !lines[lines.length - 1].trim()) {
        lines.pop();
      }
      lines.push(`${next}. ${name}：`);
      freeAdded.add(name);
    } else {
      if (!freeAdded.has(name)) {
        return;
      }
      freeAdded.delete(name);
      const index = lines.findIndex((line) => stubRe.test(line));
      if (index < 0) {
        return;
      }
      lines.splice(index, 1);
    }
    const byAi = input.value === writtenRules;
    input.value = lines.join("\n");
    if (untouched) {
      rulesTemplate = input.value;
    }
    if (byAi) {
      writtenRules = input.value; // AI 寫的加這一行，還是算 AI 寫的
    }
  }

  // 「可改比例的圖層」勾選框：只列有勾的圖層（$BG 本來就滿版，不列）
  function renderFreeChecks() {
    const box = $("ai-free-ratio-checks");
    if (!box) {
      return;
    }
    const names = (checkedLayers || allLayers).filter((name) => !sameLayerName(name, "$BG"));
    freeLayers = freeLayers.filter((name) => names.includes(name));
    box.innerHTML = "";
    if (!names.length) {
      const hint = document.createElement("span");
      hint.className = "prompt-unit";
      hint.textContent = "（按「讀取目前 PSD」帶入）";
      box.appendChild(hint);
      return;
    }
    names.forEach((name) => {
      const label = document.createElement("label");
      label.className = "prompt-unit";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = freeLayers.includes(name);
      check.addEventListener("change", () => {
        freeLayers = names.filter((item) => (item === name ? check.checked : freeLayers.includes(item)));
        syncFreeRule(name, check.checked);
        if (check.checked) {
          // 要改形狀就不能跟別的圖層綁在一起
          bindGroups.filter((group) => inGroup(group, name)).forEach((group) => {
            group.on = false;
          });
          renderBinds();
        }
      });
      label.appendChild(check);
      label.appendChild(document.createTextNode(` ${name}`));
      box.appendChild(label);
    });
  }
  let allLayers = [];

  // ----- 圖層群組：原圖裡疊在一起的（例如 $Subhead 兩條春聯夾著 $Product），排版時當成一張圖 -----
  // 讀取 PSD 後是空的，由使用者自己綁，或在「圖層配對」「一鍵產prompt」時請 AI 判斷
  // 給 AI 的版面只留代表圖層（有 $Product 就用它），框＝整組的外框；匯入時照原圖的相對位置拆回每個圖層
  const BIND_NOTE = "綁成一組的圖層";
  const BIND_PREF = "aiSentBinds";
  let bindGroups = []; // [{ names, on }]
  let bindKey = ""; // 群組屬於哪份 PSD、哪些圖層
  let bindDecided = false; // 使用者或 AI 決定過了（決定「不用綁」也算），一鍵不再問、不蓋掉
  let bindPicks = []; // 「自己綁」勾選的圖層

  const inGroup = (group, name) => group.names.some((item) => sameLayerName(item, name));
  // 目前有效的：有勾，而且至少兩個圖層會出現在新版面
  function activeBinds() {
    return bindGroups
      .filter((group) => group.on)
      .map((group) => group.names.filter((name) => (checkedLayers || []).includes(name)))
      .filter((names) => names.length > 1);
  }

  // 讀到新的 PSD（或圖層不一樣了）：從空的開始；同一份就保留
  function refreshBinds(source) {
    const key = JSON.stringify([source, allLayers]);
    if (key !== bindKey) {
      bindKey = key;
      bindPicks = [];
      bindGroups = [];
      bindDecided = false;
    }
    renderBinds();
  }

  // 決定好的群組記下來：同一份 KV 下次一鍵不用再問 AI
  const bindStoreKey = () => JSON.stringify(["sizeGroups", bindKey]);
  function decideBinds() {
    bindDecided = true;
    const on = bindGroups.filter((group) => group.on).map((group) => group.names);
    window.askAi.descStore.save(bindStoreKey(), [["groups", JSON.stringify(on)]]);
  }
  function storedBinds() {
    const saved = window.askAi.descStore.load(bindStoreKey());
    try {
      return saved ? JSON.parse(saved.get("groups")) : null;
    } catch (_error) {
      return null;
    }
  }

  // 請 AI 在「圖層配對」時一起判斷
  const BIND_ASK = {
    rules: [
      "- 另外判斷哪些圖層要綁成一組：在原圖裡疊在一起、是同一個設計，分開擺就會壞掉的才算" +
        "（例如左右兩排字中間夾著商品、貼在商品上的標籤）。只是排在附近的不要綁；沒有就給空陣列。",
    ],
    example: { groups: [["$圖層A", "$圖層B"]] },
  };

  const touching = (a, b) =>
    Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x) && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);

  // AI 回傳的群組 → [[名稱…]…]。沒有真的疊到別人的、$BG、使用者要改比例的圖層不綁；一個圖層只在一組裡
  function readBinds(body, layout) {
    let groups = [];
    try {
      groups = extractJson(body).groups;
    } catch (_error) {
      groups = [];
    }
    const used = [];
    return (Array.isArray(groups) ? groups : [])
      .map((group) => {
        const names = Object.keys(layout.elements).filter(
          (name) =>
            Array.isArray(group) &&
            group.some((item) => sameLayerName(String(item).trim(), name)) &&
            !sameLayerName(name, "$BG") &&
            !isFree(name) &&
            !used.includes(name)
        );
        const kept = names.filter((name) =>
          names.some((other) => other !== name && touching(layout.elements[name], layout.elements[other]))
        );
        used.push(...(kept.length > 1 ? kept : []));
        return kept;
      })
      .filter((names) => names.length > 1);
  }

  // 套用 AI（或上次）決定的群組；使用者已經自己決定過就不動。回傳套用了哪些
  function applyBinds(groups) {
    if (bindDecided) {
      return [];
    }
    // 勾了「可改比例」的要換形狀，不能跟別的綁在一起（例如上次這份 KV 綁過，這次要把 $Subhead 改成一列）：
    // 這種群組只列出來、不勾
    bindGroups = groups.map((names) => ({
      names: allLayers.filter((name) => names.includes(name)),
      on: !names.some((name) => isFree(name)),
    }));
    if (bindGroups.every((group) => group.on)) {
      decideBinds();
    } else {
      bindDecided = true; // 只有這次不綁，記住的群組留給別的尺寸用
    }
    renderBinds();
    return bindGroups.filter((group) => group.on).map((group) => group.names.join("＋"));
  }

  // 綁在一起的形狀固定，不能同時「可改比例」
  function dropFree(names) {
    names.filter((name) => freeLayers.includes(name)).forEach((name) => syncFreeRule(name, false));
    freeLayers = freeLayers.filter((name) => !names.includes(name));
  }

  function turnOn(group) {
    // 一個圖層只能在一組裡
    bindGroups.forEach((other) => {
      if (other !== group && other.names.some((name) => inGroup(group, name))) {
        other.on = false;
      }
    });
    group.on = true;
    dropFree(group.names);
    renderFreeChecks();
  }

  function checkRow(box, text, checked, onChange) {
    const label = document.createElement("label");
    label.className = "prompt-unit";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = checked;
    check.addEventListener("change", () => onChange(check.checked));
    label.appendChild(check);
    label.appendChild(document.createTextNode(` ${text}`));
    box.appendChild(label);
  }

  function renderBinds() {
    syncBindRules();
    const list = $("ai-bind-list");
    const picks = $("ai-bind-picks");
    list.innerHTML = "";
    picks.innerHTML = "";
    const layers = (checkedLayers || []).filter((name) => !sameLayerName(name, "$BG"));
    const shown = bindGroups.filter((group) => group.names.filter((name) => layers.includes(name)).length > 1);
    if (!shown.length) {
      const hint = document.createElement("span");
      hint.className = "prompt-unit";
      hint.textContent = layers.length ? "（還沒有：在上面勾選後按「綁成一組」，或按「一鍵產prompt」讓 AI 判斷）" : "（按「讀取目前 PSD」帶入）";
      list.appendChild(hint);
    }
    shown.forEach((group) => {
      const item = document.createElement("div");
      item.className = "ai-bind-item";
      list.appendChild(item);
      checkRow(item, group.names.filter((name) => layers.includes(name)).join("＋"), group.on, (on) => {
        if (on) {
          turnOn(group);
        } else {
          group.on = false;
        }
        decideBinds();
        renderBinds();
      });
      const remove = document.createElement("div");
      remove.className = "ai-bind-remove";
      remove.textContent = "×";
      remove.title = "刪除這個群組（圖層不會被刪掉）";
      remove.addEventListener("click", () => {
        bindGroups.splice(bindGroups.indexOf(group), 1);
        decideBinds();
        renderBinds();
      });
      item.appendChild(remove);
    });
    $("ai-bind-custom").style.display = layers.length > 1 ? "" : "none";
    bindPicks = bindPicks.filter((name) => layers.includes(name));
    layers.forEach((name) => {
      checkRow(picks, name, bindPicks.includes(name), (on) => {
        bindPicks = layers.filter((item) => (item === name ? on : bindPicks.includes(item)));
      });
    });
  }

  $("btn-ai-bind-add").addEventListener("click", () => {
    if (bindPicks.length < 2) {
      app.showAlert("請先勾選 2 個以上要綁在一起的圖層");
      return;
    }
    const names = bindPicks;
    let group = bindGroups.find((item) => item.names.length === names.length && names.every((name) => inGroup(item, name)));
    if (!group) {
      group = { names, on: true };
      bindGroups.push(group);
    }
    turnOn(group);
    decideBinds();
    bindPicks = [];
    renderBinds();
  });

  // 圖層群組在「排版說明」裡的那一條：外掛自動寫，跟著群組的勾選增減
  const BIND_RULE_RE = /^\s*\d+\s*[.．、]\s*.*是同一組：照原圖的相對位置/;
  function syncBindRules() {
    if (!rulesInput) {
      return;
    }
    const untouched = rulesInput.value === rulesTemplate;
    const byAi = rulesInput.value === writtenRules;
    const lines = String(rulesInput.value || "").replace(/\s+$/, "").split(/\r?\n/).filter((line) => !BIND_RULE_RE.test(line));
    const numbers = lines.map((line) => /^\s*(\d+)\s*[.．、]/.exec(line)).filter(Boolean).map((m) => Number(m[1]));
    let next = numbers.length ? Math.max(...numbers) + 1 : 1;
    bindLayout(readLayoutJson(true)).binds.forEach(({ lead, members }) => {
      const names = members.map((item) => item.name).join("＋");
      lines.push(`${next}. ${names} 是同一組：照原圖的相對位置一起移動、等比縮放，當成一張圖（其他條寫到 ${lead} 就是指這一組）。`);
      next += 1;
    });
    rulesInput.value = lines.join("\n");
    // 只是外掛加減這一條：範本還是範本、AI 寫的還是 AI 寫的
    if (untouched) {
      rulesTemplate = rulesInput.value;
    }
    if (byAi) {
      writtenRules = rulesInput.value;
    }
  }

  // 版面 → 給 AI 的版面（每組只留代表圖層）＋ binds：[{ lead, ratio, members: [{ name, x, y, w, h }] }]（佔整組外框的比例）
  function bindLayout(layout) {
    if (!layout || !layout.elements) {
      return { layout, binds: [] };
    }
    const elements = { ...layout.elements };
    let order = (layout.order || Object.keys(elements)).slice();
    const binds = [];
    activeBinds().forEach((group) => {
      const names = group.filter((name) => elements[name]);
      if (names.length < 2) {
        return;
      }
      const boxes = names.map((name) => elements[name]);
      const x = Math.min(...boxes.map((b) => b.x));
      const y = Math.min(...boxes.map((b) => b.y));
      const w = Math.max(...boxes.map((b) => b.x + b.w)) - x;
      const h = Math.max(...boxes.map((b) => b.y + b.h)) - y;
      const area = (name) => elements[name].w * elements[name].h;
      const lead =
        names.find((name) => sameLayerName(name, "$Product")) || names.slice().sort((a, b) => area(b) - area(a))[0];
      binds.push({
        lead,
        ratio: w / h,
        members: names.map((name) => {
          const b = elements[name];
          return { name, x: (b.x - x) / w, y: (b.y - y) / h, w: b.w / w, h: b.h / h };
        }),
      });
      names.forEach((name) => delete elements[name]);
      elements[lead] = { x, y, w, h };
      order = order.filter((name) => name === lead || !names.includes(name));
    });
    return { layout: { ...layout, order, elements }, binds };
  }

  // Prompt 裡說明每一組；desc(名稱)：圖層說明
  function bindLines(binds, desc) {
    return binds.map(({ lead, members }) => {
      const others = members.map((item) => item.name).filter((name) => name !== lead);
      const what = members.map(({ name }) => (desc(name) ? `${name} 是${desc(name)}` : "")).filter(Boolean).join("；");
      return (
        `- ${BIND_NOTE}：下面的 ${lead} 代表 ${members.map((item) => item.name).join("＋")}，原圖裡它們疊在一起，` +
        `會照原圖的相對位置一起縮放，請當成一張圖來排。${what ? `（${what}）` : ""}` +
        `${others.join("、")} 不用另外輸出；其他地方寫到 ${others.join("、")} 要單獨擺放的都略過。`
      );
    });
  }

  // 記下這次給 AI 的分組，匯入時照這個拆（重開外掛也還在）
  const saveBinds = (binds) => writePref(BIND_PREF, JSON.stringify(binds));
  function savedBinds() {
    try {
      return JSON.parse(readPref(BIND_PREF, "[]")) || [];
    } catch (_error) {
      return [];
    }
  }

  // AI 回傳的一個版面：代表圖層的框 → 照原圖的相對位置拆回每個圖層。框的比例不準時等比縮放、置中
  function unbindElements(source, width, height) {
    const elements = { ...source };
    savedBinds().forEach(({ lead, ratio, members }) => {
      const key = Object.keys(elements).find((name) => sameLayerName(name, lead));
      const e = key && elements[key];
      if (!e) {
        return;
      }
      const pick = (px, percent, total) =>
        px != null && Number.isFinite(Number(px)) ? Number(px) : ((Number(percent) || 0) / 100) * total;
      const left = pick(e.x, e.leftPercent, width);
      const top = pick(e.y, e.topPercent, height);
      const boxW = pick(e.w != null ? e.w : e.width, e.widthPercent, width);
      const boxH = pick(e.h != null ? e.h : e.height, e.heightPercent, height);
      if (!(boxW > 0 && boxH > 0)) {
        return;
      }
      const w = Math.min(boxW, boxH * ratio);
      const h = w / ratio;
      const x = left + (boxW - w) / 2;
      const y = top + (boxH - h) / 2;
      delete elements[key];
      members.forEach((item) => {
        const own = Object.keys(elements).find((name) => sameLayerName(name, item.name));
        if (own) {
          delete elements[own]; // AI 還是另外寫了這個圖層：以綁定的為準
        }
        elements[item.name] = { x: x + item.x * w, y: y + item.y * h, w: item.w * w, h: item.h * h };
      });
    });
    return elements;
  }

  // 圖層說明屬於哪一份 PSD：每份 KV 的圖層都叫 $Logo、$Headline…，換 KV 時不能沿用
  let descSource = "";
  const descKey = () => JSON.stringify(["size", descSource]);

  function rememberDescriptions() {
    if (descSource) {
      window.askAi.descStore.save(
        descKey(),
        Object.entries(parseDescriptions()).map(([name, desc]) => [name.toLowerCase(), desc])
      );
    }
  }

  // 讀到新的 PSD：清掉上一份的說明，帶入這份上次寫過的
  function switchDescriptions(source) {
    if (source === descSource) {
      return;
    }
    if (descSource) {
      descBox.value = "";
    }
    descSource = source;
    const known = window.askAi.descStore.load(descKey());
    const now = parseDescriptions();
    descBox.value = (checkedLayers || [])
      .map((name) => `${name}：${now[name] || (known && known.get(name.toLowerCase())) || ""}`)
      .join("\n");
    if (known) {
      statusEl.textContent = "已帶入這份 PSD 上次的圖層說明（圖裡的文字有改的話，請重新按「圖層配對」）";
    }
  }

  // 「讀取目前 PSD」：尺寸、$ 圖層、原圖、示意圖一次讀好
  async function readCurrentPsd({ wire = true } = {}) {
    const doc = currentDoc();
    if (!doc) {
      throw new Error("沒有開著的 PSD：請先在 Photoshop 打開 PSD");
    }
    // 尺寸先顯示（就算後面的預覽圖失敗也看得到）
    const size = previewSize(doc);
    $("ai-preview-info").textContent = `目前 PSD 尺寸：${size.srcW}x${size.srcH}`;
    $("ai-preview-info").title = String(doc.name || "");
    // 每一步各自處理錯誤：一步失敗不會讓其他步驟都沒做
    const problems = [];
    try {
      const all = readLayoutJson(false);
      const names = all ? (all.order || Object.keys(all.elements)).slice().reverse() : []; // 上層在前
      if (names.join("|") !== allLayers.join("|") || !String(descBox.value || "").trim()) {
        renderLayerChecks(names);
      }
      switchDescriptions(String(doc.name || ""));
      refreshBinds(String(doc.name || ""));
    } catch (error) {
      problems.push(`圖層：${error && error.message ? error.message : error}`);
    }
    try {
      shots.photo = await capturePhoto(doc);
    } catch (error) {
      shots.photo = null;
      problems.push(`原圖：${error && error.message ? error.message : error}`);
    }
    if (wire) {
      try {
        shots.wire = await captureWire(doc, readLayoutJson(true));
        wireError = "";
      } catch (error) {
        shots.wire = null;
        wireError = String(error && error.message ? error.message : error);
        problems.push(`示意圖：${wireError}`);
      }
    }
    showShot();
    if (problems.length) {
      throw new Error(problems.join("；"));
    }
    return shots;
  }

  // addLog 在下面才定義；這裡先包一層
  function addLogSafe(message) {
    if (typeof addLog === "function") {
      addLog(message);
    }
  }

  let reading = false;

  async function readCurrentPsdWithStatus() {
    if (reading) {
      return;
    }
    reading = true;
    statusEl.textContent = "讀取目前 PSD 中（預覽圖、示意圖、圖層）…";
    try {
      const result = await readCurrentPsd();
      statusEl.textContent =
        `已讀取 ${result.photo.name}（${result.photo.srcW}x${result.photo.srcH}，${allLayers.length} 個 $ 圖層），` +
        "預覽圖／示意圖都好了（點縮圖放大）";
    } catch (error) {
      statusEl.textContent = "讀取目前 PSD 有部分失敗：" + (error && error.message ? error.message : error);
    } finally {
      reading = false;
    }
  }

  $("btn-ai-capture-preview").addEventListener("click", readCurrentPsdWithStatus);

  // 進到「AI工具」時（tools.js 通知）：不自動讀取，只提示——要按「讀取目前 PSD」才會抓目前 PSD 的圖層和預覽
  window.onAiToolShown = () => {
    if (shots.photo || reading || job) {
      return;
    }
    if (!currentDoc()) {
      $("ai-preview-info").textContent = "目前 PSD 尺寸：沒有開著的 PSD";
      statusEl.textContent = "Photoshop 沒有開著的 PSD：打開後按「讀取目前 PSD」";
      return;
    }
    $("ai-preview-info").textContent = "還沒讀取";
    statusEl.textContent = "要用目前的 PSD：按右邊的「讀取目前 PSD」";
  };

  // ----- 「確認prompt設定」：照上面的設定產生 Prompt 公版 -----

  // 跟 Prompt模板 一樣的安全邊距算法
  function safeMarginFor(w, h) {
    return Math.min(48, Math.max(8, Math.round(Math.min(w, h) * 0.04)));
  }

  // 固定大小類：面積倍率 a ≤ 1 照 a 縮小；a > 1 只放大 √a
  function fixedScaleFor(w, h, srcW, srcH) {
    const a = Math.sqrt((w * h) / (srcW * srcH));
    return Math.round((a <= 1 ? a : Math.sqrt(a)) * 1000) / 1000;
  }

  const FIXED_LAYERS = ["$Logo", "$CTA", "$URL", "$Badge", "$QR", "$Price", "$PriceOld"];

  // 結構清單：橫向（寬 ÷ 高 ≥ 1.2）和方形／直式各一組，依 layout 數量取前面幾個
  // 順序刻意讓前幾組差異大（layout 數量少時也不會兩組都長得一樣）
  const WIDE_STRUCTURES = [
    "右圖左字・標準：主圖在右側垂直置中；左欄文字（標題 → 副標 → 按鈕）靠左對齊、整欄垂直置中；Logo 左上角；其他小圖層放左欄的空位",
    "左圖右字・標準：上一種左右對調；Logo 右上角",
    "右圖左字・按鈕在主圖下方：右欄＝主圖＋正下方水平置中的按鈕，這兩個當成一整組在右側垂直置中；左欄 標題 → 副標 → 小圖層靠左、整欄垂直置中；Logo 左上角",
    "左圖右字・置中欄：右欄文字在欄內水平置中；Logo 右上角；小圖層放主圖下方",
    "右圖左字・置中欄：左欄文字在欄內水平置中；Logo 左上角；小圖層放左欄最上方",
    "左圖右字・按鈕在主圖下方：左欄＝主圖＋正下方水平置中的按鈕，這兩個當成一整組在左側垂直置中；右欄 標題 → 副標 → 小圖層靠左、整欄垂直置中；Logo 右上角",
    "上字下圖：第一列 Logo（角落）＋標題水平置中；主圖水平置中在中間；副標和按鈕在主圖下方左右並排（中心 y 相同）",
    "上圖下字：主圖水平置中在上方；下方一列標題（左）＋按鈕（右），中心 y 相同；副標緊跟標題下方",
    "右圖左字・標題橫跨：標題＋副標在左上、主圖在右下、按鈕在左下，四個角的對角平衡，整體在畫布內上下左右都置中；Logo 右上角",
    "左圖右字・標題橫跨：上一種左右對調；Logo 左上角",
  ];
  // 直式／方形：主圖通常已經佔滿可用寬度，旁邊沒有空位，所以每一種都寫清楚副標和小圖層（$Badge 等）放哪裡
  const TALL_STRUCTURES = [
    "標準版：由上到下 標題 → 副標 → 主圖 → 按鈕，全部水平置中，整組垂直置中；Logo 右上角；小圖層和按鈕放同一列（按鈕置中、小圖層在它左邊或右邊，中心 y 相同）",
    "主圖在上：由上到下 主圖 → 標題 → 副標 → 按鈕，全部水平置中，整組垂直置中；Logo 左上角（主圖要放在 Logo 下方，不能跟 Logo 重疊）；小圖層和按鈕放同一列",
    "Logo 對角：同標準版的上下順序，但 Logo 改到左上角，小圖層放右下角（跟 Logo 對角平衡）",
    "標題靠左：標題、副標靠左對齊在上方；主圖水平置中；按鈕靠左在下方，右下放小圖層平衡；Logo 右上角",
    "底部並排：標準版的上下順序，最下面一列按鈕（左）＋小圖層（右）並排、中心 y 相同；Logo 右上角",
    "主圖置中放大：主圖在正中間盡量放大；標題＋副標在主圖上方、按鈕在主圖下方，都水平置中；Logo 左上角；小圖層放右上角附近的空位",
    "上下分區：上半部標題＋副標水平置中；下半部主圖水平置中；按鈕在主圖下方置中；Logo 右上角；小圖層放左下角",
    "左右小欄：主圖水平置中；標題＋副標在上方；按鈕和小圖層在主圖下方左右並排；Logo 左上角",
  ];

  function structuresFor(w, h, count) {
    const pool = w / h >= 1.2 ? WIDE_STRUCTURES : TALL_STRUCTURES;
    const list = [];
    for (let i = 0; i < count; i += 1) {
      list.push(
        i < pool.length
          ? `第 ${i + 1} 組：${pool[i]}`
          : `第 ${i + 1} 組：自己設計一種跟前面都不一樣的排法（仍要符合所有規則）`
      );
    }
    return list;
  }

  // 送給 AI 的版面 JSON 只留 x、y、w、h（百分比和 unit 說明拿掉：輸入比較少，AI 也不會照抄多餘的欄位）
  function compactLayout(layout) {
    const elements = {};
    Object.keys(layout.elements).forEach((name) => {
      const spec = layout.elements[name];
      const out = { x: spec.x, y: spec.y, w: spec.w, h: spec.h };
      if (spec.hidden) {
        out.hidden = true;
      }
      elements[name] = out;
    });
    return { source: layout.source, width: layout.width, height: layout.height, order: layout.order, elements };
  }

  function buildDetailedPrompt() {
    const { layout, binds } = bindLayout(readLayoutJson(true));
    if (!layout || !Object.keys(layout.elements).length) {
      throw new Error("讀不到目前 PSD 的 $ 圖層：請先在 Photoshop 打開 PSD，按「讀取目前 PSD」");
    }
    const list = sizes.filter((size) => size.w > 0 && size.h > 0);
    if (list.length !== sizes.length) {
      throw new Error("每一組新尺寸都要填寬和高");
    }
    const layoutCount = Math.max(1, Math.round(Number(layoutCountInput.value)) || 1);
    const srcW = layout.width;
    const srcH = layout.height;
    const names = (layout.order || Object.keys(layout.elements)).slice().reverse();
    const others = names.filter((name) => !sameLayerName(name, "$BG"));
    const kvName = names.find((name) => sameLayerName(name, "$Product"));
    const kv = kvName ? layout.elements[kvName] : null;
    const ratio = (spec) => (spec && spec.h > 0 ? Math.round((spec.w / spec.h) * 1000) / 1000 : 0);
    const desc = parseDescriptions();

    const lines = [];
    lines.push(`你是 Banner 排版工具。下面是一份 PSD 的版面 JSON（原畫布 ${srcW}x${srcH}），`);
    lines.push(
      `請把它重新排成 ${list.length} 個新尺寸（${list.map((s) => `${s.w}x${s.h}`).join("、")}），` +
        (layoutCount > 1 ? `每個尺寸產出 ${layoutCount} 組不同的排法。` : "每個尺寸產出 1 組排法。")
    );
    lines.push("");
    lines.push("## 一、基本資料（已經算好，直接用）");
    lines.push(`- 圖層：${names.join("、")}（名稱大小寫完全一樣，每組都要全部輸出，不能多也不能少）`);
    lines.push(
      `- 原圖寬高比（寬 ÷ 高，每組都要維持，誤差 2% 以內，只能等比縮放）：${others
        .filter((name) => !isFree(name))
        .map((name) => `${name} ${ratio(layout.elements[name])}`)
        .join("、")}`
    );
    const freeD = others.filter(isFree);
    if (freeD.length) {
      lines.push(
        `- 可改比例的圖層：${freeD.join("、")}。它們是群組，裡面的子圖層之後會另外重排，框的寬高比可以依版面需要改` +
          "（例如變成扁長的一列或直長的一欄，照「圖層說明」的描述）；子圖層跟 $Headline 用差不多的縮放倍率，框剛好裝得下就好，不要照原本外框的面積換算。"
      );
    }
    const described = names.filter(
      (name) => desc[name] && desc[name] !== "無" && !binds.some((bind) => bind.lead === name)
    );
    lines.push(...bindLines(binds, (name) => (desc[name] === "無" ? "" : desc[name])));
    if (described.length) {
      lines.push("- 圖層說明：");
      described.forEach((name) => lines.push(`  ・${name}：${desc[name]}`));
    }
    lines.push("- 每個新尺寸：");
    list.forEach((size) => {
      const m = safeMarginFor(size.w, size.h);
      const parts = [`安全邊距 m = ${m}px，可用區域 x ${m}～${size.w - m}、y ${m}～${size.h - m}`];
      if (kv) {
        const minArea = 0.35 * size.w * size.h;
        const r = ratio(kv);
        let kw = Math.round(Math.sqrt(minArea * r));
        let kh = Math.round(kw / r);
        const maxW = size.w - 2 * m;
        const maxH = size.h - 2 * m;
        if (kw > maxW || kh > maxH) {
          const f = Math.min(maxW / kw, maxH / kh);
          kw = Math.round(kw * f);
          kh = Math.round(kh * f);
        }
        parts.push(`$Product 最小 ${kw}x${kh}（面積 ≥ 畫布 35%；放不下時以可用區域為上限）`);
      }
      const scale = fixedScaleFor(size.w, size.h, srcW, srcH);
      const fixed = others
        .filter((name) => !isFree(name) && FIXED_LAYERS.some((item) => sameLayerName(item, name)))
        .map((name) => {
          const spec = layout.elements[name];
          return `${name} ${Math.round(spec.w * scale)}x${Math.round(spec.h * scale)}`;
        });
      if (fixed.length) {
        parts.push(`固定大小類（倍率 ${scale}，誤差 5% 以內）：${fixed.join("、")}`);
      }
      lines.push(`  ・「${size.name || autoName(size)}」${size.w}x${size.h}：${parts.join("；")}`);
    });
    lines.push("");
    lines.push("## 二、每個圖層的寫法");
    lines.push("- 每個圖層只寫 { \"x\", \"y\", \"w\", \"h\" }（像素、整數，相對於該尺寸的畫布），不用寫百分比");
    if (names.some((name) => sameLayerName(name, "$BG"))) {
      lines.push("- $BG 固定 { \"x\": 0, \"y\": 0, \"w\": 畫布寬, \"h\": 畫布高 }（只有 $BG 可以變形、可以貼邊）");
    }
    lines.push("");
    lines.push("## 三、主次與大小（每組都要遵守）");
    lines.push("1. 面積：$Product 最大 ＞ $Headline 第二 ＞ 其他圖層（沒有的圖層略過）。");
    lines.push("2. 先放 $Product（照第一節的最小尺寸），再把其他圖層放進剩下的空間；放不下時縮小其他圖層或換排法，不要縮小 $Product。");
    lines.push("3. $Headline、$Subhead 比固定大小類大、比 $Product 小，寬度不超過 $Product 的寬，也不超過畫布寬 70%。");
    lines.push("4. $Subhead 一律緊跟在 $Headline 正下方（間距約 m 的一半），對齊方式跟 $Headline 一樣。");
    lines.push("5. 固定大小類照第一節的尺寸；$Logo 寬 ≤ 畫布寬 20%、$CTA 寬 ≤ 畫布寬 30%。");
    lines.push("");
    lines.push("## 四、排版規則（每組都要遵守）");
    lines.push("1. $Logo 只能放在四個角落之一，不要放在中間、不要夾在其他圖層之間。");
    lines.push("2. $Badge、$Price 這類小圖層放在「字」那一側的空位或角落，不要擋到主體和文字。");
    lines.push("3. $CTA 不能孤立：一定要緊鄰 $Headline、$Subhead 或 $Product 其中一個（距離 ≤ 3m）。");
    lines.push("   - 垂直排列（$CTA 和 $Headline 同一欄上下疊）：$CTA 在 $Headline、$Subhead 下方，對齊方式跟那一欄一樣。");
    lines.push("   - 水平排列（$CTA 和 $Headline 同一列左右並排）：兩者中心 y 相差 ≤ 畫布高 3%。");
    lines.push("4. 對稱感：不能有一側整片空白；$Product 在一側時，另一側一定要有文字欄平衡它；同一欄 3 個以上圖層時上下間距一致；同一條水平線最多 3 個元素。");
    lines.push("5. 安全邊距：所有圖層（$BG 除外）x ≥ m、y ≥ m、x + w ≤ 畫布寬 − m、y + h ≤ 畫布高 − m。");
    lines.push("6. 圖層之間可以重疊，但文字和按鈕要看得清楚，不能被其他圖層蓋住。");
    lines.push("7. 整組置中（每組都要用數字算，最容易出錯）：同一欄（或同一區）的圖層當成一整組（$Logo 固定在角落，不算進去），整組上緣＝最上面圖層的 y，下緣＝最下面圖層的 y + h。");
    lines.push("   - 整組在可用區域內垂直置中：上方留白（上緣 − m）和下方留白（畫布高 − m − 下緣）相差 ≤ m。左右兩欄都要各自垂直置中，兩欄的中心 y 也要接近（相差 ≤ 2m）。");
    lines.push("   - 只有一欄或上下排列時，水平方向也一樣：左右留白相差 ≤ m。");
    lines.push("   - 整個畫面四邊（上、下、左、右）最外側圖層到畫布邊的距離，最大和最小相差 ≤ 3m（$BG、$Logo 除外）：不要整組往上擠、下面空一大塊（或反過來）。");
    lines.push("");
    lines.push("## 五、每組的結構（照編號排，同一個尺寸任兩組不能一樣；文字欄＝$Headline → $Subhead → $CTA）");
    list.forEach((size) => {
      lines.push(`「${size.name || autoName(size)}」${size.w}x${size.h}：`);
      structuresFor(size.w, size.h, layoutCount).forEach((item) => lines.push(`- ${item}`));
    });
    lines.push("");
    lines.push("## 六、輸出格式");
    lines.push("- 輸出前先逐組自我檢查（用數字實際算，不要用看的）：邊距、文字和按鈕有沒有被蓋住、$Product 最小尺寸、面積主次、寬高比、固定大小類尺寸、每一欄（整組）的上下留白差距 ≤ m、四邊留白最大最小差 ≤ 3m、每組是不是照第五節的結構、任兩組有沒有一樣。不符合的先修正（例如整組往下移到上下留白相等）。");
    lines.push(
      `- 只回「一個」\`\`\`json 程式碼區塊，區塊外不要有任何文字。${list.length} 個尺寸 × 各 ${layoutCount} 組都要完整寫出，不要省略、不要用「…」：`
    );
    lines.push("{");
    lines.push('  "modules": [');
    lines.push(
      `    { "name": "${list[0].name || autoName(list[0])}", "width": ${list[0].w}, "height": ${list[0].h}, "layouts": [`
    );
    lines.push('        { "name": "結構名稱", "elements": { "$圖層": { "x": 0, "y": 0, "w": 0, "h": 0 } } }');
    lines.push("    ] }");
    lines.push("  ]");
    lines.push("}");
    lines.push("（範例只寫一個圖層示意，實際每組都要有第一節列的全部圖層；modules 照上面的尺寸順序各一個）");
    lines.push("");
    lines.push(LAYOUT_MARKER);
    lines.push(JSON.stringify(compactLayout(layout), null, 2));
    return lines.join("\n");
  }

  // ----- 「AI 自行規劃」公版：只給排版說明和硬性限制，每組怎麼排交給 AI 依尺寸、原圖判斷 -----
  // 橫轉直時每組指定的手法組合（對齊軸 × $Product 位置 × 角落），讓各組真的長得不一樣
  const TALL_RECIPES = [
    "全部靠左對齊在同一條左邊線；$Product 放在上方（$Logo 在左上角、$Product 緊接在下面）；$Headline 緊貼在 $Product 下方、$CTA 接在 $Headline 下方，兩者靠左；$URL 在右下角",
    "置中對齊；$Headline 在上方、$Product 在畫面正中間當視覺重心；$CTA 緊接在 $Product 下方；$Logo 在右上角、$URL 在左下角（對角）",
    "全部靠右對齊在同一條右邊線；$Logo 在右上角、$Headline 在它下方；$Product 偏下方當收尾，$CTA 夾在 $Headline 和 $Product 之間靠右；$URL 在左下角",
    "上下分兩區：上半部 $Product 撐滿寬度；下半部 $Headline＋$CTA 成一組靠左，和 $Product 之間留一段明顯的空白；$Logo 在左上角、$Product 緊接在它下方（不重疊）、$URL 在右下角",
    "置中對齊但有節奏：$Logo 在左上角；$Headline＋$Product 緊靠成一組放在畫面上 2/3，$CTA 單獨放在下方三分之一處，和上面那組留大空白；$URL 在右下角",
  ];

  function orientationOf(w, h) {
    const r = w / h;
    if (r >= 4) {
      return `超扁橫幅 ${Math.round(r * 100) / 100}:1`;
    }
    if (r >= 1.2) {
      return `橫幅 ${Math.round(r * 100) / 100}:1`;
    }
    if (r > 0.83) {
      return "接近方形";
    }
    return `直式 1:${Math.round((h / w) * 100) / 100}`;
  }

  // 「排版說明」輸入框（公版）：沒有 Demo圖 時放通用的業界原則；上傳 Demo圖 後換成「請參考 Demo圖＋每個圖層一行」讓使用者填。
  // 每個案子自己改，不記到下次（下次打開又是公版）
  const DEFAULT_DESIGN_RULES = [
    "1. 視覺主次：$Product 是主角，面積最大、最吸睛（大約佔畫布 35%～60%）；$Headline 第二；其他是輔助，不要搶戲。",
    "2. 先看比例決定構圖：橫幅常用左右分區（一側圖、一側字），方形和直式常用上下堆疊；你判斷有更適合的業界排法也可以用。",
    "3. $Logo 放在四個角落之一，小而清楚；$Subhead 緊跟在 $Headline 下面；$CTA 靠近文案或主圖，讓人看完文案就看到按鈕。",
    "4. 小圖層（$Badge、$Price 等）放在不干擾主視覺的空位，可以拿來平衡畫面。",
    "5. 整體平衡：整組內容在畫布裡不偏向一邊，不要整組擠在一邊、另一邊空一大塊；閱讀順序自然（先主視覺或標題，最後按鈕）。",
    "6. 參考原圖：保留原設計的風格和圖層之間的關係；文字圖層縮小後要還看得清楚。",
  ].join("\n");
  const rulesInput = $("ai-design-rules");
  let rulesTemplate = DEFAULT_DESIGN_RULES; // 目前放進去的範本：內容沒改過才會自動換範本，改過的不蓋掉
  if (rulesInput) {
    rulesInput.value = DEFAULT_DESIGN_RULES;
  }
  // 有 Demo圖 的範本：一行說明＋目前勾選的每個圖層一行（冒號後面讓使用者寫）
  function demoRulesTemplate() {
    const names = checkedLayers || allLayers || [];
    return ["請參考上傳的 Demo圖 排版", ...names.map((name, i) => `${i + 1}. ${name}：`)].join("\n");
  }
  // 換成目前該用的範本（force：不管有沒有改過都換，給「還原預設」用）；回傳有沒有換
  function applyRulesTemplate(force) {
    if (!rulesInput) {
      return false;
    }
    const current = String(rulesInput.value || "");
    if (!force && current.trim() && current !== rulesTemplate) {
      return false;
    }
    rulesTemplate = shots.demo ? demoRulesTemplate() : DEFAULT_DESIGN_RULES;
    rulesInput.value = rulesTemplate;
    // 已經勾「可改比例」的圖層，範本裡沒有它那一行就補上
    freeAdded.clear();
    freeLayers.forEach((name) => syncFreeRule(name, true));
    rulesTemplate = rulesInput.value;
    syncBindRules();
    return true;
  }
  const rulesReset = $("btn-ai-design-rules-reset");
  if (rulesReset && rulesInput) {
    rulesReset.addEventListener("click", () => applyRulesTemplate(true));
  }
  function designRulesText() {
    return rulesInput ? String(rulesInput.value || "").trim() : DEFAULT_DESIGN_RULES;
  }

  function buildGuidedPrompt() {
    const { layout, binds } = bindLayout(readLayoutJson(true));
    if (!layout || !Object.keys(layout.elements).length) {
      throw new Error("讀不到目前 PSD 的 $ 圖層：請先在 Photoshop 打開 PSD，按「讀取目前 PSD」");
    }
    const list = sizes.filter((size) => size.w > 0 && size.h > 0);
    if (list.length !== sizes.length) {
      throw new Error("每一組新尺寸都要填寬和高");
    }
    const layoutCount = Math.max(1, Math.round(Number(layoutCountInput.value)) || 1);
    const srcW = layout.width;
    const srcH = layout.height;
    const names = (layout.order || Object.keys(layout.elements)).slice().reverse();
    const others = names.filter((name) => !sameLayerName(name, "$BG"));
    const hasBg = names.some((name) => sameLayerName(name, "$BG"));
    const kvName = names.find((name) => sameLayerName(name, "$Product"));
    const kv = kvName ? layout.elements[kvName] : null;
    const ratio = (spec) => (spec && spec.h > 0 ? Math.round((spec.w / spec.h) * 1000) / 1000 : 0);
    const desc = parseDescriptions();
    const nameOf = (size) => size.name || autoName(size);

    const lines = [];
    lines.push(`你是資深的廣告 Banner 設計師。我要把一份現有的 Banner（原畫布 ${srcW}x${srcH}）延伸成新尺寸。`);
    lines.push("請你自己判斷每個新尺寸在廣告業界常見、好看又好讀的排法，設計出版面。");
    lines.push("");
    lines.push("## 你拿到的資料");
    lines.push("- 附圖「原圖」：目前的完整設計，看每個圖層的實際內容、風格、視覺重量、哪些東西是一組。");
    lines.push("- 附圖「示意圖」：每個圖層的位置和名稱（色塊顏色沒有意義）。");
    lines.push("- 最下面的「原本的版面 JSON」：每個圖層在原畫布的 x、y、w、h。");
    if (shots.demo) {
      lines.push(`- 附圖「Demo圖」（${shots.demo.srcW}x${shots.demo.srcH}）：想要的排版參考，請照它的構圖排（圖層相對位置、大小比例、對齊、閱讀順序），跟排版說明衝突時以 Demo圖 為準。`);
    }
    const described = names.filter(
      (name) => desc[name] && desc[name] !== "無" && !binds.some((bind) => bind.lead === name)
    );
    lines.push(...bindLines(binds, (name) => (desc[name] === "無" ? "" : desc[name])));
    if (described.length) {
      lines.push("- 圖層說明：");
      described.forEach((name) => lines.push(`  ・${name}：${desc[name]}`));
    }
    if (list.some((size) => size.w === srcW && size.h === srcH)) {
      lines.push("- 注意：原圖本身就是這個尺寸，原本的版面只是讓你看內容，請重新設計，不要照抄原本的座標。");
    }
    lines.push("");
    lines.push("## 要產出的尺寸");
    list.forEach((size) => {
      lines.push(`- 「${nameOf(size)}」${size.w}x${size.h}（${orientationOf(size.w, size.h)}）：${layoutCount} 組`);
    });
    if (layoutCount > 1) {
      lines.push("同一個尺寸的每一組要是不同的構圖思路（例如圖文左右對調、上下堆疊、按鈕位置不同），不是只把圖層小幅移動。");
    }
    lines.push("");
    // 排版說明：使用者在「排版說明」輸入框寫的（每個案子不同，可以自己改；預設是通用的業界原則）
    lines.push("## 排版說明（照這裡寫的排；沒寫到的請依業界常見做法、尺寸和原圖自己判斷）");
    const rules = designRulesText();
    if (rules) {
      rules.split(/\r?\n/).forEach((line) => lines.push(line));
    } else {
      lines.push("（沒有特別指定）");
    }
    // 使用者自己寫了排版說明（不是預設的通用原則），或有 Demo圖：自動規則只當補充，衝突時以排版說明為準，
    // 也不再指定每組的直式排法（那會跟使用者指定的構圖打架）
    const isEmptyLayerLine = (line) => /^\s*\d+\.\s*\$[^：:]+[：:]\s*$/.test(line);
    const strippedRules = rules
      .split(/\r?\n/)
      .filter((line) => !isEmptyLayerLine(line) && !BIND_RULE_RE.test(line))
      .join("\n")
      .trim();
    const customRules = Boolean(shots.demo) || (strippedRules && strippedRules !== DEFAULT_DESIGN_RULES.trim());
    // 下面是依這次的尺寸和勾選自動加上的規則（不是每個案子都有）
    const auto = [];
    const hasSuperWide = list.some((size) => size.w / size.h >= 4);
    if (hasSuperWide) {
      auto.push("### 超扁橫幅（寬 ÷ 高 ≥ 4）");
      auto.push("- 通常所有圖層排成一列、由左到右閱讀（例如 Logo → 標題 → 主圖 → 按鈕），$Product 高度用滿可用高度；做不到佔畫布 35% 是正常的。");
    }
    // 橫轉直：$Product 是橫的、等比放進直式畫布會不到畫布高 1/3 → 這些尺寸的 $Product 改成直長的框
    // （之後會另外為這個框做一張直式 $Product，所以框的寬高比可以變，不用管原本扁長版放進去的樣子）
    const kvRatio = kv ? ratio(kv) : 0;
    const usableOf = (size) => size.w - 2 * safeMarginFor(size.w, size.h);
    // $Product 勾了「可改比例」就照可改比例的規則，不另外套橫轉直；
    // 自己寫了排版說明（或有 Demo圖）也不套：$Product 怎麼排照排版說明，要直式版就勾「可改比例」
    // 跟別的圖層綁在一起時形狀固定，也不能改成直式
    const tallSizes = kvRatio > 0 && !isFree(kvName) && !customRules && !binds.some((bind) => bind.lead === kvName)
      ? list.filter((size) => size.w / size.h <= 1.2 && usableOf(size) / kvRatio < size.h / 3)
      : [];
    const isTallKv = (size) => tallSizes.includes(size);
    const wideToTall = tallSizes.length > 0;
    const allTallKv = wideToTall && tallSizes.length === list.length;
    if (wideToTall) {
      const targets = tallSizes
        .map((size) => {
          const minH = Math.ceil(size.h / 3);
          return `${size.w}x${size.h}：寬約 ${Math.round(usableOf(size) * 0.85)}～${usableOf(size)}、高 ${minH}～${Math.round(size.h / 2)}`;
        })
        .join("；");
      auto.push(
        `### 橫轉直的 $Product（原本的 $Product 是橫的，寬高比 ${kvRatio}，等比放進 ${tallSizes.map((size) => `${size.w}x${size.h}`).join("、")} 會太扁太小）`
      );
      auto.push("- 這些尺寸會另外製作一張「直式版 $Product」，所以 $Product 的框要改成直長的大區塊，不用維持原本的寬高比，也不用管原本扁長的 $Product 放進去會不會變形。");
      auto.push(`- $Product 高度至少要佔畫布高的 1/3（h ≥ 畫布高 ÷ 3），寬度用滿或接近可用寬度：${targets}。`);
      auto.push("- $Product 是整個直式畫面的視覺重心，不要讓它跟其他圖層一樣只是一條扁扁的橫條。");
      if (customRules) {
        auto.push("### 直式構圖");
        auto.push("- 版面怎麼排照「排版說明」" + (shots.demo ? "和 Demo圖" : "") + "；沒寫到的部分再自己判斷。");
      } else {
      auto.push("### 直式構圖");
      auto.push("- 不要每個圖層都置中、由上往下等距排成一直列（那是最普通的排法）。可以運用這些手法，每組至少用到兩種、而且組跟組之間的手法要不同：");
      auto.push("  ・對齊軸：全部靠左對齊在同一條左邊線（文字、按鈕、Logo 對齊），或靠右對齊，或置中；同一組裡對齊方式要統一。");
      auto.push("  ・$Product 的位置：放在最上方（$Logo 放在它上面的角落，不能重疊）、正中間、或偏下方當作收尾。");
      auto.push("  ・成組與節奏：相關的元素靠近成一組（例如 $Headline 緊貼 $Product、$CTA 緊接在文案後），組與組之間留比較大的空白；不要所有間距都一樣。");
      auto.push("  ・角落對角平衡：$Logo 和 $URL 放在對角（例如左上＋右下、右上＋左下），而不是都置中。");
      auto.push("  ・$CTA 可以靠左／靠右，跟文案的對齊軸一致，不一定置中。");
      auto.push("- 各組請照下面的指定去排（指定的是方向，細節你自己設計）：");
      for (let i = 0; i < layoutCount; i += 1) {
        const recipe = TALL_RECIPES[i];
        auto.push(`  ・第 ${i + 1} 組：${recipe || "自己設計一種跟前面幾組都不一樣的排法（對齊軸、$Product 位置、角落至少兩項不同）"}`);
      }
      }
    }
    // 可改比例的圖層（群組，子圖層之後用「AI圖層重製」重排）：只說規則，怎麼排照排版說明和圖層說明
    const free = others.filter(isFree);
    if (free.length) {
      auto.push(`### 可改比例的圖層（${free.join("、")}）`);
      auto.push("- 這些是群組，裡面的子圖層之後會依你給的框另外重排，所以框的寬高比可以依新版面需要改，不用維持原本的形狀，也不用管原本的圖放進去會不會變形。");
      auto.push("- 框的形狀和位置照「排版說明」和「圖層說明」決定；都沒寫的話，選最適合這個版面的形狀。");
      auto.push("- 框只要剛好裝得下重排後的子圖層（子圖層的縮放倍率跟其他文字圖層差不多）；原本的外框可能包含中間的空白，不要照原本的面積換算，也不要為了填空間把框放很大。");
    }
    if (auto.length) {
      lines.push("");
      lines.push(`## 依這次的尺寸自動加上的規則${customRules ? "（跟「排版說明」衝突時，以排版說明為準）" : ""}`);
      auto.forEach((line) => lines.push(line));
    }
    lines.push("");
    lines.push("## 一定要遵守（外掛會直接照數字套用，違反就會出錯）");
    lines.push(`1. 圖層：${names.join("、")}。每組都要全部輸出，名稱大小寫完全一樣，不能多也不能少。`);
    lines.push(
      `2. 寬高比不能變（w ÷ h 跟原本一樣，誤差 2% 以內，只能等比縮放）：${others
        .filter((name) => !(allTallKv && sameLayerName(name, "$Product")) && !isFree(name))
        .map((name) => `${name} ${ratio(layout.elements[name])}`)
        .join("、")}`
    );
    if (free.length) {
      lines.push(`   ${free.join("、")} 例外：可以改寬高比（照上面「可改比例的圖層」）。`);
    }
    if (wideToTall && !allTallKv) {
      lines.push(`   $Product 例外：${tallSizes.map((size) => `${size.w}x${size.h}`).join("、")} 的 $Product 照上面「橫轉直的 $Product」改成直長的框（高 ≥ 畫布高 ÷ 3），不用維持 ${kvRatio}。`);
    }
    if (hasBg) {
      lines.push("   $BG 例外：固定 { \"x\": 0, \"y\": 0, \"w\": 畫布寬, \"h\": 畫布高 }。");
    }
    lines.push("3. 安全邊距（$BG 除外，所有圖層都要在可用區域內）：");
    list.forEach((size) => {
      const m = safeMarginFor(size.w, size.h);
      lines.push(`   ・${size.w}x${size.h}：m = ${m}，x ${m}～${size.w - m}、y ${m}～${size.h - m}`);
    });
    lines.push("4. 圖層之間可以重疊，但文字和按鈕要看得清楚，不能被其他圖層蓋住。");
    lines.push("5. 座標和大小都是整數像素，相對於該尺寸的畫布。");
    if (wideToTall) {
      lines.push("6. $Product 的框一定要是直長的大區塊（照上面「橫轉直的 $Product」；原本 JSON 裡扁長的 $Product 尺寸不能沿用）：");
      tallSizes.forEach((size) => {
        lines.push(
          `   ・${size.w}x${size.h}：$Product 的 w 在 ${Math.round(usableOf(size) * 0.85)}～${usableOf(size)}、h 在 ${Math.ceil(size.h / 3)}～${Math.round(size.h / 2)}（h 比 w 大或差不多）`
        );
      });
    }
    lines.push("");
    lines.push("## 參考大小（依原圖等比換算，構圖需要時可以調整）");
    list.forEach((size) => {
      const parts = [];
      if (kv && isTallKv(size)) {
        parts.push(`$Product（直式版）約 ${usableOf(size)}x${Math.ceil(size.h / 3)} 以上（高 ≥ 畫布高 ÷ 3）`);
      } else if (kv) {
        const r = ratio(kv);
        const m = safeMarginFor(size.w, size.h);
        let kw = Math.round(Math.sqrt(0.35 * size.w * size.h * r));
        let kh = Math.round(kw / r);
        const f = Math.min(1, (size.w - 2 * m) / kw, (size.h - 2 * m) / kh);
        kw = Math.round(kw * f);
        kh = Math.round(kh * f);
        parts.push(
          f < 1
            ? `$Product 約 ${kw}x${kh}（已經是可用高度／寬度的上限，面積到不了 35% 是正常的）`
            : `$Product 建議至少 ${kw}x${kh}`
        );
      }
      const scale = fixedScaleFor(size.w, size.h, srcW, srcH);
      const fixed = others
        .filter((name) => !isFree(name) && FIXED_LAYERS.some((item) => sameLayerName(item, name)))
        .map((name) => {
          const spec = layout.elements[name];
          return `${name} 約 ${Math.round(spec.w * scale)}x${Math.round(spec.h * scale)}`;
        });
      if (fixed.length) {
        parts.push(fixed.join("、"));
      }
      // 可改比例的圖層：形狀和大小依重排方式決定（原本的外框可能含大片空白，不給面積）
      free.forEach((name) => {
        const spec = layout.elements[name];
        parts.push(`${name} 形狀和大小依重排方式決定（原本 ${spec.w}x${spec.h}）`);
      });
      if (parts.length) {
        lines.push(`- ${size.w}x${size.h}：${parts.join("；")}`);
      }
    });
    lines.push("");
    lines.push("## 輸出");
    lines.push("- 先規劃每組的構圖，再用數字逐一檢查（實際算，不要用看的），不符合的先修正：");
    lines.push(
      "  ・「一定要遵守」的每一條：每個圖層都在可用區域裡、寬高比誤差 2% 以內（$Product 照第 6 條" +
        (free.length ? `；${free.join("、")} 可以改比例` : "") +
        "）、文字和按鈕沒有被其他圖層蓋住。"
    );
    lines.push(
      customRules
        ? "  ・跟「排版說明」" + (shots.demo ? "和 Demo圖" : "") + "一致：每個圖層的位置、大小、前後關係都照它寫的。"
        : "  ・$Product 面積最大、$Headline 第二；$Logo 在角落；$CTA 在 $Headline 下方（上下排列時也在 $Product 下方）。"
    );
    lines.push(`  ・同一個尺寸的 ${layoutCount > 1 ? "每組構圖都不一樣、" : ""}整體重量平衡，沒有一邊空一大塊。`);
    if (wideToTall) {
      if (!customRules) {
        lines.push("  ・橫轉直的尺寸：$Product 高度 ≥ 畫布高 ÷ 3、寬度接近可用寬度；每組不是「全部置中、等距排一直列」，組跟組之間用的手法（對齊軸、$Product 位置、角落）不同。");
      }
    }
    lines.push("- 只回「一個」```json 程式碼區塊，區塊外不要有任何文字；每個尺寸的每一組都要完整寫出，不要省略、不要用「…」。");
    lines.push("- layouts 裡每組的 name 用一句話寫你的構圖（例如「左文右圖，按鈕在標題下方」）。");
    lines.push("{");
    lines.push('  "modules": [');
    lines.push(`    { "name": "${nameOf(list[0])}", "width": ${list[0].w}, "height": ${list[0].h}, "layouts": [`);
    lines.push('        { "name": "構圖說明", "elements": { "$圖層": { "x": 0, "y": 0, "w": 0, "h": 0 } } }');
    lines.push("    ] }");
    lines.push("  ]");
    lines.push("}");
    lines.push("（範例只寫一個圖層示意；modules 照上面的尺寸順序各一個）");
    lines.push("");
    lines.push(LAYOUT_MARKER);
    lines.push(JSON.stringify(compactLayout(layout), null, 2));
    return lines.join("\n");
  }

  // Prompt 寫法：0＝AI 自行規劃（預設）、1＝詳細規則；選擇會記住
  const styleOrder = ["guided", "detailed"];
  let promptStyle = readPref("aiPromptStyle", "guided") === "detailed" ? "detailed" : "guided";
  const stylePicker = $("ai-prompt-style");
  if (stylePicker) {
    if (typeof setPickerIndex === "function") {
      setPickerIndex(stylePicker, styleOrder.indexOf(promptStyle));
    }
    stylePicker.addEventListener("change", (event) => {
      const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
      promptStyle = styleOrder[index] || "guided";
      writePref("aiPromptStyle", promptStyle);
    });
  }

  function buildPromptText() {
    return promptStyle === "detailed" ? buildDetailedPrompt() : buildGuidedPrompt();
  }

  $("btn-ai-build-prompt").addEventListener("click", () => {
    try {
      updatePrompt();
      const count = Math.max(1, Math.round(Number(layoutCountInput.value)) || 1);
      statusEl.textContent = `已產生 Prompt 公版（${promptStyle === "detailed" ? "詳細規則" : "AI 自行規劃"}，${sizes.length} 個尺寸 × ${count} 組）。可以在下面修改，再按「送出」`;
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      statusEl.textContent = message;
      // 狀態列在畫面很下面，按鈕附近看不到：直接跳窗說明哪裡要補
      if (typeof app !== "undefined" && app && typeof app.showAlert === "function") {
        app.showAlert(`無法產生 Prompt：${message}`);
      }
    }
  });

  // 送出時加在 Prompt 最前面的說明：告訴 AI 每張附圖是什麼、怎麼跟版面 JSON 的座標對起來
  // rulesLabel：Prompt 裡「規則」那段的名稱（新增尺寸版型＝排版說明、圖層重製＝版面規則）
  function previewNote(list, demo, rulesLabel) {
    const lines = [];
    if (!list.length) {
      if (demo) {
        lines.push(`【附圖】共 1 張：`);
        lines.push(demoNote(demo, 1, rulesLabel));
        lines.push("");
      }
      return lines.join("\n");
    }
    const first = list[0].shot;
    lines.push(
      `【附圖】共 ${list.length + (demo ? 1 : 0)} 張。前 ${list.length} 張是這份 PSD（原畫布 ${first.srcW}x${first.srcH}）縮成 ${first.width}x${first.height}，縮放比例 ${first.scale}：`
    );
    list.forEach((item, index) => {
      lines.push(
        item.kind === "wire"
          ? `- 第 ${index + 1} 張「示意圖」：每個 $ 圖層畫成一塊色塊、中間寫圖層名稱，用來對照「哪個名稱是畫面上的哪一塊」（顏色沒有意義，不是設計的一部分）。`
          : `- 第 ${index + 1} 張「原圖」：目前的完整畫面，用來看每個圖層的實際內容（主體在框裡的哪個位置、四周有沒有透明留白、文字怎麼對齊、整體視覺重量）。`
      );
    });
    lines.push(`圖上的位置 ÷ ${first.scale} ＝ 版面 JSON 裡的座標；座標和大小一律以版面 JSON 的數字為準。`);
    if (demo) {
      lines.push(demoNote(demo, list.length + 1, rulesLabel));
    }
    lines.push("");
    return lines.join("\n");
  }

  // Demo圖的說明：想要的排版參考，跟這份 PSD 不同張
  function demoNote(demo, index, rulesLabel) {
    return (
      `- 第 ${index} 張「Demo圖」（${demo.srcW}x${demo.srcH}）：想要的排版參考。請參照這張 Demo圖 的構圖排列各圖層：` +
      `每個圖層的相對位置、大小比例、對齊方式、閱讀順序都照它；跟「${rulesLabel || "排版說明"}」衝突時以 Demo圖 為準。` +
      "它的尺寸不一定跟要產出的尺寸一樣，請依比例換算到新畫布；圖層名稱請對照原圖和示意圖認。"
    );
  }

  // 目前文件的檔案資訊（給 Resize 匯入時當真實素材用）：{ nativePath, name }；沒存檔過的新文件沒有路徑 → null
  function activeDocSource() {
    try {
      const doc = app.activeDocument;
      const path = doc && typeof readDocumentPath === "function" ? readDocumentPath(doc) : "";
      return path ? { nativePath: path, name: doc.name } : null;
    } catch (_error) {
      return null;
    }
  }
  // 這次送出的版面 JSON 來自哪份 PSD（送出時記下；匯入時用它，不管那時候最前面是哪份）
  let sourceDoc = null;

  // 把目前 PSD 的版面.json 放到【原本的版面 JSON】下面（原本那下面的內容換掉）；沒有這行就加在最後
  $("btn-ai-insert-layout").addEventListener("click", () => {
    const layout = readLayoutJson();
    if (!layout) {
      statusEl.textContent = "沒有開著的 PSD：請在「圖層重製」上傳，或在 Photoshop 打開一份 PSD";
      return;
    }
    const promptBox = $("claude-prompt");
    let text = String(promptBox.value || "");
    const json = JSON.stringify(layout, null, 2);
    const at = text.indexOf(LAYOUT_MARKER);
    text = at >= 0 ? `${text.slice(0, at + LAYOUT_MARKER.length)}\n${json}` : `${text.replace(/\s*$/, "")}\n\n${LAYOUT_MARKER}\n${json}`;
    // 範本裡的原尺寸一起更新
    text = text
      .replace(/原畫布\s*(?:\d+|【原寬】)\s*[x×]\s*(?:\d+|【原高】)/, `原畫布 ${layout.width}x${layout.height}`)
      .replace(/【原寬】/g, String(layout.width))
      .replace(/【原高】/g, String(layout.height));
    promptBox.value = text;
    $("claude-attach-layers").checked = false;
    statusEl.textContent = `已帶入 ${layout.source || "目前 PSD"} 的版面.json（${layout.width}x${layout.height}，${Object.keys(layout.elements).length} 個圖層）`;
  });

  function layersText() {
    const info = typeof window.getToolLayoutInfo === "function" ? window.getToolLayoutInfo() : null;
    if (!info) {
      return "";
    }
    return (
      `\n\n【目前 PSD】${info.source || ""}\n寬 ${info.width}px × 高 ${info.height}px\n圖層（上層在前）：\n` +
      info.names.map((name) => `- ${name}`).join("\n")
    );
  }

  // ----- 過程記錄：等待時「AI回傳內容」框顯示進行中的步驟、思考摘要、即時寫出的回答 -----
  // 完成後框裡換成回答本體（匯入要用）；按「看思考過程」可以切回記錄
  let viewToggle = $("btn-ai-toggle-log");
  if (!viewToggle) {
    // 只 Reload 沒 Unload→Load 時 HTML 還是舊的：自己補一顆，避免整個面板壞掉
    viewToggle = document.createElement("button");
    viewToggle.type = "button";
    viewToggle.className = "small-btn";
    viewToggle.id = "btn-ai-toggle-log";
    viewToggle.textContent = "看思考過程";
    $("btn-ai-import-resize").insertAdjacentElement("afterend", viewToggle);
  }
  const run = { log: [], live: "", resultText: "", view: "result" };

  function clock() {
    const now = new Date();
    return `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  }

  // ----- 等待動畫：記錄最下面一行「◐ 等待 AI 回傳中……」，圓圈轉、字一個一個出現再重來 -----
  const WAIT_FRAMES = ["◐", "◓", "◑", "◒"];
  const WAIT_TEXT = "等待 AI 回傳中……";
  let waitAnim = null; // { timer, tick }

  function startWaitAnim() {
    stopWaitAnim();
    waitAnim = { tick: 0, timer: null };
    waitAnim.timer = setInterval(() => {
      if (!waitAnim) {
        return;
      }
      waitAnim.tick += 1;
      if (run.view === "log") {
        renderLog(false); // 動畫更新不強制捲動，使用者往上看記錄時不會被拉回來
      }
    }, 180);
    renderLog();
  }

  function stopWaitAnim() {
    if (waitAnim) {
      clearInterval(waitAnim.timer);
      waitAnim = null;
    }
  }

  function waitLine() {
    const t = waitAnim.tick;
    const frame = WAIT_FRAMES[t % WAIT_FRAMES.length];
    // 秒數放最前面（位置固定）；後面的字一個一個出現，全部出現後停一下（多 6 拍）再從頭開始
    const shown = Math.min(t % (WAIT_TEXT.length + 6), WAIT_TEXT.length);
    const seconds = job && job.started ? Math.round((Date.now() - job.started) / 1000) : 0;
    return `${frame} 思考 ${seconds} 秒　${WAIT_TEXT.slice(0, shown)}`;
  }

  // 狀態訊息（原本顯示在送出鈕下面的）→ 過程記錄的一行；切到「過程」畫面才看得到
  function logStatus(text) {
    try {
      run.view = "log";
      viewToggle.textContent = "看回傳內容";
      addLog(`ℹ️ ${text}`);
    } catch (_error) {
      // 外掛剛載入、記錄還沒準備好時忽略
    }
  }

  function renderLog(scroll = true) {
    let text = run.log.join("\n");
    if (run.live) {
      text += `\n\n────── 回答（即時）──────\n${run.live}`;
    }
    if (waitAnim) {
      text += `\n\n${waitLine()}`;
    }
    const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    output.value = text;
    if (scroll || nearBottom) {
      try {
        output.scrollTop = output.scrollHeight; // 捲到最新
      } catch (_error) {
        // 忽略
      }
    }
  }

  function addLog(message) {
    run.log.push(`[${clock()}] ${message}`);
    renderLog();
  }

  // 思考摘要通常是「**標題**\n內容」：顯示標題＋前 160 字
  function thoughtLine(text) {
    const clean = String(text).replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
    return clean.length > 160 ? `${clean.slice(0, 160)}…` : clean;
  }

  function showView(view) {
    run.view = view;
    if (view === "log") {
      renderLog();
      viewToggle.textContent = "看回傳內容";
    } else {
      output.value = run.resultText;
      viewToggle.textContent = "看思考過程";
    }
  }

  viewToggle.addEventListener("click", () => {
    if (!run.log.length) {
      statusEl.textContent = "還沒有過程記錄（送出後才有）";
      return;
    }
    showView(run.view === "log" ? "result" : "log");
  });

  // 匯入用的回傳文字：正在看過程記錄時用回答本體，不然用框裡的（可以手動修過）
  currentResultText = () => (run.view === "log" ? run.resultText : output.value);

  // ----- Prompt／回傳框下方的「拖拉調整高度」把手 -----
  // 往下拖變高、往上拖變矮（最矮 80px）；按兩下在原本高度和 520px 之間切換；高度會記住
  document.querySelectorAll("#tool-claude .ai-resizer, #tool-layer-ai .ai-resizer").forEach((handle) => {
    const box = $(handle.getAttribute("data-resize-target"));
    if (!box) {
      return;
    }
    const prefName = `aiBoxHeight_${box.id}`;
    const defaultHeight = parseInt(box.style.height, 10) || 130;
    const setHeight = (px) => {
      const value = Math.max(80, Math.round(px));
      box.style.height = `${value}px`;
      box.style.minHeight = `${value}px`;
      return value;
    };
    const saved = parseInt(readPref(prefName, ""), 10);
    if (saved > 0) {
      setHeight(saved);
    }
    let drag = null;
    const onMove = (event) => {
      if (drag) {
        setHeight(drag.height + (event.clientY - drag.y));
      }
    };
    const onUp = () => {
      if (!drag) {
        return;
      }
      drag = null;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      writePref(prefName, String(parseInt(box.style.height, 10) || defaultHeight));
    };
    handle.addEventListener("mousedown", (event) => {
      event.preventDefault();
      drag = { y: event.clientY, height: box.getBoundingClientRect().height || defaultHeight };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
    handle.addEventListener("dblclick", () => {
      const current = parseInt(box.style.height, 10) || defaultHeight;
      writePref(prefName, String(setHeight(current >= 500 ? defaultHeight : 520)));
    });
  });

  // 思考程度（Gemini）：LOW／MEDIUM／HIGH，空字串＝模型預設；選擇會記住
  const THINKING_LEVELS = ["LOW", "MEDIUM", "HIGH", ""];
  const thinkingPicker = $("ai-thinking");
  let thinkingLevel = readPref("aiThinking", "LOW");
  if (thinkingLevel === "default") {
    thinkingLevel = "";
  }
  if (!THINKING_LEVELS.includes(thinkingLevel)) {
    thinkingLevel = "LOW";
  }
  if (thinkingPicker) {
    if (typeof setPickerIndex === "function") {
      setPickerIndex(thinkingPicker, THINKING_LEVELS.indexOf(thinkingLevel));
    }
    thinkingPicker.addEventListener("change", (event) => {
      const index = typeof readPickerIndex === "function" ? readPickerIndex(event) : event.target.selectedIndex;
      thinkingLevel = THINKING_LEVELS[index] != null ? THINKING_LEVELS[index] : "LOW";
      writePref("aiThinking", thinkingLevel || "default");
      renderSettings();
    });
  }
  function readThinkingLevel() {
    return thinkingLevel;
  }

  let reusing = false; // 正在問／套用相似尺寸
  sendButton.addEventListener("click", async () => {
    if (job || sizeAuto.running()) {
      return;
    }
    run.log = [];
    run.live = "";
    run.resultText = "";
    run.view = "log";
    viewToggle.textContent = "看回傳內容";
    sourceDoc = activeDocSource();
    if (reusing) {
      return; // 跳窗或匯入還沒結束
    }
    reusing = true;
    try {
      if (await tryReuseSizes()) {
        return;
      }
    } catch (error) {
      addLog(`⚠️ 檢查相似尺寸失敗，照常送出給 AI：${error.message || error}`);
    } finally {
      reusing = false;
    }
    const apiKey = await currentKey();
    if (!apiKey) {
      statusEl.textContent = "請先輸入或儲存 API Key";
      return;
    }
    const model = modelInput.value.trim() || PROVIDERS[provider].defaultModel;
    // Prompt 沒有手動改過：照最新的說明、排版說明、尺寸重新產生
    if (builtPrompt && $("claude-prompt").value === builtPrompt) {
      try {
        updatePrompt();
      } catch (error) {
        statusEl.textContent = `無法更新 Prompt：${error && error.message ? error.message : error}`;
        return;
      }
    }
    let prompt = String($("claude-prompt").value || "").trim();
    if (!prompt) {
      statusEl.textContent = "請輸入 Prompt";
      return;
    }
    // Prompt 最後是「【原本的版面 JSON】」但下面還沒放內容：送出時自動帶入目前 PSD 的版面.json
    // 寬鬆比對：全形／半形括號、多空格都算；下面沒有 { 開頭的 JSON 就當作還沒放（例如貼上時多帶了 ``` 或空行）
    const markerMatch = prompt.match(/[【\[]\s*原本的版面\s*JSON\s*[】\]]/i);
    const afterMarker = markerMatch ? prompt.slice(markerMatch.index + markerMatch[0].length) : "";
    if (markerMatch && !/[{[]/.test(afterMarker)) {
      prompt = prompt.slice(0, markerMatch.index + markerMatch[0].length);
      const layout = readLayoutJson();
      if (!layout) {
        statusEl.textContent = "Prompt 需要版面 JSON，但沒有開著的 PSD：請先在 Photoshop 打開 PSD";
        return;
      }
      prompt = `${prompt}\n${JSON.stringify(layout, null, 2)}`
        .replace(/原畫布\s*(?:\d+|【原寬】)\s*[x×]\s*(?:\d+|【原高】)/, `原畫布 ${layout.width}x${layout.height}`)
        .replace(/【原寬】/g, String(layout.width))
        .replace(/【原高】/g, String(layout.height));
      $("claude-prompt").value = prompt; // 讓你看得到實際送出的內容
      addLog(`📎 自動帶入 ${layout.source || "目前 PSD"} 的版面.json（${layout.width}x${layout.height}，${Object.keys(layout.elements).length} 個圖層）`);
    }
    if ($("claude-attach-layers").checked) {
      const extra = layersText();
      if (!extra) {
        statusEl.textContent = "沒有開啟的 PSD，無法附上圖層";
        return;
      }
      prompt += extra;
      addLog("📎 附上目前 PSD 的尺寸＋圖層名稱");
    }

    if (!prompt.includes(BIND_NOTE)) {
      saveBinds([]); // 自己寫的 Prompt 沒有分組：匯入時不要拆
    }
    const images = [];
    const wantPhoto = $("ai-attach-preview").checked;
    const wantWire = $("ai-attach-wire").checked;
    if (wantPhoto || wantWire) {
      addLog(`🖼️ 重新讀取目前 PSD 的${[wantPhoto ? "原圖" : "", wantWire ? "示意圖" : ""].filter(Boolean).join("和")}…`);
      try {
        const doc = currentDoc();
        if (!doc) {
          throw new Error("沒有開著的 PSD");
        }
        const attached = [];
        if (wantPhoto) {
          shots.photo = await capturePhoto(doc);
          attached.push({ kind: "photo", shot: shots.photo });
        }
        if (wantWire) {
          // Prompt 有「綁成一組」的說明時，示意圖也畫成一塊
          const wireLayout = readLayoutJson(true);
          shots.wire = await captureWire(doc, prompt.includes(BIND_NOTE) ? bindLayout(wireLayout).layout : wireLayout);
          attached.push({ kind: "wire", shot: shots.wire });
        }
        showShot();
        attached.forEach((item) => {
          images.push({ mimeType: item.shot.mimeType, base64: item.shot.base64 });
          addLog(
            `🖼️ 附上${item.kind === "wire" ? "示意圖" : "原圖"}：${item.shot.name}（${item.shot.srcW}x${item.shot.srcH} → ${item.shot.width}x${item.shot.height}，約 ${Math.round((item.shot.base64.length * 3) / 4 / 1024)} KB）`
          );
        });
        if (shots.demo) {
          images.push({ mimeType: shots.demo.mimeType, base64: shots.demo.base64 });
          addLog(`🖼️ 附上 Demo圖：${shots.demo.name}（${shots.demo.srcW}x${shots.demo.srcH} → ${shots.demo.width}x${shots.demo.height}）`);
        }
        prompt = previewNote(attached, shots.demo) + prompt;
      } catch (error) {
        addLog(`❌ 讀取預覽圖失敗：${error && error.message ? error.message : error}`);
        statusEl.textContent = "讀取預覽圖／示意圖失敗（可以先取消勾選那兩個「附上…」再送出）";
        return;
      }
    }

    // 原圖、示意圖都沒勾時，Demo圖 也照樣附上
    if (!wantPhoto && !wantWire && shots.demo) {
      images.push({ mimeType: shots.demo.mimeType, base64: shots.demo.base64 });
      addLog(`🖼️ 附上 Demo圖：${shots.demo.name}（${shots.demo.srcW}x${shots.demo.srcH} → ${shots.demo.width}x${shots.demo.height}）`);
      prompt = previewNote([], shots.demo) + prompt;
    }

    const label = PROVIDERS[provider].label;
    addLog(`🚀 送出到 ${label}（${model}），Prompt 約 ${prompt.length} 字${images.length ? `＋圖片 ${images.length} 張` : ""}`);
    if (provider === "gemini") {
      addLog("⏳ 等待 Gemini 開始思考…（思考摘要會陸續顯示在下面）");
    } else {
      addLog("⏳ 等待 Claude 回傳…（Claude 這裡沒有即時進度，完成後一次顯示）");
    }
    const current = startJob("等待回傳");
    startWaitAnim();
    let thoughtCount = 0;
    try {
      const result = await callAI({
        provider,
        apiKey,
        model,
        prompt,
        images,
        signal: current.controller ? current.controller.signal : undefined,
        thinkingLevel: provider === "gemini" ? readThinkingLevel() : "",
        onRetry: (n, wait, reason) => {
          current.label = `${label} ${reason}，${wait} 秒後第 ${n} 次重試`;
          addLog(`⚠️ ${label} ${reason}，${wait} 秒後第 ${n} 次重試`);
          run.live = "";
        },
        onRetryStart: (n) => {
          current.label = `第 ${n} 次重試已送出，等待 ${label} 回傳`;
          addLog(`🔁 第 ${n} 次重試已送出，等待回傳…（Google 有回應才會出現下一行）`);
        },
        onEvent: (event) => {
          if (!isCurrent(current)) {
            return;
          }
          if (event.type === "thought") {
            thoughtCount += 1;
            current.label = `${label} 思考中（第 ${thoughtCount} 段）`;
            addLog(`💭 ${thoughtLine(event.text)}`);
          } else if (event.type === "text") {
            if (!run.live) {
              addLog("✍️ 思考完成，開始寫回答…");
              current.label = `${label} 正在寫回答`;
            }
            run.live += event.text;
            renderLog();
          } else if (event.type === "info") {
            addLog(event.text);
          }
        },
      });
      if (!isCurrent(current)) {
        return; // 已取消：晚到的回傳丟掉
      }
      const seconds = ((Date.now() - current.started) / 1000).toFixed(1);
      endJob();
      addLog(`✅ 完成，共 ${seconds} 秒`);
      run.live = "";
      run.resultText = result.text || "（沒有文字回傳）";
      showView("result");
      const summary =
        `完成 ${seconds} 秒｜${result.model}｜輸入 ${result.inputTokens} / 輸出 ${result.outputTokens} tokens` +
        `${result.thoughtTokens ? `（其中思考 ${result.thoughtTokens}）` : ""}｜結束原因：${result.stopReason}`;
      if (result.truncated) {
        statusEl.textContent =
          `${summary}\n⚠️ 回傳被截斷（超過輸出上限），JSON 不完整，沒有匯入。請再送出一次，或把版面規則寫短一點`;
        return;
      }
      statusEl.textContent = summary;
      if (autoImport.checked && /[{[]/.test(result.text || "")) {
        const before = summary;
        await importOutputToResize();
        statusEl.textContent = `${before}\n${statusEl.textContent}`;
      }
    } catch (error) {
      if (!isCurrent(current)) {
        return;
      }
      endJob();
      addLog(`❌ 失敗：${String(error && error.message ? error.message : error)}`);
    }
  });

  // ----- 給「圖層製作」的 AI 重排（layerai.js）共用：AI 服務、API Key、模型、思考程度都用 AI工具 這裡的設定 -----
  window.aiShared = {
    settings: () => ({
      provider,
      label: PROVIDERS[provider].label,
      model: modelInput.value.trim() || PROVIDERS[provider].defaultModel,
      thinkingLevel: provider === "gemini" ? readThinkingLevel() : "",
    }),
    apiKey: () => currentKey(),
    // 給圖層製作自己選服務／模型／思考程度用
    providers: PROVIDERS,
    providerOrder: PROVIDER_ORDER,
    thinkingLevels: THINKING_LEVELS,
    loadKey: (key) => (key === provider && keyInput.value.trim()) || loadApiKey(key),
    listModels: listGeminiModels,
    pickModel,
    readPref,
    writePref,
    callAI,
    tokenTotal,
    extractJson,
    capturePhoto,
    captureWire,
    previewNote,
  };

  // ----- 請 AI 寫「圖層說明」「排版說明」＋一鍵產prompt（共用元件在 askai.js） -----
  const { MATCH_PROMPT, usageLine, matchRequest, readMatchResult, readRules } = window.askAi;
  const promptBox = $("claude-prompt");
  const SIZE_RULES_PROMPT =
    "請幫我看「原圖」與「示意圖」，針對這份素材和下面的新尺寸，寫出一份排版說明，說明整張 Banner 要怎麼重新排版，讓畫面好看、好讀，重點一眼就看得到。";
  let writtenRules = ""; // AI 寫的排版說明：沒有手動改過的話，下次一鍵可以重寫

  const descMap = () =>
    new Map(Object.entries(parseDescriptions()).map(([name, desc]) => [name.toLowerCase(), desc]));

  // names 以外的圖層（例如取消勾選的）本來就不在說明裡
  function writeDescriptions(names, descOf) {
    descBox.value = names.map((name) => `${name}：${descOf(name)}`).join("\n");
    rememberDescriptions();
  }

  // 讀目前 PSD → 給 AI 的資料
  async function sizeContext() {
    const doc = currentDoc();
    if (doc && typeof isPluginCopy === "function" && isPluginCopy(doc)) {
      throw new Error(`目前在前面的是外掛的複本（${doc.name}），請先在 Photoshop 點一下要用的 PSD 再試`);
    }
    await readCurrentPsd();
    const layout = readLayoutJson(true);
    if (!layout || !Object.keys(layout.elements).length) {
      throw new Error("目前 PSD 沒有勾選的 $ 圖層");
    }
    const attached = [
      { kind: "photo", shot: shots.photo },
      { kind: "wire", shot: shots.wire },
    ];
    return {
      layout,
      names: (layout.order || Object.keys(layout.elements)).slice().reverse(), // 上層在前
      attached,
      images: attached.map((item) => ({ mimeType: item.shot.mimeType, base64: item.shot.base64 })),
    };
  }

  function checkSizes() {
    if (!sizes.every((size) => size.w > 0 && size.h > 0)) {
      throw new Error("請先填「新尺寸」的寬和高，AI 才知道要排成什麼尺寸");
    }
  }

  // draft：目前的排版說明（使用者寫過的），空的＝從頭寫
  function sizeRulesRequest({ layout: source, attached }, instruction, draft) {
    const { layout, binds } = bindLayout(source);
    const names = (layout.order || Object.keys(layout.elements)).slice().reverse();
    const count = Math.max(1, Math.round(Number(layoutCountInput.value)) || 1);
    const desc = descMap();
    const lines = [
      previewNote(attached, shots.demo, "排版說明") + instruction,
      "",
      "## 這次的工作",
      `- 把這份 Banner（原畫布 ${layout.width}x${layout.height}，${orientationOf(layout.width, layout.height)}）延伸成新尺寸：`,
      ...sizes.map((size) => `  ・${size.w}x${size.h}（${orientationOf(size.w, size.h)}）`),
      "- 你寫的排版說明會交給另一個 AI，由它算出每個圖層的位置和大小；你只要寫原則，不用算座標。",
      "- 圖層：",
      ...names.map((name) => `  ・${name}${desc.get(name.toLowerCase()) ? `：${desc.get(name.toLowerCase())}` : ""}`),
    ];
    lines.push(...bindLines(binds, (name) => desc.get(name.toLowerCase())));
    if (freeLayers.length) {
      lines.push(`- 可以換形狀的圖層：${freeLayers.join("、")}（例如兩直排改成一列，裡面的內容之後會另外重排），請寫清楚要變成什麼形狀。`);
    }
    if (draft) {
      lines.push("", "## 目前的排版說明（照上面的要求改寫，沒提到的盡量保留）", draft);
    }
    lines.push(
      "",
      "## 怎麼寫",
      "- 針對這份素材和這些尺寸寫，不要寫放在哪都通用的空話。",
      "- 寫意圖和相對關係：主視覺和文案怎麼分區、誰在上誰在下、靠哪一邊、怎麼對齊、誰最醒目、哪裡要留白。",
      "- 不要寫精確的座標或像素；使用者的要求裡有指定數字時才照寫。",
      "- 使用者提到的每一點都要寫進去，位置和大小都不能漏。",
      `- ${freeLayers.length ? "除了可以換形狀的圖層，其他" : "圖層"}只能移動和等比縮放，不能新增、刪除或改內容；$BG 固定滿版，不用寫。`,
      "- 提到圖層時用上面的圖層名稱。"
    );
    if (binds.length) {
      lines.push("- 圖層群組那一條外掛會自動加在最後，不用寫。");
    }
    lines.push("- 只寫這次要怎麼排，不要把上面的限制（只能等比縮放、$BG 滿版…）抄進去。");
    if (sizes.length > 1) {
      lines.push("- 所有尺寸共用的先寫；只適用某個尺寸的，那一條開頭註明是哪個尺寸。");
    }
    if (count > 1) {
      lines.push(`- 每個尺寸要排出 ${count} 組不同的構圖：先寫每一組都要遵守的，再各用一條寫出 ${count} 種構圖方向（開頭寫「構圖 1：」「構圖 2：」…），彼此要明顯不同。`);
    }
    lines.push(
      "",
      "## 輸出",
      "只回排版說明本身：繁體中文、一行一條、開頭編號（1. 2. 3.）、簡短具體；不要標題、前言、解釋或程式碼區塊。",
      ...window.askAi.layoutBlock(layout)
    );
    return lines.join("\n");
  }

  const withDemo = (context) =>
    shots.demo ? [...context.images, { mimeType: shots.demo.mimeType, base64: shots.demo.base64 }] : context.images;
  // 使用者自己寫過的排版說明；還是範本（沒改過）就回傳空的
  const ownRules = () => (rulesInput.value === rulesTemplate ? "" : designRulesText());

  const sizeHost = {
    settings: () => window.aiShared.settings(),
    busy: () => Boolean(job) || reading || sizeAuto.running(),
    status: (message) => {
      app.showAlert(message);
    },
    openContext: sizeContext,
  };

  const sizeMatch = window.askAi.matchPicker("ai-size-match-list");
  let suggestedBinds = null; // 這次跳窗裡 AI 建議的群組；null＝還沒問
  window.askAi.setupAskDialog({
    prefix: "ai-size-match",
    title: "圖層配對",
    height: 760,
    host: sizeHost,
    onOpen: ({ names }) => {
      $("ai-size-match-prompt").value = MATCH_PROMPT;
      sizeMatch.open(names, descMap());
      suggestedBinds = null;
    },
    request: (context) => matchRequest(context, $("ai-size-match-prompt").value.trim(), BIND_ASK),
    onResult: (body, context) => {
      const notes = sizeMatch.read(body);
      suggestedBinds = readBinds(body, context.layout);
      const text = bindDecided
        ? ""
        : `🔗 圖層群組：${suggestedBinds.map((names) => names.join("＋")).join("、") || "不用綁"}（按「確定」一起帶入）`;
      return [notes, text].filter(Boolean).join("\n");
    },
    onConfirm: ({ names }) => {
      writeDescriptions(names, sizeMatch.descOf);
      if (suggestedBinds) {
        applyBinds(suggestedBinds);
      }
    },
  });

  window.askAi.setupAskDialog({
    prefix: "ai-size-rules",
    title: "AI產prompt",
    height: 760,
    host: {
      ...sizeHost,
      openContext: async () => {
        checkSizes();
        return sizeContext();
      },
    },
    images: withDemo,
    onOpen: () => {
      $("ai-size-rules-prompt").value = SIZE_RULES_PROMPT;
      $("ai-size-rules-result").value = ownRules(); // 寫過的先帶進來，可以請 AI 接著改
    },
    request: (context) =>
      sizeRulesRequest(context, $("ai-size-rules-prompt").value.trim(), $("ai-size-rules-result").value.trim()),
    onResult: (body) => {
      $("ai-size-rules-result").value = readRules(body);
      return "";
    },
    onConfirm: () => {
      const rules = $("ai-size-rules-result").value.trim();
      if (rules) {
        rulesInput.value = rules;
        syncBindRules();
      }
    },
  });

  // 一鍵流程裡問 AI：記錄寫在下面的「AI回傳內容」，跟一般送出共用「取消」
  async function sizeAsk(prompt, images) {
    const current = startJob("一鍵產prompt");
    startWaitAnim();
    try {
      const result = await window.askAi.requestAI({
        settings: window.aiShared.settings(),
        prompt,
        images,
        controller: current.controller,
        stillCurrent: () => isCurrent(current),
        log: addLog,
        retryWaits: window.askAi.BUSY_RETRY_WAITS,
      });
      if (result) {
        addLog(usageLine(result));
      }
      return result ? result.text || "" : "";
    } finally {
      if (isCurrent(current)) {
        endJob();
      }
    }
  }

  const sizeAuto = window.askAi.createAuto({
    button: $("btn-ai-size-auto"),
    status: $("ai-size-auto-status"),
    steps: [
      {
        title: "圖層配對",
        work: async (holder, alive) => {
          const context = await holder.read();
          const known = descMap();
          if (!alive()) {
            return;
          }
          const logBinds = (groups) => {
            if (!bindDecided) {
              addLog(`🔗 圖層群組：${applyBinds(groups).join("、") || "沒有需要綁的"}`);
            }
          };
          const described = context.names.every((name) => known.get(name.toLowerCase()));
          const stored = bindDecided ? [] : storedBinds();
          if (described && stored) {
            logBinds(stored); // 這份 KV 上次決定過
            addLog("⏭️ 圖層說明都填好了，跳過");
            return;
          }
          const body = await sizeAsk(matchRequest(context, MATCH_PROMPT, BIND_ASK), context.images);
          if (!alive()) {
            return;
          }
          logBinds(readBinds(body, context.layout));
          const found = readMatchResult(body, context.names);
          // 只補空白的，自己寫的說明不蓋掉
          const kept = descMap();
          const descOf = (name) => kept.get(name.toLowerCase()) || found.get(name.toLowerCase()) || "";
          writeDescriptions(context.names, descOf);
          const missed = context.names.filter((name) => !descOf(name));
          if (missed.length) {
            addLog(`⚠️ AI 沒有寫出說明：${missed.join("、")}（照樣繼續）`);
          }
        },
      },
      {
        title: "AI產排版說明",
        work: async (holder, alive) => {
          if (promptStyle === "detailed") {
            addLog("⏭️ Prompt 寫法選「詳細規則」，用不到排版說明，跳過");
            return;
          }
          if (ownRules() && rulesInput.value !== writtenRules) {
            addLog("⏭️ 排版說明有自己寫的內容，照用（要讓 AI 重寫請先按「還原預設」）");
            return;
          }
          const context = await holder.read();
          const body = alive() ? await sizeAsk(sizeRulesRequest(context, SIZE_RULES_PROMPT, ""), withDemo(context)) : "";
          if (alive()) {
            rulesInput.value = readRules(body);
            writtenRules = rulesInput.value;
            syncBindRules();
          }
        },
      },
      { title: "確認prompt設定", work: async () => updatePrompt() },
    ],
    begin: (first) => {
      if (job || reading) {
        throw new Error("AI 正在執行，請等它完成或先按「取消」");
      }
      checkSizes();
      if (!currentDoc()) {
        throw new Error("沒有開著的 PSD：請先在 Photoshop 打開 PSD");
      }
      if (first) {
        run.log = [];
      }
      run.live = "";
      run.resultText = "";
      showView("log");
      let reading1 = null;
      return { read: () => reading1 || (reading1 = sizeContext()) }; // 同一輪只讀一次 PSD
    },
    log: addLog,
    cancel: cancelJob,
    onDone: () => window.askAi.scrollToPrompt(promptBox),
  });

  // 外掛最後一次產生的 Prompt：跟輸入框一樣＝使用者沒有手動改過
  let builtPrompt = "";
  function updatePrompt() {
    promptBox.value = buildPromptText();
    saveBinds(bindLayout(readLayoutJson(true)).binds);
    builtPrompt = promptBox.value;
    $("claude-attach-layers").checked = false;
    rememberDescriptions();
  }

  descBox.addEventListener("change", rememberDescriptions);
})();
