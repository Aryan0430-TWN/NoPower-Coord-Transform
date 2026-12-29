# NoPower 台電座標轉換地圖（現場版）

靜態網頁工具（Leaflet，無建置步驟）。用瀏覽器直接開 `index.html` 就能用，也可以放在任何靜態主機上。手機優先設計，桌機也好用。

> 本次交付**沒有**部署 Google Cloud、**沒有**付費、**沒有** push 到 GitHub、**沒有**建立 PR。所有修改只在工作區，打包成 `nopower-parcel-fix.zip`。

---

## 1. 使用方式

### 統一搜尋框（頂部）
同一個搜尋框會自動辨識以下輸入：

| 類型 | 範例 | 處理方式 |
|---|---|---|
| 地號 | `基隆市仁愛區海濱段一小段1地號`、`○○段123-4地號`、`123之4`，可含空格 | 走**國土測繪中心（NLSC）地號定位**，**絕不送 ArcGIS** |
| 門牌 | `臺北市中正區羅斯福路三段242號`、`中山路1號` | ArcGIS 定位：只保留台灣範圍內結果，分數高才直接定位，否則列出候選清單 |
| 台電圖號 | `R1998EE79`、`G8150HD78`、`A6635FE6977` | 直接轉換定位 |
| 電桿桿號 | `中興48R1`、`深溪幹12A3` | 顯示桿號卡片：選區處（預設基隆）→「複製桿號並開啟 TPCToMap 查詢」，只跳轉，不呼叫外站 API |
| 座標 | `25.0176,121.5311`（WGS84）、TWD97 二度分帶 | 直接轉換定位 |

- 地號會自動拆成縣市／區／段名／小段／地號（8 碼）。如果資訊不完整（例如缺縣市、缺小段），會**明確告訴你缺哪一項**，不會亂猜。
- 查到結果後，底部會滑出結果卡片（桌機版顯示在左側面板），內容包括：
  - 地號土地邊界框選（API 有提供 polygon 時），或標記中心點
  - 面積、地目、權利人類別（API 有給才顯示）
  - 一鍵複製 WGS84／TWD97／台電圖號
  - 收藏、複製分享連結

### 介面
- **手機（約 390×844）**：地圖全螢幕，頂部有大搜尋框，結果用底部滑出卡片顯示。右側大按鈕可單手切換地籍圖、衛星圖、通用電子地圖。
- **桌機（約 1440×900）**：左側面板分頁，地圖佔畫面大部分。
  - 搜尋結果
  - 圖層
  - 座標轉換（台電圖號／TWD67／TWD97／WGS84）
  - 資料／Excel
- **主題**：Dark／Light 切換鈕。預設跟隨系統 `prefers-color-scheme`，切換後記在 localStorage。
  - 全站只用一個強調色：萊姆綠。
  - 琥珀／珊瑚警示色只用在「查不到／需 key／低吻合」這類需要注意的狀態。
- **查詢歷史與收藏**：存在 localStorage，不需登入。
- **首次開啟引導**：簡短說明搜尋框可以輸入什麼。關閉後會記住，不再出現。
- **分享連結**：格式是 `index.html?lat=25.017610&lng=121.531060&z=18&q=R1998EE79&label=台電總管理處`，點開會直接定位並打開結果卡片。
- **保留的原功能**：座標轉換、資料搜尋、圖層疊加、自訂圖層匯入／匯出、跳轉國土測繪圖台。
- **底圖（共五種）**：通用電子地圖、衛星混合、純衛星、Google 街道、等高線地形。OSM 開放街圖已移除（OSM 圖磚政策回 HTTP 403，使用者決定不修直接移除）。
- **自動切換底圖**：NLSC 通用電子地圖圖磚載入失敗時，會自動改用街道底圖。

### localStorage 鍵
`nlsc_api_key`、`nlsc_api_endpoint`、`nopower_theme`、`nopower_guide_seen_v1`、`nopower_favorites_v1`、`nopower_field_history_v1`、`nopower_tpc_branch`（桿號查詢區處）、`nopower_nav_tracks_v1`（導航軌跡，最多 5 條）、`nopower_nav_collapsed_v1`（導航面板收合狀態）、`nopower_nav_hiking_mode_v1`（登山模式開關）、`nopower_nav_hiking_provider_v1`（登山引擎選擇，預設 `brouter`）、`nopower_route_provider`（路線服務提供者，預設 `osrm`）、`nopower_ors_api_key`（選填，預留給 OpenRouteService `foot-hiking`）

