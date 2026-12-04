import { config } from "./config.mjs";
import {
  cancelByTarget,
  clearConversation,
  confirmWaitlistHold,
  createReservation,
  declineWaitlistHold,
  DINING_DURATION_MINUTES,
  findActiveHoldForUser,
  findOverlappingForPhone,
  formatPhoneDisplay,
  getConversation,
  getCurrentClock,
  getTablePlans,
  isWithinReservationHours,
  joinWaitlist,
  lookupByIdentifier,
  normalizePhoneValue,
  processDueEvents,
  requiredTableCapacity,
  saveConversation,
  setSimulatedClock,
  tableName,
} from "./database.mjs";
import { analyzeReservationMessage, isGeminiEnabled } from "./gemini.mjs";
import { dispatchNotifications } from "./notifications.mjs";

const numberWords = new Map([
  ["零", 0], ["〇", 0], ["一", 1], ["二", 2], ["兩", 2], ["两", 2], ["三", 3], ["四", 4],
  ["五", 5], ["六", 6], ["七", 7], ["八", 8], ["九", 9], ["十", 10],
]);

const restaurantInfo = [
  "本店全年無休，營業時間分為中午時段 11:30–14:30、晚上時段 17:00–20:00。",
  `每組用餐時間為 ${DINING_DURATION_MINUTES} 分鐘，最晚入座時間為中午 13:00、晚上 18:30。`,
  "店內有 6 張 4 人桌及 6 張 2 人桌，最多可接待 36 人。",
].join("\n");

const STATUS_LABELS = {
  reserved: "待入座",
  seated: "用餐中",
  completed: "已離席",
  cancelled: "已取消",
  waiting: "候補排隊中",
  offered: "空位保留中（等待確認）",
  confirmed: "已遞補成立訂位",
  expired: "保留逾時取消",
};

function todayDate() {
  return getCurrentClock().date;
}

function todayTime() {
  return getCurrentClock().time;
}

function shiftDate(date, days) {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

function validDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function validIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return null;
  return validDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

function validClockTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function dateWithoutYear(month, day, current) {
  const currentYear = Number(current.slice(0, 4));
  const thisYear = validDate(currentYear, month, day);
  if (!thisYear || thisYear >= current) return thisYear;
  return validDate(currentYear + 1, month, day);
}

function shortDate(date) {
  const [, month, day] = date.split("-");
  return `${Number(month)}/${Number(day)}`;
}

function parseNumber(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  if (!value) return null;
  if (value === "十") return 10;
  if (value.includes("十")) {
    const [tens, ones = ""] = value.split("十");
    const tensValue = !tens || tens === "十" ? 1 : numberWords.get(tens);
    const onesValue = ones ? numberWords.get(ones) : 0;
    if (tensValue === undefined || onesValue === undefined) return null;
    return tensValue * 10 + onesValue;
  }
  if (value.length === 1) return numberWords.get(value) ?? null;
  return null;
}

function parseDate(text) {
  const current = todayDate();
  if (/今天|今日/u.test(text)) return { value: current };
  if (/後天|后天/u.test(text)) return { value: shiftDate(current, 2) };
  if (/明天|明日/u.test(text)) return { value: shiftDate(current, 1) };

  let match = /(20\d{2})\s*(?:年|[./-])\s*(\d{1,2})\s*(?:月|[./-])\s*(\d{1,2})\s*日?/u.exec(text);
  if (match) {
    const value = validDate(Number(match[1]), Number(match[2]), Number(match[3]));
    return value ? { value } : { invalid: true };
  }

  const monthDay = /(?<!\d)(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,3})\s*日/u.exec(text);
  if (monthDay) {
    const month = parseNumber(monthDay[1]);
    const day = parseNumber(monthDay[2]);
    if (month === null || day === null) return { invalid: true };
    const value = dateWithoutYear(month, day, current);
    return value ? { value } : { invalid: true };
  }

  match = /(?<!\d)(\d{1,2})[/-](\d{1,2})(?!\d)/u.exec(text);
  if (match) {
    const value = dateWithoutYear(Number(match[1]), Number(match[2]), current);
    return value ? { value } : { invalid: true };
  }
  return null;
}

function parseClock(text) {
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
    // Allow unambiguous restaurant hours (11:30–14:30, 17:00–20:00) even in 24h style without period word.
    if (!period && hour >= 1 && hour <= 10) return { ambiguous: true };
    return { value: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
  }

  const wordPattern = "零〇一二兩两三四五六七八九十";
  const time = new RegExp(`(?:凌晨|早上|上午|中午|午餐|午間|下午|晚上|晚餐|晚間)?\\s*(\\d{1,2}|[${wordPattern}]{1,3})\\s*(?:點|点|時|时)(?:\\s*(半|\\d{1,2}|[${wordPattern}]{1,3})\\s*分?)?`, "u").exec(text);
  if (!time) return null;

  let hour = parseNumber(time[1]);
  const minute = time[2] === "半" ? 30 : (time[2] ? parseNumber(time[2]) : 0);
  if (hour === null || minute === null || hour > 23 || minute > 59) return { invalid: true };
  if (isEvening && hour < 12) hour += 12;
  if (isNoon && hour < 11) hour += 12;
  if (isMorning && hour === 12) hour = 0;
  if (!period && hour >= 1 && hour <= 10) return { ambiguous: true };
  return { value: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

function parsePhone(text) {
  const candidates = [];
  const labeled = /(?:電話|手機|聯絡電話|聯絡方式)\s*[:：]?\s*(\+?\d[\d ()-]{6,18}\d)/u.exec(text);
  if (labeled) candidates.push(labeled[1]);

  const patterns = [
    /(?<!\d)\+?886[- ]?9\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/gu,
    /(?<!\d)09\d{2}[- ]?\d{3}[- ]?\d{3}(?!\d)/gu,
    /(?<!\d)0[2-8]\d?[- ]?\d{3,4}[- ]?\d{4}(?!\d)/gu,
  ];
  for (const pattern of patterns) candidates.push(...(text.match(pattern) ?? []));
  for (const candidate of candidates) {
    const phone = normalizePhoneValue(candidate);
    if (phone) return phone;
  }
  return null;
}

function parsePartySize(text) {
  const combo = /(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,2})\s*大\s*(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,2})\s*小/u.exec(text);
  if (combo) {
    const adults = parseNumber(combo[1]);
    const kids = parseNumber(combo[2]);
    if (adults !== null && kids !== null) return adults + kids;
  }
  const match = /(?:共|總共|總計|人數)?\s*(\d{1,2}|[零〇一二兩两三四五六七八九十]{1,3})\s*(?:位|人|名|個人)/u.exec(text);
  return match ? parseNumber(match[1]) : null;
}

