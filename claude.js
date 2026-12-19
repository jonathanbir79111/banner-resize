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
    return new Error(`HTTP ${res.status}${hint ? "（" + hint + "）" : ""}\n${err.status || ""} ${message}`.trim());
  }

  async function callGemini({ apiKey, model, prompt, images = [], maxTokens = 16000, signal }) {
    // 圖片放在文字前面：{ inlineData: { mimeType, data(base64) } }
    const parts = images
      .map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.base64 } }))
      .concat([{ text: prompt }]);
    const url = `${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { maxOutputTokens: maxTokens },
        }),
        signal,
      });
    } catch (error) {
      throw networkError("generativelanguage.googleapis.com", error);
    }
    const data = await readJson(res);
    if (!res.ok) {
      throw geminiHttpError(res, data);
    }
    const candidate = data && data.candidates && data.candidates[0];
    if (!candidate) {
      const reason = data && data.promptFeedback ? data.promptFeedback.blockReason : "";
      throw new Error(`Gemini 沒有回傳內容${reason ? "（被擋下：" + reason + "）" : ""}`);
    }
    // thought: true 的是模型思考過程，不算回答
    const text = ((candidate.content && candidate.content.parts) || [])
      .filter((part) => !part.thought && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
    const usage = data.usageMetadata || {};
    return {
      text,
      stopReason: candidate.finishReason || "",
      truncated: candidate.finishReason === "MAX_TOKENS",
      inputTokens: usage.promptTokenCount || 0,
      outputTokens: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
      model: data.modelVersion || model,
      raw: data,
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
      throw new Error(
        `HTTP ${res.status}${hints[res.status] ? "（" + hints[res.status] + "）" : ""}\n${type} ${message}`.trim()
      );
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
  async function callAI(options) {
    return options.provider === "claude" ? callClaude(options) : callGemini(options);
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
    job = { id: jobSeq, controller, started, timer: null };
    statusEl.textContent = `${label}…`;
    job.timer = setInterval(() => {
      statusEl.textContent = `${label}…${Math.round((Date.now() - started) / 1000)} 秒（可按「取消」）`;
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

  sendButton.addEventListener("click", async () => {
    if (job) {
      return;
    }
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
    if ($("claude-attach-layers").checked) {
      const extra = layersText();
      if (!extra) {
        statusEl.textContent = "沒有開啟的 PSD，無法附上圖層";
        return;
      }
      prompt += extra;
    }

    output.value = "";
    const current = startJob("等待回傳");
    try {
      const result = await callAI({
        provider,
        apiKey,
        model,
        prompt,
        signal: current.controller ? current.controller.signal : undefined,
      });
      if (!isCurrent(current)) {
        return; // 已取消：晚到的回傳丟掉
      }
      const seconds = ((Date.now() - current.started) / 1000).toFixed(1);
      endJob();
      output.value = result.text || "（沒有文字回傳）";
      statusEl.textContent =
        `完成 ${seconds} 秒｜${result.model}｜輸入 ${result.inputTokens} / 輸出 ${result.outputTokens} tokens` +
        `｜結束原因：${result.stopReason}${result.truncated ? "（回傳被截斷）" : ""}`;
    } catch (error) {
      if (!isCurrent(current)) {
        return;
      }
      endJob();
      output.value = String(error && error.message ? error.message : error);
      statusEl.textContent = "失敗";
    }
  });
})();
