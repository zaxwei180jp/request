export const config = { runtime: 'edge' };

const NOTION_TOKEN   = process.env.NOTION_TOKEN;
const DB_REQ         = process.env.NOTION_DATABASE_ID;
// 自動去掉前後空白、換行、引號（貼上時常多帶）
const _cleanToken = t => String(t || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
const PRODUCT_TOKEN  = _cleanToken(process.env.NOTION_TOKEN_PRODUCT) || process.env.NOTION_TOKEN;
// 資料庫 ID：可以在 Vercel 環境變數設定，沒設定就用下面的預設值
const DB_SHIPTO      = process.env.NOTION_DB_SHIPTO  || '2fd5bfd83387803fbb46e3dca0ea739b';
const DB_PACK        = process.env.NOTION_DB_PACK    || '2fe5bfd83387801ebc35f492744f41e1';
const DB_FREIGHT     = process.env.NOTION_DB_FREIGHT || '3035bfd833878045bfedea25f1f5bab6';
const DB_PRODUCT     = process.env.NOTION_DB_PRODUCT || '413d80b35c5380abab3ddfd2b3fcbe26';   // 商品資料庫（2026/11 更換，在另一個帳號）
// 通行碼：Vercel 環境變數 APP_PASSCODE。有設定時，沒帶正確通行碼的請求一律拒絕
const APP_PASSCODE   = String(process.env.APP_PASSCODE || '').trim();
// 商品資料庫欄位名稱（用名稱對應，不寫死欄位 ID）
const PROD_F = { code: '商品編號', name: '商品名稱', price: '現場價錢', weight: '重量' };
const prodText = p => (p?.rich_text || p?.title || []).map(t => t.plain_text).join('').trim();
const _norm = n => String(n || '').replace(/\s/g, '');
// 依名稱找欄位（容忍前後或中間多了空白）
function prodProp(props, name) {
  if (!props) return undefined;
  if (props[name]) return props[name];
  const k = Object.keys(props).find(n => _norm(n) === _norm(name));
  return k ? props[k] : undefined;
}
// 讀新商品資料庫的欄位設定，找出「商品編號」的實際名稱與類型（快取）
let _prodSchema = null;
async function prodCodeFilter(code, exact) {
  if (!_prodSchema) {
    const r = await nFetch(`https://api.notion.com/v1/databases/${DB_PRODUCT}`, { headers: pHeaders() });
    const db = await r.json();
    if (db.object === 'error') throw new Error(`讀不到商品資料庫：${db.message}`);
    const k = Object.keys(db.properties || {}).find(n => _norm(n) === _norm(PROD_F.code));
    if (!k) throw new Error(`商品資料庫找不到「${PROD_F.code}」欄位，現有欄位：${Object.keys(db.properties || {}).join('、')}`);
    _prodSchema = { name: k, type: db.properties[k].type };
  }
  const { name, type } = _prodSchema;
  const t = type === 'title' ? 'title' : type === 'number' ? 'number' : 'rich_text';
  if (t === 'number') return { property: name, number: { equals: Number(code) || 0 } };
  return { property: name, [t]: exact ? { equals: code } : { contains: code } };
}
const prodPrice = p => Math.round(Number(p?.number) || 0);                 // 整數
const prodWeight = p => Math.round((Number(p?.number) || 0) * 100) / 100;  // 小數點第二位，四捨五入
const NOTION_VERSION = '2022-06-28';

const nHeaders = () => ({
  'Authorization': `Bearer ${NOTION_TOKEN}`,
  'Notion-Version': NOTION_VERSION,
  'Content-Type': 'application/json; charset=utf-8',
});
// 商品資料庫在另一個 Notion 帳號：用自己的 token（沒設定就沿用 NOTION_TOKEN）
const pHeaders = () => ({
  'Authorization': `Bearer ${PRODUCT_TOKEN}`,
  'Notion-Version': NOTION_VERSION,
  'Content-Type': 'application/json; charset=utf-8',
});

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-App-Pass',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });

// Fetch with retry on 429 rate limit
async function nFetch(url, opts, retries=3) {
  for (let i=0; i<retries; i++) {
    const res = await fetch(url, opts);
    if (res.status !== 429) return res;
    const wait = parseInt(res.headers.get('Retry-After')||'1') * 1000;
    await new Promise(r => setTimeout(r, wait || (i+1)*500));
  }
  return fetch(url, opts);
}

// ── Shared helpers ──────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * 更新多個頁面：每次最多 3 筆、每批至少間隔 1 秒（Notion 每秒約 3 次），
 * 被擋下或網路錯誤會重試，最後回傳失敗的頁面 ID，讓前端可以告訴使用者。
 * updates: [{ id, properties }]
 */
async function patchOne(u) {
  for (let i = 0; i < 4; i++) {
    try {
      const res = await nFetch(`https://api.notion.com/v1/pages/${u.id}`, {
        method: 'PATCH', headers: nHeaders(), body: JSON.stringify({ properties: u.properties }),
      });
      if (res.ok) return true;
      if (res.status === 400 || res.status === 404) return false;   // 資料本身有問題，重試也沒用
    } catch (e) {}
    await sleep(700 * (i + 1));
  }
  return false;
}
async function patchPagesSeq(updates) {
  const failed = [];
  for (let k = 0; k < updates.length; k += 3) {
    const t0 = Date.now();
    const batch = updates.slice(k, k + 3);
    const ok = await Promise.all(batch.map(patchOne));
    ok.forEach((v, i) => { if (!v) failed.push(batch[i].id); });
    const wait = 1000 - (Date.now() - t0);
    if (k + 3 < updates.length && wait > 0) await sleep(wait);
  }
  return failed;
}

// 讀資料庫欄位設定（快取）：用欄位 ID 找到欄位名稱，篩選時用名稱最穩
const _dbSchemaCache = {};
async function dbSchema(dbId) {
  if (!_dbSchemaCache[dbId]) {
    const res = await nFetch(`https://api.notion.com/v1/databases/${dbId}`, { headers: nHeaders() });
    const db = await res.json();
    if (db.object === 'error') throw new Error(db.message);
    _dbSchemaCache[dbId] = db.properties || {};
  }
  return _dbSchemaCache[dbId];
}
async function propName(dbId, id) {
  const props = await dbSchema(dbId);
  const dec = decodeURIComponent(id);
  if (id === 'title') return Object.keys(props).find(k => props[k].type === 'title');
  return Object.keys(props).find(k => props[k].id === id || decodeURIComponent(props[k].id) === dec);
}

/**
 * 新增前確認編號沒被用過（例如兩台手機同時新增）。
 * 被用過就自動往下跳一號，回傳實際可用的編號。
 */
async function uniqueTitle(dbId, title) {
  if (!title) return title;
  const tName = await propName(dbId, 'title');
  if (!tName) return title;
  const m = String(title).match(/^(.*?)(\d+)$/);
  let cur = title;
  for (let i = 0; i < 20; i++) {
    const res = await nFetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
      method: 'POST', headers: nHeaders(),
      body: JSON.stringify({ page_size: 1, filter: { property: tName, title: { equals: cur } } }),
    });
    const data = await res.json();
    if (!data.results || !data.results.length) return cur;
    if (!m) return cur;
    const n = parseInt(m[2]) + i + 1;
    cur = m[1] + String(n).padStart(m[2].length, '0');
  }
  return cur;
}