function parseGuestName(text) {
  const labeled = /(?:姓名|訂位人|大名|貴姓)\s*[:：]?\s*([^\s,，。；;!！]{1,16})/u.exec(text);
  if (labeled) return labeled[1];
  const intro = /(?:我是|我叫)\s*([^\s,，。；;!！]{1,16})/u.exec(text);
  if (intro) return intro[1];
  const testPattern = /(?:^|[\s,，。])(測試\d{1,2}|P0?\d{1,2})(?=[\s,，。]|$)/iu.exec(text);
  if (testPattern) return testPattern[1];
  return "";
}

function parseUpdates(text) {
  return {
    date: parseDate(text),
    time: parseClock(text),
    guestCount: parsePartySize(text),
    guestName: parseGuestName(text),
    phone: parsePhone(text),
  };
}

function hasAnyUpdate(updates) {
  return Boolean(
    updates.date?.value
    || updates.date?.invalid
    || updates.time?.value
    || updates.time?.invalid
    || updates.time?.ambiguous
    || (updates.guestCount !== null && updates.guestCount !== undefined)
    || updates.guestName
    || updates.phone,
  );
}

function dateLabel(value) {
  const [year, month, day] = value.split("-").map(Number);
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: config.timeZone,
    dateStyle: "full",
  }).format(new Date(Date.UTC(year, month - 1, day, 12)));
}

function planLabel(plan) {
  const parts = [];
  if (plan.fourTables) parts.push(`${plan.fourTables} 張 4 人桌`);
  if (plan.twoTables) parts.push(`${plan.twoTables} 張 2 人桌`);
  return `${parts.join(" + ")}（共 ${plan.capacity} 個座位）`;
}

function reservationSummary(item) {
  return [
    `編號：${item.code}`,
    `姓名：${item.guestName}`,
    `日期：${dateLabel(item.date)}`,
    `時間：${item.time}–${item.endTime}`,
    `人數：${item.guestCount} 位`,
    `電話：${formatPhoneDisplay(item.phone)}`,
    item.tables?.length ? `桌位：${item.tables.map(tableName).join("、")}` : "",
    item.status ? `狀態：${STATUS_LABELS[item.status] ?? item.status}` : "",
  ].filter(Boolean).join("\n");
}

function waitlistSummary(item, position = null) {
  const statusLine = item.status === "waiting" && position
    ? `候補排隊中（目前第 ${position} 位）`
    : item.status === "offered"
      ? `空位保留中（${tableName(item.holdTableId)}，請於 ${item.holdExpiresTime} 前確認）`
      : (STATUS_LABELS[item.status] ?? item.status);

  return [
    `候補編號：${item.code}`,
    `姓名：${item.guestName}`,
    `日期：${item.date}`,
    `時間：${item.time}（${item.tableCapacity} 人桌，${item.guestCount} 位）`,
    `電話：${formatPhoneDisplay(item.phone)}`,
    `狀態：${statusLine}`,
  ].join("\n");
}

function draftSummary(draft) {
  return [
    `日期：${dateLabel(draft.date)}`,
    `時間：${draft.time}`,
    `人數：${draft.guestCount} 位`,
    `姓名：${draft.guestName || "顧客"}`,
    `電話：${formatPhoneDisplay(draft.phone)}`,
  ].join("\n");
}

function appendHistory(draft, userText, assistantText) {
  const history = Array.isArray(draft.recentMessages) ? draft.recentMessages.slice(-4) : [];
  history.push({ role: "user", text: userText.slice(0, 240) });
  history.push({ role: "assistant", text: assistantText.slice(0, 320) });
  return { ...draft, recentMessages: history.slice(-6) };
}

function saveDraft(userId, draft, userText, response, awaitingConfirmation = false) {
  const nextDraft = appendHistory(draft, userText, response);
  saveConversation(userId, {
    draft: nextDraft,
    awaitingConfirmation,
    lastAssistantMessage: response,
  });
  return { text: response, reservation: null };
}

function finishReservation(userId, draft, plan, userText, specificTableId = null) {
  const reservation = createReservation(
    { ...draft, lineUserId: userId },
    plan,
    { specificTableId },
  );
  if (!reservation) {
    const response = "不好意思，這個時段的座位剛被訂走了。請提供其他營業時間內的日期與時間。";
    return saveDraft(
      userId,
      { ...draft, planOptions: [], pendingKind: "" },
      userText,
      response,
      false,
    );
  }

  clearConversation(userId);
  return {
    text: `訂位完成！\n${reservationSummary(reservation)}\n\n每桌用餐時間為 ${DINING_DURATION_MINUTES} 分鐘，系統將於用餐前 60 分鐘發送提醒，期待您的光臨！`,
    reservation,
  };
}