---

## 2. 國土測繪中心（NLSC）API 實測結論

實測日期：2026-12-28，使用 curl／Python 從開發沙箱直接連線。以下都是實際收到的回應，沒有編造。

| API | Endpoint | 實測結果 | CORS |
|---|---|---|---|
| ListCounty／ListTown／ListLandSection（開放） | `https://api.nlsc.gov.tw/other/ListCounty`、`/other/ListTown/{縣市}`、`/other/ListLandSection/{縣市}/{鄉鎮}` | **HTTP 200**，回傳 XML，**不需 key** | `Access-Control-Allow-Origin: *`；OPTIONS 回 200 且有 ACAO |
| CadasMapPosition | `https://api.nlsc.gov.tw/dmaps/CadasMapPosition/{縣市}/{段號}/{8碼地號}` | 未授權時回 **HTTP 404**，內容為 `PERMISSION DENIED` → **需申請** | ACAO `*` |
| CadasMapQuery | `https://api.nlsc.gov.tw/dmaps/CadasMapQuery/...` | HTTP 404 `PERMISSION DENIED` → **需申請** | ACAO `*` |
| CadasAttrQuery | `https://api.nlsc.gov.tw/dmaps/CadasAttrQuery/...` | HTTP 404 `PERMISSION DENIED` → **需申請** | ACAO `*` |
| CadasLandInfo | `https://api.nlsc.gov.tw/dmaps/CadasLandInfo/...` | HTTP 404 `PERMISSION DENIED` → **需申請** | ACAO `*` |
| GetLandPositionLongitudeLatitude | `https://api.nlsc.gov.tw/S_Maps_WebService/qryLand/GetLandPositionLongitudeLatitude/{縣市}/{段號}/{8碼}`，另測了 `?xml=<SQUIDReq>` 形式與 `landmaps.nlsc.gov.tw` | **HTTP 200**，但內容是 BIG5 XML `STATUS -1 "Bad input, no data was found"`。連文件範例 B/1622/05090000 也是這個結果，實際上等同**需授權** | GET 有 ACAO `*`，但 OPTIONS 預檢**沒有** ACAO，所以只能用簡單 GET（不能加自訂 header） |

**結論**
- S09SOA 網站上，地籍類 API 全部標示為「需申請」。
- 實測確認：沒有授權就查不到地籍座標、邊界和屬性。
- 程式行為：
  1. 先用開放 API 驗證段號。
  2. 段號存在時，平行呼叫上表 5 支地籍 API。
  3. 需授權時，明確顯示「需要 NLSC API 授權（PERMISSION DENIED）」。
  4. **不會** fallback 到 ArcGIS 去猜位置。

**CORS／Proxy**
- 從伺服器端（curl）測試時，回應都有 ACAO `*`。
- 但在本沙箱的瀏覽器（127.0.0.1）呼叫時出現 `Failed to fetch`，原因是網路／憑證限制。這時 UI 會顯示「🌐 國土測繪連線受阻（CORS／憑證或網路限制）」。
- 如果你的環境會被擋，可以在 UI 的「Proxy／Endpoint」欄位填自架代理的網址（存在 `nlsc_api_endpoint`）。

**設定 Key**
- 兩種方式擇一：
  - 在 `search_addon.js` 頂部填 `NLSC_API_KEY`（預設是空字串，沒有寫死假 key）
  - 在 UI 的「Key」按鈕輸入，會存進 localStorage `nlsc_api_key`
- 呼叫時會以 `?key=` 附加在網址後面。

**申請方式**（資訊來源：https://maps.nlsc.gov.tw/S09SOA/ 、 https://maps.nlsc.gov.tw/S09SOA/pro/Api_ajax_list.jsp ）
- **政府機關、公營事業、學術單位（台電屬此類）**：備公文，附上「網路介接申請書及說明.zip」，下載網址：https://maps.nlsc.gov.tw/S09SOA/Download.action?fileName=網路介接申請書及說明.zip
- **民間單位**：填「國土測繪圖資網路服務訂閱申請書」，審核通過後依規定付費。
- 授權綁定方式：
  - 依網址網域（瀏覽器呼叫）或固定伺服器 IP 綁定；向量服務只能綁 IP。
  - 主機須位於台灣境內。
  - 開發測試可申請 6 個月試用。
  - 可到 https://api.nlsc.gov.tw/IP 查看自己的對外 IP。
  - 禁止批次大量呼叫。

