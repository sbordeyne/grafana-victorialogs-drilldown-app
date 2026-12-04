import { Observable, Subscriber } from 'rxjs';

import {
  createDataFrame,
  DataQueryRequest,
  DataQueryResponse,
  Field,
  FieldType,
  LoadingState,
  TestDataSourceResponse,
} from '@grafana/data';
import { t } from '@grafana/i18n';
import { RuntimeDataSource, sceneUtils } from '@grafana/scenes';
import { DataQuery } from '@grafana/schema';

import { SceneDataQueryRequest, SceneDataQueryResourceRequest, VolumeRequestProps } from './datasourceTypes';
import { FIELDS_TO_REMOVE, LABELS_TO_REMOVE, sortLabelsByCardinality } from './filters';
import { logger } from './logger';
import { LokiQuery } from './lokiQuery';
import { sanitizeStreamSelector } from './query';
import { getDataSource } from './scenes';
import { SERVICE_NAME } from './variables';
import { getVictoriaLogsShim, VictoriaLogsLokiShim } from './victorialogs/LokiShim';

export const WRAPPED_LOKI_DS_UID = 'wrapped-loki-ds-uid';

type SampleTimeStamp = number;
type SampleCount = number;
type PatternSample = [SampleTimeStamp, SampleCount];

export interface LokiPattern {
  level?: string;
  pattern: string;
  samples: PatternSample[];
}

export interface LokiPatternProcessed {
  levels: string[];
  samples: PatternSample[];
}

export const DETECTED_FIELDS_NAME_FIELD = 'name';

export const DETECTED_FIELDS_CARDINALITY_NAME = 'cardinality';

export const DETECTED_FIELDS_PARSER_NAME = 'parser';

export const DETECTED_FIELDS_TYPE_NAME = 'type';
export const DETECTED_FIELDS_PATH_NAME = 'jsonPath';
export const MAX_PATTERNS_LIMIT = 500;

export class WrappedLokiDatasource extends RuntimeDataSource<DataQuery> {
  constructor(pluginId: string, uid: string) {
    super(pluginId, uid);
  }

  query(request: SceneDataQueryRequest): Promise<DataQueryResponse> | Observable<DataQueryResponse> {
    return new Observable<DataQueryResponse>((subscriber) => {
      if (!request.scopedVars?.__sceneObject) {
        throw new Error('Scene object not found in request');
      }

      getVictoriaLogsShim(getDataSource(request.scopedVars.__sceneObject.valueOf()))
        .then(async (ds) => {
          if (!ds) {
            throw new Error('Invalid datasource: a VictoriaLogs datasource is required');
          }

          const targetsSet = new Set();
          request.targets.forEach((target) => {
            targetsSet.add(target.resource ?? '');
          });

          if (targetsSet.size !== 1) {
            throw new Error('A request cannot contain queries to multiple endpoints');
          }

          await ds.ensureSchema(request.range);
          const requestType = request.targets[0].resource;

          switch (requestType) {
            case 'volume': {
              await this.getVolume(request, ds, subscriber);
              break;
            }
            case 'patterns': {
              await this.getPatterns(request, ds, subscriber);
              break;
            }
            case 'detected_labels': {
              await this.getDetectedLabels(request, ds, subscriber);
              break;
            }
            case 'detected_fields': {
              await this.getDetectedFields(request, ds, subscriber);
              break;
            }
            case 'labels': {
              await this.getLabels(request, ds, subscriber);
              break;
            }
            case 'config': {
              // VictoriaLogs has no equivalent of the Loki drilldown-limits endpoint
              subscriber.next({ data: [], state: LoadingState.Error });
              subscriber.complete();
              break;
            }
            default: {
              this.getData(request, ds, subscriber);
              break;
            }
          }
        })
        .catch((e) => {
          logger.error(e, { msg: 'VictoriaLogs query error' });
          subscriber.next({
            data: [],
            state: LoadingState.Error,
            errors: [{ message: e instanceof Error ? e.message : String(e) }],
          });
          subscriber.complete();
        });
    });
  }

  private getData(request: SceneDataQueryRequest, ds: VictoriaLogsLokiShim, subscriber: Subscriber<DataQueryResponse>) {
    const updatedRequest = {
      ...request,
      targets: ds.interpolateVariablesInQueries(request.targets, request.scopedVars).map((target) => ({
        ...target,
        expr: sanitizeStreamSelector(target.expr),
        resource: undefined,
      })),
    };

    ds.query(updatedRequest).subscribe(subscriber);
    return subscriber;
  }