function helpText() {
  const clock = getCurrentClock();
  const timeInfo = clock.isSimulated ? `目前模擬時間：${clock.label}` : `目前系統時間：${clock.label}`;
  return [
    "您好，這裡是餐廳訂位助理！支援訂位、候補排隊、編號／電話查詢與模擬時間測試。",
    "• 訂位範例：測試01，電話 0900-000-001，訂 12/24 18:00，2 位",
    "• 查詢訂位／候補：輸入「查詢 R0001」、「查詢 W0001」或「查詢 0900-000-001」",
    "• 取消訂位／候補：輸入「取消 R0001」或「取消 W0001」",
    "• 模擬時間（測試提醒與保留逾時）：輸入「設定時間 2026-12-24 11:00」或「恢復真實時間」",
    `${restaurantInfo}\n${timeInfo}`,
  ].join("\n\n");
}

function confirmationPrompt(draft, plans) {
  const options = plans.map((plan, index) => `${String.fromCharCode(65 + index)}：${planLabel(plan)}`);
  return [
    `${draftSummary(draft)}\n\n${draft.guestCount} 位需分桌安排，請選擇方案：`,
    ...options,
    plans.length > 1 ? "請回覆 A 或 B 完成訂位，或輸入「取消」。" : "請回覆 A 完成訂位，或輸入「取消」。",
  ].join("\n");
}

function findPlanChoice(text, plans) {
  const match = /^(?:方案\s*)?([AB])\s*[。.!]?$/iu.exec(text.trim());
  if (match) {
    const index = match[1].toUpperCase().charCodeAt(0) - 65;
    return plans[index] ?? null;
  }
  if (plans.length === 1 && /^(接受|確認|好|可以|是|ok|yes)$/iu.test(text.trim())) return plans[0];
  return null;
}

function confirmWords(text) {
  return /^(確認|好|可以|是|正確|沒錯|ok|yes|要|候補|登記候補|我要候補)$/iu.test(text.trim());
}

function declineWords(text) {
  return /^(取消|不要|放棄|算了|不用|no|cancel|decline)$/iu.test(text.trim());
}

function emptyDraft(previous = {}) {
  return {
    date: previous.date ?? "",
    time: previous.time ?? "",
    guestCount: previous.guestCount ?? null,
    guestName: previous.guestName ?? "",
    phone: previous.phone ?? "",
    planOptions: Array.isArray(previous.planOptions) ? previous.planOptions : [],
    pendingKind: previous.pendingKind ?? "", // "", "duplicate", "waitlist", "plan"
    duplicateConfirmed: Boolean(previous.duplicateConfirmed),
    recentMessages: Array.isArray(previous.recentMessages) ? previous.recentMessages : [],
  };
}

function applyUpdates(draft, updates) {
  const next = {
    ...draft,
    planOptions: [],
    pendingKind: "",
    duplicateConfirmed: false,
  };
  if (updates.date?.value) next.date = updates.date.value;
  if (updates.time?.value) next.time = updates.time.value;
  if (updates.guestCount !== null && updates.guestCount !== undefined) next.guestCount = updates.guestCount;
  if (updates.guestName) next.guestName = updates.guestName;
  if (updates.phone) next.phone = updates.phone;
  return next;
}

function prependNote(prefix, body) {
  return prefix ? `${prefix}\n\n${body}` : body;
}

function recordedSummaryLine(draft) {
  const items = [];
  if (draft.date) items.push(`日期 ${draft.date}`);
  if (draft.time) items.push(`時間 ${draft.time}`);
  if (draft.guestCount) items.push(`${draft.guestCount} 位`);
  if (draft.guestName) items.push(`姓名 ${draft.guestName}`);
  if (draft.phone) items.push(`電話 ${formatPhoneDisplay(draft.phone)}`);
  return items.length > 0 ? `目前已記錄：${items.join("、")}。` : "";
}

function formatLookupReply(rawTarget) {
  const res = lookupByIdentifier(rawTarget);
  if (res.type === "code_reservation") {
    if (!res.reservation) {
      return `查無編號 ${res.code} 的訂位資料，請確認編號是否正確。`;
    }
    return `查詢結果：\n${reservationSummary(res.reservation)}`;
  }

  if (res.type === "code_waitlist") {
    if (!res.waitlist) {
      return `查無候補編號 ${res.code} 的資料，請確認編號是否正確。`;
    }
    return `候補查詢結果：\n${waitlistSummary(res.waitlist, res.position)}`;
  }

  if (res.type === "phone" || res.type === "name") {
    const parts = [];
    if (res.reservations.length > 0) {
      parts.push("【訂位資料】");
      for (const item of res.reservations) {
        parts.push(`• ${item.code}｜${item.guestName}｜${item.date} ${item.time}｜${item.guestCount} 位｜${item.tables.map(tableName).join("、")}｜${STATUS_LABELS[item.status] ?? item.status}`);
      }
    }
    if (res.waitlists.length > 0) {
      parts.push("【候補資料】");
      for (const item of res.waitlists) {
        const pos = item.status === "waiting" && item.position ? `第 ${item.position} 位` : (STATUS_LABELS[item.status] ?? item.status);
        parts.push(`• ${item.code}｜${item.guestName}｜${item.date} ${item.time}｜${item.tableCapacity} 人桌（${item.guestCount} 位）｜${pos}`);
      }
    }
    const header = res.type === "phone"
      ? `電話 ${formatPhoneDisplay(res.phone)} 的查詢結果：`
      : `「${res.name}」的查詢結果：`;
    if (parts.length === 0) {
      return res.type === "phone"
        ? `查無電話 ${formatPhoneDisplay(res.phone)} 的訂位或候補資料。`
        : `查無「${res.name}」的訂位或候補資料。`;
    }
    return `${header}\n${parts.join("\n")}`;
  }

  return `查無「${rawTarget}」的訂位或候補資料，請輸入正確編號（如 R0001、W0001）、姓名或電話號碼。`;
}

