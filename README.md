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

這次作業的資料結構程式都放在 `src/structures.mjs`，搭配 `src/database.mjs` 做索引建立、定時事件處理和重開機重建。實際的運算邏輯都是直接在記憶體的資料結構裡跑完，SQLite 只負責把資料存起來，沒有偷用 SQL 的 `ORDER BY` 來代替佇列或堆積。

### 一、候補名單（功能 ①）— 佇列（`FifoQueue`）

1. **用了什麼結構、裡面存什麼**
   - 在 `src/structures.mjs`（第 8–68 行）寫了一個會移動頭指標的先進先出佇列 `FifoQueue`，並在 `src/database.mjs`（第 237、480–488 行）用 `waitlistQueues` 管理。
   - 系統會用 `${date}|${time}|${tableCapacity}` 當 key，把不同日期、時間和桌型（2 人桌 `tableCapacity = 2` 或 4 人桌 `tableCapacity = 4`）的候補拆成各自獨立的佇列，才不會混在一起。
   - 佇列裡面存的是候補編號（像 `W0001`），完整的客人資料則對應放在 `waitlistByCode` 雜湊表（第 234 行）裡，包含 `id`、`code`、`date`、`time`、`tableCapacity`、`guestCount`、`guestName`、`phone`、`lineUserId`、`status`、`holdTableId`、`holdExpiresAtMs`、`createdAt`。
2. **為什麼選它（跟其他做法比較）**
   - 候補名單本來就要照排隊順序先進先出（FIFO）。如果直接拿一般陣列的 `Array.shift()` 來拿掉第一個人，後面整排元素都要往前搬一格，這樣會變成 `O(n)`；如果每次加入或查詢都用陣列重新排序時間，效率也會變成 `O(n log n)`；如果都靠 SQL `ORDER BY` 每次重查資料庫，也不符合不能只用 SQL 代替資料結構的規定。
   - 所以改用「陣列＋頭指標 `#head`」的 `FifoQueue`：每次取出隊首只要把 `#head` 加 1，等前面浪費的空間太多（`#head > 32 && #head * 2 >= items.length`）才壓縮整理一次陣列，這樣出隊可以做到均攤 `O(1)`。
3. **主要操作的時間複雜度**（假設這個時段佇列裡目前有 `n` 個人）
   - 登記候補 `enqueue`（`joinWaitlist`，`src/database.mjs` 第 852–902 行）：均攤 `O(1)`
   - 取出第 1 位遞補 `dequeue`／查看第 1 位 `peek`（`offerFreedTableToWaitlist`，第 931–979 行）：均攤 `O(1)`／`O(1)`
   - 查目前排第幾位 `indexOf`（`getWaitlistPosition`，第 730–736 行）：`O(n)`
   - 取消排隊中的候補 `removeWhere`（`cancelByCode`，第 1085–1111 行）：`O(n)`
4. **程式在哪裡**
   - 佇列本體：`src/structures.mjs` 第 8–68 行（`FifoQueue`：`enqueue`、`dequeue`、`peek`、`indexOf`、`removeWhere`）
   - 候補業務流程：`src/database.mjs` 第 237 行（`waitlistQueues`）、第 480–488 行（`getOrCreateQueue`）、第 730–736 行（`getWaitlistPosition`）、第 852–902 行（`joinWaitlist`）、第 931–979 行（`offerFreedTableToWaitlist`）、第 1085–1111 行（`cancelByCode`）
