/**
 * Two spellings of one name give the same key: capital letters, spaces and dashes do not count, so "Coke 290ml" is "COKE 290 ml".
 * What stands between two digits does count ("1.5L" is not "15L"), and so do + and % ("Vitamin C+").
 */
export function nameKey(name) {
  const text = name.normalize('NFKC').toLowerCase().trim();
  const key = text.replace(/[^\p{L}\p{M}\p{N}+%]+/gu, (gap, at) => (
    /\p{N}/u.test(text[at - 1] ?? '') && /\p{N}/u.test(text[at + gap.length] ?? '') ? gap.trim() || ' ' : ''));
  return key || text;
}

/** The same item may be sold by the piece and as a bundle: those are two products, and may share a name. */
export const sameProduct = (a, b) => nameKey(a.name) === nameKey(b.name)
  && (a.sale_mode ?? 'individual') === (b.sale_mode ?? 'individual') && (a.pack_size ?? null) === (b.pack_size ?? null);

export const sameNameMessage = (product) => (product.is_active
  ? `You already have “${product.name}”. Edit that product instead, or use a different name.`
  : `“${product.name}” is in your archived products. Restore it instead, or use a different name.`);
