// api/chosung-cron.js
// 탑뱅커 — '은행필기기출 초성퀴즈' 카드뉴스 자동 발행 (계정1 topbanker99)
//   · 2026-12-28(월)부터 매주 월·금 오전 9시(KST), 한 번에 한 편(7장), 모두 54편
//   · 오전 9시 30분에 한 번 더 실행 → 9시 발행이 실패했을 때만 다시 올리고, 이미 올렸으면 아무것도 하지 않음
//   · 54편이 끝나면 저절로 멈추고, 월·금은 금융상식 카드(glossary-cron)로 되돌아감
//
// 인증: Vercel Cron(Authorization: Bearer CRON_SECRET) 또는 ?secret=PUBLISH_SECRET
// 옵션:
//   - ?dryrun=1        : 다음에 나갈 편을 화면으로 미리 보기 (발행·진도 변경 없음)
//   - ?dryrun=1&n=12   : 12편을 미리 보기
//   - ?list=1          : 54편 목록과 지금까지 올린 기록 보기
//   - ?force=1         : 월·금이 아닌 날에도 지금 바로 다음 편을 발행 (직접 실행할 때만)
//
// 같은 편이 두 번 올라가지 않게 막는 장치 3가지:
//   1) 진도 파일(chosung-progress.json)의 마지막 발행일이 오늘이면 건너뜀
//   2) 하루 한 번만 만들 수 있는 표식(chosung-lock/날짜.json)으로 동시 실행을 막음
//   3) 올리기 직전에 인스타 최근 게시물에서 같은 편 제목을 찾아봄
//
// 환경변수: IG_USER_ID, IG_ACCESS_TOKEN, CRON_SECRET, PUBLISH_SECRET, BLOB_READ_WRITE_TOKEN
// 카드 그림: 레포 루트 /chosung/pack-1.bin ~ pack-8.bin (JPEG를 7편씩 묶은 파일), 목록과 글: ./chosung.json

const crypto = require('crypto');
const { put, list, del } = require('./blob-bundle.js');
const DATA = require('./chosung.json');
let OUTRO = null; try { OUTRO = require('./outro-image.js'); } catch (e) {}   // 모든 게시물 공용 마지막 장

const GRAPH = 'https://graph.instagram.com/v23.0';
const BASE = 'https://instagram-three-wheat.vercel.app';
const RAW = 'https://raw.githubusercontent.com/topbanker99-ai/instagram/main';
const PROGRESS_KEY = 'chosung-progress.json';
const EPS = DATA.episodes, TOTAL = EPS.length;
const LOCK_STALE_MS = 10 * 60 * 1000;   // 표식이 이보다 오래됐으면 앞 실행이 중간에 죽은 것으로 봄

const blobToken = () => process.env.BLOB_READ_WRITE_TOKEN;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const kst = (now = Date.now()) => { const d = new Date(now + 9 * 3600 * 1000); return { ymd: d.toISOString().slice(0, 10), dow: d.getUTCDay() }; };

/* ───────── 진도 ───────── */
async function readProgress() {   // 못 읽으면 오류를 낸다(0편으로 착각해 처음부터 다시 올리지 않도록)
  const { blobs } = await list({ prefix: PROGRESS_KEY, token: blobToken() });
  const b = (blobs || []).find(x => x.pathname === PROGRESS_KEY);
  if (!b) return { nextIndex: 0, lastDate: null, history: [] };
  const r = await fetch(b.url + '?t=' + Date.now());
  if (!r.ok) throw new Error('진도 파일을 읽지 못했습니다 (HTTP ' + r.status + ')');
  const j = await r.json();
  return { nextIndex: Math.max(0, Number(j.nextIndex) || 0), lastDate: j.lastDate || null, history: Array.isArray(j.history) ? j.history : [] };
}
async function saveProgress(prog, item, mediaId, day) {
  const next = { nextIndex: item.n, lastDate: day, history: prog.history.concat([{ n: item.n, name: item.name, date: day, mediaId }]).slice(-TOTAL), updatedAt: new Date().toISOString() };
  let err; for (let i = 0; i < 3; i++) {
    try { await put(PROGRESS_KEY, JSON.stringify(next), { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, token: blobToken() }); return next; }
    catch (e) { err = e; await sleep(1500); }
  }
  throw new Error('게시물은 올라갔지만 진도를 저장하지 못했습니다: ' + err.message);
}

