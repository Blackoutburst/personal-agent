import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { VERIFY_HOME } from '../ops/verify/verify.mjs';

// Measured in a real browser with the page's own markup and stylesheet: which tabs fit is a matter of font and layout.
const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const installed = existsSync(join(VERIFY_HOME, 'node_modules/playwright-core'));

test('#125: every tab is in view from 360 to 760 px, with Group and Studio and a count on Group', { skip: !installed && 'run: node ops/verify/verify.mjs setup' }, async t => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(VERIFY_HOME, 'pw');
  const { chromium } = createRequire(join(VERIFY_HOME, 'package.json'))('playwright-core');
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(read('index.html').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<link[^>]*>/g, ''));
  await page.addStyleTag({ content: read('companion.css') });
  const widths = [...new Set([375, 390, 412, 430, ...Array.from({ length: 81 }, (_, i) => 360 + i * 5), 431, 640, 641])].sort((a, b) => a - b);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 740 });
    const problems = await page.evaluate(() => {
      const $ = id => document.getElementById(id), found = [];
      $('nav').hidden = false; $('top-name').textContent = 'A companion with a long name'; $('top-mood').textContent = 'Feeling cozy today';
      for (const [group, studio, badge] of [[1, 1, ''], [1, 1, '3'], [1, 1, '99+'], [1, 0, '99+'], [0, 1, ''], [0, 0, '']]) {
        $('nav-group').hidden = !group; $('nav-studio').hidden = !studio; $('nav-group-badge').hidden = !badge; $('nav-group-badge').textContent = badge;
        const bar = $('nav').getBoundingClientRect(), who = $('home-link').getBoundingClientRect(), state = `group ${group} studio ${studio} badge "${badge}"`;
        let last = who.right;
        if (who.right > bar.left + .5 || $('nav').scrollWidth > $('nav').clientWidth) found.push(`${state}: the bar does not fit`);
        for (const link of document.querySelectorAll('#nav a:not([hidden])')) {
          const box = link.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          if (box.left < last - .5 || box.right > bar.right + .5 || box.right > innerWidth) found.push(`${state}: ${link.textContent} is cut off`);
          if (box.width < 24 || box.height < 28 || box.height > 45 || !link.contains(hit)) found.push(`${state}: ${link.textContent} cannot be tapped`);
          last = box.right;
        }
      }
      return found;
    });
    assert.deepEqual(problems, [], `${width} px`);
  }
});
