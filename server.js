const http = require('http');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const PORT = process.env.PORT || 3000;
const GMI_API_KEY = process.env.GMI_API_KEY;

const DEFAULT_HOST_VOICE = 'Alex';
const DEFAULT_GUEST_VOICE = 'Dennis';

// Inworld TTS-2 English voices (25 total) with metadata so the script LLM
// can pick a voice that matches each character's persona.
const ENGLISH_VOICES = [
  { id: 'Alex',      gender: 'male',   description: 'Energetic mid-range male',     tags: ['friendly', 'expressive'] },
  { id: 'Ashley',    gender: 'female', description: 'Warm, natural female',         tags: ['warm', 'mellow'] },
  { id: 'Blake',     gender: 'male',   description: 'Rich, intimate male',          tags: ['intimate', 'romantic'] },
  { id: 'Carter',    gender: 'male',   description: 'Radio announcer-style male',   tags: ['intense', 'motivational'] },
  { id: 'Clive',     gender: 'male',   description: 'British male, calm',           tags: ['calm', 'friendly', 'british'] },
  { id: 'Craig',     gender: 'male',   description: 'Older British male, refined',  tags: ['posh', 'raspy', 'british'] },
  { id: 'Deborah',   gender: 'female', description: 'Gentle, elegant female',       tags: ['gentle', 'elegant'] },
  { id: 'Dennis',    gender: 'male',   description: 'Smooth, calm male',            tags: ['outgoing', 'upbeat'] },
  { id: 'Dominus',   gender: 'male',   description: 'Robotic, deep male',           tags: ['robotic', 'monotone'] },
  { id: 'Edward',    gender: 'male',   description: 'Fast-talking, emphatic male',  tags: ['emphatic', 'shouty'] },
  { id: 'Elizabeth', gender: 'female', description: 'Professional female',          tags: ['informative', 'calm'] },
  { id: 'Hades',     gender: 'male',   description: 'Commanding, gruff male',       tags: ['commanding', 'gruff'] },
  { id: 'Hana',      gender: 'female', description: 'Bright, expressive female',    tags: ['bright', 'playful'] },
  { id: 'Julia',     gender: 'female', description: 'Quirky, high-pitched female',  tags: ['childish', 'quirky'] },
  { id: 'Luna',      gender: 'female', description: 'Calm, relaxing female',        tags: ['calm', 'relaxing'] },
  { id: 'Mark',      gender: 'male',   description: 'Energetic male, rapid-fire',   tags: ['articulate', 'engaging'] },
  { id: 'Olivia',    gender: 'female', description: 'British female, upbeat',       tags: ['cute', 'upbeat', 'british'] },
  { id: 'Pixie',     gender: 'female', description: 'Childlike female',             tags: ['cartoonish', 'high-pitched'] },
  { id: 'Priya',     gender: 'female', description: 'Female, Indian accent',        tags: ['friendly', 'gentle'] },
  { id: 'Ronald',    gender: 'male',   description: 'British male, deep voice',     tags: ['confident', 'expressive', 'british'] },
  { id: 'Sarah',     gender: 'female', description: 'Young adult female',           tags: ['upbeat', 'excited'] },
  { id: 'Shaun',     gender: 'male',   description: 'Friendly, dynamic male',       tags: ['calm', 'casual'] },
  { id: 'Theodore',  gender: 'male',   description: 'Gravelly male, elderly',       tags: ['elderly', 'wise'] },
  { id: 'Timothy',   gender: 'male',   description: 'Lively American male',         tags: ['hyped', 'upbeat'] },
  { id: 'Wendy',     gender: 'female', description: 'British female, posh',         tags: ['pleasant', 'casual', 'british'] },
];

