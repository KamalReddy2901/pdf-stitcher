/* Watermark scanner / remover — works on the PDF's own page content (vector text + repeated images).
   Needs the PDFLib global (pdf-lib). No DOM use except CompressionStream / TextEncoder-free helpers. */
(function (root) {
  const P = () => root.PDFLib;
  const bytesToStr = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768)); return s; };
  const strToBytes = s => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
  async function deflate(u8) {
    const cs = new CompressionStream('deflate'), w = cs.writable.getWriter(); w.write(u8); w.close();
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  }
  const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const BT_RE = /(?<![\w(])BT(?![\w)])[\s\S]*?(?<![\w(])ET(?![\w)])/g;
  function blockText(b) {
    // literal (...) and simple hex <...> strings, in order of appearance
    let out = '';
    const re = /\(((?:\\[\s\S]|[^\\()])*)\)|<(?!<)([0-9A-Fa-f\s]+)>/g;
    for (const m of b.matchAll(re)) {
      if (m[1] !== undefined) out += m[1].replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\([()\\])/g, '$1');
      else { const h = m[2].replace(/\s+/g, ''); for (let i = 0; i + 1 < h.length; i += 2) { const c = parseInt(h.substr(i, 2), 16); if (c) out += String.fromCharCode(c); } }
    }
    return out;
  }
  function streamStr(s) { try { return bytesToStr(P().decodePDFRawStream(s).decode()); } catch (e) { return null; } }
  async function makeStream(d, text, baseDict) {
    const { PDFName, PDFNumber, PDFRawStream } = P();
    const bytes = await deflate(strToBytes(text));
    const dict = baseDict ? baseDict.clone() : d.context.obj({});
    dict.delete(PDFName.of('DecodeParms')); dict.delete(PDFName.of('Filter'));
    dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
    dict.set(PDFName.of('Length'), PDFNumber.of(bytes.length));
    return PDFRawStream.of(dict, bytes);
  }

  // visit(text, resources, isPage) -> new text or null
  async function walk(d, page, visit, visited) {
    const { PDFName, PDFDict, PDFRef, PDFRawStream } = P();
    const res = page.node.Resources();
    const c = page.node.Contents(), items = !c ? [] : c.asArray ? c.asArray() : [c];
    let txt = '';
    for (const r of items) { const s = d.context.lookup(r), t = s && streamStr(s); if (t === null || t === undefined) return; txt += t + '\n'; }
    const out = await visit(txt, res, true);
    if (out !== null && out !== txt) page.node.set(PDFName.of('Contents'), d.context.register(await makeStream(d, out)));
    const forms = async (rs, depth) => {
      if (!rs || depth > 4) return;
      const xo = rs.lookup ? rs.lookup(PDFName.of('XObject')) : null;
      if (!(xo instanceof PDFDict)) return;
      for (const [, v] of xo.entries()) {
        const key = v instanceof PDFRef ? v.toString() : null;
        if (key) { if (visited.has(key)) continue; visited.add(key); }
        const o = d.context.lookup(v);
        if (!(o instanceof PDFRawStream) || String(o.dict.get(PDFName.of('Subtype'))) !== '/Form') continue;
        const t = streamStr(o); if (t === null) continue;
        const fres = o.dict.lookup(PDFName.of('Resources'));
        const out2 = await visit(t, fres, false);
        if (out2 !== null && out2 !== t && v instanceof PDFRef) d.context.assign(v, await makeStream(d, out2, o.dict));
        await forms(fres, depth + 1);
      }
    };
    await forms(res, 0);
  }

  function imageMap(d, res) {            // name -> ref string, for image XObjects
    const { PDFName, PDFDict, PDFRef } = P(), m = new Map();
    const xo = res && res.lookup ? res.lookup(PDFName.of('XObject')) : null;
    if (xo instanceof PDFDict) for (const [k, v] of xo.entries()) {
      if (!(v instanceof PDFRef)) continue;
      const o = d.context.lookup(v);
      if (o && o.dict && String(o.dict.get(PDFName.of('Subtype'))) === '/Image')
        m.set(k.toString().slice(1), { ref: v.toString(), w: +o.dict.get(PDFName.of('Width')) || 0, h: +o.dict.get(PDFName.of('Height')) || 0 });
    }
    return m;
  }
  function alphaNames(d, res) {
    const { PDFName, PDFDict } = P(), s = new Set();
    const ex = res && res.lookup ? res.lookup(PDFName.of('ExtGState')) : null;
    if (ex instanceof PDFDict) for (const [k, v] of ex.entries()) {
      const g = d.context.lookup(v); if (!g || !g.get) continue;
      const a = [g.get(PDFName.of('ca')), g.get(PDFName.of('CA'))].map(x => (x && x.asNumber ? x.asNumber() : 1));
      if (Math.min(...a) < 1) s.add(k.toString().slice(1));
    }
    return s;
  }

  async function scan(bytes, onProgress) {
    const { PDFDocument } = P();
    const d = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const pages = d.getPages(), n = pages.length, k = Math.min(n, 14), idx = [...new Set(Array.from({ length: k }, (_, i) => Math.round(i * (n - 1) / Math.max(1, k - 1))))];
    const acc = new Map();
    const get = (key, init) => { if (!acc.has(key)) acc.set(key, { key, pages: new Set(), ...init }); return acc.get(key); };
    for (let q = 0; q < idx.length; q++) {
      if (onProgress) onProgress(q + 1, idx.length);
      const page = pages[idx[q]], { width: pw, height: ph } = page.getSize();
      await walk(d, page, async (txt, res, isPage) => {
        const al = alphaNames(d, res);
        for (const m of txt.matchAll(BT_RE)) {
          const raw = blockText(m[0]), t = norm(raw);
          if (t.length < 3 || t.length > 40) continue;
          const back = txt.slice(Math.max(0, m.index - 500), m.index) + m[0];
          let rot = false;
          for (const mm of back.matchAll(/(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(?:cm|Tm)/g))
            if (Math.abs(+mm[2]) > .05 && Math.abs(+mm[3]) > .05) rot = true;
          let alpha = false; for (const nm of al) if (back.includes('/' + nm + ' gs')) alpha = true;
          const c = get('t:' + t, { kind: 'text', label: raw.replace(/\s+/g, ' ').trim(), rot: false, alpha: false });
          c.pages.add(idx[q]); c.rot = c.rot || rot; c.alpha = c.alpha || alpha;
        }
        if (isPage) {
          const im = imageMap(d, res);
          for (const m of txt.matchAll(/\/([^\s/<>\[\]()]+)\s+Do\b/g)) {
            const info = im.get(m[1]); if (!info) continue;
            let frac = 0; const back = txt.slice(Math.max(0, m.index - 300), m.index);
            const cms = [...back.matchAll(/(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+cm/g)];
            if (cms.length) { const l = cms[cms.length - 1]; frac = Math.hypot(+l[1], +l[2]) * Math.hypot(+l[3], +l[4]) / (pw * ph); }
            const c = get('i:' + info.ref, { kind: 'image', label: `Repeated image ${info.w}×${info.h}px`, ref: info.ref, frac: 0 });
            c.pages.add(idx[q]); c.frac = Math.max(c.frac, frac);
          }
        }
        return null;
      }, new Set());
    }
    const need = idx.length < 3 ? idx.length : Math.ceil(idx.length * .5);
    const out = [...acc.values()].filter(c => c.pages.size >= need).map(c => {
      const share = c.pages.size / idx.length;
      c.share = share;
      c.suggest = c.kind === 'text' ? (c.rot || c.alpha) : (c.frac > .12 && share >= .6);
      c.score = share * (c.rot ? 3 : 1) * (c.alpha ? 2 : 1) * (c.kind === 'image' ? Math.max(.2, c.frac * 3) : 1);
      return { key: c.key, kind: c.kind, label: c.label, share, rot: !!c.rot, alpha: !!c.alpha, frac: c.frac || 0, suggest: c.suggest, score: c.score, ref: c.ref };
    }).sort((a, b) => b.score - a.score).slice(0, 8);
    return { candidates: out, pageCount: n };
  }

  // spec: { texts: [normalised strings], imgs: [ref strings] }
  async function apply(bytes, spec, onProgress) {
    const { PDFDocument } = P();
    const d = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const pages = d.getPages(), visited = new Set(), texts = new Set(spec.texts || []), imgs = new Set(spec.imgs || []);
    let removed = 0;
    for (let i = 0; i < pages.length; i++) {
      if (onProgress && i % 5 === 0) { onProgress(i + 1, pages.length); await new Promise(r => setTimeout(r)); }
      await walk(d, pages[i], async (txt, res) => {
        let out = txt, changed = false;
        if (texts.size) out = out.replace(BT_RE, b => { const t = norm(blockText(b)); if (t && texts.has(t)) { removed++; changed = true; return ''; } return b; });
        if (imgs.size) {
          const im = imageMap(d, res);
          out = out.replace(/\/([^\s/<>\[\]()]+)\s+Do\b/g, (all, nm) => { const info = im.get(nm); if (info && imgs.has(info.ref)) { removed++; changed = true; return ''; } return all; });
        }
        return changed ? out : null;
      }, visited);
    }
    return { bytes: await d.save({ useObjectStreams: false }), removed };
  }
  root.Watermark = { scan, apply, norm };
})(typeof window !== 'undefined' ? window : globalThis);