5. **遇到的問題和怎麼處理（含取消和重啟重建）**
   - **2 人桌訂滿卻沒進候補的問題**：一開始測試的時候發現 2 人桌訂滿後系統會跑去配 4 人桌，害 2 人桌沒辦法測試客滿候補。後來修改 `enumeratePlans`（`src/database.mjs` 第 611–638 行），限制 1–2 人只能配 2 人桌、3–4 人只能配 4 人桌，這樣 T04 訂滿 6/6 後 T05 才能正確進入 2 人桌候補佇列。
   - **排隊中途取消怎麼辦**：如果客人在還沒輪到時主動取消候補，`cancelByCode` 會呼叫 `queue.removeWhere(...)` 把該編號從佇列拿掉並改狀態為 `cancelled`；另外 `offerFreedTableToWaitlist` 拿隊首前也會檢查 `waiter.status === "waiting"`，確保不會通知到已經取消的人。
   - **伺服器重啟後怎麼重建**：開機時會跑 `rebuildDataStructures()`（`src/database.mjs` 第 560–585 行），先從 SQLite `waitlist` 把所有紀錄讀出來（第 190–194 行，不用 SQL `ORDER BY`），在程式裡依主鍵 `id` 從小到大排好後再逐筆 `indexWaitlist()`，把還在 `waiting` 的資料按原本順序 `enqueue` 回對應的 `FifoQueue`，重開後排隊順序也不會跑掉。

---

### 二、用餐提醒（功能 ②）— 最小堆積（`MinHeap`）

1. **用了什麼結構、裡面存什麼**
   - 在 `src/structures.mjs`（第 70–144 行）實作了陣列式的二元最小堆積 `MinHeap`，並在 `src/database.mjs`（第 238 行）建立 `reminderHeap`。
   - 排序條件用 `(a, b) => a.triggerAtMs - b.triggerAtMs || a.seq - b.seq`，誰的提醒時間最早就排在堆頂，如果同一分鐘有多筆再用遞增序號 `seq` 分先後。
   - 每個節點裡面放 `reservationCode`（訂位編號，像 `R0001`）、`triggerAtMs`（用餐前 60 分鐘的時間戳記）、`triggerTimeLabel`（後台顯示用的時間字串）和 `seq`。
2. **為什麼選它（跟其他做法比較）**
   - 如果用笨方法每分鐘把全部訂位陣列掃一遍，或是每次調模擬時間就下 SQL `ORDER BY` 重查一次，訂位資料越來越多之後每次檢查都要花 `O(N)`；如果改用已排序陣列，雖然最快到期的在最前面，但每次有新訂位插進去都要往後搬一堆元素，還是要 `O(N)`。
   - 換成 `MinHeap` 的好處是，下一筆最快要發的提醒永遠都在堆頂（第 0 格），平時定時器檢查只要 `peek()` 看一眼（`O(1)`）就知道要不要發；有新訂位 `push` 進來或到期 `pop` 出去也只要 `O(log N)`，效率好很多。
3. **主要操作的時間複雜度**（假設堆積裡有 `N` 筆提醒）
   - 訂位成立加入提醒 `push`（`scheduleReminderFor`，`src/database.mjs` 第 516–528 行）：`O(log N)`
   - 查看最近一筆是否到期 `peek`（`processDueEvents`，第 1231 行）：`O(1)`
   - 到期取出並發送提醒 `pop`（`processDueEvents`，第 1232 行）：`O(log N)`
   - 訂位取消作廢提醒（惰性刪除）：取消當下只改雜湊表狀態 `O(1)`，之後從堆頂跳過這筆均攤也是 `O(log N)`
4. **程式在哪裡**
   - 最小堆積本體：`src/structures.mjs` 第 70–144 行（`MinHeap`：`peek`、`push`、`pop`、`#siftUp`、`#siftDown`）
   - 提醒排程、觸發和模擬時間：`src/database.mjs` 第 238 行（`reminderHeap`）、第 325–355 行（模擬時間控制）、第 516–528 行（`scheduleReminderFor`）、第 1210–1255 行（`processDueEvents`）
   - 推播分派與定時輪詢：`src/notifications.mjs` 第 11–35 行（`dispatchNotifications`）、`src/server.mjs` 第 160–181 行（`runDueEventsTick`）
