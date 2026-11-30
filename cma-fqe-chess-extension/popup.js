'use strict';

const BASE = 'https://chess-math.org';
const FQE_BASE = 'https://www.fqechecs.qc.ca';
const TOURN_PAGE = 20; // 比赛列表每批显示的场数（分页「显示更多」）
const FREQ_PAGE = 30;  // 对阵表每批显示的对手数
const state = { player: null, fqe: null, yearFilter: '', tournShown: TOURN_PAGE, freqShown: FREQ_PAGE }; // player: {info, tournaments, totals, h2h:Map}
// 查询代次：每次新查询 +1。异步加载（尤其 FQE 比赛明细）可能在新查询开始后才返回，
// 渲染前先核对代次，过期就丢弃 — 否则旧棋手的数据会串进新查询的页面（2026-11-30 修）。
let querySeq = 0;

/* ---------- fetch & parse ---------- */

async function fetchText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

async function fetchPostText(url, params) {
  const r = await fetch(url, { method: 'POST', body: new URLSearchParams(params) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

function cell(row, headerId) {
  const td = row.querySelector('td[headers="' + headerId + '"]');
  return td ? td.textContent.trim() : '';
}

function parsePlayerPage(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const text = doc.body ? doc.body.textContent : '';
  const m = text.match(/Tournaments played by\s+(.+?)\s*\[(\d+)\]/)
        || text.match(/Tournois jou[ée]s par\s+(.+?)\s*\[(\d+)\]/);
  if (!m) return null;
  const info = { name: m[1].trim(), id: m[2], rating: null, maxRating: null, gamesYear: null, gamesTotal: null };
  const tournaments = [];
  doc.querySelectorAll('table').forEach(tb => {
    const heads = Array.from(tb.querySelectorAll('thead th')).map(th => th.textContent.trim());
    if (heads.indexOf('Max rating') >= 0) {
      const row = tb.querySelector('tbody tr');
      if (row) {
        info.rating = cell(row, 'view-cote-table-column');
        info.maxRating = cell(row, 'view-max-cote-table-column');
        info.gamesYear = cell(row, 'view-parties50-table-column');
        info.gamesTotal = cell(row, 'view-parties-table-column');
      }
    }
    if (heads.indexOf('Tournament date') >= 0) {
      tb.querySelectorAll('tbody tr').forEach(row => {
        const a = row.querySelector('td[headers="view-titre-table-column"] a');
        if (!a) return;
        tournaments.push({
          date: cell(row, 'view-datetournoi-table-column'),
          rated: cell(row, 'view-datemarque-table-column'),
          title: a.textContent.trim(),
          url: new URL(a.getAttribute('href'), BASE).href,
          oldRating: cell(row, 'view-cote-anc-table-column'),
          newRating: cell(row, 'view-cote-nouv-table-column')
        });
      });
    }
  });
  return { info, tournaments };
}

function parseSectionPage(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows = [];
  doc.querySelectorAll('tr').forEach(tr => {
    const idTd = tr.querySelector('td[headers="view-joueur-id-table-column"]');
    if (!idTd) return;
    const nameTd = tr.querySelector('td[headers="view-nothing-1-table-column"]');
    const a = nameTd ? nameTd.querySelector('a') : null;
    rows.push({
      rank: parseInt(cell(tr, 'view-classement-table-column'), 10),
      id: idTd.textContent.trim(),
      name: a ? a.textContent.trim() : (nameTd ? nameTd.textContent.trim() : ''),
      grade: cell(tr, 'view-scolarite-table-column'),
      oldRating: cell(tr, 'view-cote-anc-table-column'),
      newRating: cell(tr, 'view-cote-nouv-table-column'),
      rounds: cell(tr, 'view-nothing-table-column'),
      total: cell(tr, 'view-nothing-2-table-column'),
      school: cell(tr, 'view-ecoles-nom-table-column')
    });
  });
  return rows;
}

// Extract one player's games from a section crosstable.
// Rounds tokens: "+12" win vs rank 12, "-3" loss, "=7" draw, "X" unplayed, "+0" bye.
function extractGames(sectionRows, playerId) {
  const byRank = new Map(sectionRows.map(r => [r.rank, r]));
  const me = sectionRows.find(r => r.id === String(playerId));
  if (!me) return { me: null, games: [] };
  const tokens = (me.rounds || '').replace(/−/g, '-').split(/\s+/).filter(Boolean);
  const games = tokens.map((tok, i) => {
    const mm = tok.match(/^([+\-=])(\d+)$/);
    if (!mm) return { round: i + 1, type: 'skip', raw: tok };
    const result = mm[1] === '+' ? 'W' : (mm[1] === '=' ? 'D' : 'L');
    const oppRank = parseInt(mm[2], 10);
    if (oppRank === 0) return { round: i + 1, type: 'bye', result };
    const opp = byRank.get(oppRank);
    return {
      round: i + 1, type: 'game', result,
      oppRank, oppId: opp ? opp.id : null, oppName: opp ? opp.name : ('#' + oppRank)
    };
  });
  return { me, games };
}

// 把一组已带逐轮战绩的比赛汇总成总战绩 + 对阵表（CMA 用 date，FQE 用 termine）
function aggregate(enriched, getDate) {
  const totals = { W: 0, D: 0, L: 0, games: 0, points: 0 };
  const h2h = new Map();
  enriched.forEach(t => {
    (t.games || []).forEach(g => {
      if (g.type !== 'game') return;
      totals.games++;
      totals[g.result]++;
      totals.points += g.result === 'W' ? 1 : (g.result === 'D' ? 0.5 : 0);
      if (!g.oppId) return;
      if (!h2h.has(g.oppId)) h2h.set(g.oppId, { id: g.oppId, name: g.oppName, W: 0, D: 0, L: 0, meetings: [] });
      const rec = h2h.get(g.oppId);
      rec[g.result]++;
      rec.meetings.push({ date: getDate(t), title: t.title, round: g.round, result: g.result });
    });
  });
  return { totals: totals, h2h: h2h };
}

// 限并发映射：几十个成绩表页面一拥而上时对方站点会丢请求、战绩会少数
// （场次多的棋手实测明显），限到 5 并发 + 每场失败重试一次。
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

async function loadPlayer(playerId, onProgress) {
  const html = await fetchText(BASE + '/ratings/id/' + playerId);
  const parsed = parsePlayerPage(html);
  if (!parsed) return null;
  const { info, tournaments } = parsed;
  let done = 0;
  const enriched = await mapLimit(tournaments, 5, async t => {
    let games = [], me = null, field = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const rows = parseSectionPage(await fetchText(t.url));
        field = rows.length || null;
        const ex = extractGames(rows, info.id);
        me = ex.me; games = ex.games;
        break;
      } catch (e) { /* 拉不到就重试一次，再失败留空 */ }
    }
    done++;
    if (onProgress) onProgress(done, tournaments.length);
    return Object.assign({}, t, { games, myRank: me ? me.rank : null, myTotal: me ? me.total : '', school: me ? me.school : '', field });
  });
  const agg = aggregate(enriched, t => t.date);
  return { info, tournaments: enriched, totals: agg.totals, h2h: agg.h2h };
}

/* ---------- FQE (Fédération québécoise des échecs) ---------- */
/* CMA 与 FQE 是两套独立编号，没有共同字段；桥是姓名：
   用 CMA 的姓名去 FQE 按名搜索，全名精确对上才算匹配，匹配一次后把配对存下来。 */

function normTokens(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
}
function sameName(a, b) {
  const ta = normTokens(a).sort().join(' ');
  const tb = normTokens(b).sort().join(' ');
  return ta !== '' && ta === tb;
}

async function fqeCandidates(nom, prenom) {
  const html = await fetchPostText(FQE_BASE + '/membres/list-membres.php?c=Qui&s=1&lpp=30',
    { Matricule: '0', Name: nom, FName: prenom, Page: '1' });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = [];
  doc.querySelectorAll('a[href*="index.php?Id="]').forEach(a => {
    const m = (a.getAttribute('href') || '').match(/Id=(\d+)/);
    if (!m) return;
    const tr = a.closest('tr');
    const tds = tr ? tr.querySelectorAll('td') : [];
    out.push({
      matricule: m[1],
      name: a.textContent.trim(),
      region: tds.length > 2 ? tds[2].textContent.trim() : '',
      expiry: tds.length > 3 ? tds[3].textContent.trim() : ''
    });
  });
  return out;
}

// fullName 可能是 "Tremblay Alex"（姓在前）或 "Alex Tremblay"（名在前），两种顺序都试，只留全名精确匹配的。
async function fqeFindByName(fullName) {
  const toks = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (toks.length < 2) return [];
  const tries = [
    [toks[0], toks[toks.length - 1]],
    [toks[toks.length - 1], toks[0]]
  ];
  const seen = new Map();
  for (const [nom, prenom] of tries) {
    let cands = [];
    try { cands = await fqeCandidates(nom, prenom); } catch (e) {}
    cands.forEach(c => { if (sameName(c.name.replace(',', ' '), fullName)) seen.set(c.matricule, c); });
    if (seen.size) break;
  }
  return Array.from(seen.values());
}

/* ---------- CMA 姓名搜索（chess-math.org/ratings 页右侧 Find a player） ---------- */

// 表单是 GET /ratings/players?ln=姓&fn=名，结果为 Drupal Views 表格，每页 10 人：
// Id / Name, First name / Rating / School / Grade / Province。站点匹配是前缀式、
// 大小写不敏感（前缀相同会命中多个名字），所以拿到结果后按全名精确匹配优先排序。
function parseCmaSearchPage(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = [];
  doc.querySelectorAll('tr').forEach(tr => {
    const id = cell(tr, 'view-jid-table-column');
    if (!/^\d+$/.test(id)) return;
    out.push({
      id,
      name: cell(tr, 'view-nothing-table-column'),
      rating: cell(tr, 'view-cote-table-column'),
      school: cell(tr, 'view-ecole-nom-table-column'),
      grade: cell(tr, 'view-scolarite-table-column'),
      province: cell(tr, 'view-province-table-column')
    });
  });
  return out;
}

async function cmaSearchPage(ln, fn, page) {
  const url = BASE + '/ratings/players?ln=' + encodeURIComponent(ln) +
    '&fn=' + encodeURIComponent(fn) + (page ? '&page=' + page : '');
  return parseCmaSearchPage(await fetchText(url));
}

// 输入按西方顺序（名在前、姓在后）：先试「姓 = 末词」，无结果再试「姓 = 首词」；
// 单个词只按姓搜。第一页满 10 人时多取一页，最多 20 人。
async function cmaFindByName(fullName) {
  const toks = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  const tries = [];
  if (toks.length === 1) tries.push([toks[0], '']);
  else {
    tries.push([toks[toks.length - 1], toks.slice(0, -1).join(' ')]);
    tries.push([toks[0], toks.slice(1).join(' ')]);
  }
  for (const [ln, fn] of tries) {
    let rows = [];
    try {
      rows = await cmaSearchPage(ln, fn, 0);
      if (rows.length === 10) {
        const more = await cmaSearchPage(ln, fn, 1);
        const seen = new Set(rows.map(r => r.id));
        more.forEach(r => { if (!seen.has(r.id)) rows.push(r); });
      }
    } catch (e) {}
    if (rows.length) {
      const exact = rows.filter(r => sameName(r.name.replace(',', ' '), fullName));
      const rest = rows.filter(r => !exact.includes(r));
      return exact.concat(rest).slice(0, 20);
    }
  }
  return [];
}

// FQE 宽松姓名搜索（输姓名时用）：姓、名两种顺序都试，只留姓名里至少含一个
// 输入词的候选（滤掉 FQE 宽松匹配的误报），全名精确匹配排前面，最多 30 人。
async function fqeSearchByName(fullName) {
  const toks = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  const tries = [];
  if (toks.length === 1) { tries.push([toks[0], '']); tries.push(['', toks[0]]); }
  else {
    tries.push([toks[toks.length - 1], toks[0]]);
    tries.push([toks[0], toks[toks.length - 1]]);
  }
  const seen = new Map();
  for (const [nom, prenom] of tries) {
    let cands = [];
    try { cands = await fqeCandidates(nom, prenom); } catch (e) {}
    cands.forEach(c => { if (!seen.has(c.matricule)) seen.set(c.matricule, c); });
  }
  const up = normTokens(fullName);
  const list = Array.from(seen.values()).filter(c => {
    const ct = normTokens(c.name.replace(',', ' '));
    return up.some(t => ct.includes(t));
  });
  const exact = list.filter(c => sameName(c.name.replace(',', ' '), fullName));
  const rest = list.filter(c => !exact.includes(c));
  return exact.concat(rest).slice(0, 30);
}

async function fqeProfile(matricule) {
  const html = await fetchText(FQE_BASE + '/membres/index.php?Id=' + matricule);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const text = doc.body ? doc.body.textContent.replace(/\s+/g, ' ') : '';
  const grab = re => { const m = text.match(re); return m ? m[1].trim() : ''; };
  let pname = '';
  const pi = text.indexOf('Profil Joueur');
  if (pi >= 0) {
    const mm = text.slice(Math.max(0, pi - 80), pi).match(/([A-ZÀ-Þ][A-ZÀ-Þ' .-]*,\s*[A-Za-zÀ-ÿ' .-]+?)\s*$/);
    if (mm) pname = mm[1].trim();
  }
  const p = {
    matricule: String(matricule),
    name: pname,
    rank: grab(/Rang\s+(\d+)/),
    expiration: grab(/Expiration\s+(\d{4}\/\d{2}\/\d{2})/),
    age: grab(/Âge\s+([A-Za-zÀ-ÿ]+)/),
    fce: grab(/# FCE\s+(\d+)/),
    fide: grab(/# FIDE\s+(\d+)/),
    lente: '', lenteN: '', rapide: '', rapideN: '', blitz: '', blitzN: '', region: '',
    maxRapide: '', maxRapidePerf: ''
  };
  doc.querySelectorAll('tr').forEach(tr => {
    const tds = tr.querySelectorAll('td');
    if (tds.length === 7 && /^\d+$/.test(tds[0].textContent.trim()) && /^\d+$/.test(tds[2].textContent.trim())) {
      p.lente = tds[0].textContent.trim(); p.lenteN = tds[1].textContent.trim();
      p.rapide = tds[2].textContent.trim(); p.rapideN = tds[3].textContent.trim();
      p.blitz = tds[4].textContent.trim(); p.blitzN = tds[5].textContent.trim();
      p.region = tds[6].textContent.trim();
    }
    const th = tr.querySelector('th');
    if (th && th.textContent.trim() === 'Maximum atteint' && tds.length >= 4) {
      p.maxRapide = tds[2].textContent.trim();
      p.maxRapidePerf = tds[3].textContent.trim();
    }
  });
  return p;
}

async function fqeHistory(matricule) {
  const one = async c => {
    try {
      const arr = JSON.parse(await fetchText(FQE_BASE + '/membres/json-cote.php?id=' + matricule + '&c=' + c));
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  };
  const [lente, rapide, blitz] = await Promise.all([one(1), one(2), one(3)]);
  return { lente, rapide, blitz };
}

// FQE 比赛历史列表（会员页最下方那块，AJAX 分页加载；每页 25 场）
async function fqeTournaments(matricule) {
  const all = [];
  for (let page = 1; page <= 8; page++) {
    const html = await fetchPostText(FQE_BASE + '/membres/list-tournois.php?c=Cote&s=-1&lpp=25',
      { Matricule: String(matricule), Page: String(page) });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let rows = 0;
    doc.querySelectorAll('a[href*="tournois.php?t="]').forEach(a => {
      const tr = a.closest('tr');
      if (!tr) return;
      const tds = tr.querySelectorAll('td');
      if (tds.length < 10) return;
      const m = (a.getAttribute('href') || '').match(/t=(\d+)/);
      const dates = tds[9].textContent.match(/\d{4}\/\d{2}\/\d{2}/g) || [];
      all.push({
        tid: m ? m[1] : '',
        title: a.textContent.trim(),
        avant: tds[1].textContent.trim(),
        apres: tds[2].textContent.trim(),
        ville: tds[3].textContent.trim(),
        type: tds[7].textContent.trim(),
        nbJrs: tds[8].textContent.trim(),
        termine: dates[0] || '',
        coteLe: dates[1] || ''
      });
      rows++;
    });
    if (!rows) break;
  }
  return all;
}

// FQE 比赛页：每组一张成绩表，表头写 Section X；每行是
// 名次 | 姓名（链到会员页，带 FQE 号）| 赛前分 | 表现分 | 赛后分 | 差 | 逐轮(+名次/-名次/=名次) | 总分
function parseFqeTournament(html, matricule) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let found = null;
  doc.querySelectorAll('table').forEach(tb => {
    const headTh = tb.querySelector('thead th');
    const section = headTh ? headTh.textContent.trim() : '';
    if (!/^Section/.test(section)) return;
    const rows = [];
    tb.querySelectorAll('tbody tr').forEach(tr => {
      const tds = tr.querySelectorAll('td');
      if (tds.length < 8) return;
      const a = tds[1].querySelector('a[href*="index.php?Id="]');
      if (!a) return;
      const m = (a.getAttribute('href') || '').match(/Id=(\d+)/);
      const rounds = [];
      for (let i = 6; i < tds.length - 1; i++) rounds.push(tds[i].textContent.trim());
      rows.push({
        rank: parseInt(tds[0].textContent.trim(), 10),
        id: m ? m[1] : null,
        name: a.textContent.trim(),
        av: tds[2].textContent.trim(),
        prf: tds[3].textContent.trim(),
        ap: tds[4].textContent.trim(),
        rounds: rounds,
        total: tds[tds.length - 1].textContent.trim()
      });
    });
    const me = rows.find(r => r.id === String(matricule));
    if (me) found = { section: section, rows: rows, me: me };
  });
  return found;
}

function fqeGamesFromSection(parsed) {
  if (!parsed) return [];
  const byRank = new Map(parsed.rows.map(r => [r.rank, r]));
  return parsed.me.rounds.map((tok, i) => {
    const mm = String(tok).replace(/−/g, '-').match(/^([+\-=])(\d+)$/);
    if (!mm) return { round: i + 1, type: 'skip', raw: tok };
    const result = mm[1] === '+' ? 'W' : (mm[1] === '=' ? 'D' : 'L');
    const oppRank = parseInt(mm[2], 10);
    if (oppRank === 0) return { round: i + 1, type: 'bye', result: result };
    const opp = byRank.get(oppRank);
    return {
      round: i + 1, type: 'game', result: result,
      oppRank: oppRank, oppId: opp ? opp.id : null,
      oppName: opp ? opp.name : ('#' + oppRank), oppAv: opp ? opp.av : ''
    };
  });
}

async function loadFqeDetails(matricule, list) {
  const enriched = await mapLimit(list, 5, async t => {
    let detail = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        detail = parseFqeTournament(await fetchText(FQE_BASE + '/tournois/tournois.php?t=' + t.tid + '&m=' + matricule), matricule);
        break;
      } catch (e) { /* 拉不到就重试一次，再失败留空 */ }
    }
    if (!detail) return Object.assign({}, t, { games: [], myRank: null, myTotal: '', section: '', perf: '' });
    return Object.assign({}, t, {
      games: fqeGamesFromSection(detail),
      myRank: detail.me.rank,
      myTotal: detail.me.total,
      section: detail.section,
      perf: detail.me.prf
    });
  });
  const agg = aggregate(enriched, t => t.termine);
  return { enriched: enriched, totals: agg.totals, h2h: agg.h2h };
}

function storageGet(key) {
  return new Promise(res => {
    try { chrome.storage.local.get([key], out => res(out ? out[key] : undefined)); }
    catch (e) { res(undefined); }
  });
}
function storageSet(obj) { try { chrome.storage.local.set(obj); } catch (e) {} }
async function getFqePairing(cmaId) {
  const map = await storageGet('fqeMap');
  return map && map[cmaId] ? String(map[cmaId]) : null;
}
async function setFqePairing(cmaId, matricule) {
  const map = (await storageGet('fqeMap')) || {};
  map[cmaId] = String(matricule);
  storageSet({ fqeMap: map });
}

/* ---------- UI ---------- */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function $(id) { return document.getElementById(id); }
function resultWord(r) { return r === 'W' ? '胜' : (r === 'D' ? '和' : '负'); }
function resultClass(r) { return r === 'W' ? 'w' : (r === 'D' ? 'd' : 'l'); }

function setStatus(msg, isErr) {
  const el = $('playerStatus');
  el.textContent = msg || '';
  el.className = 'status' + (isErr ? ' err' : '');
}

// 年份筛选（留空 = 全部年份）：只影响两个比赛列表和对阵/常见对手的口径，总览卡仍是全部历史。
function getView() {
  const d = state.player;
  if (!d) return null;
  if (!state.yearFilter) return d;
  const ts = d.tournaments.filter(t => (t.date || '').indexOf(state.yearFilter) === 0);
  const agg = aggregate(ts, t => t.date);
  return { info: d.info, tournaments: ts, totals: agg.totals, h2h: agg.h2h };
}

function setYearFilter() {
  const v = $('yearInput').value.trim();
  if (v && !/^\d{4}$/.test(v)) { setStatus('年份是 4 位数字，如 2025；留空表示全部。', true); return; }
  state.yearFilter = v;
  state.tournShown = TOURN_PAGE; // 换了筛选范围，两个列表都从第一批重新显示
  state.freqShown = FREQ_PAGE;
  setStatus('');
  if (state.player || state.fqe) {
    renderMerged();
    renderFrequent();
    $('h2hResult').innerHTML = '';
  }
}

function showChooser(title, items) {
  $('chooserTitle').textContent = title;
  const list = $('chooserList');
  list.innerHTML = '';
  items.forEach(it => {
    const b = document.createElement('button');
    b.className = 'choice';
    b.innerHTML = '<b>' + esc(it.title) + '</b><br><span class="mut">' + esc(it.sub) + '</span>';
    b.addEventListener('click', () => { hideChooser(); it.pick(); });
    list.appendChild(b);
  });
  $('chooserCard').classList.remove('hidden');
}
function hideChooser() {
  $('chooserCard').classList.add('hidden');
  $('chooserList').innerHTML = '';
}

async function findCmaByFqe(matricule) {
  const map = await storageGet('fqeMap');
  if (!map) return null;
  for (const k of Object.keys(map)) if (String(map[k]) === String(matricule)) return k;
  return null;
}

async function loadCmaEntry(id, seq) {
  setStatus('正在读取 Chess\'n Math 棋手主页…');
  let data = null;
  try {
    data = await loadPlayer(id, (done, total) => { if (seq === querySeq) setStatus('正在加载比赛详情 ' + done + '/' + total + ' …'); });
  } catch (e) { data = null; }
  if (seq !== querySeq) return true; // 已有新查询，旧结果直接丢弃
  if (!data) return false;
  state.fqe = null;
  state.player = data;
  renderPlayer(data);
  setStatus('');
  loadFqe(data.info, seq);
  return true;
}

// 只给了 FQE 会员号时：先把 FQE 这边完整打开（卡片、合并列表、合并对阵都只含 FQE，
// 总体输赢看合并列表表头），若本地存过这个会员号与某个 CMA 号的配对，再把 CMA 一并合并进来。
async function loadFqeEntry(matricule, seq) {
  setStatus('正在读取 FQE 会员主页…');
  let p = null;
  try { p = await fqeProfile(matricule); } catch (e) { p = null; }
  if (seq !== querySeq) return true;
  if (!p || !p.name) return false;
  $('playerCard').classList.remove('hidden');
  await loadFqeFull(matricule, '按 FQE 会员号打开', seq);
  if (seq !== querySeq) return true;
  $('h2hCard').classList.remove('hidden');
  $('tournCard').classList.remove('hidden');
  setStatus('');
  const cmaId = await findCmaByFqe(matricule);
  if (seq !== querySeq) return true;
  if (cmaId) {
    setStatus('找到之前绑定的 CMA 记录，正在合并…');
    let data = null;
    try { data = await loadPlayer(cmaId, (done, total) => { if (seq === querySeq) setStatus('正在加载比赛详情 ' + done + '/' + total + ' …'); }); } catch (e) { data = null; }
    if (seq !== querySeq) return true;
    if (data) {
      state.player = data;
      renderPlayer(data);
      setStatus('');
      return true;
    }
    setStatus('');
  }
  setFqeStatus('已按 FQE 会员号打开。要合并 Chess\'n Math 的比赛，在上方输入他的姓名或 CMA 号即可（两边编号独立）。');
  return true;
}

// 主查询输姓名：CMA 和 FQE 两边一起搜，一位直接打开，多位出列表点选。
async function runPlayerNameQuery(name) {
  const seq = ++querySeq;
  $('btnPlayer').disabled = true;
  $('playerCard').classList.add('hidden');
  $('h2hCard').classList.add('hidden');
  $('tournCard').classList.add('hidden');
  hideChooser();
  $('h2hResult').innerHTML = '';
  // 连内容一起清：只隐藏不清内容的话，新查询把卡片打开时会先闪出上一位棋手的数据
  $('pName').textContent = '';
  $('pMeta').textContent = '';
  $('pStats').innerHTML = '';
  $('fqeStatus').textContent = '';
  $('fqeTourns').innerHTML = '';
  $('tournList').innerHTML = '';
  $('freqList').innerHTML = '';
  $('freqWrap').classList.add('hidden');
  $('oppId').value = '';
  state.player = null;
  state.fqe = null;
  state.tournShown = TOURN_PAGE;
  state.freqShown = FREQ_PAGE;
  try {
    setStatus('正在按姓名搜索「' + name + '」（CMA + FQE）…');
    const [cma, fqe] = await Promise.all([
      cmaFindByName(name).catch(() => []),
      fqeSearchByName(name).catch(() => [])
    ]);
    if (seq !== querySeq) return; // 搜索期间又发起了新查询，这批候选作废
    const items = [];
    cma.forEach(c => items.push({
      title: c.name,
      sub: 'CMA ' + c.id + (c.rating ? ' · 等级分 ' + c.rating : '') + (c.school ? ' · ' + c.school : ''),
      pick: () => { $('playerId').value = c.id; runPlayerQuery(c.id); }
    }));
    fqe.forEach(c => items.push({
      title: c.name,
      sub: 'FQE ' + c.matricule + (c.region ? ' · ' + c.region : '') + (c.expiry ? ' · 会员至 ' + c.expiry : ''),
      pick: () => { $('playerId').value = c.matricule; runPlayerQuery(c.matricule); }
    }));
    if (!items.length) {
      setStatus('CMA 和 FQE 都找不到叫「' + name + '」的棋手。登记名多为法语拼写，检查一下拼写，或把姓名顺序换一下再试。', true);
      return;
    }
    if (items.length === 1) { items[0].pick(); return; }
    setStatus('');
    showChooser('找到 ' + items.length + ' 位「' + name + '」，请选择', items);
  } catch (e) {
    if (seq === querySeq) setStatus('加载失败：' + e.message + '（请检查网络后重试）', true);
  } finally {
    if (seq === querySeq) $('btnPlayer').disabled = false;
  }
}

async function runPlayerQuery(id) {
  id = String(id || '').trim();
  if (!id) { setStatus('请输入棋手姓名或 ID。', true); return; }
  if (!/^\d+$/.test(id)) { runPlayerNameQuery(id); return; }
  const seq = ++querySeq;
  $('btnPlayer').disabled = true;
  $('playerCard').classList.add('hidden');
  $('h2hCard').classList.add('hidden');
  $('tournCard').classList.add('hidden');
  hideChooser();
  $('h2hResult').innerHTML = '';
  // 连内容一起清：只隐藏不清内容的话，新查询把卡片打开时会先闪出上一位棋手的数据
  $('pName').textContent = '';
  $('pMeta').textContent = '';
  $('pStats').innerHTML = '';
  $('fqeStatus').textContent = '';
  $('fqeTourns').innerHTML = '';
  $('tournList').innerHTML = '';
  $('freqList').innerHTML = '';
  $('freqWrap').classList.add('hidden');
  $('oppId').value = '';
  state.player = null;
  state.fqe = null;
  state.tournShown = TOURN_PAGE;
  state.freqShown = FREQ_PAGE;
  try {
    // CMA 号是 7 位，FQE 会员号 5–6 位：先按位数定主系统，找不到再试另一个。
    const cmaFirst = id.length >= 7;
    const ok = cmaFirst
      ? (await loadCmaEntry(id, seq) || (seq === querySeq && await loadFqeEntry(id, seq)))
      : (await loadFqeEntry(id, seq) || (seq === querySeq && await loadCmaEntry(id, seq)));
    if (!ok && seq === querySeq) setStatus('Chess\'n Math 和 FQE 都找不到 ID 为 ' + id + ' 的棋手，请核对。', true);
  } catch (e) {
    if (seq === querySeq) setStatus('加载失败：' + e.message + '（请检查网络后重试）', true);
  } finally {
    if (seq === querySeq) $('btnPlayer').disabled = false;
  }
}

// 总览卡姓名下只列两个系统的编号，不加机构描述；FQE 号在匹配到之后补上。
function playerMetaText() {
  if (!state.player) return '';
  let s = 'CMA ' + state.player.info.id;
  const m = state.fqe && state.fqe.profile ? state.fqe.profile.matricule : null;
  if (m) s += ' · FQE ' + m;
  return s;
}

function renderPlayer(data) {
  const { info } = data;
  $('pName').textContent = info.name;
  $('pMeta').textContent = playerMetaText();
  renderTopStats();
  $('playerCard').classList.remove('hidden');
  const view = getView();
  renderMerged();
  renderFrequent();
  $('h2hCard').classList.remove('hidden');
  $('tournCard').classList.remove('hidden');
}

// 第一部分（总览卡）只保留：CMA 当前分、FQE 快棋、FQE 慢棋、总战绩（两个系统合在一起）。
// 哪边先加载完先显示哪边，另一边到达后 loadFqeFull 会再调一次刷新合并。
function cadenceText(v) {
  return (v && v !== '0') ? v : '—';
}

function renderTopStats() {
  const chips = [];
  if (state.player) {
    chips.push('<span class="stat">CMA 当前分 <b>' + esc(state.player.info.rating) + '</b></span>');
  }
  const prof = state.fqe && state.fqe.profile ? state.fqe.profile : null;
  if (prof) {
    chips.push('<span class="stat">FQE 快棋 <b>' + esc(cadenceText(prof.rapide)) + '</b></span>');
    chips.push('<span class="stat">FQE 慢棋 <b>' + esc(cadenceText(prof.lente)) + '</b></span>');
  }
  let W = 0, D = 0, L = 0, games = 0;
  if (state.player) { const t = state.player.totals; W += t.W; D += t.D; L += t.L; games += t.games; }
  if (state.fqe && state.fqe.totals) { const t = state.fqe.totals; W += t.W; D += t.D; L += t.L; games += t.games; }
  if (games) {
    const winRate = Math.round(W / games * 1000) / 10;
    chips.push('<span class="stat">总战绩 <b>' + W + ' 胜 ' + D + ' 和 ' + L + ' 负 · 胜率 ' + winRate + '%</b></span>');
  }
  $('pStats').innerHTML = chips.join('');
}

function setFqeStatus(msg) { $('fqeStatus').textContent = msg || ''; }

function coteText(v, n) {
  return (v && v !== '0') ? v + '（' + (n || '0') + ' 局）' : '—';
}

function renderFqe(p) {
  // FQE 在界面上只贡献快棋/慢棋分和合并总战绩（见 renderTopStats），
  // 排名、会员、走势等都不再显示；这里只在纯 FQE 打开时用 FQE 的姓名和编号填卡头。
  if (!state.player) {
    $('pName').textContent = p.name || '';
    $('pMeta').textContent = 'FQE ' + p.matricule;
  }
}

async function loadFqeFull(matricule, how, seq) {
  const p = await fqeProfile(matricule);
  if (seq !== querySeq) return;
  renderFqe(p);
  if (state.player) $('pMeta').textContent = 'CMA ' + state.player.info.id + ' · FQE ' + p.matricule;
  setFqeStatus('');
  $('fqeTourns').innerHTML = '<div class="status">正在加载 FQE 比赛历史…</div>';
  try {
    const list = await fqeTournaments(matricule);
    const det = await loadFqeDetails(matricule, list);
    if (seq !== querySeq) return; // 新查询已开始，这批旧明细不能写进页面（本 bug 的核心）
    state.fqe = { profile: p, tournaments: det.enriched, totals: det.totals, h2h: det.h2h };
    $('fqeTourns').innerHTML = '';
    renderTopStats();
    renderMerged();
    renderFrequent();
  } catch (e) {
    if (seq === querySeq) $('fqeTourns').innerHTML = '<div class="status">FQE 比赛历史加载失败：' + esc(e.message) + '</div>';
  }
}

async function loadFqe(info, seq) {
  setFqeStatus('正在匹配 FQE 记录…');
  try {
    let matricule = await getFqePairing(info.id);
    if (seq !== querySeq) return;
    let how = matricule ? '已绑定' : '';
    if (!matricule) {
      const matches = await fqeFindByName(info.name);
      if (seq !== querySeq) return;
      if (matches.length === 1) {
        matricule = matches[0].matricule;
        how = '按姓名自动匹配';
        setFqePairing(info.id, matricule);
      } else if (matches.length > 1) {
        setFqeStatus('FQE 有 ' + matches.length + ' 条同名记录，请选择正确的一条：');
        showChooser('FQE 同名记录 — 请选择正确的一条', matches.map(c => ({
          title: c.name,
          sub: 'FQE ' + c.matricule + (c.region ? ' · ' + c.region : '') + (c.expiry ? ' · 会员到期 ' + c.expiry : ''),
          pick: async () => {
            if (seq !== querySeq) return;
            setFqePairing(info.id, c.matricule);
            await loadFqeFull(c.matricule, '手动选择', seq);
          }
        })));
        return;
      } else {
        setFqeStatus('FQE 未找到同名记录（可能还没注册 FQE，或姓名拼写不同）。知道会员号可在下方直接绑定。');
        return;
      }
    }
    await loadFqeFull(matricule, how, seq);
  } catch (e) {
    if (seq === querySeq) setFqeStatus('FQE 加载失败：' + e.message);
  }
}

async function bindFqeManual() {
  const v = $('fqeMatricule').value.trim();
  if (!/^\d+$/.test(v)) { setFqeStatus('FQE 会员号是数字。'); return; }
  if (!state.player) { setFqeStatus('请先查询一位棋手。'); return; }
  setFqeStatus('正在读取 FQE 记录…');
  const seq = querySeq; // 绑定属于当前这次查询；期间若开始了新查询，加载结果作废
  try {
    const p = await fqeProfile(v);
    if (seq !== querySeq) return;
    if (!p.name) { setFqeStatus('这个会员号读不到资料，请核对。'); return; }
    setFqePairing(state.player.info.id, v);
    await loadFqeFull(v, '手动绑定', seq);
  } catch (e) {
    if (seq === querySeq) setFqeStatus('FQE 加载失败：' + e.message);
  }
}

function combineTournaments(cmaList, fqeList) {
  const items = [];
  (cmaList || []).forEach(t => items.push({
    source: 'CMA', date: t.date, title: t.title,
    rankText: t.myRank ? '第 ' + t.myRank + (t.field ? '/' + t.field : '') + ' 名' : '',
    scoreText: t.myTotal || '',
    oldR: t.oldRating, newR: t.newRating, games: t.games || []
  }));
  (fqeList || []).forEach(t => items.push({
    source: 'FQE', date: (t.termine || '').replace(/\//g, '-'), title: t.title,
    rankText: t.myRank ? (t.section ? t.section + ' ' : '') + '第 ' + t.myRank + ' 名' : '',
    scoreText: t.myTotal || '',
    oldR: t.avant, newR: t.apres, games: t.games || []
  }));
  items.sort((x, y) => (y.date || '').localeCompare(x.date || ''));
  const totals = { W: 0, D: 0, L: 0, games: 0, points: 0 };
  items.forEach(it => (it.games || []).forEach(g => {
    if (g.type !== 'game') return;
    totals.games++;
    totals[g.result]++;
    totals.points += g.result === 'W' ? 1 : (g.result === 'D' ? 0.5 : 0);
  }));
  return { items: items, totals: totals };
}

// 合并列表：CMA 与 FQE 的比赛按日期排在一起统计（FQE 不分快棋/慢棋/闪电）
function renderMerged() {
  const wrap = $('tournList');
  if (!state.player && !state.fqe) { wrap.innerHTML = ''; return; }
  const view = state.player ? getView() : { tournaments: [] };
  const fqeList = fqeViewList();
  const combined = combineTournaments(view.tournaments, fqeList);
  const tt = combined.totals;
  const rate = tt.games ? Math.round(tt.points / tt.games * 1000) / 10 : 0;
  const yr = state.yearFilter;
  const head = '<div class="status">' + (yr ? '年份 ' + esc(yr) + '：' : '') +
    '共 ' + combined.items.length + ' 场 · ' + tt.games + ' 局 · ' +
    tt.W + ' 胜 ' + tt.D + ' 和 ' + tt.L + ' 负 · 得分率 ' + rate + '%</div>';
  const rows = combined.items.slice(0, state.tournShown).map((t, idx) => {
    const oldR = parseInt(t.oldR, 10), newR = parseInt(t.newR, 10);
    let delta = '';
    if (!isNaN(oldR) && !isNaN(newR)) {
      const d = newR - oldR;
      delta = ' <span class="' + (d >= 0 ? 'delta-up' : 'delta-dn') + '">(' + (d >= 0 ? '+' : '') + d + ')</span>';
    }
    const tag = t.source === 'FQE' ? '<span class="tag tag-fqe">FQE</span> ' : '<span class="tag tag-cma">CMA</span> ';
    const roundsHtml = t.games.length
      ? t.games.map(g => {
          if (g.type === 'game') {
            const extra = t.source === 'FQE'
              ? ' <span class="mut">(FQE ' + esc(g.oppId) + (g.oppAv ? ' · 赛前 ' + esc(g.oppAv) : '') + ')</span>'
              : ' <span class="mut">(' + esc(g.oppId) + ')</span>';
            return 'R' + g.round + ' <span class="' + resultClass(g.result) + '">' + resultWord(g.result) + '</span> ' + esc(g.oppName) + extra;
          }
          if (g.type === 'bye') return 'R' + g.round + ' 轮空';
          return 'R' + g.round + ' 未赛';
        }).join('<br>')
      : '<span class="mut">该场详情未能加载</span>';
    return '<tr class="trow" data-idx="' + idx + '"><td>' + esc(t.date) + '</td><td>' + tag + esc(t.title) + '</td>' +
      '<td>' + esc(t.rankText) + '</td><td>' + esc(t.scoreText) + '</td><td>' + esc(t.oldR) + ' → ' + esc(t.newR) + delta + '</td></tr>' +
      '<tr class="detail hidden" id="detail-' + idx + '"><td colspan="5"><div class="rounds">' + roundsHtml + '</div></td></tr>';
  }).join('');
  const more = combined.items.length > state.tournShown
    ? '<div class="more-row"><button class="chip" id="btnMoreTourn">再显示 ' + TOURN_PAGE + ' 场（还剩 ' + (combined.items.length - state.tournShown) + ' 场）</button></div>'
    : '';
  wrap.innerHTML = head + '<table><thead><tr><th>日期</th><th>比赛</th><th>名次</th><th>得分</th><th>等级分</th></tr></thead><tbody>' + rows + '</tbody></table>' + more;
  wrap.querySelectorAll('.trow').forEach(tr => {
    tr.addEventListener('click', () => {
      const d = $('detail-' + tr.getAttribute('data-idx'));
      if (d) d.classList.toggle('hidden');
    });
  });
  const mb = $('btnMoreTourn');
  if (mb) mb.addEventListener('click', () => { state.tournShown += TOURN_PAGE; renderMerged(); });
}

function fqeViewList() {
  if (!state.fqe || !state.fqe.tournaments) return [];
  return state.yearFilter
    ? state.fqe.tournaments.filter(t => (t.termine || '').indexOf(state.yearFilter) === 0)
    : state.fqe.tournaments;
}

// 对阵也合并：同一个人按姓名（词组集合）归到一条记录，CMA 号与 FQE 号都记下来，
// 交手记录按日期混排，每条标来源。
function buildMergedH2H(cmaList, fqeList) {
  const map = new Map();
  function add(source, t, dateStr) {
    (t.games || []).forEach(g => {
      if (g.type !== 'game' || !g.oppName) return;
      const key = normTokens(g.oppName).sort().join(' ');
      if (!key) return;
      if (!map.has(key)) map.set(key, { key: key, name: g.oppName, cmaId: null, fqeId: null, W: 0, D: 0, L: 0, meetings: [] });
      const rec = map.get(key);
      if (source === 'CMA' && g.oppId) rec.cmaId = String(g.oppId);
      if (source === 'FQE' && g.oppId) rec.fqeId = String(g.oppId);
      rec[g.result]++;
      rec.meetings.push({ date: dateStr, title: t.title, round: g.round, result: g.result, source: source });
    });
  }
  (cmaList || []).forEach(t => add('CMA', t, t.date));
  (fqeList || []).forEach(t => add('FQE', t, (t.termine || '').replace(/\//g, '-')));
  map.forEach(rec => rec.meetings.sort((a, b) => (b.date || '').localeCompare(a.date || '')));
  return map;
}

function getMergedH2H() {
  const view = state.player ? getView() : null;
  return buildMergedH2H(view ? view.tournaments : [], fqeViewList());
}

function formatFqeRatings(p) {
  return 'FQE #' + p.matricule + '：快棋 ' + coteText(p.rapide, p.rapideN) +
    '，慢棋 ' + coteText(p.lente, p.lenteN) + '，闪电 ' + coteText(p.blitz, p.blitzN);
}

function h2hSummary(rec) {
  return rec.W + ' 胜 ' + rec.D + ' 和 ' + rec.L + ' 负';
}

function showMeetings(key) {
  const rec = getMergedH2H().get(key);
  if (!rec) {
    $('h2hResult').innerHTML = '<div class="meet">暂无交手记录。</div>';
    return;
  }
  const ids = [rec.cmaId ? 'CMA ' + rec.cmaId : '', rec.fqeId ? 'FQE ' + rec.fqeId : ''].filter(Boolean).join(' · ');
  const lines = rec.meetings.map(m => {
    const tag = m.source === 'FQE' ? '<span class="tag tag-fqe">FQE</span> ' : '<span class="tag tag-cma">CMA</span> ';
    return esc(m.date) + ' · ' + tag + esc(m.title) + ' · 第 ' + m.round + ' 轮 <span class="' + resultClass(m.result) + '">' + resultWord(m.result) + '</span>';
  }).join('<br>');
  $('h2hResult').innerHTML =
    '<div class="meet"><b>' + esc(rec.name) + '</b> <span class="mut">(' + esc(ids) + ')</span>：共交手 ' +
    (rec.W + rec.D + rec.L) + ' 局，' + h2hSummary(rec) + '<br>' + lines + '</div>' +
    '<div class="meet"><button class="chip" id="btnOppFqe">查该对手的 FQE 等级分</button> <span id="oppFqeOut"></span></div>';
  $('btnOppFqe').addEventListener('click', async () => {
    const out = $('oppFqeOut');
    out.textContent = '查询中…';
    try {
      if (rec.fqeId) {
        const p = await fqeProfile(rec.fqeId);
        out.textContent = formatFqeRatings(p);
        return;
      }
      const matches = await fqeFindByName(rec.name);
      if (matches.length === 1) {
        const p = await fqeProfile(matches[0].matricule);
        out.textContent = formatFqeRatings(p);
      } else if (matches.length > 1) {
        out.textContent = 'FQE 有多条同名记录，无法自动确认。';
      } else {
        out.textContent = 'FQE 未找到该对手的记录。';
      }
    } catch (e) {
      out.textContent = 'FQE 查询失败。';
    }
  });
}

function renderFrequent() {
  // 对阵表：全部对手都列（2026-11-30 应 Dawa 要求去掉 ≥2 局限制，与小程序一致），按交手局数从多到少排
  const list = Array.from(getMergedH2H().values())
    .map(r => Object.assign({}, r, { n: r.W + r.D + r.L }))
    .sort((a, b) => b.n - a.n || b.W - a.W);
  if (!list.length) { $('freqWrap').classList.add('hidden'); return; }
  $('freqList').innerHTML = '<table><thead><tr><th>对手</th><th>交手</th><th>战绩（胜-和-负）</th></tr></thead><tbody>' +
    list.slice(0, state.freqShown).map(r => {
      const ids = [r.cmaId ? 'CMA ' + r.cmaId : '', r.fqeId ? 'FQE ' + r.fqeId : ''].filter(Boolean).join(' · ');
      return '<tr class="opp" data-key="' + esc(r.key) + '"><td>' + esc(r.name) + ' <span class="mut">(' + esc(ids) + ')</span></td><td>' + r.n + ' 局</td><td>' + r.W + '–' + r.D + '–' + r.L + '</td></tr>';
    }).join('') +
    '</tbody></table>' +
    (list.length > state.freqShown
      ? '<div class="more-row"><button class="chip" id="btnMoreFreq">再显示 ' + FREQ_PAGE + ' 个对手（还剩 ' + (list.length - state.freqShown) + ' 个）</button></div>'
      : '');
  $('freqWrap').classList.remove('hidden');
  const mbf = $('btnMoreFreq');
  if (mbf) mbf.addEventListener('click', () => { state.freqShown += FREQ_PAGE; renderFrequent(); });
  $('freqList').querySelectorAll('.opp').forEach(tr => {
    tr.addEventListener('click', () => {
      const key = tr.getAttribute('data-key');
      const rec = getMergedH2H().get(key);
      if (rec && rec.cmaId) $('oppId').value = rec.cmaId;
      showMeetings(key);
    });
  });
}

// 在已合并的交手数据里按任一系统的 ID 找对手；找到就展示交手记录，返回 true。
function meetingsById(id) {
  for (const rec of getMergedH2H().values()) {
    if (rec.cmaId === id || rec.fqeId === id) { showMeetings(rec.key); return true; }
  }
  return false;
}

async function runH2H() {
  if (!state.player && !state.fqe) { setStatus('请先查询一位棋手。', true); return; }
  const q = $('oppId').value.trim();
  if (!q) { $('h2hResult').innerHTML = '<div class="meet">请输入对手姓名或 ID。</div>'; return; }
  if (/^\d+$/.test(q)) { runH2HById(q); return; }
  // 输姓名：先在已交手的对手里按词组匹配（词序不限）
  const toks = normTokens(q);
  const hits = [];
  if (toks.length) {
    for (const rec of getMergedH2H().values()) {
      const kt = rec.key.split(' ');
      if (toks.every(t => kt.includes(t))) hits.push(rec);
    }
  }
  if (hits.length === 1) {
    if (hits[0].cmaId) $('oppId').value = hits[0].cmaId;
    showMeetings(hits[0].key);
    return;
  }
  if (hits.length > 1) {
    showChooser('交手过的对手里有 ' + hits.length + ' 位叫这个名字，请选择', hits.map(rec => ({
      title: rec.name,
      sub: [rec.cmaId ? 'CMA ' + rec.cmaId : '', rec.fqeId ? 'FQE ' + rec.fqeId : ''].filter(Boolean).join(' · ') +
        ' · 共交手 ' + (rec.W + rec.D + rec.L) + ' 局',
      pick: () => { if (rec.cmaId) $('oppId').value = rec.cmaId; showMeetings(rec.key); }
    })));
    return;
  }
  // 已加载的数据里没这个人：在两个系统里按姓名找，找到后说明暂无交手记录
  const seq = querySeq;
  $('h2hResult').innerHTML = '<div class="meet">查询中…</div>';
  const [cma, fqe] = await Promise.all([
    cmaFindByName(q).catch(() => []),
    fqeSearchByName(q).catch(() => [])
  ]);
  if (seq !== querySeq) return; // 搜索期间已开始新查询，这批候选作废
  const items = [];
  cma.forEach(c => items.push({
    title: c.name,
    sub: 'CMA ' + c.id + (c.rating ? ' · 等级分 ' + c.rating : ''),
    pick: () => {
      if (meetingsById(c.id)) return;
      $('h2hResult').innerHTML = '<div class="meet">与 ' + esc(c.name) + '（CMA ' + c.id + '）暂无交手记录。</div>';
    }
  }));
  fqe.forEach(c => items.push({
    title: c.name,
    sub: 'FQE ' + c.matricule + (c.region ? ' · ' + c.region : ''),
    pick: () => {
      if (meetingsById(c.matricule)) return;
      $('h2hResult').innerHTML = '<div class="meet">与 ' + esc(c.name) + '（FQE ' + c.matricule + '）暂无交手记录。</div>';
    }
  }));
  if (!items.length) {
    $('h2hResult').innerHTML = '<div class="meet">找不到叫「' + esc(q) + '」的棋手（CMA 和 FQE 都没有）。</div>';
    return;
  }
  if (items.length === 1) { items[0].pick(); return; }
  showChooser('找到 ' + items.length + ' 位「' + q + '」，请选择（与当前棋手暂无交手记录）', items);
}

async function runH2HById(oid) {
  if (meetingsById(oid)) return;
  // No meetings in loaded data — fetch the opponent's name for a clearer answer.
  const seq = querySeq;
  $('h2hResult').innerHTML = '<div class="meet">查询中…</div>';
  let nameNote = '';
  try {
    const parsed = parsePlayerPage(await fetchText(BASE + '/ratings/id/' + oid));
    if (parsed) nameNote = '（' + parsed.info.name + '）';
  } catch (e) {}
  if (!nameNote) {
    try {
      const p = await fqeProfile(oid);
      if (p && p.name) nameNote = '（' + p.name + '，FQE 会员）';
    } catch (e) {}
  }
  if (seq !== querySeq) return; // 期间已开始新查询，这条旧结论不写了
  if (!nameNote) nameNote = '（该 ID 不存在）';
  $('h2hResult').innerHTML = '<div class="meet">与 ID ' + esc(oid) + ' ' + esc(nameNote) + ' 暂无交手记录。</div>';
}

/* ---------- init ---------- */

document.addEventListener('DOMContentLoaded', () => {
  $('btnPlayer').addEventListener('click', () => runPlayerQuery($('playerId').value));
  $('playerId').addEventListener('keydown', e => { if (e.key === 'Enter') runPlayerQuery($('playerId').value); });
  $('btnH2H').addEventListener('click', runH2H);
  $('oppId').addEventListener('keydown', e => { if (e.key === 'Enter') runH2H(); });
  $('btnFqeBind').addEventListener('click', bindFqeManual);
  $('fqeMatricule').addEventListener('keydown', e => { if (e.key === 'Enter') bindFqeManual(); });
  $('btnYear').addEventListener('click', setYearFilter);
  $('yearInput').addEventListener('keydown', e => { if (e.key === 'Enter') setYearFilter(); });
  document.querySelectorAll('.chip').forEach(ch => {
    ch.addEventListener('click', () => { $('playerId').value = ch.getAttribute('data-id'); runPlayerQuery(ch.getAttribute('data-id')); });
  });
  // 公开版：不预置任何棋手，打开后由用户输入姓名或编号查询。
  setStatus('输入棋手姓名，或任一系统的编号开始查询。');
});
