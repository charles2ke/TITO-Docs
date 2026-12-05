// Formula evaluation. Values are computed lazily and cached until the workbook changes (then a new Evaluator is made).
import { LOOKUP_FUNCTIONS } from './fn-lookup.ts';
import { MATH_FUNCTIONS, power } from './fn-math.ts';
import { TEXT_FUNCTIONS } from './fn-text.ts';
import { parseFormula, type Node } from './parser.ts';
import { RangeValue, checkLength, scalar, type Arg, type CellSource, type DataSheet, type FunctionSpec } from './range.ts';
import type { Corner, Ref } from './refs.ts';
import { CellError, MAX_TEXT_LENGTH, compareValues, isFormula, parseLiteral, toNumber, toText, type Value } from './values.ts';

export const FUNCTIONS: ReadonlyMap<string, FunctionSpec> = new Map(
  Object.entries({ ...MATH_FUNCTIONS, ...TEXT_FUNCTIONS, ...LOOKUP_FUNCTIONS }),
);

export interface Book {
  /** In tab order. */
  sheets: readonly DataSheet[];
  byId: ReadonlyMap<string, DataSheet>;
}

interface Frame {
  sheet: DataSheet;
  row: string;
  col: string;
  key: string;
  raw: string;
}

/** Thrown to unwind the stack when formulas depend on each other too deeply, to compute the cell separately first. */
class Deferred {
  frame: Frame;
  constructor(frame: Frame) {
    this.frame = frame;
  }
}

/** Roughly how much stack the cells being computed may use: each costs its formula's depth plus a constant. */
const BUDGET = 1500;
const CELL_COST = 8;

const circular = () => new CellError('#REF!', 'Circular dependency detected.');
const clip = (text: string): string => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

export class Evaluator implements CellSource {
  readonly book: Book;
  private readonly byName = new Map<string, DataSheet>();
  private readonly cache = new Map<string, Value>();
  private readonly circular = new Set<string>();
  /** The cells being computed, innermost last, and their keys. */
  private readonly stack: Frame[] = [];
  private readonly active = new Set<string>();
  /** Cells whose computation was suspended until the cells they depend on (later entries) are computed. */
  private pending: Frame[] = [];
  private readonly waiting = new Set<string>();
  private budget = 0;

  constructor(book: Book) {
    this.book = book;
    for (const sheet of book.sheets) this.byName.set(sheet.name.toLowerCase(), sheet);
  }

  /** The value of a cell by position, blank outside of the grid. */
  cellValue(sheet: DataSheet, row: number, col: number): Value {
    const rowId = sheet.rows[row];
    const colId = sheet.cols[col];
    return rowId === undefined || colId === undefined ? null : this.value(sheet, rowId, colId);
  }

