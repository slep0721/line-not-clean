import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.mjs";

export function verifyLineSignature(rawBody, signature) {
  if (!signature) return false;
  const expected = createHmac("sha256", config.lineChannelSecret).update(rawBody).digest();
  let received;
  try {
    received = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function isRealLineUserId(userId) {
  return typeof userId === "string" && /^U[0-9a-f]{16,}$/iu.test(userId.trim());
}

export async function replyText(replyToken, text) {
  const boundedText = text.length > 4900 ? `${text.slice(0, 4890)}……` : text;
  const response = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.lineChannelAccessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: "text", text: boundedText }],
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`LINE 回覆失敗：HTTP ${response.status} ${detail}`);
  }
}

export async function pushText(userId, text) {
  if (!config.linePushEnabled) {
    return { sent: false, reason: "LINE_PUSH_DISABLED" };
  }
  if (!isRealLineUserId(userId)) {
    return { sent: false, reason: "NOT_LINE_USER" };
  }

  const boundedText = text.length > 4900 ? `${text.slice(0, 4890)}……` : text;
  try {
    const response = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.lineChannelAccessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: userId,
        messages: [{ type: "text", text: boundedText }],
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.warn(`[line] 推播失敗（HTTP ${response.status}）：${detail.slice(0, 180)}`);
      return { sent: false, reason: `HTTP_${response.status}` };
    }
    return { sent: true, reason: "OK" };
  } catch (error) {
    console.warn(`[line] 推播連線異常：${error.message}`);
    return { sent: false, reason: "NETWORK_ERROR" };
  }
}
