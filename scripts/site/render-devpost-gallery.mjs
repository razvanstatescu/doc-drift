// Renders the designed Devpost gallery images (docs/hackathon/devpost/gallery-src/*.html) to
// docs/hackathon/devpost/gallery/<name>.png at 3:2 (a 1440 x 960 layout at 2x = 2880 x 1920 px).
// The product screenshots in that folder are real captures, not rendered here.
// Usage (Node 24, from the repo root): node scripts/site/render-devpost-gallery.mjs
import { chromium } from '../../video/node_modules/playwright-core/index.mjs';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const src = `${root}docs/hackathon/devpost/gallery-src`;
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2 });
for (const file of readdirSync(src).filter((f) => f.endsWith('.html'))) {
  await page.goto(`file://${src}/${file}`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  const out = `${root}docs/hackathon/devpost/gallery/${file.replace(/\.html$/, '.png')}`;
  await page.screenshot({ path: out });
  console.log(out.slice(root.length));
}
await browser.close();
