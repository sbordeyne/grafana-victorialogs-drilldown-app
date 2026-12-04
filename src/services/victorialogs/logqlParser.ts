// Parser for the subset of LogQL the drilldown UI generates. The AST is rendered to LogsQL by logqlToLogsql.ts.

export type MatcherOp = '!=' | '!~' | '=' | '=~';
export type CompareOp = MatcherOp | '==' | '>' | '>=' | '<' | '<=';
export type LineFilterOp = '!=' | '!>' | '!~' | '|=' | '|>' | '|~';

export interface Matcher {
  name: string;
  op: MatcherOp;
  value: string;
}

export type BoolExpr =
  | { kind: 'and' | 'or'; left: BoolExpr; right: BoolExpr }
  | { kind: 'cmp'; name: string; op: CompareOp; quoted: boolean; value: string };

export type Stage =
  | { kind: 'line'; op: LineFilterOp; values: string[] }
  | { kind: 'parser'; name: string }
  | { kind: 'extract'; pattern: string }
  | { kind: 'keep'; labels: string[] }
  | { kind: 'lineFormat'; template: string }
  | { conversion?: string; field: string; kind: 'unwrap' }
  | { expr: BoolExpr; kind: 'filter' };

export interface LogExpr {
  kind: 'log';
  selector: Matcher[];
  stages: Stage[];
}

export interface RangeAggExpr {
  fn: string;
  grouping?: Grouping;
  inner: LogExpr;
  kind: 'range';
  param?: number;
  range: string;
}

export interface VectorAggExpr {
  grouping?: Grouping;
  inner: MetricExpr;
  kind: 'vector';
  op: string;
  param?: number;
}

export interface Grouping {
  labels: string[];
  without: boolean;
}

export type MetricExpr = RangeAggExpr | VectorAggExpr;
export type Expr = LogExpr | MetricExpr;

type TokenType = 'eof' | 'flag' | 'ident' | 'number' | 'op' | 'punct' | 'string';

interface Token {
  pos: number;
  type: TokenType;
  value: string;
}

const OPERATORS = ['|=', '|~', '|>', '!=', '!~', '!>', '=~', '==', '>=', '<=', '=', '>', '<', '|'];
const PUNCT = '{}()[],';

export const VECTOR_AGGREGATIONS = new Set([
  'sum',
  'avg',
  'min',
  'max',
  'count',
  'stddev',
  'stdvar',
  'topk',
  'bottomk',
  'sort',
  'sort_desc',
  'approx_topk',
]);

export const RANGE_AGGREGATIONS = new Set([
  'count_over_time',
  'rate',
  'rate_counter',
  'bytes_over_time',
  'bytes_rate',
  'sum_over_time',
  'avg_over_time',
  'max_over_time',
  'min_over_time',
  'first_over_time',
  'last_over_time',
  'stddev_over_time',
  'stdvar_over_time',
  'quantile_over_time',
  'absent_over_time',
]);

export class LogQLParseError extends Error {}

function decodeDoubleQuoted(raw: string): string {
  // LogQL double-quoted strings use Go escaping, which JSON understands for the common cases.
  try {
    return String(JSON.parse(raw));
  } catch {
    return raw.slice(1, -1).replace(/\\(.)/g, '$1');
  }
}

export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '#') {
      while (i < input.length && input[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < input.length && input[j] !== '"') {
        j += input[j] === '\\' ? 2 : 1;
      }
      if (j >= input.length) {
        throw new LogQLParseError(`unterminated string at ${i}`);
      }
      tokens.push({ type: 'string', value: decodeDoubleQuoted(input.slice(i, j + 1)), pos: i });
      i = j + 1;
      continue;
    }
    if (c === '`') {
      const j = input.indexOf('`', i + 1);
      if (j < 0) {
        throw new LogQLParseError(`unterminated raw string at ${i}`);
      }
      tokens.push({ type: 'string', value: input.slice(i + 1, j), pos: i });
      i = j + 1;
      continue;
    }
    if (c === '-' && input[i + 1] === '-') {
      const m = /^--[a-zA-Z-]+/.exec(input.slice(i));
      if (m) {
        tokens.push({ type: 'flag', value: m[0], pos: i });
        i += m[0].length;
        continue;
      }
    }
    if (PUNCT.includes(c)) {
      tokens.push({ type: 'punct', value: c, pos: i });
      i++;
      continue;
    }
    const op = OPERATORS.find((o) => input.startsWith(o, i));
    if (op) {
      tokens.push({ type: 'op', value: op, pos: i });
      i += op.length;
      continue;
    }
    const num = /^[-+]?[0-9][0-9a-zA-Z.]*/.exec(input.slice(i));
    if (num) {
      tokens.push({ type: 'number', value: num[0], pos: i });
      i += num[0].length;
      continue;
    }
    const ident = /^[a-zA-Z_$][a-zA-Z0-9_.:$]*/.exec(input.slice(i));
    if (ident) {
      tokens.push({ type: 'ident', value: ident[0], pos: i });
      i += ident[0].length;
      continue;
    }
    throw new LogQLParseError(`unexpected character ${JSON.stringify(c)} at ${i}`);
  }
  tokens.push({ type: 'eof', value: '', pos: input.length });
  return tokens;
}

