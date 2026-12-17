const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const ORIGIN = 'http://ai-podcast.test';

const script = [
  { speaker: 'HOST', text: 'Welcome to the show.' },
  { speaker: 'GUEST', text: 'Thanks for having me.' },
  { speaker: 'HOST', text: 'Let us dive in.' },
];

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

// The stream gets as far as firing every TTS request, then the connection drops
// without a `done` or a `fail` event — a server restart, a proxy timeout, a
// sleeping laptop. The browser reports that as an `error` on the EventSource.
const droppedStream = [
  sse('stage', { stage: 'script', status: 'start' }),
  sse('meta', {
    company: 'Acme', guest_name: 'Jo Doe', guest_title: 'CTO', guest_gender: 'female',
    host_voice: 'Alex', guest_voice: 'Luna', total: script.length,
  }),
  sse('stage', { stage: 'script', status: 'done' }),
  ...script.map((line, index) =>
    sse('stage', { stage: 'tts', status: 'start', index, speaker: line.speaker, total: script.length })),
].join('');

async function generate() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('**/*', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: PAGE });
      if (pathname === '/api/voices') {
        return route.fulfill({ json: { voices: [], male: [], female: [], defaults: { host: 'Alex', guest: 'Dennis' } } });
      }
      if (pathname === '/api/preview-voice') return route.fulfill({ json: { audio_url: null } });
      if (pathname === '/api/generate') {
        return route.fulfill({ contentType: 'text/event-stream', body: droppedStream });
      }
      return route.abort();
    });

    await page.goto(ORIGIN);
    await page.fill('#topic', 'Open source models');
    await page.click('#generate');
    // `onerror` is the only thing that can re-enable the button here: no `line`
    // event ever arrives, so the player is never revealed.
    await page.waitForFunction(() => !document.querySelector('#generate').disabled);
    return { browser, page };
  } catch (e) {
    await browser.close();
    throw e;
  }
}

test('a dropped generation stream tears the UI down instead of leaving it generating', async (t) => {
  let session;
  try {
    session = await generate();
  } catch (e) {
    if (/Executable doesn't exist|playwright install/.test(e.message)) {
      t.skip('no browser installed: run `npx playwright install chromium`');
      return;
    }
    throw e;
  }
  const { browser, page } = session;

  try {
    assert.equal(await page.textContent('#status-tag'), 'Status — Error');
    assert.equal(await page.textContent('#loading-text'), 'Generation failed');
    assert.equal(await page.textContent('#generate span'), 'Retry');
    assert.match(await page.textContent('#log'), /Pipeline failed: the connection to the server was lost\./);

    // The fanout bars are driven by a requestAnimationFrame loop that only
    // `stopFanout()` cancels; without it they keep creeping towards 95%.
    const widths = () => page.evaluate(() =>
      [...document.querySelectorAll('#fanout-rows .fill')].map(fill => fill.style.width).join(','));
    const frozen = await widths();
    await page.waitForTimeout(600);
    assert.equal(await widths(), frozen);
  } finally {
    await browser.close();
  }
});
