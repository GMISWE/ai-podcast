const http = require('http');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const PORT = process.env.PORT || 3000;
const GMI_API_KEY = process.env.GMI_API_KEY;

const DEFAULT_HOST_VOICE = 'Alex';
const DEFAULT_GUEST_VOICE = 'Dennis';

const VOICES = {
  male:   ['Alex', 'Dennis', 'Carter', 'Blake'],
  female: ['Luna', 'Ashley', 'Sarah', 'Elena', 'Julia'],
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function buildSystemPrompt(durationMinutes) {
  const wordCount = Math.round(durationMinutes * 140);
  return `You are a podcast script writer. Given a topic, generate:
1. A fake but believable company name related to the topic
2. A guest first and last name (realistic, diverse)
3. A guest job title at that company
4. A guest gender ("male", "female", or "neutral") matching the first name
5. A ${durationMinutes}-minute podcast script (~${wordCount} words) structured as natural conversation between HOST (Roan) and GUEST.
   - Open with: 'Welcome to AI Podcast. Today I am joined by [GUEST NAME], [TITLE] at [COMPANY].'
   - Keep tone sharp, intelligent, and conversational — no filler phrases
   - End with a clean 1-sentence sign-off from HOST
Return ONLY raw JSON shaped exactly as:
{ "company": "...", "guest_name": "...", "guest_title": "...", "guest_gender": "male|female|neutral", "script": [ {"speaker": "HOST", "text": "..."}, {"speaker": "GUEST", "text": "..."} ] }`;
}

function stripJsonFences(s) {
  return s.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
}

async function generateScriptStream(topic, durationMinutes = 1, onToken) {
  const wordCount = Math.round(durationMinutes * 140);
  const res = await fetch('https://api.gmi-serving.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GMI_API_KEY}`,
    },
    body: JSON.stringify({
      model: 'deepseek-ai/DeepSeek-V4-Flash',
      messages: [
        { role: 'system', content: buildSystemPrompt(durationMinutes) },
        { role: 'user', content: `Topic: ${topic}` },
      ],
      temperature: 0.8,
      max_tokens: Math.max(2048, wordCount * 6),
      stream: true,
    }),
  });

  if (!res.ok) throw new Error(`DeepSeek ${res.status}: ${await res.text()}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);
      if (data === '[DONE]') continue;
      try {
        const chunk = JSON.parse(data);
        const token = chunk.choices?.[0]?.delta?.content ?? '';
        if (token) { full += token; onToken(token); }
      } catch {}
    }
  }

  return JSON.parse(stripJsonFences(full));
}

async function generateTTSLine(text, voice_id) {
  const res = await fetch(
    'https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey/requests',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GMI_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'inworld-tts-2',
        payload: {
          text,
          voice_id,
          audio_encoding: 'MP3',
          sample_rate_hertz: 48000,
          speaking_rate: 1.0,
          temperature: 1.1,
          timestamp_type: 'WORD',
        },
      }),
    }
  );
  if (!res.ok) throw new Error(`GMI TTS ${res.status}: ${await res.text()}`);
  const json = await res.json();
  console.log('[TTS raw]', JSON.stringify(json).slice(0, 400));
  return json;
}

async function smokeTestTTS() {
  const res = await fetch(
    'https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey/requests',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GMI_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'inworld-tts-2',
        payload: {
          text: 'Hello, this is a smoke test.',
          voice_id: HOST_VOICE_ID,
          audio_encoding: 'MP3',
          sample_rate_hertz: 48000,
          speaking_rate: 1.0,
          temperature: 1.1,
          timestamp_type: 'WORD',
        },
      }),
    }
  );
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw_text: text }; }
  console.log('[smoke-test TTS]', JSON.stringify(json).slice(0, 600));
  return { status: res.status, ok: res.ok, response: json };
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sseKeepalive(res) {
  res.write(': keepalive\n\n');
}

async function handleGenerateStream(req, res) {
  const url = new URL(req.url, 'http://x');
  const topic = (url.searchParams.get('topic') || '').trim();
  const hostVoice = url.searchParams.get('host_voice') || DEFAULT_HOST_VOICE;
  const guestVoice = url.searchParams.get('guest_voice') || DEFAULT_GUEST_VOICE;
  const duration = Math.min(5, Math.max(1, parseFloat(url.searchParams.get('duration') || '1')));
  if (!topic) {
    res.writeHead(400);
    res.end('Missing topic');
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  try {
    sseSend(res, 'stage', { stage: 'script', status: 'start' });
    const keepaliveTimer = setInterval(() => sseKeepalive(res), 5000);
    let meta;
    try {
      meta = await generateScriptStream(topic, duration, (token) => {
        sseSend(res, 'token', { t: token });
      });
    } finally {
      clearInterval(keepaliveTimer);
    }
    sseSend(res, 'meta', {
      company: meta.company,
      guest_name: meta.guest_name,
      guest_title: meta.guest_title,
      total: meta.script.length,
    });
    sseSend(res, 'stage', { stage: 'script', status: 'done' });

    // Fire all TTS requests concurrently for faster turnaround
    const ttsTasks = meta.script.map((line, i) => {
      const voice_id = line.speaker === 'HOST' ? hostVoice : guestVoice;
      sseSend(res, 'stage', { stage: 'tts', status: 'start', index: i, speaker: line.speaker, total: meta.script.length });
      return generateTTSLine(line.text, voice_id)
        .then((tts) => {
          const audio_url = tts.outcome?.audio_url || tts.audio_url || null;
          const alignment = tts.outcome?.medias?.find(m => m.timestampInfo)?.timestampInfo?.wordAlignment;
          const words = alignment
            ? alignment.words.map((w, wi) => ({
                word: w,
                start: alignment.wordStartTimeSeconds[wi] ?? 0,
                end: alignment.wordEndTimeSeconds[wi] ?? 0,
              })).filter(w => w.word.trim() && w.word.trim() !== ',')
            : [];
          sseSend(res, 'line', { index: i, speaker: line.speaker, text: line.text, audio_url, words, error: null });
        })
        .catch((e) => {
          sseSend(res, 'line', { index: i, speaker: line.speaker, text: line.text, audio_url: null, words: [], error: e.message });
        });
    });
    await Promise.all(ttsTasks);

    sseSend(res, 'done', { ok: true });
  } catch (e) {
    console.error(e);
    sseSend(res, 'fail', { error: e.message });
  } finally {
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/generate')) {
    await handleGenerateStream(req, res);
    return;
  }

  if (req.method === 'GET' && req.url === '/api/voices') {
    sendJson(res, 200, {
      male: VOICES.male,
      female: VOICES.female,
      defaults: { host: DEFAULT_HOST_VOICE, guest: DEFAULT_GUEST_VOICE },
    });
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/preview-voice')) {
    const u = new URL(req.url, 'http://x');
    const voice_id = u.searchParams.get('voice_id') || DEFAULT_HOST_VOICE;
    try {
      const tts = await generateTTSLine('Hello, my name is ' + voice_id + '. Great to be here.', voice_id);
      sendJson(res, 200, { audio_url: tts.outcome?.audio_url || null });
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
    return;
  }

  if (req.method === 'GET' && req.url === '/api/smoke-test') {
    try {
      const result = await smokeTestTTS();
      sendJson(res, 200, result);
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`AI Podcast on http://localhost:${PORT}`);
});
