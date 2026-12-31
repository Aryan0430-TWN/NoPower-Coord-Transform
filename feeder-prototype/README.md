# NoPower 饋線簡圖原型 (`feeder-prototype/`)

> 本目錄為獨立原型頁面，**不修改主線 `main` 既有檔案**，也不包含任何真實台電簡圖、真實變電所清單或地理截圖。所有內建示範資料皆為依公開結構建立的假資料 (`isSyntheticDemo: true`)。

## 主要功能

1. **簡圖檢視器 (`簡圖檢視`)**：手機優先 Pointer Events 雙指縮放 / 拖曳平移 / 滾輪縮放；支援 SVG 示範圖與本機 Visio PDF（透過 PDF.js canvas 或離線純 JS PDF 抽取 fallback）。
2. **自動熱區與定位整合**：由 PDF 文字位置自動聚類設備熱區（圖號、開關編號、容量/規格、地址、`★`）。點開資訊卡可直接：
   - **在地圖定位**：透過 `../index.html?q=<圖號>&lat=...&lng=...&label=...` 串接 NoPower 主地圖。
   - **TPCToMap 查詢**：複製圖號並開啟 `https://linspace.somee.com/TPCToMap/?Branch=<區處>`（同步 `localStorage.nopower_tpc_branch`）。
3. **實驗性拓樸判讀與人工校正 (`拓樸校正`)**：從向量路徑偵測設備連線與地下高壓線特徵（虛線/點劃線、電纜線色、文字提示、平行密集走線、無接點交叉防護），並將所有地下線硬性標記為 `low` 信心 / `needs_review` 待校正，提供人工確認/刪除/新增與匯出 JSON。
4. **開關狀態模擬 (`開關模擬`)**：切換開關開/關（含常開聯絡開關 `CZ56` 轉供與並聯警示），即時於簡圖與地理對位折線同步變色。目前無用戶數資料時顯示受影響設備數，並預留 `customerStats` 欄位供日後計算停電影響戶數。
5. **圖號格線地理對位 (`地理對位`)**：內建離線 TWD67 TM2 ↔ TWD97 TM2 ↔ WGS84 轉換，顯示台電 800m×500m 圖號格線（如 `B8046`–`B8447`）、黃框饋線範圍與紫色實際/地下線 `geoPath` 折線；並支援匯入本機私人截圖以 2 點或 ≥3 點格線角點進行仿射校正（含 RMSE 公尺誤差）與折線描繪。
6. **私人載入設計 (`🔒 私人載入`)**：支援本機多檔匯入（PDF/JSON/SVG 自動依 `diagram.fileRef` 配對）及帶權杖的私人 URL（權杖僅存記憶體，絕不寫入 `localStorage`）。

## 檔案結構

- `index.html` / `styles.css` / `js/app.js`：獨立原型 UI
- `schema/feeder.schema.json`：JSON Schema Draft 2020-12 (`v1.1.0`)
- `js/feeder-schema.js`：變電所階層與饋線命名解析、驗證、正規化、批次匯出
- `js/grid-georef.js`：台電圖號解析、圖幅邊界、截圖仿射校正與設備地理對位
- `js/pdf-extractor.js`：Visio PDF 文字/向量抽取（含 UTF-16BE 中文解碼）與熱區聚類
- `js/topology-analyzer.js`：實驗性向量拓樸判讀器
- `js/outage-simulator.js`：BFS 停電模擬與用戶數預留聚合
- `js/private-loader.js`：私人載入抽象層與 NoPower/TPCToMap 連結產生器
- `js/viewer-panzoom.js`：雙指縮放/平移控制器
- `data/demo-cf54-synthetic.json` / `demo-cf54-synthetic.svg`：CF54 示範假資料
- `tools/extract_pdf_cli.mjs`：本機離線批次 PDF 抽取與測試 PDF 建置工具

## 離線批次抽取（私人 PDF）

```bash
node feeder-prototype/tools/extract_pdf_cli.mjs path/to/private-feeder.pdf output.private.json
```

> `feeder-prototype/.gitignore` 已忽略 `private/`、`local-feeders/`、`*.private.json`、`*.real.pdf`、`*substation*.private.*` 與 `*.screenshot.*`，避免誤將真實資料 commit 進公開 repo。

## 公開切換方式

未來資料去敏後若要公開，只需在 `js/private-loader.js` 設定 `FEEDER_ACCESS_CONFIG.publicManifestUrl` 並搬移資料檔即可，不需修改 UI 邏輯。
