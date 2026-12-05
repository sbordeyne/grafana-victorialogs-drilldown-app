# VictoriaLogs Drilldown

A Grafana app plugin to browse logs stored in [VictoriaLogs](https://docs.victoriametrics.com/victorialogs/) without writing queries: log volume per service, labels, fields and patterns.

It is a port of [Grafana Logs Drilldown](https://github.com/grafana/logs-drilldown) (AGPL-3.0). The UI is kept as is; the Loki calls are replaced by VictoriaLogs calls.

## Requirements

- Grafana 13.2 or later
- The [VictoriaLogs datasource plugin](https://grafana.com/grafana/plugins/victoriametrics-logs-datasource/) (`victoriametrics-logs-datasource`), with at least one datasource configured

## Install

Download the zip from the [latest release](https://github.com/sbordeyne/grafana-victorialogs-drilldown-app/releases/latest) and extract it into the Grafana plugins directory. The release notes say whether the plugin is signed. If it is not, or if your Grafana URL is not in its private signature, allow it in `grafana.ini`:

```ini
[plugins]
allow_loading_unsigned_plugins = sbordeyne-victorialogsdrilldown-app
```

With the Helm chart, the plugin can be installed from the release URL:

```yaml
plugins:
  - https://github.com/sbordeyne/grafana-victorialogs-drilldown-app/releases/download/v1.0.0/sbordeyne-victorialogsdrilldown-app-1.0.0.zip;sbordeyne-victorialogsdrilldown-app
```

Each change adds a changeset: `pnpm changeset`. To release a new version: run `pnpm changeset version` (bumps `package.json` and writes `CHANGELOG.md`), commit, then push a `vX.Y.Z` tag.

### Signing

The release workflow signs the plugin when the `GRAFANA_ACCESS_POLICY_TOKEN` repository secret is set. Create the token on grafana.com, in the org whose slug is the plugin id prefix (`sbordeyne`), with the `plugins:write` scope.

- Private signature: set the `GRAFANA_ROOT_URLS` repository variable to the comma-separated URLs of your Grafana instances (for example `https://grafana.example.com/`). Grafana only accepts the signature at these URLs.
- Community signature: leave `GRAFANA_ROOT_URLS` empty. This only works once the plugin is approved in the Grafana plugin catalog.

Without the token, the plugin is released unsigned.

## Show it as Drilldown > Logs

Grafana only places its own apps in the Drilldown menu. Other apps can be moved there with `grafana.ini`. This shows the app as **Drilldown > Logs** and turns off Grafana Logs Drilldown, which needs Loki:

```ini
[navigation.app_standalone_pages]
/a/sbordeyne-victorialogsdrilldown-app = drilldown 2

[plugins]
disable_plugins = grafana-lokiexplore-app
```

The key must be the app root, not `/explore`: Grafana mounts a standalone page at its own path, and the app routes would not match. The menu label comes from the page name in `plugin.json` (`Logs`). Keep `disable_plugins` out if you also use Loki: both apps then show under Drilldown.

With the Helm chart, put these under `grafana.ini` in the values. Settings with an app id as key cannot be set with `GF_*` environment variables.

## How it works

The UI still builds LogQL internally. A shim exposes each VictoriaLogs datasource with the Loki API the UI expects, and translates at the boundary.

```mermaid
flowchart LR
    UI[Drilldown UI<br/>scenes] -->|LogQL + Loki resource calls| W[Wrapped runtime datasource]
    W --> S[LokiShim]
    S -->|LogQL → LogsQL| T[logqlToLogsql]
    S -->|/api/ds/query<br/>instant, stats, statsRange| VL[(VictoriaLogs datasource plugin)]
    S -->|resources: field_names, field_values,<br/>stream_field_*, streams| VL
    VL --> V[(VictoriaLogs)]
```

| Loki feature | VictoriaLogs equivalent |
| --- | --- |
| `{a="b"}` stream selector | `{a="b"}` stream filter (non-stream fields become field filters) |
| `\|= "x"`, `!= "x"`, `\|~`, `!~` | `*"x"*`, `-*"x"*`, `~"re"`, `-~"re"` |
| `\| field="v"`, `>`, `=~` | `field:="v"`, `field:>N`, `field:~"^(?:re)$"` |
| `\| json`, `\| logfmt`, `\| drop __error__` | nothing: VictoriaLogs stores fields already parsed |
| `sum by (x) (count_over_time(... [$__auto]))` | `... \| stats by (x) count()` on `stats_query_range` |
| `avg_over_time(... \| unwrap f)` | `... \| stats avg(f)` |
| `index/volume` | `stream_field_values` |
| `detected_labels` | `streams` (cardinality computed from the stream list) |
| `detected_fields` | `field_names` + a sample of the latest 1000 logs for type and cardinality |
| `patterns` | `collapse_nums prettify` + `pattern_match_full()` |

### Field names

Loki label names only allow `[a-zA-Z0-9_]`. VictoriaLogs field names are shown the way Loki would show them: `info.metadata.error_id` becomes `info_metadata_error_id`, and is translated back in queries.

Two fields get an alias:

- `service_name`: the first stream field found among `service_name`, `service.name`, `app`, `application`, `job`, `container`.
- `detected_level`: the first field found among `level`, `detected_level`, `severity`, `log.level`, `severity_text`, `lvl`.

Both can be set in the app configuration page.

## Limitations

- Patterns are computed at query time, which can be slow on large time ranges. They can be disabled in the app configuration.
- Field types and cardinalities are estimated from the latest 1000 logs.
- Loki aggregated metrics, query sharding and the `drilldown-limits` endpoint have no equivalent and are disabled.
- Saved searches and the "Open in Logs Drilldown" links of the Loki app are not ported.

## Development

```bash
pnpm install
pnpm run build        # or: pnpm run dev
pnpm test
```

Run a local Grafana with the plugin and a VictoriaLogs datasource pointing at `localhost:9428`:

```bash
# forward a VictoriaLogs instance, for example from Kubernetes
kubectl -n victorialogs port-forward svc/<victorialogs-service> 9428:9428

pnpm run server       # Grafana on http://localhost:3000
```

Set `VICTORIALOGS_URL` to use another VictoriaLogs URL. Code specific to VictoriaLogs lives in `src/services/victorialogs/`.

To refresh the plugin catalog screenshots, seed a local VictoriaLogs with synthetic logs, then capture them from the running Grafana (needs Google Chrome):

```bash
docker run -d -p 9428:9428 victoriametrics/victoria-logs
python3 scripts/seed_demo_logs.py   # http://localhost:9428 by default
pnpm run server
node scripts/screenshot_plugin.mjs  # http://localhost:3000 by default, writes src/img/screenshots/
```

## License

AGPL-3.0, like the upstream project.