function extractCancelTarget(rawRest, fullText) {
  const rest = String(rawRest ?? "").trim();
  const code = /\b([RW]\d{1,5}|#\d{1,5})\b/iu.exec(rest);
  if (code) return code[1];
  const phone = parsePhone(rest);
  if (phone) return phone;
  const name = parseGuestName(rest) || parseGuestName(fullText);
  if (name) return name;
  return rest.split(/[\s,，。；;]+/u)[0] ?? "";
}

async function handleCancelTarget(userId, rawTarget, fullText = "") {
  const parsedDate = fullText ? parseDate(fullText)?.value : "";
  const parsedClock = fullText ? parseClock(fullText)?.value : "";
  const target = extractCancelTarget(rawTarget, fullText);
  const outcome = cancelByTarget(target, { date: parsedDate, time: parsedClock });

  if (outcome.error === "INVALID_CODE") {
    return { text: "請提供欲取消的訂位編號、候補編號、姓名或電話，例如「取消 R0003」或「取消 P03」。", reservation: null };
  }
  if (outcome.error === "NOT_FOUND") {
    return { text: `查無「${outcome.code}」的訂位或候補資料，請確認編號、姓名或電話是否正確。`, reservation: null };
  }
  if (outcome.error === "NO_ACTIVE_MATCH") {
    return { text: `「${outcome.target}」目前沒有有效（待入座／保留中／候補）的訂位或候補可取消。`, reservation: null };
  }
  if (outcome.error === "AMBIGUOUS") {
    const lines = [
      `「${outcome.target}」目前有多筆有效紀錄，請直接指定編號取消（例如「取消 ${outcome.reservations[0]?.code ?? outcome.waitlists[0]?.code}」）：`,
      ...outcome.reservations.map((r) => `• 訂位 ${r.code}｜${r.date} ${r.time}｜${r.guestCount} 位`),
      ...outcome.waitlists.map((w) => `• 候補 ${w.code}｜${w.date} ${w.time}｜${w.guestCount} 位`),
    ];
    return { text: lines.join("\n"), reservation: null };
  }
  if (outcome.error === "ALREADY_FINAL") {
    return { text: `${outcome.waitlist.code} 目前狀態為「${STATUS_LABELS[outcome.waitlist.status] ?? outcome.waitlist.status}」，無法重複取消。`, reservation: null };
  }
  if (outcome.error) {
    return { text: `取消失敗：${outcome.error}`, reservation: null };
  }

  clearConversation(userId);
  const delivered = await dispatchNotifications(outcome.notifications ?? []);
  if (outcome.reservation) {
    const lines = [`已取消訂位 ${outcome.reservation.code}（${outcome.reservation.date} ${outcome.reservation.time}，${outcome.reservation.guestName}），並已同步取消用餐提醒。`];
    if (outcome.offered) {
      lines.push(`已通知候補第 1 位 ${outcome.offered.guestName}（${outcome.offered.code}）保留 ${outcome.offered.tableCapacity} 人桌，請於 10 分鐘內（${outcome.offered.holdExpiresTime} 前）確認。`);
    }
    return {
      text: lines.join("\n"),
      reservation: outcome.reservation,
      notifications: delivered,
    };
  }

  const lines = [`已取消候補 ${outcome.waitlist.code}（${outcome.waitlist.date} ${outcome.waitlist.time}，${outcome.waitlist.guestName}）。`];
  if (outcome.offered) {
    lines.push(`已將保留桌位轉通知下一位候補 ${outcome.offered.guestName}（${outcome.offered.code}）。`);
  }
  return { text: lines.join("\n"), reservation: null, notifications: delivered };
}

async function handleConfirmHold(code) {
  const outcome = confirmWaitlistHold(code);
  if (outcome.error === "NOT_FOUND") {
    return { text: `查無候補編號 ${code}。`, reservation: null };
  }
  if (outcome.error === "EXPIRED") {
    const delivered = await dispatchNotifications(outcome.notifications ?? []);
    return {
      text: `很抱歉，${outcome.waitlist.code} 的 10 分鐘保留時限已逾時，保留已自動取消。`,
      reservation: null,
      notifications: delivered,
    };
  }
  if (outcome.error === "NOT_OFFERED") {
    return {
      text: `候補 ${outcome.waitlist.code} 目前狀態為「${STATUS_LABELS[outcome.waitlist.status] ?? outcome.waitlist.status}」，不需要確認保留。`,
      reservation: null,
    };
  }
  if (outcome.error) {
    return { text: "不好意思，保留的桌位目前無法完成確認，請重新預約。", reservation: null };
  }

  const delivered = await dispatchNotifications(outcome.notifications ?? []);
  return {
    text: `候補保留已確認，訂位成立！\n${reservationSummary(outcome.reservation)}\n\n系統已加入用餐前 60 分鐘提醒，期待您的光臨！`,
    reservation: outcome.reservation,
    notifications: delivered,
  };
}

async function handleDeclineHold(code) {
  const outcome = declineWaitlistHold(code, "declined");
  if (outcome.error) {
    return { text: `無法放棄 ${code}：目前不在保留等待確認狀態。`, reservation: null };
  }
  const delivered = await dispatchNotifications(outcome.notifications ?? []);
  const lines = [`已放棄候補保留 ${outcome.waitlist.code}。`];
  if (outcome.offered) {
    lines.push(`系統已通知下一位候補 ${outcome.offered.guestName}（${outcome.offered.code}）保留桌位。`);
  } else {
    lines.push("目前候補佇列已空，桌位已釋出開放一般訂位。");
  }
  return { text: lines.join("\n"), reservation: null, notifications: delivered };
}

async function handleSetSimulatedTime(rawSpec) {
  const trimmed = String(rawSpec ?? "").trim();
  if (/^(reset|恢復|還原|真實時間|清除)$/iu.test(trimmed)) {
    const clock = setSimulatedClock("", "");
    const due = processDueEvents();
    const delivered = await dispatchNotifications(due.notifications);
    return {
      text: `已恢復為真實系統時間：${clock.label}。${delivered.length ? `\n已觸發 ${delivered.length} 筆通知。` : ""}`,
      reservation: null,
      notifications: delivered,
      clockChanged: true,
    };
  }

  let targetDate = "";
  let targetTime = "";

  const fullMatch = /(20\d{2})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2})[:：](\d{2})/u.exec(trimmed);
  if (fullMatch) {
    targetDate = validDate(Number(fullMatch[1]), Number(fullMatch[2]), Number(fullMatch[3])) ?? "";
    targetTime = validClockTime(`${fullMatch[4]}:${fullMatch[5]}`) ?? "";
  } else {
    const mdMatch = /(\d{1,2})[/-](\d{1,2})\s+(\d{1,2})[:：](\d{2})/u.exec(trimmed);
    if (mdMatch) {
      const year = Number(todayDate().slice(0, 4));
      targetDate = validDate(year, Number(mdMatch[1]), Number(mdMatch[2])) ?? "";
      targetTime = validClockTime(`${mdMatch[3]}:${mdMatch[4]}`) ?? "";
    } else {
      const tMatch = /^(\d{1,2})[:：](\d{2})$/u.exec(trimmed);
      if (tMatch) {
        targetDate = todayDate();
        targetTime = validClockTime(`${tMatch[1]}:${tMatch[2]}`) ?? "";
      }
    }
  }

  if (!targetDate || !targetTime) {
    return {
      text: "時間格式不正確，請輸入例如「設定時間 2026-12-24 11:00」或「恢復真實時間」。",
      reservation: null,
    };
  }

  const clock = setSimulatedClock(targetDate, targetTime);
  const due = processDueEvents();
  const delivered = await dispatchNotifications(due.notifications);
  const lines = [`已設定模擬時間為：${clock.label}`];
  if (delivered.length === 0) {
    lines.push("目前沒有到期的用餐提醒或保留逾時事件。");
  } else {
    lines.push(`本次觸發 ${delivered.length} 筆通知：`);
    for (const item of delivered) {
      lines.push(`• [${item.targetCode}] ${item.message}`);
    }
  }

  return {
    text: lines.join("\n"),
    reservation: null,
    notifications: delivered,
    clockChanged: true,
  };
}