5. **遇到的問題和怎麼處理（含取消和重啟重建）**
   - **取消的訂位怎麼避免誤發提醒（惰性刪除）**：如果客人一取消訂位就直接跑到堆積裡面找節點刪掉並重新調整樹狀結構，實作麻煩還要花 `O(N)` 搜尋。所以改用惰性刪除：`cancelByCode` 取消時完全不動 `reminderHeap`，只把資料庫跟雜湊表 `bookingByCode` 裡的 `status` 改成 `"cancelled"`；等到時間到了、`processDueEvents()`（第 1231–1235 行）把堆頂 `pop()` 出來時，才去查 `bookingByCode.get(node.reservationCode)`（`O(1)`），只要發現狀態不是 `"reserved"` 或已經提醒過，就直接略過不發。另外還在排隊候補的人（像 `W0002`）還沒成立訂位就不會推進這個 heap，所以像 T17 實測時 `P03` 跟 `P09` 就都不會收到提醒。
   - **模擬時間和 LINE 推播額度問題**：提醒要在伺服器開著才會發，所以把模擬時間記在 `app_state` 表裡，後台按快捷時間或 LINE 輸入 `設定時間` 就會馬上觸發 `processDueEvents()`；而且每筆提醒都會先存進 `notifications` 表顯示在網頁通知紀錄，只有綁定真實 LINE User ID 且沒關掉 `LINE_PUSH_ENABLED` 才打 LINE Push，避免一直重複測試把免費推播次數用完。
   - **伺服器重啟後怎麼重建**：重開時 `rebuildDataStructures()`（第 560–585 行）會先清空 `reminderHeap`，再把 SQLite `reservations` 的資料全讀出來，篩出所有 `status === "reserved"` 而且 `remindedAt` 還是空的訂位，重新呼叫 `scheduleReminderFor()` 算出用餐前 60 分鐘的時間推回堆積裡。

---

### 三、訂位查詢與重複確認（功能 ③、④）— 雜湊表（`HashTable`）

1. **用了什麼結構、裡面存什麼**
   - 在 `src/structures.mjs`（第 146–246 行）自己寫了一個用分離鏈結法（Separate Chaining）處理碰撞的 `HashTable`（用 FNV-1a 算雜湊值，當元素數量超過容量的 0.75 倍時會自動 `#resize` 擴容）。
   - 在 `src/database.mjs`（第 231–236 行）建了 6 張索引：`bookingByCode`（用訂位編號 `R0001` 查訂位物件）、`waitlistByCode`（用候補編號 `W0001` 查候補物件）、`bookingsByPhone`／`waitlistByPhone`（用標準化電話查紀錄陣列）、`bookingsByName`／`waitlistByName`（用大寫姓名查紀錄陣列）。
2. **為什麼選它（跟其他做法比較）**
   - 如果只用陣列存所有訂位，每次查編號、查電話或檢查重複訂位都要從第一筆找到最後一筆（`O(N)`），筆數多會變慢；如果每次查詢都只寫 SQL `SELECT ... WHERE`，就變成都在靠資料庫查，不符合使用記憶體雜湊表的規定。
   - 自己寫 `HashTable` 加上負載過高會自動擴容的設計後，不管是查編號還是對電話，平均都能在 `O(1)` 直接定位找到資料。
3. **主要操作的時間複雜度**
   - 新增或更新索引 `set`（`indexReservation`／`indexWaitlist`）：均攤 `O(1)`（剛好碰到擴容那次是 `O(N)`）
   - 用訂位／候補編號查詢 `get`（`lookupByIdentifier`，第 738–751 行）：平均 `O(1)`、最壞 `O(N)`
   - 用電話或姓名查詢、檢查時間重疊（第 753–771、685–704 行）：平均 `O(1 + k)`（`k` 是那支電話或那個名字底下的紀錄筆數）
   - 依編號找訂位來取消（`cancelByCode`，第 1085–1111 行）：查目標 `O(1)`
