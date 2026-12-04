import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.mjs";
import { FifoQueue, HashTable, MinHeap } from "./structures.mjs";

mkdirSync(path.dirname(config.databasePath), { recursive: true });

export const DINING_DURATION_MINUTES = 90;
export const REMINDER_LEAD_MINUTES = 60;
export const WAITLIST_HOLD_MINUTES = 10;

export const SERVICE_PERIODS = Object.freeze({
  lunch: Object.freeze({
    id: "lunch",
    label: "中午時段",
    open: "11:30",
    close: "14:30",
    lastSeating: "13:00",
    startMinutes: 11 * 60 + 30,
    endMinutes: 14 * 60 + 30,
    slots: Object.freeze(["11:30", "12:00", "12:30", "13:00", "13:30", "14:00"]),
    bookableSlots: Object.freeze(["11:30", "12:00", "12:30", "13:00"]),
  }),
  dinner: Object.freeze({
    id: "dinner",
    label: "晚上時段",
    open: "17:00",
    close: "20:00",
    lastSeating: "18:30",
    startMinutes: 17 * 60,
    endMinutes: 20 * 60,
    slots: Object.freeze(["17:00", "17:30", "18:00", "18:30", "19:00", "19:30"]),
    bookableSlots: Object.freeze(["17:00", "17:30", "18:00", "18:30"]),
  }),
});

export const RESERVATION_STATUSES = Object.freeze(["reserved", "seated", "completed", "cancelled"]);
export const WAITLIST_STATUSES = Object.freeze(["waiting", "offered", "confirmed", "cancelled", "expired"]);

