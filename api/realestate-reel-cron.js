// api/realestate-reel-cron.js
// 탑뱅커 — 부동산 릴스 "예약 큐" 자동발행 (매주 목요일 오전 9시)  [@topbanker99]
//
// 하는 일:
//   - 큐(Blob: realestate-reels/queue.json)에서 아직 발행 안 된 첫 영상을 골라 릴스로 발행하고,
//     발행 완료 표시를 남긴다. 매주 목요일마다 하나씩 순서대로 올라가고, 다 나가면 조용히 멈춘다.
//
// 세 가지 동작(action):
//   1) (기본, cron)          큐에서 다음 영상 1개 발행
//   2) ?action=save  (POST)  업로드 페이지가 보낸 영상 목록을 큐에 등록 (이미 발행된 항목은 유지)
//   3) ?action=status (GET)  현재 등록/발행 상태 요약
//
// 인증(기존 크론과 동일):
//   - Vercel Cron: Authorization: Bearer ${CRON_SECRET}  (자동)
//   - 수동/브라우저: ?secret=${PUBLISH_SECRET}  또는 헤더 x-publish-secret
//
// 필요한 환경변수: IG_USER_ID, IG_ACCESS_TOKEN, PUBLISH_SECRET, CRON_SECRET, BLOB_READ_WRITE_TOKEN

const { put, list } = require('./blob-bundle.js');

const API_VERSION = 'v23.0';
const GRAPH = `https://graph.instagram.com/${API_VERSION}`;
const QUEUE_KEY = 'realestate-reels/queue.json';

function sendJson(res, status, payload) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-publish-secret');
  res.status(status).json(payload);
}

/* ───────── 큐 읽기/쓰기 (Blob) ───────── */
async function readQueue() {
  try {
    const { blobs } = await list({ prefix: QUEUE_KEY, token: process.env.BLOB_READ_WRITE_TOKEN });
    if (blobs && blobs.length) {
      const r = await fetch(blobs[0].url + '?t=' + Date.now());
      if (r.ok) return await r.json();
    }
  } catch (e) {}
  return null;
}
async function writeQueue(obj) {
  await put(QUEUE_KEY, JSON.stringify(obj), {
    access: 'public', contentType: 'application/json',
    addRandomSuffix: false, allowOverwrite: true,
    token: process.env.BLOB_READ_WRITE_TOKEN,
  });
}

