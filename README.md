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

## 資料結構分析（作業第六章）

本專案的資料結構實作位於 `src/structures.mjs`，並由 `src/database.mjs` 管理索引建立、事件排程與重開機重建；所有核心運算皆由記憶體資料結構完成，SQLite 僅負責持久化儲存，不使用 SQL `ORDER BY` 取代資料結構本身。

### 一、候補名單（功能 ①）— 佇列（`FifoQueue`）

1. **採用的結構與儲存內容**
   - 在 `src/structures.mjs`（第 8–68 行）實作頭指標位移的先進先出佇列 `FifoQueue`，並於 `src/database.mjs`（第 237、476–488 行）以 `waitlistQueues`（`Map<queueKey, FifoQueue>`）管理。
   - 依 `queueKey = "${date}|${time}|${tableCapacity}"` 區分每個日期、時段下的「2 人桌候補佇列（`tableCapacity = 2`）」與「4 人桌候補佇列（`tableCapacity = 4`）」。
   - 佇列內存放候補編號（如 `W0001`），並透過雜湊表 `waitlistByCode`（第 234 行）對應完整候補物件，內含 `id`、`code`、`date`、`time`、`tableCapacity`、`guestCount`、`guestName`、`phone`、`lineUserId`、`status`、`holdTableId`、`holdExpiresAtMs`、`createdAt`。
2. **選用原因與替代方案比較**
   - 候補名單嚴格遵守先進先出（FIFO）原則。若直接使用一般陣列的 `Array.shift()` 取出隊首，每次出隊都需要把後方元素往前搬移，時間複雜度為 $O(n)$；若改用每次入隊／查詢都重新依建立時間排序的陣列，則為 $O(n \log n)$；若只靠 SQL `ORDER BY created_at LIMIT 1`，則每次查詢與遞補都須存取磁碟與掃描索引，也不符合資料結構實作規定。
   - 採用「陣列＋頭指標 `#head`」的 `FifoQueue`：出隊僅遞增 `#head`（並在未使用空間超過門檻 `#head > 32 && #head * 2 >= items.length` 時做一次壓縮），取得均攤 $O(1)$ 的出隊效率。
3. **主要操作的時間複雜度**（設該時段單條佇列長度為 $n$）
   - 登記候補 `enqueue`（`joinWaitlist`，`src/database.mjs` 第 852–902 行）：均攤 $O(1)$
   - 取出隊首遞補 `dequeue` / `peek`（`offerFreedTableToWaitlist`，第 931–979 行）：均攤 $O(1)$／$O(1)$
   - 查詢候補順位 `indexOf`（`getWaitlistPosition`，第 730–736 行）：$O(n)$
   - 取消排隊中的候補 `removeWhere`（`cancelByCode`，第 1085–1111 行）：$O(n)$
4. **程式碼位置**
   - 佇列類別：`src/structures.mjs` 第 8–68 行（`FifoQueue`：`enqueue`、`dequeue`、`peek`、`indexOf`、`removeWhere`）
   - 佇列管理與業務邏輯：`src/database.mjs` 第 237 行（`waitlistQueues`）、第 480–488 行（`getOrCreateQueue`）、第 730–736 行（`getWaitlistPosition`）、第 852–902 行（`joinWaitlist`）、第 931–979 行（`offerFreedTableToWaitlist`）、第 1085–1111 行（`cancelByCode`）
5. **遇到的問題與對策（含取消與重啟重建）**
   - **客滿判定與 2 人桌／4 人桌分流問題**：原本配桌邏輯在 2 人桌滿桌時會自動改配 4 人桌，導致 2 人訂位無法觸發 2 人桌候補。修正 `enumeratePlans`（`src/database.mjs` 第 611–638 行）為 1–2 位嚴格配 2 人桌、3–4 位嚴格配 4 人桌，才能正確在 `6/6` 滿桌時啟動對應桌型的候補佇列。
   - **已取消／插隊取消處理**：主動取消排隊中的候補時，呼叫 `queue.removeWhere((code) => code === waiter.code)` 自佇列移除並將資料庫狀態更新為 `cancelled`；若發生極端狀態不一致，取出隊首時也會檢查 `waiter.status === "waiting"`，否則跳過。
   - **重啟重建方式**：伺服器啟動時呼叫 `rebuildDataStructures()`（`src/database.mjs` 第 560–585 行），從 SQLite `waitlist` 表讀出所有資料列（第 190–194 行，不使用 SQL `ORDER BY`），在 JavaScript 中依遞增主鍵 `id` 排序後逐筆呼叫 `indexWaitlist()`，將 `status === "waiting"` 的紀錄依序 `enqueue` 回對應時段的 `FifoQueue`，確保重開機後候補順位完全不變。