  /** The value of a cell by ids. Formulas never evaluate to null (blank). */
  value(sheet: DataSheet, row: string, col: string): Value {
    const raw = sheet.raw(row, col);
    if (!isFormula(raw)) return parseLiteral(raw);
    const key = `${sheet.id}!${row}:${col}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const frame: Frame = { sheet, row, col, key, raw };
    if (!this.stack.length) return this.drive(frame);
    if (this.active.has(key)) {
      for (let i = this.stack.findIndex((f) => f.key === key); i < this.stack.length; i++) {
        this.circular.add(this.stack[i].key);
      }
      throw circular();
    }
    if (this.waiting.has(key)) {
      for (let i = this.pending.findIndex((f) => f.key === key); i < this.pending.length; i++) {
        this.circular.add(this.pending[i].key);
      }
      for (const f of this.stack) this.circular.add(f.key);
      throw circular();
    }
    return this.compute(frame);
  }

  /** Computes a cell from the top level, first computing the cells it depends on too deeply. */
  private drive(target: Frame): Value {
    this.pending = [target];
    while (this.pending.length) {
      const frame = this.pending[this.pending.length - 1];
      if (!this.cache.has(frame.key)) {
        try {
          this.compute(frame);
        } catch (error) {
          if (!(error instanceof Deferred)) throw error;
          this.waiting.add(frame.key);
          this.pending.push(error.frame);
          continue;
        }
      }
      this.pending.pop();
      this.waiting.delete(frame.key);
    }
    return this.cache.get(target.key) as Value;
  }

  private compute(frame: Frame): Value {
    const formula = parseFormula(frame.raw);
    const cost = (formula.root?.depth ?? 0) + CELL_COST;
    if (this.stack.length && this.budget + cost > BUDGET) throw new Deferred(frame);
    this.budget += cost;
    this.stack.push(frame);
    this.active.add(frame.key);
    let result: Value;
    try {
      result = formula.root ? this.finish(this.evaluate(formula.root, frame)) : formula.error;
    } catch (error) {
      if (!(error instanceof CellError)) throw error;
      result = error;
    } finally {
      this.stack.pop();
      this.active.delete(frame.key);
      this.budget -= cost;
    }
    if (this.circular.has(frame.key)) result = circular();
    this.cache.set(frame.key, result);
    return result;
  }

  private finish(arg: Arg): Value {
    if (arg instanceof RangeValue && arg.size !== 1) {
      return new CellError('#VALUE!', 'The result is a range, but a cell can only show one value.');
    }
    const value = scalar(arg);
    if (value === null) return 0;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return new CellError('#NUM!', 'The number is too large.');
      return value === 0 ? 0 : value;
    }
    if (typeof value === 'string' && value.length > MAX_TEXT_LENGTH) {
      return new CellError('#VALUE!', `Text can't be longer than ${MAX_TEXT_LENGTH.toLocaleString('en')} characters.`);
    }
    return value;
  }

  private evaluate(node: Node, frame: Frame): Arg {
    switch (node.type) {
      case 'number':
      case 'string':
      case 'boolean':
      case 'error':
        return node.value;
      case 'empty':
        return null;
      case 'name':
        throw new CellError('#NAME?', `Unknown name "${clip(node.name)}".`);
      case 'a1':
        return this.a1Range(node.ref, frame);
      case 'id':
        return this.idRange(node.ref, frame);
      case 'unary': {
        const value = scalar(this.evaluate(node.arg, frame));
        return node.op === '-' ? -toNumber(value) : value;
      }
      case 'percent':
        return toNumber(scalar(this.evaluate(node.arg, frame))) / 100;
      case 'binary':
        return this.binary(node.op, scalar(this.evaluate(node.left, frame)), scalar(this.evaluate(node.right, frame)));
      case 'call':
        return this.call(node.name, node.args, frame);
    }
  }

  private binary(op: string, left: Value, right: Value): Value {
    if (left instanceof CellError) throw left;
    if (right instanceof CellError) throw right;
    switch (op) {
      case '&': {
        const a = toText(left);
        const b = toText(right);
        checkLength(a.length + b.length);
        return a + b;
      }
      case '=':
        return compareValues(left, right) === 0;
      case '<>':
        return compareValues(left, right) !== 0;
      case '<':
        return compareValues(left, right) < 0;
      case '>':
        return compareValues(left, right) > 0;
      case '<=':
        return compareValues(left, right) <= 0;
      case '>=':
        return compareValues(left, right) >= 0;
    }
    const a = toNumber(left);
    const b = toNumber(right);
    switch (op) {
      case '+':
        return a + b;
      case '-':
        return a - b;
      case '*':
        return a * b;
      case '/':
        if (b === 0) throw new CellError('#DIV/0!', 'Division by zero.');
        return a / b;
      default:
        return power(a, b);
    }
  }

  private call(name: string, args: Node[], frame: Frame): Arg {
    const spec = FUNCTIONS.get(name);
    if (!spec) throw new CellError('#NAME?', `Unknown function ${clip(name)}.`);
    if (args.length < spec.min || args.length > spec.max) {
      throw new CellError('#N/A', `Wrong number of arguments for ${name}.`);
    }
    const context = {
      sheet: frame.sheet,
      row: frame.sheet.rowIndex.get(frame.row) ?? 0,
      col: frame.sheet.colIndex.get(frame.col) ?? 0,
    };
    if (spec.lazy) return spec.call(args.map((arg) => () => this.argument(arg, frame)), context);
    return spec.call(args.map((arg) => this.argument(arg, frame)), context);
  }

  /** Errors in arguments are passed to functions as values, so that functions like IFERROR can handle them. */
  private argument(node: Node, frame: Frame): Arg {
    try {
      return this.evaluate(node, frame);
    } catch (error) {
      if (error instanceof CellError) return error;
      throw error;
    }
  }

  private a1Range(ref: Ref<number>, frame: Frame): RangeValue {
    const sheet = ref.sheet === null ? frame.sheet : this.byName.get(ref.sheet.toLowerCase());
    if (!sheet) throw new CellError('#REF!', `There is no sheet named "${clip(ref.sheet ?? '')}".`);
    return this.rangeOf(sheet, ref.start, ref.end, true);
  }

  private idRange(ref: Ref<string>, frame: Frame): RangeValue {
    const sheet = ref.sheet === null ? frame.sheet : this.book.byId.get(ref.sheet);
    if (!sheet) throw new CellError('#REF!', 'The sheet was deleted.');
    const corner = (c: Corner<string>): Corner<number> => {
      const col = c.col === null ? null : (sheet.colIndex.get(c.col) ?? -1);
      const row = c.row === null ? null : (sheet.rowIndex.get(c.row) ?? -1);
      if (col === -1 || row === -1) throw new CellError('#REF!', 'The referenced cells were deleted.');
      return { ...c, col, row };
    };
    return this.rangeOf(sheet, corner(ref.start), ref.end && corner(ref.end), false);
  }

  /** A1 ranges are limited to the grid (cells outside of it are always blank). */
  private rangeOf(sheet: DataSheet, start: Corner<number>, end: Corner<number> | null, clamp: boolean): RangeValue {
    const other = end ?? start;
    const span = (a: number | null, b: number | null, size: number): [number, number] => {
      if (a === null || b === null) return [0, size];
      const first = Math.min(a, b);
      const count = Math.abs(a - b) + 1;
      return [first, clamp && count > 1 ? Math.max(1, Math.min(count, size - first)) : count];
    };
    const [top, height] = span(start.row, other.row, sheet.rows.length);
    const [left, width] = span(start.col, other.col, sheet.cols.length);
    return new RangeValue(this, sheet, top, left, height, width);
  }
}
