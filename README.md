# Banner Resizer（開啟 Banner 重設面板）

Photoshop UXP 外掛，用來把一張母版 Banner 依「模組 JSON」的版型，延伸成多個尺寸與排版，並可套入真實素材輸出。

- 面板分頁：**Resize**、**套圖**
- 外掛 ID：`com.justin.bannerresizer`
- 最低版本：Photoshop 23.3（manifest 第 5 版；「複製Prompt」需要剪貼簿權限）

---

## 一、專案結構

| 檔案            | 說明                                 |
| --------------- | ------------------------------------ |
| `manifest.json` | UXP 外掛設定（名稱、權限、面板尺寸） |
| `index.html`    | 面板介面                             |
| `index.js`      | 主要程式邏輯                         |

資料檔（不在專案內）：

| 檔案                                        | 說明                         |
| ------------------------------------------- | ---------------------------- |
| `~/Desktop/套圖img/module.json`             | 所有模組（版型）資料         |
| `~/Desktop/套圖img/template_reference.json` | 給 AI 參考用的版型清單（px） |
| `~/Desktop/套圖img/*.docx`                  | Prompt 公版文件              |

---

## 二、如何啟動

### 1. 事前準備（只需做一次）

1. 安裝 **Adobe UXP Developer Tool**（從 Creative Cloud 安裝）。
2. 開啟 Photoshop → **偏好設定 → 增效模組（Plugins）** → 勾選 **啟用開發人員模式（Enable Developer Mode）**，然後重新啟動 Photoshop。

### 2. 載入外掛

1. 先開啟 **Photoshop**。
2. 開啟 **UXP Developer Tool**，確認上方有偵測到 Photoshop（Connected apps）。
3. 點 **Add Plugin**，選擇本資料夾的 `manifest.json`。
4. 在清單中該外掛的右側點 **⋯ → Load**（或直接按 Load）。
5. 回到 Photoshop，從選單 **增效模組（Plugins）→ Banner Resizer → 開啟 Banner 重設面板** 打開面板。

### 3. 修改程式後

- 在 UXP Developer Tool 點該外掛的 **Reload**，面板就會套用新程式。
- 需要看 console 時，點 **Debug** 開啟除錯視窗。

> ⚠️ 外掛記憶體中的資料可能會覆蓋 `module.json`。
> 手動改過 `module.json` 後，請先 Reload 外掛再操作，避免被舊資料蓋回去。

---

## 三、基本使用流程

1. 用 AI Prompt（見 `套圖img` 內的 Prompt 公版 docx）產生模組 JSON。
2. 面板按 **新增模組(json)** 匯入。
3. 綁定母版 PSD：**上傳 PSD**，或 **依 JSON 產生 PSD**（自動產生色塊示意）。
4. 按 **上傳** 套入真實素材，在預覽上調整位置。
5. 調整滿意後按 **儲存預設值**；之後可用 **還原預設值** 回到此狀態。

預覽小工具：**格線**、**邊界線**（顯示各圖層外框）、智慧參考線（置中/對齊時出現黃線）。

---

## 四、圖層命名規定

所有可被外掛辨識的圖層，名稱一律以 `$` 開頭。

### 命名原則

1. **以 `$` 開頭**，英文名稱使用**首字大寫**（例：`$Logo`，不要寫 `$LOGO`）。
2. 外掛比對名稱**不分大小寫**，但同一模組內請勿同時出現只差大小寫的名稱（例：`$Logo` 與 `$LOGO`）。
3. **同類多個圖層用「名稱＋數字」**：`$Prod`、`$Prod2`、`$Prod3`。
   - 套真實素材時，若找不到 `$Prod2`，會退回使用 `$Prod` 的素材。
4. 名稱不要有空格或中文；PSD 圖層名稱必須與 JSON 中的名稱一致。
5. 不在 JSON 定義內的 PSD 圖層，不會顯示在預覽中。

### A. 視覺類

| 名稱     | 中文   | 說明                                     |
| -------- | ------ | ---------------------------------------- |
| `$BG`    | 背景   | 滿版底圖或底色                           |
| `$KV`    | 主視覺 | 情境圖、人物或合成大圖                   |
| `$Prod`  | 商品圖 | 去背商品，多個商品用 `$Prod2`、`$Prod3`  |
| `$Model` | 人物   | 代言人或模特兒，需要和商品分開排版時使用 |
| `$Thumb` | 小圖   | 取代 `$SM`，用於配件、贈品、規格小圖     |
| `$Deco`  | 裝飾   | 光暈、線條、貼紙等點綴                   |
| `$Frame` | 框     | 外框、遮罩、色帶                         |

$Thumb名字由來：來自 thumbnail（縮圖），原意是「像大拇指指甲一樣小的圖」。電商和設計都用這個詞指「主圖旁邊的小張預覽圖」

### B. 品牌類

| 名稱       | 中文      | 說明                              |
| ---------- | --------- | --------------------------------- |
| `$Logo`    | 品牌 Logo | 主品牌                            |
| `$Tagline` | 品牌標語  | Slogan，例如「Do What You Can't」 |

### C. 文字類

| 名稱        | 中文           | 說明                                         |
| ----------- | -------------- | -------------------------------------------- |
| `$Headline` | 主標           |                                              |
| `$Subhead`  | 副標           | 取代 `$Subtext`，和業界 Subheadline 對齊     |
| `$Body`     | 內文           | 說明文字，對應 Google Ads 的 Description     |
| `$Feature`  | 賣點           | 條列賣點，多條用 `$Feature2`…                |
| `$Date`     | 活動期間       | 例如「12/1–12/31」                           |
| `$Legal`    | 警語、法規小字 | 台灣金融、酒類、藥品、贈品辦法必備，很容易漏 |