NLSC 縣市代碼：

| 代碼 | 縣市 | 代碼 | 縣市 | 代碼 | 縣市 |
|---|---|---|---|---|---|
| A | 臺北 | I | 嘉義市 | T | 屏東 |
| B | 臺中 | J | 新竹縣 | U | 花蓮 |
| C | 基隆 | K | 苗栗 | V | 臺東 |
| D | 臺南 | M | 南投 | W | 金門 |
| E | 高雄 | N | 彰化 | X | 澎湖 |
| F | 新北 | O | 新竹市 | Z | 連江 |
| G | 宜蘭 | P | 雲林 | | |
| H | 桃園 | Q | 嘉義縣 | | |

---

## 3. ArcGIS 門牌定位修正

**修正前**（`maxLocations=1&countryCode=TWN`）：實測搜尋「中山路1號」回傳**青島**（120.314, 36.063），score 90。

**修正後**：
- 參數改為：`maxLocations=5&countryCode=TWN&location={地圖中心 lng,lat}&distance=50000&outFields=Addr_type,...`
- 過濾台灣範圍：緯度 21.5–25.5、經度 119–122.5。範圍外的結果一律丟棄。例如搜尋「北京」回傳北緯 39.9 的結果，會被濾掉。
- **直接定位**必須同時符合下列條件：
  - 最高分 ≥ 95
  - 類型為 PointAddress 或 Subaddress
  - 查詢字串含「號」
  - 沒有其他距離超過 1.5 km、分數也 ≥ 95 的競爭結果
- 其他情況會列出**候選清單**（地址／score／類型），讓使用者自己選。
- 完全沒有台灣結果時，會明確提示。

---

## 4. 改動檔案

| 檔案 | 改動 |
|---|---|
| `index.html` | 現場版介面改版：統一搜尋、底部卡片／左側面板分頁、右側拇指圖層鈕、主題切換、引導。保留 app.js 所需的全部 ID |
| `styles.css` | 全面改寫：Dark／Light 雙主題 CSS 變數、毛玻璃浮層、萊姆綠強調色、響應式排版 |
| `search_addon.js` | 新增以下功能，並加上 `module.exports` 供測試使用：地號偵測與解析、NLSC 串接（含 key／endpoint 設定）、ArcGIS 修正與候選清單、主題、歷史／收藏、分享連結、引導、底圖自動切換 |
| `app.js` | 地圖控制項位置調整；對外公開 `window.appBaseLayers`／`appOverlayLayers`；補上原本被呼叫但未定義的 `exportCustomLayers`／`importCustomLayers`（原本會丟 ReferenceError） |
| `core.js` | 加上 `module.exports` 保護，供 node 測試使用（不影響瀏覽器） |
| `tests/run_tests.js` | 新增自動化測試 |
| `screenshots/*.png` | 手機／桌機 × Dark／Light 驗證截圖 |
| `README.md`、`CHANGELOG.md` | 新增文件 |

---

## 5. 測試結果

**語法檢查**
- `node --check` 全部通過：core.js、app.js、search_addon.js、embed.js、app_backup.js、tests/run_tests.js

**自動化測試**
- 執行方式：`node tests/run_tests.js`（需要網路，會從 CDN 載入 proj4，並實際呼叫 NLSC／ArcGIS）
- 結果：**18/18 PASS**（2026-12-28 本輪重跑；6.1–6.5 為本輪新增，見第 6 節）

