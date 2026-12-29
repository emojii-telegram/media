// Cloud daily job (GitHub Actions): keeps the Buffer queue filled a few days ahead without the Mac.
// TikTok: 2 videos/day at 13:00 and 19:00 MSK from the pre-hosted backlog (agent/backlog.json), published automatically.
// X: 1 text post/day; Claude picks the time (10:00–22:00 MSK). Titles, hashtags, X posts: one `claude -p` call (copy.mjs),
// made only when there is something to plan.
// Env: BUFFER_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, NOTIFY_BOT_TOKEN + NOTIFY_CHAT_ID (optional: warnings to Telegram).
// Usage: node agent/daily.mjs [--dry]
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCopy } from './copy.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dry = process.argv.includes('--dry');
const env = process.env;
const DAYS_AHEAD = 3;          // today + 3 days
const QUEUE_CAP = 10;          // Buffer free plan: max scheduled posts in the organisation
const TT_TIMES = ['13:00', '19:00'];
const X_WINDOW = ['10:00', '22:00'];  // Claude chooses inside this window
const X_FALLBACK = ['12:40', '13:20', '18:30', '19:45', '21:10'];
const MSK = '+03:00';
const read = (p, d) => (existsSync(resolve(ROOT, p)) ? JSON.parse(readFileSync(resolve(ROOT, p), 'utf8')) : d);
mkdirSync(resolve(ROOT, 'state'), { recursive: true });
const posted = { videos: [], ...read('state/posted.json', {}) };
const backlog = read('agent/backlog.json', []);
const trends = read('state/trends.json', null);

