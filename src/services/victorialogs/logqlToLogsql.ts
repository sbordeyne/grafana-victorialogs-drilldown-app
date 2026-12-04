import { FieldNameMapper } from './fieldNames';
import { BoolExpr, Expr, LogExpr, Matcher, MetricExpr, parseLogQL, RangeAggExpr, Stage } from './logqlParser';

export interface TranslatedQuery {
  expr: string;
  /** UI names of the labels the metric is grouped by */
  groupBy: string[];
  /** true when the range is the whole query range ($__range): a single stats value instead of a time series */
  instant: boolean;
  kind: 'logs' | 'metric';
}

// Loki internals produced by parsers; meaningless for VictoriaLogs
const IGNORED_LABELS = new Set(['__error__', '__error_details__', '__stream_shard__']);

export function quote(value: string): string {
  return JSON.stringify(value);
}

export function quoteField(name: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(name) ? name : quote(name);
}

function anchoredRegex(re: string) {
  return `^(?:${re})$`;
}

function renderMatcherAsField(m: Matcher, mapper: FieldNameMapper): string | null {
  return renderCompare(m.name, m.op, m.value, true, mapper);
}

function renderSelector(matchers: Matcher[], mapper: FieldNameMapper): string[] {
  const stream: string[] = [];
  const fields: string[] = [];
  matchers.forEach((m) => {
    const vl = mapper.toVL(m.name);
    // matchers on non-stream fields would never match a VictoriaLogs stream filter
    if (mapper.hasStreamInfo() && !mapper.isStreamField(vl)) {
      const f = renderMatcherAsField(m, mapper);
      if (f) {
        fields.push(f);
      }
      return;
    }
    stream.push(`${quoteField(vl)}${m.op}${quote(m.value)}`);
  });
  return stream.length ? [`{${stream.join(',')}}`, ...fields] : fields;
}

function renderLineFilter(op: string, value: string): string | null {
  switch (op) {
    case '|=':
      return value === '' ? null : `*${quote(value)}*`;
    case '!=':
      return value === '' ? null : `-*${quote(value)}*`;
    case '|~':
      return value === '' ? null : `~${quote(value)}`;
    case '!~':
      return value === '' ? null : `-~${quote(value)}`;
    case '|>':
      return `pattern_match_full(${quote(value)})`;
    case '!>':
      return `-pattern_match_full(${quote(value)})`;
  }
  return null;
}

function renderCompare(
  name: string,
  op: string,
  value: string,
  quoted: boolean,
  mapper: FieldNameMapper
): string | null {
  if (IGNORED_LABELS.has(name)) {
    return null;
  }
  const f = quoteField(mapper.toVL(name));
  switch (op) {
    case '=':
    case '==':
      return `${f}:=${quote(value)}`;
    case '!=':
      return `-${f}:=${quote(value)}`;
    case '=~':
      if (value === '.*' || value === '') {
        return null;
      }
      if (value === '.+') {
        return `${f}:*`;
      }
      return `${f}:~${quote(anchoredRegex(value))}`;
    case '!~':
      if (value === '.+') {
        return `${f}:=""`;
      }
      return `-${f}:~${quote(anchoredRegex(value))}`;
    case '>':
    case '>=':
    case '<':
    case '<=':
      // range filters need unquoted numbers, durations or byte sizes
      return `${f}:${op}${quoted ? value.replace(/\s/g, '') : value}`;
  }
  return null;
}

function renderBool(expr: BoolExpr, mapper: FieldNameMapper): string | null {
  if (expr.kind === 'cmp') {
    return renderCompare(expr.name, expr.op, expr.value, expr.quoted, mapper);
  }
  const l = renderBool(expr.left, mapper);
  const r = renderBool(expr.right, mapper);
  if (expr.kind === 'and') {
    if (l === null) {
      return r;
    }
    if (r === null) {
      return l;
    }
    return `${l} ${r}`;
  }
  // `x or true` is always true
  if (l === null || r === null) {
    return null;
  }
  return `(${l} or ${r})`;
}

interface RenderedLog {
  filters: string[];
  pipes: string[];
  unwrap?: { conversion?: string; field: string };
}

function renderStages(stages: Stage[], mapper: FieldNameMapper, forMetric: boolean): RenderedLog {
  const out: RenderedLog = { filters: [], pipes: [] };
  stages.forEach((stage) => {
    switch (stage.kind) {
      case 'line': {
        const rendered = stage.values.map((v) => renderLineFilter(stage.op, v));
        if (rendered.some((r) => r === null)) {
          return;
        }
        out.filters.push(rendered.length > 1 ? `(${rendered.join(' or ')})` : `${rendered[0]}`);
        return;
      }
      case 'filter': {
        const r = renderBool(stage.expr, mapper);
        if (r) {
          out.filters.push(stage.expr.kind === 'or' && !r.startsWith('(') ? `(${r})` : r);
        }
        return;
      }
      case 'keep':
        if (!forMetric) {
          const fields = ['_time', '_msg', '_stream', '_stream_id', ...stage.labels.map((l) => mapper.toVL(l))];
          out.pipes.push(`fields ${[...new Set(fields)].map(quoteField).join(', ')}`);
        }
        return;
      case 'lineFormat': {
        const m = /^\{\{\s*\.([a-zA-Z0-9_]+)\s*\}\}$/.exec(stage.template.trim());
        if (m) {
          out.pipes.push(`format ${quote(`<${mapper.toVL(m[1])}>`)} as _msg`);
        }
        return;
      }
      case 'extract':
        out.pipes.push(`extract ${quote(stage.pattern)}`);
        return;
      case 'unwrap':
        out.unwrap = { field: mapper.toVL(stage.field), conversion: stage.conversion };
        return;
      case 'parser':
        return;
    }
  });
  return out;
}

