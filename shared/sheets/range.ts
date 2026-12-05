// Ranges and argument helpers for spreadsheet functions.
import { CellError, MAX_TEXT_LENGTH, toBoolean, toNumber, toText, type Value } from './values.ts';

/** A read-only view of a sheet, by position. Ids are only unique within their sheet. */
export interface DataSheet {
  readonly id: string;
  readonly name: string;
  readonly rows: readonly string[];
  readonly cols: readonly string[];
  readonly rowIndex: ReadonlyMap<string, number>;
  readonly colIndex: ReadonlyMap<string, number>;
  /** The raw content of a cell, '' if empty. */
  raw(row: string, col: string): string;
  /** Calls `fn` for each non-empty cell, in no particular order (including cells of deleted rows or columns). */
  forEachCell(fn: (row: string, col: string, raw: string) => void): void;
  readonly cellCount: number;
}

export interface CellSource {
  cellValue(sheet: DataSheet, row: number, col: number): Value;
}

/** Ranges with more cells than this can't be iterated cell by cell (sparse iteration over non-empty cells still works). */
export const MAX_DENSE_CELLS = 1_000_000;

export class RangeValue {
  readonly source: CellSource;
  readonly sheet: DataSheet;
  readonly top: number;
  readonly left: number;
  readonly height: number;
  readonly width: number;

  constructor(source: CellSource, sheet: DataSheet, top: number, left: number, height: number, width: number) {
    this.source = source;
    this.sheet = sheet;
    this.top = top;
    this.left = left;
    this.height = height;
    this.width = width;
  }

  get size(): number {
    return this.height * this.width;
  }

  /** The value at a position relative to the range (which may lie outside of it, as for SUMIF's sum range). */
  get(row: number, col: number): Value {
    return this.source.cellValue(this.sheet, this.top + row, this.left + col);
  }

  sub(row: number, col: number, height: number, width: number): RangeValue {
    return new RangeValue(this.source, this.sheet, this.top + row, this.left + col, height, width);
  }

  /**
   * Calls `fn` for the cells in reading order. Unless `blanks` is set, ranges much larger than the sheet's content
   * (like whole columns) only visit non-empty cells.
   */
  each(fn: (value: Value, row: number, col: number) => void, blanks = false): void {
    if (!blanks && (this.size > 4 * this.sheet.cellCount + 64 || this.size > MAX_DENSE_CELLS)) {
      const cells: [number, number][] = [];
      this.sheet.forEachCell((rowId, colId) => {
        const row = this.sheet.rowIndex.get(rowId);
        const col = this.sheet.colIndex.get(colId);
        if (row === undefined || col === undefined) return;
        if (row >= this.top && row < this.top + this.height && col >= this.left && col < this.left + this.width) {
          cells.push([row - this.top, col - this.left]);
        }
      });
      cells.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      for (const [row, col] of cells) fn(this.get(row, col), row, col);
      return;
    }
    if (this.size > MAX_DENSE_CELLS) throw new CellError('#VALUE!', 'The range is too large.');
    for (let row = 0; row < this.height; row++) {
      for (let col = 0; col < this.width; col++) fn(this.get(row, col), row, col);
    }
  }
}

export type Arg = Value | RangeValue;

/** The cell whose formula is being evaluated. */
export interface CallContext {
  sheet: DataSheet;
  row: number;
  col: number;
}

export type FunctionSpec =
  | { min: number; max: number; lazy?: false; call: (args: Arg[], context: CallContext) => Arg }
  | { min: number; max: number; lazy: true; call: (args: (() => Arg)[], context: CallContext) => Arg };

export const ANY = Number.POSITIVE_INFINITY;

export const fn = (min: number, max: number, call: (args: Arg[], context: CallContext) => Arg): FunctionSpec => ({
  min,
  max,
  call,
});

export const lazy = (min: number, max: number, call: (args: (() => Arg)[], context: CallContext) => Arg): FunctionSpec => ({
  min,
  max,
  lazy: true,
  call,
});

/** A single value: one-cell ranges are unwrapped, larger ones are an error. */
export function scalar(arg: Arg): Value {
  if (!(arg instanceof RangeValue)) return arg;
  if (arg.size === 1) return arg.get(0, 0);
  throw new CellError('#VALUE!', 'Expected a single value but got a range.');
}

export const num = (arg: Arg): number => toNumber(scalar(arg));
export const int = (arg: Arg): number => Math.trunc(num(arg));
export const str = (arg: Arg): string => toText(scalar(arg));
export const bool = (arg: Arg): boolean => toBoolean(scalar(arg));

export function range(arg: Arg): RangeValue {
  if (arg instanceof RangeValue) return arg;
  throw new CellError('#VALUE!', 'Expected a range.');
}

/**
 * Calls `fn` with the numbers of aggregate arguments (SUM, AVERAGE, ...): numbers in ranges, ignoring other values,
 * and numbers, booleans and numeric text given directly. Errors propagate.
 */
export function eachNumber(args: Arg[], fn: (value: number) => void): void {
  for (const arg of args) {
    if (arg instanceof RangeValue) {
      arg.each((value) => {
        if (typeof value === 'number') fn(value);
        else if (value instanceof CellError) throw value;
      });
    } else if (arg !== null) {
      fn(toNumber(arg));
    }
  }
}

export function numbers(args: Arg[]): number[] {
  const list: number[] = [];
  eachNumber(args, (value) => list.push(value));
  return list;
}

/** Calls `fn` with every value of the arguments, in reading order. */
export function eachValue(args: Arg[], fn: (value: Value) => void, blanks = false): void {
  for (const arg of args) {
    if (arg instanceof RangeValue) arg.each((value) => fn(value), blanks);
    else fn(arg);
  }
}

export function checkLength(length: number): void {
  if (length > MAX_TEXT_LENGTH) {
    throw new CellError('#VALUE!', `Text can't be longer than ${MAX_TEXT_LENGTH.toLocaleString('en')} characters.`);
  }
}

/** Builds text from parts, failing as soon as it gets too long. */
export class TextBuilder {
  parts: string[] = [];
  length = 0;

  add(text: string): void {
    this.length += text.length;
    checkLength(this.length);
    this.parts.push(text);
  }

  toString(): string {
    return this.parts.join('');
  }
}
