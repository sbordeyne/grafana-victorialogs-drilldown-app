import { firstValueFrom, from, Observable } from 'rxjs';
import { map, switchMap } from 'rxjs/operators';

import {
  DataFrame,
  DataQueryRequest,
  DataQueryResponse,
  DataSourceGetTagKeysOptions,
  DataSourceGetTagValuesOptions,
  DataSourceInstanceSettings,
  DataSourceJsonData,
  dateTime,
  Field,
  FieldType,
  getDefaultTimeRange,
  MetricFindValue,
  ScopedVars,
  TimeRange,
} from '@grafana/data';
import { t } from '@grafana/i18n';
import { getDataSourceInstanceSettings } from '@grafana/plugin-compat/datasources';
import { BackendSrvRequest, DataSourceWithBackend, getTemplateSrv } from '@grafana/runtime';

import { getVictoriaLogsAppSettings } from './appSettings';
import { VICTORIALOGS_DATASOURCE_TYPE } from './constants';
import { registerFieldMapper } from './exportQuery';
import { FieldNameMapper, UI_LEVEL_FIELD, VL_INTERNAL_FIELDS } from './fieldNames';
import { logqlToLogsql, logqlToLogsqlFilters, quote, quoteField, TranslatedQuery } from './logqlToLogsql';
import { LokiQuery } from 'services/lokiQuery';
import type { DetectedFieldType } from 'services/variables';

export interface DetectedLabel {
  cardinality: number;
  label: string;
}

export interface DetectedField {
  cardinality: number;
  jsonPath?: string[];
  label: string;
  parsers: Array<'json' | 'logfmt'> | null;
  type: DetectedFieldType;
}

export interface VolumeEntry {
  name: string;
  volume: number;
}

export interface ShimPattern {
  pattern: string;
  samples: Array<[number, number]>;
}

interface FieldHits {
  hits: number;
  value: string;
}

interface VLQuery {
  datasource: { type: string; uid: string };
  direction?: 'asc' | 'desc';
  expr: string;
  legendFormat?: string;
  maxLines?: number;
  queryType: 'hits' | 'instant' | 'stats' | 'statsRange';
  refId: string;
  step?: string;
}

const SCHEMA_TTL_MS = 5 * 60 * 1000;
const FIELD_SAMPLE_SIZE = 1000;
const MAX_PATTERNS = 200;
const PATTERN_SERIES_BATCH = 40;
const PATTERN_QUERY_BUDGET = 12000;
const STREAM_LIMIT = 10000;

function toRFC3339(value: unknown, fallback: Date): string {
  if (value === undefined || value === null || value === '') {
    return fallback.toISOString();
  }
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    // Loki passes nanoseconds, Grafana milliseconds
    const ms = n > 1e14 ? n / 1e6 : n > 1e11 ? n : n * 1000;
    return new Date(ms).toISOString();
  }
  const d = new Date(String(value));
  return isNaN(d.getTime()) ? fallback.toISOString() : d.toISOString();
}

function rangeFromParams(params: Record<string, unknown> | undefined): TimeRange {
  const def = getDefaultTimeRange();
  const from = dateTime(toRFC3339(params?.start, def.from.toDate()));
  const to = dateTime(toRFC3339(params?.end, def.to.toDate()));
  return { from, to, raw: { from, to } };
}

function inferType(values: string[]): DetectedFieldType {
  if (!values.length) {
    return 'string';
  }
  if (values.every((v) => /^-?\d+$/.test(v))) {
    return 'int';
  }
  if (values.every((v) => /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v))) {
    return 'float';
  }
  if (values.every((v) => /^(true|false)$/i.test(v))) {
    return 'boolean';
  }
  if (values.every((v) => /^-?(\d+(\.\d+)?(ns|us|µs|ms|s|m|h|d))+$/.test(v))) {
    return 'duration';
  }
  if (values.every((v) => /^\d+(\.\d+)?\s?([KMGTPE]i?)?B$/.test(v))) {
    return 'bytes';
  }
  return 'string';
}

