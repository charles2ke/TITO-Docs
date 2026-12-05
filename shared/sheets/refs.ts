// Formula tokens and cell references. People read and type A1 notation (`=SUM(B2:B9)`), but formulas are stored
// with references by row, column and sheet id (`=SUM(⟦c1.r2:c1.r9⟧)`), so that rows, columns and sheets can be
// inserted, deleted and renamed concurrently without breaking them.
import type { ErrorCode } from './values.ts';

/** Excel's limits, for parsing references. */
export const MAX_ROW_NUMBER = 1_048_576;
export const MAX_COL_NUMBER = 16_384;

export function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** `A` → 0, or -1 if `name` isn't a column name. */
export function columnIndex(name: string): number {
  if (!/^[A-Za-z]{1,3}$/.test(name)) return -1;
  let index = 0;
  for (const char of name.toUpperCase()) index = index * 26 + char.charCodeAt(0) - 64;
  return index - 1 < MAX_COL_NUMBER ? index - 1 : -1;
}

export const cellName = (row: number, col: number): string => `${columnName(col)}${row + 1}`;

/** Parses `B3` or `$B$3` into 0-based indices. */
export function parseCellName(text: string): { row: number; col: number } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(text.trim());
  if (!match) return null;
  const col = columnIndex(match[1]);
  const row = Number(match[2]) - 1;
  return col >= 0 && row >= 0 && row < MAX_ROW_NUMBER ? { row, col } : null;
}

export interface Corner<T> {
  col: T | null;
  colAbs: boolean;
  row: T | null;
  rowAbs: boolean;
}

/** A cell, a range, whole columns (`A:C`, no rows) or whole rows (`1:3`, no columns), maybe on another sheet. */
export interface Ref<T> {
  sheet: string | null;
  start: Corner<T>;
  end: Corner<T> | null;
}

export type Token =
  | { kind: 'number'; text: string; value: number }
  | { kind: 'string'; text: string; value: string }
  | { kind: 'error'; text: string; code: ErrorCode }
  /** A reference in A1 notation, by sheet name and positions. */
  | { kind: 'a1'; text: string; ref: Ref<number> }
  /** A stored reference, by sheet, row and column ids. */
  | { kind: 'id'; text: string; ref: Ref<string> }
  | { kind: 'name'; text: string }
  | { kind: 'op'; text: string }
  | { kind: 'space'; text: string }
  | { kind: 'bad'; text: string };

const SHEET = String.raw`(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!`;
const CELL = String.raw`(\$?)([A-Za-z]{1,3})(\$?)(\d+)`;
const A1_REF = new RegExp(
  String.raw`(?:${SHEET})?(?:${CELL}(?::${CELL})?|(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})|(\$?)(\d+):(\$?)(\d+))`,
  'yu',
);
const ID = String.raw`(\$?)([0-9a-z]*)\.(\$?)([0-9a-z]*)`;
const ID_REF = new RegExp(String.raw`⟦(?:([0-9a-z]+)!)?${ID}(?::${ID})?⟧`, 'y');
const AFTER_REF = /[\p{L}\p{N}_.(!:$]/u;
const SPACE = /\s+/y;
const STRING = /"((?:[^"]|"")*)"/y;
const ERROR = /#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|ERROR!)/iy;
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const NAME = /[\p{L}_\\][\p{L}\p{N}_.]*/uy;
const OP = /<>|<=|>=|[-+*/^&=<>%(),]/y;

export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < text.length; ) {
    const token = readToken(text, at);
    tokens.push(token);
    at += token.text.length;
  }
  return tokens;
}

