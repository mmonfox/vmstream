const LOOKALIKE = new Map(Object.entries({
  а: 'a', А: 'A', в: 'b', В: 'B', е: 'e', Е: 'E', к: 'k', К: 'K', м: 'm', М: 'M', н: 'h', Н: 'H',
  о: 'o', О: 'O', р: 'p', Р: 'P', с: 'c', С: 'C', т: 't', Т: 'T', у: 'y', У: 'Y', х: 'x', Х: 'X',
  і: 'i', І: 'I', ј: 'j', Ј: 'J', ѕ: 's', Ѕ: 'S', ԁ: 'd', һ: 'h', ӏ: 'l', Ӏ: 'I', ү: 'y', Ү: 'Y',
  ԛ: 'q', ԝ: 'w', ѵ: 'v',
  α: 'a', Α: 'A', β: 'b', Β: 'B', γ: 'y', ε: 'e', Ε: 'E', Ζ: 'Z', η: 'n', Η: 'H', ι: 'i', Ι: 'I',
  κ: 'k', Κ: 'K', Μ: 'M', ν: 'v', Ν: 'N', ο: 'o', Ο: 'O', ρ: 'p', Ρ: 'P', τ: 't', Τ: 'T', υ: 'u',
  Υ: 'Y', χ: 'x', Χ: 'X', ω: 'w',
  ı: 'i', ɑ: 'a', ɡ: 'g', ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ø: 'o', Ø: 'O', ħ: 'h', ŧ: 't', ð: 'd',
  þ: 'th', ß: 'ss', æ: 'ae', Æ: 'AE', œ: 'oe', Œ: 'OE',
}));

const STRIP = /[\p{Mn}\p{Me}\p{Cf}]/u;

export function foldLetters(text) {
  let out = '';
  for (const ch of String(text).normalize('NFKD')) {
    if (STRIP.test(ch)) continue;
    out += LOOKALIKE.get(ch) ?? ch;
  }
  return out.toLowerCase();
}

export function ordinal(n) {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const end = teen ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th';
  return `${n}${end}`;
}
