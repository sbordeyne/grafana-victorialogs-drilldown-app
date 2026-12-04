import React from 'react';

import { css } from '@emotion/css';

import { GrafanaTheme2 } from '@grafana/data';
import { t, Trans } from '@grafana/i18n';
import { Alert, useStyles2 } from '@grafana/ui';

export function InterceptBanner(props: { onRemove: () => void }) {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.bannerContainer}>
      <Alert
        className={styles.alert}
        severity={'info'}
        title={t('victorialogs.intercept-banner.title', 'Welcome to VictoriaLogs Drilldown!')}
        onRemove={props.onRemove}
      >
        <div>
          <Trans i18nKey="victorialogs.intercept-banner.body">
            A port of Grafana Logs Drilldown to VictoriaLogs. Report issues or contribute on{' '}
            <a
              className="external-link"
              target="_blank"
              href="https://github.com/sbordeyne/grafana-victorialogs-drilldown-app"
              rel="noreferrer"
            >
              GitHub
            </a>
            .
          </Trans>
        </div>
      </Alert>
    </div>
  );
}

function getStyles(theme: GrafanaTheme2) {
  return {
    alert: css({
      flex: 'none',
    }),
    bannerContainer: css({
      padding: theme.spacing(2, 2, 0, 2),
    }),
  };
}