// Fetch all pages from a DB with pagination
// opts.filter：請 Notion 先篩選；opts.props：只讀這些欄位（欄位 ID），資料量小、速度快
async function queryAll(dbId, sorts = [{ timestamp: 'created_time', direction: 'descending' }], opts = {}) {
  let results = [], cursor;
  let qs = '';
  if (opts.props?.length) {
    qs = '?' + opts.props.map(id => 'filter_properties=' + encodeURIComponent(decodeURIComponent(id))).join('&');
  }
  while (true) {
    const body = { page_size: 100, sorts };
    if (opts.filter) body.filter = opts.filter;
    if (cursor) body.start_cursor = cursor;
    const res = await nFetch(`https://api.notion.com/v1/databases/${dbId}/query${qs}`, {
      method: 'POST', headers: nHeaders(), body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.results) {
      // 只讀部分欄位失敗時，改回讀全部欄位
      if (qs) return queryAll(dbId, sorts, { ...opts, props: null });
      throw new Error(data.message || 'Query failed');
    }
    // 保險：要的欄位有任何一個沒回來（Notion 不認得欄位 ID），改回讀全部欄位
    if (qs && !cursor && data.results.length) {
      const got = data.results[0].properties || {};
      const want = opts.props.filter(id => id !== 'title');
      if (want.length && !want.every(id => prop(got, id))) return queryAll(dbId, sorts, { ...opts, props: null });
    }
    results = results.concat(data.results);
    if (!data.has_more) break;
    cursor = data.next_cursor;
  }
  return results;
}

// Fetch a single page
async function fetchPage(id) {
  const res = await nFetch(`https://api.notion.com/v1/pages/${id}`, { headers: nHeaders() });
  return res.json();
}

/**
 * Notion 的「資料庫查詢」有時會晚幾分鐘才出現剛新增或剛修改的頁面，
 * 但「直接讀單一頁面」一定是最新的。
 * 網頁會把自己剛新增／修改／刪除過的頁面 ID 放在 ?fresh= 傳來，
 * 這裡逐頁直接讀取，補進或取代查詢結果；已刪除的就移除。
 * allowInsertOld=false 時（需求單分頁列表），只補進 2 天內建立的頁面，避免舊資料插到最上面。
 */
async function mergeFresh(results, url, dbId, allowInsertOld = true) {
  const ids = (url.searchParams.get('fresh') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 20);
  if (!ids.length) return results;
  const norm = id => String(id || '').replace(/-/g, '');
  const pages = await Promise.all(ids.map(id => fetchPage(id).catch(() => null)));
  const out = [...results];
  let inserted = false;
  for (const pg of pages) {
    if (!pg || pg.object !== 'page') continue;
    if (norm(pg.parent?.database_id) !== norm(dbId)) continue;   // 不是這個資料庫的頁面
    const idx = out.findIndex(x => norm(x.id) === norm(pg.id));
    if (pg.archived || pg.in_trash) { if (idx >= 0) out.splice(idx, 1); continue; }
    if (idx >= 0) { out[idx] = pg; continue; }
    const recent = Date.now() - new Date(pg.created_time).getTime() < 2 * 86400000;
    if (allowInsertOld || recent) { out.push(pg); inserted = true; }
  }
  if (inserted && !allowInsertOld) out.sort((a, b) => new Date(b.created_time) - new Date(a.created_time));
  return out;
}

// ── PJ條碼：依欄位名稱找（不寫死欄位 ID），依 Notion 欄位類型讀寫 ──
const BARCODE_NAME = 'PJ條碼';
function barcodeProp(props) {
  if (!props) return null;
  if (props[BARCODE_NAME]) return props[BARCODE_NAME];
  const k = Object.keys(props).find(n => n.replace(/\s/g, '').includes('條碼'));
  return k ? props[k] : null;
}
let _barcodeTypeCache = null;
async function barcodeWriteProp(value) {
  if (!_barcodeTypeCache) {
    const res = await nFetch(`https://api.notion.com/v1/databases/${DB_PACK}`, { headers: nHeaders() });
    const db  = await res.json();
    const bp  = barcodeProp(db.properties);
    _barcodeTypeCache = bp ? { id: bp.id, type: bp.type } : { id: null, type: null };
  }
  const { id, type } = _barcodeTypeCache;
  if (!id) return null;
  const v = String(value ?? '').trim();
  let prop = null;
  if (type === 'rich_text')    prop = { rich_text: v ? [{ text: { content: v } }] : [] };
  if (type === 'number')       prop = { number: v === '' ? null : Number(v) };
  if (type === 'url')          prop = { url: v || null };
  if (type === 'phone_number') prop = { phone_number: v || null };
  if (type === 'select')       prop = { select: v ? { name: v } : null };
  // 公式、彙總等唯讀欄位不寫入
  return prop ? { id: decodeURIComponent(id), prop } : null;
}

// Extract value from a Notion property
function val(prop) {
  if (!prop) return null;
  switch (prop.type) {
    case 'title':      return prop.title?.map(t => t.plain_text).join('') || '';
    case 'rich_text':  return prop.rich_text?.map(t => t.plain_text).join('') || '';
    case 'number':     return prop.number ?? 0;
    case 'select':     return prop.select?.name || '';
    case 'status':     return prop.status?.name || '';
    case 'date':       return prop.date?.start || '';
    case 'formula':    return prop.formula?.string ?? (prop.formula?.number ?? '');
    case 'rollup': {
      const r = prop.rollup;
      if (r?.type === 'number') return r.number ?? 0;
      if (r?.type === 'date')   return r.date?.start || '';
      const item = r?.array?.[0];
      if (!item) return '';
      if (item.type === 'date')       return item.date?.start || '';
      if (item.type === 'rich_text')  return item.rich_text?.map(t => t.plain_text).join('') || '';
      if (item.type === 'number')     return item.number ?? 0;
      return '';
    }
    case 'relation':   return prop.relation || [];
    case 'url':        return prop.url || '';
    case 'phone_number': return prop.phone_number || '';
    case 'email':      return prop.email || '';
    default:           return null;
  }
}

// Find property by ID (handles URL encoding)
function prop(props, id) {
  const dec = decodeURIComponent(id);
  return Object.values(props).find(v => v.id === id || v.id === dec || decodeURIComponent(v.id) === dec);
}

// Batch fetch pages and return id→data map
async function batchFetchPages(ids, mapper) {
  const map = {};
  // Validate UUID format before fetching
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  await Promise.all([...ids].filter(id => uuidRe.test(id)).map(async id => {
    try {
      const page = await fetchPage(id);
      map[id] = mapper(page);
    } catch { map[id] = null; }
  }));
  return map;
}

// Collect relation IDs from results by property ID
function collectRelIds(results, propId) {
  const ids = new Set();
  for (const page of results) {
    const p = prop(page.properties, propId);
    if (p?.relation?.length) p.relation.forEach(r => ids.add(r.id));
  }
  return ids;
}

// Fetch shipto info (shared across list and freight_list)
async function fetchShiptoMap(ids) {
  return batchFetchPages(ids, page => {
    const props = page.properties || {};
    const titleProp = Object.values(props).find(v => v.type === 'title');
    const nameProp  = Object.values(props).find(v => v.id === '~zOg');
    return {
      code: titleProp?.title?.map(t => t.plain_text).join('') || '',
      name: nameProp?.rich_text?.map(t => t.plain_text).join('') || '',
    };
  });
}

// ── Main handler ────────────────────────────────────────────────

export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const url    = new URL(req.url);
  const action = url.searchParams.get('action');

  // 通行碼檢查（有設定 APP_PASSCODE 才會啟用）
  if (APP_PASSCODE) {
    const given = String(req.headers.get('x-app-pass') || '').trim();
    if (given !== APP_PASSCODE) return json({ error: '需要通行碼', needPass: true }, 401);
  }
  if (action === 'ping') return json({ ok: true });

  try {

    // ── SCHEMA (cached 24h) ─────────────────────────────────────
    if (action === 'schema') {
      const res  = await fetch(`https://api.notion.com/v1/databases/${DB_REQ}`, { headers: nHeaders() });
      const data = await res.json();
      if (!data.properties) return json({ error: 'Schema error', detail: data }, 500);
      const ID_KEY = {
        'SAe%60':'商店','TtRR':'發貨客戶','ZFWL':'付款狀態',
        '%5Dyoq':'商品類型','_o~%7B':'購買屬性','ko~P':'發貨狀態','lA%3A_':'購買狀態',
      };
      const schema = {};
      for (const p of Object.values(data.properties)) {
        // Match both encoded and decoded IDs
        const key = ID_KEY[p.id] || ID_KEY[encodeURIComponent(p.id)];
        if (!key) continue;
        const type = p.type === 'select' ? 'select' : p.type === 'status' ? 'status' : null;
        if (type) schema[key] = { type, options: p[p.type].options.map(o => o.name) };
      }
      return new Response(JSON.stringify(schema), { headers: {
        ...cors, 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }});
    }

    // ── SHIPTO LIST ──────────────────────────────────────────────
    if (action === 'shipto_list') {
      const results = await queryAll(DB_SHIPTO, []);
      const list = results.map(page => {
        const props    = page.properties || {};
        const titleP   = Object.values(props).find(v => v.type === 'title');
        const nameP    = Object.values(props).find(v => v.id === '~zOg');
        const coShipP  = props['co_ship']  || Object.values(props).find(v => v.id === 'co_ship');
        const cusShipP = props['cus_ship'] || Object.values(props).find(v => v.id === 'cus_ship');
        const code     = titleP?.title?.map(t => t.plain_text).join('') || '';
        const name     = nameP?.rich_text?.map(t => t.plain_text).join('') || '';
        return {
          id: page.id,
          code,
          name,
          co_ship:  coShipP?.number  ?? null,
          cus_ship: cusShipP?.number ?? null,
        };
      }).filter(r => r.code);
      return json(list);
    }

    // ── REQ LIST STATS (全量，只取統計需要的欄位) ──────────────
    if (action === 'list_stats') {
      let results = [], cursor;
      while (true) {
        const body = {
          page_size: 100,
          sorts: [{ timestamp: 'created_time', direction: 'descending' }],
          // 只 filter properties 裡有 id 的欄位，減少回傳資料量
        };
        if (cursor) body.start_cursor = cursor;
        const pages = await queryAll(DB_REQ, body.sorts, { props: ['lA%3A_', 'ZFWL', 'ko~P', 'cECx', 'cAk%5C'] });
        const data = { results: pages, has_more: false };
        // 只保留統計需要的欄位
        for (const page of data.results) {
          const p = page.properties || {};
          const g = id => val(prop(p, id));
          results.push({
            buy:   g('lA%3A_') || '',
            pay:   g('ZFWL')   || '',
            ship:  g('ko~P')   || '',
            total: g('cECx')   || 0,
            quote: g('cAk\\')  || 0,
          });
        }
        if (!data.has_more) break;
        cursor = data.next_cursor;
      }
      // 計算統計
      const unstarted   = results.filter(r => r.buy === '未開始').length;
      const unpaidBase  = results.filter(r => r.pay === '未付款' && r.buy !== '缺貨' && r.buy !== '不購買');
      const collecting  = results.filter(r => r.ship === '集貨中').length;
      const unpaidAmt   = unpaidBase.reduce((s, r) => s + (Number(r.quote) || 0), 0);
      return json({
        total: results.length,
        unstarted,
        unpaid: unpaidBase.length,
        unpaidAmt,
        collecting,
      });
    }

    // ── REQ LIST ────────────────────────────────────────────────
    if (action === 'list') {
      const cursor    = url.searchParams.get('cursor') || undefined;
      const page_size = Math.min(parseInt(url.searchParams.get('limit') || '100'), 100);

      // Fetch one page of req results and full shipto DB in parallel
      const [reqRes, shiptoResults] = await Promise.all([
        nFetch(`https://api.notion.com/v1/databases/${DB_REQ}/query`, {
          method: 'POST', headers: nHeaders(),
          body: JSON.stringify({
            page_size,
            sorts: [{ timestamp: 'created_time', direction: 'descending' }],
            ...(cursor ? { start_cursor: cursor } : {}),
          }),
        }).then(r => r.json()),
        queryAll(DB_SHIPTO, []),
      ]);

      if (!reqRes.results) throw new Error(reqRes.message || 'Query failed');
      // 只在第一頁補上剛新增／修改的頁面
      const results = cursor ? reqRes.results : await mergeFresh(reqRes.results, url, DB_REQ, false);

      // Build shipto map from full DB (one query instead of N queries)
      const shiptoMap = {};
      for (const page of shiptoResults) {
        const props  = page.properties || {};
        const titleP = Object.values(props).find(v => v.type === 'title');
        const nameP  = Object.values(props).find(v => v.id === '~zOg');
        shiptoMap[page.id] = {
          code: titleP?.title?.map(t => t.plain_text).join('') || '',
          name: nameP?.rich_text?.map(t => t.plain_text).join('') || '',
        };
      }

      // Only fetch pack pages that are actually referenced
      const packIds = collectRelIds(results, 'R_%3D%3A');
      const packTitles = await batchFetchPages(packIds, page => {
        const titleP = Object.values(page.properties || {}).find(v => v.type === 'title');
        return { label: titleP?.title?.map(t => t.plain_text).join('') || '' };
      });

      const mapped = results.map(page => {
        const p = page.properties || {};
        const g = id => val(prop(p, id));
        const packRel   = prop(p, 'R_%3D%3A');
        const packIds_  = packRel?.relation || [];
        const shiptoRel = prop(p, 'QUXO');
        const shiptoIds_= shiptoRel?.relation || [];
        return {
          _pageId:    page.id,
          id:         g('yHX%7B') || Object.values(p).find(v => v.type==='title')?.title?.map(t => t.plain_text).join('') || page.id.slice(0,8),
          client:     g('A%3A%3Ei') || '',
          name:       g('Tcrm') || '',
          code:       g('%60AG%5B') || '',
          qty:        g('Poce') || 0,
          price:      g('UISe') || 0,
          quote:      g('cAk%5C') || 0,
          total:      g('cECx') || 0,
          shop:       g('SAe%60') || '',
          shipto:     shiptoIds_.map(r => shiptoMap[r.id]?.code || '').filter(Boolean).join(', '),
          shiptoName: shiptoIds_.map(r => shiptoMap[r.id]?.name || '').filter(Boolean).join(', '),
          type:       g('%5Dyoq') || '',
          attr:       g('_o~%7B') || '',
          submit:     g('uF%3AY') || '',
          done:       g('ExlH') || '',
          pay:        g('ZFWL') || '',
          ship:       g('ko~P') || '',
          buy:        g('lA%3A_') || '',
          estWeight:  g('%5ECer') || 0,
          twQuote:    g('X%3E%7BZ') || 0,
          pack:       packIds_.map(r => packTitles[r.id]?.label || '').filter(Boolean).join(', '),
          _packIds:   packIds_.map(r => r.id),
        };
      });
      return json({
        records:     mapped,
        has_more:    reqRes.has_more || false,
        next_cursor: reqRes.next_cursor || null,
      });
    }

    // ── REQ CREATE ──────────────────────────────────────────────
    if (action === 'create') {
      const body = await req.json();
      const asked = body.notionId;
      if (body.notionId) body.notionId = await uniqueTitle(DB_REQ, body.notionId);
      const props = reqToProps(body);
      const res  = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST', headers: nHeaders(),
        body: JSON.stringify({ parent: { database_id: DB_REQ }, properties: props }),
      });
      const data = await res.json();
      if (data.object === 'error') return json({ error: data.message }, 500);
      return json({ ok: true, id: data.id, number: body.notionId, renamed: body.notionId !== asked });
    }

    // ── REQ UPDATE ──────────────────────────────────────────────
    if (action === 'update') {
      const pageId = url.searchParams.get('id');
      const body   = await req.json();
      const res    = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
        method: 'PATCH', headers: nHeaders(),
        body: JSON.stringify({ properties: reqToProps(body) }),
      });
      const data = await res.json();
      if (data.object === 'error') return json({ error: data.message }, 500);
      return json({ ok: true });
    }

    // ── REQ DELETE ──────────────────────────────────────────────
    if (action === 'delete') {
      const pageId = url.searchParams.get('id');
      const delRes = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
        method: 'PATCH', headers: nHeaders(),
        body: JSON.stringify({ archived: true }),
      });
      if (!delRes.ok) {
        const errData = await delRes.json().catch(() => ({}));
        return json({ ok: false, error: errData.message || `Notion error ${delRes.status}` }, 500);
      }
      return json({ ok: true });
    }

    // ── UNLINKED REQS (for pack create) ─────────────────────────
    // ── REQS BY IDS（出貨單詳細頁顯示已關聯需求單用）────────────
    if (action === 'reqs_by_ids') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean);
      const map = await batchFetchPages(new Set(ids), page => {
        const props = page.properties || {};
        const titleP  = Object.values(props).find(v => v.type === 'title');
        const nameP   = Object.values(props).find(v => v.id === 'Tcrm');
        const clientP = Object.values(props).find(v => v.id === 'A%3A%3Ei');
        const weightP = Object.values(props).find(v => v.id === '%5ECer');
        return {
          id:        page.id,
          label:     titleP?.title?.map(t => t.plain_text).join('') || page.id.slice(0,8),
          name:      nameP?.rich_text?.map(t => t.plain_text).join('') || '',
          client:    clientP?.rich_text?.map(t => t.plain_text).join('') || '',
          estWeight: weightP?.number ?? 0,
        };
      });
      return json(ids.map(id => map[id]).filter(Boolean));
    }

    if (action === 'unlinked_reqs') {
      const [relName, shipName] = await Promise.all([propName(DB_REQ, 'R_%3D%3A'), propName(DB_REQ, 'ko~P')]);
      const results = await queryAll(DB_REQ, undefined, relName && shipName ? { filter: { and: [
        { property: relName, relation: { is_empty: true } },
        { property: shipName, status: { equals: '集貨中' } },
      ] } } : {});
      const unlinked = results.filter(page => {
        const p = prop(page.properties, 'R_%3D%3A');
        return !p?.relation?.length;
      }).map(page => {
        const props = page.properties || {};
        const titleP  = Object.values(props).find(v => v.type === 'title');
        const nameP   = Object.values(props).find(v => v.id === 'Tcrm');
        const clientP = Object.values(props).find(v => v.id === 'A%3A%3Ei');
        const shipP    = Object.values(props).find(v => v.id === 'ko~P');
        const weightP  = Object.values(props).find(v => v.id === '%5ECer');
        return {
          id:        page.id,
          label:     titleP?.title?.map(t => t.plain_text).join('') || page.id.slice(0,8),
          name:      nameP?.rich_text?.map(t => t.plain_text).join('') || '',
          client:    clientP?.rich_text?.map(t => t.plain_text).join('') || '',
          ship:      shipP?.status?.name || '',
          estWeight: weightP?.number ?? 0,
        };
      });
      return json(unlinked);
    }

    // ── PACK SCHEMA ──────────────────────────────────────────────
    if (action === 'pack_schema') {
      const res  = await fetch(`https://api.notion.com/v1/databases/${DB_PACK}`, { headers: nHeaders() });
      const data = await res.json();
      if (!data.properties) return json({ error: 'Schema error' }, 500);
      const schema = {};
      for (const p of Object.values(data.properties)) {
        if (p.type === 'status') {
          const key = { 'm%7CyI':'封箱狀態','yQKS':'發貨狀態' }[p.id];
          if (key) schema[key] = { type:'status', options: p.status.options.map(o => o.name) };
        }
      }
      return new Response(JSON.stringify(schema), { headers: {
        ...cors, 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      }});
    }

    // ── PACK LIST ───────────────────────────────────────────────
    if (action === 'pack_list') {
      const results = await mergeFresh(await queryAll(DB_PACK, []), url, DB_PACK);  // no sort to avoid timeout
      return json(results.map(page => {
        const p   = page.properties || {};
        const g   = id => val(prop(p, id));
        const rel = prop(p, 'z%7D_K')?.relation || [];
        // Return req page IDs - frontend will resolve labels from cached req data
        return {
          _pageId:  page.id,
          id:       g('title'),
          box:      g('llSb'),
          weight:   g('uStz'),
          seal:     g('m%7CyI'),
          ship:     g('yQKS'),
          arrive:   g('%5B~Wz'),
          note:      g('FuLG'),
          shipDate:  g('tH%5C%5D'),
          barcode:   (bp => bp?.type === 'number' ? String(bp.number ?? '') : String(val(bp) ?? ''))(barcodeProp(p)),
          reqIds:    rel.map(r => r.id),
          reqCount:  rel.length,
        };
      }));
    }

    // ── PACK DETAIL (single pack with estWeight) ────────────────
    if (action === 'pack_detail') {
      const pageId = url.searchParams.get('id');
      const page = await fetchPage(pageId);
      if (page.object === 'error') return json({ error: page.message }, 500);
      const p = page.properties || {};
      const g = id => val(prop(p, id));
      const rel = prop(p, 'z%7D_K')?.relation || [];
      // Fetch req pages for estWeight
      const reqPages = await batchFetchPages(new Set(rel.map(r=>r.id)), pg => {
        const props = pg.properties || {};
        const titleP  = Object.values(props).find(v => v.type === 'title');
        const clientP = Object.values(props).find(v => v.id === 'A%3A%3Ei');
        const weightP = Object.values(props).find(v => v.id === '%5ECer');
        return {
          label:     titleP?.title?.map(t => t.plain_text).join('') || '',
          client:    clientP?.rich_text?.map(t => t.plain_text).join('') || '',
          estWeight: weightP?.number ?? 0,
        };
      });
      const reqs      = rel.map(r => reqPages[r.id]?.label || '').filter(Boolean);
      const clients   = [...new Set(rel.map(r => reqPages[r.id]?.client || '').filter(Boolean))];
      const estWeight = rel.reduce((s,r) => s + (reqPages[r.id]?.estWeight || 0), 0);
      return json({
        _pageId:   page.id,
        id:        g('title'),
        box:       g('llSb'),
        weight:    g('uStz'),
        seal:      g('m%7CyI'),
        ship:      g('yQKS'),
        arrive:    g('%5B~Wz'),
        note:      g('FuLG'),
        reqs,
        clients,
        estWeight: Math.round(estWeight * 10) / 10,
        reqCount:  rel.length,
      });
    }

    // ── PACK UPDATE ──────────────────────────────────────────────
    if (action === 'pack_update') {
      const pageId = url.searchParams.get('id');
      const body   = await req.json();
      const props  = {};
      if (body.box    !== undefined) props['llSb']     = { rich_text: [{ text: { content: body.box || '' } }] };
      if (body.barcode !== undefined) { const b = await barcodeWriteProp(body.barcode); if (b) props[b.id] = b.prop; }
      if (body.weight !== undefined) props['uStz']     = { number: Number(body.weight) || 0 };
      if (body.seal)                 props['m|yI']     = { status: { name: body.seal } };
      if (body.ship)                 props['yQKS']     = { status: { name: body.ship } };
      if (body.arrive   !== undefined) props['[~Wz']     = { date: body.arrive ? { start: body.arrive } : null };
      if (body.note     !== undefined) props['FuLG']      = { rich_text: [{ text: { content: body.note || '' } }] };
      if (body.shipDate !== undefined) props['tH%5C%5D'] = { date: body.shipDate ? { start: body.shipDate } : null };
      const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
        method: 'PATCH', headers: nHeaders(), body: JSON.stringify({ properties: props }),
      });
      const data = await res.json();
      if (data.object === 'error') return json({ error: data.message }, 500);

      // 發貨狀態改成「完成」時，把關聯的需求單發貨狀態也改成「完成」
      let failed = [];
      if (body.ship === '完成' && body.reqIds?.length) {
        failed = await patchPagesSeq(body.reqIds.map(id => ({ id, properties: { 'ko~P': { status: { name: '完成' } } } })));
      }

      return json({ ok: true, failed });
    }

    // ── PACK CREATE ──────────────────────────────────────────────
    if (action === 'pack_create') {
      const body  = await req.json();
      const asked = body.packId;
      if (body.packId) body.packId = await uniqueTitle(DB_PACK, body.packId);
      const props = {};
      if (body.packId)          props['title']  = { title: [{ text: { content: body.packId } }] };
      if (body.box)             props['llSb']   = { rich_text: [{ text: { content: body.box } }] };
      if (body.barcode)         { const b = await barcodeWriteProp(body.barcode); if (b) props[b.id] = b.prop; }
      if (body.weight)          props['uStz']   = { number: Number(body.weight) || 0 };
      if (body.seal)            props['m|yI']   = { status: { name: body.seal } };
      if (body.ship)            props['yQKS']   = { status: { name: body.ship } };
      if (body.arrive)          props['[~Wz']   = { date: { start: body.arrive } };
      if (body.note)             props['FuLG']      = { rich_text: [{ text: { content: body.note } }] };
      if (body.shipDate)         props['tH%5C%5D'] = { date: { start: body.shipDate } };
      if (body.reqPageIds?.length) props['z}_K'] = { relation: body.reqPageIds.map(id => ({ id })) };
      const res = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST', headers: nHeaders(),
        body: JSON.stringify({ parent: { database_id: DB_PACK }, properties: props }),
      });
      const packPage = await res.json();
      if (packPage.object === 'error') return json({ error: packPage.message }, 500);
      // Write back to req pages: set pack relation + 發貨狀態 → 已出貨
      let failed = [];
      if (body.reqPageIds?.length) {
        failed = await patchPagesSeq(body.reqPageIds.map(id => ({ id, properties: {
          'R_%3D%3A': { relation: [{ id: packPage.id }] },
          'ko~P': { status: { name: '已出貨' } },
        } })));
      }
      return json({ ok: true, id: packPage.id, number: body.packId, renamed: body.packId !== asked, failed });
    }

    // ── PACK UPDATE REQS ─────────────────────────────────────────
    if (action === 'pack_update_reqs') {
      const pageId = url.searchParams.get('id');
      const body = await req.json();
      const { reqIds, addedIds, removedIds, packId } = body;

      // 出貨單本身的需求單清單
      const r0 = await nFetch(`https://api.notion.com/v1/pages/${pageId}`, {
        method: 'PATCH', headers: nHeaders(),
        body: JSON.stringify({ properties: { 'z}_K': { relation: reqIds.map(id=>({id})) } } }),
      });
      if (!r0.ok) { const e = await r0.json().catch(() => ({})); return json({ error: e.message || '更新出貨單失敗' }, 500); }

      // 新加入的：連到這張出貨單、改成已出貨；被移除的：拿掉連結、改回集貨中
      const failed = await patchPagesSeq([
        ...(addedIds || []).map(id => ({ id, properties: {
          'R_%3D%3A': { relation: [{ id: packId || pageId }] },
          'ko~P': { status: { name: '已出貨' } },
        } })),
        ...(removedIds || []).map(id => ({ id, properties: {
          'R_%3D%3A': { relation: [] },
          'ko~P': { status: { name: '集貨中' } },
        } })),
      ]);

      return json({ ok: true, failed });
    }

    // ── UNLINKED PACKS (for freight create) ─────────────────────
    if (action === 'unlinked_packs') {
      const [packs, freightResults] = await Promise.all([
        queryAll(DB_PACK),
        queryAll(DB_FREIGHT),
      ]);
      const linkedPackIds = new Set();
      for (const page of freightResults) {
        const p = prop(page.properties, 'Dj%7Dq');
        if (p?.relation?.length) p.relation.forEach(r => linkedPackIds.add(r.id));
      }
      const unlinked = packs.filter(p => !linkedPackIds.has(p.id)).map(page => {
        const props  = page.properties || {};
        const titleP = Object.values(props).find(v => v.type === 'title');
        const boxP   = Object.values(props).find(v => v.id === 'llSb');
        return {
          id:    page.id,
          label: titleP?.title?.map(t => t.plain_text).join('') || '',
          box:   boxP?.rich_text?.map(t => t.plain_text).join('') || '',
        };
      }).filter(r => r.label);
      return json(unlinked);
    }

    // ── FREIGHT SCHEMA ───────────────────────────────────────────
    if (action === 'freight_schema') {
      const res  = await fetch(`https://api.notion.com/v1/databases/${DB_FREIGHT}`, { headers: nHeaders() });
      const data = await res.json();
      if (!data.properties) return json({ error: 'Schema error' }, 500);
      const schema = {};
      for (const p of Object.values(data.properties)) {
        const key = { 'EmmN':'公司狀態','NInZ':'客戶狀態' }[p.id];
        if (key && p.type === 'select') schema[key] = { type:'select', options: p.select.options.map(o => o.name) };
      }
      return new Response(JSON.stringify(schema), { headers: {
        ...cors, 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      }});
    }

    // ── FREIGHT LIST ─────────────────────────────────────────────
    if (action === 'freight_list') {
      const results = await mergeFresh(await queryAll(DB_FREIGHT), url, DB_FREIGHT);

      // Fetch full shipto DB + pack pages in parallel
      const packRelIds = collectRelIds(results, 'Dj%7Dq');
      const [shiptoResultsF, packTitleMap] = await Promise.all([
        queryAll(DB_SHIPTO, []),
        batchFetchPages(packRelIds, page => {
          const titleP = Object.values(page.properties || {}).find(v => v.type === 'title');
          return { label: titleP?.title?.map(t => t.plain_text).join('') || '' };
        }),
      ]);

      // Build client map from full shipto DB
      const clientMap = {};
      for (const page of shiptoResultsF) {
        const props  = page.properties || {};
        const titleP = Object.values(props).find(v => v.type === 'title');
        const nameP  = Object.values(props).find(v => v.id === '~zOg');
        clientMap[page.id] = {
          code: titleP?.title?.map(t => t.plain_text).join('') || '',
          name: nameP?.rich_text?.map(t => t.plain_text).join('') || '',
        };
      }

      return json(results.map(page => {
        const p = page.properties || {};
        const g = id => val(prop(p, id));
        const clientRel = prop(p, 'mar%5B')?.relation || [];
        const packRel   = prop(p, 'Dj%7Dq')?.relation  || [];
        return {
          _pageId:       page.id,
          id:            g('title'),
          pack:          packRel.map(r => packTitleMap[r.id]?.label || '').filter(Boolean).join(', '),
          pjBox:         g('E%3BJR'),
          weight:        g('%7CHtj'),
          companyPrice:  g('%3DMBG'),
          clientPrice:   g('OWfD'),
          companyAmount: g('xmsH'),
          clientAmount:  g('ecPw'),
          diff:          g('%3FZZO'),
          companyStatus: g('EmmN'),
          clientStatus:  g('NInZ'),
          note:          g('MfK%60'),
          weightDiff:    g('hVw%60'),
          date:          g('JEQR'),
          clientCode:    clientRel.map(r => clientMap[r.id]?.code || '').filter(Boolean).join(', '),
          clientName:    clientRel.map(r => clientMap[r.id]?.name || '').filter(Boolean).join(', '),
        };
      }));
    }

    // ── FREIGHT STATEMENT（給客人的出貨明細＋運費，只回傳客人可以看的資料）──
    if (action === 'freight_statement') {
      const id = url.searchParams.get('id');
      if (!id) return json({ error: '缺少運費 ID' }, 400);
      const fp = await fetchPage(id);
      if (fp.object !== 'page') return json({ error: '找不到這筆運費' }, 404);
      const p = fp.properties || {};
      const g = k => val(prop(p, k));
      const packIds   = (prop(p, 'Dj%7Dq')?.relation || []).map(r => r.id);
      const clientIds = (prop(p, 'mar%5B')?.relation || []).map(r => r.id);
      const [packPages, clientPages] = await Promise.all([
        Promise.all(packIds.map(x => fetchPage(x).catch(() => null))),
        Promise.all(clientIds.map(x => fetchPage(x).catch(() => null))),
      ]);
      const titleOf = pg => Object.values(pg?.properties || {}).find(v => v.type === 'title')?.title?.map(t => t.plain_text).join('') || '';
      const clients = clientPages.filter(x => x?.object === 'page').map(pg => ({
        id: pg.id,
        code: titleOf(pg),
        name: Object.values(pg.properties || {}).find(v => v.id === '~zOg')?.rich_text?.map(t => t.plain_text).join('') || '',
      }));
      const packs = packPages.filter(x => x?.object === 'page').map(pg => {
        const pp = pg.properties || {};
        const gg = k => val(prop(pp, k));
        return {
          id: titleOf(pg),
          box: gg('llSb') || '',
          shipDate: gg('tH%5C%5D') || '',
          arrive: gg('%5B~Wz') || '',
          reqIds: (prop(pp, 'z%7D_K')?.relation || []).map(r => r.id),
        };
      });
      // 出貨單裡的需求單
      const reqIds = [...new Set(packs.flatMap(x => x.reqIds))];
      const reqMap = await batchFetchPages(new Set(reqIds), pg => {
        const rp = pg.properties || {};
        const gg = k => val(prop(rp, k));
        return {
          id: pg.id,
          label: titleOf(pg),
          name: gg('Tcrm') || '',
          qty: Number(gg('Poce')) || 0,
          shiptoIds: (prop(rp, 'QUXO')?.relation || []).map(r => r.id),
        };
      });
      let items = reqIds.map(x => reqMap[x]).filter(Boolean);
      // 同一箱有其他客人的商品時，只留這位客人的（需求單沒填發貨客戶的照樣列出）
      const cset = new Set(clientIds);
      const mine = items.filter(r => !r.shiptoIds.length || r.shiptoIds.some(x => cset.has(x)));
      const others = items.length - mine.length;
      if (cset.size && mine.length) items = mine;
      const num = s => parseInt(String(s).replace(/\D/g, '')) || 0;
      items.sort((a, b) => num(a.label) - num(b.label));
      return json({
        freight: {
          id: g('title') || '',
          date: g('JEQR') || '',
          weight: Number(g('%7CHtj')) || 0,
          clientPrice: Number(g('OWfD')) || 0,
          clientAmount: Number(g('ecPw')) || 0,
          clientStatus: g('NInZ') || '',
          pjBox: g('E%3BJR') || '',
        },
        clients,
        packs: packs.map(({ reqIds, ...x }) => x),
        items: items.map(({ shiptoIds, ...x }) => x),
        hiddenOthers: cset.size && mine.length ? others : 0,
      });
    }

    // ── FREIGHT UPDATE ───────────────────────────────────────────
    if (action === 'freight_update') {
      const pageId = url.searchParams.get('id');
      const body   = await req.json();
      const props  = {};
      if (body.companyPrice  !== undefined) props['%3DMBG']   = { number: Number(body.companyPrice) || 0 };
      if (body.clientPrice   !== undefined) props['OWfD']     = { number: Number(body.clientPrice)  || 0 };
      if (body.companyStatus)               props['EmmN']     = { select: { name: body.companyStatus } };
      if (body.clientStatus)                props['NInZ']     = { select: { name: body.clientStatus  } };
      if (body.note          !== undefined) props['MfK%60']   = { rich_text: [{ text: { content: body.note || '' } }] };
      if (body.weightDiff    !== undefined) props['hVw%60']   = { rich_text: [{ text: { content: body.weightDiff || '' } }] };
      const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
        method: 'PATCH', headers: nHeaders(), body: JSON.stringify({ properties: props }),
      });
      const data = await res.json();
      if (data.object === 'error') return json({ error: data.message }, 500);
      return json({ ok: true });
    }

    // ── FREIGHT CREATE ───────────────────────────────────────────
    if (action === 'freight_create') {
      const body  = await req.json();
      const asked = body.freightId;
      if (body.freightId) body.freightId = await uniqueTitle(DB_FREIGHT, body.freightId);
      const props = {};
      if (body.freightId)    props['title']    = { title: [{ text: { content: body.freightId } }] };
      if (body.packPageId)   props['Dj}q']     = { relation: [{ id: body.packPageId }] };
      if (body.clientPageId) props['mar[']     = { relation: [{ id: body.clientPageId }] };
      if (body.companyPrice !== undefined) props['%3DMBG'] = { number: Number(body.companyPrice) || 0 };
      if (body.clientPrice  !== undefined) props['OWfD']   = { number: Number(body.clientPrice)  || 0 };
      if (body.companyStatus) props['EmmN']    = { select: { name: body.companyStatus } };
      if (body.clientStatus)  props['NInZ']    = { select: { name: body.clientStatus  } };
      if (body.note)          props['MfK%60']  = { rich_text: [{ text: { content: body.note } }] };
      if (body.weightDiff)    props['hVw%60']  = { rich_text: [{ text: { content: body.weightDiff } }] };
      const res = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST', headers: nHeaders(),
        body: JSON.stringify({ parent: { database_id: DB_FREIGHT }, properties: props }),
      });
      const data = await res.json();
      if (data.object === 'error') return json({ error: data.message }, 500);
      return json({ ok: true, id: data.id, number: body.freightId, renamed: body.freightId !== asked });
    }

    // ── REQ UNPAID（匯出未付款清單：讀全部需求單，不受列表只載入 100 筆的限制）──
    if (action === 'req_unpaid') {
      const payName = await propName(DB_REQ, 'ZFWL');
      const base = await queryAll(DB_REQ, undefined, payName ? { filter: { property: payName, status: { equals: '未付款' } } } : {});
      const pages = await mergeFresh(base, url, DB_REQ);
      const out = [];
      for (const page of pages) {
        const p = page.properties || {};
        const g = id => val(prop(p, id));
        const pay = g('ZFWL') || '';
        if (pay !== '未付款') continue;
        out.push({
          _pageId: page.id,
          id:      g('yHX%7B') || Object.values(p).find(v => v.type === 'title')?.title?.map(t => t.plain_text).join('') || '',
          client:  g('A%3A%3Ei') || '',
          name:    g('Tcrm') || '',
          code:    g('%60AG%5B') || '',
          shop:    g('SAe%60') || '',
          qty:     g('Poce') || 0,
          quote:   g('cAk%5C') || 0,
          twQuote: g('X%3E%7BZ') || 0,
          buy:     g('lA%3A_') || '',
          pay,
          ship:    g('ko~P') || '',
          submit:  g('uF%3AY') || '',
          created: page.created_time,
        });
      }
      return json(out);
    }

    // ── STATS ALL（統計頁：一次讀全部需求單／出貨單／運費的精簡欄位）──
    if (action === 'stats_all') {
      const [reqPages, packPages, freightPages, shiptoPages] = await Promise.all([
        queryAll(DB_REQ, undefined, { props: ['uF%3AY', 'A%3A%3Ei', '%5Dyoq', 'SAe%60', 'cAk%5C', 'X%3E%7BZ', 'lA%3A_', 'ZFWL', 'ko~P'] }),
        queryAll(DB_PACK, [], { props: ['tH%5C%5D', 'uStz'] }),
        queryAll(DB_FREIGHT, undefined, { props: ['JEQR', 'mar%5B', 'xmsH', 'ecPw', '%3FZZO', '%7CHtj', 'EmmN', 'NInZ'] }),
        queryAll(DB_SHIPTO, []),
      ]);
      const day = v => (v || '').slice(0, 10);
      const clientMap = {};
      shiptoPages.forEach(pg => {
        const p = pg.properties || {};
        const t = Object.values(p).find(v => v.type === 'title');
        const n = Object.values(p).find(v => v.id === '~zOg');
        clientMap[pg.id] = n?.rich_text?.map(t => t.plain_text).join('') || t?.title?.map(t => t.plain_text).join('') || '';
      });
      const reqs = reqPages.map(page => {
        const p = page.properties || {};
        const g = id => val(prop(p, id));
        return {
          date:    day(g('uF%3AY')) || day(page.created_time),   // 提交日，沒填就用建立日
          client:  g('A%3A%3Ei') || '',
          type:    g('%5Dyoq')   || '',
          shop:    g('SAe%60')   || '',
          quote:   Number(g('cAk%5C')) || 0,
          twQuote: Number(g('X%3E%7BZ')) || 0,
          buy:     g('lA%3A_') || '',
          pay:     g('ZFWL')   || '',
          ship:    g('ko~P')   || '',
        };
      });
      const packs = packPages.map(page => {
        const p = page.properties || {};
        const g = id => val(prop(p, id));
        return { date: day(g('tH%5C%5D')), weight: Number(g('uStz')) || 0 };   // 出貨日期
      });
      const freights = freightPages.map(page => {
        const p = page.properties || {};
        const g = id => val(prop(p, id));
        const rel = prop(p, 'mar%5B')?.relation || [];
        return {
          date:          day(g('JEQR')) || day(page.created_time),
          client:        rel.map(r => clientMap[r.id] || '').filter(Boolean).join(', '),
          companyAmount: Number(g('xmsH')) || 0,
          clientAmount:  Number(g('ecPw')) || 0,
          diff:          Number(g('%3FZZO')) || 0,
          weight:        Number(g('%7CHtj')) || 0,
          companyStatus: g('EmmN') || '',
          clientStatus:  g('NInZ') || '',
        };
      });
      return json({ reqs, packs, freights, at: new Date().toISOString() });
    }

    // ── PRODUCT SEARCH ──────────────────────────────────────────
    if (action === 'product_search') {
      const code = url.searchParams.get('code') || '';
      if (!code) return json([]);
      // 依新商品資料庫的「商品編號」（文字欄）搜尋
      let filter;
      try { filter = await prodCodeFilter(code, false); }
      catch (e) { return json({ error: e.message }, 500); }
      const res = await nFetch(`https://api.notion.com/v1/databases/${DB_PRODUCT}/query`, {
        method: 'POST', headers: pHeaders(),
        body: JSON.stringify({ page_size: 5, filter }),
      });
      const data = await res.json();
      if (!data.results) return json({ error: `商品資料庫查詢失敗：${data.message || '未知錯誤'}` }, 500);
      const results = data.results.map(page => {
        const props  = page.properties || {};
        return {
          code:   prodText(prodProp(props, PROD_F.code)),
          name:   prodText(prodProp(props, PROD_F.name)),
          price:  prodPrice(prodProp(props, PROD_F.price)),
          weight: prodWeight(prodProp(props, PROD_F.weight)),
        };
      }).filter(r => r.code);
      return json(results);
    }

    // ── DB STATS ─────────────────────────────────────────────────
    if (action === 'db_stats') {
      const results = await queryAll(DB_REQ);
      const ids = results.map(page => {
        const props = page.properties || {};
        const titleP = Object.values(props).find(v => v.type === 'title');
        const displayP = Object.values(props).find(v => v.id === 'yHX%7B');
        return displayP?.formula?.string || titleP?.title?.map(t => t.plain_text).join('') || '';
      }).filter(Boolean);
      // Find RE numbers
      const nums = ids.map(id => { const m = id.match(/^RE(\d+)$/i); return m ? parseInt(m[1]) : null; }).filter(n => n !== null).sort((a,b)=>a-b);
      const max = nums.length ? Math.max(...nums) : 0;
      const missing = [];
      for (let i = 1; i <= max; i++) { if (!nums.includes(i)) missing.push(`RE${i}`); }
      return json({ total: results.length, maxId: `RE${max}`, idCount: nums.length, missing });
    }

    // ── BATCH FILL EST WEIGHT ───────────────────────────────────
    if (action === 'batch_fill_weight') {
      // 1. Get all req pages missing estWeight
      const results = await queryAll(DB_REQ);
      const needsFill = results.filter(page => {
        const props = page.properties || {};
        const weightP = Object.values(props).find(v => v.id === '%5ECer');
        const codeP   = Object.values(props).find(v => v.id === '%60AG%5B');
        const hasWeight = weightP?.number > 0;
        const hasCode   = codeP?.rich_text?.map(t => t.plain_text).join('');
        return hasCode && !hasWeight;
      });

      if (!needsFill.length) return json({ ok: true, updated: 0, message: '沒有需要補齊的資料' });

      // 2. Get unique codes
      const codeMap = {}; // code -> { weight }
      const codes = [...new Set(needsFill.map(page => {
        const codeP = Object.values(page.properties).find(v => v.id === '%60AG%5B');
        return codeP?.rich_text?.map(t => t.plain_text).join('') || '';
      }).filter(Boolean))];

      // 3. Query product DB for each code
      await Promise.all(codes.map(async code => {
        try {
          const res = await nFetch(`https://api.notion.com/v1/databases/${DB_PRODUCT}/query`, {
            method: 'POST', headers: pHeaders(),
            body: JSON.stringify({ page_size: 1, filter: await prodCodeFilter(code, true) }),
          });
          const data = await res.json();
          const page = data.results?.[0];
          if (page) {
            codeMap[code] = prodWeight(prodProp(page.properties, PROD_F.weight));
          }
        } catch(e) { codeMap[code] = 0; }
      }));

      // 4. Update each req page
      let updated = 0, skipped = 0;
      const todo = [];
      needsFill.forEach(page => {
        const props = page.properties || {};
        const codeP  = Object.values(props).find(v => v.id === '%60AG%5B');
        const qtyP   = Object.values(props).find(v => v.id === 'Poce');
        const code   = codeP?.rich_text?.map(t => t.plain_text).join('') || '';
        const qty    = qtyP?.number ?? 1;
        const unitW  = codeMap[code] ?? 0;
        if (!unitW) { skipped++; return; }
        todo.push({ id: page.id, properties: { '%5ECer': { number: Math.round(unitW * qty * 100) / 100 } } });
      });
      const MAX = 45;   // 一次最多補 45 筆，避免超過 Vercel 的時間限制；剩下的再按一次
      const now = todo.slice(0, MAX);
      const failed = await patchPagesSeq(now);
      updated = now.length - failed.length; skipped += failed.length;
      const remaining = todo.length - now.length;
      return json({ ok: true, updated, skipped, remaining, total: needsFill.length,
        message: remaining ? `已補 ${updated} 筆，還有 ${remaining} 筆，請再執行一次` : undefined });
    }

    return json({ error: 'Unknown action' }, 400);

  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ── REQ property writer ──────────────────────────────────────────
