# NoPower 公司圖資 PDF 疊圖＋繪圖原型 (`map-overlay-draw/`)

獨立原型頁面（分支 `feat/map-overlay-draw`），將 DGN 列印 A1 純向量圖資 PDF（如 `B5989`，無文字層）轉為半透明可調圖層疊加於 NoPower 台灣地圖上，並提供 GeoJSON 繪圖、測距、測面積與人工控制點仿射校正。

> 本目錄已透過 `.gitignore` 排除 `private/`、`local-maps/`、`*.private.json`、`*.private.geojson`、`*.real.*`，**嚴禁將真實公司圖資 PDF commit 進公開 repo**。

## 主要功能

1. **DGN PDF 自動偵測 8×5 百米格線並對位**：透過 PDF.js 解析向量長直線，自動找出台電圖幅 8×5 格線內框（排除邊界與下方圖例欄），再依圖號四角（如 `B5989` 800m×500m）做 Web Mercator 2D 仿射貼合。
2. **圖層控制**：顯示/隱藏開關、透明度滑桿（0–100%）、白底去背透明、深色衛星圖反白線條、裁切 8×5 內框、紅色圖號格線疊加。
3. **人工控制點校正（≥3 點仿射）**：若自動對位有偏移，點 `🎯 人工控制點校正` → 在 PDF 預覽點選特徵點 → 再點地圖對應位置（≥3 點），即時顯示每點殘差與總 **RMSE（公尺）**。
4. **繪圖與量測（GeoJSON）**：支援點、線（自動算距離）、面（自動算面積 m² 與坪）、文字標註、拖曳頂點編輯與刪除；可本機匯入/匯出 RFC 7946 GeoJSON，並預留帶記憶體權杖的私人 URL 載入介面。
5. **手機優先**：全幅 Leaflet 地圖原生雙指縮放，底部大按鈕繪圖工具列與可收合控制卡。

## 本機開啟方式

```bash
# 在 repo 根目錄啟動本地伺服器
python3 -m http.server 8765 --bind 127.0.0.1

# 方式 1：手動從頁面右上「🔒 私人載入」匯入本機 PDF / GeoJSON
# http://localhost:8765/map-overlay-draw/index.html

# 方式 2：若已將 PDF 與設定檔放入 map-overlay-draw/private/
# http://localhost:8765/map-overlay-draw/index.html?private=private/b5989-overlay.private.json
```
