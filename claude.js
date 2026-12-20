// ---------- 工具分頁：AI API 測試（Gemini／Claude） ----------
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
    return new Error(
      `連不到 ${host}：` +
        (error && error.message ? error.message : error) +
        "\n（請確認 manifest.json 的 network 權限有這個網域、外掛有 Unload→Load、網路正常）"
    );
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
        signal,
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

    if (!state.chunks || (!state.text && state.blockReason)) {
      throw new Error(
        `Gemini 沒有回傳內容${state.blockReason ? "（被擋下：" + state.blockReason + "）" : ""}` +
          (state.chunks ? "" : `\n收到的原始內容（前 300 字）：${rawSample || "（空的）"}`)
      );
    }
    if (!state.text) {
      throw new Error(`Gemini 只有思考、沒有寫出回答（結束原因：${state.finishReason || "不明"}），請再送出一次`);
    }
    const usage = state.usage || {};
    return {
      text: state.text,
      stopReason: state.finishReason || "",
      truncated: state.finishReason === "MAX_TOKENS",
      inputTokens: usage.promptTokenCount || 0,
      outputTokens: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
      thoughtTokens: usage.thoughtsTokenCount || 0,
      model: state.modelVersion || model,
      raw: state,
    };
  }

  async function listGeminiModels(apiKey, signal) {
    let res;
    try {
      res = await fetch(`${GEMINI_HOST}/v1beta/models?pageSize=1000`, {
        headers: { "x-goog-api-key": apiKey },
        signal,
      });
    } catch (error) {
      throw networkError("generativelanguage.googleapis.com", error);
    }
    const data = await readJson(res);
    if (!res.ok) {
      throw geminiHttpError(res, data);
    }
    return ((data && data.models) || [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => `${String(m.name || "").replace(/^models\//, "")}　${m.displayName || ""}`);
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
        signal,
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
  // 伺服器忙碌（500／502／503／504／Claude 的 529）時自動重試：等 3 秒、8 秒、15 秒，共 3 次
  // onRetry(第幾次, 等幾秒, 錯誤) 給面板更新狀態；按「取消」（signal.aborted）就不再重試
  const RETRY_STATUSES = [500, 502, 503, 504, 529];
  const RETRY_WAITS = [3, 8, 15];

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

  async function callAI(options) {
    const call = options.provider === "claude" ? callClaude : callGemini;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call(options);
      } catch (error) {
        const retryable = error && RETRY_STATUSES.includes(error.httpStatus);
        if (!retryable || attempt >= RETRY_WAITS.length || (options.signal && options.signal.aborted)) {
          throw error;
        }
        const wait = RETRY_WAITS[attempt];
        if (typeof options.onRetry === "function") {
          options.onRetry(attempt + 1, wait, error);
        }
        await sleep(wait, options.signal);
        if (typeof options.onRetryStart === "function") {
          options.onRetryStart(attempt + 1);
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
  const statusEl = $("claude-status");
  const output = $("claude-output");
  let provider = readPref("aiProvider", "gemini");
  if (!PROVIDERS[provider]) {
    provider = "gemini";
  }
  statusEl.style.whiteSpace = "pre-line"; // 狀態可能有兩行（完成資訊＋匯入結果）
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
    const current = job;
    statusEl.textContent = `${label}…`;
    job.timer = setInterval(() => {
      statusEl.textContent = `${current.label}…${Math.round((Date.now() - started) / 1000)} 秒（可按「取消」）`;
    }, 1000);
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
    job = null;
    sendButton.style.display = "";
    cancelButton.style.display = "none";
  }

  cancelButton.addEventListener("click", () => {
    if (!job) {
      return;
    }
    const seconds = Math.round((Date.now() - job.started) / 1000);
    if (job.controller) {
      try {
        job.controller.abort();
      } catch (_error) {
        // 忽略
      }
    }
    endJob();
    statusEl.textContent = `已取消（等了 ${seconds} 秒）。可以修改 Prompt 後再送出`;
  });

  function modelPrefName(key) {
    return `aiModel_${key}`;
  }

  async function refreshKeyStatus() {
    const key = await loadApiKey(provider);
    const label = PROVIDERS[provider].label;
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
      const names = await listGeminiModels(apiKey, current.controller ? current.controller.signal : undefined);
      if (!isCurrent(current)) {
        return; // 已取消
      }
      output.value = names.length
        ? "可用模型（左邊的名稱貼到「模型」欄）：\n" + names.join("\n")
        : "（沒有可用的模型）";
      endJob();
      statusEl.textContent = `共 ${names.length} 個`;
    } catch (error) {
      if (!isCurrent(current)) {
        return;
      }
      endJob();
      output.value = String(error && error.message ? error.message : error);
      statusEl.textContent = "失敗";
    }
  });

  // ----- AI 回傳的 JSON → Resize 模組 -----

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
    } catch (error) {
      // { 和 } 數量對不起來＝JSON 寫到一半就斷了（通常是超過輸出上限）
      const opens = (cleaned.match(/{/g) || []).length;
      const closes = (cleaned.match(/}/g) || []).length;
      if (opens > closes) {
        throw new Error("AI 回傳的 JSON 不完整（寫到一半被截斷），請再送出一次");
      }
      throw new Error("AI 回傳的 JSON 格式有誤：" + (error.message || error));
    }
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  // 版面.json 格式 { width, height, elements: { 名稱: { x, y, w, h, …Percent } } } → Resize 模組格式
  // 已經是模組格式（{ name, values }、陣列、{ templates }）就原樣回傳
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

  // AI 回傳 → Resize 模組格式。接受：
  //   1. 單一版面：{ width, height, elements }（版面.json 格式）→ 1 組
  //   2. 多組版面：{ width, height, layouts: [ { name?, elements }, … ] } → 好幾組（_1、_2…）
  //   3. 版面陣列：[ { width, height, elements }, … ]（同尺寸）→ 好幾組
  //   4. 已經是模組格式（{ name, values }、模組陣列、{ templates }）→ 原樣
  function toResizeModule(data) {
    if (!data || typeof data !== "object") {
      return null;
    }
    if (data.values || data.templates || data.resize) {
      return data;
    }
    let width = Math.round(Number(data.width));
    let height = Math.round(Number(data.height));
    let layouts = null;
    if (Array.isArray(data)) {
      if (data.some((item) => item && item.values)) {
        return data; // 模組陣列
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
      elements: layoutElementsToPercent(layout.elements, width, height),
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
      statusEl.textContent = "無法匯入：JSON 不是版面.json（width、height、elements）也不是模組格式";
      return;
    }
    // 用點分頁按鈕的方式切過去，Resize 面板延後的預覽更新也會跟著跑
    const tab = document.querySelector('[data-main-tab="resize"]');
    if (tab) {
      tab.click();
    } else if (typeof window.showMainTab === "function") {
      window.showMainTab("resize");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Resize 還在「選擇功能／開始執行」的啟動畫面：自動按「開始執行」，等模組清單載入好再匯入
    if (typeof window.openResizeWorkspace === "function") {
      try {
        await window.openResizeWorkspace();
      } catch (error) {
        statusEl.textContent = "無法開啟 Resize 工作區：" + (error.message || error);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      // 送出時那份 PSD 還開著：直接當真實素材（Resize 會複製一份，原檔不動），不跳選檔視窗
      const masterFile = sourceDoc;
      const count = await window.importResizeModuleJson(module, "AI 回傳的 JSON", { masterFile });
      statusEl.textContent = count
        ? `已匯入 Resize 面板：模組「${module.name || ""}」` +
          (masterFile ? `，真實素材用 ${masterFile.name}` : "（送出時的 PSD 沒有存過檔、找不到檔案：請在跳出的視窗選樣板 PSD，或之後按「上傳真實素材」）")
        : "沒有匯入任何模組";
    } catch (error) {
      statusEl.textContent = "匯入失敗：" + (error.message || error);
    }
  }

  $("btn-ai-import-resize").addEventListener("click", importOutputToResize);
  const autoImport = $("ai-auto-import");
  autoImport.checked = readPref("aiAutoImport", "") === "1";
  autoImport.addEventListener("change", () => writePref("aiAutoImport", autoImport.checked ? "1" : ""));

  // ----- 排版範本＋帶入目前 PSD 版面.json -----

  const LAYOUT_MARKER = "【原本的版面 JSON】";

  function layoutTemplate(newW, newH, srcW, srcH) {
    const src = srcW && srcH ? `${srcW}x${srcH}` : "【原寬】x【原高】";
    return [
      `你是 Banner 排版工具。下面是一份 PSD 的版面 JSON（原畫布 ${src}），`,
      `請把它重新排成 ${newW}x${newH} 的新版面。`,
      "",
      "【輸出格式】",
      "- 結構和原本的 JSON 完全一樣：source、width、height、unit、order、elements",
      `- width 必須是 ${newW}，height 必須是 ${newH}`,
      "- 每個圖層都要有 x、y、w、h（像素，整數）以及 leftPercent、topPercent、widthPercent、heightPercent（小數兩位）",
      "- 圖層名稱、type、order 照抄原本的，所有圖層都要輸出",
      "- 只回一個 ```json 程式碼區塊，區塊外不要有任何文字",
      "",
      "【版面規則】",
      "1. （在這裡寫你要的排法，例如：$Title 放左上方，寬度約佔畫布 50%）",
      "2. （例如：$KV 放右側，垂直置中，盡量放大）",
      "",
      "【通用規則】",
      "1. 每個圖層的寬高比要跟原本一樣（等比例縮放，不可變形），$BG 除外",
      "2. 所有圖層都要在畫布內，四邊至少留 16px（$BG 除外）",
      "3. 圖層之間不可重疊（$BG 除外）",
      "4. 規則沒提到的圖層，保持它跟其他圖層的相對位置",
      "5. 輸出前自我檢查：x+w ≤ width、y+h ≤ height、寬高比誤差 < 2%",
      "",
      LAYOUT_MARKER,
      "",
    ].join("\n");
  }

  // 一律讀 Photoshop 目前開著（最前面）的文件
  function readLayoutJson() {
    try {
      return typeof window.getActiveDocLayoutJson === "function" ? window.getActiveDocLayoutJson() : null;
    } catch (_error) {
      return null;
    }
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

  $("btn-ai-load-template").addEventListener("click", () => {
    const newW = Math.round(Number($("ai-new-w").value));
    const newH = Math.round(Number($("ai-new-h").value));
    if (!(newW > 0 && newH > 0)) {
      statusEl.textContent = "請先填新尺寸的寬和高";
      return;
    }
    const layout = readLayoutJson();
    let text = layoutTemplate(newW, newH, layout && layout.width, layout && layout.height);
    if (layout) {
      text += JSON.stringify(layout, null, 2);
    }
    $("claude-prompt").value = text;
    $("claude-attach-layers").checked = false;
    statusEl.textContent = layout
      ? `已載入範本並帶入 ${layout.source || "目前 PSD"} 的版面.json（${Object.keys(layout.elements).length} 個圖層）。請改【版面規則】後送出`
      : "已載入範本。沒有開著的 PSD，請開好 PSD 後按「帶入目前 PSD 版面.json」";
  });

  // 把目前 PSD 的版面.json 放到【原本的版面 JSON】下面（原本那下面的內容換掉）；沒有這行就加在最後
  $("btn-ai-insert-layout").addEventListener("click", () => {
    const layout = readLayoutJson();
    if (!layout) {
      statusEl.textContent = "沒有開著的 PSD：請在「圖層製作」上傳，或在 Photoshop 打開一份 PSD";
      return;
    }
    const promptBox = $("claude-prompt");
    let text = promptBox.value;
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

  function renderLog() {
    let text = run.log.join("\n");
    if (run.live) {
      text += `\n\n────── 回答（即時）──────\n${run.live}`;
    }
    output.value = text;
    try {
      output.scrollTop = output.scrollHeight; // 捲到最新
    } catch (_error) {
      // 忽略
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
  document.querySelectorAll("#tool-claude .ai-resizer").forEach((handle) => {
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
    });
  }
  function readThinkingLevel() {
    return thinkingLevel;
  }

  sendButton.addEventListener("click", async () => {
    if (job) {
      return;
    }
    run.log = [];
    run.live = "";
    run.resultText = "";
    run.view = "log";
    viewToggle.textContent = "看回傳內容";
    sourceDoc = activeDocSource();
    const apiKey = await currentKey();
    if (!apiKey) {
      statusEl.textContent = "請先輸入或儲存 API Key";
      return;
    }
    const model = modelInput.value.trim() || PROVIDERS[provider].defaultModel;
    let prompt = $("claude-prompt").value.trim();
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

    const label = PROVIDERS[provider].label;
    addLog(`🚀 送出到 ${label}（${model}），Prompt 約 ${prompt.length} 字`);
    if (provider === "gemini") {
      addLog("⏳ 等待 Gemini 開始思考…（思考摘要會陸續顯示在下面）");
    } else {
      addLog("⏳ 等待 Claude 回傳…（Claude 這裡沒有即時進度，完成後一次顯示）");
    }
    const current = startJob("等待回傳");
    let thoughtCount = 0;
    try {
      const result = await callAI({
        provider,
        apiKey,
        model,
        prompt,
        signal: current.controller ? current.controller.signal : undefined,
        thinkingLevel: provider === "gemini" ? readThinkingLevel() : "",
        onRetry: (n, wait, error) => {
          current.label = `${label} 伺服器忙碌，${wait} 秒後第 ${n} 次重試（最多 3 次）`;
          addLog(`⚠️ ${label} 回 HTTP ${error && error.httpStatus}（伺服器忙碌），${wait} 秒後第 ${n} 次重試`);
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
      statusEl.textContent = "失敗（「AI回傳內容」框裡有過程記錄）";
    }
  });
})();
