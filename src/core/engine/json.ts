// JSON.stringify throws on a BigInt, and integer bindings are BigInt so CEL reads them as int.
// A JSON number is a double, so values outside its exact range become decimal strings rather than
// silently rounding.
export const bigintReplacer = (_key: string, value: unknown): unknown => {
  if (typeof value !== 'bigint') {
    return value;
  }

  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value.toString();
};
