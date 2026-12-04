const assert = require('node:assert/strict');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const server = require('../server');

const request = global.fetch;
const script = [
  { speaker: 'HOST', text: 'Welcome to the show.' },
  { speaker: 'GUEST', text: 'Thanks for having me.' },
];

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

after(() => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
}));

async function generate(responses) {
  global.fetch = async (url, options) => {
    if (url === 'https://api.gmi-serving.com/v1/chat/completions') {
      const chunk = { choices: [{ delta: { content: JSON.stringify({ script }) } }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }
    if (url === 'https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey/requests') {
      const { text } = JSON.parse(options.body).payload;
      return responses[script.findIndex(line => line.text === text)];
    }
    throw new Error(`Unexpected upstream request: ${url}`);
  };

  try {
    const response = await request(`http://127.0.0.1:${server.address().port}/api/generate?topic=Test`);
    assert.equal(response.status, 200);
    return (await response.text()).trim().split('\n\n')
      .filter(block => block.startsWith('event: '))
      .map(block => {
        const [event, data] = block.split('\n');
        return { event: event.slice(7), data: JSON.parse(data.slice(6)) };
      });
  } finally {
    global.fetch = request;
  }
}

test('reports episode failure when every voice request fails', async () => {
  const events = await generate(script.map(() => new Response('Voice service unavailable', { status: 503 })));
  assert.deepEqual(events.at(-1), { event: 'fail', data: { error: 'No audio segments were generated. Try again.' } });
  assert.equal(events.filter(({ event, data }) => event === 'line' && data.error).length, script.length);
  assert.ok(!events.some(({ event }) => event === 'done'));
});

test('reports a successful response without an audio URL as a failed segment', async () => {
  const events = await generate(script.map(() => new Response('{}')));
  const lines = events.filter(({ event }) => event === 'line').map(({ data }) => data);
  assert.equal(lines.length, script.length);
  assert.ok(lines.every(line => line.audio_url === null && line.error === 'GMI TTS returned no audio URL'));
  assert.equal(events.at(-1).event, 'fail');
});

test('keeps a partially rendered episode playable', async () => {
  const url = 'https://example.com/segment.mp3';
  const events = await generate([
    new Response('Voice service unavailable', { status: 503 }),
    new Response(JSON.stringify({ outcome: { audio_url: url } })),
  ]);
  assert.deepEqual(events.at(-1), { event: 'done', data: { ok: true } });
  assert.ok(events.some(({ event, data }) => event === 'line' && data.index === 1 && data.audio_url === url));
});