/* 아직 안 나간 편의 예정일 (지금 진도와 오늘 날짜 기준) */
function planDates(prog, now = Date.now()) {
  const plan = {}; let n = prog.nextIndex + 1, t = Math.max(now, Date.parse(DATA.start + 'T00:00:00+09:00'));
  for (; n <= TOTAL; t += 86400000) { const { ymd, dow } = kst(t); if (DATA.days.includes(dow) && ymd !== prog.lastDate) plan[n++] = ymd; }
  return plan;
}

/* 다른 크론(glossary-cron)이 물어보는 것 */
async function seriesOn(now) {   // 지금 초성퀴즈 연재 중인가
  const { ymd } = kst(now); if (ymd < DATA.start) return false;
  try { const p = await readProgress(); return p.nextIndex < TOTAL || p.lastDate === ymd; } catch (e) { return ymd <= DATA.end; }   // 진도를 못 읽으면 예정 종료일로 판단
}
async function quizDay(now) { return DATA.days.includes(kst(now).dow) && await seriesOn(now); }   // 오늘이 초성퀴즈가 나가는 날인가

/* ───────── 하루 한 번 표식 ───────── */
async function takeLock(day) {
  const key = `chosung-lock/${day}.json`, opt = { access: 'public', contentType: 'application/json', addRandomSuffix: false, token: blobToken() }, body = JSON.stringify({ at: new Date().toISOString() });
  try { const b = await put(key, body, { ...opt, allowOverwrite: false }); return { ok: true, stale: false, url: b.url }; }
  catch (e) {
    const { blobs } = await list({ prefix: key, token: blobToken() }); const b = (blobs || [])[0]; if (!b) throw e;
    if (Date.now() - new Date(b.uploadedAt).getTime() < LOCK_STALE_MS) return { ok: false };
    const n = await put(key, body, { ...opt, allowOverwrite: true }); return { ok: true, stale: true, url: n.url };
  }
}
async function dropLock(lock) { try { await del(lock.url, { token: blobToken() }); } catch (e) {} }

/* ───────── 카드 그림 ───────── */
async function loadPack(no) {
  const rel = `/chosung/pack-${no}.bin`; let last = '';
  for (const base of [BASE, RAW]) {
    try {
      const r = await fetch(base + rel); if (!r.ok) { last = 'HTTP ' + r.status; continue; }
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.toString('latin1', 0, 8) !== 'TBQUIZ1\n') { last = '형식 오류'; continue; }
      const hl = buf.readUInt32LE(8), files = JSON.parse(buf.toString('utf8', 12, 12 + hl)).files, start = 12 + hl;
      return name => {
        const f = files[name]; if (!f) throw new Error(`${rel}에 ${name} 그림이 없습니다`);
        const b = buf.subarray(start + f[0], start + f[0] + f[1]);
        if (crypto.createHash('sha256').update(b).digest('hex').slice(0, 24) !== f[2]) throw new Error(`${rel}의 ${name} 그림이 손상됐습니다`);
        return b;
      };
    } catch (e) { last = e.message; }
  }
  throw new Error(`카드 묶음을 읽지 못했습니다 ${rel} (${last})`);
}
function lastCard(get) {   // 공용 안내 카드가 나중에 바뀌면 새 카드를 따라간다
  try { const b = Buffer.from(OUTRO.split(',')[1], 'base64'); if (crypto.createHash('sha256').update(b).digest('hex') !== DATA.guideSha) return { buf: b, type: 'image/png', ext: 'png' }; } catch (e) {}
  return { buf: get('guide'), type: 'image/jpeg', ext: 'jpg' };
}
async function cards(item) {
  const get = await loadPack(item.pack), out = [];
  for (let p = 1; p <= 6; p++) out.push({ buf: get(`${item.n}/${p}`), type: 'image/jpeg', ext: 'jpg' });
  out.push(lastCard(get)); return out;
}