---

### 二、用餐提醒（功能 ②）— 最小堆積（`MinHeap`）

1. **採用的結構與儲存內容**
   - 在 `src/structures.mjs`（第 70–144 行）實作陣列式二元最小堆積 `MinHeap`，並於 `src/database.mjs`（第 238 行）建立 `reminderHeap`。
   - 比較函式為 `(a, b) => a.triggerAtMs - b.triggerAtMs || a.seq - b.seq`（最早到期的排在堆頂，同時間則依序號決定順序）。
   - 每個堆積節點存放：`reservationCode`（訂位編號，如 `R0001`）、`triggerAtMs`（用餐時間前 60 分鐘之毫秒時間戳記）、`triggerTimeLabel`（格式化時間字串，供後台監控顯示）、`seq`（單調遞增序號）。
2. **選用原因與替代方案比較**
   - 若採「每分鐘掃描全部訂位陣列」或「每次設定時間都查詢資料庫並以 SQL `ORDER BY` 排序」，每次檢查都要花費 $O(N)$ 或觸發大量磁碟 I/O，當訂位累積多日後效能會線性下降。
   - 若使用已排序陣列，每次插入新訂位必須移動元素（$O(N)$）。
   - 採用 `MinHeap` 後，最快到期的提醒永遠位於堆頂（索引 `0`），檢查是否有到期提醒只需 $O(1)$ 的 `peek()`，新訂位插入與到期取出皆為 $O(\log N)$。
3. **主要操作的時間複雜度**（設堆積內節點數為 $N$）
   - 訂位成立加入提醒 `push`（`scheduleReminderFor`，`src/database.mjs` 第 516–528 行）：$O(\log N)$
   - 檢查最近一筆是否到期 `peek`（`processDueEvents`，第 1231 行）：$O(1)$
   - 取出並發送到期提醒 `pop`（`processDueEvents`，第 1232 行）：$O(\log N)$
   - 訂位取消作廢提醒（採惰性刪除）：取消當下 $O(1)$ 更新雜湊表狀態，後續略過該過期節點之均攤代價為單次 $O(\log N)$
4. **程式碼位置**
   - 最小堆積類別：`src/structures.mjs` 第 70–144 行（`MinHeap`：`peek`、`push`、`pop`、`#siftUp`、`#siftDown`）
   - 排程與觸發邏輯：`src/database.mjs` 第 238 行（`reminderHeap`）、第 516–528 行（`scheduleReminderFor`）、第 1210–1255 行（`processDueEvents`）、第 325–355 行（模擬時間 `getCurrentClock` / `setSimulatedClock` / `advanceSimulatedClock`）
   - 通知分派（LINE Push＋網頁紀錄）：`src/notifications.mjs` 第 10–35 行（`dispatchNotifications`）、`src/server.mjs` 第 137–156 行（定時檢查器）
5. **遇到的問題與對策（含取消與重啟重建）**
   - **已取消訂位的提醒如何避免發送（惰性刪除 Lazy Deletion）**：直接從二元堆積中間搜尋並刪除特定節點需要 $O(N)$ 掃描與重整堆積，因此在 `cancelByCode`／`updateReservationStatus` 取消訂位時**不直接操作堆積**，而是將該筆訂位在 SQLite 與雜湊表 `bookingByCode` 中的 `status` 改為 `"cancelled"`。當 `processDueEvents()`（第 1231–1235 行）從堆積頂端 `pop()` 取出節點時，先透過 `bookingByCode.get(node.reservationCode)` 以 $O(1)$ 檢查 `!reservation || reservation.status !== "reserved" || reservation.remindedAt`，符合條件即直接略過不推播。此外，仍在佇列中等待遞補的候補（`W0002`）尚未呼叫 `createReservation`，因此不會進入 `reminderHeap`，確保候補者不會誤收用餐提醒。
   - **模擬時間與測試保護**：實作 `app_state` 持久化模擬時鐘，設定或推進時間（LINE 指令 `設定時間 2026-12-24 11:00` 或後台按鈕）後立刻執行 `processDueEvents()`；所有提醒先寫入 `notifications` 表顯示於網頁「通知紀錄」，僅當訂位具備真實 LINE User ID 且未關閉推播時才呼叫 `LINE Push API`，避免測試耗盡月配額。
   - **重啟重建方式**：伺服器啟動呼叫 `rebuildDataStructures()`（第 560–585 行），清空 `reminderHeap` 後讀出 SQLite `reservations` 所有資料列，透過 `scheduleReminderFor()`（第 516–528 行）篩選出所有 `status === "reserved"` 且 `remindedAt` 為空的訂位，重新計算「用餐前 60 分鐘」時間戳記並逐筆 `push` 回 `reminderHeap`。