function parseJSONObject(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

const STREAM_PAIR_RE = /([^{},="]+)="((?:[^"\\]|\\.)*)"/g;

export function parseStreamLabels(stream: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const m of stream.matchAll(STREAM_PAIR_RE)) {
    let value = m[2];
    try {
      value = String(JSON.parse(`"${m[2]}"`));
    } catch {}
    labels[m[1].trim()] = value;
  }
  return labels;
}

function stepFromInterval(intervalMs?: number): string {
  return `${Math.max(1, Math.round((intervalMs ?? 60000) / 1000))}s`;
}

function applyLegend(legend: string | undefined, labels: Record<string, string>): string | undefined {
  if (!legend) {
    return undefined;
  }
  return legend.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, name) => labels[name] ?? '');
}

/**
 * Exposes a VictoriaLogs datasource through the Loki API surface the drilldown UI was built for:
 * LogQL queries are translated to LogsQL, Loki resource endpoints are answered from VictoriaLogs APIs.
 */
export class VictoriaLogsLokiShim extends DataSourceWithBackend<LokiQuery, DataSourceJsonData> {
  readonly mapper: FieldNameMapper;
  readonly maxLines: number;
  readonly languageProvider: {
    fetchDetectedFields: (opts?: {
      expr: string;
      scopedVars?: ScopedVars;
      timeRange?: TimeRange;
    }) => Promise<DetectedField[]>;
    fetchDetectedLabelValues: (
      label: string,
      opts?: { expr?: string; limit?: number; scopedVars?: ScopedVars; timeRange?: TimeRange }
    ) => Promise<string[]>;
  };
  private schemaFetchedAt = 0;
  private schemaPromise?: Promise<void>;

  constructor(readonly vlSettings: DataSourceInstanceSettings<DataSourceJsonData & { maxLines?: string }>) {
    super(vlSettings);
    const appSettings = getVictoriaLogsAppSettings();
    this.mapper = new FieldNameMapper({ levelField: appSettings.levelField, serviceField: appSettings.serviceField });
    this.maxLines = Number(vlSettings.jsonData?.maxLines) || 1000;
    registerFieldMapper(vlSettings.uid, this.mapper);
    this.languageProvider = {
      fetchDetectedFields: async (opts) => {
        const expr = this.interpolateString(opts?.expr ?? '', opts?.scopedVars);
        return this.getDetectedFields(expr, opts?.timeRange ?? getDefaultTimeRange());
      },
      fetchDetectedLabelValues: async (label, opts) => {
        const expr = this.interpolateString(opts?.expr ?? '', opts?.scopedVars);
        return this.getFieldValues(label, expr, opts?.timeRange ?? getDefaultTimeRange(), opts?.limit);
      },
    };
  }

  private get dsRef() {
    return { type: this.vlSettings.type, uid: this.vlSettings.uid };
  }

  interpolateString(value: string, scopedVars?: ScopedVars): string {
    return getTemplateSrv().replace(value, scopedVars);
  }

  interpolateVariablesInQueries(queries: LokiQuery[], scopedVars?: ScopedVars): LokiQuery[] {
    return queries.map((q) => ({ ...q, expr: this.interpolateString(q.expr ?? '', scopedVars) }));
  }

  getTimeRangeParams(timeRange: TimeRange) {
    return { start: timeRange.from.valueOf() * 1e6, end: timeRange.to.valueOf() * 1e6 };
  }

  private timeParams(range: TimeRange) {
    return { start: range.from.toISOString(), end: range.to.toISOString() };
  }

  private async fieldHits(
    path: 'field_names' | 'field_values' | 'stream_field_names' | 'stream_field_values' | 'streams',
    body: Record<string, string | undefined>,
    options?: Partial<BackendSrvRequest>
  ): Promise<FieldHits[]> {
    const res = await this.postResource<{ values?: FieldHits[] }>(`select/logsql/${path}`, body, {
      showErrorAlert: false,
      ...options,
    });
    return (res?.values ?? []).map((v) => ({ value: v.value, hits: Number(v.hits) }));
  }

  /** Loads field and stream field names so LogQL names can be mapped to VictoriaLogs names. */
  ensureSchema(range?: TimeRange): Promise<void> {
    if (this.schemaPromise && Date.now() - this.schemaFetchedAt < SCHEMA_TTL_MS) {
      return this.schemaPromise;
    }
    this.schemaFetchedAt = Date.now();
    const time = this.timeParams(range ?? getDefaultTimeRange());
    this.schemaPromise = Promise.all([
      this.fieldHits('field_names', { query: '*', ...time }),
      this.fieldHits('stream_field_names', { query: '*', ...time }),
    ])
      .then(([fields, streamFields]) => {
        this.mapper.register(
          fields.map((f) => f.value),
          streamFields.map((f) => f.value)
        );
      })
      .catch(() => {
        // retry on next call
        this.schemaFetchedAt = 0;
      });
    return this.schemaPromise;
  }

  private filtersOf(expr: string): string {
    return logqlToLogsqlFilters(expr, this.mapper);
  }

  private async runVL(targets: VLQuery[], range: TimeRange, intervalMs?: number): Promise<DataFrame[]> {
    const request = {
      app: 'victorialogs-drilldown',
      interval: stepFromInterval(intervalMs),
      intervalMs: intervalMs ?? 60000,
      range,
      requestId: `vl-shim-${targets.map((t) => t.refId).join('-')}`,
      scopedVars: {},
      startTime: Date.now(),
      targets,
      timezone: 'browser',
    } as unknown as DataQueryRequest<LokiQuery>;
    const response = await firstValueFrom(super.query(request));
    if (response.errors?.length) {
      throw new Error(response.errors[0].message ?? 'VictoriaLogs query failed');
    }
    return response.data as DataFrame[];
  }

  // ---- Data queries ----

  query(request: DataQueryRequest<LokiQuery>): Observable<DataQueryResponse> {
    return from(this.ensureSchema(request.range)).pipe(
      switchMap(() => {
        const translated = new Map<string, { query: LokiQuery; tr: TranslatedQuery }>();
        const targets: VLQuery[] = [];
        for (const target of request.targets) {
          if (target.hide || !target.expr) {
            continue;
          }
          const tr = logqlToLogsql(target.expr, this.mapper);
          translated.set(target.refId, { query: target, tr });
          targets.push(this.toVLQuery(target, tr, request));
        }
        if (!targets.length) {
          return from([{ data: [] } as DataQueryResponse]);
        }
        return super
          .query({ ...request, targets: targets as unknown as LokiQuery[] })
          .pipe(map((response) => this.fromVLResponse(response, translated)));
      })
    );
  }

  private toVLQuery(target: LokiQuery, tr: TranslatedQuery, request: DataQueryRequest<LokiQuery>): VLQuery {
    if (tr.kind === 'logs') {
      return {
        datasource: this.dsRef,
        direction: target.direction === 'forward' ? 'asc' : 'desc',
        expr: tr.expr,
        maxLines: target.maxLines ?? this.maxLines,
        queryType: 'instant',
        refId: target.refId,
      };
    }
    return {
      datasource: this.dsRef,
      expr: tr.expr,
      queryType: tr.instant || target.queryType === 'instant' ? 'stats' : 'statsRange',
      refId: target.refId,
      step: target.step || stepFromInterval(request.intervalMs),
    };
  }

  private fromVLResponse(
    response: DataQueryResponse,
    translated: Map<string, { query: LokiQuery; tr: TranslatedQuery }>
  ): DataQueryResponse {
    const data = (response.data as DataFrame[]).map((frame) => {
      const entry = translated.get(frame.refId ?? '');
      if (!entry) {
        return frame;
      }
      return entry.tr.kind === 'logs'
        ? this.toLokiLogsFrame(frame, entry.query)
        : this.toLokiMetricFrame(frame, entry.query);
    });
    return { ...response, data };
  }

  private toLokiMetricFrame(frame: DataFrame, query: LokiQuery): DataFrame {
    const fields = frame.fields.map((field) => {
      if (field.type !== FieldType.number) {
        return field;
      }
      const labels: Record<string, string> = {};
      Object.entries(field.labels ?? {}).forEach(([k, v]) => {
        // Loki omits labels missing from a series, VictoriaLogs returns them empty
        if (k !== '__name__' && v !== '') {
          labels[this.mapper.toUI(k)] = v;
        }
      });
      // the VictoriaLogs backend names series after the stats function, Loki leaves naming to the legend
      const { displayNameFromDS: _vlName, ...config } = field.config ?? {};
      const displayNameFromDS = applyLegend(query.legendFormat, labels);
      return {
        ...field,
        name: 'Value',
        labels,
        config: displayNameFromDS !== undefined ? { ...config, displayNameFromDS } : config,
      };
    });
    return { ...frame, name: undefined, fields };
  }

  private toLokiLogsFrame(frame: DataFrame, query: LokiQuery): DataFrame {
    const timeField = frame.fields.find((f) => f.type === FieldType.time);
    const lineField = frame.fields.find((f) => f.name === 'Line');
    const labelsField = frame.fields.find((f) => f.name === 'labels');
    const streamsField = frame.fields.find((f) => f.name === 'streams');
    const idField = frame.fields.find((f) => f.name === 'id');
    if (!timeField || !lineField) {
      return frame;
    }

    const rows = timeField.values.map((time: number, i: number) => {
      const rawLabels = parseJSONObject(labelsField?.values[i]);
      const stream = parseJSONObject(streamsField?.values[i]);
      const labels: Record<string, string> = {};
      const types: Record<string, string> = {};
      const add = (k: string, v: unknown, type: string) => {
        if (VL_INTERNAL_FIELDS.has(k)) {
          return;
        }
        const ui = this.mapper.toUI(k);
        labels[ui] = typeof v === 'string' ? v : JSON.stringify(v);
        types[ui] = type;
      };
      Object.entries(stream).forEach(([k, v]) => add(k, v, 'I'));
      Object.entries(rawLabels).forEach(([k, v]) => {
        if (!(k in stream)) {
          add(k, v, 'S');
        }
      });
      if (labels[UI_LEVEL_FIELD] !== undefined) {
        types[UI_LEVEL_FIELD] = 'S';
      }
      const nanos = timeField.nanos?.[i] ?? 0;
      return {
        time,
        tsNs: `${BigInt(Math.trunc(time)) * BigInt(1000000) + BigInt(nanos)}`,
        line: String(lineField.values[i] ?? ''),
        labels,
        types,
        id: String(idField?.values[i] ?? `${time}_${i}`),
      };
    });
    const asc = query.direction === 'forward';
    rows.sort((a, b) => (asc ? a.time - b.time : b.time - a.time));

    const fields: Field[] = [
      { name: 'labels', type: FieldType.other, config: {}, values: rows.map((r) => r.labels) },
      { name: 'Time', type: FieldType.time, config: {}, values: rows.map((r) => r.time) },
      { name: 'Line', type: FieldType.string, config: {}, values: rows.map((r) => r.line) },
      { name: 'tsNs', type: FieldType.string, config: {}, values: rows.map((r) => r.tsNs) },
      {
        name: 'labelTypes',
        type: FieldType.other,
        config: { custom: { hidden: true } },
        values: rows.map((r) => r.types),
      },
      { name: 'id', type: FieldType.string, config: {}, values: rows.map((r) => r.id) },
    ];
    return {
      ...frame,
      fields,
      length: rows.length,
      meta: {
        ...frame.meta,
        preferredVisualisationType: 'logs',
        custom: { ...(frame.meta?.custom ?? {}), frameType: 'LabeledTimeValues' },
      },
    };
  }

  // ---- Loki resource API emulation ----

  async getResource<T = any>(path: string, params?: any, options?: Partial<BackendSrvRequest>): Promise<T> {
    const range = rangeFromParams(params);
    await this.ensureSchema(range);
    const expr: string = params?.query ?? '';
    const fieldValues = /^detected_field\/(.+)\/values$/.exec(path) ?? /^label\/(.+)\/values$/.exec(path);
    if (fieldValues) {
      const values = await this.getFieldValues(decodeURIComponent(fieldValues[1]), expr, range, params?.limit);
      return { values, data: values } as T;
    }
    switch (path) {
      case 'detected_labels':
        return { detectedLabels: await this.getDetectedLabels(expr, range) } as T;
      case 'detected_fields':
        return { fields: await this.getDetectedFields(expr, range), limit: params?.limit ?? 1000 } as T;
      case 'labels':
        return { status: 'success', data: await this.getLabels(range) } as T;
      case 'patterns':
        return { data: await this.getPatterns(expr, range, params?.step) } as T;
      case 'drilldown-limits':
        throw new Error('drilldown-limits is not supported by VictoriaLogs');
    }
    return super.getResource(path, params, options);
  }

  async getTagKeys(options?: DataSourceGetTagKeysOptions<LokiQuery>): Promise<MetricFindValue[]> {
    const range = options?.timeRange ?? getDefaultTimeRange();
    await this.ensureSchema(range);
    const labels = await this.getLabels(range, this.selectorFromAdHoc(options?.filters ?? []));
    return labels.map((text) => ({ text }));
  }

  async getTagValues(options: DataSourceGetTagValuesOptions<LokiQuery>): Promise<MetricFindValue[]> {
    const range = options.timeRange ?? getDefaultTimeRange();
    await this.ensureSchema(range);
    const values = await this.getFieldValues(options.key, this.selectorFromAdHoc(options.filters ?? []), range);
    return values.map((text) => ({ text }));
  }

  private selectorFromAdHoc(filters: Array<{ key: string; operator: string; value: string }>): string {
    const matchers = filters
      .filter((f) => ['=', '!=', '=~', '!~'].includes(f.operator))
      .map((f) => `${f.key}${f.operator}${quote(f.value)}`);
    return `{${matchers.join(',')}}`;
  }

  async getLabels(range: TimeRange, selector = '{}'): Promise<string[]> {
    const hits = await this.fieldHits('stream_field_names', {
      query: this.filtersOf(selector),
      ...this.timeParams(range),
    });
    return hits
      .filter((h) => h.hits > 0 && !VL_INTERNAL_FIELDS.has(h.value) && h.value !== this.mapper.level)
      .map((h) => this.mapper.toUI(h.value));
  }

  /** Log volume per value of the primary label, for the landing page. */
  async getVolume(expr: string, primaryLabel: string, range: TimeRange, limit = 5000): Promise<VolumeEntry[]> {
    await this.ensureSchema(range);
    const field = this.mapper.toVL(primaryLabel);
    const path = this.mapper.isStreamField(field) ? 'stream_field_values' : 'field_values';
    const hits = await this.fieldHits(path, {
      query: this.filtersOf(expr),
      field,
      // VictoriaLogs zeroes hits once `limit` truncates the values, so volumes are fetched unbounded
      ...this.timeParams(range),
    });
    return hits
      .filter((h) => h.value !== '' && h.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, limit)
      .map((h) => ({ name: h.value, volume: h.hits }));
  }

  /** Stream fields of the matching logs with their number of distinct values. */
  async getDetectedLabels(expr: string, range: TimeRange): Promise<DetectedLabel[]> {
    await this.ensureSchema(range);
    const streams = await this.fieldHits('streams', {
      query: this.filtersOf(expr),
      limit: String(STREAM_LIMIT),
      ...this.timeParams(range),
    });
    const values = new Map<string, Set<string>>();
    streams.forEach((s) => {
      Object.entries(parseStreamLabels(s.value)).forEach(([k, v]) => {
        if (!values.has(k)) {
          values.set(k, new Set());
        }
        values.get(k)!.add(v);
      });
    });
    return [...values.entries()]
      .filter(([k]) => k !== this.mapper.level && !VL_INTERNAL_FIELDS.has(k))
      .map(([k, v]) => ({ label: this.mapper.toUI(k), cardinality: v.size }));
  }

  /** Non-stream fields of the matching logs; type and cardinality are estimated from the latest logs. */
  async getDetectedFields(expr: string, range: TimeRange): Promise<DetectedField[]> {
    await this.ensureSchema(range);
    const filters = this.filtersOf(expr);
    const [names, sample] = await Promise.all([
      this.fieldHits('field_names', { query: filters, ...this.timeParams(range) }),
      this.runVL(
        [
          {
            datasource: this.dsRef,
            direction: 'desc',
            expr: filters,
            maxLines: FIELD_SAMPLE_SIZE,
            queryType: 'instant',
            refId: 'detected_fields_sample',
          },
        ],
        range
      ).catch(() => [] as DataFrame[]),
    ]);
    const sampleValues = new Map<string, string[]>();
    sample.forEach((frame) => {
      const labels = frame.fields.find((f) => f.name === 'labels');
      labels?.values.forEach((v: unknown) => {
        const obj = parseJSONObject(v);
        Object.entries(obj ?? {}).forEach(([k, val]) => {
          if (!sampleValues.has(k)) {
            sampleValues.set(k, []);
          }
          sampleValues.get(k)!.push(typeof val === 'string' ? val : JSON.stringify(val));
        });
      });
    });
    return names
      .filter((n) => n.hits > 0 && !VL_INTERNAL_FIELDS.has(n.value))
      .filter((n) => n.value === this.mapper.level || !this.mapper.isStreamField(n.value))
      .map((n) => {
        const values = (sampleValues.get(n.value) ?? []).filter((v) => v !== '');
        return {
          label: this.mapper.toUI(n.value),
          cardinality: Math.max(1, new Set(values).size),
          parsers: null,
          type: inferType(values),
        };
      });
  }

  async getFieldValues(label: string, expr: string, range: TimeRange, limit?: number): Promise<string[]> {
    await this.ensureSchema(range);
    const field = this.mapper.toVL(label);
    const path = this.mapper.isStreamField(field) ? 'stream_field_values' : 'field_values';
    const hits = await this.fieldHits(path, {
      query: this.filtersOf(expr),
      field,
      limit: limit ? String(limit) : '1000',
      ...this.timeParams(range),
    });
    return hits
      .filter((h) => h.value !== '')
      .sort((a, b) => b.hits - a.hits)
      .map((h) => h.value);
  }

  /**
   * VictoriaLogs has no pattern API: messages are grouped with `collapse_nums prettify`, which replaces
   * numbers, UUIDs, IPs and timestamps with placeholders that `pattern_match_full()` understands.
   */
  async getPatterns(expr: string, range: TimeRange, step?: string): Promise<ShimPattern[]> {
    await this.ensureSchema(range);
    const filters = this.filtersOf(expr);
    const top = await this.runVL(
      [
        {
          datasource: this.dsRef,
          expr: `${filters} | collapse_nums prettify | stats by (_msg) count() hits | sort by (hits desc) | limit ${MAX_PATTERNS}`,
          maxLines: MAX_PATTERNS,
          queryType: 'instant',
          refId: 'patterns_top',
        },
      ],
      range
    );
    const patterns: Array<{ hits: number; pattern: string }> = [];
    top.forEach((frame) => {
      const line = frame.fields.find((f) => f.name === 'Line');
      const labels = frame.fields.find((f) => f.name === 'labels');
      line?.values.forEach((pattern: string, i: number) => {
        const l = labels?.values[i];
        const obj = parseJSONObject(l);
        patterns.push({ pattern, hits: Number(obj?.hits ?? 0) });
      });
    });
    if (!patterns.length) {
      return [];
    }

    const stepSeconds = step ?? stepFromInterval((range.to.valueOf() - range.from.valueOf()) / 100);
    // VictoriaLogs rejects queries over -search.maxQueryLen (16KiB by default)
    const batches: string[][] = [];
    let current: string[] = [];
    let currentLen = 0;
    patterns.forEach(({ pattern }) => {
      const len = quote(pattern).length + 1;
      if (len > PATTERN_QUERY_BUDGET) {
        return;
      }
      if (current.length && (currentLen + len > PATTERN_QUERY_BUDGET || current.length >= PATTERN_SERIES_BATCH)) {
        batches.push(current);
        current = [];
        currentLen = 0;
      }
      current.push(pattern);
      currentLen += len;
    });
    if (current.length) {
      batches.push(current);
    }
    const samples = new Map<string, Array<[number, number]>>();
    await Promise.all(
      batches.map(async (batch, i) => {
        const frames = await this.runVL(
          [
            {
              datasource: this.dsRef,
              expr: `${filters} | collapse_nums prettify | filter _msg:in(${batch.map(quote).join(',')}) | stats by (_msg) count()`,
              queryType: 'statsRange',
              refId: `patterns_${i}`,
              step: stepSeconds,
            },
          ],
          range
        ).catch(() => [] as DataFrame[]);
        frames.forEach((frame) => {
          const time = frame.fields.find((f) => f.type === FieldType.time);
          const value = frame.fields.find((f) => f.type === FieldType.number);
          const msg = value?.labels?._msg;
          if (!time || !value || msg === undefined) {
            return;
          }
          samples.set(
            msg,
            time.values.map((t: number, j: number) => [Math.floor(t / 1000), Number(value.values[j] ?? 0)])
          );
        });
      })
    );
    return patterns.map((p) => ({
      pattern: p.pattern,
      samples: samples.get(p.pattern) ?? [[Math.floor(range.to.valueOf() / 1000), p.hits]],
    }));
  }

  testDatasource() {
    return Promise.resolve({
      status: 'success',
      message: t('victorialogs.shim.datasource-working', 'Data source is working'),
      title: t('victorialogs.shim.success', 'Success'),
    });
  }
}

const shims = new Map<string, Promise<VictoriaLogsLokiShim | undefined>>();

/** Returns the Loki-compatible view of a VictoriaLogs datasource, cached per datasource uid. */
export function getVictoriaLogsShim(uid: string | null | undefined): Promise<VictoriaLogsLokiShim | undefined> {
  const key = uid ?? '';
  if (!shims.has(key)) {
    const p = getDataSourceInstanceSettings(uid ?? undefined).then((settings) => {
      if (!settings || settings.type !== VICTORIALOGS_DATASOURCE_TYPE) {
        shims.delete(key);
        return undefined;
      }
      const shim = new VictoriaLogsLokiShim(settings as DataSourceInstanceSettings<DataSourceJsonData>);
      // also reachable by its uid once interpolated
      shims.set(settings.uid, Promise.resolve(shim));
      return shim;
    });
    shims.set(key, p);
  }
  return shims.get(key)!;
}

export { quoteField, VICTORIALOGS_DATASOURCE_TYPE };
