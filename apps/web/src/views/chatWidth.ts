/** How wide the conversation column is, stored on this device. Narrow is the Codex 768 px reading column, the default. */
export const CHAT_WIDTHS = ["narrow", "wide", "full"] as const;
export type ChatWidth = (typeof CHAT_WIDTHS)[number];
/**
 * v2 since the Codex overhaul: the old key held "wide" on every device because the app saved its default on first
 * launch, so it never recorded a choice. A new key starts everyone on the Codex column; Settings › Appearance still
 * offers Wide and Full.
 */
export const CHAT_WIDTH_KEY = "apollo.chatWidth.v2";
export const CHAT_WIDTH_DEFAULT: ChatWidth = "narrow";
export const CHAT_WIDTH_LABELS: Record<ChatWidth, string> = { narrow: "Narrow (768 px)", wide: "Wide (1200 px)", full: "Full window" };
