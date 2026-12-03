import { expect, test } from '@playwright/test';

const ZONES = ['command-header', 'agent-rail', 'viewport', 'hitl', 'unit-inspector', 'dvr'] as const;

test('page is cross-origin isolated, so SharedArrayBuffer is available', async ({ page }) => {
  await page.goto('/');
  expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(true);
  expect(await page.evaluate(() => typeof SharedArrayBuffer)).toBe('function');
});

test('shell renders all six zones at fixed proportions', async ({ page }) => {
  await page.goto('/');
  for (const zone of ZONES) {
    await expect(page.locator(`[data-zone="${zone}"]`)).toBeVisible();
  }

  const box = async (zone: (typeof ZONES)[number]) => {
    const b = await page.locator(`[data-zone="${zone}"]`).boundingBox();
    if (b === null) throw new Error(`zone ${zone} has no layout box`);
    return b;
  };

  expect((await box('command-header')).height).toBe(48);
  expect((await box('dvr')).height).toBe(72);
  expect((await box('agent-rail')).width).toBe(320);
  expect((await box('unit-inspector')).width).toBe(320);
  expect((await box('hitl')).width).toBe(440);
  expect((await box('viewport')).width).toBe(1440 - 2 * 320);
});