/* ───────── 인스타그램 ───────── */
async function ig(method, path, params) {
  const token = process.env.IG_ACCESS_TOKEN;
  const r = method === 'GET'
    ? await fetch(`${GRAPH}/${path}?${new URLSearchParams({ ...params, access_token: token })}`)
    : await fetch(`${GRAPH}/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...params, access_token: token }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(JSON.stringify(j.error ? { message: j.error.message, code: j.error.code, sub: j.error.error_subcode, user: j.error.error_user_msg } : { http: r.status }));
  return j;
}
async function container(params, what, tries = 3) {
  let err; for (let i = 0; i < tries; i++) {
    try { const j = await ig('POST', `${process.env.IG_USER_ID}/media`, params); if (j.id) return j.id; err = new Error('id 없음'); } catch (e) { err = e; }
    if (i < tries - 1) await sleep(4000);
  }
  throw new Error(`${what} 실패: ${err.message}`);
}
async function findPosted(item) {   // 최근 게시물 50개에서 같은 편을 찾는다
  const head = item.caption.split('\n')[0], j = await ig('GET', `${process.env.IG_USER_ID}/media`, { fields: 'id,caption,timestamp', limit: '50' });
  const hit = (j.data || []).find(m => String(m.caption || '').startsWith(head)); return hit ? hit.id : null;
}
async function publish(item, day) {
  const imgs = await cards(item), urls = [];
  for (let i = 0; i < imgs.length; i++) urls.push((await put(`chosung/${day}-${item.n}/${i + 1}.${imgs[i].ext}`, imgs[i].buf, { access: 'public', contentType: imgs[i].type, addRandomSuffix: true, token: blobToken() })).url);
  const kids = []; for (let i = 0; i < urls.length; i++) kids.push(await container({ image_url: urls[i], is_carousel_item: true }, `${i + 1}장 올리기`));
  const parent = await container({ media_type: 'CAROUSEL', children: kids.join(','), caption: item.caption }, '묶음 만들기', 2);
  let st = ''; for (let i = 0; i < 40; i++) { await sleep(3000); st = (await ig('GET', parent, { fields: 'status_code' })).status_code || ''; if (st === 'FINISHED') break; if (st === 'ERROR' || st === 'EXPIRED') throw new Error('인스타그램 처리 오류 ' + st); }
  if (st !== 'FINISHED') throw new Error('인스타그램 처리 시간초과');
  try { const j = await ig('POST', `${process.env.IG_USER_ID}/media_publish`, { creation_id: parent }); if (j.id) return j.id; throw new Error('id 없음'); }
  catch (e) {   // 오류로 답해도 실제로는 올라간 경우가 있어 한 번 확인한다
    await sleep(15000); let id = null; try { id = await findPosted(item); } catch (_) { const x = new Error('발행 결과를 확인하지 못했습니다: ' + e.message); x.keepLock = true; throw x; }
    if (id) return id; throw new Error('발행 실패: ' + e.message);
  }
}

/* ───────── 미리 보기 화면 ───────── */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
function html(res, title, inner) {
  res.statusCode = 200; res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-store');
  res.end(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body style="margin:0;background:#0b0b0d;color:#eaeaea;font-family:-apple-system,system-ui,sans-serif"><div style="max-width:560px;margin:0 auto;padding:18px"><div style="color:#ffd35c;font-weight:700;font-size:17px;margin-bottom:10px">${esc(title)}</div>${inner}</div></body></html>`);
}

