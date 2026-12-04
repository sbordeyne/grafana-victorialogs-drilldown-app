import { defineConfig } from 'i18next-cli';

export default defineConfig({
  locales: ['en-US'],
  extract: {
    input: ['src/**/*.{ts,tsx}'],
    output: 'src/locales/{{language}}/{{namespace}}.json',
    defaultNS: 'sbordeyne-victorialogsdrilldown-app',
    keySeparator: '.',
    nsSeparator: false,
    contextSeparator: '_',
    pluralSeparator: '_',
    defaultValue: '',
    sort: true,
    indentation: 2,
    functions: ['t', '*.t'],
    transComponents: ['Trans'],
    warnOnConflicts: 'error',
  },
});
