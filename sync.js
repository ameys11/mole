/* Tally sync core: turns the app's state into Firestore documents, marks what changed, and merges two
   copies of a document so that changes from different devices are combined transaction by transaction.
   No DOM and no Firebase here, so it can be tested on its own.
   Documents: 'meta' = {v:3, vendors, imports, settings, su, gone}; 'mYYYY-MM' = {txns, gone}.
   Every item carries u (when it last changed, ms). gone maps a deleted item to when it was deleted. */
(function (root) {
  const LISTS = key => key === 'meta' ? ['vendors', 'imports'] : ['txns'];
  // In meta, vendors and imports share one gone map, so their ids are prefixed there
  const gk = (key, list, id) => key === 'meta' ? list + ':' + id : id;
  // JSON with object keys sorted, because Firestore does not keep field order
  const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
    : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
    : JSON.stringify(v === undefined ? null : v);
  const strip = o => { const { u, ...rest } = o; return stable(rest); };
  const emptyDoc = key => key === 'meta'
    ? { v: 3, vendors: [], imports: [], settings: null, su: 0, gone: {} }
    : { txns: [], gone: {} };
  const norm = (key, d) => {
    const e = emptyDoc(key); d = d || {};
    const out = { ...e, ...d, gone: { ...(d.gone || {}) } };
    for (const l of LISTS(key)) out[l] = Array.isArray(d[l]) ? d[l] : [];
    if (key === 'meta') { out.v = 3; out.su = +d.su || 0; }
    return out;
  };

  function docsFromState(S) {
    const gone = S.gone || {};
    const docs = { meta: { v: 3, vendors: S.vendors || [], imports: S.imports || [], settings: S.settings, su: S.su || 0, gone: { ...(gone.meta || {}) } } };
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
      if (key === 'meta') res.su = stable(d.settings) === stable(b.settings) ? b.su : Math.max(now, b.su + 1);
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
      const win = a.su > b.su ? a : b;
      res.settings = win.settings; res.su = win.su; res.v = 3;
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
