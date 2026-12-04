import React from 'react';

import { locationUtil } from '@grafana/data';
import { t, Trans } from '@grafana/i18n';
import { EmptyState } from '@grafana/ui';

import { useSharedStyles } from 'styles/shared-styles';

export const NoLokiSplash = () => {
  const sharedStyles = useSharedStyles();

  return (
    <div className={sharedStyles.emptyStateWrap}>
      <EmptyState
        variant="not-found"
        message={t('victorialogs.no-datasource.title', 'Welcome to VictoriaLogs Drilldown')}
      >
        <p>
          <Trans i18nKey="victorialogs.no-datasource.body">
            We noticed there is no VictoriaLogs datasource configured.
            <br />
            Install the VictoriaLogs datasource plugin and add a{' '}
            <a className="external-link" href={locationUtil.assureBaseUrl('/connections/datasources/new')}>
              VictoriaLogs datasource
            </a>{' '}
            to view logs.
          </Trans>
        </p>
      </EmptyState>
    </div>
  );
};
