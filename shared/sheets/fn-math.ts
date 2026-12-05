// Math, statistics, logic and information functions.
import { ANY, RangeValue, bool, eachNumber, fn, int, lazy, num, numbers, scalar, type Arg, type FunctionSpec } from './range.ts';
import { CellError, compareValues, parseNumber, round15, toBoolean, type Value } from './values.ts';

const divByZero = () => new CellError('#DIV/0!', 'Division by zero.');
const invalid = (message: string) => new CellError('#NUM!', message);

export function roundTo(value: number, digits: number, mode: 'nearest' | 'up' | 'down'): number {
  digits = Math.trunc(digits);
  if (digits > 300) return value;
  if (digits < -300) return 0;
  const factor = 10 ** Math.abs(digits);
  const scaled = round15(digits >= 0 ? Math.abs(value) * factor : Math.abs(value) / factor);
  const rounded = mode === 'nearest' ? Math.round(scaled) : mode === 'up' ? Math.ceil(scaled) : Math.floor(scaled);
  return Math.sign(value) * round15(digits >= 0 ? rounded / factor : rounded * factor);
}

const sum = (list: number[]): number => list.reduce((total, value) => total + value, 0);

function minMax(args: Arg[], pick: (a: number, b: number) => number): number {
  let result: number | null = null;
  eachNumber(args, (value) => (result = result === null ? value : pick(result, value)));
  return result ?? 0;
}

function variance(args: Arg[], sample: boolean): number {
  const list = numbers(args);
  if (list.length < (sample ? 2 : 1)) throw divByZero();
  const mean = sum(list) / list.length;
  return list.reduce((total, value) => total + (value - mean) ** 2, 0) / (list.length - (sample ? 1 : 0));
}

function nth(args: Arg[], largest: boolean): number {
  const list = numbers([args[0]]).sort((a, b) => (largest ? b - a : a - b));
  const k = Math.ceil(num(args[1]));
  if (k < 1 || k > list.length) throw invalid(`There is no value number ${k}.`);
  return list[k - 1];
}

function multiple(value: number, step: number, up: boolean): number {
  if (step === 0) return 0;
  if (value > 0 && step < 0) throw invalid('The value and the significance must have the same sign.');
  const quotient = round15(value / step);
  return round15((up ? Math.ceil(quotient) : Math.floor(quotient)) * step);
}

/** Booleans for AND, OR and XOR: booleans and numbers in ranges (ignoring text), other values converted. */
function booleans(args: Arg[]): boolean[] {
  const list: boolean[] = [];
  for (const arg of args) {
    if (arg instanceof RangeValue) {
      arg.each((value) => {
        if (value instanceof CellError) throw value;
        if (typeof value === 'boolean' || typeof value === 'number') list.push(toBoolean(value));
      });
    } else if (arg !== null) {
      list.push(toBoolean(arg));
    }
  }
  if (!list.length) throw new CellError('#VALUE!', 'There are no TRUE or FALSE values.');
  return list;
}

const single = (arg: Arg): Value => (arg instanceof RangeValue && arg.size === 1 ? arg.get(0, 0) : arg instanceof RangeValue ? null : arg);
const isError = (arg: Arg): boolean => single(arg) instanceof CellError;

export function power(base: number, exponent: number): number {
  if (base === 0 && exponent === 0) throw invalid('0^0 is undefined.');
  if (base === 0 && exponent < 0) throw divByZero();
  const result = base ** exponent;
  if (!Number.isFinite(result)) throw invalid('The result is not a real number.');
  return result;
}

