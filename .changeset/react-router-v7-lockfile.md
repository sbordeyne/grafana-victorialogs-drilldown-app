---
'sbordeyne-victorialogsdrilldown-app': patch
---

Import `Navigate` from `react-router` (provided by Grafana) and drop `react-router-dom`, so the lockfile can resolve react-router to a patched v7 (GHSA-x8j4-g9rr-8j87).