| # | 項目 | 結果 |
|---|---|---|
| 1.1 | 地號偵測 | PASS |
| 1.2 | 路段門牌、圖號不會誤判成地號 | PASS |
| 1.3 | 解析：`基隆市仁愛區○○段123-4地號` → C／仁愛區／○○段／01230004；`瑞安段2小段15之2` → 二小段／00150002 | PASS |
| 1.4 | 資訊不完整時，正確提示缺少的欄位 | PASS |
| 2.1 | 輸入地號時，arcgis.com 呼叫次數 = 0 | PASS |
| 2.2 | 實測：`基隆市仁愛區海濱段一小段1地號` → C／C04／段號 0069／00010000 → AUTH_REQUIRED（PERMISSION DENIED） | PASS |
| 2.3 | 實測：`海濱段1地號` → MISSING_SUBSECTION（提示缺小段） | PASS |
| 2.4 | 模擬授權後的 GML／WKT／屬性解析（面積、地目、權利人類別有資料才顯示） | PASS |
| 3.1 | 台灣範圍過濾與候選排序 | PASS |
| 3.2 | 實測：`中山路1號` → 候選全部在台灣，動作為 LIST（列候選），沒有飛到青島 | PASS |
| 3.3 | 實測：`臺北市中正區羅斯福路三段242號` → LOCATE PointAddress 25.0176, 121.5311 | PASS |
| 4.1 | 座標往返轉換：R1998EE79、G8150HD78、A6635FE6977、R1998EE7955，誤差 ≤ 1.5 m | PASS |
| 5.1 | 主題、分享連結、收藏、NLSC 設定 | PASS |

**瀏覽器驗證**（本機靜態伺服器）
- 全程 console 0 錯誤、介面元素沒有重疊。
- `screenshots/desktop_dark_1440x900.png`：桌機深色、衛星圖、門牌定位成功，結果卡片含複製按鈕。
- `screenshots/desktop_light_1440x900.png`：桌機淺色、「中山路1號」列出 5 筆台灣候選（沒有飛到青島）。
- `screenshots/mobile_dark_390x844.png`、`screenshots/mobile_light_390x844.png`：
  - 用分享連結 `?lat=25.017610&lng=121.531060&z=18&q=R1998EE79&label=台電總管理處` 開啟，直接打開底部卡片。
  - 卡片顯示 WGS84 25.017610, 121.531060／TWD97 303598.05, 2767833.13／台電 B6536HA63，並有右側拇指圖層鈕。
- 地號在瀏覽器中實測：
  - 顯示「未送ArcGIS」標記，以及 Key／Proxy 設定按鈕。
  - 沙箱網路擋住 NLSC 連線時，顯示 CORS／連線受阻提示。

**已知限制**
- 在 NLSC 授權核准前，地號只能完成到「解析＋段號驗證」，接著會提示需要授權。
- 地號邊界、面積、地目、權利人類別的顯示邏輯，目前只用模擬回應測過（測試 2.4）。

---

## 6. 2026-12-28 第二輪更新

### 6.1 移除 OSM 開放街圖
OSM 圖磚被 OSM 以 403 擋下，使用者決定直接移除、不修。已移除的位置：
- `app.js` 的 baseLayers
- `index.html` 圖層面板的按鈕
- 舊備份檔 `app_backup.js`

保留的五種底圖：通用電子地圖、衛星混合、純衛星、Google 街道、等高線地形（OpenTopoMap）。

### 6.2 電桿桿號 → TPCToMap 跳轉
**辨識規則**
- 格式：中文線路名（1–8 字）＋數字＋英文字母＋數字／字母組合，例如 `中興48R1`。
- 必須含英文字母。
- 含「號／段／巷／弄／樓／地號」的輸入，或座標、台電圖號格式，一律不判為桿號。
- 自動測試已確認以下輸入**不會**被誤判：`中山路1號`、`深溪路36巷`、`海濱段123-4`、`R1998EE79`、WGS84 座標、TWD97 座標。

**卡片操作**
- 區處下拉選單預設「基隆（Keelung）」，切換後記在 localStorage `nopower_tpc_branch`。
- 主要按鈕：「複製桿號並開啟 TPCToMap 查詢」。
  - 同一次點擊內先複製桿號，再由 `<a target="_blank">` 開新分頁，避免被當成彈窗擋掉。
  - 自動複製失敗時（`navigator.clipboard` → `execCommand` 都失敗），卡片會顯示可選取的桿號，並提示手動複製。

