/**
 * MemLab scenario: Open EQ/Speed popover, morph between EQ & Speed tabs, then close.
 * Usage: npx memlab run --scenario tests/memlab/eq-speed-morph.cjs
 */
function url() {
  return process.env.SPOTIBAI_DEV_URL || 'http://127.0.0.1:5173';
}

async function action(page) {
  await page.waitForTimeout(800);
  const eqBtn = await page.$('button[title*="EQ"], button[aria-label*="EQ"]');
  if (eqBtn) {
    await eqBtn.click();
    await page.waitForTimeout(400);
  }
  const speedBtn = await page.$('xpath///button[contains(., "Speed & FX")]');
  if (speedBtn) {
    await speedBtn.click();
    await page.waitForTimeout(400);
  }
}

async function back(page) {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
}

module.exports = { url, action, back };
