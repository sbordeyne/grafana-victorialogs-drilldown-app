import { FieldNameMapper } from './fieldNames';
import { logqlToLogsql, logqlToLogsqlFilters } from './logqlToLogsql';

function mapper() {
  const m = new FieldNameMapper();
  m.register(
    ['app', 'level', 'namespace', 'info.metadata.error_id', 'totalDuration', 'path'],
    ['app', 'level', 'namespace']
  );
  return m;
}

describe('logqlToLogsql', () => {
  it.each([
    ['{}', '*'],
    ['{service_name="api"}', '{app="api"}'],
    ['{service_name=~"api|web", namespace!="x"}', '{app=~"api|web",namespace!="x"}'],
    ['{service_name="api", path="/x"}', '{app="api"} path:="/x"'],
    ['{service_name="api"} |= "err" != "debug"', '{app="api"} *"err"* -*"debug"*'],
    ['{service_name="api"} |~ "(?i)err" !~ "x.+"', '{app="api"} ~"(?i)err" -~"x.+"'],
    ['{service_name="api"} |= "a" or "b"', '{app="api"} (*"a"* or *"b"*)'],
    [
      '{service_name="api"} | detected_level="error" | json | logfmt | drop __error__, __error_details__',
      '{app="api"} level:="error"',
    ],
    [
      '{service_name="api"} | json a="b", c="d" | logfmt | drop __error__, __error_details__ | totalDuration > 100ms',
      '{app="api"} totalDuration:>100ms',
    ],
    ['{service_name="api"} | info_metadata_error_id!=""', '{app="api"} -info.metadata.error_id:=""'],
    ['{service_name="api"} | path=~"/api.*"', '{app="api"} path:~"^(?:/api.*)$"'],
    ['{service_name="api"} | (path="/a" or path="/b")', '{app="api"} (path:="/a" or path:="/b")'],
    ['{service_name="api"} | path="/a" or path="/b"', '{app="api"} (path:="/a" or path:="/b")'],
    ['{service_name="api"} | path="/a", totalDuration>=10', '{app="api"} path:="/a" totalDuration:>=10'],
    ['{service_name="api"} |> "GET <N> <_>"', '{app="api"} pattern_match_full("GET <N> <_>")'],
    ['{service_name="api"} !> `GET "x"`', '{app="api"} -pattern_match_full("GET \\"x\\"")'],
    ['{service_name="api"} | __error__=""', '{app="api"}'],
    ['{service_name="api"} | line_format "{{.path}}"', '{app="api"} | format "<path>" as _msg'],
  ])('logs %s', (input, expected) => {
    const out = logqlToLogsql(input, mapper());
    expect(out.kind).toBe('logs');
    expect(out.expr).toBe(expected);
  });

  it.each([
    [
      'sum(count_over_time({service_name="api"} | json | logfmt | drop __error__, __error_details__ [$__auto])) by (detected_level)',
      '{app="api"} | stats by (level) count()',
      ['detected_level'],
      false,
    ],
    [
      'sum by (path) (count_over_time({service_name="api"} | path!="" [$__auto]))',
      '{app="api"} -path:="" | stats by (path) count()',
      ['path'],
      false,
    ],
    [
      'avg_over_time({service_name="api"} | unwrap totalDuration | __error__="" [$__auto]) by ()',
      '{app="api"} | stats avg(totalDuration)',
      [],
      false,
    ],
    [
      'avg_over_time({service_name="api"} | unwrap duration(totalDuration) | __error__="" [$__auto]) by ()',
      '{app="api"} | stats avg(totalDuration)',
      [],
      false,
    ],
    [
      'sum by (path) (count_over_time({service_name="api"} | keep path [$__range]))',
      '{app="api"} | stats by (path) count()',
      ['path'],
      true,
    ],
    ['sum(count_over_time({service_name="api"}[$__auto]))', '{app="api"} | stats count()', [], false],
  ])('metric %s', (input, expected, groupBy, instant) => {
    const out = logqlToLogsql(input, mapper());
    expect(out.kind).toBe('metric');
    expect(out.expr).toBe(expected);
    expect(out.groupBy).toEqual(groupBy);
    expect(out.instant).toBe(instant);
  });

  it('extracts filters only', () => {
    expect(logqlToLogsqlFilters('{service_name="api"} | path="/a" | line_format "{{.path}}"', mapper())).toBe(
      '{app="api"} path:="/a"'
    );
    expect(logqlToLogsqlFilters('{}', mapper())).toBe('*');
  });

  it('maps names both ways', () => {
    const m = mapper();
    expect(m.toUI('info.metadata.error_id')).toBe('info_metadata_error_id');
    expect(m.toUI('level')).toBe('detected_level');
    expect(m.toUI('app')).toBe('service_name');
    expect(m.toVL('service_name')).toBe('app');
  });
});
