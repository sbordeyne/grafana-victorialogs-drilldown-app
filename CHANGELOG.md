# Changelog

## 1.0.0

- Port of Grafana Logs Drilldown to VictoriaLogs: LogQL is translated to LogsQL and Loki APIs are emulated over the VictoriaLogs datasource.
- Landing page, Logs, Labels, Fields and Patterns tabs, with level, field, line and pattern filters.
- Patterns computed with `collapse_nums prettify` and matched with `pattern_match_full()`.
- Can be shown as Drilldown > Logs with `navigation.app_standalone_pages` (see README).
