/**
 * MemLab scenario: Navigate to an Artist Profile and return Home.
 * Usage: npx memlab run --scenario tests/memlab/artist-profile.cjs
 */
function url() {
  return process.env.SPOTIBAI_DEV_URL || 'http://127.0.0.1:5173';
}

async function action(page) {
  await page.waitForTimeout(800);
  const artistBtn = await page.$('button[data-artist-link], [aria-label="Search"]');
  if (artistBtn) {
    await artistBtn.click();
    await page.waitForTimeout(500);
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