function reqToProps(r) {
  const p = {};
  if (r.notionId)            p['title']      = { title:      [{ text: { content: r.notionId } }] };
  if (r.client  !== undefined) p['A:>i']     = { rich_text:  [{ text: { content: r.client  || '' } }] };
  if (r.name    !== undefined) p['Tcrm']     = { rich_text:  [{ text: { content: r.name    || '' } }] };
  if (r.code    !== undefined) p['`AG[']     = { rich_text:  [{ text: { content: r.code    || '' } }] };
  if (r.qty     !== undefined) p['Poce']     = { number:     Number(r.qty)   || 0 };
  if (r.price   !== undefined) p['UISe']     = { number:     Number(r.price) || 0 };
  if (r.quote   !== undefined) p['cAk\\']    = { number:     Number(r.quote) || 0 };
  // 送了空白就清空（undefined 代表沒送，不動）
  if (r.shop   !== undefined)  p['SAe`']     = { select:     r.shop ? { name: r.shop } : null };
  if (r.shiptoPageId)          p['QUXO']     = { relation:   [{ id: r.shiptoPageId }] };
  if (r.type   !== undefined)  p[']yoq']     = { select:     r.type ? { name: r.type } : null };
  if (r.attr   !== undefined)  p['_o~{']     = { select:     r.attr ? { name: r.attr } : null };
  if (r.submit !== undefined)  p['uF:Y']     = { date:       r.submit ? { start: r.submit } : null };
  if (r.done   !== undefined)  p['ExlH']     = { date:       r.done ? { start: r.done } : null };
  if (r.pay)                   p['ZFWL']     = { status:     { name: r.pay  } };
  if (r.ship)                  p['ko~P']     = { status:     { name: r.ship } };
  if (r.buy)                   p['lA:_']     = { status:     { name: r.buy  } };
  if (r.estWeight !== undefined) p['%5ECer']  = { number: Number(r.estWeight) || 0 };
  if (r.twQuote  !== undefined) p['X%3E%7BZ'] = { number: Number(r.twQuote)   || 0 };
  return p;
}
