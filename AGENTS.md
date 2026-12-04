# Agent guidelines

Port of Grafana Logs Drilldown to VictoriaLogs. Read `README.md` first.

- The UI still builds LogQL. Do not rewrite it to LogsQL: translate in `src/services/victorialogs/logqlToLogsql.ts`.
- Every datasource call goes through `getVictoriaLogsShim()` (`src/services/victorialogs/LokiShim.ts`), never `getDataSourceInstance()`.
- New LogQL shapes produced by the UI need a parser case in `logqlParser.ts` and a test in `logqlToLogsql.test.ts`.
- Check LogsQL syntax against a real VictoriaLogs (`curl localhost:9428/select/logsql/query`) before relying on it.
- VictoriaLogs zeroes `hits` when a `limit` truncates field values, and rejects queries over 16KiB.
- Never modify `.config/`: it is managed by `@grafana/create-plugin`.
- Wrap user-facing strings with `t()` / `<Trans>` and run `pnpm run i18n-extract`.

Checks before committing: `pnpm run typecheck && pnpm run lint && pnpm test`.