**Branch 參數值**
- 2026-12-28 以 curl 抓取 https://linspace.somee.com/TPCToMap/?Branch=Keelung（HTTP 200），從頁面選單的 `?Branch=` 連結逐一取得，共 23 個：
  - Keelung、Taipei City、Taipei South、Taipei North、Taipei West、Taoyuan、Hsinchu、Yilan
  - Miaoli、Taichung、Nantou、Changhua、Yunlin、Chiayi、Xinying、Tainan
  - Kaohsiung、Fongshan、Pingtung、Hualien、Taitung、Kinmen、Penghu
- 含空格的值會做 URL 編碼，例如 `Taipei%20City`。

本工具**不**直接呼叫該站 API（該站無 CORS），只做跳轉。

### 6.3 免 key 國土測繪圖臺按鈕
- 觸發條件：地號查詢遇到 NLSC 地籍 API 回 PERMISSION DENIED（`AUTH_REQUIRED`）。
- 卡片會出現主要按鈕「🗺️ 在國土測繪圖臺開啟此地號（免 key）」，在新分頁開啟：
  `https://maps.nlsc.gov.tw/goland/{countyCode}/{sectCode}{landNo8}/EMAP_B/DMAPS`
- 範例：基隆市仁愛區海濱段一小段1地號 → `https://maps.nlsc.gov.tw/goland/C/006900010000/EMAP_B/DMAPS`
- 縣市碼、段碼、地號都來自開放 API 實際核驗的結果，不是猜的。
- 格式檢查：縣市碼 1 個字母、段碼 4 碼、地號 8 碼，不符合就不產生按鈕。
- 其他失敗類型（查無地號、CORS 等）不顯示這個按鈕。

### 6.4 地籍圖層缺失查證（基隆市信義區深溪路36巷一帶）

**測試點**：ArcGIS 查「基隆市信義區深溪路36巷」得 25.132725, 121.783532（score 100）。

**測試方式**
- 用 Python＋curl 抓取該點中心與周邊 3×3 圖磚，記錄 HTTP 狀態、位元組數，再用 Pillow 計算不透明像素數。
- 另抓 WMTS GetCapabilities（HTTP 200，185 KB）。

**程式原設定**
- `LAND_OPENDATA`：minZoom 15、maxZoom 20，沒有設 maxNativeZoom。
- `LANDSECT`：minZoom 10、maxZoom 20。
- 沒有圖磚錯誤處理。

**實測結果**（3×3 圖磚：大小／不透明像素）

| 圖層 | z16 | z17 | z18 | z19 | z20 |
|---|---|---|---|---|---|
| LAND_OPENDATA | 9 張皆有內容（574B–8690B；230–37782px） | 9 張皆有內容（884B–6037B） | 8 張有內容，1 張 0 byte | **全部是 0 byte 或 854B 全透明（0px）**；只有 1 張 576B 有少量線 | **全部是 0 byte 或 854B 全透明** |
| LANDSECT（段籍外圍） | 有內容 | 部分有內容 | 大多 1227B 全透明 | 1227B／334B 全透明 | 同 z19 |
| 猜測的完整地籍圖層名 DMAPS／CADASTRAL／LAND | — | HTTP 200，0 byte image/gif（不存在或未公開） | 同左 | — | — |

- 所有請求都是 HTTP 200，沒有 4xx/5xx，也沒有逾時。換句話說，**沒有「圖磚載入失敗」**。

**判斷**
1. **程式設定問題（已修）**：官方 `LAND_OPENDATA` 只提供到 z18。原設定允許放大到 z20 卻沒設 maxNativeZoom，所以放大到 z19–20 時地籍線會**整片消失**。
   - 已改為 `maxNativeZoom: 18`（兩個圖層都改），z19–20 改用 z18 圖磚放大顯示。
   - 另外加了 `tileerror` 自動重試一次，應付暫時性網路錯誤。已實測帶 `?retry=` 參數時圖磚仍正常回傳（HTTP 200，472B）。
2. **官方圖資本身的範圍限制（程式無法修）**：
   - GetCapabilities 中 `LAND_OPENDATA` 的官方標題是「**公有土地地籍圖**」，只畫**公有地**的地籍線。私有地本來就不在這個圖層裡，所以同一街廓會有些地塊有線、有些沒線。
   - 實測 z18 中心圖磚只有 1310 個不透明像素（472B），周邊有一張 0 byte，與「只有部分地塊有資料」的情況一致。
   - 公開 WMTS 中，與地籍相關的圖層只有 `LAND_OPENDATA`、`LANDSECT`、`LANDSECT2`。國土測繪圖臺上的完整地籍圖（DMAPS）不在公開 WMTS 中，猜測的圖層名都回 0 byte。
