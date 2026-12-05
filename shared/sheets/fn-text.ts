// Text functions.
import { roundTo } from './fn-math.ts';
import { ANY, TextBuilder, bool, checkLength, eachValue, fn, int, num, scalar, str, type Arg, type FunctionSpec } from './range.ts';
import { CellError, parseNumber, toText } from './values.ts';

const invalid = (message: string) => new CellError('#VALUE!', message);

function count(arg: Arg | undefined, fallback: number): number {
  const value = arg === undefined ? fallback : int(arg);
  if (value < 0) throw invalid("The number of characters can't be negative.");
  return value;
}

function start(arg: Arg | undefined): number {
  const value = arg === undefined ? 1 : int(arg);
  if (value < 1) throw invalid('Positions start at 1.');
  return value;
}

function concat(args: Arg[]): string {
  const text = new TextBuilder();
  eachValue(args, (value) => text.add(toText(value)));
  return text.toString();
}

function find(needle: string, haystack: string, from: number): number {
  if (from > haystack.length + 1) throw invalid('The start position is after the end of the text.');
  const index = haystack.indexOf(needle, from - 1);
  if (index < 0) throw invalid(`"${needle.slice(0, 40)}" wasn't found.`);
  return index + 1;
}

/** Number formats like `0`, `0.00`, `#,##0.0`, `0%` and `$#,##0.00` (dates and other formats aren't supported). */
export function formatNumber(value: number, format: string): string | null {
  const match = /^([^0#.,%]*)([0#,]*)(?:\.([0#]*))?(%?)([^0#]*)$/.exec(format);
  if (!match || (!match[2] && match[3] === undefined)) return null;
  const [, prefix, integerSpec, decimalSpec, percent, suffix] = match;
  const decimals = decimalSpec?.length ?? 0;
  const scaled = percent ? value * 100 : value;
  const rounded = roundTo(Math.abs(scaled), decimals, 'nearest');
  if (rounded >= 1e21) return null;
  let [whole, fraction = ''] = rounded.toFixed(decimals).split('.');
  const minimum = integerSpec.split('0').length - 1;
  whole = minimum === 0 && whole === '0' ? '' : whole.padStart(minimum, '0');
  if (integerSpec.includes(',')) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const required = (decimalSpec ?? '').split('0').length - 1;
  while (fraction.length > required && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  const sign = scaled < 0 && /[1-9]/.test(whole + fraction) ? '-' : '';
  return `${sign}${prefix}${whole}${decimalSpec === undefined ? '' : `.${fraction}`}${percent}${suffix}`;
}

export const TEXT_FUNCTIONS: Record<string, FunctionSpec> = {
  CONCATENATE: fn(1, ANY, concat),
  CONCAT: fn(1, ANY, concat),
  TEXTJOIN: fn(3, ANY, ([delimiter, ignoreEmpty, ...args]) => {
    const separator = str(delimiter);
    const skip = bool(ignoreEmpty);
    const text = new TextBuilder();
    let first = true;
    eachValue(
      args,
      (value) => {
        const part = toText(value);
        if (skip && part === '') return;
        if (!first) text.add(separator);
        text.add(part);
        first = false;
      },
      !skip,
    );
    return text.toString();
  }),
  LEN: fn(1, 1, ([text]) => str(text).length),
  UPPER: fn(1, 1, ([text]) => str(text).toUpperCase()),
  LOWER: fn(1, 1, ([text]) => str(text).toLowerCase()),
  PROPER: fn(1, 1, ([text]) => str(text).toLowerCase().replace(/(?<!\p{L})\p{L}/gu, (letter) => letter.toUpperCase())),
  TRIM: fn(1, 1, ([text]) => str(text).replace(/ {2,}/g, ' ').replace(/^ | $/g, '')),
  LEFT: fn(1, 2, ([text, n]) => str(text).slice(0, count(n, 1))),
  RIGHT: fn(1, 2, ([text, n]) => {
    const value = str(text);
    const length = count(n, 1);
    return length === 0 ? '' : value.slice(Math.max(0, value.length - length));
  }),
  MID: fn(3, 3, ([text, from, n]) => {
    const index = start(from) - 1;
    return str(text).slice(index, index + count(n, 0));
  }),
  SUBSTITUTE: fn(3, 4, ([text, search, replacement, instance]) => {
    const value = str(text);
    const old = str(search);
    const replace = str(replacement);
    if (!old) return value;
    if (instance !== undefined) {
      const nth = start(instance);
      let index = -1;
      for (let i = 0; i < nth; i++) {
        index = value.indexOf(old, index + (i ? old.length : 0));
        if (index < 0) return value;
      }
      checkLength(value.length - old.length + replace.length);
      return value.slice(0, index) + replace + value.slice(index + old.length);
    }
    const parts = value.split(old);
    checkLength(value.length + (parts.length - 1) * (replace.length - old.length));
    return parts.join(replace);
  }),
  REPLACE: fn(4, 4, ([text, from, n, replacement]) => {
    const value = str(text);
    const index = start(from) - 1;
    const replace = str(replacement);
    const result = value.slice(0, index) + replace + value.slice(index + count(n, 0));
    checkLength(result.length);
    return result;
  }),
  FIND: fn(2, 3, ([needle, haystack, from]) => find(str(needle), str(haystack), start(from))),
  SEARCH: fn(2, 3, ([needle, haystack, from]) =>
    find(str(needle).toLowerCase(), str(haystack).toLowerCase(), start(from)),
  ),
  REPT: fn(2, 2, ([text, times]) => {
    const value = str(text);
    const n = count(times, 0);
    checkLength(value.length * n);
    return value.repeat(n);
  }),
  EXACT: fn(2, 2, ([a, b]) => str(a) === str(b)),
  VALUE: fn(1, 1, ([text]) => {
    const value = scalar(text);
    if (value instanceof CellError) throw value;
    if (typeof value === 'number' || value === null) return value ?? 0;
    const number = typeof value === 'string' ? parseNumber(value) : null;
    if (number === null) throw invalid(`"${toText(value).slice(0, 40)}" isn't a number.`);
    return number;
  }),
  TEXT: fn(2, 2, ([value, format]) => {
    const v = scalar(value);
    if (v instanceof CellError) throw v;
    const pattern = str(format);
    const number = typeof v === 'number' ? v : typeof v === 'string' ? parseNumber(v) : null;
    return (number === null ? null : formatNumber(number, pattern)) ?? toText(v);
  }),
  CHAR: fn(1, 1, ([code]) => {
    const n = int(code);
    if (n < 1 || n > 0xffff) throw invalid('The character code must be between 1 and 65535.');
    return String.fromCharCode(n);
  }),
  CODE: fn(1, 1, ([text]) => {
    const value = str(text);
    if (!value) throw invalid('The text is empty.');
    return value.charCodeAt(0);
  }),
  N: fn(1, 1, ([value]) => {
    const v = scalar(value);
    if (v instanceof CellError) throw v;
    return typeof v === 'number' ? v : v === true ? 1 : 0;
  }),
  T: fn(1, 1, ([value]) => {
    const v = scalar(value);
    if (v instanceof CellError) throw v;
    return typeof v === 'string' ? v : '';
  }),
  NUMBERVALUE: fn(1, 1, ([text]) => num(text)),
};
