// Lookup and conditional aggregate functions.
import { ANY, RangeValue, bool, fn, int, range, scalar, type Arg, type FunctionSpec } from './range.ts';
import { CellError, ERROR_CODES, compareValues, hasWildcards, parseNumber, round15, wildcardMatch, type Value } from './values.ts';

const notFound = () => new CellError('#N/A', 'No match was found.');
const usable = (cell: Value, value: Value): boolean =>
  cell !== null && !(cell instanceof CellError) && value !== null && typeof cell === typeof value;

function exactMatcher(value: Value, wildcards: boolean): (cell: Value) => boolean {
  if (typeof value === 'string' && wildcards && hasWildcards(value)) {
    return (cell) => typeof cell === 'string' && wildcardMatch(value, cell);
  }
  return (cell) => usable(cell, value) && compareValues(cell, value) === 0;
}

function lookupValue(arg: Arg): Value {
  const value = scalar(arg);
  if (value instanceof CellError) throw value;
  return value;
}

/** Finds a value in a sorted vector: 1 for the largest value ≤ it (ascending), -1 for the smallest ≥ it (descending). */
function search(length: number, get: (index: number) => Value, value: Value, type: number): number {
  if (type === 0) {
    const matches = exactMatcher(value, true);
    for (let i = 0; i < length; i++) if (matches(get(i))) return i;
    return -1;
  }
  let found = -1;
  for (let i = 0; i < length; i++) {
    const cell = get(i);
    if (!usable(cell, value)) continue;
    const order = compareValues(cell, value);
    if (type > 0 ? order <= 0 : order >= 0) found = i;
    else break;
  }
  return found;
}

function tableLookup(args: Arg[], vertical: boolean): Arg {
  const value = lookupValue(args[0]);
  const table = range(args[1]);
  const index = int(args[2]);
  if (index < 1) throw new CellError('#VALUE!', 'The index must be at least 1.');
  if (index > (vertical ? table.width : table.height)) throw new CellError('#REF!', 'The index is outside of the range.');
  const approximate = args[3] === undefined ? true : bool(args[3]);
  const length = vertical ? table.height : table.width;
  const found = search(length, (i) => (vertical ? table.get(i, 0) : table.get(0, i)), value, approximate ? 1 : 0);
  if (found < 0) throw notFound();
  return vertical ? table.get(found, index - 1) : table.get(index - 1, found);
}

/** A test for COUNTIF-style criteria like `5`, `">=10"`, `"<>"`, `"a*"` or `""`, and whether it matches blank cells. */
export function criterion(arg: Arg): { test: (value: Value) => boolean; blank: boolean } {
  const c = scalar(arg);
  if (c instanceof CellError) return { test: (value) => value instanceof CellError && value.code === c.code, blank: false };
  if (typeof c === 'boolean') return { test: (value) => value === c, blank: false };
  if (typeof c === 'number') return equals(String(c));
  const [, op = '', operand] = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(c ?? '') as RegExpExecArray;
  if (op === '<>') {
    if (operand === '') return { test: (value) => value !== null, blank: false };
    const { test } = equals(operand);
    return { test: (value) => !test(value), blank: true };
  }
  if (op === '' || op === '=') return equals(operand);
  const compare = (order: number) =>
    op === '<' ? order < 0 : op === '>' ? order > 0 : op === '<=' ? order <= 0 : order >= 0;
  const number = parseNumber(operand);
  if (number !== null) return { test: (value) => typeof value === 'number' && compare(round15(value) - round15(number)), blank: false };
  const upper = operand.toUpperCase();
  if (upper === 'TRUE' || upper === 'FALSE') {
    const b = upper === 'TRUE';
    return { test: (value) => typeof value === 'boolean' && compare(Number(value) - Number(b)), blank: false };
  }
  return { test: (value) => typeof value === 'string' && compare(compareValues(value, operand)), blank: false };
}