3. **使用者在國土測繪地籍系統本身看到的缺線**：
   - 官方圖臺的 DMAPS 完整地籍圖層沒有開放給外部程式取用，**無法用 curl 直接驗證該區 DMAPS 圖磚**。
   - 能確認的是：本工具的地籍圖層來源（公有土地地籍圖）在該區有圖磚、沒有載入錯誤。部分地塊沒線，屬於圖層定義（只含公有地）。
   - 如果官方完整地籍圖臺在同一處也缺線，就屬於官方圖資本身的狀況，可能原因有未登記土地、圖籍整理中、資料更新時差等（**這部分是推測，沒有實測證據**），需向國土測繪中心或地政事務所查詢。
   - 建議：要看完整地籍時，改用 6.3 的「在國土測繪圖臺開啟此地號（免 key）」按鈕。

### 6.5 本輪測試
- `node --check` 全部通過：core.js、app.js、search_addon.js、embed.js、app_backup.js、tests/run_tests.js
- `node tests/run_tests.js`：**18/18 PASS**（原本 13 項全部仍通過，另新增 5 項）

| # | 項目 | 結果 |
|---|---|---|
| 6.1 | app.js／index.html 已無 OSM；五種底圖的圖層與按鈕都還在 | PASS |
| 6.2 | 桿號辨識：`中興48R1`、全形 `中興４８Ｒ１`、`中興 48R1` 都能辨識；地址、地號、座標、圖號不會誤判 | PASS |
| 6.3 | 預設 `?Branch=Keelung`；可切換到 `Taipei%20City` 等 23 區處；卡片帶 `data-pole`；`runOmniSearch('中興48R1')` 回傳 POLE，ArcGIS 呼叫 0 次 | PASS |
| 6.4 | 開放 API 實網核驗段碼 0069，地籍 API 模擬 PERMISSION DENIED → 卡片出現免 key 按鈕，連結為 `https://maps.nlsc.gov.tw/goland/C/006900010000/EMAP_B/DMAPS`；查無地號時不出現 | PASS |
| 6.5 | LAND_OPENDATA、LANDSECT 都設 `maxNativeZoom: 18`，並有 tileerror 重試 | PASS |

- 本輪依指示節省額度，**沒有重新截圖**。`screenshots/` 沿用上一輪的檔案，所以截圖中的圖層面板可能還看得到 OSM 按鈕，以程式碼與測試 6.1 為準。

---

## 7. 步行導航與登山步道路線規劃（v2：`fix/navigation-v2` 分支）

配合現場山路步行需求，新增功能開關式的步行導航模組（`navigation.js`），**預設關閉**。未開啟導航時，介面與既有行為完全相同。

### 7.1 第一階：定位導航與可收折面板
- **功能開關**：右側快捷列「🧭 導航」按鈕；開啟後進入規劃預覽模式。
- **可收折底部面板（v2）**：點按標題列或上下拖曳把手即可收合／展開。收合時僅留一行摘要（直線距離＋方位角＋路線距離＋爬升），最大化地圖視野；收合狀態記憶於 `localStorage`（`nopower_nav_collapsed_v1`）。
- **即時定位與跟隨**：呼叫 `navigator.geolocation.watchPosition` 顯示藍點與精確度圈；開始導航後自動置中跟隨，手動拖移地圖會暫停跟隨，點擊「恢復跟隨」即可重新置中。
- **方向箭頭**：移動速度 `> 1 m/s` 時優先使用 GPS course；靜止或慢速時改用 `deviceorientation` 電子羅盤（iOS 13+ 提供「啟用羅盤」按鈕由使用者手勢授權，Android 直接啟用；羅盤不可用時僅顯示藍點，不報錯）。
- **軌跡記錄與折返**：按下「▶ 開始導航」後才開始記錄軌跡（過濾極度漂移點與重複點），顯示累計距離與經過時間；「沿軌跡折返」可將起點設為終點並保留軌跡線；停止導航時詢問保留或清除軌跡（`localStorage` `nopower_nav_tracks_v1`，最多保留最近 **5 條**）。
- **螢幕常亮與底圖建議**：導航中嘗試申請 WakeLock（不支援的瀏覽器靜默略過）；若目前底圖不是「魯地圖」，會顯示可略過的切換建議（記住原底圖，關閉時可選切回，不強制）。
- **中文狀態提示**：定位權限被拒、無法取得訊號、逾時或精確度 `> 50m` 時顯示警告；規劃時若起點採用目前 GPS 位置且精確度 `> 100m`，會阻擋靜默規劃並明確提示等待訊號或手動設定起點。

