// Renders brand/social-card/devpost-thumbnail.html to docs/hackathon/devpost/thumbnail.png
// (3:2: a 1200 x 800 layout at 1.5x, so 1800 x 1200 px). Devpost asks for JPG, PNG or GIF, 5 MB max, 3:2.
// Usage (Node 24, from the repo root): node scripts/site/render-devpost-thumbnail.mjs
// Uses the playwright-core that the video workspace already installs, driving the system Chrome.
import { chromium } from '../../video/node_modules/playwright-core/index.mjs';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(`${root}docs/hackathon/devpost`, { recursive: true });
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1.5 });
await page.goto(`file://${root}brand/social-card/devpost-thumbnail.html`, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: `${root}docs/hackathon/devpost/thumbnail.png` });
await browser.close();
console.log('docs/hackathon/devpost/thumbnail.png');
