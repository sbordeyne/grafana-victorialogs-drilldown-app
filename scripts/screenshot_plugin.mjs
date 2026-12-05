// Takes plugin catalog screenshots from a local Grafana seeded by scripts/seed_demo_logs.py.
// Usage: node scripts/screenshot_plugin.mjs [http://localhost:3000]
import { chromium } from '@playwright/test';

const base = process.argv[2] ?? 'http://localhost:3000';
const app = `${base}/a/sbordeyne-victorialogsdrilldown-app`;
const range = 'from=now-6h&to=now&var-ds=victorialogs';
const svc = `${range}&var-filters=${encodeURIComponent('service_name|=|api-gateway')}`;
const out = 'src/img/screenshots';

const pages = [
  ['landing', `${app}/explore?${range}`],
  ['logs', `${app}/explore/service/api-gateway/logs?${svc}`],
  ['fields', `${app}/explore/service/api-gateway/fields?${svc}`],
  ['patterns', `${app}/explore/service/api-gateway/patterns?${svc}`],
];

const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, colorScheme: 'dark' });
// The welcome banner stays closed once dismissed
await page.goto(pages[0][1], { waitUntil: 'networkidle' });
await page.getByRole('button', { name: 'Close alert' }).click();
for (const [name, url] of pages) {
  await page.goto(url, { waitUntil: 'networkidle' });
  // Panels keep rendering after the network settles
  await page.waitForTimeout(4000);
  await page.screenshot({ path: `${out}/${name}.png` });
  console.log(`${name}: ${page.url()}`);
}
await browser.close();