4. **程式在哪裡**
   - 雜湊表本體：`src/structures.mjs` 第 146–246 行（`HashTable`：`#hash`、`set`、`get`、`delete`、`#resize`）
   - 索引建立、查詢與取消：`src/database.mjs` 第 231–236 行（6 組 `HashTable`）、第 244–249 行（`normalizePhoneValue`）、第 490–558 行（`appendToPhoneBucket`、`appendToNameBucket`、`indexReservation`、`indexWaitlist`）、第 685–704 行（`findOverlappingForPhone`）、第 738–774 行（`lookupByIdentifier`）、第 1085–1147 行（`cancelByCode`、`cancelByTarget`）
   - 對話流程整理：`src/assistant.mjs` 第 415–520 行（`formatLookupReply`、`handleCancelTarget`）、第 704–723 行（重複訂位確認）
5. **遇到的問題和怎麼處理（含實測 T14 錯誤與重啟重建）**
   - **電話格式寫法不一樣**：有時候輸入 `0900-000-001`、有時候打 `0900000001`，不整理的話當 key 會對不上，所以用 `normalizePhoneValue()`（第 244–249 行）全部清成純數字再放進雜湊表。
   - **實測 T14 輸入「取消P03」出錯的問題**：原本程式只有寫死認 `取消 R0003` 這類編號格式，我在跑 T14 直接輸入 `取消P03` 的時候，又剛好撞到 Gemini API 逾時降級成規則引擎，系統沒認出來是取消指令，反而一直追問我要訂哪一天跟聯絡電話。發現這個問題請 AI 修正後，在 `src/database.mjs` 補了姓名雜湊表 `bookingsByName`／`waitlistByName` 和 `cancelByTarget()`，也在 `src/assistant.mjs` 讓 `parseFastCommand()` 可以抓到 `取消P03`，重新測試就順利直接取消 `R0003` 並清掉原本殘留的對話草稿。
   - **伺服器重啟後怎麼重建**：`rebuildDataStructures()`（第 560–585 行）在系統啟動時先把六張雜湊表清空，再從 SQLite 的 `reservations` 和 `waitlist` 把全部資料列讀進來，透過 `indexReservation()` 與 `indexWaitlist()` 重新建回編號、電話跟姓名的雜湊索引。

#### 雜湊表額外問題（功能 ③、④）
1. **用電話當 Key 時 Value 存什麼、同一支電話有多筆怎麼辦**：`bookingsByPhone` 和 `waitlistByPhone` 的 Value 放的是一個陣列，裡面裝著這支電話名下的每一筆訂位或候補物件（`appendToPhoneBucket`，第 490–501 行會照 `id` 檢查，同一筆資料只會更新不會重複塞入）。所以同一支電話中午訂一筆、晚上再訂一筆都會各自保留在陣列裡，不會後面蓋掉前面。
2. **怎麼判斷時間重疊、檢查一支電話的時間複雜度是多少**：在 `findOverlappingForPhone(phone, date, time)`（第 685–704 行）中，先透過雜湊表花平均 `O(1)` 直接找到那支電話對應的陣列，再把這支電話名下的 `k` 筆資料掃過一遍：只要同日期、狀態有效（`reserved`/`seated` 或 `waiting`/`offered`），而且兩筆開始時間相差小於 90 分鐘（`conflictsWithWindow` 第 382–387 行的 `Math.abs(startA - startB) < 90`），就判定為時間重疊。因此整個檢查的複雜度是 `O(1 + k)`，正常同一支電話同一天不會有很多筆（`k` 很小），會比從所有客人裡一筆一筆找的 `O(N)` 快非常多。
3. **「等待確認」的訂位存在哪裡、為什麼不能先佔用桌位**：等待客人回覆是重複訂位還是要取消的資料，是暫放在該使用者的對話草稿 `draft` 中（記憶體加上 SQLite `conversations` 表的 `draft_json` 與 `awaiting_confirmation = 1`，程式在 `src/assistant.mjs` 第 704–723 行 `pendingKind: "duplicate"`），這時完全還沒寫進 `reservations`，也沒有配桌。因為像 T11 客人很有可能會回覆「取消」，如果還沒確認就先把桌子佔走，會害其他真正要訂位的客人訂不到位置；一定要等到客人回覆「確認」，程式才會即時檢查剩餘桌位並正式成立。

---

### 四、加分功能（候補確認時限 10 分鐘）分析

