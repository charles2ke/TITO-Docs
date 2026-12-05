// Formula parser. Precedence, lowest first: comparisons, `&`, `+ -`, `* /`, `^`, unary `- +`, postfix `%`
// (so `-2^2` is 4, like in Excel).
import { tokenize, type Ref, type Token } from './refs.ts';
import { CellError } from './values.ts';

export type Node = { depth: number } & (
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'error'; value: CellError }
  /** A reference in A1 notation, resolved by sheet name and position when evaluated. */
  | { type: 'a1'; ref: Ref<number> }
  /** A stored reference by sheet, row and column ids. */
  | { type: 'id'; ref: Ref<string> }
  | { type: 'name'; name: string }
  | { type: 'call'; name: string; args: Node[] }
  | { type: 'unary'; op: string; arg: Node }
  | { type: 'percent'; arg: Node }
  | { type: 'binary'; op: string; left: Node; right: Node }
  /** An omitted function argument, as in `IF(A1,,1)`. */
  | { type: 'empty' }
);

export type Formula = { root: Node; error?: undefined } | { root?: undefined; error: CellError };

const MAX_NESTING = 100;
const MAX_DEPTH = 1000;
const CACHE_SIZE = 5000;
const cache = new Map<string, Formula>();

/** Parses a formula (with or without its leading `=`). Results are cached by text. */
export function parseFormula(text: string): Formula {
  let formula = cache.get(text);
  if (!formula) {
    if (cache.size >= CACHE_SIZE) cache.clear();
    formula = parse(text);
    cache.set(text, formula);
  }
  return formula;
}

function parse(text: string): Formula {
  try {
    const parser = new Parser(tokenize(text.startsWith('=') ? text.slice(1) : text));
    const root = parser.formula();
    if (root.depth > MAX_DEPTH) throw fail('The formula is too long.');
    return { root };
  } catch (error) {
    if (error instanceof CellError) return { error };
    throw error;
  }
}

const fail = (message: string) => new CellError('#ERROR!', message);
const binary = (op: string, left: Node, right: Node): Node => ({
  type: 'binary',
  op,
  left,
  right,
  depth: Math.max(left.depth, right.depth) + 1,
});

class Parser {
  tokens: Token[];
  index = 0;
  nesting = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens.filter((token) => token.kind !== 'space');
  }

  formula(): Node {
    if (!this.tokens.length) throw fail('The formula is empty.');
    const node = this.expression();
    const extra = this.tokens[this.index];
    if (extra) throw fail(`Unexpected "${extra.text.slice(0, 20)}" in the formula.`);
    return node;
  }

  take(...ops: string[]): string | null {
    const token = this.tokens[this.index];
    if (token?.kind !== 'op' || !ops.includes(token.text)) return null;
    this.index++;
    return token.text;
  }

  nest<T>(parse: () => T): T {
    if (++this.nesting > MAX_NESTING) throw fail('The formula is nested too deeply.');
    try {
      return parse();
    } finally {
      this.nesting--;
    }
  }

  expression(): Node {
    return this.nest(() => {
      let node = this.concat();
      for (let op; (op = this.take('=', '<>', '<', '>', '<=', '>=')); ) node = binary(op, node, this.concat());
      return node;
    });
  }

  concat(): Node {
    let node = this.additive();
    while (this.take('&')) node = binary('&', node, this.additive());
    return node;
  }

  additive(): Node {
    let node = this.multiplicative();
    for (let op; (op = this.take('+', '-')); ) node = binary(op, node, this.multiplicative());
    return node;
  }

  multiplicative(): Node {
    let node = this.power();
    for (let op; (op = this.take('*', '/')); ) node = binary(op, node, this.power());
    return node;
  }

  power(): Node {
    let node = this.unary();
    while (this.take('^')) node = binary('^', node, this.unary());
    return node;
  }

  unary(): Node {
    const op = this.take('-', '+');
    if (!op) return this.postfix();
    const arg = this.nest(() => this.unary());
    return { type: 'unary', op, arg, depth: arg.depth + 1 };
  }

  postfix(): Node {
    let node = this.primary();
    while (this.take('%')) node = { type: 'percent', arg: node, depth: node.depth + 1 };
    return node;
  }

  primary(): Node {
    const token = this.tokens[this.index++];
    if (!token) throw fail('The formula is incomplete.');
    switch (token.kind) {
      case 'number':
        return { type: 'number', value: token.value, depth: 1 };
      case 'string':
        return { type: 'string', value: token.value, depth: 1 };
      case 'error':
        return { type: 'error', value: new CellError(token.code), depth: 1 };
      case 'a1':
        return { type: 'a1', ref: token.ref, depth: 1 };
      case 'id':
        return { type: 'id', ref: token.ref, depth: 1 };
      case 'name': {
        const name = token.text.toUpperCase().replace(/^_XL(FN|WS)\./, '');
        if (this.take('(')) return this.call(name);
        if (name === 'TRUE' || name === 'FALSE') return { type: 'boolean', value: name === 'TRUE', depth: 1 };
        return { type: 'name', name: token.text, depth: 1 };
      }
      case 'op':
        if (token.text === '(') {
          const node = this.expression();
          if (!this.take(')')) throw fail('A closing parenthesis is missing.');
          return node;
        }
    }
    throw fail(`Unexpected "${token.text.slice(0, 20)}" in the formula.`);
  }

  call(name: string): Node {
    const args: Node[] = [];
    if (!this.take(')')) {
      do {
        const next = this.tokens[this.index];
        const omitted = next?.kind === 'op' && (next.text === ',' || next.text === ')');
        args.push(omitted ? { type: 'empty', depth: 1 } : this.expression());
      } while (this.take(','));
      if (!this.take(')')) throw fail(`A closing parenthesis is missing after the arguments of ${name}.`);
    }
    let depth = 0;
    for (const arg of args) depth = Math.max(depth, arg.depth);
    return { type: 'call', name, args, depth: depth + 1 };
  }
}
