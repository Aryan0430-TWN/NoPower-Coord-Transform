# CHANGELOG

## 2026-12-29（`fix/navigation-v2` 分支）— 導航面板可收折、登山式起訖點流程、BRouter 登山步道引擎與連接段提示

### 修正與新增
- **問題 1（面板可收折）**：點按標題列或上下拖曳把手即可收合／展開導航面板；收合時僅留一行摘要（直線距離＋方位角＋路線距離＋爬升），最大化地圖視野，並記憶於 `localStorage`（`nopower_nav_collapsed_v1`）。
- **問題 2（登山軟體式起訖點流程）**：
  - 起點與終點皆支援從地圖點選、長按、搜尋結果卡片、收藏點與右鍵選單設定，新增一鍵 `⇅` 起訖點互換按鈕。
  - 拆分「規劃預覽」與「開始導航」兩階段：未開始導航也能在家先規劃路線並預覽爬升與未規劃段，按「▶ 開始導航」才進入跟隨、軌跡記錄與偏離提醒。
  - 規劃時若起點採用 GPS 且精確度 `> 100m`，明確提示並阻擋靜默規劃，避免使用粗定位。
- **問題 3（登山步道與最後一段連接）**：
  - 新增「登山模式」開關（預設開），預設採用 **BRouter 公開 API (`hiking-mountain`)**（免金鑰、CORS `*`），偏好 OSM 步道/小徑並顯示爬升高度；保留 OSRM `foot` 作為一般步行模式，另預留 OpenRouteService `foot-hiking` 金鑰設定欄（絕不寫死金鑰）。
  - 起／終點若距路線端點 `>= 15 公尺`，地圖自動補畫橘黃色虛線連接段，面板明確提示「最後約 X 公尺無規劃路線，需自行判斷」（起點端同理）。
- **測試與截圖**：
  - `tests/test_navigation.js` 擴充至 **14/14 PASS**；既有 `tests/test_pole_classification.js` **45/45 PASS**、`tests/run_tests.js` **19/19 PASS**。
  - Playwright 實測深溪路36巷 → 紅淡山山頂：BRouter `hiking-mountain` 4.78 公里 / 爬升 +119m / 步道 9/15 段 / 終點差距 24.9m；對照組 OSRM `foot` 3.91 公里 / 終點差距 129.5m（虛線與警告皆正確顯示）。
  - 補拍 `screenshots/nav_v2_*.png`（手機收合/展開/OSRM 對照、桌機展開）。

### 未執行（依規格刻意不做）
- 未合併回 `main`、未修改 GitHub Pages 設定或 repo 可見性、未授權 Google Cloud、未付費；`stable-2026-12-29` 仍保留指向 `da57412`。

## 2026-12-29（`feature/navigation` 分支）— 步行導航（第一階）與 OSRM 步道路線規劃（第二階）

### 新增
- **Git 保護**：於 `main` 最新 commit（`da57412`）建立並推送標籤 `stable-2026-12-29`，所有開發均在分支 `feature/navigation` 進行，**未合併回 `main`**。
- **導航模組 `navigation.js`（預設關閉功能開關）**：
  - 第一階定位導航：`watchPosition` 即時藍點與精確度圈、地圖跟隨與手動拖移暫停/恢復、速度 `> 1 m/s` 用 GPS course 否則用 `deviceorientation` 羅盤（支援 iOS 手勢授權、Android 直接用、不可用不報錯）、搜尋/收藏/點選/長按/右鍵設定目標、目標直線/距離/方位角/預估步行時間、軌跡記錄與「沿軌跡折返」、停止時詢問保留或清除（`localStorage` `nopower_nav_tracks_v1`，最多 5 條）、WakeLock 螢幕常亮、不強制切換魯地圖建議與結束切回、權限被拒與精確度 `> 50m` 中文提示。
  - 第二階步道路線規劃：以 OSRM foot profile 規劃（僅使用者主動點擊時呼叫，不輪詢），橘色實線顯示路線距離與時間（若公開伺服器回傳車速級耗時則自動以 4 km/h 估算）；預留 `ROUTE_PROVIDERS`（含 OpenRouteService 骨架，`nopower_ors_api_key` 不寫死金鑰）；規劃失敗保留直線導航；偏離路線 `> 40m` 持續 `>= 10s` 顯示偏離警告與「重新規劃」按鈕。
- **介面整合**：
  - `index.html`、`styles.css`：新增右側「🧭 導航」開關鈕與毛玻璃底部導航面板（大字距離、戴手套大按鈕 `min-height: 44px`、延續雙主題與萊姆綠強調色）。
  - `app.js`：右鍵選單於導航開啟時加入「設為步行導航目標」。
  - `search_addon.js`：Hero 結果卡片與收藏清單加入導航開啟時才顯示的設目標按鈕，並公開 `window.setActiveBaseLayer`。
- **測試與截圖**：
  - 新增 `tests/test_navigation.js`（9 項純函數與路由/偏離/軌跡保留上限測試）。
  - 既有 `tests/run_tests.js`（19/19）與 `tests/test_pole_classification.js`（45/45）全數通過。
  - 以 Playwright 模擬定位實測基隆車站 → 海洋廣場（含真實 OSRM API、軌跡累計、偏離警告觸發與折返），並補拍 `screenshots/nav_*.png`（390×844 與 1440×900 關閉/開啟/偏離對照）。

### 已知限制
- 螢幕關閉或切背景時定位與軌跡記錄會停止。
- 山區樹蔭下 GPS 容易漂移。
- 步道路線規劃依賴 OSM 步道完整度與 OSRM 公開伺服器。