---

### 三、訂位查詢與重複確認（功能 ③、④）— 雜湊表（`HashTable`）

1. **採用的結構與儲存內容**
   - 在 `src/structures.mjs`（第 146–246 行）實作**分離鏈結法（Separate Chaining）**雜湊表 `HashTable`（採用 FNV-1a 字串雜湊函式 `#hash`，並於負載因子 $> 0.75$ 時自動擴容 `#resize`）。
   - 在 `src/database.mjs`（第 231–236 行）共維護六組雜湊索引：
     - `bookingByCode`：Key 為標準化訂位編號（如 `"R0001"`），Value 為完整訂位物件。
     - `waitlistByCode`：Key 為標準化候補編號（如 `"W0001"`），Value 為完整候補物件。
     - `bookingsByPhone`／`waitlistByPhone`：Key 為標準化電話（純數字，如 `"0900000001"`），Value 為該電話底下的訂位／候補物件陣列。
     - `bookingsByName`／`waitlistByName`：Key 為大寫顧客姓名／代號（如 `"P03"`、`"測試03"`），Value 為對應紀錄陣列。
2. **選用原因與替代方案比較**
   - 若將所有訂位放在一般陣列並以線性搜尋（Linear Search）比對編號或電話，每次查詢與重複訂位檢查皆需 $O(N)$，資料量增大時效率顯著變差；若每次查詢都依賴 SQL `SELECT ... WHERE`，雖有資料庫索引仍多出跨程序／I/O 與反序列化成本，也不符合「由記憶體雜湊表完成查詢」之規定。
   - 使用分離鏈結法 `HashTable` 配合自動擴容，可維持低碰撞率並提供平均 $O(1)$ 的直接定位能力。
3. **主要操作的時間複雜度**
   - 插入／更新索引 `set`（`indexReservation`／`indexWaitlist`）：均攤 $O(1)$（觸發擴容時為 $O(N)$）
   - 依訂位／候補編號查詢 `get`（`lookupByIdentifier`，第 738–751 行）：平均 $O(1)$、最壞 $O(N)$
   - 依電話或姓名查詢與重複訂位檢查（第 753–771、685–704 行）：平均 $O(1 + k)$（$k$ 為該支電話名下的紀錄筆數）
   - 依編號取消訂位（`cancelByCode`，第 1085–1111 行）：查詢目標 $O(1)$（後續連動寫入與通知另計）
4. **程式碼位置**
   - 雜湊表類別：`src/structures.mjs` 第 146–246 行（`HashTable`：`#hash`、`set`、`get`、`delete`、`#resize`）
   - 索引與查詢／取消：`src/database.mjs` 第 231–236 行（六組 `HashTable`）、第 490–558 行（`appendToPhoneBucket`、`appendToNameBucket`、`indexReservation`、`indexWaitlist`）、第 685–704 行（`findOverlappingForPhone`）、第 738–774 行（`lookupByIdentifier`）、第 1085–1147 行（`cancelByCode`、`cancelByTarget`）
   - 對話整合：`src/assistant.mjs` 第 415–520 行（`formatLookupReply`、`handleCancelTarget`）、第 704–723 行（重複訂位確認）