const VOICES_BY_ID = Object.fromEntries(ENGLISH_VOICES.map(v => [v.id, v]));
const previewCache = {}; // voice_id → audio_url, persists for server lifetime
const VOICES_BY_GENDER = {
  male:   ENGLISH_VOICES.filter(v => v.gender === 'male').map(v => v.id),
  female: ENGLISH_VOICES.filter(v => v.gender === 'female').map(v => v.id),
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// Clean an Inworld MP3 buffer so segments can be safely concatenated:
//   1. Strip leading ID3v2 tag (variable length).
//   2. Strip trailing ID3v1 tag (fixed 128 bytes).
//   3. Neutralize the "Xing"/"Info" VBR header in the first frame — without
//      this, players read the per-segment frame count and report (or play)
//      only the first segment's duration.
function stripID3(buf) {
  let start = 0;
  let end = buf.length;
  if (buf.length >= 10 && buf.slice(0, 3).toString('ascii') === 'ID3') {
    const size = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
    start = 10 + size;
  }
  if (buf.length >= 128 && buf.slice(buf.length - 128, buf.length - 125).toString('ascii') === 'TAG') {
    end = buf.length - 128;
  }
  // Copy so overwrites don't mutate the upstream fetch buffer.
  const clean = Buffer.from(buf.subarray(start, end));
  // Scan the first ~256 bytes for "Xing" or "Info" and overwrite with "JUNK"
  // so the VBR header is ignored and duration is calculated from actual frames.
  const scanLimit = Math.min(clean.length - 4, 256);
  for (let i = 0; i < scanLimit; i++) {
    const a = clean[i], b = clean[i + 1], c = clean[i + 2], d = clean[i + 3];
    const isXing = a === 0x58 && b === 0x69 && c === 0x6E && d === 0x67;
    const isInfo = a === 0x49 && b === 0x6E && c === 0x66 && d === 0x6F;
    if (isXing || isInfo) {
      clean[i] = 0x4A; clean[i + 1] = 0x55; clean[i + 2] = 0x4E; clean[i + 3] = 0x4B;
      break;
    }
  }
  return clean;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function buildVoiceCatalogLines() {
  return ENGLISH_VOICES
    .map(v => `- ${v.id} — ${v.gender} — ${v.description} — ${v.tags.join(', ')}`)
    .join('\n');
}

function buildSystemPrompt(durationMinutes, manualHostVoice) {
  const wordCount = Math.round(durationMinutes * 140);
  const hostNameLine = manualHostVoice && VOICES_BY_ID[manualHostVoice]
    ? `The HOST's first name in dialogue is "${manualHostVoice}". When the GUEST addresses the HOST, they MUST say "${manualHostVoice}" — never "Roan", never any other name. Also use "${manualHostVoice}" as host_voice in your JSON output.`
    : `The HOST's first name in dialogue MUST match the host_voice you pick. If you pick host_voice="Alex", the GUEST addresses the HOST as "Alex". NEVER use the name "Roan".`;
  return `You are a podcast script writer. Given a topic, generate:
1. A fake but believable company name related to the topic
2. A guest first and last name (realistic, diverse — VARY names across generations, do NOT default to "Priya Sharma" or any single name)
3. A guest job title at that company
4. A guest gender ("male", "female", or "neutral") matching the first name
5. A ${durationMinutes}-minute podcast (~${wordCount} words) written as a REAL, UNSCRIPTED conversation between HOST and GUEST. This is the MOST IMPORTANT instruction — do NOT write an essay split into turns. It must read like two humans actually talking.
   - ${hostNameLine}
   - Open with HOST saying something like: "Welcome to AI Podcast. I'm here with [GUEST NAME], [TITLE] at [COMPANY] — [reaction or quick hook]."
   - HOST reacts EMOTIONALLY before asking the next question. Sprinkle short interjections often: "oh wow", "wait, really?", "huh", "okay okay", "yeah yeah", "hmm", "no way", "right right", "interesting". HOST laughs, agrees, pushes back, occasionally interrupts themselves mid-thought.
   - Use natural filler words: "like", "you know", "I mean", "kind of", "sort of", "right?", "uh", "um". Not every sentence — just enough that it sounds spoken, not written.
   - Allow tangents and self-corrections. A speaker can start one path, then say "actually wait" or "sorry, let me back up" and pivot. Sentences can trail off with "..." or break mid-clause with " — ".
   - Avoid polished, essay-like answers. GUEST should hesitate, restart, qualify ("I mean, kind of — it depends..."), and occasionally toss a question back at the HOST.
   - Use contractions everywhere ("I'm", "don't", "that's", "we've", "it's").
   - End with a casual sign-off, NOT a TED-talk closer. Something like "alright, this was great, thanks for coming on" — one or two lines max.
   - Keep individual turns SHORT and uneven: many 2–6 word reactions mixed with longer thoughts. Real conversations don't have paragraph turns.
6. A host_voice and guest_voice — pick IDs from the catalog below that best match each speaker's persona, gender, and accent.
   - host_voice must be male. ${manualHostVoice && VOICES_BY_ID[manualHostVoice] ? `Use "${manualHostVoice}" as host_voice — this is fixed.` : 'Pick a male voice that fits the topic.'}
   - guest_voice MUST match guest_gender. If the guest name suggests a regional accent (e.g. British, Indian), prefer a voice tagged accordingly. VARY guest_voice across generations — do not always default to the same voice.

Available voices (id — gender — description — tags):
${buildVoiceCatalogLines()}

Return ONLY raw JSON shaped exactly as:
{ "company": "...", "guest_name": "...", "guest_title": "...", "guest_gender": "male|female|neutral", "host_voice": "<id>", "guest_voice": "<id>", "script": [ {"speaker": "HOST", "text": "..."}, {"speaker": "GUEST", "text": "..."} ] }`;
}

function stripJsonFences(s) {
  return s.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
}

async function generateScriptStream(topic, durationMinutes = 1, onToken, manualHostVoice = null) {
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
        { role: 'system', content: buildSystemPrompt(durationMinutes, manualHostVoice) },
        { role: 'user', content: `Topic: ${topic}` },
      ],
      temperature: 0.95,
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

function resolveVoice(param, suggestion, fallbackGender, defaultId) {
  // Manual override wins if it names a real voice (no gender check — user chose it).
  if (param && param !== 'auto' && VOICES_BY_ID[param]) return param;
  // Accept LLM's suggestion only if it exists AND its gender matches the required gender.
  // "neutral" guests get either gender bucket, everything else must match exactly.
  if (suggestion && VOICES_BY_ID[suggestion]) {
    const v = VOICES_BY_ID[suggestion];
    const genderOk = fallbackGender === 'neutral' || v.gender === fallbackGender;
    if (genderOk) return suggestion;
  }
  // Fallback: first voice in the matching gender pool.
  const pool = VOICES_BY_GENDER[fallbackGender] || VOICES_BY_GENDER['female'];
  return pool[0] || defaultId;
}

async function handleGenerateStream(req, res) {
  const url = new URL(req.url, 'http://x');
  const topic = (url.searchParams.get('topic') || '').trim();
  const hostVoiceParam = url.searchParams.get('host_voice');
  const guestVoiceParam = url.searchParams.get('guest_voice');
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
      // If user manually picked a host voice, pin the host's dialogue name to it.
      const manualHost = hostVoiceParam && hostVoiceParam !== 'auto' && VOICES_BY_ID[hostVoiceParam] ? hostVoiceParam : null;
      meta = await generateScriptStream(topic, duration, (token) => {
        sseSend(res, 'token', { t: token });
      }, manualHost);
    } finally {
      clearInterval(keepaliveTimer);
    }
    const hostVoice  = resolveVoice(hostVoiceParam,  meta.host_voice,  'male', DEFAULT_HOST_VOICE);
    const guestGenderBucket = meta.guest_gender === 'female' ? 'female' : meta.guest_gender === 'neutral' ? 'neutral' : 'male';
    const guestVoice = resolveVoice(guestVoiceParam, meta.guest_voice, guestGenderBucket, DEFAULT_GUEST_VOICE);

    sseSend(res, 'meta', {
      company: meta.company,
      guest_name: meta.guest_name,
      guest_title: meta.guest_title,
      guest_gender: meta.guest_gender,
      host_voice: hostVoice,
      guest_voice: guestVoice,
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
          if (typeof audio_url !== 'string' || !audio_url.trim()) {
            throw new Error('GMI TTS returned no audio URL');
          }
          const alignment = tts.outcome?.medias?.find(m => m.timestampInfo)?.timestampInfo?.wordAlignment;
          const words = alignment
            ? alignment.words.map((w, wi) => ({
                word: w,
                start: alignment.wordStartTimeSeconds[wi] ?? 0,
                end: alignment.wordEndTimeSeconds[wi] ?? 0,
              })).filter(w => w.word.trim() && w.word.trim() !== ',')
            : [];
          sseSend(res, 'line', { index: i, speaker: line.speaker, text: line.text, audio_url, words, error: null });
          return true;
        })
        .catch((e) => {
          sseSend(res, 'line', { index: i, speaker: line.speaker, text: line.text, audio_url: null, words: [], error: e.message });
          return false;
        });
    });
    const rendered = await Promise.all(ttsTasks);
    if (!rendered.some(Boolean)) {
      sseSend(res, 'fail', { error: 'No audio segments were generated. Try again.' });
      return;
    }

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
      voices: ENGLISH_VOICES,
      male: VOICES_BY_GENDER.male,
      female: VOICES_BY_GENDER.female,
      defaults: { host: DEFAULT_HOST_VOICE, guest: DEFAULT_GUEST_VOICE },
    });
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/preview-voice')) {
    const u = new URL(req.url, 'http://x');
    const voice_id = u.searchParams.get('voice_id') || DEFAULT_HOST_VOICE;
    // Serve from cache if already generated this session.
    if (previewCache[voice_id]) {
      sendJson(res, 200, { audio_url: previewCache[voice_id] });
      return;
    }
    try {
      const tts = await generateTTSLine('Hello, my name is ' + voice_id + '. Great to be here.', voice_id);
      const url = tts.outcome?.audio_url || null;
      if (url) previewCache[voice_id] = url;
      sendJson(res, 200, { audio_url: url });
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/download-episode') {
    try {
      const body = JSON.parse(await readBody(req));
      const urls = Array.isArray(body.urls) ? body.urls.filter(Boolean) : [];
      if (!urls.length) { sendJson(res, 400, { error: 'no urls' }); return; }
      const safe = (body.filename || 'episode').replace(/[^a-z0-9-_]/gi, '_');
      // Fetch each MP3 in parallel — total wait is the slowest URL, not the sum.
      const buffers = await Promise.all(urls.map(async (u) => {
        const r = await fetch(u);
        if (!r.ok) throw new Error(`Fetch ${u}: ${r.status}`);
        return stripID3(Buffer.from(await r.arrayBuffer()));
      }));
      const merged = Buffer.concat(buffers);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': merged.length,
        'Content-Disposition': `attachment; filename="${safe}.mp3"`,
      });
      res.end(merged);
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

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`AI Podcast on http://localhost:${PORT}`);
  });
}

module.exports = server;