function readToken(text: string, at: number): Token {
  const sticky = (pattern: RegExp) => {
    pattern.lastIndex = at;
    return pattern.exec(text);
  };
  const char = text[at];
  let match: RegExpExecArray | null;
  if ((match = sticky(SPACE))) return { kind: 'space', text: match[0] };
  if (char === '"') {
    match = sticky(STRING);
    if (!match) return { kind: 'bad', text: text.slice(at) };
    return { kind: 'string', text: match[0], value: match[1].replaceAll('""', '"') };
  }
  if (char === '⟦') {
    match = sticky(ID_REF);
    const ref = match && idRef(match);
    return match && ref ? { kind: 'id', text: match[0], ref } : { kind: 'bad', text: char };
  }
  if ((match = sticky(ERROR))) return { kind: 'error', text: match[0], code: match[0].toUpperCase() as ErrorCode };
  if ((match = sticky(A1_REF)) && !AFTER_REF.test(text[at + match[0].length] ?? '')) {
    const ref = a1Ref(match);
    if (ref) return { kind: 'a1', text: match[0], ref };
  }
  if ((match = sticky(NUMBER))) return { kind: 'number', text: match[0], value: Number(match[0]) };
  if ((match = sticky(NAME))) return { kind: 'name', text: match[0] };
  if ((match = sticky(OP))) return { kind: 'op', text: match[0] };
  return { kind: 'bad', text: String.fromCodePoint(text.codePointAt(at)!) };
}

function a1Ref(m: RegExpExecArray): Ref<number> | null {
  const sheet = m[1] !== undefined ? m[1].replaceAll("''", "'") : (m[2] ?? null);
  const corner = (colAbs: string, col: string | null, rowAbs: string, row: string | null): Corner<number> | null => {
    const colIndex = col === null ? null : columnIndex(col);
    const rowIndex = row === null ? null : Number(row) - 1;
    if (colIndex === -1 || (rowIndex !== null && (rowIndex < 0 || rowIndex >= MAX_ROW_NUMBER))) return null;
    return { col: colIndex, colAbs: colAbs === '$', row: rowIndex, rowAbs: rowAbs === '$' };
  };
  let start: Corner<number> | null;
  let end: Corner<number> | null = null;
  if (m[4] !== undefined) {
    start = corner(m[3], m[4], m[5], m[6]);
    if (m[8] !== undefined && !(end = corner(m[7], m[8], m[9], m[10]))) return null;
  } else if (m[12] !== undefined) {
    start = corner(m[11], m[12], '', null);
    if (!(end = corner(m[13], m[14], '', null))) return null;
  } else {
    start = corner('', null, m[15], m[16]);
    if (!(end = corner('', null, m[17], m[18]))) return null;
  }
  return start && { sheet, start, end };
}

function idRef(m: RegExpExecArray): Ref<string> | null {
  const corner = (colAbs: string, col: string, rowAbs: string, row: string): Corner<string> => ({
    col: col || null,
    colAbs: colAbs === '$',
    row: row || null,
    rowAbs: rowAbs === '$',
  });
  const start = corner(m[2], m[3], m[4], m[5]);
  const end = m[7] !== undefined ? corner(m[6], m[7], m[8], m[9]) : null;
  const shape = (c: Corner<string>) => (c.col ? 1 : 0) + (c.row ? 2 : 0);
  if (end ? shape(start) === 0 || shape(start) !== shape(end) : shape(start) !== 3) return null;
  return { sheet: m[1] ?? null, start, end };
}

const CELL_LIKE = /^([A-Za-z]{1,3}\d+|TRUE|FALSE)$/i;

export function formatSheetName(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(name) && !CELL_LIKE.test(name) ? name : `'${name.replaceAll("'", "''")}'`;
}

const formatCorner = (c: Corner<number>): string =>
  (c.col === null ? '' : `${c.colAbs ? '$' : ''}${columnName(c.col)}`) +
  (c.row === null ? '' : `${c.rowAbs ? '$' : ''}${c.row + 1}`);

export const formatA1 = (ref: Ref<number>): string =>
  `${ref.sheet === null ? '' : `${formatSheetName(ref.sheet)}!`}${formatCorner(ref.start)}${
    ref.end ? `:${formatCorner(ref.end)}` : ''
  }`;

