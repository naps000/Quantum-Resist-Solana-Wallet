/**
 * Check a Telegram Mini App's `initData`: Telegram signs it with a key
 * derived from the bot token, so only Telegram can produce it.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type TelegramUser = { id: number; first_name?: string; username?: string };

export function verifyInitData(initData: string, botToken: string, maxAgeSeconds = 24 * 3600): TelegramUser {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) throw new Error("initData has no hash");
  params.delete("hash");
  const checkString = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(checkString).digest();
  const given = Buffer.from(hash, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("initData signature is invalid");
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSeconds) throw new Error("initData is too old; reopen the wallet");
  const user = JSON.parse(params.get("user") ?? "null") as TelegramUser | null;
  if (!user?.id) throw new Error("initData has no user");
  return user;
}

/** Build signed initData, for tests. */
export function signInitData(fields: Record<string, string>, botToken: string): string {
  const checkString = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(checkString).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}
