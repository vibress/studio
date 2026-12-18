import { test, expect } from '@playwright/test';
import { openHarness, insertCardViaSlash, studio, docCards, TEST_IMAGE } from './helpers';

test('image metadata controls are named, keyboard-operable, and restore focus on Escape', async ({ page }) => {
  await openHarness(page);
  await insertCardViaSlash(page, 'image');
  await page.locator('[data-testid="studio-editor"] input[type="file"]').setInputFiles(TEST_IMAGE);

  const image = page.locator('.vb-image-card img');
  await expect(image).toHaveAttribute('src', /\/mock\/assets\/\d+/, { timeout: 10_000 });

  const toolbar = page.getByRole('group', { name: 'Image controls' });
  await expect(toolbar).toHaveCount(1);

  const trigger = toolbar.getByRole('button', { name: 'Edit alt text and caption' });
  await trigger.focus();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'Edit alt text and caption' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Image alt text' }).focus();
  await page.keyboard.press('Escape');

  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(image).toBeVisible();
  expect(docCards(await studio(page).getDoc()).some((card) => card.cardType === 'image')).toBe(true);
});