/* ───────── 릴스 발행 (instagram-reel.js 와 동일한 흐름) ───────── */
async function publishReel(videoUrl, caption) {
  const IG_USER_ID = process.env.IG_USER_ID;
  const TOKEN = process.env.IG_ACCESS_TOKEN;

  // 1) 컨테이너 생성
  const rC = await fetch(`${GRAPH}/${IG_USER_ID}/media`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_type: 'REELS', video_url: videoUrl, caption: caption, access_token: TOKEN }),
  });
  const jC = await rC.json();
  if (!rC.ok || !jC.id) return { ok: false, step: '릴스 컨테이너 생성', error: (jC && jC.error) ? jC.error : jC };
  const creationId = jC.id;

  // 2) 처리 상태 폴링
  let statusCode = '';
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise(function (r) { setTimeout(r, 2500); });
    const rs = await fetch(`${GRAPH}/${creationId}?fields=status_code&access_token=${encodeURIComponent(TOKEN)}`);
    const js = await rs.json();
    statusCode = js.status_code || '';
    if (statusCode === 'FINISHED') break;
    if (statusCode === 'ERROR') return { ok: false, step: '영상 처리', error: '인스타그램이 영상 처리에 실패했습니다(ERROR). 영상 형식·길이를 확인하세요.' };
  }
  if (statusCode !== 'FINISHED') return { ok: false, step: '영상 처리', error: '처리 시간 초과. 다음 실행에서 다시 시도됩니다.' };

  // 3) 발행
  const rP = await fetch(`${GRAPH}/${IG_USER_ID}/media_publish`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ creation_id: creationId, access_token: TOKEN }),
  });
  const jP = await rP.json();
  if (!rP.ok || !jP.id) return { ok: false, step: '발행', error: (jP && jP.error) ? jP.error : jP };
  return { ok: true, mediaId: jP.id };
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-publish-secret');
    res.status(200).end(); return;
  }

  // 인증
  const auth = req.headers['authorization'] || '';
  const manual = (req.query && req.query.secret) || req.headers['x-publish-secret'];
  const cronOk = process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`;
  const manualOk = process.env.PUBLISH_SECRET && manual === process.env.PUBLISH_SECRET;
  if (!cronOk && !manualOk) { sendJson(res, 401, { ok: false, error: '인증 실패' }); return; }

  const action = (req.query && req.query.action) || '';

  try {
    /* ── 등록(save): 보낸 목록을 큐에 "이어붙이기" (파일명 기준 중복 방지 · 발행 이력 유지) ── */
    if (action === 'save') {
      if (!manualOk) { sendJson(res, 401, { ok: false, error: '등록은 비밀키(수동)로만 가능합니다.' }); return; }
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      body = body || {};
      const incoming = body.items;
      if (!Array.isArray(incoming) || !incoming.length) { sendJson(res, 400, { ok: false, error: '등록할 items가 없습니다.' }); return; }

      // 기존 큐를 읽어와, 파일명 기준으로 기존 뒤에 이어붙인다.
      //  - 이미 있는 영상(같은 파일명): 발행 이력 유지, 아직 미발행이면 최신 정보로 갱신
      //  - 처음 보는 영상: 새로 추가(번호 순으로 정렬해 큐 맨 뒤에)
      const prev = await readQueue();
      const existing = (prev && Array.isArray(prev.items)) ? prev.items.slice() : [];
      const byFile = {};
      existing.forEach(function (it) { if (it && it.file) byFile[it.file] = it; });

      const added = [];
      incoming.forEach(function (it, i) {
        const rec = {
          n: String(it.n != null ? it.n : (i + 1)),
          file: String(it.file || ''),
          term: String(it.term || ''),
          caption: String(it.caption || ''),
          url: String(it.url || ''),
          published: false, publishedAt: null, mediaId: null,
        };
        const ex = byFile[rec.file];
        if (ex) {
          ex.term = rec.term; ex.caption = rec.caption;
          if (!ex.published) ex.url = rec.url;   // 미발행이면 최신 업로드 URL로 갱신
        } else {
          added.push(rec);
        }
      });
      added.sort(function (a, b) { return (parseInt(a.n, 10) || 999) - (parseInt(b.n, 10) || 999); });
      const merged = existing.concat(added);

      await writeQueue({ items: merged, savedAt: new Date().toISOString() });
      sendJson(res, 200, { ok: true, saved: merged.length, added: added.length });
      return;
    }

    /* ── 상태(status) ── */
    if (action === 'status') {
      const q = await readQueue();
      const items = (q && Array.isArray(q.items)) ? q.items : [];
      const published = items.filter(function (it) { return it.published; }).length;
      const nextItem = items.find(function (it) { return !it.published; });
      sendJson(res, 200, {
        ok: true,
        total: items.length,
        published: published,
        remaining: items.length - published,
        next: nextItem ? nextItem.term : null,
        items: items.map(function (it) { return { n: it.n, term: it.term, published: !!it.published, publishedAt: it.publishedAt || null }; }),
      });
      return;
    }

    /* ── 기본: 다음 영상 1개 발행 (cron) ── */
    if (!process.env.IG_USER_ID || !process.env.IG_ACCESS_TOKEN) {
      sendJson(res, 500, { ok: false, error: '서버 설정 오류: IG_USER_ID 또는 IG_ACCESS_TOKEN 없음' }); return;
    }
    const q = await readQueue();
    const items = (q && Array.isArray(q.items)) ? q.items : [];
    if (!items.length) { sendJson(res, 200, { ok: true, message: '등록된 영상이 없습니다(큐 비어있음).' }); return; }

    const idx = items.findIndex(function (it) { return !it.published; });
    if (idx < 0) { sendJson(res, 200, { ok: true, message: '모든 영상 발행 완료.' }); return; }

    const item = items[idx];
    if (!item.url) { sendJson(res, 500, { ok: false, error: '영상 URL이 비어 있습니다: ' + item.term }); return; }

    const pub = await publishReel(item.url, item.caption);
    if (!pub.ok) { sendJson(res, 502, { ok: false, step: pub.step, error: pub.error, item: item.term }); return; }

    item.published = true;
    item.publishedAt = new Date().toISOString();
    item.mediaId = pub.mediaId;
    await writeQueue({ items: items, savedAt: (q && q.savedAt) || null, lastPublishedAt: item.publishedAt });

    sendJson(res, 200, {
      ok: true,
      published: item.term,
      mediaId: pub.mediaId,
      remaining: items.filter(function (it) { return !it.published; }).length,
    });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: (err && err.message) ? err.message : String(err) });
  }
};
