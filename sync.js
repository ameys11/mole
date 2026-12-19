/* Tally sync core: turns the app's state into Firestore documents, marks what changed, and merges two
   copies of a document so that changes from different devices are combined transaction by transaction.
   No DOM and no Firebase here, so it can be tested on its own.
   Documents: 'meta' = {v:3, vendors, imports, settings, su, ss, gone}; 'mYYYY-MM' = {txns, gone}.
   Every item carries u (when it last changed, ms). gone maps a deleted item to when it was deleted.
   Settings merge one setting at a time: ss maps each one (budget, catBudgets:Food, accounts:a1 …) to when it
   last changed, so a device with an old copy only overrides what it changed itself. A bank balance (bal:a1)
   comes from the newest statement. su (when settings last changed at all) is kept for older app versions. */
(function (root) {
  const LISTS = key => key === 'meta' ? ['vendors', 'imports'] : ['txns'];
  // In meta, vendors and imports share one gone map, so their ids are prefixed there
  const gk = (key, list, id) => key === 'meta' ? list + ':' + id : id;
  // JSON with object keys sorted, because Firestore does not keep field order
  const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
    : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
    : JSON.stringify(v === undefined ? null : v);
  const strip = o => { const { u, ...rest } = o; return stable(rest); };
  const MAPS = ['catBudgets', 'noteCats'], LISTED = { customCats: 'n', accounts: 'id' };
  // Settings as one flat map of separately merged values
  function flat(s) {
    const f = {};
    for (const [k, v] of Object.entries(s && typeof s === 'object' ? s : {})) {
      if (MAPS.includes(k) && v && typeof v === 'object') for (const [n, x] of Object.entries(v)) f[k + ':' + n] = x;
      else if (LISTED[k] && Array.isArray(v)) for (const x of v) {
        if (!x || x[LISTED[k]] == null) continue;
        if (k === 'accounts') { const { bal, balD, ...rest } = x; f['accounts:' + x.id] = rest; if (balD) f['bal:' + x.id] = { bal, balD }; }
        else f[k + ':' + x[LISTED[k]]] = x;
      }
      else f[k] = v;
    }
    return f;
  }
  // Back to settings; lists keep the order of the copies given (first one first)
  function unflat(f, orders) {
    const s = { catBudgets: {}, noteCats: {}, customCats: [], accounts: [] }, seen = new Set();
    for (const [k, v] of Object.entries(f)) {
      const i = k.indexOf(':'), top = i < 0 ? k : k.slice(0, i), n = k.slice(i + 1);
      if (i < 0) s[k] = v; else if (MAPS.includes(top)) s[top][n] = v;
    }
    for (const top of Object.keys(LISTED)) for (const o of orders) for (const x of (o && Array.isArray(o[top]) ? o[top] : [])) {
      const n = x && x[LISTED[top]], k = top + ':' + n;
      if (n == null || seen.has(k) || !(k in f)) continue;
      seen.add(k);
      if (top === 'accounts') { const b = f['bal:' + n]; s.accounts.push({ ...f[k], bal: b ? b.bal : 0, balD: b ? b.balD : '' }); }
      else s[top].push(f[k]);
    }
    return s;
  }
  function stampSettings(d, b, now) {
    const fd = flat(d.settings), fb = flat(b.settings), ss = { ...b.ss };
    for (const k of new Set([...Object.keys(fd), ...Object.keys(fb)])) {
      if (stable(fd[k]) === stable(fb[k])) continue;
      ss[k] = Math.max(now, (b.ss[k] || 0) + 1, d.ss[k] || 0);
    }
    return ss;
  }
  function mergeSettings(a, b) {
    const win = a.su > b.su ? a : b, lose = win === a ? b : a;
    if (!Object.keys(a.ss).length && !Object.keys(b.ss).length) return { settings: win.settings, ss: {} };
    const fw = flat(win.settings), fl = flat(lose.settings), f = {}, ss = {};
    for (const k of new Set([...Object.keys(fw), ...Object.keys(fl), ...Object.keys(a.ss), ...Object.keys(b.ss)])) {
      const tw = win.ss[k] || 0, tl = lose.ss[k] || 0;
      let useLose = tl > tw;
      if (k.startsWith('bal:')) { const dw = (fw[k] || {}).balD || '', dl = (fl[k] || {}).balD || ''; if (dw !== dl) useLose = dl > dw; }
      const src = useLose ? fl : fw;
      if (k in src) f[k] = src[k];
      if (tw || tl) ss[k] = Math.max(tw, tl);
    }
    return { settings: unflat(f, [win.settings, lose.settings]), ss };
  }
  const emptyDoc = key => key === 'meta'
    ? { v: 3, vendors: [], imports: [], settings: null, su: 0, ss: {}, gone: {} }
    : { txns: [], gone: {} };
  const norm = (key, d) => {
    const e = emptyDoc(key); d = d || {};
    const out = { ...e, ...d, gone: { ...(d.gone || {}) } };
    for (const l of LISTS(key)) out[l] = Array.isArray(d[l]) ? d[l] : [];
    if (key === 'meta') { out.v = 3; out.su = +d.su || 0; out.ss = { ...(d.ss || {}) }; }
    return out;
  };

  function docsFromState(S) {
    const gone = S.gone || {};
    const docs = { meta: { v: 3, vendors: S.vendors || [], imports: S.imports || [], settings: S.settings, su: S.su || 0, gone: { ...(gone.meta || {}) } } };
    if (S.ss && Object.keys(S.ss).length) docs.meta.ss = { ...S.ss };
    const keys = new Set([...Object.keys(S.months || {}).map(m => 'm' + m), ...Object.keys(gone).filter(k => k !== 'meta')]);
    for (const k of keys) {
      const txns = (S.months || {})[k.slice(1)] || [], g = gone[k] || {};
      if (txns.length || Object.keys(g).length) docs[k] = { txns, gone: { ...g } };
    }
    return docs;
  }

  function stateFromDocs(docs) {
    const meta = norm('meta', docs.meta);
    const S = { vendors: meta.vendors, settings: meta.settings, su: meta.su, imports: meta.imports, months: {}, gone: {} };
    if (Object.keys(meta.gone).length) S.gone.meta = meta.gone;
    if (Object.keys(meta.ss).length) S.ss = meta.ss;
    for (const [k, d] of Object.entries(docs)) {
      if (k === 'meta') continue;
      const b = norm(k, d);
      if (b.txns.length) S.months[k.slice(1)] = b.txns;
      if (Object.keys(b.gone).length) S.gone[k] = b.gone;
    }
    return S;
  }

  function stampDocs(docs, base, now) {
    const out = {};
    for (const key of new Set([...Object.keys(docs), ...Object.keys(base || {})])) {
      const d = norm(key, docs[key]), b = norm(key, (base || {})[key]), gone = { ...b.gone, ...d.gone };
      const res = { ...d, gone };
      for (const l of LISTS(key)) {
        const prev = new Map(b[l].map(x => [x.id, x])), here = new Set();
        res[l] = d[l].map(x => {
          here.add(x.id);
          const p = prev.get(x.id), g = gk(key, l, x.id);
          if (p && strip(p) === strip(x)) return p.u === undefined ? x : { ...x, u: p.u };
          const u = Math.max(now, ((p && p.u) || 0) + 1, (gone[g] || 0) + 1);
          delete gone[g];
          return { ...x, u };
        });
        for (const [id, p] of prev) if (!here.has(id)) gone[gk(key, l, id)] = Math.max(now, (p.u || 0) + 1);
      }
      if (key === 'meta') {
        res.su = stable(d.settings) === stable(b.settings) ? b.su : Math.max(now, b.su + 1);
        res.ss = stampSettings(d, b, now);
        if (!Object.keys(res.ss).length) delete res.ss;
      }
      out[key] = res;
    }
    return out;
  }

  function mergeDoc(key, a, b, opts) {
    a = norm(key, a); b = norm(key, b);
    const gone = { ...a.gone };
    for (const [id, t] of Object.entries(b.gone)) gone[id] = Math.max(gone[id] || 0, t);
    const res = { ...a, ...b, gone };
    for (const l of LISTS(key)) {
      const m = new Map();
      for (const x of b[l]) m.set(x.id, x);
      let aItems = a[l];
      if (opts && opts.fp && l === 'txns') {
        const bf = new Set(b[l].filter(x => x.imp).map(opts.fp));
        aItems = aItems.filter(x => !(x.imp && !m.has(x.id) && bf.has(opts.fp(x))));
      }
      for (const x of aItems) { const y = m.get(x.id); if (!y || (x.u || 0) > (y.u || 0)) m.set(x.id, x); }
      res[l] = [...m.values()].filter(x => { const g = gone[gk(key, l, x.id)]; return g === undefined || (x.u || 0) > g; });
    }
    if (key === 'meta') {
      const m = mergeSettings(a, b);
      res.settings = m.settings; res.su = Math.max(a.su, b.su); res.v = 3;
      if (Object.keys(m.ss).length) res.ss = m.ss; else delete res.ss;
    }
    return res;
  }

  function changedKeys(docs, base) {
    const keys = [];
    for (const k of Object.keys(docs)) if (!base || stable(docs[k]) !== stable(base[k])) keys.push(k);
    for (const k of Object.keys(base || {})) if (!(k in docs)) keys.push(k);
    return keys;
  }

  // The server's copy only moves forward: a stale (cached or slow) server copy can't undo what base already knew
  function advanceBase(base, remote) {
    const out = { ...(base || {}) };
    for (const k of Object.keys(remote || {})) out[k] = out[k] ? mergeDoc(k, out[k], remote[k]) : norm(k, remote[k]);
    return out;
  }

  const api = { stable, advanceBase, docsFromState, stateFromDocs, stampDocs, mergeDoc, changedKeys };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TallySync = api;
})(this);