const LINE_FILTER_OPS = new Set(['|=', '!=', '|~', '!~', '|>', '!>']);
const MATCHER_OPS = new Set(['=', '!=', '=~', '!~']);
const COMPARE_OPS = new Set(['=', '!=', '=~', '!~', '==', '>', '>=', '<', '<=']);
const NO_ARG_PARSERS = new Set(['unpack', 'decolorize']);

class Parser {
  private pos = 0;
  constructor(private tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const t = this.peek();
    this.pos++;
    return t;
  }

  private is(type: TokenType, value?: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === type && (value === undefined || t.value === value);
  }

  private expect(type: TokenType, value?: string): Token {
    const t = this.next();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new LogQLParseError(`expected ${value ?? type} at ${t.pos}, got ${JSON.stringify(t.value)}`);
    }
    return t;
  }

  parse(): Expr {
    const expr = this.parseExpr();
    this.expect('eof');
    return expr;
  }

  private parseExpr(): Expr {
    if (this.is('punct', '(')) {
      this.next();
      const e = this.parseExpr();
      this.expect('punct', ')');
      return e;
    }
    if (this.is('punct', '{')) {
      return this.parseLogExpr();
    }
    const t = this.peek();
    if (t.type === 'ident' && VECTOR_AGGREGATIONS.has(t.value)) {
      return this.parseVectorAgg();
    }
    if (t.type === 'ident' && RANGE_AGGREGATIONS.has(t.value)) {
      return this.parseRangeAgg();
    }
    throw new LogQLParseError(`unsupported expression at ${t.pos}: ${JSON.stringify(t.value)}`);
  }

  private parseGrouping(): Grouping | undefined {
    if (this.is('ident', 'by') || this.is('ident', 'without')) {
      const without = this.next().value === 'without';
      this.expect('punct', '(');
      const labels: string[] = [];
      while (!this.is('punct', ')')) {
        labels.push(this.expect('ident').value);
        if (this.is('punct', ',')) {
          this.next();
        }
      }
      this.expect('punct', ')');
      return { without, labels };
    }
    return undefined;
  }

  private parseVectorAgg(): VectorAggExpr {
    const op = this.next().value;
    let grouping = this.parseGrouping();
    this.expect('punct', '(');
    let param: number | undefined;
    if (this.is('number') && this.is('punct', ',', 1)) {
      param = Number(this.next().value);
      this.next();
    }
    const inner = this.parseExpr();
    if (inner.kind === 'log') {
      throw new LogQLParseError(`${op} requires a metric expression`);
    }
    this.expect('punct', ')');
    grouping = grouping ?? this.parseGrouping();
    return { kind: 'vector', op, param, inner, grouping };
  }

  private parseRangeAgg(): RangeAggExpr {
    const fn = this.next().value;
    this.expect('punct', '(');
    let param: number | undefined;
    if (this.is('number') && this.is('punct', ',', 1)) {
      param = Number(this.next().value);
      this.next();
    }
    const hasParens = this.is('punct', '(');
    if (hasParens) {
      this.next();
    }
    const inner = this.parseLogExpr();
    if (hasParens) {
      this.expect('punct', ')');
    }
    this.expect('punct', '[');
    let range = '';
    while (!this.is('punct', ']')) {
      range += this.next().value;
    }
    this.expect('punct', ']');
    if (this.is('ident', 'offset')) {
      this.next();
      this.next();
    }
    this.expect('punct', ')');
    const grouping = this.parseGrouping();
    return { kind: 'range', fn, param, inner, range, grouping };
  }

  parseLogExpr(): LogExpr {
    this.expect('punct', '{');
    const selector: Matcher[] = [];
    while (!this.is('punct', '}')) {
      const name = this.expect('ident').value;
      const op = this.expect('op').value;
      if (!MATCHER_OPS.has(op)) {
        throw new LogQLParseError(`invalid matcher operator ${op}`);
      }
      const value = this.expect('string').value;
      selector.push({ name, op: op as MatcherOp, value });
      if (this.is('punct', ',')) {
        this.next();
      }
    }
    this.expect('punct', '}');
    return { kind: 'log', selector, stages: this.parseStages() };
  }

  private parseStages(): Stage[] {
    const stages: Stage[] = [];
    for (;;) {
      const t = this.peek();
      if (t.type === 'op' && LINE_FILTER_OPS.has(t.value)) {
        stages.push(this.parseLineFilter());
        continue;
      }
      if (t.type === 'op' && t.value === '|') {
        this.next();
        const stage = this.parsePipeStage();
        if (stage) {
          stages.push(stage);
        }
        continue;
      }
      return stages;
    }
  }

  private parseLineFilter(): Stage {
    const op = this.next().value as LineFilterOp;
    const values: string[] = [];
    values.push(this.parseLineFilterValue());
    while (this.is('ident', 'or') && (this.is('string', undefined, 1) || this.is('ident', 'ip', 1))) {
      this.next();
      values.push(this.parseLineFilterValue());
    }
    return { kind: 'line', op, values };
  }

  private parseLineFilterValue(): string {
    if (this.is('ident', 'ip')) {
      throw new LogQLParseError('ip() line filters are not supported');
    }
    return this.expect('string').value;
  }

  private parseParserParams() {
    // `| json a="x", b="y"` / `| logfmt a, b="c"` extraction lists are ignored: VictoriaLogs stores fields already parsed.
    for (;;) {
      while (this.is('flag')) {
        this.next();
      }
      if (this.is('ident') && !this.is('ident', 'or') && !this.is('ident', 'and')) {
        const looksLikeParam = this.is('op', '=', 1)
          ? this.is('string', undefined, 2)
          : this.is('punct', ',', 1) || this.isStageEnd(1);
        if (!looksLikeParam) {
          return;
        }
        this.next();
        if (this.is('op', '=')) {
          this.next();
          this.next();
        }
        if (this.is('punct', ',')) {
          this.next();
          continue;
        }
      }
      return;
    }
  }

  private isStageEnd(offset = 0) {
    const t = this.peek(offset);
    return (
      t.type === 'eof' ||
      (t.type === 'op' && (t.value === '|' || LINE_FILTER_OPS.has(t.value))) ||
      (t.type === 'punct' && (t.value === ']' || t.value === ')'))
    );
  }

  private parseLabelList(): string[] {
    const labels: string[] = [];
    while (this.is('ident')) {
      const name = this.next().value;
      if (this.is('op') && MATCHER_OPS.has(this.peek().value)) {
        // `drop name="value"` drops conditionally; keep it simple and treat as the bare label
        this.next();
        this.expect('string');
      }
      labels.push(name);
      if (!this.is('punct', ',')) {
        break;
      }
      this.next();
    }
    return labels;
  }

  private parsePipeStage(): Stage | null {
    const t = this.peek();
    if (t.type === 'punct' && t.value === '(') {
      return { kind: 'filter', expr: this.parseOr() };
    }
    if (t.type !== 'ident') {
      throw new LogQLParseError(`unexpected ${JSON.stringify(t.value)} after | at ${t.pos}`);
    }
    // a label filter starts with `ident op`, everything else is a named stage
    const isFilter = this.is('op', undefined, 1) && COMPARE_OPS.has(this.peek(1).value);
    if (!isFilter) {
      switch (t.value) {
        case 'json':
        case 'logfmt':
          this.next();
          this.parseParserParams();
          return { kind: 'parser', name: t.value };
        case 'regexp':
          this.next();
          this.expect('string');
          return { kind: 'parser', name: t.value };
        case 'pattern':
          this.next();
          return { kind: 'extract', pattern: this.expect('string').value };
        case 'drop':
          this.next();
          this.parseLabelList();
          return { kind: 'parser', name: 'drop' };
        case 'keep':
          this.next();
          return { kind: 'keep', labels: this.parseLabelList() };
        case 'line_format':
          this.next();
          return { kind: 'lineFormat', template: this.expect('string').value };
        case 'label_format':
          this.next();
          while (!this.isStageEnd()) {
            this.next();
          }
          return { kind: 'parser', name: 'label_format' };
        case 'unwrap': {
          this.next();
          const first = this.expect('ident').value;
          if (this.is('punct', '(')) {
            this.next();
            const field = this.expect('ident').value;
            this.expect('punct', ')');
            return { kind: 'unwrap', field, conversion: first };
          }
          return { kind: 'unwrap', field: first };
        }
        default:
          if (NO_ARG_PARSERS.has(t.value)) {
            this.next();
            return { kind: 'parser', name: t.value };
          }
      }
    }
    return { kind: 'filter', expr: this.parseOr() };
  }

  private parseOr(): BoolExpr {
    let left = this.parseAnd();
    while (this.is('ident', 'or')) {
      this.next();
      left = { kind: 'or', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): BoolExpr {
    let left = this.parsePrimary();
    for (;;) {
      if (this.is('ident', 'and') || this.is('punct', ',')) {
        this.next();
        left = { kind: 'and', left, right: this.parsePrimary() };
      } else if (this.is('ident') && !this.is('ident', 'or') && this.is('op', undefined, 1)) {
        left = { kind: 'and', left, right: this.parsePrimary() };
      } else {
        return left;
      }
    }
  }

  private parsePrimary(): BoolExpr {
    if (this.is('punct', '(')) {
      this.next();
      const e = this.parseOr();
      this.expect('punct', ')');
      return e;
    }
    const name = this.expect('ident').value;
    const op = this.expect('op').value;
    if (!COMPARE_OPS.has(op)) {
      throw new LogQLParseError(`invalid label filter operator ${op}`);
    }
    const v = this.next();
    if (v.type !== 'string' && v.type !== 'number' && v.type !== 'ident') {
      throw new LogQLParseError(`invalid label filter value at ${v.pos}`);
    }
    return { kind: 'cmp', name, op: op as CompareOp, value: v.value, quoted: v.type === 'string' };
  }
}

export function parseLogQL(input: string): Expr {
  return new Parser(tokenize(input)).parse();
}
