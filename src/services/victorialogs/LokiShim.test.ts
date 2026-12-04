import { of } from 'rxjs';

import { DataQueryRequest, DataSourceInstanceSettings, dateTime, FieldType, toDataFrame } from '@grafana/data';
import { DataSourceWithBackend } from '@grafana/runtime';

import { parseStreamLabels, VictoriaLogsLokiShim } from './LokiShim';
import { LokiQuery } from 'services/lokiQuery';

const settings = {
  id: 1,
  uid: 'vl',
  type: 'victoriametrics-logs-datasource',
  name: 'VictoriaLogs',
  jsonData: {},
  meta: {},
  access: 'proxy',
  readOnly: false,
} as unknown as DataSourceInstanceSettings;

const range = { from: dateTime(0), to: dateTime(60000), raw: { from: 'now-1m', to: 'now' } };

function makeShim() {
  const shim = new VictoriaLogsLokiShim(settings);
  const post = jest.spyOn(shim, 'postResource').mockImplementation(async (path: string, body?: unknown) => {
    const b = body as Record<string, string>;
    switch (path) {
      case 'select/logsql/field_names':
        return {
          values: [
            { value: 'app', hits: 10 },
            { value: 'level', hits: 10 },
            { value: 'http.status', hits: 4 },
          ],
        };
      case 'select/logsql/stream_field_names':
        return {
          values: [
            { value: 'app', hits: 10 },
            { value: 'level', hits: 10 },
            { value: 'env', hits: 10 },
          ],
        };
      case 'select/logsql/stream_field_values':
        return {
          values: [
            { value: 'b', hits: 2 },
            { value: 'a', hits: 8 },
            { value: '', hits: 1 },
          ],
          field: b.field,
        };
      case 'select/logsql/streams':
        return {
          values: [
            { value: '{app="a",env="prod",level="info"}', hits: 1 },
            { value: '{app="b",env="prod",level="error"}', hits: 1 },
          ],
        };
    }
    return {};
  });
  return { shim, post };
}

describe('VictoriaLogsLokiShim', () => {
  afterEach(() => jest.restoreAllMocks());

  it('parses stream labels', () => {
    expect(parseStreamLabels('{app="a",msg="say \\"hi\\""}')).toEqual({ app: 'a', msg: 'say "hi"' });
  });

  it('answers volume from stream field values with the service alias', async () => {
    const { shim, post } = makeShim();
    const volume = await shim.getVolume('{service_name=~".+"}', 'service_name', range);
    expect(volume).toEqual([
      { name: 'a', volume: 8 },
      { name: 'b', volume: 2 },
    ]);
    expect(post).toHaveBeenCalledWith(
      'select/logsql/stream_field_values',
      expect.objectContaining({ field: 'app', query: '{app=~".+"}' }),
      expect.anything()
    );
  });

  it('computes detected label cardinality from streams, without the level field', async () => {
    const { shim } = makeShim();
    const labels = await shim.getDetectedLabels('{service_name="a"}', range);
    expect(labels).toEqual([
      { label: 'service_name', cardinality: 2 },
      { label: 'env', cardinality: 1 },
    ]);
  });

  it('emulates the Loki labels resource', async () => {
    const { shim } = makeShim();
    const res = await shim.getResource('labels', {});
    expect(res).toEqual({ status: 'success', data: ['service_name', 'env'] });
  });

  it('converts VictoriaLogs log frames to Loki-like frames', async () => {
    const { shim } = makeShim();
    const frame = toDataFrame({
      refId: 'A',
      fields: [
        { name: 'Time', type: FieldType.time, values: [1000, 2000] },
        { name: 'Line', type: FieldType.string, values: ['first', 'second'] },
        { name: 'id', type: FieldType.string, values: ['1', '2'] },
        {
          name: 'labels',
          type: FieldType.other,
          values: [{ 'http.status': '200', level: 'info' }, { level: 'error' }],
        },
        {
          name: 'streams',
          type: FieldType.other,
          values: [
            { app: 'a', level: 'info' },
            { app: 'a', level: 'error' },
          ],
        },
      ],
    });
    jest.spyOn(DataSourceWithBackend.prototype, 'query').mockReturnValue(of({ data: [frame] }));
    const request = {
      range,
      intervalMs: 1000,
      targets: [{ refId: 'A', expr: '{service_name="a"}' }],
    } as unknown as DataQueryRequest<LokiQuery>;
    const response = await new Promise<{ data: unknown[] }>((resolve) => shim.query(request).subscribe(resolve));
    const out = toDataFrame(response.data[0]);
    expect(out.fields.map((f) => f.name)).toEqual(['labels', 'Time', 'Line', 'tsNs', 'labelTypes', 'id']);
    // sorted newest first, as Loki's backward direction
    expect(out.fields[2].values).toEqual(['second', 'first']);
    expect(out.fields[0].values[1]).toEqual({ service_name: 'a', detected_level: 'info', http_status: '200' });
    expect(out.fields[4].values[1]).toEqual({ service_name: 'I', detected_level: 'S', http_status: 'S' });
  });

  it('renames metric labels and drops the VictoriaLogs series name', async () => {
    const { shim } = makeShim();
    const frame = toDataFrame({
      refId: 'A',
      fields: [
        { name: 'Time', type: FieldType.time, values: [1000] },
        {
          name: 'Value',
          type: FieldType.number,
          values: [3],
          labels: { __name__: 'count(*)', level: 'error' },
          config: { displayNameFromDS: 'count(*){level="error"}' },
        },
      ],
    });
    const spy = jest.spyOn(DataSourceWithBackend.prototype, 'query').mockReturnValue(of({ data: [frame] }));
    const request = {
      range,
      intervalMs: 30000,
      targets: [
        {
          refId: 'A',
          expr: 'sum(count_over_time({service_name="a"}[$__auto])) by (detected_level)',
          legendFormat: '{{detected_level}}',
        },
      ],
    } as unknown as DataQueryRequest<LokiQuery>;
    const response = await new Promise<{ data: unknown[] }>((resolve) => shim.query(request).subscribe(resolve));
    const value = toDataFrame(response.data[0]).fields[1];
    expect(value.labels).toEqual({ detected_level: 'error' });
    expect(value.config.displayNameFromDS).toBe('error');
    const sent = spy.mock.calls[spy.mock.calls.length - 1][0].targets[0] as unknown as Record<string, unknown>;
    expect(sent).toMatchObject({
      expr: '{app="a"} | stats by (level) count()',
      queryType: 'statsRange',
      step: '30s',
    });
  });
});