5. **遇到的問題與對策（含取消與重啟重建）**
   - **電話格式不一致導致雜湊鍵錯失**：使用者輸入可能為 `0900-000-001`、`0900000001` 或 `+886 900 000 001`。透過 `normalizePhoneValue()`（`src/database.mjs` 第 244–249 行）統一正規化為 10 碼數字作為雜湊表 Key，確保各種寫法都命中同一格。
   - **以姓名取消與「取消流程」誤判**：一開始只支援 `取消 R0003`，輸入 `取消P03` 時未命中編號格式而被當成新訂位。後續補上 `bookingsByName`／`waitlistByName` 雜湊表與 `cancelByTarget`（第 1113–1147 行），能直接透過姓名雜湊表找到唯一有效訂位並執行取消。
   - **重啟重建方式**：伺服器啟動時呼叫 `rebuildDataStructures()`（`src/database.mjs` 第 560–585 行），清空各雜湊表後從 SQLite `reservations` 與 `waitlist` 讀取全部資料列，重新呼叫 `indexReservation()` 與 `indexWaitlist()` 插入 `bookingByCode`、`bookingsByPhone`、`bookingsByName`、`waitlistByCode`、`waitlistByPhone`、`waitlistByName`，重建完畢即可恢復 $O(1)$ 查詢。

#### 雜湊表額外補充問題（功能 ③、④）
1. **以電話為 Key 的設計方式**：`bookingsByPhone` 與 `waitlistByPhone` 以正規化後的電話字串（例如 `"0900000001"`）作為 Key，對應的 Value 是一個 **JavaScript 陣列（Array of Reservation / Waitlist Objects）**，用來存放該支電話名下的多筆訂位或候補物件（透過 `appendToPhoneBucket` 依 `id` 去重更新，第 490–501 行）。因此同一支電話可在中午與晚上（或同日重疊時段）擁有多筆訂位紀錄，彼此不會覆蓋。
2. **時間重疊判斷與整體複雜度推導**：
   - 在 `findOverlappingForPhone(phone, date, time)`（第 685–704 行）中，先以正規化電話透過 `bookingsByPhone.get(key)` 與 `waitlistByPhone.get(key)` 直接取出該電話的陣列，再逐筆檢查同日（`item.date === date`）、有效狀態（`reserved`/`seated` 或 `waiting`/`offered`），並以 `conflictsWithWindow(item.time, time)`（第 382–387 行）計算 `Math.abs(startA - startB) < 90`（`DINING_DURATION_MINUTES = 90`），成立即判定為時間重疊。
   - **整體時間複雜度**：雜湊表定位該電話對應的 Bucket 為平均 $O(1)$；走訪該電話名下的 $k$ 筆訂位／候補紀錄並計算時間差為 $O(k)$。因此整體時間複雜度為 **$O(1 + k)$**（由於單一電話同時段前後的活躍訂位數 $k$ 通常極小，遠優於掃描系統全部 $N$ 筆訂位的 $O(N)$）。
3. **待確認訂位的存放位置、桌位鎖定原則與確認時限決策**：
   - 處於「等待使用者回覆是否為重複訂位」的資料保存在對話草稿狀態中（記憶體 `draft` 物件加上 SQLite `conversations` 表的 `draft_json` 與 `awaiting_confirmation = 1`，見 `src/assistant.mjs` 第 704–723 行 `pendingKind: "duplicate"`），**不會**寫入 `reservations` 表，也**不會**呼叫 `createReservation()` 或鎖定桌位。
   - **為何不可先佔用桌位**：因為顧客有可能直接回覆「取消」（例如測試 `T11`）或已忘記自己重複預約；若未確認前就先扣桌，會造成幽靈佔位，使其他真正想訂位的顧客無桌可訂甚至被錯推入候補。
   - **確認時限決策**：本系統對重複訂位確認**不額外設定倒數逾期時限**，理由是該草稿在確認前完全不佔用任何桌位資源，不會影響其他顧客訂位；若使用者後續改輸入其他日期或「取消」，系統會自動覆寫或清除該草稿；真正開始要鎖定桌位的那一刻（使用者回覆「確認」時），仍會即時呼叫 `getTablePlans()` 重新檢查當下剩餘桌位，確保不會超賣。

---

### 四、加分功能（候補確認時限 10 分鐘）分析

1. **保留期限的儲存位置**：
   - 當釋出空桌通知候補第 1 位時（`offerFreedTableToWaitlist`，`src/database.mjs` 第 931–979 行），系統計算到期時間 `expiresAtMs = clock.ms + 10 * 60_000`（`WAITLIST_HOLD_MINUTES = 10`），同時寫入三個位置：
     1. 記憶體候補物件（`waitlistByCode` 內）的 `holdExpiresAtMs`、`holdTableId`、`status: "offered"`。
     2. SQLite `waitlist` 資料表的 `hold_expires_at`、`hold_table_id`、`status` 欄位（第 904–914 行 `persistWaitlistState`），供重開機還原。
     3. 保留到期最小堆積 `holdExpiryHeap`（第 239、530–539 行）的節點 `{ waitlistCode, expiresAtMs, expiresLabel, seq }`。