const formatIdCorner = (c: Corner<string>): string =>
  `${c.colAbs ? '$' : ''}${c.col ?? ''}.${c.rowAbs ? '$' : ''}${c.row ?? ''}`;

export const formatId = (ref: Ref<string>): string =>
  `⟦${ref.sheet === null ? '' : `${ref.sheet}!`}${formatIdCorner(ref.start)}${
    ref.end ? `:${formatIdCorner(ref.end)}` : ''
  }⟧`;

/** Orders range corners top-left to bottom-right. */
export function normalizeRef(ref: Ref<number>): Ref<number> {
  if (!ref.end) return ref;
  const start = { ...ref.start };
  const end = { ...ref.end };
  if (start.col !== null && end.col !== null && start.col > end.col) {
    [start.col, end.col, start.colAbs, end.colAbs] = [end.col, start.col, end.colAbs, start.colAbs];
  }
  if (start.row !== null && end.row !== null && start.row > end.row) {
    [start.row, end.row, start.rowAbs, end.rowAbs] = [end.row, start.row, end.rowAbs, start.rowAbs];
  }
  return { sheet: ref.sheet, start, end };
}

export const a1Refs = (formula: string): Ref<number>[] =>
  tokenize(formula).flatMap((token) => (token.kind === 'a1' ? [token.ref] : []));

/** What converting references needs to know about the workbook. */
export interface RefContext {
  /** The id of the sheet with this name (ignoring case), or null. */
  sheetId(name: string): string | null;
  sheetName(id: string): string | null;
  /** The id of a row or column, or null if out of range. Storing a formula may grow the grid for it. */
  rowId(sheet: string, index: number): string | null;
  colId(sheet: string, index: number): string | null;
  /** The position of a row or column, or -1 if it was deleted. */
  rowIndex(sheet: string, id: string): number;
  colIndex(sheet: string, id: string): number;
}

const isCall = (tokens: Token[], index: number): boolean => {
  let next = index + 1;
  while (tokens[next]?.kind === 'space') next++;
  return tokens[next]?.kind === 'op' && tokens[next].text === '(';
};

/** Converts a formula typed in A1 notation to its stored form. References to unknown sheets stay in A1 notation. */
export function toStored(formula: string, sheet: string, context: RefContext): string {
  const tokens = tokenize(formula);
  return tokens
    .map((token, index) => {
      if (token.kind === 'a1') return storeRef(normalizeRef(token.ref), sheet, context);
      if (token.kind === 'error') return token.code;
      if (token.kind === 'name' && (isCall(tokens, index) || /^(TRUE|FALSE)$/i.test(token.text))) {
        return token.text.toUpperCase();
      }
      return token.text;
    })
    .join('');
}

function storeRef(ref: Ref<number>, sheet: string, context: RefContext): string {
  const target = ref.sheet === null ? sheet : context.sheetId(ref.sheet);
  if (target === null) return formatA1(ref);
  const corner = (c: Corner<number>): Corner<string> | null => {
    const col = c.col === null ? null : context.colId(target, c.col);
    const row = c.row === null ? null : context.rowId(target, c.row);
    return (c.col !== null && col === null) || (c.row !== null && row === null) ? null : { ...c, col, row };
  };
  const start = corner(ref.start);
  const end = ref.end && corner(ref.end);
  if (!start || (ref.end && !end)) return formatA1(ref);
  return formatId({ sheet: ref.sheet === null ? null : target, start, end });
}

/** Resolves a stored reference to positions, or null if its sheet, rows or columns were deleted. */
export function resolveRef(ref: Ref<string>, sheet: string, context: RefContext): Ref<number> | null {
  const target = ref.sheet ?? sheet;
  const name = context.sheetName(target);
  if (name === null) return null;
  const corner = (c: Corner<string>): Corner<number> | null => {
    const col = c.col === null ? null : context.colIndex(target, c.col);
    const row = c.row === null ? null : context.rowIndex(target, c.row);
    return col === -1 || row === -1 ? null : { ...c, col, row };
  };
  const start = corner(ref.start);
  const end = ref.end && corner(ref.end);
  if (!start || (ref.end && !end)) return null;
  return normalizeRef({ sheet: ref.sheet === null ? null : name, start, end });
}