### 7.2 第二階：登山式起訖點流程與步道路線規劃（v2）
- **起訖點自由設定與互換**：起點與終點皆可從地圖點選、長按、搜尋結果卡片、收藏點或右鍵選單設定；起點預設為目前 GPS 位置，支援一鍵「⇅」起訖點互換。
- **兩階段流程（在家先規劃）**：設定起訖點 → 點「🥾 規劃路線」預覽完整路線（距離、預估時間、爬升高度與未規劃連接段）→ 點「▶ 開始導航」才進入跟隨／軌跡記錄／偏離提醒模式。
- **雙引擎選擇（登山模式預設開啟）**：
  - **登山模式（預設 `brouter`）**：使用 **BRouter 公開 API (`hiking-mountain` profile)**，免金鑰且支援 CORS `*`，偏好 OSM 登山步道／小徑（`highway=path|footway|steps|track`）並回傳爬升高度。亦預留 **OpenRouteService (`foot-hiking`)** 選項（金鑰僅從 `localStorage` `nopower_ors_api_key` 讀取，絕不寫死）。
  - **一般步行模式**：保留 **OSRM foot profile**（`https://router.project-osrm.org/route/v1/foot/...`），以藍色實線與登山模式橘色實線區隔；若公開 OSRM 回傳車速級耗時（平均速度 `> 2.2 m/s`），自動改以 4 km/h 估算。
- **未規劃最後一段連接（虛線提示）**：若路線起點或終點與使用者設定座標差距 `>= 15 公尺`，地圖以橘黃色虛線連接，面板明確標示「⚠️ 最後約 X 公尺無規劃路線，需自行判斷」（起點端同理），絕不假裝路線已完整接通。
- **基隆山區實測對照（深溪路36巷 `25.1327, 121.7835` → 紅淡山山頂 `25.1202, 121.7568`）**：
  - **BRouter (`hiking-mountain`)**：距離 **4.78 公里**、爬升 **+119 m**、步道/階梯/小徑佔 **9/15** 段、終點差距僅 **24.9 m**。
  - **OSRM (`foot`)**：距離 **3.91 公里**、無爬升資訊、終點差距達 **129.5 m**（面板自動提示「最後約 130 公尺無規劃路線，需自行判斷」）。
- **失敗降級與偏離提醒**：規劃失敗（無路、逾時、服務無回應）時明確提示並保留直線導航；導航中定位離路線 `> 40 公尺` 且持續 `>= 10 秒` 時，顯示偏離警告與「重新規劃」按鈕（**僅在使用者點擊時呼叫 API，不自動輪詢**）。

### 7.3 已知限制
1. **螢幕關閉時定位停止**：網頁版受瀏覽器與作業系統電源管理限制，手動鎖屏或切換至背景後，Geolocation 定位與軌跡記錄會暫停或中斷（WakeLock 僅能防止閒置自動熄屏，無法阻止手動關屏）。
2. **山區 GPS 漂移**：山谷、密林樹蔭或高壓塔附近訊號易受遮蔽，誤差可能超過 50 公尺，方位與軌跡僅供參考，請配合魯地圖等高線與現場路標判斷。
3. **OSM 步道完整度與公開 API 限制**：BRouter 與 OSRM 皆依賴 OpenStreetMap 圖資完整度與公開伺服器可用性；部分偏僻山徑或保線路可能無資料而無法規劃（此時會顯示虛線未規劃段或保留直線導航）。公開伺服器僅供合理之手動單次呼叫，請勿高頻重試。