export const database = new DatabaseSync(config.databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS conversations (
    line_user_id TEXT PRIMARY KEY,
    draft_json TEXT NOT NULL,
    awaiting_confirmation INTEGER NOT NULL DEFAULT 0,
    last_assistant_message TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reservations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL DEFAULT '',
    reservation_date TEXT NOT NULL,
    reservation_time TEXT NOT NULL,
    guest_count INTEGER NOT NULL,
    guest_name TEXT NOT NULL DEFAULT '顧客',
    phone TEXT NOT NULL,
    tables_json TEXT NOT NULL,
    line_user_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'reserved',
    seated_at TEXT,
    completed_at TEXT,
    reminded_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS reservations_by_date_time
    ON reservations(reservation_date, reservation_time);

  CREATE TABLE IF NOT EXISTS waitlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL DEFAULT '',
    wait_date TEXT NOT NULL,
    wait_time TEXT NOT NULL,
    table_capacity INTEGER NOT NULL,
    guest_count INTEGER NOT NULL,
    guest_name TEXT NOT NULL DEFAULT '顧客',
    phone TEXT NOT NULL,
    line_user_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'waiting',
    hold_table_id TEXT,
    hold_expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    target_code TEXT NOT NULL DEFAULT '',
    guest_name TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    line_user_id TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'recorded',
    event_time TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS webhook_events (
    event_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    received_at TEXT NOT NULL,
    completed_at TEXT
  );
`);

function ensureColumn(tableName, columnName, definition) {
  const cols = new Set(database.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
  if (!cols.has(columnName)) {
    database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

ensureColumn("reservations", "code", "TEXT NOT NULL DEFAULT ''");
ensureColumn("reservations", "guest_name", "TEXT NOT NULL DEFAULT '顧客'");
ensureColumn("reservations", "line_user_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("reservations", "status", "TEXT NOT NULL DEFAULT 'reserved'");
ensureColumn("reservations", "seated_at", "TEXT");
ensureColumn("reservations", "completed_at", "TEXT");
ensureColumn("reservations", "reminded_at", "TEXT");

function formatBookingCode(id) {
  return `R${String(id).padStart(4, "0")}`;
}

function formatWaitlistCode(id) {
  return `W${String(id).padStart(4, "0")}`;
}

// Backfill codes on any legacy rows that were inserted before `code` column existed.
for (const row of database.prepare("SELECT id, code FROM reservations").all()) {
  if (!row.code) {
    database.prepare("UPDATE reservations SET code = ? WHERE id = ?").run(formatBookingCode(row.id), row.id);
  }
}
for (const row of database.prepare("SELECT id, code FROM waitlist").all()) {
  if (!row.code) {
    database.prepare("UPDATE waitlist SET code = ? WHERE id = ?").run(formatWaitlistCode(row.id), row.id);
  }
}

const tableInventory = [
  ...Array.from({ length: 6 }, (_, index) => ({ id: `4-${index + 1}`, capacity: 4 })),
  ...Array.from({ length: 6 }, (_, index) => ({ id: `2-${index + 1}`, capacity: 2 })),
];

// Prepared SQLite statements (persistence only; all querying/ordering/scheduling uses explicit DS below).
const getConversationStatement = database.prepare(`
  SELECT draft_json, awaiting_confirmation, last_assistant_message
  FROM conversations WHERE line_user_id = ?
`);
const saveConversationStatement = database.prepare(`
  INSERT INTO conversations (line_user_id, draft_json, awaiting_confirmation, last_assistant_message, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(line_user_id) DO UPDATE SET
    draft_json = excluded.draft_json,
    awaiting_confirmation = excluded.awaiting_confirmation,
    last_assistant_message = excluded.last_assistant_message,
    updated_at = excluded.updated_at
`);
const deleteConversationStatement = database.prepare("DELETE FROM conversations WHERE line_user_id = ?");

const selectAllReservationsRawStatement = database.prepare(`
  SELECT id, code, reservation_date, reservation_time, guest_count, guest_name, phone, tables_json,
         line_user_id, status, seated_at, completed_at, reminded_at, created_at
  FROM reservations
`);
const insertReservationStatement = database.prepare(`
  INSERT INTO reservations (
    code, reservation_date, reservation_time, guest_count, guest_name, phone,
    tables_json, line_user_id, status, seated_at, completed_at, reminded_at, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL, NULL, ?)
`);
const updateReservationCodeStatement = database.prepare("UPDATE reservations SET code = ? WHERE id = ?");
const updateReservationStatusStatement = database.prepare(`
  UPDATE reservations SET status = ?, seated_at = ?, completed_at = ? WHERE id = ?
`);
const updateReservationRemindedStatement = database.prepare("UPDATE reservations SET reminded_at = ? WHERE id = ?");

const selectAllWaitlistRawStatement = database.prepare(`
  SELECT id, code, wait_date, wait_time, table_capacity, guest_count, guest_name, phone,
         line_user_id, status, hold_table_id, hold_expires_at, created_at, updated_at
  FROM waitlist
`);
const insertWaitlistStatement = database.prepare(`
  INSERT INTO waitlist (
    code, wait_date, wait_time, table_capacity, guest_count, guest_name, phone,
    line_user_id, status, hold_table_id, hold_expires_at, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, NULL, ?, ?)
`);
const updateWaitlistCodeStatement = database.prepare("UPDATE waitlist SET code = ? WHERE id = ?");
const updateWaitlistStateStatement = database.prepare(`
  UPDATE waitlist SET status = ?, hold_table_id = ?, hold_expires_at = ?, updated_at = ? WHERE id = ?
`);

const insertNotificationStatement = database.prepare(`
  INSERT INTO notifications (kind, target_code, guest_name, phone, line_user_id, message, delivery_status, event_time, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const selectRecentNotificationsStatement = database.prepare(`
  SELECT id, kind, target_code, guest_name, phone, line_user_id, message, delivery_status, event_time, created_at
  FROM notifications ORDER BY id DESC LIMIT 120
`);
const updateNotificationDeliveryStatement = database.prepare("UPDATE notifications SET delivery_status = ? WHERE id = ?");

const getAppStateStatement = database.prepare("SELECT value FROM app_state WHERE key = ?");
const setAppStateStatement = database.prepare(`
  INSERT INTO app_state (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value
`);

const claimEventStatement = database.prepare(`
  INSERT OR IGNORE INTO webhook_events (event_id, status, received_at)
  VALUES (?, 'processing', ?)
`);
const markEventDoneStatement = database.prepare(
  "UPDATE webhook_events SET status = 'done', completed_at = ? WHERE event_id = ?",
);

// --- Explicit In-Memory Data Structures ---
const bookingByCode = new HashTable(101);
const bookingsByPhone = new HashTable(101);
const bookingsByName = new HashTable(101);
const waitlistByCode = new HashTable(101);
const waitlistByPhone = new HashTable(101);
const waitlistByName = new HashTable(101);
const waitlistQueues = new Map(); // Key: `${date}|${time}|${tableCapacity}` -> FifoQueue<waitlistCode>
const reminderHeap = new MinHeap((a, b) => a.triggerAtMs - b.triggerAtMs || a.seq - b.seq);
const holdExpiryHeap = new MinHeap((a, b) => a.expiresAtMs - b.expiresAtMs || a.seq - b.seq);

let heapSequence = 0;

// --- Time & Formatting Helpers ---
export function normalizePhoneValue(value) {
  let digits = String(value ?? "").replace(/\D/gu, "");
  if (digits.startsWith("886")) digits = `0${digits.slice(3)}`;
  if (/^09\d{8}$/u.test(digits) || /^0[2-8]\d{7,9}$/u.test(digits)) return digits;
  return "";
}

export function formatPhoneDisplay(digits) {
  const clean = normalizePhoneValue(digits) || String(digits ?? "");
  if (/^09\d{8}$/u.test(clean)) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 7)}-${clean.slice(7)}`;
  }
  return clean;
}

function minutesFromTime(value) {
  const match = /^(\d{2}):(\d{2})$/u.exec(value || "");
  return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
}

function addMinutesToTime(value, deltaMinutes) {
  const minutes = minutesFromTime(value);
  if (Number.isNaN(minutes)) return "";
  const total = ((minutes + deltaMinutes) % (24 * 60) + (24 * 60)) % (24 * 60);
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function localDateTimeToMs(date, time, second = 0) {
  const dMatch = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date || "");
  const tMatch = /^(\d{2}):(\d{2})$/u.exec(time || "");
  if (!dMatch || !tMatch) return NaN;
  return Date.UTC(
    Number(dMatch[1]),
    Number(dMatch[2]) - 1,
    Number(dMatch[3]),
    Number(tMatch[1]),
    Number(tMatch[2]),
    second,
  );
}

export function msToLocalDateTime(ms) {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return {
    date: `${yyyy}-${mm}-${dd}`,
    time: `${hh}:${mi}`,
    label: `${yyyy}-${mm}-${dd} ${hh}:${mi}`,
  };
}

function realClockParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: config.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const timeStr = `${map.hour}:${map.minute}`;
  return {
    date: dateStr,
    time: timeStr,
    second: Number(map.second),
    label: `${dateStr} ${timeStr}`,
    ms: localDateTimeToMs(dateStr, timeStr, Number(map.second)),
    isSimulated: false,
  };
}

export function getCurrentClock() {
  const row = getAppStateStatement.get("simulated_now");
  const sim = row?.value?.trim() ?? "";
  const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/u.exec(sim);
  if (match) {
    return {
      date: match[1],
      time: match[2],
      second: 0,
      label: `${match[1]} ${match[2]}`,
      ms: localDateTimeToMs(match[1], match[2], 0),
      isSimulated: true,
    };
  }
  return realClockParts();
}

export function setSimulatedClock(date, time) {
  if (!date || !time) {
    setAppStateStatement.run("simulated_now", "");
  } else {
    setAppStateStatement.run("simulated_now", `${date} ${time}`);
  }
  return getCurrentClock();
}

export function advanceSimulatedClock(deltaMinutes) {
  const current = getCurrentClock();
  const next = msToLocalDateTime(current.ms + deltaMinutes * 60_000);
  return setSimulatedClock(next.date, next.time);
}

function formatLocalClock(isoString) {
  if (!isoString) return "";
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/u.test(isoString)) return isoString.slice(11, 16);
  const date = new Date(isoString);
  if (Number.isNaN(date.valueOf())) return "";
  return realClockParts(date).time;
}

export function getServicePeriod(time) {
  const minutes = minutesFromTime(time);
  if (Number.isNaN(minutes)) return "lunch";
  return minutes < 15 * 60 ? "lunch" : "dinner";
}

export function isWithinReservationHours(time) {
  const totalMinutes = minutesFromTime(time);
  if (Number.isNaN(totalMinutes)) return false;
  return (totalMinutes >= 11 * 60 + 30 && totalMinutes <= 13 * 60)
    || (totalMinutes >= 17 * 60 && totalMinutes <= 18 * 60 + 30);
}

export function isBlockingStatus(status) {
  return status === "reserved" || status === "seated";
}

export function conflictsWithWindow(timeA, timeB) {
  const startA = minutesFromTime(timeA);
  const startB = minutesFromTime(timeB);
  if (Number.isNaN(startA) || Number.isNaN(startB)) return false;
  return Math.abs(startA - startB) < DINING_DURATION_MINUTES;
}

export function conflictsWithReservation(reservation, candidateTime) {
  return conflictsWithWindow(reservation.time, candidateTime);
}

export function isOccupiedAt(reservation, selectedTime) {
  const start = minutesFromTime(reservation.time);
  const selected = minutesFromTime(selectedTime);
  if (Number.isNaN(start) || Number.isNaN(selected)) return false;
  return start <= selected && selected < start + DINING_DURATION_MINUTES;
}

function overlapsPeriod(time, periodConfig) {
  const start = minutesFromTime(time);
  if (Number.isNaN(start)) return false;
  return start < periodConfig.endMinutes && periodConfig.startMinutes < start + DINING_DURATION_MINUTES;
}

export function tableName(id) {
  const [capacity, number] = String(id).split("-");
  return `${capacity} 人桌 ${number}`;
}

function shortDateLabel(date) {
  const [, month, day] = date.split("-");
  return `${Number(month)}/${Number(day)}`;
}

// --- Record Mappers & Hash Table Indexing ---
function mapReservationRow(row) {
  const status = RESERVATION_STATUSES.includes(row.status) ? row.status : "reserved";
  const seatedTime = formatLocalClock(row.seated_at);
  const endTime = addMinutesToTime(row.reservation_time, DINING_DURATION_MINUTES);
  const expectedEndTime = status === "seated" && seatedTime
    ? addMinutesToTime(seatedTime, DINING_DURATION_MINUTES)
    : endTime;
  const code = row.code || formatBookingCode(row.id);
  const phone = normalizePhoneValue(row.phone) || row.phone;

  return {
    id: Number(row.id),
    code,
    date: row.reservation_date,
    time: row.reservation_time,
    endTime,
    expectedEndTime,
    period: getServicePeriod(row.reservation_time),
    guestCount: Number(row.guest_count),
    guestName: row.guest_name || "顧客",
    phone,
    tables: JSON.parse(row.tables_json),
    lineUserId: row.line_user_id || "",
    status,
    seatedAt: row.seated_at ?? null,
    seatedTime,
    completedAt: row.completed_at ?? null,
    remindedAt: row.reminded_at ?? null,
    createdAt: row.created_at,
  };
}

function mapWaitlistRow(row) {
  const status = WAITLIST_STATUSES.includes(row.status) ? row.status : "waiting";
  const code = row.code || formatWaitlistCode(row.id);
  const phone = normalizePhoneValue(row.phone) || row.phone;
  const expiresAtMs = row.hold_expires_at ? Number(row.hold_expires_at) : null;
  const holdExpiresLabel = expiresAtMs ? msToLocalDateTime(expiresAtMs).time : "";

  return {
    id: Number(row.id),
    code,
    date: row.wait_date,
    time: row.wait_time,
    period: getServicePeriod(row.wait_time),
    tableCapacity: Number(row.table_capacity),
    guestCount: Number(row.guest_count),
    guestName: row.guest_name || "顧客",
    phone,
    lineUserId: row.line_user_id || "",
    status,
    holdTableId: row.hold_table_id || null,
    holdExpiresAtMs: expiresAtMs,
    holdExpiresTime: holdExpiresLabel,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function waitlistQueueKey(date, time, tableCapacity) {
  return `${date}|${time}|${tableCapacity}`;
}

function getOrCreateQueue(date, time, tableCapacity) {
  const key = waitlistQueueKey(date, time, tableCapacity);
  let queue = waitlistQueues.get(key);
  if (!queue) {
    queue = new FifoQueue();
    waitlistQueues.set(key, queue);
  }
  return queue;
}

function appendToPhoneBucket(hashTable, phone, entry) {
  const key = normalizePhoneValue(phone) || phone;
  if (!key) return;
  let bucket = hashTable.get(key);
  if (!bucket) {
    bucket = [];
    hashTable.set(key, bucket);
  }
  const existingIdx = bucket.findIndex((item) => item.id === entry.id);
  if (existingIdx >= 0) bucket[existingIdx] = entry;
  else bucket.push(entry);
}

function appendToNameBucket(hashTable, name, entry) {
  const key = String(name ?? "").trim().toUpperCase();
  if (!key || key === "顧客") return;
  let bucket = hashTable.get(key);
  if (!bucket) {
    bucket = [];
    hashTable.set(key, bucket);
  }
  const existingIdx = bucket.findIndex((item) => item.id === entry.id);
  if (existingIdx >= 0) bucket[existingIdx] = entry;
  else bucket.push(entry);
}

function scheduleReminderFor(reservation) {
  if (reservation.status !== "reserved" || reservation.remindedAt) return;
  const diningMs = localDateTimeToMs(reservation.date, reservation.time, 0);
  if (Number.isNaN(diningMs)) return;
  const triggerAtMs = diningMs - REMINDER_LEAD_MINUTES * 60_000;
  heapSequence += 1;
  reminderHeap.push({
    reservationCode: reservation.code,
    triggerAtMs,
    triggerTimeLabel: msToLocalDateTime(triggerAtMs).label,
    seq: heapSequence,
  });
}

function scheduleHoldExpiryFor(waitlistItem) {
  if (waitlistItem.status !== "offered" || !waitlistItem.holdExpiresAtMs) return;
  heapSequence += 1;
  holdExpiryHeap.push({
    waitlistCode: waitlistItem.code,
    expiresAtMs: waitlistItem.holdExpiresAtMs,
    expiresLabel: msToLocalDateTime(waitlistItem.holdExpiresAtMs).label,
    seq: heapSequence,
  });
}

function indexReservation(reservation, scheduleReminder = true) {
  bookingByCode.set(reservation.code.toUpperCase(), reservation);
  appendToPhoneBucket(bookingsByPhone, reservation.phone, reservation);
  appendToNameBucket(bookingsByName, reservation.guestName, reservation);
  if (scheduleReminder) scheduleReminderFor(reservation);
}

function indexWaitlist(item, enqueueWaiting = true) {
  waitlistByCode.set(item.code.toUpperCase(), item);
  appendToPhoneBucket(waitlistByPhone, item.phone, item);
  appendToNameBucket(waitlistByName, item.guestName, item);
  if (enqueueWaiting && item.status === "waiting") {
    getOrCreateQueue(item.date, item.time, item.tableCapacity).enqueue(item.code);
  }
  if (item.status === "offered" && item.holdExpiresAtMs) {
    scheduleHoldExpiryFor(item);
  }
}

export function rebuildDataStructures() {
  bookingByCode.clear();
  bookingsByPhone.clear();
  bookingsByName.clear();
  waitlistByCode.clear();
  waitlistByPhone.clear();
  waitlistByName.clear();
  waitlistQueues.clear();
  reminderHeap.clear();
  holdExpiryHeap.clear();
  heapSequence = 0;

  const reservationRows = selectAllReservationsRawStatement.all();
  for (const row of reservationRows) {
    indexReservation(mapReservationRow(row), true);
  }

  // Sort in JS by insertion id when rebuilding FIFO queues after process restart (without SQL ORDER BY).
  const waitlistRows = selectAllWaitlistRawStatement.all().sort((a, b) => Number(a.id) - Number(b.id));
  for (const row of waitlistRows) {
    indexWaitlist(mapWaitlistRow(row), true);
  }
}

// Initial reconstruction on module load.
rebuildDataStructures();

// --- Table Availability & Plan Allocation (Using Hash Table In-Memory Indexes) ---
function activeHoldsList() {
  return waitlistByCode.values().filter((item) => item.status === "offered" && item.holdTableId);
}

function availableInventory(date, time, excludeReservationId = null) {
  const busy = new Set();

  for (const reservation of bookingByCode.values()) {
    if (reservation.date !== date || reservation.id === excludeReservationId) continue;
    if (!isBlockingStatus(reservation.status)) continue;
    if (!conflictsWithWindow(reservation.time, time)) continue;
    for (const tableId of reservation.tables) busy.add(tableId);
  }

  for (const hold of activeHoldsList()) {
    if (hold.date !== date) continue;
    if (!conflictsWithWindow(hold.time, time)) continue;
    busy.add(hold.holdTableId);
  }

  return tableInventory.filter((table) => !busy.has(table.id));
}

function enumeratePlans(availableTables, guestCount) {
  const availableFour = availableTables.filter((table) => table.capacity === 4).length;
  const availableTwo = availableTables.filter((table) => table.capacity === 2).length;
  const plans = [];

  for (let fourTables = 0; fourTables <= availableFour; fourTables += 1) {
    for (let twoTables = 0; twoTables <= availableTwo; twoTables += 1) {
      const tableCount = fourTables + twoTables;
      const capacity = fourTables * 4 + twoTables * 2;
      if (capacity < guestCount || tableCount === 0) continue;
      // 1-2 guests strictly use 2-person tables; 3-4 guests strictly use 4-person tables.
      if (guestCount <= 2 && (tableCount !== 1 || twoTables !== 1)) continue;
      if (guestCount >= 3 && guestCount <= 4 && (tableCount !== 1 || fourTables !== 1)) continue;
      if (guestCount > 4 && tableCount < 2) continue;
      plans.push({ fourTables, twoTables, tableCount, capacity });
    }
  }

  plans.sort((left, right) =>
    left.tableCount - right.tableCount
    || (left.capacity - guestCount) - (right.capacity - guestCount)
    || right.fourTables - left.fourTables,
  );

  if (plans.length === 0) return [];
  const fewestTables = plans[0].tableCount;
  return plans.filter((plan) => plan.tableCount === fewestTables).slice(0, 2);
}

export function requiredTableCapacity(guestCount) {
  if (guestCount >= 1 && guestCount <= 2) return 2;
  if (guestCount >= 3 && guestCount <= 4) return 4;
  return null;
}

export function getTablePlans(date, time, guestCount) {
  if (guestCount < 1 || guestCount > 36) return [];
  return enumeratePlans(availableInventory(date, time), guestCount);
}

// --- Notification Persistence ---
function recordNotification({ kind, targetCode = "", guestName = "", phone = "", lineUserId = "", message }) {
  const clock = getCurrentClock();
  const createdAt = new Date().toISOString();
  const res = insertNotificationStatement.run(
    kind,
    targetCode,
    guestName,
    normalizePhoneValue(phone) || phone,
    lineUserId || "",
    message,
    "recorded",
    clock.label,
    createdAt,
  );
  return {
    id: Number(res.lastInsertRowid),
    kind,
    targetCode,
    guestName,
    phone: normalizePhoneValue(phone) || phone,
    lineUserId: lineUserId || "",
    message,
    deliveryStatus: "recorded",
    eventTime: clock.label,
    createdAt,
  };
}

export function updateNotificationDeliveryStatus(notificationId, status) {
  updateNotificationDeliveryStatement.run(status, notificationId);
}

// --- Overlap Detection via Phone Hash Table (Feature ④) ---
export function findOverlappingForPhone(phone, date, time) {
  const key = normalizePhoneValue(phone);
  if (!key) return { reservation: null, waitlist: null };

  const phoneBookings = bookingsByPhone.get(key) ?? [];
  const overlappingReservation = phoneBookings.find((item) =>
    item.date === date
    && isBlockingStatus(item.status)
    && conflictsWithWindow(item.time, time),
  ) ?? null;

  const phoneWaitlists = waitlistByPhone.get(key) ?? [];
  const overlappingWaitlist = phoneWaitlists.find((item) =>
    item.date === date
    && (item.status === "waiting" || item.status === "offered")
    && conflictsWithWindow(item.time, time),
  ) ?? null;

  return { reservation: overlappingReservation, waitlist: overlappingWaitlist };
}

export function findKnownNameForPhone(phone) {
  const key = normalizePhoneValue(phone);
  if (!key) return "";
  const bookings = bookingsByPhone.get(key) ?? [];
  for (let i = bookings.length - 1; i >= 0; i -= 1) {
    if (bookings[i].guestName && bookings[i].guestName !== "顧客") return bookings[i].guestName;
  }
  const waitlists = waitlistByPhone.get(key) ?? [];
  for (let i = waitlists.length - 1; i >= 0; i -= 1) {
    if (waitlists[i].guestName && waitlists[i].guestName !== "顧客") return waitlists[i].guestName;
  }
  return "";
}

// --- Reservation Creation & Lookup (Feature ③) ---
function parseLookupCode(rawInput) {
  const text = String(rawInput ?? "").trim().toUpperCase();
  const rMatch = /^R0*(\d+)$/u.exec(text) || /^#(\d+)$/u.exec(text);
  if (rMatch) return { type: "reservation", code: formatBookingCode(Number(rMatch[1])) };
  const wMatch = /^W0*(\d+)$/u.exec(text);
  if (wMatch) return { type: "waitlist", code: formatWaitlistCode(Number(wMatch[1])) };
  return null;
}

export function getWaitlistPosition(waitlistItem) {
  if (!waitlistItem || waitlistItem.status !== "waiting") return null;
  const queue = waitlistQueues.get(waitlistQueueKey(waitlistItem.date, waitlistItem.time, waitlistItem.tableCapacity));
  if (!queue) return null;
  const idx = queue.indexOf((code) => code === waitlistItem.code);
  return idx >= 0 ? idx + 1 : null;
}

export function lookupByIdentifier(rawQuery) {
  const query = String(rawQuery ?? "").trim();
  if (!query) return { type: "empty" };

  const codeInfo = parseLookupCode(query);
  if (codeInfo?.type === "reservation") {
    const reservation = bookingByCode.get(codeInfo.code) ?? null;
    return { type: "code_reservation", code: codeInfo.code, reservation };
  }
  if (codeInfo?.type === "waitlist") {
    const waitlist = waitlistByCode.get(codeInfo.code) ?? null;
    const position = waitlist ? getWaitlistPosition(waitlist) : null;
    return { type: "code_waitlist", code: codeInfo.code, waitlist, position };
  }

  const phone = normalizePhoneValue(query);
  if (phone) {
    const reservations = [...(bookingsByPhone.get(phone) ?? [])]
      .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id - b.id);
    const waitlists = [...(waitlistByPhone.get(phone) ?? [])]
      .map((item) => ({ ...item, position: getWaitlistPosition(item) }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id - b.id);
    return { type: "phone", phone, reservations, waitlists };
  }

  const nameKey = query.toUpperCase();
  const byNameReservations = [...(bookingsByName.get(nameKey) ?? [])]
    .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id - b.id);
  const byNameWaitlists = [...(waitlistByName.get(nameKey) ?? [])]
    .map((item) => ({ ...item, position: getWaitlistPosition(item) }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id - b.id);
  if (byNameReservations.length > 0 || byNameWaitlists.length > 0) {
    return { type: "name", name: query, reservations: byNameReservations, waitlists: byNameWaitlists };
  }

  return { type: "not_found", query };
}

export function createReservation(details, plan, options = {}) {
  if (!plan) return null;
  const phone = normalizePhoneValue(details.phone);
  const guestName = (details.guestName || "").trim() || findKnownNameForPhone(phone) || "顧客";
  const lineUserId = details.lineUserId || "";
  const specificTableId = options.specificTableId || null;

  database.exec("BEGIN IMMEDIATE");
  try {
    const freeTables = availableInventory(details.date, details.time);
    const plans = enumeratePlans(freeTables, details.guestCount);
    const matchedPlan = plans.find((candidate) =>
      candidate.fourTables === plan.fourTables && candidate.twoTables === plan.twoTables,
    );
    if (!matchedPlan) {
      database.exec("ROLLBACK");
      return null;
    }

    let tables;
    if (specificTableId && matchedPlan.tableCount === 1 && freeTables.some((t) => t.id === specificTableId)) {
      tables = [specificTableId];
    } else {
      tables = [
        ...freeTables.filter((table) => table.capacity === 4).slice(0, matchedPlan.fourTables),
        ...freeTables.filter((table) => table.capacity === 2).slice(0, matchedPlan.twoTables),
      ].map((table) => table.id);
    }

    if (tables.length !== matchedPlan.tableCount) {
      database.exec("ROLLBACK");
      return null;
    }

    const createdAt = new Date().toISOString();
    const result = insertReservationStatement.run(
      "",
      details.date,
      details.time,
      details.guestCount,
      guestName,
      phone,
      JSON.stringify(tables),
      lineUserId,
      createdAt,
    );
    const id = Number(result.lastInsertRowid);
    const code = formatBookingCode(id);
    updateReservationCodeStatement.run(code, id);
    database.exec("COMMIT");

    const reservation = mapReservationRow({
      id,
      code,
      reservation_date: details.date,
      reservation_time: details.time,
      guest_count: details.guestCount,
      guest_name: guestName,
      phone,
      tables_json: JSON.stringify(tables),
      line_user_id: lineUserId,
      status: "reserved",
      seated_at: null,
      completed_at: null,
      reminded_at: null,
      created_at: createdAt,
    });
    indexReservation(reservation, true);
    return reservation;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// --- Waitlist Queue & Bonus 10-Min Hold Workflow (Features ① + Bonus) ---
export function joinWaitlist({ date, time, guestCount, guestName, phone, lineUserId = "" }) {
  const capacity = requiredTableCapacity(guestCount);
  if (!capacity) return null;

  const normalizedPhone = normalizePhoneValue(phone);
  const resolvedName = (guestName || "").trim() || findKnownNameForPhone(normalizedPhone) || "顧客";
  const nowIso = new Date().toISOString();

  database.exec("BEGIN IMMEDIATE");
  try {
    const res = insertWaitlistStatement.run(
      "",
      date,
      time,
      capacity,
      guestCount,
      resolvedName,
      normalizedPhone,
      lineUserId,
      nowIso,
      nowIso,
    );
    const id = Number(res.lastInsertRowid);
    const code = formatWaitlistCode(id);
    updateWaitlistCodeStatement.run(code, id);
    database.exec("COMMIT");

    const item = mapWaitlistRow({
      id,
      code,
      wait_date: date,
      wait_time: time,
      table_capacity: capacity,
      guest_count: guestCount,
      guest_name: resolvedName,
      phone: normalizedPhone,
      line_user_id: lineUserId,
      status: "waiting",
      hold_table_id: null,
      hold_expires_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
    indexWaitlist(item, true);
    const position = getWaitlistPosition(item);
    return { item, position };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function persistWaitlistState(item) {
  item.updatedAt = new Date().toISOString();
  updateWaitlistStateStatement.run(
    item.status,
    item.holdTableId,
    item.holdExpiresAtMs ? String(item.holdExpiresAtMs) : null,
    item.updatedAt,
    item.id,
  );
  item.holdExpiresTime = item.holdExpiresAtMs ? msToLocalDateTime(item.holdExpiresAtMs).time : "";
}

function findMatchingWaitlistQueues(date, time, capacity) {
  const exact = waitlistQueues.get(waitlistQueueKey(date, time, capacity));
  const candidates = [];
  if (exact && !exact.isEmpty()) candidates.push(exact);

  for (const [key, queue] of waitlistQueues.entries()) {
    if (queue === exact || queue.isEmpty()) continue;
    const [qDate, qTime, qCap] = key.split("|");
    if (qDate === date && Number(qCap) === capacity && conflictsWithWindow(qTime, time)) {
      candidates.push(queue);
    }
  }
  return candidates;
}

function offerFreedTableToWaitlist(date, time, tableId) {
  const capacity = Number(String(tableId).split("-")[0]);
  if (capacity !== 2 && capacity !== 4) return { offered: null, notifications: [] };

  const notifications = [];
  const queues = findMatchingWaitlistQueues(date, time, capacity);

  for (const queue of queues) {
    while (!queue.isEmpty()) {
      const nextCode = queue.peek();
      const waiter = waitlistByCode.get(nextCode);
      if (!waiter || waiter.status !== "waiting") {
        queue.dequeue();
        continue;
      }

      const freeForWaiter = availableInventory(waiter.date, waiter.time)
        .filter((table) => table.capacity === capacity);
      if (freeForWaiter.length === 0) {
        break;
      }

      queue.dequeue();
      const targetTable = freeForWaiter.find((t) => t.id === tableId) ?? freeForWaiter[0];
      const clock = getCurrentClock();
      const expiresAtMs = clock.ms + WAITLIST_HOLD_MINUTES * 60_000;

      waiter.status = "offered";
      waiter.holdTableId = targetTable.id;
      waiter.holdExpiresAtMs = expiresAtMs;
      persistWaitlistState(waiter);
      scheduleHoldExpiryFor(waiter);

      const message = `${shortDateLabel(waiter.date)} ${waiter.time} 有空位了，已為您（${waiter.guestName}，${waiter.code}）保留 ${capacity} 人桌（${tableName(targetTable.id)}），請在 ${WAITLIST_HOLD_MINUTES} 分鐘內（${waiter.holdExpiresTime} 前）回覆「確認」，逾時將讓給下一位。`;
      const notif = recordNotification({
        kind: "waitlist_hold",
        targetCode: waiter.code,
        guestName: waiter.guestName,
        phone: waiter.phone,
        lineUserId: waiter.lineUserId,
        message,
      });
      notifications.push(notif);
      return { offered: waiter, notifications };
    }
  }

  return { offered: null, notifications };
}

export function findActiveHoldForUser(lineUserId) {
  if (!lineUserId) return null;
  const holds = waitlistByCode.values()
    .filter((item) => item.status === "offered" && item.lineUserId === lineUserId)
    .sort((a, b) => (a.holdExpiresAtMs ?? 0) - (b.holdExpiresAtMs ?? 0));
  return holds[0] ?? null;
}

export function confirmWaitlistHold(rawCode) {
  const parsed = parseLookupCode(rawCode);
  const code = parsed?.type === "waitlist" ? parsed.code : String(rawCode ?? "").trim().toUpperCase();
  const waiter = waitlistByCode.get(code);
  if (!waiter) return { error: "NOT_FOUND" };
  if (waiter.status !== "offered") return { error: "NOT_OFFERED", waitlist: waiter };

  const clock = getCurrentClock();
  if (waiter.holdExpiresAtMs && clock.ms > waiter.holdExpiresAtMs) {
    const expiredResult = processDueEvents();
    return { error: "EXPIRED", waitlist: waiter, ...expiredResult };
  }

  const heldTableId = waiter.holdTableId;
  // Temporarily clear hold before calling createReservation so held table becomes allocatable to this waiter.
  waiter.status = "confirmed";
  waiter.holdTableId = null;
  waiter.holdExpiresAtMs = null;

  const plan = waiter.tableCapacity === 2
    ? { fourTables: 0, twoTables: 1, tableCount: 1, capacity: 2 }
    : { fourTables: 1, twoTables: 0, tableCount: 1, capacity: 4 };

  const reservation = createReservation(
    {
      date: waiter.date,
      time: waiter.time,
      guestCount: waiter.guestCount,
      guestName: waiter.guestName,
      phone: waiter.phone,
      lineUserId: waiter.lineUserId,
    },
    plan,
    { specificTableId: heldTableId },
  );

  if (!reservation) {
    waiter.status = "cancelled";
    persistWaitlistState(waiter);
    return { error: "TABLE_UNAVAILABLE", waitlist: waiter };
  }

  persistWaitlistState(waiter);
  const notif = recordNotification({
    kind: "waitlist_confirmed",
    targetCode: reservation.code,
    guestName: reservation.guestName,
    phone: reservation.phone,
    lineUserId: reservation.lineUserId,
    message: `候補遞補成功！${waiter.guestName}（${waiter.code}）已確認 ${shortDateLabel(reservation.date)} ${reservation.time} 的 ${waiter.tableCapacity} 人桌，訂位編號 ${reservation.code}。`,
  });

  const dueAfter = processDueEvents();
  return {
    waitlist: waiter,
    reservation,
    notifications: [notif, ...dueAfter.notifications],
  };
}

export function declineWaitlistHold(rawCode, reason = "declined") {
  const parsed = parseLookupCode(rawCode);
  const code = parsed?.type === "waitlist" ? parsed.code : String(rawCode ?? "").trim().toUpperCase();
  const waiter = waitlistByCode.get(code);
  if (!waiter) return { error: "NOT_FOUND" };
  if (waiter.status !== "offered") return { error: "NOT_OFFERED", waitlist: waiter };

  const freedTableId = waiter.holdTableId;
  waiter.status = reason === "timeout" ? "expired" : "cancelled";
  waiter.holdTableId = null;
  waiter.holdExpiresAtMs = null;
  persistWaitlistState(waiter);

  const notifications = [];
  const message = reason === "timeout"
    ? `逾時通知：${waiter.guestName}（${waiter.code}）於 ${shortDateLabel(waiter.date)} ${waiter.time} 的 ${waiter.tableCapacity} 人桌保留已超過 ${WAITLIST_HOLD_MINUTES} 分鐘確認時限，保留已取消。`
    : `已取消 ${waiter.guestName}（${waiter.code}）於 ${shortDateLabel(waiter.date)} ${waiter.time} 的候補保留。`;

  notifications.push(recordNotification({
    kind: reason === "timeout" ? "waitlist_timeout" : "waitlist_cancelled",
    targetCode: waiter.code,
    guestName: waiter.guestName,
    phone: waiter.phone,
    lineUserId: waiter.lineUserId,
    message,
  }));

  if (freedTableId) {
    const nextOffer = offerFreedTableToWaitlist(waiter.date, waiter.time, freedTableId);
    notifications.push(...nextOffer.notifications);
    return { waitlist: waiter, offered: nextOffer.offered, notifications };
  }

  return { waitlist: waiter, offered: null, notifications };
}

export function cancelByCode(rawCode) {
  const parsed = parseLookupCode(rawCode);
  if (!parsed) return { error: "INVALID_CODE" };

  if (parsed.type === "reservation") {
    const reservation = bookingByCode.get(parsed.code);
    if (!reservation) return { error: "NOT_FOUND", code: parsed.code };
    return updateReservationStatus(reservation.id, "cancelled");
  }

  const waiter = waitlistByCode.get(parsed.code);
  if (!waiter) return { error: "NOT_FOUND", code: parsed.code };
  if (waiter.status === "cancelled" || waiter.status === "expired" || waiter.status === "confirmed") {
    return { error: "ALREADY_FINAL", waitlist: waiter };
  }

  if (waiter.status === "offered") {
    return declineWaitlistHold(waiter.code, "declined");
  }

  // Remove from FIFO Queue (Feature ①).
  const queue = waitlistQueues.get(waitlistQueueKey(waiter.date, waiter.time, waiter.tableCapacity));
  if (queue) queue.removeWhere((code) => code === waiter.code);
  waiter.status = "cancelled";
  persistWaitlistState(waiter);
  return { waitlist: waiter, notifications: [] };
}

export function cancelByTarget(rawTarget, filter = {}) {
  const trimmed = String(rawTarget ?? "").trim();
  if (!trimmed) return { error: "INVALID_CODE" };

  const parsed = parseLookupCode(trimmed);
  if (parsed) return cancelByCode(trimmed);

  const lookup = lookupByIdentifier(trimmed);
  if (lookup.type !== "phone" && lookup.type !== "name") {
    return { error: "NOT_FOUND", code: trimmed };
  }

  const matchSlot = (item) =>
    (!filter.date || item.date === filter.date)
    && (!filter.time || item.time === filter.time);

  const activeBookings = lookup.reservations.filter((r) => isBlockingStatus(r.status) && matchSlot(r));
  const activeWaitlists = lookup.waitlists.filter((w) => (w.status === "waiting" || w.status === "offered") && matchSlot(w));

  if (activeBookings.length === 1 && activeWaitlists.length === 0) {
    return cancelByCode(activeBookings[0].code);
  }
  if (activeBookings.length === 0 && activeWaitlists.length === 1) {
    return cancelByCode(activeWaitlists[0].code);
  }
  if (activeBookings.length === 0 && activeWaitlists.length === 0) {
    return { error: "NO_ACTIVE_MATCH", target: trimmed };
  }
  return {
    error: "AMBIGUOUS",
    target: trimmed,
    reservations: activeBookings,
    waitlists: activeWaitlists,
  };
}

export function updateReservationStatus(id, nextStatus) {
  if (!RESERVATION_STATUSES.includes(nextStatus)) {
    return { error: "INVALID_STATUS" };
  }

  const target = bookingByCode.values().find((item) => item.id === Number(id));
  if (!target) return { error: "NOT_FOUND" };

  if (!isBlockingStatus(target.status) && isBlockingStatus(nextStatus)) {
    const freeIds = new Set(availableInventory(target.date, target.time, target.id).map((table) => table.id));
    if (!target.tables.every((tableId) => freeIds.has(tableId))) {
      return { error: "TABLE_CONFLICT" };
    }
  }

  const nowIso = new Date().toISOString();
  let seatedAt = target.seatedAt;
  let completedAt = target.completedAt;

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

  updateReservationStatusStatement.run(nextStatus, seatedAt, completedAt, target.id);
  const wasBlocking = isBlockingStatus(target.status);
  target.status = nextStatus;
  target.seatedAt = seatedAt;
  target.seatedTime = formatLocalClock(seatedAt);
  target.completedAt = completedAt;
  target.expectedEndTime = nextStatus === "seated" && target.seatedTime
    ? addMinutesToTime(target.seatedTime, DINING_DURATION_MINUTES)
    : target.endTime;

  if (nextStatus === "reserved" && !target.remindedAt) {
    scheduleReminderFor(target);
  }

  // When a table is freed by cancellation (or early completion), offer it to the matching waitlist queue.
  const notifications = [];
  const offeredList = [];
  if (wasBlocking && (nextStatus === "cancelled" || nextStatus === "completed")) {
    for (const freedTableId of target.tables) {
      const offerResult = offerFreedTableToWaitlist(target.date, target.time, freedTableId);
      if (offerResult.offered) offeredList.push(offerResult.offered);
      notifications.push(...offerResult.notifications);
    }
  }

  return { reservation: target, offered: offeredList[0] ?? null, offeredList, notifications };
}

// --- Due Events Processor (Min-Heap Reminders + Bonus Hold Expirations) ---
export function processDueEvents() {
  const clock = getCurrentClock();
  const nowMs = clock.ms;
  const notifications = [];
  let changed = false;

  // 1. Check expired 10-minute waitlist holds from holdExpiryHeap.
  while (!holdExpiryHeap.isEmpty() && holdExpiryHeap.peek().expiresAtMs <= nowMs) {
    const node = holdExpiryHeap.pop();
    const waiter = waitlistByCode.get(node.waitlistCode);
    // Lazy skip if user already confirmed, declined, or this node is stale.
    if (!waiter || waiter.status !== "offered" || waiter.holdExpiresAtMs !== node.expiresAtMs) continue;

    const expiredOutcome = declineWaitlistHold(waiter.code, "timeout");
    if (expiredOutcome.notifications?.length) {
      notifications.push(...expiredOutcome.notifications);
      changed = true;
    }
  }

  // 2. Check dining reminders from Min-Heap (Feature ②, with Lazy Deletion for cancelled bookings).
  while (!reminderHeap.isEmpty() && reminderHeap.peek().triggerAtMs <= nowMs) {
    const node = reminderHeap.pop();
    const reservation = bookingByCode.get(node.reservationCode);
    // Lazy deletion: skip cancelled/completed/seated or already-reminded reservations.
    if (!reservation || reservation.status !== "reserved" || reservation.remindedAt) continue;

    reservation.remindedAt = clock.label;
    updateReservationRemindedStatement.run(reservation.remindedAt, reservation.id);

    const tablesText = reservation.tables.map(tableName).join("、");
    const message = `【用餐提醒】${reservation.guestName} 您好，提醒您今日 ${reservation.time} 有餐廳訂位（編號 ${reservation.code}，${reservation.guestCount} 位，桌位：${tablesText}），用餐時間 ${DINING_DURATION_MINUTES} 分鐘，期待您的光臨！`;

    notifications.push(recordNotification({
      kind: "dining_reminder",
      targetCode: reservation.code,
      guestName: reservation.guestName,
      phone: reservation.phone,
      lineUserId: reservation.lineUserId,
      message,
    }));
    changed = true;
  }

  return { clock, notifications, changed };
}

// --- Dashboard & Inspection Queries ---
function summarizeReservations(list) {
  const reserved = list.filter((item) => item.status === "reserved");
  const seated = list.filter((item) => item.status === "seated");
  const completed = list.filter((item) => item.status === "completed");
  const cancelled = list.filter((item) => item.status === "cancelled");
  const active = [...reserved, ...seated];
  const effective = [...active, ...completed];
  const sumGuests = (items) => items.reduce((total, item) => total + item.guestCount, 0);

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

export function getDashboardData(date, time = "all", requestedPeriod = "") {
  const resolvedPeriod = requestedPeriod === "lunch" || requestedPeriod === "dinner"
    ? requestedPeriod
    : (time && time !== "all" ? getServicePeriod(time) : "lunch");
  const periodConfig = SERVICE_PERIODS[resolvedPeriod];
  const resolvedTime = time && time !== "all" ? time : "all";

  const reservations = bookingByCode.values()
    .filter((item) => item.date === date)
    .sort((a, b) => a.time.localeCompare(b.time) || a.id - b.id);

  const occupyingReservations = reservations
    .filter((item) => isBlockingStatus(item.status))
    .filter((item) => (resolvedTime === "all" ? overlapsPeriod(item.time, periodConfig) : isOccupiedAt(item, resolvedTime)));

  const activeHolds = activeHoldsList()
    .filter((hold) => hold.date === date)
    .filter((hold) => (resolvedTime === "all" ? overlapsPeriod(hold.time, periodConfig) : isOccupiedAt({ time: hold.time }, resolvedTime)));

  const tableOccupancy = new Map();
  for (const reservation of occupyingReservations) {
    for (const tableId of reservation.tables) {
      const current = tableOccupancy.get(tableId);
      if (!current || (current.status !== "seated" && reservation.status === "seated")) {
        tableOccupancy.set(tableId, { kind: "reservation", item: reservation });
      }
    }
  }
  for (const hold of activeHolds) {
    if (!tableOccupancy.has(hold.holdTableId)) {
      tableOccupancy.set(hold.holdTableId, { kind: "hold", item: hold });
    }
  }

  const tables = tableInventory.map((table) => {
    const entry = tableOccupancy.get(table.id) ?? null;
    if (!entry) {
      return { ...table, state: "available", reserved: false, reservation: null, hold: null };
    }
    if (entry.kind === "hold") {
      const hold = entry.item;
      return {
        ...table,
        state: "held",
        reserved: true,
        reservation: null,
        hold: {
          id: hold.id,
          code: hold.code,
          time: hold.time,
          guestCount: hold.guestCount,
          guestName: hold.guestName,
          phone: hold.phone,
          holdExpiresTime: hold.holdExpiresTime,
        },
      };
    }
    const active = entry.item;
    return {
      ...table,
      state: active.status,
      reserved: true,
      hold: null,
      reservation: {
        id: active.id,
        code: active.code,
        time: active.time,
        endTime: active.endTime,
        expectedEndTime: active.expectedEndTime,
        guestCount: active.guestCount,
        guestName: active.guestName,
        phone: active.phone,
        status: active.status,
        seatedTime: active.seatedTime,
        tables: active.tables,
      },
    };
  });

  const lunchReservations = reservations.filter((item) => item.period === "lunch");
  const dinnerReservations = reservations.filter((item) => item.period === "dinner");
  const periodReservations = resolvedPeriod === "lunch" ? lunchReservations : dinnerReservations;
  const nextUpcoming = periodReservations.find((item) => item.status === "reserved")
    ?? reservations.find((item) => item.status === "reserved")
    ?? null;

  const availableTables = tables.filter((table) => table.state === "available");
  const reservedTables = tables.filter((table) => table.state === "reserved");
  const heldTables = tables.filter((table) => table.state === "held");
  const seatedTables = tables.filter((table) => table.state === "seated");

  const waitlistForDate = waitlistByCode.values()
    .filter((item) => item.date === date)
    .map((item) => ({ ...item, position: getWaitlistPosition(item) }))
    .sort((a, b) => a.time.localeCompare(b.time) || a.tableCapacity - b.tableCapacity || a.id - b.id);

  // Inspect live Data Structure stats for transparency & assignment verification.
  const validPendingReminders = reminderHeap.toArray()
    .filter((node) => {
      const r = bookingByCode.get(node.reservationCode);
      return r && r.status === "reserved" && !r.remindedAt;
    })
    .sort((a, b) => a.triggerAtMs - b.triggerAtMs);

  let totalWaitingInQueues = 0;
  const queueBreakdown = [];
  for (const [key, q] of waitlistQueues.entries()) {
    if (q.size() > 0) {
      totalWaitingInQueues += q.size();
      queueBreakdown.push({ key, count: q.size(), items: q.toArray() });
    }
  }

  return {
    date,
    period: resolvedPeriod,
    time: resolvedTime,
    clock: getCurrentClock(),
    reservations,
    waitlist: waitlistForDate,
    notifications: selectRecentNotificationsStatement.all().map((row) => ({
      id: Number(row.id),
      kind: row.kind,
      targetCode: row.target_code,
      guestName: row.guest_name,
      phone: row.phone,
      lineUserId: row.line_user_id,
      message: row.message,
      deliveryStatus: row.delivery_status,
      eventTime: row.event_time,
      createdAt: row.created_at,
    })),
    periods: {
      lunch: {
        ...SERVICE_PERIODS.lunch,
        reservations: lunchReservations,
        summary: summarizeReservations(lunchReservations),
      },
      dinner: {
        ...SERVICE_PERIODS.dinner,
        reservations: dinnerReservations,
        summary: summarizeReservations(dinnerReservations),
      },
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
        availableSeats: availableTables.reduce((sum, table) => sum + table.capacity, 0),
        totalSeats: tables.reduce((sum, table) => sum + table.capacity, 0),
      },
      nextUpcoming,
    },
    structures: {
      queueCount: totalWaitingInQueues,
      queueBuckets: queueBreakdown,
      reminderHeapRawSize: reminderHeap.size(),
      reminderPendingCount: validPendingReminders.length,
      nextReminder: validPendingReminders[0] ?? null,
      holdHeapRawSize: holdExpiryHeap.size(),
      bookingHashSize: bookingByCode.size(),
      phoneHashSize: bookingsByPhone.size(),
      waitlistHashSize: waitlistByCode.size(),
    },
    tables,
  };
}

export function clearAllTestData() {
  database.exec(`
    DELETE FROM reservations;
    DELETE FROM waitlist;
    DELETE FROM notifications;
    DELETE FROM conversations;
    DELETE FROM webhook_events;
    DELETE FROM sqlite_sequence WHERE name IN ('reservations', 'waitlist', 'notifications');
  `);
  setAppStateStatement.run("simulated_now", "");
  rebuildDataStructures();
}

// --- Conversation & Webhook Event Persistence ---
export function getConversation(userId) {
  const row = getConversationStatement.get(userId);
  if (!row) return { draft: null, awaitingConfirmation: false, lastAssistantMessage: "" };
  return {
    draft: JSON.parse(row.draft_json),
    awaitingConfirmation: row.awaiting_confirmation === 1,
    lastAssistantMessage: row.last_assistant_message,
  };
}

export function saveConversation(userId, { draft, awaitingConfirmation, lastAssistantMessage }) {
  saveConversationStatement.run(
    userId,
    JSON.stringify(draft),
    awaitingConfirmation ? 1 : 0,
    lastAssistantMessage,
    new Date().toISOString(),
  );
}

export function clearConversation(userId) {
  deleteConversationStatement.run(userId);
}

export function claimWebhookEvent(eventId) {
  return Number(claimEventStatement.run(eventId, new Date().toISOString()).changes) === 1;
}

export function completeWebhookEvent(eventId) {
  markEventDoneStatement.run(new Date().toISOString(), eventId);
}
