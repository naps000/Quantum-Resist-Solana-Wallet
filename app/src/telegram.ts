/** The bits of Telegram's Mini App API the wallet uses, with browser fallbacks for local testing. */
type CloudStorage = {
  setItem(key: string, value: string, cb?: (err: string | null, ok?: boolean) => void): void;
  getItem(key: string, cb: (err: string | null, value?: string) => void): void;
  removeItem(key: string, cb?: (err: string | null, ok?: boolean) => void): void;
};

type WebApp = {
  initData: string;
  version: string;
  colorScheme: "light" | "dark";
  ready(): void;
  expand(): void;
  isVersionAtLeast(v: string): boolean;
  CloudStorage: CloudStorage;
  BackButton: { show(): void; hide(): void; onClick(cb: () => void): void; offClick(cb: () => void): void };
  HapticFeedback?: { notificationOccurred(type: "error" | "success" | "warning"): void };
  openLink(url: string): void;
  enableClosingConfirmation?(): void;
  disableClosingConfirmation?(): void;
};

declare global {
  interface Window {
    Telegram?: { WebApp: WebApp };
  }
}

export const tg: WebApp | undefined = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : undefined;

const KEY = "qrw_keystore_v1";
const cloud = () => (tg && tg.isVersionAtLeast("6.9") ? tg.CloudStorage : undefined);

/**
 * The encrypted keystore lives in Telegram CloudStorage (per bot and user,
 * synced across the user's devices). Outside Telegram it falls back to
 * localStorage so the app can be tried in a browser.
 */
export const keystoreStorage = {
  load(): Promise<string | null> {
    const cs = cloud();
    if (!cs) return Promise.resolve(localStorage.getItem(KEY));
    return new Promise((res, rej) => cs.getItem(KEY, (err, v) => (err ? rej(new Error(err)) : res(v || null))));
  },
  save(value: string): Promise<void> {
    const cs = cloud();
    if (!cs) return Promise.resolve(localStorage.setItem(KEY, value));
    return new Promise((res, rej) => cs.setItem(KEY, value, (err) => (err ? rej(new Error(err)) : res())));
  },
  remove(): Promise<void> {
    const cs = cloud();
    if (!cs) return Promise.resolve(localStorage.removeItem(KEY));
    return new Promise((res, rej) => cs.removeItem(KEY, (err) => (err ? rej(new Error(err)) : res())));
  },
};

let back: (() => void) | undefined;
export function setBack(fn?: () => void) {
  if (!tg) return;
  if (back) tg.BackButton.offClick(back);
  back = fn;
  if (fn) {
    tg.BackButton.onClick(fn);
    tg.BackButton.show();
  } else tg.BackButton.hide();
}

export function haptic(type: "error" | "success" | "warning") {
  tg?.HapticFeedback?.notificationOccurred(type);
}

export function openLink(url: string) {
  if (tg) tg.openLink(url);
  else window.open(url, "_blank", "noopener");
}
