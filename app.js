'use strict';
/* LEVEL//UP — vanilla JS, IndexedDB, no network. State in S is loaded from the DB;
   every calculation reads S only (single source of truth), every write goes DB-first. */
const VER = '2.0.0', DBV = 3;
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- Dates: local YYYY-MM-DD strings only; never UTC conversion ---------- */
const p2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addD = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return ymd(d); };
const today = () => ymd(new Date());
const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && ymd(parse(s)) === s;
const dow = s => parse(s).getDay();
const weekStart = s => addD(s, -((dow(s) + 6) % 7)); // weeks start Monday
const fmtLong = s => parse(s).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const fmtShort = s => parse(s).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const pctTxt = p => p == null ? '—' : (Math.round(p * 10) / 10) + '%';
const DAYS = [['Mon', 1], ['Tue', 2], ['Wed', 3], ['Thu', 4], ['Fri', 5], ['Sat', 6], ['Sun', 0]];

/* ---------- IndexedDB helper layer ---------- */
const STORES = { habits: 'id', completions: 'id', dopamine: 'id', settings: 'key', notes: 'id' };
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('levelup', DBV);
    // Migrations: add `if (e.oldVersion < 2) {...}` blocks here for future schema changes.
    r.onupgradeneeded = e => {
      const d = r.result, t = r.transaction;
      if (e.oldVersion < 1) {
        for (const [n, k] of Object.entries(STORES)) d.createObjectStore(n, { keyPath: k });
        t.objectStore('completions').createIndex('habitId', 'habitId');
        t.objectStore('completions').createIndex('date', 'date');
        t.objectStore('dopamine').createIndex('date', 'date');
        
      }
      if (e.oldVersion < 2) { // v2: per-day habit notes store
        if (!d.objectStoreNames.contains('notes')) d.createObjectStore('notes', { keyPath: 'id' });
        const ns = t.objectStore('notes'); if (!ns.indexNames.contains('habitId')) ns.createIndex('habitId', 'habitId');
      }
      if (e.oldVersion < 3) { // v3: Quests removed
        ['quests', 'questProgress'].forEach(n => { if (d.objectStoreNames.contains(n)) d.deleteObjectStore(n); });
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const tx = (names, fn) => new Promise((res, rej) => {
  const t = db.transaction(names, 'readwrite');
  t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error || new Error('Transaction failed'));
  fn(t);
});
const getAll = n => new Promise((res, rej) => { const q = db.transaction(n).objectStore(n).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
const put = (n, v) => tx(n, t => t.objectStore(n).put(v));
const del = (n, k) => tx(n, t => t.objectStore(n).delete(k));

/* ---------- State ---------- */
const S = { habits: [], done: new Set(), skip: new Set(), notes: new Map(), fails: new Set(), set: {} };
async function loadAll() {
  const [h, c, d, st, nt] = await Promise.all(Object.keys(STORES).map(getAll));
  S.habits = h; S.done = new Set(c.filter(x => x.kind !== 'skip').map(x => x.id)); S.skip = new Set(c.filter(x => x.kind === 'skip').map(x => x.id)); S.notes = new Map(nt.map(x => [x.id, x.text])); S.fails = new Set(d.map(x => x.id));
  S.set = {}; st.forEach(x => S.set[x.key] = x.value);
}
// Habit order: h.order is a unique 0..n-1 position; list order = checklist order everywhere.
async function normOrder() {
  const hs = S.habits.map((h, i) => [h, i]).sort((a, b) => ((a[0].order ?? 1e9) - (b[0].order ?? 1e9)) || a[1] - b[1]).map(x => x[0]), ch = [];
  hs.forEach((h, i) => { if (h.order !== i) { h.order = i; ch.push(h); } });
  S.habits = hs; if (ch.length) await tx('habits', t => ch.forEach(h => t.objectStore('habits').put(h)));
}
async function moveHabit(id, dir) {
  const d = ui.sel, g = (S.habits.find(h => h.id === id) || {}).group || '', list = S.habits.filter(h => (h.group || '') === g && (fixedOn(h, d) || weeklyOn(h, d)));
  const a = list.find(h => h.id === id), b = a && list[list.indexOf(a) + dir]; if (!b) return;
  [a.order, b.order] = [b.order, a.order];
  await tx('habits', t => { t.objectStore('habits').put(a); t.objectStore('habits').put(b); });
  S.habits.sort((x, y) => x.order - y.order);
}
const setSet = async (k, v) => { await put('settings', { key: k, value: v }); S.set[k] = v; };

/* ---------- Habit rules ----------
   A habit counts on date d only if: d >= its own start date, it was not archived on d,
   and the schedule version in force on d includes that weekday. Adding habits later,
   renaming, archiving or re-scheduling therefore never alters older days.
   h.schedules = [{from, mode:'daily'|'days'|'weekly', days:[], n}] sorted by `from`.
   h.off = [[fromDate, toDate|null)] archive periods.
   'weekly' (N times per week) habits are flexible: they are checkable any active day and
   show weekly progress, but are NOT part of the daily percentage (no fixed day to miss). */
const activeOn = (h, d) => d >= h.start && !(h.off || []).some(p => d >= p[0] && (!p[1] || d < p[1]));
const schedAt = (h, d) => { let s = h.schedules[0]; for (const x of h.schedules) if (x.from <= d) s = x; return s; };
const fixedOn = (h, d) => { if (!activeOn(h, d)) return false; const s = schedAt(h, d); return s.mode === 'daily' || (s.mode === 'days' && s.days.includes(dow(d))); };
const weeklyOn = (h, d) => activeOn(h, d) && schedAt(h, d).mode === 'weekly';
const isDone = (h, d) => S.done.has(h.id + '|' + d);
const isCollapsed = id => (S.set.collapsed || []).includes(id);
const isArchived = h => (h.off || []).some(p => !p[1]);
const weekCount = (h, d) => { const w = weekStart(d); let n = 0; for (let i = 0; i < 7; i++) if (isDone(h, addD(w, i))) n++; return n; };
function dayStats(d, g) { // g: optional group filter ('' = general, 'face', 'hair')
  const hs = S.habits.filter(h => (g == null || (h.group || '') === g) && fixedOn(h, d) && !S.skip.has(h.id + '|' + d)), done = hs.filter(h => isDone(h, d)); // skipped days don't count
  return { hs, total: hs.length, n: done.length, pct: hs.length ? done.length / hs.length * 100 : null };
}
function habitStats(h) {
  // Streak freeze: per habit, the first miss in each week (or month) is forgiven — it doesn't break the streak
  // (percentages are NOT changed by freezes). Skipped days are ignored entirely.
  const t = today(), fm = S.set.freeze || 'week', used = new Set(); let run = 0, best = 0, sched = 0, done = 0, all = 0, frozen = 0;
  for (const k of S.done) if (k.startsWith(h.id + '|')) all++;
  for (let d = h.start; d <= t; d = addD(d, 1)) {
    if (!fixedOn(h, d) || S.skip.has(h.id + '|' + d)) continue; sched++;
    if (isDone(h, d)) { done++; run++; if (run > best) best = run; }
    else if (d !== t) { const k = fm === 'month' ? d.slice(0, 7) : weekStart(d); if (fm !== 'off' && !used.has(k)) { used.add(k); frozen++; } else run = 0; }
  }
  return { cur: run, best, sched, done, all, rate: sched ? done / sched * 100 : null, frozen };
}
const schedText = s => s.mode === 'daily' ? 'Every day' : s.mode === 'weekly' ? `${s.n}× per week (flexible)` : DAYS.filter(x => s.days.includes(x[1])).map(x => x[0]).join(', ');

/* ---------- Dopamine rules: only failures are stored; elapsed days default to success ---------- */
const dopStart = () => S.set.dopStart || today();
const dopFail = d => S.fails.has(d);
function dopStats(y, m) {
  const t = today(), st = dopStart(); let run = 0, best = 0, succ = 0, fail = 0, num = 0, den = 0;
  for (let d = st; d <= t; d = addD(d, 1)) { if (dopFail(d)) { fail++; run = 0; } else { succ++; run++; if (run > best) best = run; } }
  if (y != null) {
    const f = `${y}-${p2(m + 1)}-01`, l = `${y}-${p2(m + 1)}-${p2(new Date(y, m + 1, 0).getDate())}`;
    for (let d = f < st ? st : f; d <= l && d <= t; d = addD(d, 1)) { den++; if (!dopFail(d)) num++; }
  }
  return { cur: run, best, succ, fail, num, den, rate: den ? num / den * 100 : null };
}

/* ---------- UI state & helpers ---------- */
const nowD = new Date();
const mo0 = () => ({ y: nowD.getFullYear(), m: nowD.getMonth() });
const ui = { tab: 'dash', sel: today(), mo: { dash: mo0(), dop: mo0(), hd: mo0() }, hab: null, quest: null, sheet: null };
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2400); }
const mnav = k => `<div class="mnav"><button data-act="mprev" data-k="${k}" aria-label="Previous month">‹</button><strong>${new Date(ui.mo[k].y, ui.mo[k].m, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</strong><button data-act="mnext" data-k="${k}" aria-label="Next month">›</button><button data-act="mtoday" data-k="${k}">Today</button></div>`;
function cal(y, m, cellFn, act, x = '') {
  const lead = (new Date(y, m, 1).getDay() + 6) % 7, n = new Date(y, m + 1, 0).getDate(), t = today();
  let h = '<div class="cal">' + 'MTWTFSS'.split('').map(x => `<b class="dn" aria-hidden="true">${x}</b>`).join('');
  for (let i = 0; i < lead; i++) h += '<i></i>';
  for (let d = 1; d <= n; d++) {
    const s = `${y}-${p2(m + 1)}-${p2(d)}`, c = cellFn(s);
    h += `<button class="cell ${c.cls}${s === t ? ' today' : ''}" data-act="${act}" data-d="${s}" ${x} aria-label="${fmtShort(s)}: ${esc(c.aria)}"><span>${d}</span><small>${c.txt}</small></button>`;
  }
  return h + '</div>';
}
const bar = p => `<div class="bar" role="progressbar" aria-valuenow="${Math.round(p)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${p}%"></i></div>`;

/* ---------- Views ---------- */
function checklist(d, tools, g, openOnly) { // tools: true = reorder arrows; 'bare' = grid only; otherwise grid + summary. openOnly: only unticked, max 6
  const fut = d > today(), st = dayStats(d, g);
  let vis = S.habits.filter(h => (g == null || (h.group || '') === g) && (fixedOn(h, d) || weeklyOn(h, d)));
  if (openOnly) vis = vis.filter(h => !S.done.has(h.id + '|' + d)).slice(0, 6);
  const pin = (h, i) => {
    const id = h.id + '|' + d, sk = S.skip.has(id), on = S.done.has(id), nm = esc(h.name), note = S.notes.get(id);
    const sub = sk ? 'Skipped · rest day' : weeklyOn(h, d) ? `${weekCount(h, d)}/${schedAt(h, d).n} this week` : (c => c >= 2 ? c + 'd streak' : '')(habitStats(h).cur);
    return `<div class="pin${on ? ' on' : ''}${sk ? ' skip' : ''}"><button class="pk" data-act="tog" data-h="${h.id}" data-d="${d}" aria-pressed="${on}" aria-label="${nm}: ${on ? 'done' : sk ? 'skipped' : 'not done'}" ${fut ? 'disabled' : ''}><span class="ck" aria-hidden="true">${on ? '✓' : sk ? 'S' : ''}</span><b>${nm}</b>${sub ? `<small>${sub}</small>` : ''}${note ? `<small class="nt">“${esc(note)}”</small>` : ''}</button>
<div class="pt">${tools === true ? `<button data-act="hmove" data-h="${h.id}" data-dir="-1" aria-label="Move ${nm} earlier" ${i === 0 ? 'disabled' : ''}>‹</button><button data-act="hmove" data-h="${h.id}" data-dir="1" aria-label="Move ${nm} later" ${i === vis.length - 1 ? 'disabled' : ''}>›</button>` : ''}<button data-act="dhopen" data-h="${h.id}" data-d="${d}" aria-label="Skip, note or details for ${nm}">⋯</button></div></div>`;
  };
  const grid = vis.length ? `<div class="pins">${vis.map((h, i) => pin(h, i)).join('')}</div>` : (openOnly ? '<p class="empty">Everything scheduled for today is ticked off.</p>' : '<p class="empty">Nothing scheduled for this day.</p>');
  return (tools === true || tools === 'bare') ? grid : `<div class="sum"><b>${pctTxt(st.pct)}</b>${st.n}/${st.total} completed · ${st.total - st.n} remaining${fut ? ' · future date' : ''}</div>` + grid;
}
function vDash() {
  const t = today(), st = dayStats(t), d = dopStats(), { y, m } = ui.mo.dash;
  const mini = (g, l, tab) => { const s = dayStats(t, g); return `<button class="mb" data-act="tab" data-t="${tab}" aria-label="${l}: ${s.n} of ${s.total} done. Open ${l}"><span class="lbl">${l}</span><b>${s.total ? s.n + '/' + s.total : '—'}</b>${bar(s.pct || 0)}</button>`; };
  const dashCell = s => {
    if (s > t) return { cls: 'fut', txt: '', aria: 'future' };
    const x = dayStats(s); if (x.pct == null) return { cls: 'fut', txt: '—', aria: 'no habits' };
    const cls = x.pct >= 100 ? 'ok' : (s === t || x.n) ? 'part' : 'bad'; // today stays neutral until the day is over
    return { cls, txt: Math.round(x.pct) + '%', aria: `${x.n} of ${x.total} done` };
  };
  return `<header class="top"><div><h1>LEVEL//UP</h1><p>${fmtLong(t)}</p></div><div class="btns tight"><button class="btn sm alt" data-act="stats">Stats</button><button class="btn sm alt" data-act="settings">Settings</button></div></header>
<section class="card hero"><span class="lbl">Today overall</span><div class="big">${pctTxt(st.pct)}</div>${bar(st.pct || 0)}<p>${st.total ? `${st.n} done · ${st.total - st.n} to go` : 'Nothing scheduled today'}</p></section>
<div class="minis">${mini('', 'Habits', 'hab')}${mini('face', 'Face', 'face')}${mini('hair', 'Hair', 'hair')}</div>
<button class="card ds" data-act="tab" data-t="dop"><span class="lbl">Dopamine streak</span><div class="dsr"><b>${d.cur}d</b><span>best ${d.best}d · ${s_(d)}</span></div></button>
<div class="sech"><h2>Up next</h2></div>
${S.habits.length ? checklist(t, 'bare', null, true) : '<p class="empty">Nothing here yet. Add habits in Habits, or install the Face and Hair routines.</p>'}
${rvCard(t)}
<section class="card"><h2>Calendar</h2>${mnav('dash')}${cal(y, m, dashCell, 'dday')}<p class="legend">Lime = all done · Yellow = partial or today · Red = missed · Grey = future or none. Tap a day to view or fix it.</p></section>`;
}
const s_ = d => d.den !== undefined && d.fail ? d.fail + ' slip' + (d.fail > 1 ? 's' : '') + ' total' : 'no slips logged';
function vDop() {
  const { y, m } = ui.mo.dop, s = dopStats(y, m), t = today(), st = dopStart();
  const c = d => d > t ? { cls: 'fut', txt: '', aria: 'future' } : d < st ? { cls: 'off', txt: '', aria: 'before tracking' } : dopFail(d) ? { cls: 'bad', txt: '✗', aria: 'unsuccessful' } : { cls: 'ok', txt: '✓', aria: 'successful' };
  return `<header class="top"><div><h1>Dopamine</h1><p>Private tracker. Unmarked past days count as successful.</p></div></header>
<div class="grid2"><div class="card hero"><span class="lbl">Current streak</span><div class="big m">${s.cur}d</div></div><div class="card"><span class="lbl">Best streak</span><div class="big m">${s.best}d</div></div></div>
<div class="grid2"><div class="card"><span class="lbl">Successes</span><div class="big m">${s.succ}</div></div><div class="card"><span class="lbl">Failures</span><div class="big m">${s.fail}</div></div></div>
<section class="card"><span class="lbl">This month</span><div class="big m">${pctTxt(s.rate)}</div><p>${s.den ? `${s.num}/${s.den} successful days` : 'No elapsed days yet this month'}</p></section>
<section class="card">${mnav('dop')}${cal(y, m, c, 'dopday')}<p class="legend">✓ Green = successful · ✗ Red = unsuccessful · Grey = future. Tap a past day to change it.</p>
<label class="f" for="ds">Tracking since</label><input id="ds" type="date" value="${st}" max="${t}" data-act="dopstart"></section>`;
}
const hCell = h => d => {
  const t = today();
  if (d > t) return { cls: 'fut', txt: '', aria: 'future' };
  if (!activeOn(h, d)) return { cls: 'off', txt: '·', aria: 'not active' };
  if (S.skip.has(h.id + '|' + d)) return { cls: 'skip', txt: 'S', aria: 'skipped' };
  if (isDone(h, d)) return { cls: 'ok', txt: '✓', aria: 'done' };
  if (fixedOn(h, d)) return d === t ? { cls: 'part', txt: '', aria: 'today, not done' } : { cls: 'bad', txt: '✗', aria: 'missed' };
  return { cls: 'off', txt: '·', aria: 'not scheduled' };
};
const GROUPS = { face: 'Face', hair: 'Hair' };
const BLURB = { face: 'Skin, posture, grooming — a leaner, sharper look', hair: 'Scalp, wash rhythm and upkeep' };
const seg = (items, cur, act) => `<div class="seg" role="group">${items.map(([v, l]) => `<button data-act="${act}" data-v="${v}" aria-pressed="${cur === v}">${l}</button>`).join('')}</div>`;
const dayHead = (d, st) => `<div class="mnav"><button data-act="dprev" aria-label="Previous day">‹</button><strong>${d === today() ? 'Today · ' : ''}${fmtShort(d)}</strong><button data-act="dnext" aria-label="Next day">›</button><button data-act="dtoday">Today</button></div>
<section class="strip"><div class="sp"><b>${pctTxt(st.pct)}</b><span>${st.total ? `${st.n}/${st.total} done` : 'nothing scheduled'}</span></div>${bar(st.pct || 0)}</section>`;
const archList = hs => hs.length ? '<div class="sech"><h2>Archived</h2></div>' + hs.map(h => `<div class="arow"><b>${esc(h.name)}</b><button class="btn sm alt" data-act="hopen" data-h="${h.id}">History</button></div>`).join('') : '';
const habSeg = () => seg([['today', 'Today'], ['cal', 'Calendars']], ui.hview || 'today', 'hview');
function vHab() {
  if (ui.hview === 'cal') return vCals();
  const d = ui.sel, hs = S.habits.filter(h => !h.group);
  return `<header class="top"><div><h1>Habits</h1></div><button class="btn sm" data-act="newhab" data-g="">+ New habit</button></header>${habSeg()}
${hs.length ? dayHead(d, dayStats(d, '')) + `<section class="checks">${checklist(d, true, '')}</section><p class="note">Tap a block to tick it · ‹ › reorder · ⋯ skip, note, details</p>` : '<section class="card"><h2>Start here</h2><p>Add your own habits with “+ New habit”, or use the ready-made Face and Hair routines.</p></section>'}
${archList(hs.filter(isArchived))}`;
}
function vGroup(g) {
  const d = ui.sel, title = GROUPS[g], hs = S.habits.filter(h => h.group === g), missing = ROUTINES[g].filter(r => !S.habits.some(h => h.tpl === r.k));
  const sched = r => schedText({ mode: r.m, days: r.d || [], n: 0 });
  return `<header class="top"><div><h1>${title}</h1><p>${BLURB[g]}</p></div><button class="btn sm" data-act="newhab" data-g="${g}">+ Habit</button></header>
${hs.length ? dayHead(d, dayStats(d, g)) + `<section class="checks">${checklist(d, true, g)}</section><p class="note">Tap to tick · ⋯ shows how-to, skip and notes</p>`
  : `<section class="card hero"><h2>Your ${title.toLowerCase()} routine is ready</h2><p>${ROUTINES[g].length} simple habits, some daily and some every few days. Tap once to add them all — you can edit, reorder or delete any of them.</p><ul class="rl">${ROUTINES[g].map(r => `<li><b>${esc(r.name)}</b><span>${sched(r)}</span></li>`).join('')}</ul><button class="btn alt wide" data-act="routine" data-g="${g}">Add the ${title.toLowerCase()} routine</button></section>`}
${hs.length && missing.length ? `<button class="btn alt wide" data-act="routine" data-g="${g}">Add missing starter habits (${missing.length})</button>` : ''}
<details class="card guide"><summary>How this routine works</summary>${GUIDE[g]}</details>
${archList(hs.filter(isArchived))}`;
}
function vCals() {
  const { y, m } = ui.mo.hd, secs = [['', 'Habits'], ['face', 'Face'], ['hair', 'Hair']];
  const card = h => {
    const col = isCollapsed(h.id), s = habitStats(h), nm = esc(h.name);
    return `<article class="ccard"><div class="chd"><button class="ctog" data-act="hcol" data-h="${h.id}" aria-expanded="${!col}"><i>${col ? '▸' : '▾'}</i><b>${nm}</b></button><span class="chip">${s.sched ? s.cur + 'd · ' + pctTxt(s.rate) : s.all + ' done'}</span><button class="ib s" data-act="hopen" data-h="${h.id}" aria-label="Details for ${nm}">⋯</button></div>${col ? '' : `<div class="mini">${cal(y, m, hCell(h), 'hday', `data-h="${h.id}"`)}</div>`}</article>`;
  };
  const body = secs.map(([g, l]) => { const hs = S.habits.filter(h => (h.group || '') === g && !isArchived(h)); return hs.length ? `<div class="sech"><h2>${l}</h2></div>` + hs.map(card).join('') : ''; }).join('');
  return `<header class="top"><div><h1>Habits</h1></div><button class="btn sm" data-act="newhab" data-g="">+ New habit</button></header>${habSeg()}
${body ? `${mnav('hd')}<div class="btns tight" style="margin:0 0 6px"><button class="btn sm alt" data-act="hall" data-v="0">Expand all</button><button class="btn sm alt" data-act="hall" data-v="1">Collapse all</button></div>${body}` : '<p class="empty">No habits yet.</p>'}`;
}
function vHD() {
  const h = S.habits.find(x => x.id === ui.hab); if (!h) return '';
  const s = habitStats(h), { y, m } = ui.mo.hd, t = today();
  const c = hCell(h);
  return `<h2>${esc(h.name)}</h2><p>${esc(schedText(schedAt(h, t)))}${isArchived(h) ? ' · ARCHIVED' : ''}<br>Since ${fmtShort(h.start)}${h.desc ? '<br>' + esc(h.desc) : ''}</p>${h.tip ? `<p class="tip">${esc(h.tip)}</p>` : ''}
<div class="grid3"><div class="stat"><b>${s.cur}</b><span>streak</span></div><div class="stat"><b>${s.best}</b><span>best</span></div><div class="stat"><b>${s.sched ? pctTxt(s.rate) : '—'}</b><span>${s.done}/${s.sched} scheduled</span></div></div>
<p class="note">Total completions: ${s.all} · streak freeze: ${(S.set.freeze || 'week') === 'off' ? 'off' : '1 save per ' + (S.set.freeze || 'week')} (used ${s.frozen}×)</p>${mnav('hd')}${cal(y, m, c, 'hday')}<p class="legend">✓ done · ✗ missed · S skipped · · not scheduled. Tap a day for status and notes.</p>
${notesList(h)}<div class="btns"><button class="btn alt" data-act="edithab" data-h="${h.id}">Edit</button><button class="btn alt" data-act="harch" data-h="${h.id}">${isArchived(h) ? 'Restore' : 'Archive'}</button><button class="btn red" data-act="hdel" data-h="${h.id}">Delete</button></div>`;
}
function habitForm(h, g) {
  const s = h ? schedAt(h, today()) : { mode: 'daily', days: [], n: 3 };
  return `<h2>${h ? 'Edit habit' : 'New habit'}</h2><form data-form="habit"><input type="hidden" name="id" value="${h ? h.id : ''}"><input type="hidden" name="group" value="${esc(h ? h.group || '' : g || '')}">
<label class="f" for="hn">Name</label><input id="hn" name="name" required maxlength="60" value="${esc(h && h.name)}">
<label class="f" for="hdsc">Description (optional)</label><input id="hdsc" name="desc" maxlength="120" value="${esc(h && h.desc)}">
<label class="f" for="hc">Category (optional)</label><input id="hc" name="cat" maxlength="30" value="${esc(h && h.cat)}">
${h ? '' : `<label class="f" for="hs">Start date</label><input id="hs" type="date" name="start" value="${today()}" required>`}
<label class="f" for="hm">Schedule</label><select id="hm" name="mode"><option value="daily"${s.mode === 'daily' ? ' selected' : ''}>Every day</option><option value="days"${s.mode === 'days' ? ' selected' : ''}>Specific weekdays</option><option value="weekly"${s.mode === 'weekly' ? ' selected' : ''}>N times per week (flexible)</option></select>
<label class="f">Weekdays (for “specific weekdays”)</label><div class="days">${DAYS.map(([n, i]) => `<label><input type="checkbox" name="days" value="${i}"${s.days.includes(i) ? ' checked' : ''}>${n}</label>`).join('')}</div>
<label class="f" for="hnn">Times per week (for “N times per week”)</label><input id="hnn" type="number" name="n" min="1" max="7" value="${s.n || 3}">
${h ? '<p class="note">Schedule changes apply from today. Past days keep their original schedule.</p>' : ''}
<div class="btns"><button class="btn" type="submit">Save habit</button></div></form>`;
}
/* ---------- Extras: celebration, weekly review, stats, day sheet, preferences ---------- */
let flashT;
function perfectRun() { // consecutive days at 100% (days with nothing scheduled are ignored)
  const t = today(), st = S.habits.reduce((m, h) => h.start < m ? h.start : m, t); let run = 0, best = 0;
  for (let d = st; d <= t; d = addD(d, 1)) { const p = dayStats(d).pct; if (p == null) continue; if (p >= 100) { run++; if (run > best) best = run; } else if (d !== t) run = 0; }
  return { cur: run, best };
}
function flash() {
  const r = perfectRun(), sub = r.cur >= 2 ? `${r.cur} perfect days in a row${r.cur >= r.best ? ' · new best!' : ' · best ' + r.best}` : r.best > 1 ? `Best run: ${r.best} days` : 'Nice work';
  const f = $('#flash'); f.innerHTML = `<b>100%</b><span>Day complete</span><small>${sub}</small>`; f.classList.add('on');
  clearTimeout(flashT); flashT = setTimeout(() => f.classList.remove('on'), 2800);
}
function nudge() { const st = dayStats(today()), left = st.total - st.n; if (S.set.nudge !== false && left > 0) toast(`${left} habit${left > 1 ? 's' : ''} left today`); }
function applyPrefs() {
  const th = S.set.theme || 'light', dark = th === 'dark' || (th === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.zoom = { small: .92, normal: 1, large: 1.15, xl: 1.3 }[S.set.textsize || 'normal'];
}
function prefsHTML() {
  const o = (k, v, l, d) => `<option value="${v}"${(S.set[k] || d) === v ? ' selected' : ''}>${l}</option>`;
  return `<h3>Appearance</h3><label class="f" for="pt">Theme</label><select id="pt" data-act="pref" data-k="theme">${o('theme', 'light', 'Light', 'light')}${o('theme', 'dark', 'Dark', 'light')}${o('theme', 'system', 'Follow phone', 'light')}</select>
<label class="f" for="ps">Text size</label><select id="ps" data-act="pref" data-k="textsize">${o('textsize', 'small', 'Small', 'normal')}${o('textsize', 'normal', 'Normal', 'normal')}${o('textsize', 'large', 'Large', 'normal')}${o('textsize', 'xl', 'Extra large', 'normal')}</select>
<h3>Habits</h3><label class="f" for="pf">Streak freeze</label><select id="pf" data-act="pref" data-k="freeze">${o('freeze', 'week', '1 save per week', 'week')}${o('freeze', 'month', '1 save per month', 'week')}${o('freeze', 'off', 'Off', 'week')}</select>
<label class="row"><input type="checkbox" data-act="pref" data-k="nudge" ${S.set.nudge !== false ? 'checked' : ''}><span>Show “habits left today” when I open the app</span></label>`;
}
function weekReview(ws) {
  const t = today(), per = new Map(); let n = 0, tot = 0;
  for (let i = 0; i < 7; i++) {
    const d = addD(ws, i); if (d > t) break; const s = dayStats(d); n += s.n; tot += s.total;
    s.hs.forEach(h => { const r = per.get(h.id) || { name: h.name, n: 0, t: 0 }; r.t++; if (isDone(h, d)) r.n++; per.set(h.id, r); });
  }
  return { pct: tot ? n / tot * 100 : null, per: [...per.values()].map(r => ({ ...r, rate: r.n / r.t * 100 })).sort((a, b) => b.rate - a.rate) };
}
function reviewHTML(ws) {
  const w = weekReview(ws), p = weekReview(addD(ws, -7)); if (w.pct == null) return '<p class="empty">No habit data for this week yet.</p>';
  const diff = p.pct == null ? null : Math.round((w.pct - p.pct) * 10) / 10, best = w.per[0], worst = w.per[w.per.length - 1];
  return `<div class="rv"><b class="rvn">${pctTxt(w.pct)}</b><span>${diff == null ? 'first tracked week' : (diff >= 0 ? '▲ ' : '▼ ') + Math.abs(diff) + ' pts vs last week (' + pctTxt(p.pct) + ')'}</span></div>
<p><b>Strongest:</b> ${esc(best.name)} ${pctTxt(best.rate)} (${best.n}/${best.t})</p>${worst !== best ? `<p><b>Room to grow:</b> ${esc(worst.name)} ${pctTxt(worst.rate)} (${worst.n}/${worst.t})</p>` : ''}`;
}
function rvCard(t) { // shown on Sunday (this week) and Monday (last week)
  const w = dow(t); if (w !== 0 && w !== 1) return '';
  return `<section class="card"><h2>Weekly review · ${w === 1 ? 'last week' : 'this week'}</h2>${reviewHTML(w === 1 ? addD(weekStart(t), -7) : weekStart(t))}</section>`;
}
function notesList(h) {
  const ns = [...S.notes].filter(([k]) => k.startsWith(h.id + '|')).sort((a, b) => a[0].split('|')[1] < b[0].split('|')[1] ? 1 : -1).slice(0, 8);
  return ns.length ? '<h3>Recent notes</h3>' + ns.map(([k, v]) => `<p><b>${fmtShort(k.split('|')[1])}</b> ${esc(v)}</p>`).join('') : '';
}
function vDH() { // one habit on one day: status, skip, note
  const { h: hid, d, from } = ui.dh, h = S.habits.find(x => x.id === hid); if (!h) return '';
  const id = hid + '|' + d, st = S.done.has(id) ? 'done' : S.skip.has(id) ? 'skip' : 'none', can = d <= today() && activeOn(h, d);
  const b = (v, l) => `<button class="btn ${st === v ? '' : 'alt'}" data-act="dhset" data-v="${v}" aria-pressed="${st === v}" ${can ? '' : 'disabled'}>${l}</button>`;
  return `${from ? '<button class="btn sm alt" data-act="dhback">‹ Back</button>' : ''}<h2>${esc(h.name)}</h2><p>${fmtLong(d)}</p>${h.tip ? `<p class="tip">${esc(h.tip)}</p>` : ''}
<div class="btns">${b('done', 'Done')}${b('none', 'Not done')}${b('skip', 'Skip (rest day)')}</div>
<p class="note">${can ? 'Skipped days leave that day’s percentage and never break the streak.' : 'Not editable (future date, or before the habit started).'}</p>
<label class="f" for="dhn">Note (optional)</label><input id="dhn" maxlength="120" placeholder="e.g. ran 5km" value="${esc(S.notes.get(id) || '')}" ${can ? '' : 'disabled'}>
<div class="btns"><button class="btn" data-act="dhnote" ${can ? '' : 'disabled'}>Save note</button><button class="btn alt" data-act="hopen" data-h="${h.id}">Habit details</button></div>`;
}
const RNG = { 30: [30, 1], 90: [91, 7], 365: [364, 28] }; // range -> [days, days per bar]
function vStats() {
  const R = ui.range || 30, [days, bk] = RNG[R], t = today(), rows = [];
  for (let i = days - 1; i >= 0; i--) { const d = addD(t, -i); rows.push({ d, s: dayStats(d), wd: dow(d) }); }
  const per = new Map(), wd = Array.from({ length: 7 }, () => ({ n: 0, t: 0 })); let N = 0, T = 0;
  rows.forEach(r => { N += r.s.n; T += r.s.total; wd[r.wd].n += r.s.n; wd[r.wd].t += r.s.total; r.s.hs.forEach(h => { const p = per.get(h.id) || { name: h.name, n: 0, t: 0 }; p.t++; if (isDone(h, r.d)) p.n++; per.set(h.id, p); }); });
  const bks = []; for (let i = 0; i < rows.length; i += bk) { const sl = rows.slice(i, i + bk), n = sl.reduce((a, x) => a + x.s.n, 0), tt = sl.reduce((a, x) => a + x.s.total, 0); bks.push(tt ? n / tt * 100 : null); }
  const W = 300, H = 90, g = bks.length > 20 ? 1 : 3, bw = (W - (bks.length - 1) * g) / bks.length, avg = T ? N / T * 100 : null;
  const svg = `<svg viewBox="0 0 ${W} ${H + 3}" class="trend" role="img" aria-label="Completion trend, average ${pctTxt(avg)}">` + bks.map((v, i) => { const hh = v == null ? 2 : Math.max(3, v / 100 * H); return `<rect class="sb" ${v == null ? 'opacity=".25" ' : ''}x="${(i * (bw + g)).toFixed(1)}" y="${(H - hh).toFixed(1)}" width="${bw.toFixed(1)}" height="${hh.toFixed(1)}"/>`; }).join('') + `<line class="sl" x1="0" x2="${W}" y1="${H + 1}" y2="${H + 1}"/></svg>`;
  const order = [1, 2, 3, 4, 5, 6, 0], rs = order.map(i => wd[i].t ? wd[i].n / wd[i].t * 100 : null), top = Math.max(-1, ...rs.map(x => x == null ? -1 : x));
  const wdh = order.map((i, k) => `<div class="wc${rs[k] != null && rs[k] === top ? ' best' : ''}"><div class="wb"><i style="height:${rs[k] || 0}%"></i></div><b>${rs[k] == null ? '—' : Math.round(rs[k])}</b><span>${DAYS[k][0]}</span></div>`).join('');
  const hr = [...per.values()].sort((a, b) => b.n / b.t - a.n / a.t).map(p => `<div class="hr"><span>${esc(p.name)}</span>${bar(p.n / p.t * 100)}<b>${pctTxt(p.n / p.t * 100)}</b></div>`).join('');
  return `<h2>Stats</h2><div class="btns tight" style="margin-bottom:12px">${[30, 90, 365].map(r => `<button class="btn sm ${R === r ? '' : 'alt'}" data-act="statrange" data-r="${r}" aria-pressed="${R === r}">${r === 365 ? '1 year' : r + ' days'}</button>`).join('')}</div>
<h3>Completion trend</h3>${svg}<p class="note">Average ${pctTxt(avg)} · ${bk === 1 ? 'one bar per day' : bk === 7 ? 'one bar per week' : 'one bar per 4 weeks'}</p>
<h3>By habit</h3>${hr || '<p class="empty">No data in this range.</p>'}
<h3>Best weekday (% done)</h3><div class="wchart">${wdh}</div>
<h3>This week</h3>${reviewHTML(weekStart(t))}`;
}

/* ---------- Starter routines (Face / Hair): installed as normal habits tagged with group + tpl ---------- */
// m = schedule mode; d = weekdays (Mon=1 … Sat=6, Sun=0)
const ROUTINES = {
  face: [
    { k: 'f-am', name: 'Morning cleanse + moisturise', cat: 'Skin', m: 'daily', tip: 'Rinse with lukewarm water or a gentle cleanser, then a light non-greasy moisturiser. One minute.' },
    { k: 'f-spf', name: 'Sunscreen SPF 50', cat: 'Skin', m: 'daily', tip: 'Last step every morning, even when cloudy. Two finger-lengths for face and neck; reapply every 2–3 hours outdoors. The single best anti-ageing step in Sri Lanka’s sun.' },
    { k: 'f-pm', name: 'Night cleanse + moisturise', cat: 'Skin', m: 'daily', tip: 'Wash off sunscreen and sweat properly with a gentle cleanser for about 60 seconds, then moisturise.' },
    { k: 'f-ret', name: 'Retinoid at night', cat: 'Skin', m: 'days', d: [1, 3, 5], tip: 'Pea-size of adapalene 0.1% or a retinol on dry skin, before moisturiser. Start with 2 nights a week for the first month. Skip a night if skin is red or peeling.' },
    { k: 'f-exf', name: 'Gentle exfoliation', cat: 'Skin', m: 'days', d: [0], tip: 'Once a week at most: a mild BHA/AHA such as salicylic acid. Never on a retinoid night. Skip if irritated.' },
    { k: 'f-post', name: 'Posture reset (2 min)', cat: 'Posture', m: 'daily', tip: 'Back to a wall: 2×10 chin tucks, then 2×10 wall slides. Forward-head and rounded shoulders make the jaw and neck look softer.' },
    { k: 'f-teeth', name: 'Brush + floss', cat: 'Teeth', m: 'daily', tip: 'Brush twice, floss once at night. Healthy teeth and gums matter for your smile and lower-face look.' },
    { k: 'f-water', name: 'Water: about 2.5 L', cat: 'Lifestyle', m: 'daily', tip: 'Spread through the day; more if you sweat or train. Keep a bottle in sight.' },
    { k: 'f-sleep', name: 'Sleep 7–8 hours', cat: 'Lifestyle', m: 'daily', tip: 'Aim for a consistent bedtime. Short sleep shows up as puffiness, dark circles and dull skin. On a heavy roster week, use Skip rather than guilt.' },
    { k: 'f-groom', name: 'Grooming tidy-up', cat: 'Grooming', m: 'days', d: [2, 5], tip: 'Five minutes: tidy brows, clean up the beard/neck line, trim ear and nose hair.' },
    { k: 'f-photo', name: 'Weekly photo + fresh pillowcase', cat: 'Progress', m: 'days', d: [0], tip: 'Same light, same angle, relaxed face. Compare monthly, not daily. A clean pillowcase means fewer breakouts.' }
  ],
  hair: [
    { k: 'h-wash', name: 'Shampoo + rinse well', cat: 'Wash', m: 'days', d: [1, 3, 5, 0], tip: 'Focus on the scalp, massage with fingertips, rinse fully. Pat dry — don’t rub. Oily or sweaty scalp in the humidity? Add a wash day. Dandruff: anti-dandruff shampoo (ketoconazole or zinc) twice a week.' },
    { k: 'h-cond', name: 'Conditioner (lengths + ends)', cat: 'Wash', m: 'days', d: [1, 5], tip: 'Mid-length to ends, not the scalp. Leave 2 minutes, rinse. Short hair needs only a little.' },
    { k: 'h-mass', name: 'Scalp massage (4 min)', cat: 'Scalp', m: 'daily', tip: 'Slow circles with your fingertips. Small studies suggest it may slightly thicken hair; it is free and relaxing.' },
    { k: 'h-oil', name: 'Coconut oil pre-wash', cat: 'Care', m: 'days', d: [0], tip: 'Warm a little coconut oil, work it through, leave 30+ minutes before shampooing. It reduces damage from washing.' },
    { k: 'h-style', name: 'Quick style (comb + light product)', cat: 'Style', m: 'daily', tip: 'A wide-tooth comb on damp hair, then a small amount of light product. Keep heat tools to a minimum.' },
    { k: 'h-trim', name: 'Trim check + clean comb and towel', cat: 'Upkeep', m: 'days', d: [6], tip: 'Book a trim every 3–4 weeks to hold the shape. Wash your comb or brush and use a fresh towel.' }
  ]
};
const GUIDE = {
  face: '<p><b>What actually moves the needle:</b> body-fat level (your face gets leaner as you do), sleep, sun protection, skin care, posture, grooming and a good haircut. Facial exercises and “mewing” have very little evidence, so they are not in this routine.</p><p><b>Go slowly with products:</b> add one new thing at a time and give it two weeks. Retinoids can dry the skin — start gently and never skip sunscreen. Persistent acne or irritation? See a dermatologist.</p><p><b>Flexible by design:</b> some items are only on set weekdays. Use Skip on travel or rest days so your streak isn’t punished.</p>',
  hair: '<p><b>The basics:</b> a clean scalp, gentle handling and a good cut. In Sri Lanka’s heat and humidity, wash more often if your scalp gets oily or sweaty — add a day rather than stress.</p><p><b>Thinning?</b> Habits can’t reverse genetic hair loss. If you notice a receding hairline or crown thinning, see a doctor early; minoxidil and finasteride are the proven options and earlier is better.</p><p><b>Rhythm:</b> shampoo every second day (Mon/Wed/Fri/Sun), conditioner twice a week, oil on Sunday, trim check on Saturday.</p>'
};
async function installRoutine(g) {
  const have = new Set(S.habits.map(h => h.tpl)), t = today(), add = ROUTINES[g].filter(r => !have.has(r.k));
  if (!add.length) return toast('Routine already added');
  const hs = add.map((r, i) => ({ id: uid(), name: r.name, desc: '', cat: r.cat, group: g, tpl: r.k, tip: r.tip, start: t, schedules: [{ from: t, mode: r.m, days: r.d || [], n: 0 }], off: [], order: S.habits.length + i }));
  await tx('habits', tr => hs.forEach(h => tr.objectStore('habits').put(h)));
  S.habits.push(...hs); await normOrder(); refresh(); toast(`${hs.length} habits added`);
}
// Reset: three separate confirmations, then wipe every store (appearance preferences are kept)
async function resetAll() {
  if (!confirm('RESET — step 1 of 3\n\nThis permanently erases ALL habits, check-ins, notes and dopamine history on this device.\n\nTip: export a backup first (Settings → Export JSON).\n\nContinue?')) return;
  if (!confirm('RESET — step 2 of 3\n\nAre you sure? There is no undo and no cloud copy. Everything will be gone.')) return;
  if (!confirm('RESET — step 3 of 3 (FINAL)\n\nTap OK to erase everything and start with a clean slate.')) return;
  const keep = ['theme', 'textsize', 'freeze', 'nudge'].filter(k => S.set[k] !== undefined).map(k => ({ key: k, value: S.set[k] }));
  await tx(Object.keys(STORES), t => Object.keys(STORES).forEach(n => t.objectStore(n).clear()));
  await tx('settings', t => { keep.forEach(x => t.objectStore('settings').put(x)); t.objectStore('settings').put({ key: 'dopStart', value: today() }); });
  await loadAll(); ui.tab = 'dash'; ui.hview = 'today'; ui.sel = today(); closeSheet(); refresh(); toast('Clean slate — everything erased');
}

/* ---------- Rendering ---------- */
function render() {
  const v = { dash: vDash, hab: vHab, face: () => vGroup('face'), hair: () => vGroup('hair'), dop: vDop }[ui.tab];
  $('#app').innerHTML = (ui.fatal ? `<div class="banner">${esc(ui.fatal)}</div>` : '') + v();
  document.querySelectorAll('#nav button').forEach(b => b.dataset.t === ui.tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
}
const openSheet = fn => { ui.sheet = fn; renderSheet(); };
function renderSheet() { if (!ui.sheet) return; $('#sbody').innerHTML = ui.sheet(); $('#sheet').hidden = false; }
function closeSheet() { ui.sheet = null; $('#sheet').hidden = true; }
const refresh = () => { render(); renderSheet(); };

/* ---------- Actions ---------- */
// status: 'done' | 'none' | 'skip'. Done and skip are stored in `completions` (kind field); a day is only one of them.
async function setStatus(hid, d, st) {
  const h = S.habits.find(x => x.id === hid), id = hid + '|' + d;
  if (!h || !validDate(d) || d > today() || !activeOn(h, d)) return toast('Not editable on that date');
  if (st === 'none') await del('completions', id); else await put('completions', { id, habitId: hid, date: d, kind: st === 'skip' ? 'skip' : 'done' });
  S.done[st === 'done' ? 'add' : 'delete'](id); S.skip[st === 'skip' ? 'add' : 'delete'](id);
}
async function change(hid, d, st) {
  const t = today(), before = dayStats(t).pct; await setStatus(hid, d, st);
  if (dayStats(t).pct === 100 && before !== 100) flash();
}
const toggleHabit = (hid, d) => change(hid, d, S.done.has(hid + '|' + d) ? 'none' : 'done');
async function setNote(hid, d, text) {
  const id = hid + '|' + d, v = text.trim().slice(0, 120);
  if (v) { await put('notes', { id, habitId: hid, date: d, text: v }); S.notes.set(id, v); } else { await del('notes', id); S.notes.delete(id); }
}
async function saveHabit(f) {
  const fd = new FormData(f), name = fd.get('name').trim(); if (!name) return toast('Enter a name');
  const mode = fd.get('mode'), days = fd.getAll('days').map(Number), n = Math.min(7, Math.max(1, +fd.get('n') || 3));
  if (mode === 'days' && !days.length) return toast('Pick at least one weekday');
  const sch = { mode, days: mode === 'days' ? days : [], n: mode === 'weekly' ? n : 0 };
  const fields = { name, desc: fd.get('desc').trim(), cat: fd.get('cat').trim(), group: fd.get('group') || '' }, id = fd.get('id');
  let h = id && S.habits.find(x => x.id === id);
  if (h) {
    const cur = schedAt(h, today());
    if (JSON.stringify([cur.mode, cur.days, cur.n]) !== JSON.stringify([sch.mode, sch.days, sch.n])) {
      const from = today() > h.start ? today() : h.start; // effective-dated: history keeps old version
      h.schedules = h.schedules.filter(x => x.from < from).concat({ from, ...sch });
    }
    Object.assign(h, fields);
  } else {
    const start = fd.get('start'); if (!validDate(start)) return toast('Invalid start date');
    h = { id: uid(), ...fields, start, schedules: [{ from: start, ...sch }], off: [], order: S.habits.length };
    if (S.habits.some(x => x.name.toLowerCase() === name.toLowerCase() && !isArchived(x))) return toast('A habit with that name already exists');
    S.habits.push(h);
  }
  await put('habits', h); closeSheet(); refresh(); toast('Habit saved');
}
const dl = (name, text) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
async function exportData() {
  const data = {}; for (const n of Object.keys(STORES)) data[n] = await getAll(n);
  dl(`levelup-backup-${today()}.json`, JSON.stringify({ app: 'levelup', schema: DBV, version: VER, exported: new Date().toISOString(), data }, null, 1));
  await setSet('lastExport', today()); toast('Backup downloaded'); refresh();
}
function validateImport(o) {
  const bad = m => { throw new Error(m); }, A = k => Array.isArray(o.data && o.data[k]) ? o.data[k] : bad('Missing ' + k);
  if (!o || o.app !== 'levelup') bad('Not a LEVEL//UP backup'); if (typeof o.schema !== 'number' || o.schema > DBV) bad('Unsupported schema version');
  const d = {};
  d.habits = A('habits').map(h => { if (!h.id || !h.name || !validDate(h.start) || !Array.isArray(h.schedules) || !h.schedules.length || !h.schedules.every(s => validDate(s.from) && ['daily', 'days', 'weekly'].includes(s.mode))) bad('Invalid habit'); h.schedules.sort((a, b) => a.from < b.from ? -1 : 1); h.off = Array.isArray(h.off) ? h.off : []; return h; });
  d.completions = A('completions').map(c => { if (!c.habitId || !validDate(c.date)) bad('Invalid completion'); return { id: c.habitId + '|' + c.date, habitId: c.habitId, date: c.date, kind: c.kind === 'skip' ? 'skip' : 'done' }; });
  d.notes = (o.data.notes || []).map(n => { if (!n.habitId || !validDate(n.date) || typeof n.text !== 'string') bad('Invalid note'); return { id: n.habitId + '|' + n.date, habitId: n.habitId, date: n.date, text: n.text.slice(0, 120) }; });
  d.dopamine = A('dopamine').map(x => { if (!validDate(x.id || x.date)) bad('Invalid dopamine entry'); const k = x.id || x.date; return { id: k, date: k, status: 'fail' }; });
  d.settings = A('settings').map(s => { if (typeof s.key !== 'string') bad('Invalid setting'); return s; });
  return d;
}
async function importData(file) {
  try {
    const d = validateImport(JSON.parse(await file.text()));
    const msg = `Replace ALL current data with this backup?\n${d.habits.length} habits, ${d.completions.length} check-ins, ${d.dopamine.length} dopamine entries.\nThis cannot be undone (export a backup first if unsure).`;
    if (!confirm(msg)) return toast('Import cancelled');
    await tx(Object.keys(STORES), t => { for (const n of Object.keys(STORES)) { const s = t.objectStore(n); s.clear(); d[n].forEach(v => s.put(v)); } });
    await loadAll(); await normOrder(); closeSheet(); refresh(); toast('Backup imported');
  } catch (e) { toast('Import failed: ' + e.message); }
}
async function settingsSheet() {
  let per = false; try { per = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false; } catch (e) {}
  openSheet(() => `<h2>Settings</h2>${prefsHTML()}<h3>Backup</h3><p class="note">Last export: ${S.set.lastExport || 'never'}. Export a backup regularly — clearing browser data or uninstalling can erase everything.</p>
<div class="btns"><button class="btn" data-act="export">Export JSON</button><label class="btn alt" style="display:inline-flex;align-items:center">Import JSON<input type="file" accept="application/json,.json" data-act="import" hidden></label></div>
<h3>Storage</h3><p class="note">Data lives only on this device in IndexedDB (not synced to any cloud). Persistent storage: ${per ? 'granted' : 'not granted'}.</p>
<h3>Privacy</h3><p class="note">No accounts, analytics or network requests for your data. Nothing leaves your device unless you export a file yourself.</p>
<h3>About</h3><p class="note">LEVEL//UP v${VER} · schema ${DBV}</p><h3>Danger zone</h3><p class="note">Erases all habits, check-ins, notes and dopamine history on this device. Theme and text size are kept. You will be asked to confirm 3 times.</p><button class="btn red" data-act="reset">Reset everything</button>`);
}

const A = {
  tab: el => { ui.tab = el.dataset.t; render(); scrollTo(0, 0); },
  close: closeSheet,
  mprev: el => { const o = ui.mo[el.dataset.k]; if (--o.m < 0) { o.m = 11; o.y--; } refresh(); },
  mnext: el => { const o = ui.mo[el.dataset.k]; if (++o.m > 11) { o.m = 0; o.y++; } refresh(); },
  mtoday: el => { ui.mo[el.dataset.k] = mo0(); refresh(); },
  dprev: () => { ui.sel = addD(ui.sel, -1); render(); }, dnext: () => { ui.sel = addD(ui.sel, 1); render(); }, dtoday: () => { ui.sel = today(); render(); },
  dday: el => { const d = el.dataset.d; openSheet(() => `<h2>${fmtLong(d)}</h2>` + checklist(d)); },
  tog: async el => { await toggleHabit(el.dataset.h, el.dataset.d); refresh(); },
  newhab: el => { const g = el.dataset.g || ''; openSheet(() => habitForm(null, g)); },
  edithab: el => { const h = S.habits.find(x => x.id === el.dataset.h); openSheet(() => habitForm(h)); },
  hopen: el => { ui.hab = el.dataset.h; ui.mo.hd = mo0(); openSheet(vHD); },
  hday: el => { ui.dh = { h: el.dataset.h || ui.hab, d: el.dataset.d, from: el.dataset.h ? null : 'hd' }; openSheet(vDH); },
  dhopen: el => { ui.dh = { h: el.dataset.h, d: el.dataset.d, from: null }; openSheet(vDH); },
  dhback: () => openSheet(vHD),
  dhset: async el => { await change(ui.dh.h, ui.dh.d, el.dataset.v); refresh(); },
  dhnote: async () => { await setNote(ui.dh.h, ui.dh.d, $('#dhn').value); refresh(); toast('Note saved'); },
  flashx: () => $('#flash').classList.remove('on'),
  stats: () => openSheet(vStats),
  statrange: el => { ui.range = +el.dataset.r; refresh(); },
  pref: async el => { await setSet(el.dataset.k, el.type === 'checkbox' ? el.checked : el.value); applyPrefs(); refresh(); },
  hdel: async el => {
    const h = S.habits.find(x => x.id === el.dataset.h); if (!h) return;
    if (!confirm(`Delete “${h.name}” and ALL its history permanently?\nPast daily percentages will no longer include it. (Archive instead keeps history.)`)) return;
    const keys = [...S.done, ...S.skip].filter(k => k.startsWith(h.id + '|')), nk = [...S.notes.keys()].filter(k => k.startsWith(h.id + '|'));
    await tx(['habits', 'completions', 'notes'], t => { t.objectStore('habits').delete(h.id); keys.forEach(k => t.objectStore('completions').delete(k)); nk.forEach(k => t.objectStore('notes').delete(k)); });
    S.habits = S.habits.filter(x => x !== h); keys.forEach(k => { S.done.delete(k); S.skip.delete(k); }); nk.forEach(k => S.notes.delete(k));
    await normOrder(); closeSheet(); refresh(); toast('Habit deleted');
  },
  hmove: async el => { await moveHabit(el.dataset.h, +el.dataset.dir); refresh(); },
  hcol: async el => { const id = el.dataset.h, c = new Set(S.set.collapsed || []); c.has(id) ? c.delete(id) : c.add(id); await setSet('collapsed', [...c]); refresh(); },
  hall: async el => { await setSet('collapsed', el.dataset.v === '1' ? S.habits.map(h => h.id) : []); refresh(); },
  harch: async el => {
    const h = S.habits.find(x => x.id === el.dataset.h), t = today(); h.off = h.off || [];
    if (isArchived(h)) h.off[h.off.length - 1][1] = t; // restore: history gap stays inactive
    else { if (!confirm('Archive this habit? Its history is kept.')) return; h.off.push([t, null]); }
    await put('habits', h); refresh(); toast(isArchived(h) ? 'Archived' : 'Restored');
  },
  dopday: el => {
    const d = el.dataset.d; if (d > today()) return toast('Future dates can’t be marked');
    openSheet(() => `<h2>${fmtLong(d)}</h2><p>Currently: <b>${dopFail(d) ? 'Unsuccessful' : 'Successful'}</b></p><div class="btns"><button class="btn" data-act="dopset" data-d="${d}" data-v="ok">Successful</button><button class="btn red" data-act="dopset" data-d="${d}" data-v="fail">Unsuccessful</button></div>`);
  },
  dopset: async el => {
    const d = el.dataset.d;
    if (el.dataset.v === 'fail') { await put('dopamine', { id: d, date: d, status: 'fail' }); S.fails.add(d); } else { await del('dopamine', d); S.fails.delete(d); }
    if (d < dopStart()) await setSet('dopStart', d);
    closeSheet(); refresh(); toast('Saved');
  },
  dopstart: async el => { if (!validDate(el.value) || el.value > today()) return toast('Invalid date'); await setSet('dopStart', el.value); refresh(); toast('Start date saved'); },
  hview: el => { ui.hview = el.dataset.v; refresh(); },
  routine: el => installRoutine(el.dataset.g),
  reset: resetAll,
  settings: settingsSheet, export: exportData,
  import: el => { if (el.files[0]) importData(el.files[0]); el.value = ''; },
};
const run = async (el, ev) => {
  const f = A[el.dataset.act]; if (!f) return;
  try { await f(el, ev); } catch (e) { console.error(e); toast('Storage error: change may not be saved (' + (e && e.message || e) + ')'); }
};
document.addEventListener('click', e => { const el = e.target.closest('[data-act]'); if (el && el.tagName !== 'INPUT' && el.tagName !== 'SELECT') run(el, e); });
document.addEventListener('change', e => { const el = e.target; if (el.dataset && el.dataset.act && (el.tagName === 'INPUT' || el.tagName === 'SELECT')) run(el, e); });
document.addEventListener('submit', e => { const f = e.target.closest('[data-form]'); if (!f) return; e.preventDefault(); saveHabit(f).catch(x => toast('Storage error: ' + x.message)); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });

(async function init() {
  try {
    db = await openDB(); await loadAll(); await normOrder();
    if (!S.set.dopStart) await setSet('dopStart', today());
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  } catch (e) { ui.fatal = 'Storage unavailable (private mode or blocked?). Nothing you enter will be saved. ' + (e && e.message || ''); }
  applyPrefs(); render(); nudge();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('service-worker.js').catch(() => {});
})();
