import { ApiError } from "./errors.ts";

export const historyPageSize = { default: 50, max: 100 };
export const previewLength = 200;
export const cursorMaxLength = 128;
export const cursorAlphabet = /^[A-Za-z0-9_-]+$/;
const messageId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export type HistoryCursor = [number, string];

export function encodeCursor(cursor: HistoryCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(value: string): HistoryCursor {
  if (value.length > cursorMaxLength || !cursorAlphabet.test(value)) throw new ApiError("invalid_cursor", 400);
  try {
    const decoded: unknown = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
    if (Array.isArray(decoded) && decoded.length === 2) {
      const [stamp, id] = decoded;
      if (typeof stamp === "number" && Number.isFinite(stamp) && stamp >= 0 && stamp <= 8.64e12 &&
          typeof id === "string" && messageId.test(id)) {
        const cursor: HistoryCursor = [stamp, id];
        if (encodeCursor(cursor) === value) return cursor;
      }
    }
  } catch {
    // Syntax and base64 errors are reported without echoing the cursor.
  }
  throw new ApiError("invalid_cursor", 400);
}