1. **保留的到期時間存在哪裡**
   - 有人取消釋出空桌通知候補第 1 位時（`offerFreedTableToWaitlist`，`src/database.mjs` 第 931–979 行），系統會算出到期時間 `expiresAtMs = clock.ms + 10 * 60_000`（`WAITLIST_HOLD_MINUTES = 10`），並同時記在三個地方：
     1. 記憶體的候補物件裡（`waitlistByCode` 內）：設定 `holdExpiresAtMs`、`holdTableId` 與 `status: "offered"`。
     2. SQLite `waitlist` 表（第 904–914 行 `persistWaitlistState`）：存進 `hold_expires_at`、`hold_table_id`、`status` 欄位，讓伺服器重開時不會忘記這張桌還在保留中。
     3. 保留到期堆積 `holdExpiryHeap`（第 239、530–539 行）：推入 `{ waitlistCode, expiresAtMs, expiresLabel, seq }` 節點。
2. **怎麼找出「最早到期」的保留（和 ② 的提醒堆積比較）**
   - 做法跟功能 ② 的 `reminderHeap` 幾乎一樣，系統另外建了一個獨立的最小堆積 `holdExpiryHeap`，專門照保留到期時間 `expiresAtMs` 從小到大排，所以最快超過 10 分鐘的保留就一定在堆頂。
   - 不論是定時器在跑，還是我測 B2 把模擬時間跳到 `17:41`，`processDueEvents()`（第 1217–1228 行）都只要用 `O(1)` 看 `holdExpiryHeap.peek()`，發現過期再 `pop()`（`O(log M)`）處理。如果這位候補早就在 10 分鐘內回覆「確認」或「放棄」，他的狀態就已經不是 `"offered"` 了，這裡一樣靠**惰性刪除**在堆頂直接跳過，邏輯跟功能 ② 完全一致。
3. **逾時或放棄換下一位時，佇列做了哪些操作**
   - 在剛開始通知第 1 位保留桌位的時候，`offerFreedTableToWaitlist` 就已經把他的編號從 `FifoQueue` 透過 `dequeue()` 移出隊伍、改為 `"offered"` 狀態（所以在跑 T15 查詢排在後面的 `P09` 時，才會看到順位已經往前移成第 1 位）。
   - 如果對方超過 10 分鐘沒確認或回覆「放棄」，就會進到 `declineWaitlistHold`（`src/database.mjs` 第 1049–1083 行）：先把剛剛保留的桌號 `freedTableId` 記下來，將這筆候補改成 `"expired"` 或 `"cancelled"` 並發送通知，然後立刻拿這張空出的桌號再跑一次 `offerFreedTableToWaitlist`：
     - 如果這條 `FifoQueue` 還有下一位在等，就再 `peek()` 跟 `dequeue()` 取出下一個人，鎖定桌位並重新設定 10 分鐘到期推進 `holdExpiryHeap`。
     - 如果 `queue.isEmpty()` 已經沒有候補了，代表沒人接手這張桌，這張桌子就會自動變回可訂空桌（就像我在 B2 看到 2 人桌從原本被佔用 `6/6` 自動釋出成 `5/6`）。

---

### 五、整體心得與 AI 協作說明

在這個專案裡，AI負責整體程式碼修改(從上周的Line bot改進為現在完善的訂位功能)，我僅負責測試T01-T19和加分項B1-B2的功能，以及改進T14在取消P03時遇到的問題(實測 T14 輸入 取消P03 時，系統一開始只認 R0003 編號而誤當成新訂位，後來才補上「姓名雜湊索引」支援用姓名取消。)，並反饋給AI請他幫我修改，整體從逐一測試項目到製作報告共花約1小時，途中遇到T14有錯誤、頻繁遇到 Gemini API 503 高負載或逾時，透過多模型備援鏈（3.8-flash → 3.6-flash → 3.5-flash-lite）＋本機規則兜底才沒中斷；也實際碰到 Cloudflare Quick Tunnel 重啟換網址導致 Webhook 失敗／github.io Failed to fetch 的排錯經驗。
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
