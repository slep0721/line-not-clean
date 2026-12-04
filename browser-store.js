(() => {
  const URL_KEY = "restaurant_backend_url";
  const PASS_KEY = "restaurant_backend_pass";
  const STORE_KEY = "restaurant_ghpages_reservations_v2";
  const WAIT_KEY = "restaurant_ghpages_waitlist_v2";
  const NOTIF_KEY = "restaurant_ghpages_notifications_v2";
  const CLOCK_KEY = "restaurant_ghpages_clock_v2";
  const INIT_KEY = "restaurant_ghpages_initialized_v2";
  const DRAFTS_KEY = "restaurant_ghpages_drafts_v2";
  const EVENT_KEY = "restaurant_ghpages_last_event_v2";

  const DINING_DURATION_MINUTES = 90;
  const REMINDER_LEAD_MINUTES = 60;
  const WAITLIST_HOLD_MINUTES = 10;

  const SERVICE_PERIODS = {
    lunch: {
      id: "lunch",
      label: "中午時段",
      open: "11:30",
      close: "14:30",
      lastSeating: "13:00",
      startMinutes: 11 * 60 + 30,
      endMinutes: 14 * 60 + 30,
      slots: ["11:30", "12:00", "12:30", "13:00", "13:30", "14:00"],
      bookableSlots: ["11:30", "12:00", "12:30", "13:00"],
    },
    dinner: {
      id: "dinner",
      label: "晚上時段",
      open: "17:00",
      close: "20:00",
      lastSeating: "18:30",
      startMinutes: 17 * 60,
      endMinutes: 20 * 60,
      slots: ["17:00", "17:30", "18:00", "18:30", "19:00", "19:30"],
      bookableSlots: ["17:00", "17:30", "18:00", "18:30"],
    },
  };

  const RESERVATION_STATUSES = ["reserved", "seated", "completed", "cancelled"];
  const TABLE_INVENTORY = [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `4-${index + 1}`, capacity: 4 })),
    ...Array.from({ length: 6 }, (_, index) => ({ id: `2-${index + 1}`, capacity: 2 })),
  ];

  const NUMBER_WORDS = new Map([
    ["零", 0], ["〇", 0], ["一", 1], ["二", 2], ["兩", 2], ["两", 2], ["三", 3], ["四", 4],
    ["五", 5], ["六", 6], ["七", 7], ["八", 8], ["九", 9], ["十", 10],
  ]);

  const RESTAURANT_INFO = [
    "本店全年無休，營業時間分為中午時段 11:30–14:30、晚上時段 17:00–20:00。",
    `每組用餐時間為 ${DINING_DURATION_MINUTES} 分鐘，最晚入座時間為中午 13:00、晚上 18:30。`,
    "店內有 6 張 4 人桌及 6 張 2 人桌，最多可接待 36 人。",
  ].join("\n");

  function pad4(num) {
    return String(num).padStart(4, "0");
  }

  function localDateTimeToMs(date, time, sec = 0) {
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date || "");
    const tm = /^(\d{2}):(\d{2})$/u.exec(time || "");
    if (!dm || !tm) return NaN;
    return Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]), sec);
  }

  function msToLocalDateTime(ms) {
    const d = new Date(ms);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mi = String(d.getUTCMinutes()).padStart(2, "0");
    return { date: `${yyyy}-${mm}-${dd}`, time: `${hh}:${mi}`, label: `${yyyy}-${mm}-${dd} ${hh}:${mi}` };
  }

  function realNowClock() {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    const date = local.toISOString().slice(0, 10);
    const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    return {
      date,
      time,
      second: now.getSeconds(),
      label: `${date} ${time}`,
      ms: localDateTimeToMs(date, time, now.getSeconds()),
      isSimulated: false,
    };
  }

  function getLocalClock() {
    const raw = (localStorage.getItem(CLOCK_KEY) || "").trim();
    const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/u.exec(raw);
    if (m) {
      return {
        date: m[1],
        time: m[2],
        second: 0,
        label: `${m[1]} ${m[2]}`,
        ms: localDateTimeToMs(m[1], m[2], 0),
        isSimulated: true,
      };
    }
    return realNowClock();
  }

  function localToday() {
    return getLocalClock().date;
  }

  function localNowTime() {
    return getLocalClock().time;
  }

  function minutesFromTime(value) {
    const match = /^(\d{2}):(\d{2})$/u.exec(value || "");
    return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
  }

  function addMinutesToTime(value, delta) {
    const mins = minutesFromTime(value);
    if (Number.isNaN(mins)) return "";
    const total = ((mins + delta) % (24 * 60) + (24 * 60)) % (24 * 60);
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  function formatLocalClock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.valueOf())) return "";
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function getServicePeriod(time) {
    const mins = minutesFromTime(time);
    if (Number.isNaN(mins)) return "lunch";
    return mins < 15 * 60 ? "lunch" : "dinner";
  }

  function isWithinHours(time) {
    const total = minutesFromTime(time);
    return (total >= 11 * 60 + 30 && total <= 13 * 60)
      || (total >= 17 * 60 && total <= 18 * 60 + 30);
  }

  function isBlockingStatus(status) {
    return status === "reserved" || status === "seated";
  }

  function conflictsWithWindow(timeA, timeB) {
    const a = minutesFromTime(timeA);
    const b = minutesFromTime(timeB);
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    return Math.abs(a - b) < DINING_DURATION_MINUTES;
  }

  function isOccupiedAt(time, selectedTime) {
    const start = minutesFromTime(time);
    const selected = minutesFromTime(selectedTime);
    if (Number.isNaN(start) || Number.isNaN(selected)) return false;
    return start <= selected && selected < start + DINING_DURATION_MINUTES;
  }

  function overlapsPeriod(time, periodConfig) {
    const start = minutesFromTime(time);
    if (Number.isNaN(start)) return false;
    return start < periodConfig.endMinutes && periodConfig.startMinutes < start + DINING_DURATION_MINUTES;
  }

  function normalizePhone(value) {
    let digits = String(value ?? "").replace(/\D/gu, "");
    if (digits.startsWith("886")) digits = `0${digits.slice(3)}`;
    if (/^09\d{8}$/u.test(digits) || /^0[2-8]\d{7,9}$/u.test(digits)) return digits;
    return "";
  }

  function shortDate(date) {
    const [, m, d] = date.split("-");
    return `${Number(m)}/${Number(d)}`;
  }

  function tableLabel(id) {
    const [cap, num] = String(id).split("-");
    return `${cap} 人桌 ${num}`;
  }

  function normalizeReservation(raw) {
    const status = RESERVATION_STATUSES.includes(raw.status) ? raw.status : "reserved";
    const seatedTime = formatLocalClock(raw.seatedAt);
    const endTime = addMinutesToTime(raw.time, DINING_DURATION_MINUTES);
    const expectedEndTime = status === "seated" && seatedTime
      ? addMinutesToTime(seatedTime, DINING_DURATION_MINUTES)
      : endTime;
    return {
      id: Number(raw.id),
      code: raw.code || `R${pad4(raw.id)}`,
      date: raw.date,
      time: raw.time,
      endTime,
      expectedEndTime,
      period: getServicePeriod(raw.time),
      guestCount: Number(raw.guestCount),
      guestName: raw.guestName || "顧客",
      phone: normalizePhone(raw.phone) || raw.phone,
      tables: Array.isArray(raw.tables) ? raw.tables : [],
      status,
      seatedAt: raw.seatedAt ?? null,
      seatedTime,
      completedAt: raw.completedAt ?? null,
      remindedAt: raw.remindedAt ?? null,
      createdAt: raw.createdAt || new Date().toISOString(),
    };
  }

  function normalizeWaitlist(raw) {
    const exp = raw.holdExpiresAtMs ? Number(raw.holdExpiresAtMs) : null;
    return {
      id: Number(raw.id),
      code: raw.code || `W${pad4(raw.id)}`,
      date: raw.date,
      time: raw.time,
      period: getServicePeriod(raw.time),
      tableCapacity: Number(raw.tableCapacity),
      guestCount: Number(raw.guestCount),
      guestName: raw.guestName || "顧客",
      phone: normalizePhone(raw.phone) || raw.phone,
      status: raw.status || "waiting",
      holdTableId: raw.holdTableId || null,
      holdExpiresAtMs: exp,
      holdExpiresTime: exp ? msToLocalDateTime(exp).time : "",
      createdAt: raw.createdAt || new Date().toISOString(),
    };
  }

  function readAllLocalReservations() {
    if (!localStorage.getItem(INIT_KEY)) seedDemoData();
    try {
      const parsed = JSON.parse(localStorage.getItem(STORE_KEY) || "[]");
      return Array.isArray(parsed) ? parsed.map(normalizeReservation) : [];
    } catch {
      return [];
    }
  }

  function readAllLocalWaitlist() {
    if (!localStorage.getItem(INIT_KEY)) seedDemoData();
    try {
      const parsed = JSON.parse(localStorage.getItem(WAIT_KEY) || "[]");
      return Array.isArray(parsed) ? parsed.map(normalizeWaitlist) : [];
    } catch {
      return [];
    }
  }

  function readAllLocalNotifications() {
    try {
      const parsed = JSON.parse(localStorage.getItem(NOTIF_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function emitLocalEvent(eventInfo) {
    if (!eventInfo) return;
    localStorage.setItem(EVENT_KEY, JSON.stringify({ ...eventInfo, at: Date.now() }));
    window.dispatchEvent(new CustomEvent("restaurant-local-change", { detail: eventInfo }));
  }

  function writeAllLocalReservations(list, eventInfo = null) {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
    localStorage.setItem(INIT_KEY, "1");
    emitLocalEvent(eventInfo);
  }

  function writeAllLocalWaitlist(list, eventInfo = null) {
    localStorage.setItem(WAIT_KEY, JSON.stringify(list));
    localStorage.setItem(INIT_KEY, "1");
    emitLocalEvent(eventInfo);
  }

  function addLocalNotification({ kind, targetCode, guestName, phone, message }) {
    const list = readAllLocalNotifications();
    const id = list.reduce((max, n) => Math.max(max, n.id || 0), 0) + 1;
    const item = {
      id,
      kind,
      targetCode,
      guestName,
      phone,
      message,
      deliveryStatus: "web_only",
      eventTime: getLocalClock().label,
      createdAt: new Date().toISOString(),
    };
    list.unshift(item);
    localStorage.setItem(NOTIF_KEY, JSON.stringify(list.slice(0, 120)));
    emitLocalEvent({ type: "notification_created", notification: item });
    return item;
  }

  function seedDemoData() {
    const today = realNowClock().date;
    const nowIso = new Date().toISOString();
    localStorage.setItem(INIT_KEY, "1");
    localStorage.setItem(CLOCK_KEY, "");
    localStorage.setItem(WAIT_KEY, "[]");
    localStorage.setItem(NOTIF_KEY, "[]");
    writeAllLocalReservations([
      {
        id: 1,
        code: "R0001",
        date: today,
        time: "12:00",
        guestCount: 4,
        guestName: "示範顧客01",
        phone: "0912345678",
        tables: ["4-1"],
        status: "reserved",
        seatedAt: null,
        completedAt: null,
        remindedAt: null,
        createdAt: nowIso,
      },
      {
        id: 2,
        code: "R0002",
        date: today,
        time: "18:00",
        guestCount: 2,
        guestName: "示範顧客02",
        phone: "0987654321",
        tables: ["2-1"],
        status: "reserved",
        seatedAt: null,
        completedAt: null,
        remindedAt: null,
        createdAt: nowIso,
      },
    ], { type: "reservation_updated" });
  }

  function clearLocalData() {
    localStorage.removeItem(DRAFTS_KEY);
    localStorage.setItem(INIT_KEY, "1");
    localStorage.setItem(CLOCK_KEY, "");
    localStorage.setItem(WAIT_KEY, "[]");
    localStorage.setItem(NOTIF_KEY, "[]");
    writeAllLocalReservations([], { type: "reservation_updated" });
  }

  function availableLocalInventory(date, time, excludeId = null) {
    const busy = new Set();
    for (const item of readAllLocalReservations()) {
      if (item.date !== date || item.id === excludeId) continue;
      if (!isBlockingStatus(item.status)) continue;
      if (!conflictsWithWindow(item.time, time)) continue;
      for (const t of item.tables) busy.add(t);
    }
    for (const hold of readAllLocalWaitlist()) {
      if (hold.date !== date || hold.status !== "offered" || !hold.holdTableId) continue;
      if (!conflictsWithWindow(hold.time, time)) continue;
      busy.add(hold.holdTableId);
    }
    return TABLE_INVENTORY.filter((table) => !busy.has(table.id));
  }

  function enumeratePlans(availableTables, guestCount) {
    const availableFour = availableTables.filter((t) => t.capacity === 4).length;
    const availableTwo = availableTables.filter((t) => t.capacity === 2).length;
    const plans = [];

    for (let fourTables = 0; fourTables <= availableFour; fourTables += 1) {
      for (let twoTables = 0; twoTables <= availableTwo; twoTables += 1) {
        const tableCount = fourTables + twoTables;
        const capacity = fourTables * 4 + twoTables * 2;
        if (capacity < guestCount || tableCount === 0) continue;
        if (guestCount <= 2 && (tableCount !== 1 || twoTables !== 1)) continue;
        if (guestCount >= 3 && guestCount <= 4 && (tableCount !== 1 || fourTables !== 1)) continue;
        if (guestCount > 4 && tableCount < 2) continue;
        plans.push({ fourTables, twoTables, tableCount, capacity });
      }
    }

    plans.sort((a, b) =>
      a.tableCount - b.tableCount
      || (a.capacity - guestCount) - (b.capacity - guestCount)
      || b.fourTables - a.fourTables,
    );
    if (plans.length === 0) return [];
    const fewest = plans[0].tableCount;
    return plans.filter((p) => p.tableCount === fewest).slice(0, 2);
  }

  function getLocalWaitlistPosition(item) {
    if (!item || item.status !== "waiting") return null;
    const queue = readAllLocalWaitlist()
      .filter((w) => w.date === item.date && w.time === item.time && w.tableCapacity === item.tableCapacity && w.status === "waiting")
      .sort((a, b) => a.id - b.id);
    const idx = queue.findIndex((w) => w.code === item.code);
    return idx >= 0 ? idx + 1 : null;
  }

  function offerLocalFreedTable(date, time, tableId) {
    const cap = Number(String(tableId).split("-")[0]);
    const list = readAllLocalWaitlist();
    const candidate = list
      .filter((w) => w.date === date && w.tableCapacity === cap && w.status === "waiting" && (w.time === time || conflictsWithWindow(w.time, time)))
      .sort((a, b) => (a.time === time ? -1 : 1) - (b.time === time ? -1 : 1) || a.id - b.id)[0];

    if (!candidate) return null;
    const free = availableLocalInventory(candidate.date, candidate.time).filter((t) => t.capacity === cap);
    if (free.length === 0) return null;

    const targetTable = free.find((t) => t.id === tableId) ?? free[0];
    const expiresAtMs = getLocalClock().ms + WAITLIST_HOLD_MINUTES * 60_000;
    const idx = list.findIndex((w) => w.id === candidate.id);
    list[idx] = normalizeWaitlist({
      ...candidate,
      status: "offered",
      holdTableId: targetTable.id,
      holdExpiresAtMs: expiresAtMs,
    });
    writeAllLocalWaitlist(list, { type: "reservation_updated" });
    addLocalNotification({
      kind: "waitlist_hold",
      targetCode: list[idx].code,
      guestName: list[idx].guestName,
      phone: list[idx].phone,
      message: `${shortDate(list[idx].date)} ${list[idx].time} 有空位了，已為您（${list[idx].guestName}，${list[idx].code}）保留 ${cap} 人桌（${tableLabel(targetTable.id)}），請在 10 分鐘內（${list[idx].holdExpiresTime} 前）回覆「確認」，逾時將讓給下一位。`,
    });
    return list[idx];
  }

  function processLocalDueEvents() {
    const clock = getLocalClock();
    const nowMs = clock.ms;
    const waitList = readAllLocalWaitlist();
    let changed = false;

    const expiredHolds = waitList
      .filter((w) => w.status === "offered" && w.holdExpiresAtMs && w.holdExpiresAtMs <= nowMs)
      .sort((a, b) => a.holdExpiresAtMs - b.holdExpiresAtMs);

    for (const hold of expiredHolds) {
      const currentList = readAllLocalWaitlist();
      const idx = currentList.findIndex((w) => w.id === hold.id && w.status === "offered");
      if (idx < 0) continue;
      const freedTable = currentList[idx].holdTableId;
      currentList[idx] = normalizeWaitlist({ ...currentList[idx], status: "expired", holdTableId: null, holdExpiresAtMs: null });
      writeAllLocalWaitlist(currentList);
      addLocalNotification({
        kind: "waitlist_timeout",
        targetCode: hold.code,
        guestName: hold.guestName,
        phone: hold.phone,
        message: `逾時通知：${hold.guestName}（${hold.code}）於 ${shortDate(hold.date)} ${hold.time} 的保留已超過 10 分鐘確認時限，系統已取消保留。`,
      });
      if (freedTable) offerLocalFreedTable(hold.date, hold.time, freedTable);
      changed = true;
    }

    const bookings = readAllLocalReservations();
    const dueBookings = bookings
      .filter((r) => r.status === "reserved" && !r.remindedAt)
      .map((r) => ({ r, triggerMs: localDateTimeToMs(r.date, r.time, 0) - REMINDER_LEAD_MINUTES * 60_000 }))
      .filter((x) => x.triggerMs <= nowMs)
      .sort((a, b) => a.triggerMs - b.triggerMs);

    if (dueBookings.length > 0) {
      for (const { r } of dueBookings) {
        const idx = bookings.findIndex((item) => item.id === r.id);
        if (idx >= 0) bookings[idx].remindedAt = clock.label;
        addLocalNotification({
          kind: "dining_reminder",
          targetCode: r.code,
          guestName: r.guestName,
          phone: r.phone,
          message: `【用餐提醒】${r.guestName} 您好，提醒您今日 ${r.time} 有餐廳訂位（編號 ${r.code}，${r.guestCount} 位，桌位：${r.tables.map(tableLabel).join("、")}），用餐時間 ${DINING_DURATION_MINUTES} 分鐘。`,
        });
      }
      writeAllLocalReservations(bookings, { type: "reservation_updated" });
      changed = true;
    }

    if (changed) emitLocalEvent({ type: "reservation_updated" });
    return { clock };
  }

  function summarizeReservations(list) {
    const reserved = list.filter((i) => i.status === "reserved");
    const seated = list.filter((i) => i.status === "seated");
    const completed = list.filter((i) => i.status === "completed");
    const cancelled = list.filter((i) => i.status === "cancelled");
    const active = [...reserved, ...seated];
    const effective = [...active, ...completed];
    const sumGuests = (items) => items.reduce((sum, item) => sum + item.guestCount, 0);

    return {
      effectiveGroups: effective.length,
      effectiveGuests: sumGuests(effective),
      activeGroups: active.length,
      activeGuests: sumGuests(active),
      reservedGroups: reserved.length,
      reservedGuests: sumGuests(reserved),
      seatedGroups: seated.length,
      seatedGuests: sumGuests(seated),
      completedGroups: completed.length,
      completedGuests: sumGuests(completed),
      cancelledGroups: cancelled.length,
      cancelledGuests: sumGuests(cancelled),
    };
  }

  function getLocalDashboardData(date, time = "all", requestedPeriod = "") {
    const resolvedPeriod = requestedPeriod === "lunch" || requestedPeriod === "dinner"
      ? requestedPeriod
      : (time && time !== "all" ? getServicePeriod(time) : "lunch");
    const periodConfig = SERVICE_PERIODS[resolvedPeriod];
    const resolvedTime = time && time !== "all" ? time : "all";

    const reservations = readAllLocalReservations()
      .filter((item) => item.date === date)
      .sort((a, b) => a.time.localeCompare(b.time) || a.id - b.id);

    const occupying = reservations
      .filter((item) => isBlockingStatus(item.status))
      .filter((item) => (resolvedTime === "all" ? overlapsPeriod(item.time, periodConfig) : isOccupiedAt(item.time, resolvedTime)));

    const activeHolds = readAllLocalWaitlist()
      .filter((h) => h.date === date && h.status === "offered" && h.holdTableId)
      .filter((h) => (resolvedTime === "all" ? overlapsPeriod(h.time, periodConfig) : isOccupiedAt(h.time, resolvedTime)));

    const occupancyMap = new Map();
    for (const item of occupying) {
      for (const tableId of item.tables) {
        const current = occupancyMap.get(tableId);
        if (!current || (current.item.status !== "seated" && item.status === "seated")) {
          occupancyMap.set(tableId, { kind: "reservation", item });
        }
      }
    }
    for (const hold of activeHolds) {
      if (!occupancyMap.has(hold.holdTableId)) {
        occupancyMap.set(hold.holdTableId, { kind: "hold", item: hold });
      }
    }

    const tables = TABLE_INVENTORY.map((table) => {
      const entry = occupancyMap.get(table.id) ?? null;
      if (!entry) return { ...table, state: "available", reserved: false, reservation: null, hold: null };
      if (entry.kind === "hold") {
        const h = entry.item;
        return {
          ...table,
          state: "held",
          reserved: true,
          reservation: null,
          hold: { id: h.id, code: h.code, time: h.time, guestCount: h.guestCount, guestName: h.guestName, phone: h.phone, holdExpiresTime: h.holdExpiresTime },
        };
      }
      const a = entry.item;
      return {
        ...table,
        state: a.status,
        reserved: true,
        hold: null,
        reservation: {
          id: a.id,
          code: a.code,
          time: a.time,
          endTime: a.endTime,
          expectedEndTime: a.expectedEndTime,
          guestCount: a.guestCount,
          guestName: a.guestName,
          phone: a.phone,
          status: a.status,
          seatedTime: a.seatedTime,
          tables: a.tables,
        },
      };
    });

    const lunchReservations = reservations.filter((item) => item.period === "lunch");
    const dinnerReservations = reservations.filter((item) => item.period === "dinner");
    const periodReservations = resolvedPeriod === "lunch" ? lunchReservations : dinnerReservations;
    const nextUpcoming = periodReservations.find((item) => item.status === "reserved")
      ?? reservations.find((item) => item.status === "reserved")
      ?? null;

    const waitlistForDate = readAllLocalWaitlist()
      .filter((w) => w.date === date)
      .map((w) => ({ ...w, position: getLocalWaitlistPosition(w) }))
      .sort((a, b) => a.time.localeCompare(b.time) || a.tableCapacity - b.tableCapacity || a.id - b.id);

    const availableTables = tables.filter((t) => t.state === "available");
    const reservedTables = tables.filter((t) => t.state === "reserved");
    const heldTables = tables.filter((t) => t.state === "held");
    const seatedTables = tables.filter((t) => t.state === "seated");

    const allRes = readAllLocalReservations();
    const pendingReminders = allRes
      .filter((r) => r.status === "reserved" && !r.remindedAt)
      .map((r) => ({
        reservationCode: r.code,
        triggerAtMs: localDateTimeToMs(r.date, r.time, 0) - REMINDER_LEAD_MINUTES * 60_000,
      }))
      .map((x) => ({ ...x, triggerTimeLabel: msToLocalDateTime(x.triggerAtMs).label }))
      .sort((a, b) => a.triggerAtMs - b.triggerAtMs);

    const waitingItems = readAllLocalWaitlist().filter((w) => w.status === "waiting");

    return {
      date,
      period: resolvedPeriod,
      time: resolvedTime,
      clock: getLocalClock(),
      reservations,
      waitlist: waitlistForDate,
      notifications: readAllLocalNotifications(),
      periods: {
        lunch: { ...SERVICE_PERIODS.lunch, reservations: lunchReservations, summary: summarizeReservations(lunchReservations) },
        dinner: { ...SERVICE_PERIODS.dinner, reservations: dinnerReservations, summary: summarizeReservations(dinnerReservations) },
      },
      summary: {
        day: summarizeReservations(reservations),
        period: summarizeReservations(periodReservations),
        tables: {
          totalTables: tables.length,
          availableTables: availableTables.length,
          reservedTables: reservedTables.length,
          heldTables: heldTables.length,
          seatedTables: seatedTables.length,
          occupiedTables: reservedTables.length + heldTables.length + seatedTables.length,
          fourOccupied: tables.filter((t) => t.capacity === 4 && t.state !== "available").length,
          fourTotal: 6,
          twoOccupied: tables.filter((t) => t.capacity === 2 && t.state !== "available").length,
          twoTotal: 6,
          availableSeats: availableTables.reduce((sum, t) => sum + t.capacity, 0),
          totalSeats: tables.reduce((sum, t) => sum + t.capacity, 0),
        },
        nextUpcoming,
      },
      structures: {
        queueCount: waitingItems.length,
        reminderHeapRawSize: pendingReminders.length,
        reminderPendingCount: pendingReminders.length,
        nextReminder: pendingReminders[0] ?? null,
        bookingHashSize: allRes.length,
        phoneHashSize: new Set(allRes.map((r) => r.phone)).size,
        waitlistHashSize: readAllLocalWaitlist().length,
      },
      tables,
    };
  }

  function updateLocalReservationStatus(id, nextStatus) {
    if (!RESERVATION_STATUSES.includes(nextStatus)) throw new Error("不支援的訂位狀態。");
    const list = readAllLocalReservations();
    const index = list.findIndex((item) => item.id === Number(id));
    if (index < 0) throw new Error("找不到這筆訂位資料。");

    const existing = list[index];
    if (!isBlockingStatus(existing.status) && isBlockingStatus(nextStatus)) {
      const freeIds = new Set(availableLocalInventory(existing.date, existing.time, existing.id).map((t) => t.id));
      if (!existing.tables.every((tableId) => freeIds.has(tableId))) {
        throw new Error("原桌位已被其他訂位使用，無法恢復。");
      }
    }

    const nowIso = new Date().toISOString();
    let seatedAt = existing.seatedAt;
    let completedAt = existing.completedAt;
    if (nextStatus === "reserved") {
      seatedAt = null;
      completedAt = null;
    } else if (nextStatus === "seated") {
      seatedAt = seatedAt || nowIso;
      completedAt = null;
    } else if (nextStatus === "completed") {
      seatedAt = seatedAt || nowIso;
      completedAt = nowIso;
    } else if (nextStatus === "cancelled") {
      completedAt = nowIso;
    }

    const wasBlocking = isBlockingStatus(existing.status);
    const updated = normalizeReservation({ ...existing, status: nextStatus, seatedAt, completedAt });
    list[index] = updated;
    writeAllLocalReservations(list, { type: "reservation_updated", reservation: updated });

    if (wasBlocking && (nextStatus === "cancelled" || nextStatus === "completed")) {
      for (const tid of updated.tables) offerLocalFreedTable(updated.date, updated.time, tid);
    }
    return { reservation: updated };
  }

  function createLocalReservation(draft, selectedPlan, specificTableId = null) {
    if (!selectedPlan) return null;
    const freeTables = availableLocalInventory(draft.date, draft.time);
    const plans = enumeratePlans(freeTables, draft.guestCount);
    const plan = plans.find((c) => c.fourTables === selectedPlan.fourTables && c.twoTables === selectedPlan.twoTables);
    if (!plan) return null;

    let tables;
    if (specificTableId && plan.tableCount === 1 && freeTables.some((t) => t.id === specificTableId)) {
      tables = [specificTableId];
    } else {
      tables = [
        ...freeTables.filter((t) => t.capacity === 4).slice(0, plan.fourTables),
        ...freeTables.filter((t) => t.capacity === 2).slice(0, plan.twoTables),
      ].map((t) => t.id);
    }
    if (tables.length !== plan.tableCount) return null;

    const list = readAllLocalReservations();
    const nextId = list.reduce((max, item) => Math.max(max, item.id), 0) + 1;
    const created = normalizeReservation({
      id: nextId,
      code: `R${pad4(nextId)}`,
      date: draft.date,
      time: draft.time,
      guestCount: draft.guestCount,
      guestName: draft.guestName || "顧客",
      phone: normalizePhone(draft.phone) || draft.phone,
      tables,
      status: "reserved",
      seatedAt: null,
      completedAt: null,
      remindedAt: null,
      createdAt: new Date().toISOString(),
    });
    list.push(created);
    writeAllLocalReservations(list, { type: "reservation_created", reservation: created });
    return created;
  }

  function joinLocalWaitlist({ date, time, guestCount, guestName, phone }) {
    const cap = guestCount <= 2 ? 2 : (guestCount <= 4 ? 4 : null);
    if (!cap) return null;
    const list = readAllLocalWaitlist();
    const nextId = list.reduce((max, item) => Math.max(max, item.id), 0) + 1;
    const created = normalizeWaitlist({
      id: nextId,
      code: `W${pad4(nextId)}`,
      date,
      time,
      tableCapacity: cap,
      guestCount,
      guestName: guestName || "顧客",
      phone: normalizePhone(phone) || phone,
      status: "waiting",
      createdAt: new Date().toISOString(),
    });
    list.push(created);
    writeAllLocalWaitlist(list, { type: "reservation_updated" });
    return { item: created, position: getLocalWaitlistPosition(created) };
  }

  function confirmLocalWaitlist(code) {
    const targetCode = String(code).trim().toUpperCase();
    const list = readAllLocalWaitlist();
    const idx = list.findIndex((w) => w.code === targetCode);
    if (idx < 0) throw new Error("找不到此候補編號。");
    const waiter = list[idx];
    if (waiter.status !== "offered") throw new Error("此候補目前不在保留等待確認狀態。");
    if (waiter.holdExpiresAtMs && getLocalClock().ms > waiter.holdExpiresAtMs) {
      processLocalDueEvents();
      throw new Error("候補保留已超過 10 分鐘時限。");
    }

    const heldTable = waiter.holdTableId;
    list[idx] = normalizeWaitlist({ ...waiter, status: "confirmed", holdTableId: null, holdExpiresAtMs: null });
    writeAllLocalWaitlist(list);

    const plan = waiter.tableCapacity === 2
      ? { fourTables: 0, twoTables: 1, tableCount: 1, capacity: 2 }
      : { fourTables: 1, twoTables: 0, tableCount: 1, capacity: 4 };
    const reservation = createLocalReservation(waiter, plan, heldTable);
    addLocalNotification({
      kind: "waitlist_confirmed",
      targetCode: reservation.code,
      guestName: reservation.guestName,
      phone: reservation.phone,
      message: `候補遞補成功！${waiter.guestName}（${waiter.code}）已確認 ${shortDate(reservation.date)} ${reservation.time} 的 ${waiter.tableCapacity} 人桌，訂位編號 ${reservation.code}。`,
    });
    return { reservation, waitlist: list[idx] };
  }

  function declineLocalWaitlist(code) {
    const targetCode = String(code).trim().toUpperCase();
    const list = readAllLocalWaitlist();
    const idx = list.findIndex((w) => w.code === targetCode);
    if (idx < 0) throw new Error("找不到此候補編號。");
    const waiter = list[idx];
    const freed = waiter.holdTableId;
    list[idx] = normalizeWaitlist({ ...waiter, status: "cancelled", holdTableId: null, holdExpiresAtMs: null });
    writeAllLocalWaitlist(list, { type: "reservation_updated" });
    if (freed) offerLocalFreedTable(waiter.date, waiter.time, freed);
    return { waitlist: list[idx] };
  }

  function cancelLocalWaitlist(code) {
    return declineLocalWaitlist(code);
  }

  function lookupLocal(rawQuery) {
    const q = String(rawQuery || "").trim().toUpperCase();
    const reservations = readAllLocalReservations();
    const waitlists = readAllLocalWaitlist().map((w) => ({ ...w, position: getLocalWaitlistPosition(w) }));
    const rMatch = /^R0*(\d+)$/u.exec(q) || /^#(\d+)$/u.exec(q);
    if (rMatch) {
      const code = `R${pad4(Number(rMatch[1]))}`;
      return { type: "code_reservation", code, reservation: reservations.find((r) => r.code === code) ?? null };
    }
    const wMatch = /^W0*(\d+)$/u.exec(q);
    if (wMatch) {
      const code = `W${pad4(Number(wMatch[1]))}`;
      const w = waitlists.find((item) => item.code === code) ?? null;
      return { type: "code_waitlist", code, waitlist: w, position: w?.position ?? null };
    }
    const phone = normalizePhone(rawQuery);
    if (phone) {
      return {
        type: "phone",
        phone,
        reservations: reservations.filter((r) => r.phone === phone),
        waitlists: waitlists.filter((w) => w.phone === phone),
      };
    }
    return { type: "not_found", query: rawQuery };
  }

  // Standalone browser chat engine for GitHub Pages mode
  function parseNumber(value) {
    if (/^\d+$/u.test(value)) return Number(value);
    if (!value) return null;
    if (value === "十") return 10;
    if (value.includes("十")) {
      const [tens, ones = ""] = value.split("十");
      const tensVal = !tens || tens === "十" ? 1 : NUMBER_WORDS.get(tens);
      const onesVal = ones ? NUMBER_WORDS.get(ones) : 0;
      if (tensVal === undefined || onesVal === undefined) return null;
      return tensVal * 10 + onesVal;
    }
    return value.length === 1 ? (NUMBER_WORDS.get(value) ?? null) : null;
  }

  function shiftDate(date, days) {
    const shifted = new Date(`${date}T00:00:00.000Z`);
    shifted.setUTCDate(shifted.getUTCDate() + days);
    return shifted.toISOString().slice(0, 10);
  }

  function validDate(year, month, day) {
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  function dateWithoutYear(month, day, current) {
    const y = Number(current.slice(0, 4));
    const thisYear = validDate(y, month, day);
    if (!thisYear || thisYear >= current) return thisYear;
    return validDate(y + 1, month, day);
  }

  function parseLocalDate(text) {
    const current = localToday();
    if (/今天|今日/u.test(text)) return { value: current };
    if (/後天|后天/u.test(text)) return { value: shiftDate(current, 2) };
    if (/明天|明日/u.test(text)) return { value: shiftDate(current, 1) };
    let m = /(20\d{2})\s*(?:年|[./-])\s*(\d{1,2})\s*(?:月|[./-])\s*(\d{1,2})\s*日?/u.exec(text);
    if (m) {
      const v = validDate(Number(m[1]), Number(m[2]), Number(m[3]));
      return v ? { value: v } : { invalid: true };
    }
    m = /(?<!\d)(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,3})\s*日/u.exec(text);
    if (m) {
      const month = parseNumber(m[1]);
      const day = parseNumber(m[2]);
      if (month === null || day === null) return { invalid: true };
      const v = dateWithoutYear(month, day, current);
      return v ? { value: v } : { invalid: true };
    }
    m = /(?<!\d)(\d{1,2})[/-](\d{1,2})(?!\d)/u.exec(text);
    if (m) {
      const v = dateWithoutYear(Number(m[1]), Number(m[2]), current);
      return v ? { value: v } : { invalid: true };
    }
    return null;
  }

  function parseLocalClock(text) {
    const period = /(凌晨|早上|上午|中午|午餐|午間|下午|晚上|晚餐|晚間)/u.exec(text)?.[1] ?? "";
    const isEvening = ["下午", "晚上", "晚餐", "晚間"].includes(period);
    const isNoon = ["中午", "午餐", "午間"].includes(period);
    const isMorning = ["上午", "早上", "凌晨"].includes(period);
    const clock = /(?:凌晨|早上|上午|中午|午餐|午間|下午|晚上|晚餐|晚間)?\s*(\d{1,2})[:：](\d{2})/u.exec(text);
    if (clock) {
      let hour = Number(clock[1]);
      const minute = Number(clock[2]);
      if (hour > 23 || minute > 59) return { invalid: true };
      if (isEvening && hour < 12) hour += 12;
      if (isNoon && hour < 11) hour += 12;
      if (isMorning && hour === 12) hour = 0;
      if (!period && hour >= 1 && hour <= 10) return { ambiguous: true };
      return { value: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
    }
    const wp = "零〇一二兩两三四五六七八九十";
    const t = new RegExp(`(?:凌晨|早上|上午|中午|午餐|午間|下午|晚上|晚餐|晚間)?\\s*(\\d{1,2}|[${wp}]{1,3})\\s*(?:點|点|時|时)(?:\\s*(半|\\d{1,2}|[${wp}]{1,3})\\s*分?)?`, "u").exec(text);
    if (!t) return null;
    let hour = parseNumber(t[1]);
    const minute = t[2] === "半" ? 30 : (t[2] ? parseNumber(t[2]) : 0);
    if (hour === null || minute === null || hour > 23 || minute > 59) return { invalid: true };
    if (isEvening && hour < 12) hour += 12;
    if (isNoon && hour < 11) hour += 12;
    if (isMorning && hour === 12) hour = 0;
    if (!period && hour >= 1 && hour <= 10) return { ambiguous: true };
    return { value: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
  }

  function parseLocalPartySize(text) {
    const combo = /(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,2})\s*大\s*(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,2})\s*小/u.exec(text);
    if (combo) {
      const a = parseNumber(combo[1]);
      const k = parseNumber(combo[2]);
      if (a !== null && k !== null) return a + k;
    }
    const m = /(?:共|總共|總計|人數)?\s*(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,3})\s*(?:位|人|名|個人)/u.exec(text);
    return m ? parseNumber(m[1]) : null;
  }

  function parseLocalPhone(text) {
    const matches = [
      ...(text.match(/(?<!\d)\+?886[- ]?9\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/gu) ?? []),
      ...(text.match(/(?<!\d)09\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/gu) ?? []),
      ...(text.match(/(?<!\d)0[2-8]\d?[- ]?\d{3,4}[- ]?\d{4}(?!\d)/gu) ?? []),
    ];
    for (const candidate of matches) {
      const p = normalizePhone(candidate);
      if (p) return p;
    }
    return null;
  }

  function parseLocalName(text) {
    const labeled = /(?:姓名|訂位人|我是|我叫)\s*[:：]?\s*([^\s,，。；;!！]{1,16})/u.exec(text);
    if (labeled) return labeled[1];
    const testPattern = /(?:^|[\s,，。])(測試\d{1,2}|P0?\d{1,2})(?=[\s,，。]|$)/iu.exec(text);
    return testPattern ? testPattern[1] : "";
  }

  function readDrafts() {
    try { return JSON.parse(localStorage.getItem(DRAFTS_KEY) || "{}"); } catch { return {}; }
  }

  function saveDraftFor(userId, state) {
    const all = readDrafts();
    if (!state) delete all[userId];
    else all[userId] = state;
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(all));
  }

  function handleLocalChat(userId, message) {
    const started = performance.now();
    const text = message.trim();
    const reply = (body, reservation = null) => ({
      text: body,
      reservation,
      clock: getLocalClock(),
      meta: { engine: "browser-demo", model: null },
      elapsedMs: Math.max(1, Math.round(performance.now() - started)),
    });

    const tm = /^(?:設定模擬時間|設定時間|\/time)\s+(.+)$/iu.exec(text);
    if (tm) {
      const fm = /(20\d{2})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2})[:：](\d{2})/u.exec(tm[1]);
      if (fm) {
        const d = validDate(Number(fm[1]), Number(fm[2]), Number(fm[3]));
        const t = `${String(Number(fm[4])).padStart(2, "0")}:${fm[5]}`;
        localStorage.setItem(CLOCK_KEY, `${d} ${t}`);
        processLocalDueEvents();
        emitLocalEvent({ type: "clock_updated" });
        return reply(`已設定模擬時間為 ${d} ${t}。`);
      }
    }

    const qm = /^(?:查詢|查)\s*[:：]?\s*(.+)$/iu.exec(text);
    if (qm) {
      const res = lookupLocal(qm[1]);
      if (res.type === "code_reservation") {
        return reply(res.reservation ? `編號 ${res.reservation.code}｜${res.reservation.date} ${res.reservation.time}｜${res.reservation.guestCount} 位｜${res.reservation.tables.map(tableLabel).join("、")}｜${res.reservation.status}` : `查無編號 ${res.code} 的訂位資料。`);
      }
      if (res.type === "code_waitlist") {
        return reply(res.waitlist ? `候補 ${res.waitlist.code}｜${res.waitlist.date} ${res.waitlist.time}｜${res.waitlist.position ? `第 ${res.waitlist.position} 位` : res.waitlist.status}` : `查無候補編號 ${res.code}。`);
      }
      if (res.type === "phone") {
        if (!res.reservations.length && !res.waitlists.length) return reply(`查無電話 ${res.phone} 的資料。`);
        return reply([...res.reservations.map((r) => `${r.code} ${r.date} ${r.time} (${r.guestCount}位)`), ...res.waitlists.map((w) => `${w.code} 候補 第${w.position ?? "-"}位`)].join("\n"));
      }
      return reply(`查無「${qm[1]}」資料。`);
    }

    const cm = /^取消\s*[:：]?\s*([RW]\d{1,5}|#\d{1,5})$/iu.exec(text);
    if (cm) {
      const target = cm[1].toUpperCase();
      if (target.startsWith("W")) {
        declineLocalWaitlist(target);
        return reply(`已取消候補 ${target}。`);
      }
      const res = lookupLocal(target);
      if (!res.reservation) return reply(`查無編號 ${target}。`);
      updateLocalReservationStatus(res.reservation.id, "cancelled");
      return reply(`已取消訂位 ${res.reservation.code}。`);
    }

    const state = readDrafts()[userId] || { draft: { date: "", time: "", guestCount: null, guestName: "", phone: "", planOptions: [], pendingKind: "", duplicateConfirmed: false }, awaitingConfirmation: false };
    const draft = { ...state.draft };

    if (state.awaitingConfirmation) {
      if (/^(確認|好|可以|候補|要|ok|yes)$/iu.test(text)) {
        if (draft.pendingKind === "waitlist") {
          const joined = joinLocalWaitlist(draft);
          saveDraftFor(userId, null);
          return reply(`已為您登記候補！編號 ${joined.item.code}，您目前是第 ${joined.position} 位候補。`);
        }
        if (draft.pendingKind === "duplicate") {
          draft.pendingKind = "";
          draft.duplicateConfirmed = true;
        } else if (draft.planOptions?.length) {
          const created = createLocalReservation(draft, draft.planOptions[0]);
          saveDraftFor(userId, null);
          return reply(created ? `訂位完成！編號 ${created.code}` : "座位已被訂走。", created);
        }
      } else if (/^(取消|不要|放棄)$/iu.test(text)) {
        saveDraftFor(userId, null);
        return reply("已取消這次操作。");
      }
    }

    const d = parseLocalDate(text);
    const t = parseLocalClock(text);
    const g = parseLocalPartySize(text);
    const p = parseLocalPhone(text);
    const n = parseLocalName(text);

    if (d?.value) draft.date = d.value;
    if (t?.value) draft.time = t.value;
    if (g !== null) draft.guestCount = g;
    if (p) draft.phone = p;
    if (n) draft.guestName = n;

    if (!draft.date) { saveDraftFor(userId, { draft, awaitingConfirmation: false }); return reply("請問想預約哪一天？"); }
    if (!draft.time) { saveDraftFor(userId, { draft, awaitingConfirmation: false }); return reply("請問想預約幾點？中午 11:30–13:00、晚上 17:00–18:30。"); }
    if (!isWithinHours(draft.time)) { draft.time = ""; saveDraftFor(userId, { draft, awaitingConfirmation: false }); return reply(`時間不在營業時段內。\n${RESTAURANT_INFO}`); }
    if (!draft.guestCount) { saveDraftFor(userId, { draft, awaitingConfirmation: false }); return reply("請問幾位用餐？"); }
    if (!draft.phone) { saveDraftFor(userId, { draft, awaitingConfirmation: false }); return reply("請提供聯絡電話。"); }

    if (!draft.duplicateConfirmed) {
      const overlap = readAllLocalReservations().find((r) => r.phone === draft.phone && r.date === draft.date && isBlockingStatus(r.status) && conflictsWithWindow(r.time, draft.time));
      if (overlap) {
        draft.pendingKind = "duplicate";
        saveDraftFor(userId, { draft, awaitingConfirmation: true });
        return reply(`這支電話在 ${shortDate(draft.date)} 已有 ${overlap.time} 的訂位（${overlap.code}，${overlap.guestCount} 人），和這次 ${draft.time} 的時間重疊，請問是重複訂位嗎？\n要再訂一筆請回覆「確認」；不需要請回覆「取消」。`);
      }
    }

    const plans = enumeratePlans(availableLocalInventory(draft.date, draft.time), draft.guestCount);
    if (plans.length === 0) {
      draft.pendingKind = "waitlist";
      saveDraftFor(userId, { draft, awaitingConfirmation: true });
      return reply(`不好意思，${shortDate(draft.date)} ${draft.time} 目前客滿，要不要登記候補？回覆「確認」即可登記。`);
    }

    const created = createLocalReservation(draft, plans[0]);
    saveDraftFor(userId, null);
    return reply(`訂位完成！編號 ${created.code}（${created.date} ${created.time}，${created.guestCount} 位，${created.tables.map(tableLabel).join("、")}）`, created);
  }

  // Connection mode & remote/same-origin API client
  function isStaticHost() {
    return window.location.protocol === "file:" || window.location.hostname.endsWith(".github.io");
  }

  function normalizeBaseUrl(raw) {
    let text = String(raw || "").trim();
    if (!text) return "";
    if (!/^https?:\/\//iu.test(text)) {
      text = /^(?:localhost|127\.0\.0\.1)(?::|\/|$)/iu.test(text) ? `http://${text}` : `https://${text}`;
    }
    try { return new URL(text).origin; } catch { return text.replace(/\/+$/u, ""); }
  }

  function getConnectionConfig() {
    return {
      url: normalizeBaseUrl(localStorage.getItem(URL_KEY)),
      password: sessionStorage.getItem(PASS_KEY) || "",
    };
  }

  function saveConnectionConfig({ url, password }) {
    const cleanUrl = normalizeBaseUrl(url);
    if (cleanUrl) localStorage.setItem(URL_KEY, cleanUrl);
    else localStorage.removeItem(URL_KEY);
    if (password) sessionStorage.setItem(PASS_KEY, password);
    else sessionStorage.removeItem(PASS_KEY);
  }

  function clearConnectionConfig() {
    localStorage.removeItem(URL_KEY);
    sessionStorage.removeItem(PASS_KEY);
  }

  function getMode() {
    const cfg = getConnectionConfig();
    if (cfg.url) return "remote";
    if (isStaticHost()) return "browser-local";
    return "same-origin";
  }

  function buildAuthHeader(password) {
    if (!password) return "";
    const bytes = new TextEncoder().encode(`owner:${password}`);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `Basic ${btoa(binary)}`;
  }

  function apiBase() {
    return getMode() === "remote" ? getConnectionConfig().url : "";
  }

  function apiHeaders(extra = {}) {
    const headers = { ...extra };
    if (getMode() === "remote") {
      const auth = buildAuthHeader(getConnectionConfig().password);
      if (auth) headers.Authorization = auth;
    }
    return headers;
  }

  async function apiRequest(path, options = {}) {
    const response = await fetch(`${apiBase()}${path}`, {
      cache: "no-store",
      ...options,
      headers: apiHeaders(options.headers || {}),
    });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 401) throw new Error("後台密碼錯誤或未填寫（請檢查連線設定中的 ADMIN_PASSWORD）。");
    if (!response.ok) throw new Error(payload.error || `請求失敗（HTTP ${response.status}）`);
    return payload;
  }

  async function fetchDashboard({ date, period, time }) {
    if (getMode() === "browser-local") return getLocalDashboardData(date, time || "all", period);
    const query = new URLSearchParams({ date, period, time: time || "all" });
    return apiRequest(`/api/reservations?${query}`);
  }

  async function createAdminBooking(payload) {
    if (getMode() === "browser-local") {
      const plans = enumeratePlans(availableLocalInventory(payload.date, payload.time), Number(payload.guestCount));
      if (plans.length === 0) {
        if (payload.joinWaitlistOnFull) return joinLocalWaitlist(payload);
        throw new Error("此時段對應桌型已客滿。");
      }
      return { reservation: createLocalReservation(payload, plans[0]) };
    }
    return apiRequest("/api/reservations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async function patchStatus(id, status) {
    if (getMode() === "browser-local") return updateLocalReservationStatus(id, status);
    return apiRequest(`/api/reservations/${encodeURIComponent(id)}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
  }

  async function waitlistAction(code, action) {
    if (getMode() === "browser-local") {
      if (action === "confirm") return confirmLocalWaitlist(code);
      if (action === "decline") return declineLocalWaitlist(code);
      return cancelLocalWaitlist(code);
    }
    return apiRequest(`/api/waitlist/${encodeURIComponent(code)}/${action}`, { method: "POST" });
  }

  async function lookupQuery(query) {
    if (getMode() === "browser-local") return lookupLocal(query);
    return apiRequest(`/api/lookup?${new URLSearchParams({ q: query })}`);
  }

  async function updateClock(payload) {
    if (getMode() === "browser-local") {
      if (payload.action === "reset") localStorage.setItem(CLOCK_KEY, "");
      else if (payload.action === "advance") {
        const next = msToLocalDateTime(getLocalClock().ms + Number(payload.minutes) * 60_000);
        localStorage.setItem(CLOCK_KEY, `${next.date} ${next.time}`);
      } else {
        localStorage.setItem(CLOCK_KEY, `${payload.date} ${payload.time}`);
      }
      const res = processLocalDueEvents();
      emitLocalEvent({ type: "clock_updated" });
      return { clock: res.clock, notifications: [] };
    }
    return apiRequest("/api/clock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async function resetAllData() {
    if (getMode() === "browser-local") {
      clearLocalData();
      return { ok: true, clock: getLocalClock() };
    }
    return apiRequest("/api/admin/reset", { method: "POST" });
  }

  async function sendChat(userId, message) {
    if (getMode() === "browser-local") return handleLocalChat(userId, message);
    return apiRequest("/api/test-chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, message }),
    });
  }

  async function fetchHealth() {
    if (getMode() === "browser-local") {
      return { ok: true, mode: "browser-local", clock: getLocalClock(), ai: { enabled: false, models: [] } };
    }
    const response = await fetch(`${apiBase()}/health`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function testRemoteConnection({ url, password }) {
    const cleanUrl = normalizeBaseUrl(url);
    if (!cleanUrl) throw new Error("請輸入後端伺服器網址，例如 https://xxxx.trycloudflare.com 或 http://localhost:3000");
    if (!/^https?:\/\//iu.test(cleanUrl)) throw new Error("後端網址須以 http:// 或 https:// 開頭。");
    const today = localToday();
    const auth = buildAuthHeader(password);
    let response;
    try {
      response = await fetch(`${cleanUrl}/api/reservations?date=${today}&period=lunch&time=all`, {
        cache: "no-store",
        headers: auth ? { Authorization: auth } : {},
      });
    } catch {
      throw new Error(`無法連上 ${cleanUrl}。請確認網址為目前 cloudflared 視窗顯示的 https://xxxx.trycloudflare.com，且本機伺服器仍在執行。`);
    }
    if (response.status === 401) throw new Error("已連上後端，但 ADMIN_PASSWORD 不正確。");
    if (!response.ok) throw new Error(`後端回應異常（HTTP ${response.status}）。`);
    return response.json();
  }

  function openLiveStream({ onConnected, onReservationCreated, onReservationUpdated, onNotificationCreated, onClockUpdated, onError }) {
    const mode = getMode();

    if (mode === "browser-local") {
      onConnected?.("GitHub Pages 獨立模式（同瀏覽器跨分頁即時同步）");
      const dispatch = (info) => {
        if (!info) return;
        if (info.type === "reservation_created" && info.reservation) onReservationCreated?.(info.reservation);
        else if (info.type === "notification_created" && info.notification) onNotificationCreated?.(info.notification);
        else if (info.type === "clock_updated") onClockUpdated?.();
        else onReservationUpdated?.(info.reservation ?? {});
      };
      const handleStorage = (event) => {
        if (event.key === EVENT_KEY && event.newValue) {
          try { dispatch(JSON.parse(event.newValue)); } catch {}
        }
      };
      const handleLocal = (event) => dispatch(event.detail);
      window.addEventListener("storage", handleStorage);
      window.addEventListener("restaurant-local-change", handleLocal);
      return () => {
        window.removeEventListener("storage", handleStorage);
        window.removeEventListener("restaurant-local-change", handleLocal);
      };
    }

    if (mode === "same-origin") {
      const events = new EventSource("/api/events");
      events.addEventListener("connected", () => onConnected?.("即時連線中"));
      events.addEventListener("reservation_created", (e) => onReservationCreated?.(JSON.parse(e.data)));
      events.addEventListener("reservation_updated", (e) => onReservationUpdated?.(JSON.parse(e.data)));
      events.addEventListener("notification_created", (e) => onNotificationCreated?.(JSON.parse(e.data)));
      events.addEventListener("clock_updated", (e) => onClockUpdated?.(JSON.parse(e.data)));
      events.onerror = () => onError?.();
      return () => events.close();
    }

    let closed = false;
    let controller = null;
    let reconnectTimer = null;

    async function connectRemoteSse() {
      if (closed) return;
      controller = new AbortController();
      try {
        const response = await fetch(`${apiBase()}/api/events`, {
          headers: apiHeaders({ Accept: "text/event-stream" }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        onConnected?.("遠端即時連線中");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            let eventName = "message";
            const dataLines = [];
            for (const line of frame.split(/\r?\n/u)) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n"));
              if (eventName === "reservation_created") onReservationCreated?.(parsed);
              else if (eventName === "reservation_updated") onReservationUpdated?.(parsed);
              else if (eventName === "notification_created") onNotificationCreated?.(parsed);
              else if (eventName === "clock_updated") onClockUpdated?.(parsed);
            } catch {}
          }
        }
      } catch {
        if (!closed) onError?.();
      }
      if (!closed) reconnectTimer = setTimeout(connectRemoteSse, 4000);
    }

    connectRemoteSse();
    return () => {
      closed = true;
      clearTimeout(reconnectTimer);
      controller?.abort();
    };
  }

  window.RestaurantBridge = {
    SERVICE_PERIODS,
    localToday,
    isStaticHost,
    getMode,
    getConnectionConfig,
    saveConnectionConfig,
    clearConnectionConfig,
    testRemoteConnection,
    fetchDashboard,
    createAdminBooking,
    patchStatus,
    waitlistAction,
    lookupQuery,
    updateClock,
    resetAllData,
    sendChat,
    fetchHealth,
    openLiveStream,
    seedDemoData,
    clearLocalData,
  };
})();
