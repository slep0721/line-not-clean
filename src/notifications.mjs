import { updateNotificationDeliveryStatus } from "./database.mjs";
import { isRealLineUserId, pushText } from "./line.mjs";

const listeners = new Set();

export function registerNotificationListener(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function dispatchNotifications(notifications) {
  if (!Array.isArray(notifications) || notifications.length === 0) return [];

  const delivered = [];
  for (const notif of notifications) {
    let status = notif.deliveryStatus || "recorded";
    if (isRealLineUserId(notif.lineUserId)) {
      const pushResult = await pushText(notif.lineUserId, notif.message);
      status = pushResult.sent ? "line_pushed" : `web_only(${pushResult.reason})`;
      updateNotificationDeliveryStatus(notif.id, status);
    } else {
      status = "web_only";
      updateNotificationDeliveryStatus(notif.id, status);
    }

    const enriched = { ...notif, deliveryStatus: status };
    delivered.push(enriched);
    for (const listener of listeners) {
      try {
        listener(enriched);
      } catch {}
    }
  }
  return delivered;
}