module.exports = async (req, res) => {
  const out = (s, p) => res.status(s).json(p), q = req.query || {}, on = v => v === '1' || v === 'true';

  // 인증 (기존 크론과 동일)
  const auth = (req.headers && req.headers['authorization']) || '', manual = q.secret || (req.headers && req.headers['x-publish-secret']);
  const cronOk = process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`;
  const manualOk = process.env.PUBLISH_SECRET && manual === process.env.PUBLISH_SECRET;
  if (!cronOk && !manualOk) return out(401, { ok: false, error: '인증 실패' });

  let lock = null;
  try {
    const { ymd: day, dow } = kst(), prog = await readProgress();

    if (on(q.list)) {
      const plan = planDates(prog), rows = EPS.map(e => { const h = prog.history.find(x => x.n === e.n); return `<tr><td style="padding:5px 10px 5px 0">${e.n}</td><td>${esc(e.name)}</td><td style="padding-left:12px;color:${h ? '#9be7ad' : '#8a8a90'}">${h ? h.date + ' 발행' : '예정 ' + plan[e.n]}</td></tr>`; }).join('');
      return html(res, `초성퀴즈 ${TOTAL}편 중 ${prog.nextIndex}편 발행`, `<table style="font-size:14px;border-collapse:collapse">${rows}</table>`);
    }
    if (on(q.dryrun)) {
      const item = EPS[Math.min(TOTAL, Math.max(1, parseInt(q.n, 10) || prog.nextIndex + 1)) - 1], imgs = await cards(item);
      return html(res, `미리 보기 · ${item.n}편 ${item.name} (발행 안 됨)`, imgs.map(c => `<img src="data:${c.type};base64,${c.buf.toString('base64')}" style="width:100%;border-radius:12px;margin-bottom:10px">`).join('') + `<pre style="white-space:pre-wrap;font:14px/1.6 inherit;background:#16161a;border-radius:12px;padding:14px">${esc(item.caption)}</pre>`);
    }

    if (prog.nextIndex >= TOTAL) return out(200, { ok: true, skipped: `${TOTAL}편을 모두 발행했습니다`, lastDate: prog.lastDate });
    if (day < DATA.start) return out(200, { ok: true, skipped: `${DATA.start}부터 시작합니다`, today: day });
    if (!DATA.days.includes(dow) && !(manualOk && on(q.force))) return out(200, { ok: true, skipped: '오늘은 초성퀴즈 발행일(월·금)이 아닙니다', today: day });
    if (prog.lastDate === day) return out(200, { ok: true, skipped: '오늘은 이미 발행했습니다', last: prog.history[prog.history.length - 1] });
    if (!process.env.IG_USER_ID || !process.env.IG_ACCESS_TOKEN) return out(500, { ok: false, error: 'IG_USER_ID/IG_ACCESS_TOKEN 환경변수가 없습니다' });

    lock = await takeLock(day); if (!lock.ok) return out(200, { ok: true, skipped: '다른 실행이 지금 발행하고 있습니다' });
    const item = EPS[prog.nextIndex]; let mediaId = null, note;
    try { mediaId = await findPosted(item); if (mediaId) note = '이미 올라가 있어 진도만 맞췄습니다'; } catch (e) { if (lock.stale) throw e; }   // 앞 실행이 중간에 죽었는데 확인도 안 되면 멈춘다
    if (!mediaId) mediaId = await publish(item, day);
    lock.keep = true;   // 올라갔으므로 오늘 표식은 남긴다
    const next = await saveProgress(prog, item, mediaId, day);
    return out(200, { ok: true, published: `${item.n}편 ${item.name}`, mediaId, note, next: EPS[next.nextIndex] ? `${next.nextIndex + 1}편 ${EPS[next.nextIndex].name}` : '모두 끝' });
  } catch (err) {
    if (lock && lock.ok && !lock.keep && !err.keepLock) await dropLock(lock);   // 실패했으면 9시 30분에 다시 할 수 있게 표식을 지운다
    return out(500, { ok: false, error: (err && err.message) ? err.message : String(err) });
  }
};
module.exports.quizDay = quizDay;
module.exports.seriesOn = seriesOn;
module.exports.planDates = planDates;