  private interpolate(
    ds: VictoriaLogsLokiShim,
    targets: Array<LokiQuery & SceneDataQueryResourceRequest>,
    request: DataQueryRequest<LokiQuery & SceneDataQueryResourceRequest>
  ) {
    const targetsInterpolated = ds.interpolateVariablesInQueries(targets, request.scopedVars);
    if (!targetsInterpolated.length) {
      throw new Error('Datasource failed to interpolate query!');
    }
    const interpolatedTarget = targetsInterpolated[0];
    const expression = sanitizeStreamSelector(interpolatedTarget.expr);
    return { expression, interpolatedTarget };
  }

  private async getPatterns(
    request: DataQueryRequest<LokiQuery & SceneDataQueryResourceRequest>,
    ds: VictoriaLogsLokiShim,
    subscriber: Subscriber<DataQueryResponse>
  ) {
    const targets = request.targets.filter((target) => target.resource === 'patterns');
    if (targets.length !== 1) {
      throw new Error('Patterns query can only have a single target!');
    }
    const { expression, interpolatedTarget } = this.interpolate(ds, targets, request);
    subscriber.next({ data: [], state: LoadingState.Loading });

    try {
      const patterns = (await ds.getPatterns(expression, request.range, request.interval)).slice(0, MAX_PATTERNS_LIMIT);

      const frames = patterns.map((pattern) => {
        const timeValues: number[] = [];
        const countValues: number[] = [];
        let sum = 0;
        pattern.samples.forEach(([time, count]) => {
          timeValues.push(time * 1000);
          countValues.push(count);
          sum += count;
        });

        return createDataFrame({
          fields: [
            { config: {}, name: 'time', type: FieldType.time, values: timeValues },
            { config: {}, name: pattern.pattern, type: FieldType.number, values: countValues },
          ],
          meta: {
            custom: { sum, level: [] },
            preferredVisualisationType: 'graph',
          },
          name: pattern.pattern,
          refId: interpolatedTarget.refId,
        });
      });
      frames.sort((a, b) => (b.meta?.custom?.sum as number) - (a.meta?.custom?.sum as number));
      subscriber.next({ data: frames, state: LoadingState.Done });
    } catch (e) {
      logger.error(e, { msg: 'Patterns error' });
      subscriber.next({ data: [], state: LoadingState.Error });
    }

    return subscriber;
  }

  private async getDetectedLabels(
    request: DataQueryRequest<LokiQuery & SceneDataQueryResourceRequest>,
    ds: VictoriaLogsLokiShim,
    subscriber: Subscriber<DataQueryResponse>
  ) {
    const targets = request.targets.filter((target) => target.resource === 'detected_labels');
    if (targets.length !== 1) {
      throw new Error('Detected labels query can only have a single target!');
    }
    const { expression, interpolatedTarget } = this.interpolate(ds, targets, request);
    subscriber.next({ data: [], state: LoadingState.Loading });

    try {
      const labels = (await ds.getDetectedLabels(expression, request.range))
        .filter((label) => !LABELS_TO_REMOVE.includes(label.label))
        .sort((a, b) => sortLabelsByCardinality(a, b));

      const detectedLabelFields: Array<Partial<Field>> = labels.map((label) => ({
        name: label.label,
        values: [label.cardinality],
      }));

      const dataFrame = createDataFrame({
        fields: detectedLabelFields,
        refId: interpolatedTarget.refId,
      });

      subscriber.next({ data: [dataFrame], state: LoadingState.Done });
    } catch (e) {
      logger.error(e, { msg: 'Detected labels error' });
      subscriber.next({ data: [], state: LoadingState.Error });
    }

    return subscriber;
  }