/** Converts a stored formula back to A1 notation. References to deleted cells read #REF!. */
export function toDisplay(stored: string, sheet: string, context: RefContext): string {
  if (!stored.includes('⟦')) return stored;
  return tokenize(stored)
    .map((token) => {
      if (token.kind !== 'id') return token.text;
      const ref = resolveRef(token.ref, sheet, context);
      return ref ? formatA1(ref) : '#REF!';
    })
    .join('');
}

/** Shifts the relative parts of A1 references, as when copying a formula `rows` down and `cols` right. */
export function translate(formula: string, rows: number, cols: number): string {
  if (!rows && !cols) return formula;
  return tokenize(formula)
    .map((token) => {
      if (token.kind !== 'a1') return token.text;
      const shift = (c: Corner<number>): Corner<number> | null => {
        const col = c.col === null || c.colAbs ? c.col : c.col + cols;
        const row = c.row === null || c.rowAbs ? c.row : c.row + rows;
        const outside =
          (col !== null && (col < 0 || col >= MAX_COL_NUMBER)) || (row !== null && (row < 0 || row >= MAX_ROW_NUMBER));
        return outside ? null : { ...c, col, row };
      };
      const start = shift(token.ref.start);
      const end = token.ref.end && shift(token.ref.end);
      return !start || (token.ref.end && !end) ? '#REF!' : formatA1({ sheet: token.ref.sheet, start, end });
    })
    .join('');
}

/** Rows (or columns) about to be deleted from a sheet. */
export interface Deletion {
  sheet: string;
  axis: 'row' | 'col';
  /** All row (or column) ids of the sheet, and their positions, before the deletion. */
  order: readonly string[];
  positions: ReadonlyMap<string, number>;
  deleted: ReadonlySet<string>;
}

/**
 * Moves range corners that are about to be deleted to the nearest remaining row (or column) inside the range, like
 * spreadsheets do: deleting row 5 turns `=SUM(A1:A5)` into `=SUM(A1:A4)`. Returns null if nothing changed.
 */
export function shrinkRanges(stored: string, sheet: string, deletion: Deletion): string | null {
  if (!stored.includes('⟦')) return null;
  const { axis, order, positions, deleted } = deletion;
  let changed = false;
  const text = tokenize(stored)
    .map((token) => {
      if (token.kind !== 'id' || !token.ref.end || (token.ref.sheet ?? sheet) !== deletion.sheet) return token.text;
      const { start, end } = token.ref;
      const a = start[axis];
      const b = end[axis];
      if (a === null || b === null || (!deleted.has(a) && !deleted.has(b))) return token.text;
      const p1 = positions.get(a);
      const p2 = positions.get(b);
      if (p1 === undefined || p2 === undefined || p1 > p2) return token.text;
      let first = p1;
      while (first <= p2 && deleted.has(order[first])) first++;
      if (first > p2) return token.text;
      let last = p2;
      while (last > first && deleted.has(order[last])) last--;
      changed = true;
      const move = (c: Corner<string>, id: string): Corner<string> =>
        axis === 'row' ? { ...c, row: id } : { ...c, col: id };
      return formatId({ sheet: token.ref.sheet, start: move(start, order[first]), end: move(end, order[last]) });
    })
    .join('');
  return changed ? text : null;
}

/** Points references to sheet `from` at sheet `to` (for duplicated sheets). */
export function retargetSheet(stored: string, from: string, to: string): string {
  if (!stored.includes('⟦')) return stored;
  return tokenize(stored)
    .map((token) => (token.kind === 'id' && token.ref.sheet === from ? formatId({ ...token.ref, sheet: to }) : token.text))
    .join('');
}
