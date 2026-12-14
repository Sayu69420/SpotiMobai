/**
 * MemLab scenario: Open Settings, cycle sections & surface textures, then return Home.
 * Usage: npx memlab run --scenario tests/memlab/settings-sections.cjs
 */
function url() {
  return process.env.SPOTIBAI_DEV_URL || 'http://127.0.0.1:5173';
}

async function action(page) {
  await page.waitForTimeout(800);
  const settingsBtn = await page.$('button[aria-label="Settings"]');
  if (settingsBtn) {
    await settingsBtn.click();
    await page.waitForTimeout(400);
  }
  const appearanceBtn = await page.$('xpath///button[contains(., "Appearance")]');
  if (appearanceBtn) {
    await appearanceBtn.click();
    await page.waitForTimeout(400);
  }
}

async function back(page) {
  const homeBtn = await page.$('button[aria-label="Home"]');
  if (homeBtn) {
    await homeBtn.click();
    await page.waitForTimeout(500);
  }
}

module.exports = { url, action, back };