async function api(query, variables) {
  const r = await fetch('https://api.buffer.com', { method: 'POST',
    headers: { Authorization: `Bearer ${env.BUFFER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }) });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 400));
  return j.data;
}
async function notify(text) {
  if (!env.NOTIFY_BOT_TOKEN || !env.NOTIFY_CHAT_ID || dry) return;
  await fetch(`https://api.telegram.org/bot${env.NOTIFY_BOT_TOKEN}/sendMessage`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env.NOTIFY_CHAT_ID, text }) });
}
const mskDay = (t) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
const at = (day, hm) => new Date(`${day}T${hm}:00${MSK}`);

const org = (await api('{ account { organizations { id } } }')).account.organizations[0].id;
const channels = (await api(`{ channels(input:{organizationId:"${org}"}) { id service isDisconnected } }`)).channels;
const tiktok = channels.find((c) => c.service === 'tiktok' && !c.isDisconnected);
const x = channels.find((c) => c.service === 'twitter' && !c.isDisconnected);
const scheduled = (await api(`{ posts(input:{organizationId:"${org}", filter:{status:[scheduled]}}, first: 100) {
  edges { node { id channelId dueAt } } } }`)).posts.edges.map((e) => e.node);
let free = QUEUE_CAP - scheduled.length;
const perDay = (ch) => scheduled.filter((p) => p.channelId === ch?.id).reduce((m, p) => {
  const d = mskDay(Date.parse(p.dueAt)); m[d] = (m[d] || 0) + 1; return m; }, {});
const ttDays = perDay(tiktok), xDays = perDay(x);

// slots to fill, day by day, until the free-plan queue cap is reached
const now = Date.now();
const today = mskDay(now);
const slots = [];
for (let k = 0; k <= DAYS_AHEAD; k++) {
  const day = mskDay(now + k * 86400e3);
  if (tiktok) TT_TIMES.slice(ttDays[day] || 0).forEach((hm) => { if (at(day, hm) > now + 15 * 60e3) slots.push({ ch: 'tiktok', due: at(day, hm) }); });
  if (x && !xDays[day] && at(day, X_WINDOW[1]) > now + 60 * 60e3) slots.push({ ch: 'x', day });
}
const done = new Set(posted.videos);
const queue = backlog.filter((b) => !done.has(b.name));
const plan = [];
for (const s of slots) {
  if (free <= 0) break;
  if (s.ch === 'tiktok') { const v = queue.shift(); if (!v) continue; plan.push({ ...s, video: v }); }
  else plan.push(s);
  free--;
}
console.log(`today ${today}: scheduled ${scheduled.length}, planning ${plan.length} (tiktok ${plan.filter((p) => p.video).length}, x ${plan.filter((p) => !p.video).length})`);
if (!plan.length) process.exit(0);

// copy for all planned posts in one Claude call (agent/copy.mjs); past X posts are passed in so jokes don't repeat
const tt = plan.filter((p) => p.video), xs = plan.filter((p) => !p.video);
const history = read('state/log.json', []).flatMap((r) => r.posts).filter((p) => p.ch === 'x').map((p) => p.text);
const copy = await writeCopy({ tiktok: tt.map((p) => p.video), xDays: xs.map((p) => p.day), history, trends, window: X_WINDOW });

// X time from Claude, clamped to the window and at least 30 min from now; otherwise a random good slot
function xDue(day, hm) {
  const ok = (t) => t >= at(day, X_WINDOW[0]) && t <= at(day, X_WINDOW[1]) && t > now + 30 * 60e3;
  const t = /^\d{1,2}:\d{2}$/.test(hm || '') ? at(day, hm.padStart(5, '0')) : null;
  if (t && ok(t)) return t;
  const alt = X_FALLBACK.map((h) => at(day, h)).filter(ok);
  return alt[Math.floor(Math.random() * alt.length)] || new Date(now + 45 * 60e3);
}
let ti = 0, xi = 0;
const log = [];
for (const p of plan) {
  const input = p.video
    ? (() => { const c = (copy.tiktok || [])[ti++] || {}; return { channelId: tiktok.id, text: `${c.title || p.video.overlay}\n\n${c.text || '#emojii #telegram #эмодзи #pov'}`,
        assets: [{ video: { url: p.video.url, metadata: { thumbnailOffset: p.video.lang === 'en' ? 1100 : 2500 } } }] }; })()
    : (() => { const c = (copy.x || [])[xi++] || {}; p.due = xDue(p.day, c.time); return { channelId: x.id, text: c.text, assets: [] }; })();
  if (!input.text) continue;
  const entry = { due: p.due.toISOString(), ch: p.ch, video: p.video?.name, text: input.text };
  if (!dry) {
    const r = await api(`mutation($i: CreatePostInput!) { createPost(input: $i) { ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`,
      { i: { ...input, schedulingType: 'automatic', mode: 'customScheduled', dueAt: entry.due } });
    entry.id = r.createPost.post?.id; entry.error = r.createPost.message;
    if (entry.id && p.video) posted.videos.push(p.video.name);
  }
  log.push(entry);
  console.log(entry.due, entry.ch, entry.id || entry.error || '(dry)', entry.text.split('\n')[0]);
}
if (!dry) {
  writeFileSync(resolve(ROOT, 'state/posted.json'), JSON.stringify(posted, null, 2));
  const all = read('state/log.json', []); all.push({ run: new Date().toISOString(), posts: log });
  writeFileSync(resolve(ROOT, 'state/log.json'), JSON.stringify(all.slice(-60), null, 2));
}
const left = backlog.filter((b) => !posted.videos.includes(b.name)).length;
if (left <= 6) await notify(`⚠️ Emojii: готовых роликов для TikTok осталось ${left}. Откройте Mac — агент отрендерит новые (agent/ctl.sh run).`);
// spicy posts go out on their own: show them to the owner while there is still time to delete one in Buffer
const spicy = log.filter((e) => e.ch === 'x' && e.id);
if (spicy.length) await notify(`🌶 В очереди X (не нравится — удалите в Buffer):\n\n${spicy.map((e) => `${new Date(Date.parse(e.due) + 3 * 3600e3).toISOString().slice(5, 16).replace('T', ' ')} МСК\n${e.text}`).join('\n\n')}`);
const errors = log.filter((e) => e.error);
if (errors.length) await notify(`⚠️ Emojii: Buffer не принял ${errors.length} пост(а): ${errors[0].error}`);