function askForDetails(userId, draft, updates, userText, prefixNote = "") {
  if (updates.date?.invalid) {
    return saveDraft(
      userId,
      draft,
      userText,
      prependNote(prefixNote, "日期格式或日期不存在，請重新提供，例如 2026/12/24。"),
    );
  }
  if (updates.time?.invalid) {
    return saveDraft(
      userId,
      draft,
      userText,
      prependNote(prefixNote, "時間格式不正確，請用 24 小時制，例如 12:00 或 18:00。"),
    );
  }
  if (updates.time?.ambiguous) {
    return saveDraft(
      userId,
      draft,
      userText,
      prependNote(prefixNote, "請說明中午或晚上，或直接使用 24 小時制，例如 12:00、18:00。"),
    );
  }
  if (updates.phoneInvalid) {
    return saveDraft(
      userId,
      draft,
      userText,
      prependNote(prefixNote, "聯絡電話格式似乎不完整，請提供台灣手機或市話號碼，例如 0900-000-001。"),
    );
  }

  const progress = recordedSummaryLine(draft);
  const withProgress = (prompt) => prependNote(prefixNote, progress ? `${progress}\n${prompt}` : prompt);

  if (!draft.date) {
    return saveDraft(userId, draft, userText, withProgress("請問想預約哪一天？可回覆「明天」或「12 月 24 日」。"));
  }
  if (draft.date < todayDate()) {
    return saveDraft(userId, { ...draft, date: "" }, userText, prependNote(prefixNote, "請提供今天或之後的日期。"));
  }
  if (!draft.time) {
    return saveDraft(userId, draft, userText, withProgress("請問想預約幾點？中午可訂 11:30–13:00，晚上可訂 17:00–18:30。"));
  }
  if (!isWithinReservationHours(draft.time)) {
    return saveDraft(
      userId,
      { ...draft, time: "" },
      userText,
      prependNote(prefixNote, `您提供的時間（${draft.time}）不在可訂位時段內。\n${restaurantInfo}\n\n請重新提供營業時段內的時間。`),
    );
  }
  if (draft.date === todayDate() && draft.time <= todayTime()) {
    return saveDraft(userId, { ...draft, time: "" }, userText, prependNote(prefixNote, "這個時間已經過了，請提供稍晚或其他日期的時間。"));
  }
  if (!draft.guestCount) {
    return saveDraft(userId, draft, userText, withProgress("請問一共有幾位用餐？"));
  }
  if (draft.guestCount > 36) {
    return saveDraft(
      userId,
      { ...draft, guestCount: null },
      userText,
      prependNote(prefixNote, `本店最多可安排 36 位，${restaurantInfo}\n\n請重新提供人數。`),
    );
  }
  if (!draft.phone) {
    return saveDraft(userId, draft, userText, withProgress("請提供聯絡電話，例如 0900-000-001。"));
  }

  // Feature ④: Duplicate / overlap check using the phone Hash Table (no table held yet).
  if (!draft.duplicateConfirmed) {
    const overlap = findOverlappingForPhone(draft.phone, draft.date, draft.time);
    if (overlap.reservation) {
      const r = overlap.reservation;
      const prompt = [
        `這支電話（${formatPhoneDisplay(draft.phone)}）在 ${shortDate(draft.date)} 已有 ${r.time} 的訂位（${r.code}，${r.guestCount} 人），和這次 ${draft.time} 的時間重疊，請問是重複訂位嗎？`,
        "要再訂一筆請回覆「確認」；不需要請回覆「取消」。",
      ].join("\n");
      return saveDraft(userId, { ...draft, pendingKind: "duplicate" }, userText, prependNote(prefixNote, prompt), true);
    }
    if (overlap.waitlist) {
      const w = overlap.waitlist;
      const prompt = [
        `這支電話（${formatPhoneDisplay(draft.phone)}）在 ${shortDate(draft.date)} 已有 ${w.time} 的候補（${w.code}，${w.guestCount} 人），和這次 ${draft.time} 的時間重疊，請問是重複訂位嗎？`,
        "要繼續請回覆「確認」；不需要請回覆「取消」。",
      ].join("\n");
      return saveDraft(userId, { ...draft, pendingKind: "duplicate" }, userText, prependNote(prefixNote, prompt), true);
    }
  }

  // Check table inventory.
  const plans = getTablePlans(draft.date, draft.time, draft.guestCount);
  if (plans.length === 0) {
    const cap = requiredTableCapacity(draft.guestCount);
    if (cap) {
      const prompt = [
        `不好意思，${shortDate(draft.date)} ${draft.time} 的 ${cap} 人桌目前已客滿，請問要不要登記候補？`,
        "要登記候補請回覆「確認」或「候補」；不需要請回覆「取消」。",
      ].join("\n");
      return saveDraft(userId, { ...draft, pendingKind: "waitlist" }, userText, prependNote(prefixNote, prompt), true);
    }
    return saveDraft(
      userId,
      draft,
      userText,
      prependNote(prefixNote, `抱歉，這個時段沒有合適的拆桌座位，請換一個時間。\n${restaurantInfo}`),
    );
  }

  // For <= 4 guests with a direct single table available, confirm & create reservation right away.
  if (draft.guestCount <= 4) {
    return finishReservation(userId, draft, plans[0], userText);
  }

  // For 5+ guests requiring split tables, present A/B options.
  const response = prependNote(prefixNote, confirmationPrompt(draft, plans));
  return saveDraft(userId, { ...draft, planOptions: plans, pendingKind: "plan" }, userText, response, true);
}

