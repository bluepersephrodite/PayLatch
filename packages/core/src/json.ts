/**
 * BigInt-safe JSON helpers.
 *
 * PayLatch carries token amounts as `bigint` because base units can exceed
 * `Number.MAX_SAFE_INTEGER`. `JSON.stringify` throws on `bigint`, so anything
 * that serializes a result must go through these helpers.
 */

/** `JSON.stringify` replacer that renders bigints as decimal strings. */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/** Serialize any PayLatch value (results, records, events) to JSON. */
export function toJson(value: unknown, space?: number): string {
  return JSON.stringify(value, bigintReplacer, space);
}

/** Deep-convert bigints to decimal strings, producing a plain JSON-safe value. */
export function toJsonSafe<T>(value: T): unknown {
  return JSON.parse(toJson(value)) as unknown;
}