### D. 價格與促銷類

| 名稱         | 中文         | 說明                                      |
| ------------ | ------------ | ----------------------------------------- |
| `$Price`     | 售價         |                                           |
| `$PriceOld`  | 原價         | 通常加刪除線                              |
| `$Badge`     | 標籤、折扣標 | 即 discount，例如「-30%」「新品」「限時」 |
| `$Promo`     | 促銷條       | 緞帶、橫幅文案條，例如「滿額送」          |
| `$Code`      | 優惠碼       |                                           |
| `$Countdown` | 倒數         | 「倒數 3 天」                             |

$Badge 。廣告和電商裡指貼在商品或主視覺旁邊、吸引目光的小圖形標籤，常見形狀是圓形、爆炸星形、角標、小緞帶 ex:「折扣」 「新品」「限時」「熱銷」

### E. 行動類

| 名稱        | 中文       | 說明                        |
| ----------- | ---------- | --------------------------- |
| `$CTA`      | 按鈕       |                             |
| `$QR`       | QR Code    | 戶外、DM 延伸尺寸常用       |
| `$URL`      | 網址       |                             |
| `$AppBadge` | App 下載標 | App Store、Google Play 標章 |

### 舊名稱對照

舊模組仍可能使用以下名稱，新模組請改用新名稱。

| 舊名稱      | 新名稱      |
| ----------- | ----------- |
| `$SM`       | `$Thumb`    |
| `$Subtext`  | `$Subhead`  |
| `$discount` | `$Badge`    |
| `$HEAD`     | `$Headline` |
| `$LOGO`     | `$Logo`     |
| `$PROD`     | `$Prod`     |

> 外掛比對圖層時會把舊名稱視為對應的新名稱（不分大小寫、保留編號，例如 `$SM2` = `$Thumb2`），
> 所以舊的模組、母版 PSD、套圖資料夾（`SM/`、`PROD/`）仍可使用。新建模組請一律使用新名稱。
> 對照表在 `index.js` 的 `LEGACY_LAYER_ALIASES`，之後要新增舊名對照就加在那裡。

---

## 五、填滿方式（fit）預設

上傳 PSD、匯入 JSON、新增圖層時，沒在面板手動選過的圖層，依名稱套用以下預設（編號不影響，`$KV2` 同 `$KV`）：

| 模式                  | 說明                               | 預設套用                                                                                                                                                                                                                           |
| --------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 裁切填滿（`cover`）   | 等比放大蓋滿框，框外裁掉；適合照片 | `$Prod`、`$Model`、`$Thumb`                                                                                                                                                                                                        |
| 拉伸（`stretch`）     | 照框拉伸，會變形；只適合色帶、框   | `$Frame`                                                                                                                                                                                                                           |
| 等比放入（`contain`） | 整個看得到，不變形、不裁切         | `$KV`、文字類（`$Headline`、`$Subhead`、`$Body`、`$Feature`、`$Date`、`$Legal`、`$Tagline`、`$Price`、`$PriceOld`、`$Promo`、`$Code`、`$Countdown`、`$URL`）、`$Logo`、`$CTA`、`$Badge`、`$QR`、`$AppBadge`、`$Deco`、未列出的圖層 |
| —                     | 永遠自動滿版                       | `$BG`                                                                                                                                                                                                                              |

- 在面板手動選過的填滿方式會存進 JSON（`fit`），以手動選的為準。
- 匯入 JSON 時會忽略 JSON 裡寫的 `fit`，一律用上表預設。
- 預設表在 `index.js` 的 `DEFAULT_FIT_BY_NAME`。

---

## 六、模組 JSON 格式

```json
{
  "name": "模組名稱",
  "values": {
    "width": 450,
    "height": 375,
    "variants": [
      {
        "outputDocument": "450x375_1",
        "width": 450,
        "height": 375,
        "elements": {
          "$BG": { "leftPercent": 0, "topPercent": 0, "widthPercent": 100 },
          "$KV": {
            "leftPercent": 0,
            "topPercent": 0,
            "widthPercent": 80,
            "heightPercent": 100,
            "fit": "cover"
          },
          "$Logo": {
            "leftPercent": 66.44,
            "topPercent": 3.2,
            "widthPercent": 30.67,
            "heightPercent": 5.6
          },
          "$CTA": {
            "leftPercent": 70,
            "topPercent": 85.33,
            "widthPercent": 20,
            "heightPercent": 8,
            "hidden": true
          }
        }
      }
    ]
  }
}
```

| 欄位                             | 說明                                                                      |
| -------------------------------- | ------------------------------------------------------------------------- |
| `leftPercent` / `topPercent`     | 圖層左上角位置，佔畫布寬 / 高的百分比                                     |
| `widthPercent` / `heightPercent` | 圖層寬 / 高，佔畫布寬 / 高的百分比（`heightPercent` 可省略，依比例計算）  |
| `fit`                            | `contain` / `cover` / `stretch`；不寫即依圖層名稱的預設（見「填滿方式」） |
| `hidden`                         | `true` 表示此排版中隱藏該圖層                                             |
| `rotation`                       | 旋轉角度（選填）                                                          |