  private async getDetectedFields(
    request: DataQueryRequest<LokiQuery & SceneDataQueryResourceRequest>,
    ds: VictoriaLogsLokiShim,
    subscriber: Subscriber<DataQueryResponse>
  ) {
    const targets = request.targets.filter((target) => target.resource === 'detected_fields');
    if (targets.length !== 1) {
      throw new Error('Detected fields query can only have a single target!');
    }
    subscriber.next({ data: [], state: LoadingState.Loading });
    const { expression, interpolatedTarget } = this.interpolate(ds, targets, request);

    try {
      const fields = await ds.getDetectedFields(expression, request.range);

      const nameField: Field = { config: {}, name: DETECTED_FIELDS_NAME_FIELD, type: FieldType.string, values: [] };
      const cardinalityField: Field = {
        config: {},
        name: DETECTED_FIELDS_CARDINALITY_NAME,
        type: FieldType.number,
        values: [],
      };
      const parserField: Field = { config: {}, name: DETECTED_FIELDS_PARSER_NAME, type: FieldType.string, values: [] };
      const typeField: Field = { config: {}, name: DETECTED_FIELDS_TYPE_NAME, type: FieldType.string, values: [] };
      const pathField: Field = { config: {}, name: DETECTED_FIELDS_PATH_NAME, type: FieldType.string, values: [] };

      fields.forEach((field) => {
        if (!FIELDS_TO_REMOVE.includes(field.label)) {
          nameField.values.push(field.label);
          cardinalityField.values.push(field.cardinality);
          // VictoriaLogs stores fields already parsed, which matches Loki structured metadata
          parserField.values.push('structuredMetadata');
          typeField.values.push(field.type);
          pathField.values.push(field.jsonPath);
        }
      });

      const dataFrame = createDataFrame({
        fields: [nameField, cardinalityField, parserField, typeField, pathField],
        refId: interpolatedTarget.refId,
      });

      subscriber.next({ data: [dataFrame], state: LoadingState.Done });
    } catch (e) {
      logger.error(e, { msg: 'Detected fields error' });
      subscriber.next({ data: [], state: LoadingState.Error });
    }

    return subscriber;
  }

  private async getVolume(
    request: DataQueryRequest<LokiQuery & SceneDataQueryResourceRequest & VolumeRequestProps>,
    ds: VictoriaLogsLokiShim,
    subscriber: Subscriber<DataQueryResponse>
  ) {
    if (request.targets.length !== 1) {
      throw new Error('Volume query can only have a single target!');
    }

    const target = request.targets[0];
    const primaryLabel = target.primaryLabel;
    if (!primaryLabel) {
      throw new Error('Primary label is required for volume queries!');
    }

    const targetsInterpolated = ds.interpolateVariablesInQueries([target], request.scopedVars);
    const expression = sanitizeStreamSelector(targetsInterpolated[0].expr.replace('.*.*', '.+'));

    subscriber.next({ data: [], state: LoadingState.Loading });

    try {
      const volume = await ds.getVolume(expression, primaryLabel, request.range);
      const df = createDataFrame({
        fields: [
          { name: SERVICE_NAME, values: volume.map((v) => v.name) },
          { name: 'volume', values: volume.map((v) => v.volume) },
        ],
      });
      subscriber.next({ data: [df] });
    } catch (e) {
      logger.error(e);
      subscriber.next({ data: [], state: LoadingState.Error });
    }

    subscriber.complete();
    return subscriber;
  }

  private async getLabels(
    request: DataQueryRequest<LokiQuery & SceneDataQueryResourceRequest>,
    ds: VictoriaLogsLokiShim,
    subscriber: Subscriber<DataQueryResponse>
  ) {
    if (request.targets.length !== 1) {
      throw new Error('Labels query can only have a single target!');
    }

    try {
      const labels = await ds.getLabels(request.range);
      const df = createDataFrame({
        fields: [{ name: 'labels', values: labels }],
      });
      subscriber.next({ data: [df], state: LoadingState.Done });
    } catch (e) {
      subscriber.next({ data: [], state: LoadingState.Error });
    }

    subscriber.complete();
    return subscriber;
  }

  testDatasource(): Promise<TestDataSourceResponse> {
    return Promise.resolve({
      message: t('services.wrapped-loki-datasource.message.data-source-is-working', 'Data source is working'),
      status: 'success',
      title: t('services.wrapped-loki-datasource.title.success', 'Success'),
    });
  }
}

/**
 * Combine multiple Loki pattern samples into one.
 * Note: Pattern samples might not be square (i.e. each dataframe might not have the same time values) like we'd expect from a dataframe processed by a datasource backend
 */
export function mergeLokiSamples(s1: PatternSample[], s2: PatternSample[]) {
  const lokiSamplesMap = new Map<number, number>();
  s1.forEach((value) => {
    lokiSamplesMap.set(value[0], value[1]);
  });
  s2.forEach((value) => {
    if (lokiSamplesMap.has(value[0])) {
      const existingValue = lokiSamplesMap.get(value[0]);
      lokiSamplesMap.set(value[0], value[1] + (existingValue ?? 0));
    } else {
      lokiSamplesMap.set(value[0], value[1]);
    }
  });
  const samples = Array.from(lokiSamplesMap);
  samples.sort((a, b) => a[0] - b[0]);
  return samples;
}

let initialized = false;
function init() {
  if (initialized) {
    return;
  }
  initialized = true;
  sceneUtils.registerRuntimeDataSource({
    dataSource: new WrappedLokiDatasource('wrapped-loki-ds', WRAPPED_LOKI_DS_UID),
  });
}

export default init;