export function renderLogExpr(expr: LogExpr, mapper: FieldNameMapper, forMetric = false): RenderedLog {
  const stages = renderStages(expr.stages, mapper, forMetric);
  return { ...stages, filters: [...renderSelector(expr.selector, mapper), ...stages.filters] };
}

export function joinLogsQL(filters: string[], pipes: string[]): string {
  const filterExpr = filters.length ? filters.join(' ') : '*';
  return [filterExpr, ...pipes].join(' | ');
}

function statsFunction(range: RangeAggExpr, unwrapField?: string): string {
  const field = unwrapField ? quoteField(unwrapField) : undefined;
  switch (range.fn) {
    case 'count_over_time':
      return 'count()';
    case 'rate':
      return 'rate()';
    case 'bytes_over_time':
      return 'sum_len(_msg)';
    case 'bytes_rate':
      return 'sum_len(_msg)';
    case 'sum_over_time':
      return field ? `sum(${field})` : 'count()';
    case 'avg_over_time':
      return field ? `avg(${field})` : 'count()';
    case 'max_over_time':
      return field ? `max(${field})` : 'count()';
    case 'min_over_time':
      return field ? `min(${field})` : 'count()';
    case 'quantile_over_time':
      return field ? `quantile(${range.param ?? 0.5}, ${field})` : 'count()';
    case 'rate_counter':
      return field ? `rate_sum(${field})` : 'rate()';
    case 'first_over_time':
    case 'last_over_time':
    case 'stddev_over_time':
    case 'stdvar_over_time':
      return field ? `avg(${field})` : 'count()';
  }
  return 'count()';
}

function findRange(expr: MetricExpr): { groupBy?: string[]; range: RangeAggExpr } {
  if (expr.kind === 'range') {
    return { range: expr, groupBy: expr.grouping && !expr.grouping.without ? expr.grouping.labels : undefined };
  }
  const inner = findRange(expr.inner);
  // the outermost grouping aggregation decides the series labels
  if (['sum', 'avg', 'min', 'max', 'count'].includes(expr.op) && expr.grouping) {
    return { range: inner.range, groupBy: expr.grouping.without ? [] : expr.grouping.labels };
  }
  if (['sum', 'avg', 'min', 'max', 'count'].includes(expr.op)) {
    return { range: inner.range, groupBy: [] };
  }
  return inner;
}

function translateMetric(expr: MetricExpr, mapper: FieldNameMapper): TranslatedQuery {
  const { range, groupBy = [] } = findRange(expr);
  const log = renderLogExpr(range.inner, mapper, true);
  const by = groupBy.map((l) => quoteField(mapper.toVL(l)));
  const fn = statsFunction(range, log.unwrap?.field);
  const stats = `stats${by.length ? ` by (${by.join(', ')})` : ''} ${fn}`;
  const pipes = [...log.pipes, stats];
  return {
    expr: joinLogsQL(log.filters, pipes),
    kind: 'metric',
    instant: range.range.includes('__range'),
    groupBy,
  };
}

export function translateExpr(expr: Expr, mapper: FieldNameMapper): TranslatedQuery {
  if (expr.kind === 'log') {
    const log = renderLogExpr(expr, mapper);
    return { expr: joinLogsQL(log.filters, log.pipes), kind: 'logs', instant: false, groupBy: [] };
  }
  return translateMetric(expr, mapper);
}

/** Translates a LogQL query as generated by the drilldown UI into LogsQL. */
export function logqlToLogsql(logql: string, mapper: FieldNameMapper): TranslatedQuery {
  const trimmed = logql.trim();
  if (trimmed === '' || trimmed === '{}') {
    return { expr: '*', kind: 'logs', instant: false, groupBy: [] };
  }
  return translateExpr(parseLogQL(trimmed), mapper);
}

/** Translates a LogQL stream selector or log query into LogsQL filters only (no pipes), for field/stream APIs. */
export function logqlToLogsqlFilters(logql: string, mapper: FieldNameMapper): string {
  const trimmed = logql.trim();
  if (trimmed === '' || trimmed === '{}') {
    return '*';
  }
  const expr = parseLogQL(trimmed);
  const log = expr.kind === 'log' ? expr : findRange(expr).range.inner;
  const rendered = renderLogExpr(log, mapper, true);
  return rendered.filters.length ? rendered.filters.join(' ') : '*';
}
