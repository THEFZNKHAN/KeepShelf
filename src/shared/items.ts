import type { SavedItem } from "./types.js";

export type NewItem = Omit<SavedItem, "id" | "savedAt">;

export function isHttpUrl(value: string): boolean {
  try {
    const p = new URL(value.trim());
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
}

/** Item types from the Tabs shelf, which was removed in 2.0. Items of these types are deleted on update. */
const REMOVED_TYPES = new Set(["tab", "link", "note"]);

export function isRemovedType(type: unknown): boolean {
  return typeof type === "string" && REMOVED_TYPES.has(type);
}

/** The shelf without saved tabs, links and notes. Returns the same array when there were none. */
export function withoutRemovedTypes<T extends { type?: unknown }>(items: T[]): T[] {
  return items.some((i) => isRemovedType(i.type)) ? items.filter((i) => !isRemovedType(i.type)) : items;
}