### 未執行（依規格刻意不做）
- 未合併回 `main`、未修改 GitHub Pages 設定、未授權 Google Cloud、未付費；線上版維持原樣。

## 2026-12-28（第二輪）— 移除 OSM、桿號跳轉、免 key 圖臺按鈕、地籍圖層修正

### 移除
- OSM 開放街圖底圖（圖磚回 403，使用者決定移除）。已從 `app.js`、`index.html`、`app_backup.js` 刪除。保留：通用電子地圖、衛星混合、純衛星、Google 街道、等高線地形。

### 新增
- **電桿桿號辨識**（如 `中興48R1`）：
  - 顯示桿號卡片，可選區處（預設 Keelung，Branch 值取自 TPCToMap 頁面選單，共 23 個），存在 localStorage `nopower_tpc_branch`。
  - 按鈕「複製桿號並開啟 TPCToMap 查詢」：先複製桿號，複製失敗會顯示手動複製提示，再開新分頁。
  - 不呼叫該站 API。
- **免 key 國土測繪圖臺按鈕**：NLSC 地籍 API 回 PERMISSION DENIED 時，顯示「在國土測繪圖臺開啟此地號（免 key）」，連結為 `https://maps.nlsc.gov.tw/goland/{countyCode}/{sectCode}{landNo8}/EMAP_B/DMAPS`。
- 搜尋框提示文字加入「桿號」。

### 修正
- 地籍圖（LAND_OPENDATA）、段籍圖（LANDSECT）加上 `maxNativeZoom: 18`。實測官方 z19–20 圖磚為 0 byte 或全透明，原設定放大後地籍線會整片消失。
- 地籍／段籍圖磚 `tileerror` 自動重試一次。
- `search_addon.js` 檔尾有一段重複的 `module.exports` 殘段，已清除，並匯出新函式供測試使用。

### 查證
- 基隆市信義區深溪路36巷的圖磚實測：全部 HTTP 200，沒有載入失敗。
- `LAND_OPENDATA` 官方標題為「公有土地地籍圖」，不含私有地，這是部分地塊沒有地籍線的主因。
- 官方完整 DMAPS 圖層未公開，無法實測。詳見 README 第 6.4 節。

### 測試
- `node tests/run_tests.js` 18/18 PASS（新增 6.1–6.5）；`node --check` 全部通過。
- 未重新截圖，沿用上一輪截圖。
- 未部署 Google Cloud、未付費、未 push、未建立 PR。

## 2026-12-28 — 地號定位、門牌修正、現場版介面改版

### 新增
- **地號偵測**：輸入含「段」＋「地號」或地號格式（如 `123-4`、`123之4`、含空格）時，走地號定位，**絕不送 ArcGIS**。
  - 一行輸入自動拆成縣市／區／段名／小段／地號 8 碼。
  - 資訊不完整時明確提示缺哪一項。
- **NLSC 串接**：
  - 先用開放 API（ListCounty／ListTown／ListLandSection）驗證段號，再平行呼叫：
    - CadasMapPosition
    - CadasMapQuery
    - CadasAttrQuery
    - CadasLandInfo
    - GetLandPositionLongitudeLatitude
  - 有 polygon 時框出土地邊界：萊姆綠線＋深色 halo，衛星圖上也醒目。
  - 面積、地目、權利人類別有資料才顯示。
  - 需授權（PERMISSION DENIED）、查不到、CORS 或網路受阻，各有專屬提示。
  - `search_addon.js` 頂部有 `NLSC_API_KEY`（預設空字串），UI 也可設定 Key 與 Proxy Endpoint，存在 localStorage。
- **現場版介面（手機優先）**：
  - 全螢幕地圖、統一搜尋（地號／門牌／台電圖號／座標）
  - 底部結果卡片，可一鍵複製 WGS84／TWD97／台電圖號
  - 右側拇指圖層鈕：地籍圖、衛星圖、通用電子地圖
  - 查詢歷史與收藏
  - 首次開啟引導（關閉後記住）
  - 分享連結 `?lat=&lng=&z=&q=&label=`，並有複製分享連結按鈕
  - 桌機版為左側面板分頁，座標轉換收在其中一個分頁
- **Dark／Light 主題**：預設跟隨系統，切換後記住。毛玻璃浮層、單一萊姆綠強調色，警示色只用在需要注意的狀態。
- NLSC 電子地圖圖磚載入失敗時，自動切換街道底圖。
- `tests/run_tests.js` 自動化測試（13 項）；`screenshots/` 4 張驗證截圖。

### 修正
- **ArcGIS 門牌**：
  - `maxLocations` 從 1 改為 5。
  - 加上 `location`（地圖中心）與 `distance=50000`，並取回 `Addr_type`。
  - 過濾台灣範圍外的結果（緯度 21.5–25.5、經度 119–122.5）。
  - 高吻合門牌才直接定位，其餘列候選清單。修正「中山路1號」飛到青島的問題。
- **app.js**：補上原本被呼叫但未定義的 `exportCustomLayers`／`importCustomLayers`，原本會發生 ReferenceError。

### 檔案
- 修改：`index.html`、`styles.css`、`search_addon.js`、`app.js`、`core.js`（加 `module.exports` 保護）
- 新增：`README.md`、`CHANGELOG.md`、`tests/run_tests.js`、`screenshots/*.png`

### 未執行（依需求刻意不做）
- 未部署 Google Cloud、未付費、未 push GitHub、未建立 PR。