export const MATH_FUNCTIONS: Record<string, FunctionSpec> = {
  SUM: fn(1, ANY, (args) => sum(numbers(args))),
  AVERAGE: fn(1, ANY, (args) => {
    const list = numbers(args);
    if (!list.length) throw divByZero();
    return sum(list) / list.length;
  }),
  MIN: fn(1, ANY, (args) => minMax(args, Math.min)),
  MAX: fn(1, ANY, (args) => minMax(args, Math.max)),
  COUNT: fn(1, ANY, (args) => {
    let count = 0;
    for (const arg of args) {
      if (arg instanceof RangeValue) arg.each((value) => typeof value === 'number' && count++);
      else if (typeof arg === 'number' || typeof arg === 'boolean') count++;
      else if (typeof arg === 'string' && parseNumber(arg) !== null) count++;
    }
    return count;
  }),
  COUNTA: fn(1, ANY, (args) => {
    let count = 0;
    for (const arg of args) {
      if (arg instanceof RangeValue) arg.each((value) => value !== null && count++);
      else if (arg !== null) count++;
    }
    return count;
  }),
  COUNTBLANK: fn(1, 1, ([arg]) => {
    if (!(arg instanceof RangeValue)) return arg === null || arg === '' ? 1 : 0;
    let filled = 0;
    arg.each((value) => value !== null && value !== '' && filled++);
    return arg.size - filled;
  }),
  PRODUCT: fn(1, ANY, (args) => {
    const list = numbers(args);
    return list.length ? list.reduce((total, value) => total * value, 1) : 0;
  }),
  MEDIAN: fn(1, ANY, (args) => {
    const list = numbers(args).sort((a, b) => a - b);
    if (!list.length) throw invalid('There are no numbers.');
    const middle = list.length >> 1;
    return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
  }),
  SUMPRODUCT: fn(1, ANY, (args) => {
    const ranges = args.map((arg) => (arg instanceof RangeValue ? arg : null));
    const [first] = ranges;
    const height = first ? first.height : 1;
    const width = first ? first.width : 1;
    if (ranges.some((r) => (r ? r.height !== height || r.width !== width : height !== 1 || width !== 1))) {
      throw new CellError('#VALUE!', 'The ranges must have the same size.');
    }
    let total = 0;
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        let product = 1;
        args.forEach((arg, index) => {
          const value = ranges[index] ? ranges[index].get(row, col) : (arg as Value);
          if (value instanceof CellError) throw value;
          product *= typeof value === 'number' ? value : 0;
        });
        total += product;
      }
    }
    return total;
  }),
  LARGE: fn(2, 2, (args) => nth(args, true)),
  SMALL: fn(2, 2, (args) => nth(args, false)),
  STDEV: fn(1, ANY, (args) => Math.sqrt(variance(args, true))),
  'STDEV.S': fn(1, ANY, (args) => Math.sqrt(variance(args, true))),
  STDEVP: fn(1, ANY, (args) => Math.sqrt(variance(args, false))),
  'STDEV.P': fn(1, ANY, (args) => Math.sqrt(variance(args, false))),
  VAR: fn(1, ANY, (args) => variance(args, true)),
  'VAR.S': fn(1, ANY, (args) => variance(args, true)),
  VARP: fn(1, ANY, (args) => variance(args, false)),
  'VAR.P': fn(1, ANY, (args) => variance(args, false)),

  ABS: fn(1, 1, ([x]) => Math.abs(num(x))),
  SIGN: fn(1, 1, ([x]) => Math.sign(num(x))),
  INT: fn(1, 1, ([x]) => Math.floor(num(x))),
  TRUNC: fn(1, 2, ([x, digits]) => roundTo(num(x), digits === undefined ? 0 : num(digits), 'down')),
  ROUND: fn(1, 2, ([x, digits]) => roundTo(num(x), digits === undefined ? 0 : num(digits), 'nearest')),
  ROUNDUP: fn(1, 2, ([x, digits]) => roundTo(num(x), digits === undefined ? 0 : num(digits), 'up')),
  ROUNDDOWN: fn(1, 2, ([x, digits]) => roundTo(num(x), digits === undefined ? 0 : num(digits), 'down')),
  CEILING: fn(1, 2, ([x, step]) => multiple(num(x), step === undefined ? 1 : num(step), true)),
  FLOOR: fn(1, 2, ([x, step]) => multiple(num(x), step === undefined ? 1 : num(step), false)),
  MOD: fn(2, 2, ([a, b]) => {
    const divisor = num(b);
    if (divisor === 0) throw divByZero();
    const dividend = num(a);
    return round15(dividend - divisor * Math.floor(dividend / divisor));
  }),
  QUOTIENT: fn(2, 2, ([a, b]) => {
    const divisor = num(b);
    if (divisor === 0) throw divByZero();
    return Math.trunc(num(a) / divisor);
  }),
  POWER: fn(2, 2, ([base, exponent]) => power(num(base), num(exponent))),
  SQRT: fn(1, 1, ([x]) => {
    const value = num(x);
    if (value < 0) throw invalid("Negative numbers don't have a square root.");
    return Math.sqrt(value);
  }),
  EXP: fn(1, 1, ([x]) => Math.exp(num(x))),
  LN: fn(1, 1, ([x]) => {
    const value = num(x);
    if (value <= 0) throw invalid('The logarithm is only defined for positive numbers.');
    return Math.log(value);
  }),
  LOG: fn(1, 2, ([x, base]) => {
    const value = num(x);
    const b = base === undefined ? 10 : num(base);
    if (value <= 0 || b <= 0) throw invalid('The logarithm is only defined for positive numbers.');
    if (b === 1) throw divByZero();
    return Math.log(value) / Math.log(b);
  }),
  LOG10: fn(1, 1, ([x]) => {
    const value = num(x);
    if (value <= 0) throw invalid('The logarithm is only defined for positive numbers.');
    return Math.log10(value);
  }),
  PI: fn(0, 0, () => Math.PI),

  IF: lazy(2, 3, ([condition, then, otherwise]) => {
    if (bool(condition())) return then();
    return otherwise ? otherwise() : false;
  }),
  IFERROR: lazy(2, 2, ([value, fallback]) => {
    const result = value();
    return isError(result) ? fallback() : result;
  }),
  IFNA: lazy(2, 2, ([value, fallback]) => {
    const result = value();
    const v = single(result);
    return v instanceof CellError && v.code === '#N/A' ? fallback() : result;
  }),
  IFS: lazy(2, ANY, (args) => {
    if (args.length % 2) throw new CellError('#N/A', 'IFS needs pairs of conditions and values.');
    for (let i = 0; i < args.length; i += 2) if (bool(args[i]())) return args[i + 1]();
    throw new CellError('#N/A', 'No condition is TRUE.');
  }),
  SWITCH: lazy(3, ANY, ([expression, ...cases]) => {
    const value = scalar(expression());
    if (value instanceof CellError) throw value;
    for (let i = 0; i + 1 < cases.length; i += 2) {
      const candidate = scalar(cases[i]());
      if (candidate instanceof CellError) throw candidate;
      if (compareValues(value, candidate) === 0) return cases[i + 1]();
    }
    if (cases.length % 2) return cases[cases.length - 1]();
    throw new CellError('#N/A', 'No case matches.');
  }),
  CHOOSE: lazy(2, ANY, ([index, ...choices]) => {
    const i = int(index());
    if (i < 1 || i > choices.length) throw new CellError('#VALUE!', `There is no choice number ${i}.`);
    return choices[i - 1]();
  }),
  AND: fn(1, ANY, (args) => booleans(args).every(Boolean)),
  OR: fn(1, ANY, (args) => booleans(args).some(Boolean)),
  XOR: fn(1, ANY, (args) => booleans(args).filter(Boolean).length % 2 === 1),
  NOT: fn(1, 1, ([x]) => !bool(x)),
  TRUE: fn(0, 0, () => true),
  FALSE: fn(0, 0, () => false),

  ISBLANK: fn(1, 1, ([x]) => single(x) === null && !(x instanceof RangeValue && x.size !== 1)),
  ISNUMBER: fn(1, 1, ([x]) => typeof single(x) === 'number'),
  ISTEXT: fn(1, 1, ([x]) => typeof single(x) === 'string'),
  ISLOGICAL: fn(1, 1, ([x]) => typeof single(x) === 'boolean'),
  ISERROR: fn(1, 1, ([x]) => isError(x)),
  ISERR: fn(1, 1, ([x]) => {
    const value = single(x);
    return value instanceof CellError && value.code !== '#N/A';
  }),
  ISNA: fn(1, 1, ([x]) => {
    const value = single(x);
    return value instanceof CellError && value.code === '#N/A';
  }),
  ISEVEN: fn(1, 1, ([x]) => Math.trunc(num(x)) % 2 === 0),
  ISODD: fn(1, 1, ([x]) => Math.abs(Math.trunc(num(x)) % 2) === 1),
  NA: fn(0, 0, () => {
    throw new CellError('#N/A', 'Value not available.');
  }),
};