function equals(operand: string): { test: (value: Value) => boolean; blank: boolean } {
  if (operand === '') return { test: (value) => value === null || value === '', blank: true };
  const number = parseNumber(operand);
  if (number !== null) {
    const target = round15(number);
    return {
      test: (value) =>
        (typeof value === 'number' && round15(value) === target) ||
        (typeof value === 'string' && parseNumber(value) === number),
      blank: false,
    };
  }
  const upper = operand.toUpperCase();
  if (upper === 'TRUE' || upper === 'FALSE') return { test: (value) => value === (upper === 'TRUE'), blank: false };
  if ((ERROR_CODES as readonly string[]).includes(upper)) {
    return { test: (value) => value instanceof CellError && value.code === upper, blank: false };
  }
  return { test: (value) => typeof value === 'string' && wildcardMatch(operand, value), blank: false };
}

/** Calls `fn` with the positions where every range matches its criterion. */
function eachMatch(ranges: RangeValue[], criteria: Arg[], fn: (row: number, col: number) => void): void {
  const tests = criteria.map(criterion);
  const [first] = ranges;
  if (ranges.some((r) => r.height !== first.height || r.width !== first.width)) {
    throw new CellError('#VALUE!', 'The ranges must have the same size.');
  }
  first.each((value, row, col) => {
    if (!tests[0].test(value)) return;
    for (let i = 1; i < ranges.length; i++) if (!tests[i].test(ranges[i].get(row, col))) return;
    fn(row, col);
  }, tests[0].blank);
}

/** Collects the numbers of `target` where the criteria match. */
function matchingNumbers(target: RangeValue, ranges: RangeValue[], criteria: Arg[]): number[] {
  if (target.height !== ranges[0].height || target.width !== ranges[0].width) {
    throw new CellError('#VALUE!', 'The ranges must have the same size.');
  }
  const list: number[] = [];
  eachMatch(ranges, criteria, (row, col) => {
    const value = target.get(row, col);
    if (value instanceof CellError) throw value;
    if (typeof value === 'number') list.push(value);
  });
  return list;
}

function pairs(args: Arg[]): { ranges: RangeValue[]; criteria: Arg[] } {
  if (args.length % 2) throw new CellError('#N/A', 'Expected pairs of ranges and criteria.');
  const ranges: RangeValue[] = [];
  const criteria: Arg[] = [];
  for (let i = 0; i < args.length; i += 2) {
    ranges.push(range(args[i]));
    criteria.push(args[i + 1]);
  }
  return { ranges, criteria };
}

const total = (list: number[]): number => list.reduce((sum, value) => sum + value, 0);

function average(list: number[]): number {
  if (!list.length) throw new CellError('#DIV/0!', 'No values match.');
  return total(list) / list.length;
}

/** SUMIF and AVERAGEIF use the shape of the criteria range from the top-left cell of the value range. */
function resized(criteriaRange: RangeValue, target: Arg | undefined): RangeValue {
  if (target === undefined || target === null) return criteriaRange;
  return range(target).sub(0, 0, criteriaRange.height, criteriaRange.width);
}

/** The numbers for SUMIFS, AVERAGEIFS, MAXIFS and MINIFS: a value range followed by pairs of ranges and criteria. */
function ifs([values, ...rest]: Arg[]): number[] {
  const { ranges, criteria } = pairs(rest);
  return matchingNumbers(range(values), ranges, criteria);
}

function extreme(list: number[], max: boolean): number {
  if (!list.length) return 0;
  let result = list[0];
  for (const value of list) result = max ? Math.max(result, value) : Math.min(result, value);
  return result;
}

