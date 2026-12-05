# Changelog

## 1.0.2

### Patch Changes

- de15541: Import `Navigate` from `react-router` (provided by Grafana) and drop `react-router-dom`, so the lockfile can resolve react-router to a patched v7 (GHSA-x8j4-g9rr-8j87).

## 1.0.1

### Patch Changes

- 45a267d: Add screenshots for the Grafana plugin catalog.
- 5dd5eb1: Update cross-spawn, dompurify, engine.io, glob, minimatch, tar, terser and ws to patched versions.
- cef16a9: Read URL parameters through `locationService` instead of `window.location`.
- 90c780e: Stop logging to the browser console: remove debug output and the info log fallback when Faro is not set up.
- 6b96ab4: Fix the type errors hidden behind `@ts-ignore` and `@ts-expect-error`.
- bb9a010: Open external links with `noopener,noreferrer` to prevent tab nabbing.

## 1.0.0

- Port of Grafana Logs Drilldown to VictoriaLogs: LogQL is translated to LogsQL and Loki APIs are emulated over the VictoriaLogs datasource.
- Landing page, Logs, Labels, Fields and Patterns tabs, with level, field, line and pattern filters.
- Patterns computed with `collapse_nums prettify` and matched with `pattern_match_full()`.
- Can be shown as Drilldown > Logs with `navigation.app_standalone_pages` (see README).
