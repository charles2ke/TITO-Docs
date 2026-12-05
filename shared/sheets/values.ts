// Cell values: literals typed into cells, errors, coercions and comparisons (following Excel).

export type ErrorCode = '#NULL!' | '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#NUM!' | '#N/A' | '#ERROR!';
export const ERROR_CODES: readonly ErrorCode[] = [
  '#NULL!',
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
  '#ERROR!',
];

/** An error value such as #DIV/0!. Functions throw these; cells hold them as values. */
export class CellError {
  readonly code: ErrorCode;
  readonly message: string;

  constructor(code: ErrorCode, message = '') {
    this.code = code;
    this.message = message;
  }
}

export type Value = number | string | boolean | CellError | null;

/** Longest text a cell may hold or a formula may produce. */
export const MAX_TEXT_LENGTH = 50_000;

export const isFormula = (raw: string): boolean => raw.length > 1 && raw[0] === '=';

/** Parses typed numbers such as `12`, `-1,234.5`, `.5`, `1e3` and `15%`; null if `text` isn't one. */
export function parseNumber(text: string): number | null {
  const match = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?(%?)$/.exec(text.trim());
  if (!match || (!match[2] && !match[3])) return null;
  const value = Number(`${match[1]}${match[2].replaceAll(',', '') || '0'}.${match[3] || '0'}e${match[4] || '0'}`);
  if (!Number.isFinite(value)) return null;
  return match[5] ? value / 100 : value;
}

/** The value of a cell that doesn't hold a formula. A leading apostrophe forces text. */
export function parseLiteral(raw: string): Value {
  if (raw === '') return null;
  if (raw[0] === "'") return raw.slice(1);
  const number = parseNumber(raw);
  if (number !== null) return number;
  const upper = raw.toUpperCase();
  if (upper === 'TRUE') return true;
  if (upper === 'FALSE') return false;
  const code = ERROR_CODES.find((candidate) => candidate === upper);
  return code ? new CellError(code) : raw;
}

export const round15 = (value: number): number => Number(value.toPrecision(15));

/** Numbers converted to text in formulas (`=1/3&""`): up to 15 significant digits. */
export function numberToText(value: number): string {
  if (value === 0) return '0';
  return String(round15(value)).replace('e', 'E');
}

/** Numbers shown in the grid: at most 10 decimals, very large or small ones in scientific notation. */
export function displayNumber(value: number): string {
  if (value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1e15 || abs < 1e-9) {
    const [mantissa, exponent] = value.toExponential(5).split('e');
    return `${mantissa.replace(/\.?0+$/, '')}E${exponent}`;
  }
  return round15(value).toFixed(10).replace(/\.?0+$/, '');
}

export function displayValue(value: Value): string {
  if (value === null) return '';
  if (typeof value === 'number') return displayNumber(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof CellError) return value.code;
  return value;
}

const clip = (text: string): string => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

/** Converts a value for arithmetic, throwing errors and non-numeric text. */
export function toNumber(value: Value): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null) return 0;
  if (value instanceof CellError) throw value;
  const number = parseNumber(value);
  if (number === null) throw new CellError('#VALUE!', `"${clip(value)}" isn't a number.`);
  return number;
}

export function toText(value: Value): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return numberToText(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value === null) return '';
  throw value;
}

export function toBoolean(value: Value): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (value === null) return false;
  if (value instanceof CellError) throw value;
  const upper = value.toUpperCase();
  if (upper === 'TRUE') return true;
  if (upper === 'FALSE') return false;
  throw new CellError('#VALUE!', `"${clip(value)}" isn't TRUE or FALSE.`);
}

const rank = (value: Value): number => (typeof value === 'number' ? 0 : typeof value === 'string' ? 1 : 2);
const blankLike = (other: Value): Value => (typeof other === 'string' ? '' : typeof other === 'boolean' ? false : 0);

/** Orders values like Excel: numbers < text < booleans, text case-insensitively, blanks like the other side. */
export function compareValues(a: Value, b: Value): number {
  if (a instanceof CellError) throw a;
  if (b instanceof CellError) throw b;
  if (a === null) a = blankLike(b);
  if (b === null) b = blankLike(a);
  if (rank(a) !== rank(b)) return rank(a) < rank(b) ? -1 : 1;
  if (typeof a === 'number') {
    const x = round15(a);
    const y = round15(b as number);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'string') {
    const x = a.toLowerCase();
    const y = (b as string).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a === b ? 0 : a ? 1 : -1;
}

export const hasWildcards = (pattern: string): boolean => /[*?~]/.test(pattern);

/** Case-insensitive full match with `*`, `?` and `~` escapes, in O(pattern × text) without backtracking blow-ups. */
export function wildcardMatch(pattern: string, text: string): boolean {
  const lower = pattern.toLowerCase();
  const tokens: { char: string; wild: boolean }[] = [];
  for (let i = 0; i < lower.length; i++) {
    const char = lower[i];
    if (char === '~' && '*?~'.includes(lower[i + 1] ?? '')) tokens.push({ char: lower[++i], wild: false });
    else tokens.push({ char, wild: char === '*' || char === '?' });
  }
  const target = text.toLowerCase();
  let pi = 0;
  let ti = 0;
  let star = -1;
  let mark = 0;
  while (ti < target.length) {
    const token = tokens[pi];
    if (token && (token.wild ? token.char === '?' : token.char === target[ti])) {
      pi++;
      ti++;
    } else if (token?.wild && token.char === '*') {
      star = pi++;
      mark = ti;
    } else if (star >= 0) {
      pi = star + 1;
      ti = ++mark;
    } else {
      return false;
    }
  }
  while (tokens[pi]?.wild && tokens[pi].char === '*') pi++;
  return pi === tokens.length;
}