function handleConfirmedWaitlistJoin(userId, draft) {
  const joined = joinWaitlist({
    date: draft.date,
    time: draft.time,
    guestCount: draft.guestCount,
    guestName: draft.guestName,
    phone: draft.phone,
    lineUserId: userId,
  });
  clearConversation(userId);
  if (!joined) {
    return { text: "抱歉，目前僅提供 2 人桌與 4 人桌候補排隊。", reservation: null };
  }
  const { item, position } = joined;
  return {
    text: [
      "已為您登記候補！",
      `候補編號：${item.code}`,
      `姓名：${item.guestName}`,
      `日期時間：${item.date} ${item.time}（${item.tableCapacity} 人桌，${item.guestCount} 位）`,
      `您目前是第 ${position} 位候補。若有空位釋出，系統會立即通知您！`,
    ].join("\n"),
    reservation: null,
  };
}

function parseFastCommand(text) {
  const trimmed = text.trim();

  const timeMatch = /^(?:設定模擬時間|設定時間|模擬時間|\/time)\s+(.+)$/iu.exec(trimmed);
  if (timeMatch) return { kind: "set_time", value: timeMatch[1].trim() };
  if (/^(?:恢復真實時間|重設時間|清除模擬時間)$/iu.test(trimmed)) return { kind: "set_time", value: "reset" };

  const lookupMatch = /^(?:查詢|查|query|lookup)\s*[:：]?\s*(.+)$/iu.exec(trimmed);
  if (lookupMatch) return { kind: "lookup", target: lookupMatch[1].trim() };
  if (/^(?:[RW]\d{1,5}|#\d{1,5})$/iu.test(trimmed)) return { kind: "lookup", target: trimmed };

  const cancelMatch = /^(?:取消|退訂|刪除)\s*[:：]?\s*(.+)$/iu.exec(trimmed);
  if (cancelMatch) {
    const rest = cancelMatch[1].trim();
    if (!/^(?:這次|這個|目前|訂位流程|重複訂位|候補)$/iu.test(rest)) {
      return { kind: "cancel_target", target: rest };
    }
  }

  const confirmCodeMatch = /^(?:確認|confirm)\s*[:：]?\s*(W\d{1,5})$/iu.exec(trimmed);
  if (confirmCodeMatch) return { kind: "confirm_hold", code: confirmCodeMatch[1].trim() };

  const declineCodeMatch = /^(?:放棄|拒絕|decline)\s*[:：]?\s*(W\d{1,5})$/iu.exec(trimmed);
  if (declineCodeMatch) return { kind: "decline_hold", code: declineCodeMatch[1].trim() };

  return null;
}

function handlePendingDecision(userId, conversation, draft, decision, text) {
  if (decision === "confirm") {
    if (draft.pendingKind === "duplicate") {
      return askForDetails(
        userId,
        { ...draft, pendingKind: "", duplicateConfirmed: true },
        {},
        text,
      );
    }
    if (draft.pendingKind === "waitlist") {
      return handleConfirmedWaitlistJoin(userId, draft);
    }
    if (draft.guestCount <= 4 && draft.planOptions?.length > 0) {
      return finishReservation(userId, draft, draft.planOptions[0], text);
    }
    if (draft.planOptions?.length === 1) {
      return finishReservation(userId, draft, draft.planOptions[0], text);
    }
  }

  if (decision === "decline") {
    const wasDuplicate = draft.pendingKind === "duplicate";
    const wasWaitlist = draft.pendingKind === "waitlist";
    clearConversation(userId);
    if (wasDuplicate) {
      return { text: "已取消這次的重複訂位，您原本的訂位不受影響。", reservation: null };
    }
    if (wasWaitlist) {
      return { text: "已取消登記候補。若要預約其他時段，歡迎再告訴我。", reservation: null };
    }
    return { text: "已取消目前的訂位流程。若要重新預約，請告訴我日期、時間、人數和電話。", reservation: null };
  }

  return null;
}

function handleWithRules(userId, text, conversation, draft) {
  if (conversation.awaitingConfirmation) {
    if (draft.pendingKind === "plan" || draft.guestCount > 4) {
      const selectedPlan = findPlanChoice(text, draft.planOptions ?? []);
      if (selectedPlan) return finishReservation(userId, draft, selectedPlan, text);
    }
    if (confirmWords(text)) {
      const handled = handlePendingDecision(userId, conversation, draft, "confirm", text);
      if (handled) return handled;
    }
    if (declineWords(text)) {
      const handled = handlePendingDecision(userId, conversation, draft, "decline", text);
      if (handled) return handled;
    }
  }

  const updates = parseUpdates(text);
  const nextDraft = applyUpdates(draft, updates);
  return askForDetails(userId, nextDraft, updates, text);
}

function updatesFromGemini(analysis) {
  let date = null;
  if (analysis.dateInvalid) {
    date = { invalid: true };
  } else if (analysis.date) {
    const valid = validIsoDate(analysis.date);
    date = valid ? { value: valid } : { invalid: true };
  }

  let time = null;
  if (analysis.timeInvalid) {
    time = { invalid: true };
  } else if (analysis.timeAmbiguous) {
    time = { ambiguous: true };
  } else if (analysis.time) {
    const valid = validClockTime(analysis.time);
    time = valid ? { value: valid } : { invalid: true };
  }

  let phone = null;
  let phoneInvalid = false;
  if (analysis.phone) {
    const normalized = normalizePhoneValue(analysis.phone);
    if (normalized) phone = normalized;
    else phoneInvalid = true;
  }

  return {
    date,
    time,
    guestCount: analysis.guestCount,
    guestName: analysis.guestName,
    phone,
    phoneInvalid,
  };
}

export async function handleMessage(userId, message) {
  const text = message.trim();
  const command = text.toLocaleLowerCase("en-US");
  const withMeta = (result, engine, model = null) => ({ ...result, meta: { engine, model } });

  // 1. Fast deterministic commands & shortcuts (0 API quota).
  if (command === "/help" || text === "幫助" || text === "訂位說明") {
    return withMeta({ text: helpText(), reservation: null }, "fast-path");
  }
  if (command === "/new") clearConversation(userId);

  const fastCmd = parseFastCommand(text);
  if (fastCmd) {
    if (fastCmd.kind === "set_time") {
      return withMeta(await handleSetSimulatedTime(fastCmd.value), "fast-path");
    }
    if (fastCmd.kind === "lookup") {
      return withMeta({ text: formatLookupReply(fastCmd.target), reservation: null }, "fast-path");
    }
    if (fastCmd.kind === "cancel_target") {
      return withMeta(await handleCancelTarget(userId, fastCmd.target, text), "fast-path");
    }
    if (fastCmd.kind === "confirm_hold") {
      return withMeta(await handleConfirmHold(fastCmd.code), "fast-path");
    }
    if (fastCmd.kind === "decline_hold") {
      return withMeta(await handleDeclineHold(fastCmd.code), "fast-path");
    }
  }

  const conversation = getConversation(userId);
  let draft = emptyDraft(conversation.draft ?? {});

  // 2. Fast confirmation / decline when awaiting user reply or when user has an active waitlist hold.
  if (conversation.awaitingConfirmation) {
    if (draft.pendingKind === "plan" || draft.guestCount > 4) {
      const selectedPlan = findPlanChoice(text, draft.planOptions ?? []);
      if (selectedPlan) return withMeta(finishReservation(userId, draft, selectedPlan, text), "fast-path");
    }
    if (confirmWords(text)) {
      const handled = handlePendingDecision(userId, conversation, draft, "confirm", text);
      if (handled) return withMeta(handled, "fast-path");
    }
    if (declineWords(text)) {
      const handled = handlePendingDecision(userId, conversation, draft, "decline", text);
      if (handled) return withMeta(handled, "fast-path");
    }
  } else {
    const activeHold = findActiveHoldForUser(userId);
    if (activeHold && confirmWords(text)) {
      return withMeta(await handleConfirmHold(activeHold.code), "fast-path");
    }
    if (activeHold && declineWords(text)) {
      return withMeta(await handleDeclineHold(activeHold.code), "fast-path");
    }
    if (command === "/cancel" || declineWords(text)) {
      clearConversation(userId);
      return withMeta(
        { text: "已取消目前的訂位流程。若要重新預約，請告訴我日期、時間、人數和電話。", reservation: null },
        "fast-path",
      );
    }
  }

  // 2.5 Fast path for clear, complete rule-parseable booking messages (no question marks / ambiguity).
  if (!conversation.awaitingConfirmation && !/[?？]/u.test(text)) {
    const quickUpdates = parseUpdates(text);
    if (
      quickUpdates.date?.value
      && quickUpdates.time?.value
      && quickUpdates.guestCount
      && quickUpdates.phone
      && !quickUpdates.date?.invalid
      && !quickUpdates.time?.invalid
      && !quickUpdates.time?.ambiguous
    ) {
      const nextDraft = applyUpdates(draft, quickUpdates);
      return withMeta(askForDetails(userId, nextDraft, quickUpdates, text), "fast-path");
    }
  }

  // 3. Gemini multi-model semantic parsing (with automatic fallback & cooldown).
  if (isGeminiEnabled()) {
    const activeHold = findActiveHoldForUser(userId);
    const planDescriptions = (draft.planOptions ?? []).map(
      (plan, index) => `${String.fromCharCode(65 + index)}：${planLabel(plan)}`,
    );
    const geminiResult = await analyzeReservationMessage({
      message: text,
      draft,
      awaitingConfirmation: conversation.awaitingConfirmation,
      pendingKind: draft.pendingKind,
      hasActiveHold: Boolean(activeHold),
      planDescriptions,
      recentMessages: draft.recentMessages,
      todayDate: todayDate(),
      nowTime: todayTime(),
      restaurantInfo,
    });

    if (geminiResult) {
      const { model, analysis } = geminiResult;

      if (analysis.intent === "set_time" && analysis.simDateTime) {
        return withMeta(await handleSetSimulatedTime(analysis.simDateTime), "gemini", model);
      }
      if (analysis.intent === "lookup" && analysis.lookupTarget) {
        return withMeta({ text: formatLookupReply(analysis.lookupTarget), reservation: null }, "gemini", model);
      }
      if (analysis.intent === "cancel_booking" && analysis.lookupTarget) {
        return withMeta(await handleCancelTarget(userId, analysis.lookupTarget, text), "gemini", model);
      }
      if (analysis.intent === "help") {
        return withMeta({ text: analysis.reply ? `${analysis.reply}\n\n${restaurantInfo}` : helpText(), reservation: null }, "gemini", model);
      }
      if (analysis.intent === "cancel_flow") {
        clearConversation(userId);
        return withMeta(
          { text: analysis.reply || "已取消目前的訂位流程。若要重新預約，請告訴我日期、時間、人數和電話。", reservation: null },
          "gemini",
          model,
        );
      }

      if (conversation.awaitingConfirmation) {
        if (analysis.intent === "select_plan" && draft.guestCount > 4) {
          const index = analysis.planChoice ? analysis.planChoice.charCodeAt(0) - 65 : -1;
          const selectedPlan = index >= 0 ? draft.planOptions[index] : null;
          if (selectedPlan) return withMeta(finishReservation(userId, draft, selectedPlan, text), "gemini", model);
        }
        if (analysis.intent === "confirm") {
          const handled = handlePendingDecision(userId, conversation, draft, "confirm", text);
          if (handled) return withMeta(handled, "gemini", model);
        }
        if (analysis.intent === "decline") {
          const handled = handlePendingDecision(userId, conversation, draft, "decline", text);
          if (handled) return withMeta(handled, "gemini", model);
        }
      } else if (activeHold) {
        if (analysis.intent === "confirm") {
          return withMeta(await handleConfirmHold(activeHold.code), "gemini", model);
        }
        if (analysis.intent === "decline") {
          return withMeta(await handleDeclineHold(activeHold.code), "gemini", model);
        }
      }

      const updates = updatesFromGemini(analysis);
      // Merge regex phone/name fallback if Gemini left them blank while regex caught them.
      if (!updates.phone) {
        const regexPhone = parsePhone(text);
        if (regexPhone) {
          updates.phone = regexPhone;
          updates.phoneInvalid = false;
        }
      }
      if (!updates.guestName) {
        const regexName = parseGuestName(text);
        if (regexName) updates.guestName = regexName;
      }

      if (hasAnyUpdate(updates) || updates.phoneInvalid) {
        draft = applyUpdates(draft, updates);
        return withMeta(askForDetails(userId, draft, updates, text, analysis.reply), "gemini", model);
      }

      if (analysis.intent === "inquiry" || analysis.intent === "other") {
        const baseReply = analysis.reply || "您好，如需訂位，請告訴我預約日期、時間、人數與聯絡電話。";
        if (conversation.awaitingConfirmation && draft.pendingKind === "plan") {
          const reply = `${baseReply}\n\n您目前有一筆待確認的訂位：\n${confirmationPrompt(draft, draft.planOptions)}`;
          return withMeta(saveDraft(userId, draft, text, reply, true), "gemini", model);
        }
        return withMeta(saveDraft(userId, draft, text, baseReply, conversation.awaitingConfirmation), "gemini", model);
      }

      return withMeta(askForDetails(userId, draft, updates, text, analysis.reply), "gemini", model);
    }
  }

  // 4. Graceful rule-based fallback.
  return withMeta(handleWithRules(userId, text, conversation, draft), "rules");
}
