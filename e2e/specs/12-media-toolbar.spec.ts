import { test, expect } from '@playwright/test';
import { openHarness, insertCardViaSlash, TEST_IMAGE } from './helpers';

test.describe('Card-local media controls', () => {
  for (const scenario of [
    { direction: 'ltr', container: 'viewport' },
    { direction: 'rtl', container: 'viewport' },
    { direction: 'ltr', container: 'filter' },
    { direction: 'rtl', container: 'transform' },
  ] as const) {
    const { direction, container } = scenario;
    test(`image media controls follow card direction and restore keyboard focus (${direction}, ${container})`, async ({ page }) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await openHarness(page);
      if (direction === 'rtl') {
        await page.evaluate(() => window.__studio.setRtl(true));
        await expect(page.locator('.vibress-studio-editor')).toHaveAttribute('dir', 'rtl');
      }
      await insertCardViaSlash(page, 'image');
      await page.locator('[data-testid="studio-editor"] input[type="file"]').setInputFiles(TEST_IMAGE);

      const card = page.locator('.vb-image-card');
      await expect(card.locator('img')).toHaveAttribute('src', /\/mock\/assets\//);
      await card.scrollIntoViewIfNeeded();
      await card.hover();
      if (direction === 'rtl') {
        // Match Core's RTL regression: the originating card can have its
        // own direction inside a mixed-script document.
        await card.evaluate((figure) => {
          (figure as HTMLElement).style.direction = 'rtl';
          window.dispatchEvent(new Event('scroll'));
        });
      }

      if (container !== 'viewport') {
        await card.evaluate((figure, mode) => {
          if (mode === 'filter') figure.style.backdropFilter = 'blur(4px)';
          else if (figure.parentElement) figure.parentElement.style.transform = 'translate(24px, 16px)';
          window.dispatchEvent(new Event('scroll'));
        }, container);
      }

      // The group must stay within the figure and use its contextual name.
      const controls = card.getByRole('group', { name: 'Image controls', exact: true });
      await expect(controls).toHaveAttribute('dir', direction);
      await expect(controls).toHaveCSS('position', 'fixed');
      await expect.poll(async () => controls.evaluate((element, dir) => {
        const figure = element.closest('figure');
        if (!figure) return Infinity;
        const cardBounds = figure.getBoundingClientRect();
        const toolbarBounds = element.getBoundingClientRect();
        const left = dir === 'rtl'
          ? cardBounds.left + 12
          : cardBounds.right - toolbarBounds.width - 12;
        const expected = Math.min(Math.max(8, left), Math.max(8, innerWidth - toolbarBounds.width - 8));
        return Math.abs(toolbarBounds.left - expected);
      }, direction)).toBeLessThanOrEqual(2);

      const trigger = controls.getByRole('button', { name: 'Edit alt text and caption' });
      await trigger.focus();
      await page.keyboard.press('Space');
      const dialog = controls.getByRole('dialog', { name: 'Edit alt text and caption' });
      await expect(dialog).toBeVisible();
      await expect.poll(async () => dialog.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return Math.max(0, -r.left, -r.top, r.right - innerWidth, r.bottom - innerHeight);
      })).toBeLessThanOrEqual(2);
      await expect.poll(async () => dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  }
});