2. **如何找出「最快到期」的保留紀錄**：
   - 本系統另外建立一個與功能 ② 結構相同但獨立管理的最小堆積 `holdExpiryHeap`（`src/database.mjs` 第 239 行），依 `expiresAtMs` 由小到大排序。
   - 與功能 ② `reminderHeap`（用餐前 60 分鐘提醒）相同的機制：每次定時器或模擬時間推進呼叫 `processDueEvents()`（第 1217–1228 行）時，只需以 $O(1)$ 查看 `holdExpiryHeap.peek()` 就能立即取得最快到期的保留紀錄，若 `expiresAtMs <= nowMs` 便以 $O(\log M)$ `pop()` 處理；若該候補者早已提早回覆「確認」或「放棄」，其狀態已不再是 `"offered"`，同樣透過**惰性刪除**直接跳過即可。
3. **逾時或放棄輪替時的佇列與堆積操作順序**：
   - 當第 1 位候補被通知保留時，該筆編號已經在 `offerFreedTableToWaitlist` 中從對應 `FifoQueue` 前端 `dequeue()` 取出，狀態轉為 `"offered"`（因此原本第 2 位在 `FifoQueue` 中會自然前移成第 1 位，符合 `T15` 預期）。
   - 當此保留逾時（`processDueEvents` 偵測 `holdExpiryHeap.peek().expiresAtMs <= nowMs`）或對方回覆「放棄」時，呼叫 `declineWaitlistHold(code, reason)`（`src/database.mjs` 第 1049–1083 行）：
     1. 記錄原鎖定的桌號 `freedTableId = waiter.holdTableId`。
     2. 將該候補者狀態更新為 `"expired"`（逾時）或 `"cancelled"`（放棄），清除 `holdTableId` 與 `holdExpiresAtMs`，並透過 `recordNotification` 發送逾時／取消保留通知。
     3. 立即以釋出的 `freedTableId` 再度呼叫 `offerFreedTableToWaitlist(waiter.date, waiter.time, freedTableId)`（第 931–979 行）：
        - 若對應 `FifoQueue` 仍有下一位候補：呼叫 `peek()` 與 `dequeue()` 取出下一個隊首、設為 `"offered"` 鎖定該桌並重新設定 10 分鐘期限推入 `holdExpiryHeap`，同時發送保留通知。
        - 若對應 `FifoQueue` 已經為空（`queue.isEmpty()`）：不再有任何紀錄持有該桌號 `holdTableId`，`availableInventory()` 自動重新將此桌計為可訂空桌（釋出桌位，例如從 `6/6` 變回 `5/6`）。

---

### 五、整體心得與 AI 協作說明

上述一~四的部分，皆為AI所產生的，在這個專案裡，AI負責整體程式碼修改(從上周的Line bot改進為現在完善的訂位功能)，我僅負責測試T01-T19和加分項B1-B2的功能，以及改進T14在取消P03時遇到的問題(實測 T14 輸入 取消P03 時，系統一開始只認 R0003 編號而誤當成新訂位，後來才補上「姓名雜湊索引」支援用姓名取消。)，並反饋給AI請他幫我修改，整體從逐一測試項目到製作報告共花約1小時，途中遇到T14有錯誤、頻繁遇到 Gemini API 503 高負載或逾時，透過多模型備援鏈（3.8-flash → 3.6-flash → 3.5-flash-lite）＋本機規則兜底才沒中斷；也實際碰到 Cloudflare Quick Tunnel 重啟換網址導致 Webhook 失敗／github.io Failed to fetch 的排錯經驗。
在跑T15/B2時，我有觀察到系統候補順位往前移，以及逾時的時候系統自動釋出空位變為5/6，這說明了整體系統非常完美運行，業主在後台也能即時查看實際情況，我覺得很好。

可改進之處:我認為可以用固定網域取代每次重開就會換網址的quick tunnel，如此一來就不用頻繁更新line developer webhook以及github.io的後台網址，或者在未來加入「更改訂位時間」功能等，使得整個系統更加貼近實際使用情況。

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
