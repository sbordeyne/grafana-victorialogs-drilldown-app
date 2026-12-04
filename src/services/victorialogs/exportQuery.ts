import { FieldNameMapper } from './fieldNames';
import { logqlToLogsql } from './logqlToLogsql';

// Shims register their mapper so sync code (links, dashboard payloads) can translate without awaiting.
const mappers = new Map<string, FieldNameMapper>();

export function registerFieldMapper(uid: string, mapper: FieldNameMapper) {
  mappers.set(uid, mapper);
}

export interface VictoriaLogsTarget {
  editorMode: 'code';
  expr: string;
  legendFormat?: string;
  queryType: 'instant' | 'stats' | 'statsRange';
}

/** Converts a LogQL query built by the app into a VictoriaLogs datasource query, for Explore, dashboards and alerts. */
export function toVictoriaLogsTarget(logql: string, dsUid: string, legendFormat?: string): VictoriaLogsTarget {
  const mapper = mappers.get(dsUid) ?? new FieldNameMapper();
  try {
    const tr = logqlToLogsql(logql, mapper);
    return {
      editorMode: 'code',
      expr: tr.expr,
      legendFormat: legendFormat?.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, name) => `{{${mapper.toVL(name)}}}`),
      queryType: tr.kind === 'logs' ? 'instant' : tr.instant ? 'stats' : 'statsRange',
    };
  } catch {
    return { editorMode: 'code', expr: logql, legendFormat, queryType: 'instant' };
  }
}
