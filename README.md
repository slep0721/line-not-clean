# LINE 餐廳訂位系統（12/4 資料結構延伸版）

顧客透過 LINE 提供姓名、電話、日期、時間與人數。系統採用 **Gemini 多模型備援（`gemini-3.8-flash` → `gemini-3.6-flash` → `gemini-3.5-flash-lite`）＋規則式引擎兜底** 的混合架構，並明確使用 **佇列（Queue）**、**最小堆積（Min-Heap）** 與 **雜湊表（Hash Table）** 實作候補名單、用餐提醒、快速查詢與重複訂位防呆（加上候補 10 分鐘保留時限），同時將狀態持久化至 SQLite，伺服器重啟時自動從資料庫重建記憶體資料結構。

## 店家規則

- 全年無休；營業時間分為 **中午時段 11:30–14:30** 與 **晚上時段 17:00–20:00**。
- 每筆訂位保留桌位 **90 分鐘**，因此最晚入座時間為中午 **13:00** 與晚上 **18:30**。
- 店內有 6 張 4 人桌及 6 張 2 人桌（1–2 人配 2 人桌、3–4 人配 4 人桌、5 人以上支援拆桌，最多 36 位）。
- 訂位編號格式為 `R0001`、`R0002`……；候補編號格式為 `W0001`、`W0002`……。

## 資料結構設計與重啟重建（`src/structures.mjs` + `src/database.mjs`）

1. **① 候補名單：`FifoQueue`（頭指標環狀佇列）**
   - 依 `(日期 | 時段 | 桌型容量 2或4)` 各自維護獨立的 FIFO 佇列；入隊與出隊皆為均攤 $O(1)$。
   - 空出桌位時取出隊首並進入 **10 分鐘保留確認（加分功能）**；確認後成立訂位並加入提醒堆積，放棄或逾時則通知下一位，佇列清空後才釋出桌位。
   - **重啟重建**：從 `waitlist` 表讀取所有紀錄，依建立順序（`id`）將狀態為 `waiting` 的項目重新 `enqueue` 至對應佇列，`offered` 項目重新排入保留逾時堆積。
2. **② 用餐提醒：`MinHeap`（二元最小堆積）**
   - 訂位成立時將 `提醒時間 = 用餐時間前 60 分鐘` 推入最小堆積（$O(\log N)$）。
   - 支援 **模擬時間**（LINE 指令 `設定時間 2026-12-24 11:00` 或後台按鈕控制）與真實時鐘定期檢查堆頂；已取消訂位採用 **惰性刪除（Lazy Deletion）**，於取出堆頂時透過雜湊表 $O(1)$ 檢查狀態並略過，不觸發提醒。
   - **重啟重建**：讀取 `reservations` 表中所有 `status = 'reserved'` 且尚未發送提醒（`reminded_at IS NULL`）的訂位，重新計算觸發時間並推入 `MinHeap`。
3. **③④ 訂位查詢與重複確認：`HashTable`（分離鏈結法雜湊表，具自動擴容）**
   - 維護 `bookingByCode`（`R0001 -> 訂位`）、`waitlistByCode`（`W0001 -> 候補`）與 `bookingsByPhone` / `waitlistByPhone`（`標準化電話 -> 多筆紀錄陣列`），平均時間複雜度 $O(1)$。
   - 輸入 `查詢 R0012`、`查詢 W0002` 或 `查詢 0900-000-001` 可直接查到結果；訂位時透過電話雜湊表檢查同日重疊（開始時間相差 $< 90$ 分鐘）之訂位或候補，確認前**不佔用桌位**。
   - **重啟重建**：讀取 `reservations` 與 `waitlist` 全部資料列，重新插入四張記憶體雜湊表完成 $O(1)$ 索引重建。

## 設定與啟動

需求：Node.js 22.13 以上版本。此專案使用 Node.js 內建 SQLite 與 `fetch`，無需安裝 npm 套件。

1. 在 [LINE 官方帳號管理頁](https://tw.linebiz.com/login/) 建立官方帳號並啟用 Messaging API。
2. 在 `.env` 填入 `LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`、`GEMINI_API_KEY`（選填，預設使用 `gemini-3.8-flash` → `gemini-3.6-flash` → `gemini-3.5-flash-lite`）與至少 20 字元的 `ADMIN_PASSWORD`。
3. 啟動本機伺服器：

   ```powershell
   node .\line-meeting-assistant\src\server.mjs
   ```

4. 另開 PowerShell 啟動 Cloudflare Quick Tunnel：

   ```powershell
   & "C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --url http://localhost:3000
   ```

5. 將輸出網址加上 `/webhook` 貼回 LINE Developers Console 的 **Webhook URL**，按 **Update** → **Verify**，並啟用 **Use webhook**。

## 指令與業主後台操作

- **LINE／模擬器指令**：
  - 訂位：`測試01，電話 0900-000-001，我要訂 12/24 18:00，2人`
  - 查詢：`查詢 R0001`、`查詢 W0002`、`查詢 0900-000-001`
  - 取消：`取消 R0001`、`取消 W0002`
  - 保留回覆：`確認`／`放棄`（或 `確認 W0001`／`放棄 W0001`）
  - 模擬時間：`設定時間 2026-12-24 11:00`、`恢復真實時間`
- **業主後台（`http://localhost:3000/admin`）**：
  - 頂部提供 **模擬時間控制面板**、**清空全部測試資料**、**即時訂位狀況總覽** 與 **資料結構即時狀態**。
  - 中段提供 **中午／晚上時段切換** 與 **四色桌位平面圖**（可訂／待入座／保留中／用餐中，清楚顯示 `2 人桌 X/6`、`4 人桌 Y/6` 與「保留給誰」）。
  - 下段包含 **候補名單佇列**、**通知紀錄**（Min-Heap 提醒與候補推播）、**快速補單表單**（支援一鍵帶入 `P01`～`P09`）、**Hash Table 查詢框** 與 **當日訂位列表**。
- **對話測試模擬器**：`http://localhost:3000/test`。
- **GitHub Pages（`github.io`）**：提供 `index.html`、`admin.html`、`test-chat.html` 與 `browser-store.js`，支援瀏覽器獨立模式或於「連線設定」連回真實後端。
