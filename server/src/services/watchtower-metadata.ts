// ---------------------------------------------------------------------------
// Long values in Stripe metadata (500-character cap per value).
//
// Watchtower checkout splits a long value over `key`, `key_2`, `key_3`, ... and
// the webhook joins them back. A session with only `key` reads unchanged.
// ---------------------------------------------------------------------------

export const METADATA_VALUE_MAX = 490;

// A split between text[at - 1] and text[at] is safe when it neither parts a
// surrogate pair nor touches whitespace (a value may be trimmed on the way).
function safeSplit(text: string, at: number): boolean {
  return !/[\uD800-\uDBFF\s]/.test(text[at - 1]!) && !/\s/.test(text[at]!);
}

export function splitMetadata(key: string, value: string): Record<string, string> {
  const out: Record<string, string> = {};
  let rest = value;
  for (let n = 1; rest; n++) {
    let at = rest.length;
    if (at > METADATA_VALUE_MAX) {
      at = METADATA_VALUE_MAX;
      while (at > 1 && !safeSplit(rest, at)) at--;
      // Nothing but whitespace to split in: take the full chunk.
      if (at === 1) at = METADATA_VALUE_MAX;
    }
    out[n === 1 ? key : `${key}_${n}`] = rest.slice(0, at);
    rest = rest.slice(at);
  }
  return out;
}

export function joinMetadata(metadata: Record<string, string>, key: string): string {
  let value = metadata[key] ?? "";
  for (let n = 2; metadata[`${key}_${n}`] !== undefined; n++) value += metadata[`${key}_${n}`];
  return value;
}