export const LOOKUP_FUNCTIONS: Record<string, FunctionSpec> = {
  VLOOKUP: fn(3, 4, (args) => tableLookup(args, true)),
  HLOOKUP: fn(3, 4, (args) => tableLookup(args, false)),
  MATCH: fn(2, 3, ([lookup, array, matchType]) => {
    const value = lookupValue(lookup);
    const vector = range(array);
    if (vector.height !== 1 && vector.width !== 1) throw new CellError('#N/A', 'The range must be a single row or column.');
    const type = matchType === undefined ? 1 : Math.sign(int(matchType));
    const vertical = vector.width === 1;
    const found = search(vertical ? vector.height : vector.width, (i) => (vertical ? vector.get(i, 0) : vector.get(0, i)), value, type);
    if (found < 0) throw notFound();
    return found + 1;
  }),
  INDEX: fn(2, 3, ([array, rowArg, colArg]) => {
    if (!(array instanceof RangeValue)) {
      if ((rowArg !== undefined && int(rowArg) > 1) || (colArg !== undefined && int(colArg) > 1)) {
        throw new CellError('#REF!', 'The index is outside of the range.');
      }
      return array;
    }
    let row = rowArg === undefined || rowArg === null ? 0 : int(rowArg);
    let col = colArg === undefined || colArg === null ? 0 : int(colArg);
    if (colArg === undefined && array.height === 1) [row, col] = [0, row];
    else if (colArg === undefined && array.width === 1) col = 1;
    if (row < 0 || col < 0 || row > array.height || col > array.width) {
      throw new CellError('#REF!', 'The index is outside of the range.');
    }
    return array.sub(row ? row - 1 : 0, col ? col - 1 : 0, row ? 1 : array.height, col ? 1 : array.width);
  }),
  XLOOKUP: fn(3, 6, ([lookup, lookupArray, returnArray, ifNotFound, matchMode, searchMode]) => {
    const value = lookupValue(lookup);
    const array = range(lookupArray);
    const results = range(returnArray);
    const vertical = array.width === 1;
    if (!vertical && array.height !== 1) throw new CellError('#VALUE!', 'The lookup range must be a single row or column.');
    const length = vertical ? array.height : array.width;
    if ((vertical ? results.height : results.width) !== length) {
      throw new CellError('#VALUE!', 'The lookup and return ranges must have the same length.');
    }
    const mode = matchMode === undefined || matchMode === null ? 0 : int(matchMode);
    const direction = searchMode === undefined || searchMode === null ? 1 : int(searchMode);
    if (![0, -1, 1, 2].includes(mode)) throw new CellError('#VALUE!', 'The match mode must be 0, -1, 1 or 2.');
    if (![1, -1, 2, -2].includes(direction)) throw new CellError('#VALUE!', 'The search mode must be 1, -1, 2 or -2.');
    const exact = exactMatcher(value, mode === 2);
    let found = -1;
    let best = -1;
    let bestValue: Value = null;
    for (let step = 0; step < length && found < 0; step++) {
      const i = direction > 0 ? step : length - 1 - step;
      const cell = vertical ? array.get(i, 0) : array.get(0, i);
      if (exact(cell)) found = i;
      else if ((mode === 1 || mode === -1) && usable(cell, value)) {
        const order = compareValues(cell, value);
        if (order * mode > 0 && (best < 0 || compareValues(cell, bestValue) * mode < 0)) {
          best = i;
          bestValue = cell;
        }
      }
    }
    const index = found >= 0 ? found : best;
    if (index < 0) {
      if (ifNotFound === undefined || ifNotFound === null) throw notFound();
      return ifNotFound;
    }
    return vertical ? results.sub(index, 0, 1, results.width) : results.sub(0, index, results.height, 1);
  }),
  ROW: fn(0, 1, ([ref], context) => (ref === undefined ? context.row : range(ref).top) + 1),
  COLUMN: fn(0, 1, ([ref], context) => (ref === undefined ? context.col : range(ref).left) + 1),
  ROWS: fn(1, 1, ([ref]) => (ref instanceof RangeValue ? ref.height : 1)),
  COLUMNS: fn(1, 1, ([ref]) => (ref instanceof RangeValue ? ref.width : 1)),

  COUNTIF: fn(2, 2, ([target, test]) => {
    let count = 0;
    eachMatch([range(target)], [test], () => count++);
    return count;
  }),
  COUNTIFS: fn(2, ANY, (args) => {
    const { ranges, criteria } = pairs(args);
    let count = 0;
    eachMatch(ranges, criteria, () => count++);
    return count;
  }),
  SUMIF: fn(2, 3, ([target, test, values]) => {
    const criteriaRange = range(target);
    return total(matchingNumbers(resized(criteriaRange, values), [criteriaRange], [test]));
  }),
  SUMIFS: fn(3, ANY, (args) => total(ifs(args))),
  AVERAGEIF: fn(2, 3, ([target, test, values]) => {
    const criteriaRange = range(target);
    return average(matchingNumbers(resized(criteriaRange, values), [criteriaRange], [test]));
  }),
  AVERAGEIFS: fn(3, ANY, (args) => average(ifs(args))),
  MAXIFS: fn(3, ANY, (args) => extreme(ifs(args), true)),
  MINIFS: fn(3, ANY, (args) => extreme(ifs(args), false)),
};
