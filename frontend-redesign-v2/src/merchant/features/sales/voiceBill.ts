/**
 * Voice billing: "two Parle-G, one milk" → products and quantities. Only the
 * matching lives here, so it can be tested without a microphone. Words are
 * matched against the shop's own products; nothing is priced from speech.
 */

const NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  dozen: 12,
  ek: 1,
  do: 2,
  teen: 3,
  char: 4,
  chaar: 4,
  paanch: 5,
  panch: 5,
  chhe: 6,
  che: 6,
  saat: 7,
  aath: 8,
  nau: 9,
  das: 10,
  एक: 1,
  दो: 2,
  तीन: 3,
  चार: 4,
  पांच: 5,
  पाँच: 5,
  छह: 6,
  सात: 7,
  आठ: 8,
  नौ: 9,
  दस: 10,
};
const FILLER = new Set([
  "of",
  "the",
  "please",
  "packet",
  "packets",
  "piece",
  "pieces",
  "pack",
  "packs",
  "add",
  "ka",
  "ke",
  "ki",
]);

export interface Spoken {
  quantity: number;
  name: string;
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}. ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

/** Splits what was heard into items: a new one starts at "and", a comma or a number word before a name. */
export function parseSpoken(text: string): Spoken[] {
  const items: Spoken[] = [];
  for (const part of text.toLowerCase().split(/,|\band\b|\baur\b|\bplus\b|और/u)) {
    let quantity = 1;
    let name: string[] = [];
    const close = () => {
      if (name.length) items.push({ quantity, name: name.join(" ") });
      name = [];
      quantity = 1;
    };
    const list = words(part);
    list.forEach((word, i) => {
      const number = /^\d{1,3}$/.test(word) ? Number(word) : NUMBERS[word];
      // "milk 1 litre": a number before a size belongs to the name.
      const isSize = /^(kg|kgs|kilo|g|gm|gram|grams|l|ltr|litre|liter|litres|ml|rupees|rs)$/.test(
        list[i + 1] ?? "",
      );
      if (number && !isSize) {
        close();
        quantity = number;
      } else if (!FILLER.has(word)) name.push(word);
    });
    close();
  }
  return items;
}

/** The products a spoken name could mean, best first. One result means it is safe to add. */
export function matchSpoken<T extends { productName: string; variantName: string | null }>(
  name: string,
  products: T[],
): T[] {
  const squash = (text: string) => words(text).join("");
  const wanted = words(name);
  const whole = squash(name);
  if (!whole) return [];
  const exact = products.filter(
    (p) =>
      squash(p.productName) === whole || squash(`${p.productName}${p.variantName ?? ""}`) === whole,
  );
  if (exact.length) return exact;
  return products.filter((p) => {
    const label = `${p.productName} ${p.variantName ?? ""}`;
    const joined = squash(label);
    return (
      joined.includes(whole) ||
      wanted.every((word) =>
        words(label).some(
          (have) => have === word || (word.length > 3 && have.startsWith(word.replace(/s$/, ""))),
        ),
      )
    );
  });
}
