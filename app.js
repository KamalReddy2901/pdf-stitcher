/* PDF Stitcher — three steps: Arrange → Enhance → Export. Everything runs in the browser; the optional AI
   sharpen talks to the local server (server.py) on this machine only. */
pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const icon = n => `<svg class="i"><use href="#i-${n}"/></svg>`;
const esc = s => String(s).replace(/[&<>"]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
const BM = 700;                       // longest side (px) of cached page bitmaps
let files = [], pages = [], uid = 0, step = 1;

/* ---------- small UI helpers ---------- */
function busy(msg){
  const was = $('#busy').classList.contains('on');
  if (msg && !was) busy.prev = document.activeElement;
  $('#busyMsg').textContent = msg || ''; $('#busy').classList.toggle('on', !!msg);
  $('main').inert = $('.top').inert = !!msg;          // keyboard users are blocked too, not just the mouse
  if (!msg && was && busy.prev && document.contains(busy.prev) && !busy.prev.disabled) busy.prev.focus({preventScroll:true});
}
function toast(msg, opt = {}){
  $('#toast').replaceChildren();                       // one message at a time, so an old Undo can never undo a newer action
  const t = document.createElement('div'); t.className = 'toast';
  const s = document.createElement('span'); s.textContent = msg; t.appendChild(s);
  if (opt.action){ const b = document.createElement('button'); b.type = 'button'; b.textContent = opt.action.label; b.onclick = () => { opt.action.fn(); t.remove(); }; t.appendChild(b); }
  $('#toast').appendChild(t);
  setTimeout(() => t.remove(), opt.ms || 5000);
}
const norm = a => ((a % 360) + 360) % 360;
const fileById = id => files.find(f => f.id === id);
const nextFrame = () => new Promise(r => setTimeout(r));
const STEP_NAMES = {1:'Arrange', 2:'Enhance', 3:'Export'};
function syncStepper(){
  $$('.stop').forEach(b => {
    const k = +b.dataset.s;
    b.classList.toggle('on', k === step); b.classList.toggle('done', k < step);
    b.setAttribute('aria-current', k === step ? 'step' : 'false'); b.disabled = k > 1 && !pages.length;
  });
  $$('.join').forEach((j, i) => j.classList.toggle('done', i + 1 < step));
}
function showStep(n){
  if (enhRunning && n !== step) return;
  if (n > 1 && !pages.length) n = 1;
  const moved = n !== step; step = n;
  $$('main > section').forEach(s => s.classList.toggle('on', s.id === 's' + n));
  document.body.dataset.step = n; document.title = 'PDF Stitcher · ' + STEP_NAMES[n];
  window.scrollTo(0, 0);
  renderAll();
  if (moved) $(n === 1 ? (pages.length ? '#hArrange' : '#hEmpty') : n === 2 ? '#hEnhance' : '#hExport').focus({preventScroll:true});
}
function renderAll(){
  syncStepper();
  $('#empty').hidden = pages.length > 0; $('#arrange').hidden = !pages.length;
  if (step === 1) renderPages();
  if (step === 2) renderClean();
  if (step === 3) renderPreview();
  refreshSel();
}
$$('.stop').forEach(b => b.onclick = () => showStep(+b.dataset.s));
$('#toEnhance').onclick = () => showStep(2);
$('#skipExport').onclick = () => showStep(3);
$('#backArrange').onclick = () => showStep(1);
$('#toExport').onclick = () => showStep(3);
$('#backEnhance').onclick = () => showStep(2);

/* ---------- page geometry ---------- */
function dims(p){ return p.rot % 180 ? {w:p.bh, h:p.bw} : {w:p.bw, h:p.bh}; }
const NOCROP = {l:0, r:0, t:0, b:0};
const cr = p => p.crop || NOCROP;
function cdims(p){ const d = dims(p), c = cr(p); return {w: d.w*(1-c.l-c.r), h: d.h*(1-c.t-c.b)}; }
function rotP(p, d){   // rotate a page and carry its crop along
  p.rot = norm(p.rot + d);
  if (p.crop){ const c = p.crop; p.crop = d > 0 ? {l:c.b, t:c.l, r:c.t, b:c.r} : {l:c.t, t:c.r, r:c.b, b:c.l}; }
}
function drawCropInto(cv, bm, p){
  const c = cr(p), sx = c.l*bm.width, sy = c.t*bm.height, sw = bm.width*(1-c.l-c.r), sh = bm.height*(1-c.t-c.b);
  cv.width = Math.max(1, Math.round(sw)); cv.height = Math.max(1, Math.round(sh));
  cv.getContext('2d').drawImage(bm, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
}
let running = 0; const waiting = [];
function limit(fn){
  return new Promise((res, rej) => {
    const run = () => { running++; fn().then(res, rej).finally(() => { running--; if (waiting.length) waiting.shift()(); }); };
    running < 3 ? run() : waiting.push(run);
  });
}

/* ---------- undo (arrangement only; cleared when pages are enhanced) ---------- */
const undoStack = [];
const clonePage = p => ({...p, crop: p.crop ? {...p.crop} : null});
function snap(){ undoStack.push(pages.map(clonePage)); if (undoStack.length > 30) undoStack.shift(); }
function undo(){
  const s = undoStack.pop(); if (!s) return toast('Nothing to undo.');
  pages = s; lastSel = -1; renderAll();
}

/* ---------- loading files ---------- */
// an image becomes a one-page PDF so it behaves like any other page
async function imageToPdf(f){
  let bmp;
  try{ bmp = await createImageBitmap(f); }                  // applies EXIF rotation from phone photos
  catch(e){ throw new Error('this image format is not supported by the browser (convert HEIC to JPG first)'); }
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0,0,c.width,c.height); x.drawImage(bmp, 0, 0); bmp.close();
  const png = /png|gif|webp/i.test(f.type) || /\.(png|gif|webp)$/i.test(f.name);
  const blob = await new Promise(r => c.toBlob(r, png ? 'image/png' : 'image/jpeg', .92));
  const doc = await PDFLib.PDFDocument.create();
  const img = png ? await doc.embedPng(new Uint8Array(await blob.arrayBuffer())) : await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
  let k = 72/150; const mx = Math.max(c.width, c.height)*k; if (mx > 1400) k *= 1400/mx;   // ~150 dpi, capped
  const pg = doc.addPage([c.width*k, c.height*k]); pg.drawImage(img, {x:0, y:0, width:c.width*k, height:c.height*k});
  return (await doc.save()).buffer;
}
const isImg = f => /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name);
async function addFiles(list){
  if (enhRunning) return toast('Enhance is running. Wait for it to finish, or press Stop.');
  const arr = [...list].filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf' || isImg(f));
  if (!arr.length) return toast('Those files are not PDFs or images.');
  let n = 0;
  for (const f of arr){
    busy(`Reading ${++n} of ${arr.length}: ${f.name}`); await nextFrame();
    try{
      const bytes = isImg(f) ? await imageToPdf(f) : await f.arrayBuffer();
      const doc = await pdfjsLib.getDocument({data: bytes.slice(0)}).promise;
      const file = {id: ++uid, name: f.name, bytes, doc, n: doc.numPages, isImg: isImg(f)};
      files.push(file);
      await loadPages(file);
    }catch(e){ toast(`Couldn't read “${f.name}”: ${e.message || e}`, {ms: 8000}); }
  }
  busy();
  showStep(1);
}
async function loadPages(file){
  for (let i = 0; i < file.n; i++){
    const pg = await file.doc.getPage(i+1);
    const vp = pg.getViewport({scale:1});
    pages.push({id: ++uid, kind:'pdf', fileId:file.id, index:i, intrinsic: norm(pg.rotate), bw:vp.width, bh:vp.height, rot:0});
  }
}
$('#pick').onclick = e => { e.stopPropagation(); $('#picker').click(); };
$('#drop').onclick = () => $('#picker').click();
$('#addMore').onclick = () => $('#picker').click();
$('#picker').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', e => { if (hasFiles(e) && !enhRunning){ e.preventDefault(); dragDepth++; document.body.classList.add('filedrag'); } });
window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', e => { if (hasFiles(e) && --dragDepth <= 0){ dragDepth = 0; document.body.classList.remove('filedrag'); } });
window.addEventListener('drop', e => {
  dragDepth = 0; document.body.classList.remove('filedrag');
  if (hasFiles(e)){ e.preventDefault(); addFiles(e.dataTransfer.files); }
});
window.addEventListener('beforeunload', e => { if (pages.length){ e.preventDefault(); e.returnValue = ''; } });

/* ---------- drag-sort helper ---------- */
function sortable(container, render, custom){
  let from = null;
  const clear = () => container.querySelectorAll('.before,.after,.dragging').forEach(e => e.classList.remove('before','after','dragging'));
  container.addEventListener('dragstart', e => {
    const it = e.target.closest('[data-i]'); if (!it) return;
    from = +it.dataset.i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain','x');
    requestAnimationFrame(() => it.classList.add('dragging'));
  });
  container.addEventListener('dragend', () => { from = null; clear(); });
  container.addEventListener('dragover', e => {
    if (from === null) return;
    e.preventDefault();
    const it = e.target.closest('[data-i]');
    container.querySelectorAll('.before,.after').forEach(x => x.classList.remove('before','after'));
    if (!it) return;
    const r = it.getBoundingClientRect();
    it.classList.add(e.clientX > r.left + r.width/2 ? 'after' : 'before');
  });
  container.addEventListener('drop', e => {
    if (from === null) return;
    e.preventDefault();
    const it = e.target.closest('[data-i]'); if (!it) { clear(); return; }
    const r = it.getBoundingClientRect();
    snap(); if (custom(from, +it.dataset.i, e.clientX > r.left + r.width/2) === false) undoStack.pop();
    from = null; render();
  });
}

/* ---------- rendering page bitmaps (cached) ---------- */
const bmCache = new Map();
function getBitmap(p, max = BM){
  const key = p.id + '|' + p.rot + '|' + (p.ver || 0) + '|' + max;
  if (bmCache.has(key)) return bmCache.get(key);
  const prom = limit(async () => {
    const d = dims(p), sc = max / Math.max(d.w, d.h);
    const c = document.createElement('canvas');
    if (p.kind === 'blank'){
      c.width = Math.max(1, Math.round(d.w*sc)); c.height = Math.max(1, Math.round(d.h*sc));
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0,0,c.width,c.height); return c;
    }
    if (p.fixed){
      c.width = Math.max(1, Math.round(d.w*sc)); c.height = Math.max(1, Math.round(d.h*sc));
      const sw = p.rot % 180 ? c.height : c.width, sh = p.rot % 180 ? c.width : c.height, x = c.getContext('2d');
      const img = await createImageBitmap(new Blob([p.fixed.jpg], {type:'image/jpeg'}), {resizeWidth: sw, resizeHeight: sh, resizeQuality: 'high'});   // one big step would alias thin ruled lines
      x.imageSmoothingQuality = 'high';
      x.translate(c.width/2, c.height/2); x.rotate(p.rot*Math.PI/180); x.drawImage(img, -sw/2, -sh/2, sw, sh); img.close();
      return c;
    }
    const pg = await fileById(p.fileId).doc.getPage(p.index+1);
    const vp = pg.getViewport({scale: sc, rotation: (p.intrinsic + p.rot) % 360});
    c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0,0,c.width,c.height);
    await pg.render({canvasContext: x, viewport: vp}).promise;
    return c;
  });
  bmCache.set(key, prom);
  if (bmCache.size > 150) bmCache.delete(bmCache.keys().next().value);   // keep memory bounded on long documents
  return prom;
}
const bgCache = new Map();
async function autoBg(p){
  const c0 = cr(p), key = p.id + '|' + p.rot + '|' + (p.ver || 0) + '|' + [c0.l,c0.r,c0.t,c0.b].join(',');
  if (bgCache.has(key)) return bgCache.get(key);
  const c = await getBitmap(p, 96), x = c.getContext('2d', {willReadFrequently:true}), t = 3;   // a tiny render is enough to sample the edge colour
  const x0 = Math.round(c0.l*c.width), y0 = Math.round(c0.t*c.height);
  const w = Math.max(t+1, Math.round(c.width*(1-c0.l-c0.r))), h = Math.max(t+1, Math.round(c.height*(1-c0.t-c0.b)));
  const px = [];
  for (const [sx,sy,sw,sh] of [[0,0,w,t],[0,h-t,w,t],[0,0,t,h],[w-t,0,t,h]]){
    const d = x.getImageData(x0+sx, y0+sy, sw, sh).data;
    for (let i = 0; i < d.length; i += 4) px.push([d[i],d[i+1],d[i+2]]);
  }
  const med = k => { const a = px.map(v => v[k]).sort((m,n) => m-n); return a[a.length>>1]; };
  const col = [med(0),med(1),med(2)];
  bgCache.set(key, col); return col;
}
const lazy = new IntersectionObserver(es => es.forEach(en => {
  if (en.isIntersecting){ lazy.unobserve(en.target); en.target._draw && en.target._draw(); }
}), {rootMargin:'400px'});

/* ---------- selection ---------- */
const sel = new Set(); let lastSel = -1;
const selPages = () => pages.filter(p => sel.has(p.id));
function rangesOf(){
  const idx = pages.map((p,i) => sel.has(p.id) ? i+1 : 0).filter(Boolean), out = [];
  for (let i = 0; i < idx.length; i++){ let j = i; while (j+1 < idx.length && idx[j+1] === idx[j]+1) j++; out.push(j > i+1 ? `${idx[i]}–${idx[j]}` : idx.slice(i, j+1).join(', ')); i = j; }
  return out.join(', ');
}
function refreshSel(user){
  for (const id of [...sel]) if (!pages.some(p => p.id === id)) sel.delete(id);
  $$('.page[data-pid]').forEach(c => {
    const on = sel.has(+c.dataset.pid); c.classList.toggle('sel', on);
    const w = c.querySelector('[role=checkbox]'); if (w) w.setAttribute('aria-checked', on);
  });
  const n = sel.size, txt = n ? `${n} selected` : '';
  $$('.selCnt').forEach(e => e.textContent = txt);
  $$('.selList').forEach(e => e.textContent = n ? 'Pages ' + rangesOf() : '');
  $('#selN').textContent = txt;
  $('#selbar').classList.toggle('on', step === 1 && n > 0);
  updateEnhanceUI();
  if (user === true && step === 3) schedulePreview();
}
function selectClick(i, shift){
  if (shift && lastSel >= 0 && lastSel < pages.length){
    const [a,b] = [Math.min(lastSel,i), Math.max(lastSel,i)];
    for (let k = a; k <= b; k++) sel.add(pages[k].id);
  } else if (sel.has(pages[i].id)) sel.delete(pages[i].id); else sel.add(pages[i].id);
  lastSel = i; refreshSel(true);
}
const setSel = fn => {
  const next = pages.filter((p,i) => fn(i,p)).map(p => p.id);      // decide first: Invert reads the current selection
  sel.clear(); next.forEach(id => sel.add(id)); lastSel = -1; refreshSel(true);
};
const SELFN = {all:() => true, none:() => false, inv:(i,p) => !sel.has(p.id), odd:i => i%2 === 0, even:i => i%2 === 1, uncropped:(i,p) => p.kind === 'pdf' && !p.crop, invalid:(i,p) => p.scan && (p.scan.status === 'check' || p.scan.status === 'none')};
function menuHTML(extra){
  return `<details class="menu"><summary class="btn">Select${icon('down')}</summary><div class="pop">
    <button type="button" data-sel="all">All pages</button><button type="button" data-sel="none">None</button><button type="button" data-sel="inv">Invert</button>
    <button type="button" data-sel="odd">Odd pages</button><button type="button" data-sel="even">Even pages</button>${extra}
    <label class="rng"><span>Pages</span><input class="rangeIn" placeholder="1-10, 15, 20-30" aria-label="Page ranges"><button type="button" class="btn rangeGo">Select</button></label></div></details>`;
}
$$('.selmenu').forEach(el => { el.innerHTML = menuHTML(el.dataset.extra === 'check' ? '<button type="button" data-sel="invalid">Need checking</button><button type="button" data-sel="uncropped">Not trimmed</button>' : ''); });
const closeMenus = (except, refocus) => $$('details.menu[open]').forEach(d => {
  if (d === except) return;
  const had = d.contains(document.activeElement); d.open = false;
  if (refocus && had) d.querySelector('summary').focus();
});
document.addEventListener('focusout', e => {
  const m = e.target.closest && e.target.closest('details.menu');
  if (m && m.open && e.relatedTarget && !m.contains(e.relatedTarget)) m.open = false;   // Tabbing away closes it
});
document.addEventListener('click', e => {
  const m = e.target.closest('details.menu'); closeMenus(m);
  const b = e.target.closest('[data-sel]');
  if (b){ setSel(SELFN[b.dataset.sel]); closeMenus(null, true); return; }
  const g = e.target.closest('.rangeGo');
  if (g){ rangeSelect(g.closest('.rng').querySelector('.rangeIn').value); closeMenus(null, true); }
  if (e.target.closest('#orderMenu .pop button')) closeMenus(null, true);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeMenus(null, true);
  if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('rangeIn')){ e.preventDefault(); rangeSelect(e.target.value); closeMenus(null, false); const w = document.querySelector('#pageGrid .well[tabindex="0"]'); if (w && step === 1) w.focus({preventScroll:true}); }
});
function rangeSelect(text){
  const want = new Set(), n = pages.length;
  text.replace(/\s*[-–]\s*/g, '-').split(/[,;\s]+/).filter(Boolean).forEach(t => {
    const m = t.match(/^(\d+)(?:-(\d+))?$/); if (!m) return;
    const a = +m[1], b = +(m[2] || m[1]);
    for (let k = Math.max(1, Math.min(a,b)); k <= Math.min(n, Math.max(a,b)); k++) want.add(k);
  });
  if (!want.size) return toast('No pages match that. Try something like 1-3, 5.');
  setSel(i => want.has(i+1));
}

/* ---------- step 1: arrange ---------- */
let tabPid = null;
function renderPages(){
  const grid = $('#pageGrid'), ae = document.activeElement;
  const had = ae && grid.contains(ae) ? ae.closest('.page') : null;       // keep the user's place after the grid is rebuilt
  const keepPid = had ? +had.dataset.pid : null, keepI = had ? +had.dataset.i : 0;
  grid.innerHTML = '';
  pages.forEach((p, i) => {
    const c = document.createElement('div');
    c.className = 'page'; c.draggable = true; c.dataset.i = i; c.dataset.pid = p.id;
    const f = p.kind === 'pdf' ? fileById(p.fileId) : null;
    const tags = (p.crop ? ' · trimmed' : '') + (p.fixed ? ' · enhanced' : '');
    const name = f ? f.name + (f.n > 1 ? ' · p' + (p.index+1) : '') : 'blank page';
    c.innerHTML = `<div class="well" tabindex="-1" role="checkbox" aria-checked="false" aria-label="Page ${i+1}"><canvas class="pending"></canvas><span class="tick">${icon('check')}</span></div>
      <div class="cap"><span class="no">${i+1}</span><span class="src" title="${esc(name)}">${esc(name + tags)}</span></div>
      <span class="acts"><button type="button" tabindex="-1" data-a="b" aria-label="Insert a blank page after page ${i+1}">${icon('blank')}</button><button type="button" tabindex="-1" data-a="l" aria-label="Rotate page ${i+1} left">${icon('rot-l')}</button><button type="button" tabindex="-1" data-a="r" aria-label="Rotate page ${i+1} right">${icon('rot-r')}</button><button type="button" tabindex="-1" class="del" data-a="x" aria-label="Delete page ${i+1}">${icon('trash')}</button></span>`;
    const cv = c.querySelector('canvas'); cv.width = 3; cv.height = 4;
    c._draw = () => getBitmap(p).then(bm => { drawCropInto(cv, bm, p); cv.classList.remove('pending'); });
    c.querySelectorAll('.acts button').forEach(b => b.onclick = ev => {
      ev.stopPropagation(); snap();
      const a = b.dataset.a;
      if (a === 'l') rotP(p, -90);
      if (a === 'r') rotP(p, 90);
      if (a === 'x'){ pages.splice(i,1); deleted(1); }
      if (a === 'b'){ const d = dims(p); pages.splice(i+1, 0, {id:++uid, kind:'blank', bw:d.w, bh:d.h, rot:0}); }
      renderAll();
    });
    c.addEventListener('click', ev => { if (ev.target.closest('.acts')) return; selectClick(i, ev.shiftKey); });
    grid.appendChild(c); lazy.observe(c);
  });
  const wells = [...grid.querySelectorAll('.well')], pidOf = w => +w.closest('.page').dataset.pid;
  const stop = wells.find(w => pidOf(w) === tabPid) || wells[0];
  if (stop) stop.tabIndex = 0;                                              // one Tab stop for the whole grid
  if (had){ const t = wells.find(w => pidOf(w) === keepPid) || wells[Math.min(keepI, wells.length - 1)]; if (t) t.focus({preventScroll:true}); }
  $('#pageInfo').textContent = `${pages.length} page${pages.length === 1 ? '' : 's'}`;
  renderFilesMenu();
}
$('#pageGrid').addEventListener('focusin', e => {
  const w = e.target.closest('.well'); if (!w) return;
  tabPid = +w.closest('.page').dataset.pid;
  $$('#pageGrid .well[tabindex="0"]').forEach(x => { if (x !== w) x.tabIndex = -1; });
  w.tabIndex = 0;
});
/* ---------- files menu: what each file contributed ---------- */
function liveFiles(){ return files.filter(f => pages.some(p => p.fileId === f.id)); }
function renderFilesMenu(){
  const lf = liveFiles(), pop = $('#filesPop'), open = $('#filesMenu').open;
  $('#filesLabel').textContent = `Files (${lf.length})`;
  pop.innerHTML = '';
  lf.forEach((f, k) => {
    const n = pages.filter(p => p.fileId === f.id).length, r = document.createElement('div'); r.className = 'frow'; r.dataset.f = f.id;
    r.innerHTML = `<span class="fn" title="${esc(f.name)}">${esc(f.name)}</span><span class="fc">${n} page${n === 1 ? '' : 's'}</span>
      <button type="button" data-f="sel" aria-label="Select the pages of ${esc(f.name)}">Select</button>
      <button type="button" data-f="up" aria-label="Move ${esc(f.name)} earlier" ${k === 0 ? 'disabled' : ''}>${icon('left')}</button>
      <button type="button" data-f="down" aria-label="Move ${esc(f.name)} later" ${k === lf.length - 1 ? 'disabled' : ''}>${icon('right')}</button>
      <button type="button" data-f="x" class="del" aria-label="Remove ${esc(f.name)}">${icon('x')}</button>`;
    pop.appendChild(r);
  });
  $('#filesMenu').open = open;
}
function orderPagesByFile(){          // keep each page's blanks with it, then order whole files
  const idx = new Map(files.map((f, i) => [f.id, i])), runs = [];
  for (const p of pages){ if (p.kind === 'blank' && runs.length) runs[runs.length-1].push(p); else runs.push([p]); }
  runs.sort((a, b) => (idx.get(a[0].fileId) ?? -1) - (idx.get(b[0].fileId) ?? -1));   // stable: pages stay in order within a file
  pages = runs.flat();
}
$('#filesPop').addEventListener('click', e => {
  const b = e.target.closest('button[data-f]'); if (!b) return;
  const id = +b.closest('.frow').dataset.f, a = b.dataset.f;
  if (a === 'sel'){ setSel((i, p) => p.fileId === id); return; }
  snap();
  if (a === 'up' || a === 'down'){
    const lf = liveFiles().map(f => f.id), k = lf.indexOf(id), j = a === 'up' ? k - 1 : k + 1; if (j < 0 || j >= lf.length) return;
    const fi = files.findIndex(f => f.id === id), fj = files.findIndex(f => f.id === lf[j]);
    [files[fi], files[fj]] = [files[fj], files[fi]]; orderPagesByFile(); renderAll(); return;
  }
  if (a === 'x'){
    const n = pages.filter(p => p.fileId === id).length, kept = []; let gone = false;
    for (const p of pages){ if (p.fileId === id){ gone = true; continue; } if (p.kind === 'blank' && gone) continue; gone = false; kept.push(p); }
    pages = kept; deleted(n); if (!pages.length) return showStep(1); renderAll();
  }
});

function deleted(n){
  const depth = undoStack.length;
  toast(`Deleted ${n} page${n > 1 ? 's' : ''}.`, {action: {label: 'Undo', fn: () => undoStack.length === depth ? undo() : toast('Something changed since then. Press ⌘Z to step back one action at a time.')}, ms: 7000});
}
function cols(grid){ return getComputedStyle(grid).gridTemplateColumns.split(' ').length; }
$('#pageGrid').addEventListener('keydown', e => {
  const w = e.target.closest('.well'); if (!w || e.target !== w) return;
  const c = w.closest('.page'), i = +c.dataset.i;
  if (e.key === ' ' || e.key === 'Enter'){ e.preventDefault(); selectClick(i, e.shiftKey); return; }
  if (e.key === '[' || e.key === ']'){ e.preventDefault(); snap(); (sel.size ? selPages() : [pages[i]]).forEach(p => rotP(p, e.key === '[' ? -90 : 90)); renderAll(); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && !sel.size){ e.preventDefault(); snap(); pages.splice(i,1); deleted(1); renderAll(); return; }
  const d = {ArrowLeft:-1, ArrowRight:1, ArrowUp:-cols($('#pageGrid')), ArrowDown:cols($('#pageGrid'))}[e.key];
  if (!d) return;
  e.preventDefault();
  const j = i + d; if (j < 0 || j >= pages.length) return;
  if (e.altKey){ snap(); const [m] = pages.splice(i,1); pages.splice(j,0,m); renderPages(); refreshSel(); }
  $('#pageGrid').children[j].querySelector('.well').focus();
});
document.querySelectorAll('#selbar [data-b]').forEach(b => b.onclick = () => {
  const a = b.dataset.b, chosen = pages.filter(p => sel.has(p.id)), rest = pages.filter(p => !sel.has(p.id));
  if (a === 'clear'){ sel.clear(); return refreshSel(true); }
  if (!chosen.length) return;
  snap();
  if (a === 'l') chosen.forEach(p => rotP(p, -90));
  if (a === 'r') chosen.forEach(p => rotP(p, 90));
  if (a === 'earlier') for (let k = 1; k < pages.length; k++) if (sel.has(pages[k].id) && !sel.has(pages[k-1].id)) [pages[k-1], pages[k]] = [pages[k], pages[k-1]];
  if (a === 'later') for (let k = pages.length - 2; k >= 0; k--) if (sel.has(pages[k].id) && !sel.has(pages[k+1].id)) [pages[k], pages[k+1]] = [pages[k+1], pages[k]];
  if (a === 'start') pages = [...chosen, ...rest];
  if (a === 'end') pages = [...rest, ...chosen];
  if (a === 'del'){
    if (chosen.length > 4 && !confirm(`Delete ${chosen.length} pages?`)){ undoStack.pop(); return; }
    pages = rest; sel.clear(); deleted(chosen.length);
  }
  if (a === 'blank') pages = pages.flatMap(p => sel.has(p.id) ? [p, {id:++uid, kind:'blank', bw:dims(p).w, bh:dims(p).h, rot:0}] : [p]);
  if (!pages.length) return showStep(1);
  renderAll();
  const w = document.querySelector('#pageGrid .well[tabindex="0"]'); if (w) w.focus({preventScroll:true});
});
sortable($('#pageGrid'), renderAll, (from, to, after) => {
  const dragged = pages[from];
  const group = sel.has(dragged.id) && sel.size > 1 ? pages.filter(p => sel.has(p.id)) : [dragged];
  const target = pages[to];
  if (group.includes(target)) return false;
  const rest = pages.filter(p => !group.includes(p));
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, ...group); pages = rest;
});
$('#reverse').onclick = () => { snap(); pages.reverse(); renderAll(); };
$('#rotAllL').onclick = () => { snap(); pages.forEach(p => rotP(p, -90)); renderAll(); };
$('#rotAllR').onclick = () => { snap(); pages.forEach(p => rotP(p, 90)); renderAll(); };
$('#sortName').onclick = () => {
  snap();
  const col = new Intl.Collator(undefined, {numeric:true, sensitivity:'base'}), runs = [];
  for (const p of pages){ if (p.kind === 'blank' && runs.length) runs[runs.length-1].push(p); else runs.push([p]); }
  const nm = r => { const f = r[0].kind === 'pdf' ? fileById(r[0].fileId) : null; return f ? f.name : ''; };
  runs.sort((a,b) => col.compare(nm(a), nm(b)) || ((a[0].fileId || 0) - (b[0].fileId || 0)) || ((a[0].index || 0) - (b[0].index || 0)));
  pages = runs.flat(); renderAll();
};
document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
  if (enhRunning) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && step === 1 && !typing && !document.querySelector('dialog[open]')){ e.preventDefault(); undo(); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && pages.length && !typing && !document.querySelector('dialog[open]')){ e.preventDefault(); setSel(() => true); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && step === 1 && sel.size && !typing && !document.querySelector('dialog[open]')){ e.preventDefault(); $('#selbar [data-b=del]').click(); }
});

/* ---------- stitch config / layout ---------- */
function cfg(){
  const single = document.querySelector('input[name=layout]:checked').value === 'single';
  const c = {
    layout: single ? 'single' : 'spread',
    sizing: $('#optSizing').value, cellMode: $('#optCell').value, bgMode: $('#optBg').value, color: $('#optColor').value,
    gap: Math.min(200, Math.max(0, +$('#optGap').value || 0)), scope: $('#optScope').value, others: $('#optOthers').value, sameW: $('#optSameW').checked,
    wMode: $('#optW').value, wIn: Math.max(1, +$('#optWin').value || 11), tw: null, cover: $('#optCover').checked, rtl: $('#optRtl').checked,
  };
  if (single) Object.assign(c, {sizing:'height', sameW:false, cover:false, rtl:false, scope:'all', gap:0});
  return c;
}
function commonDims(list, mode, f){
  const ds = list.map(f);
  if (mode === 'first') return ds[0];
  if (mode === 'largest') return ds.reduce((a,b) => b.w*b.h > a.w*a.h ? b : a);
  const tally = new Map();
  ds.forEach(d => { const k = Math.round(d.w/6) + 'x' + Math.round(d.h/6); const e = tally.get(k) || {n:0, d}; e.n++; tally.set(k, e); });
  return [...tally.values()].sort((a,b) => b.n - a.n)[0].d;
}
function cellSize(c){
  const real = pages.filter(p => p.kind === 'pdf');
  return commonDims(real.length ? real : pages, c.cellMode, cdims);
}
const fitRect = (d, cell, k = 1) => { const s = Math.min(cell.w/d.w, cell.h/d.h); const w = d.w*s*k, h = d.h*s*k; return {x:(cell.w*k-w)/2, y:(cell.h*k-h)/2, w, h}; };
function buildPairs(c){
  if (c.layout === 'single') return pages.map(p => { const a = [p, null]; a.single = true; return a; });
  const inSel = p => c.scope === 'all' || sel.has(p.id);
  const list = pages.filter(inSel); let pr = [];
  if (c.cover && list.length) pr.push([null, list.shift()]);
  for (let i = 0; i < list.length; i += 2) pr.push([list[i], list[i+1] || null]);
  if (c.rtl) pr = pr.map(([a,b]) => [b,a]);
  if (c.scope === 'all') return pr;
  const items = pr.map(p => ({pair:p, pos: Math.min(...p.filter(Boolean).map(x => pages.indexOf(x)))}));   // a sheet sits where its first page was
  if (c.others === 'keep') pages.forEach((p,i) => { if (!inSel(p)){ const a = [p, null]; a.single = true; items.push({pair:a, pos:i}); } });
  items.sort((x,y) => x.pos - y.pos);
  return items.map(x => x.pair);
}
// y measured from the top. pos = visible (cropped) rect; pos.full = whole source page placed so the crop lines up
function layout(pair, c, cell){
  const [A,B] = pair, a = A && cdims(A), b = B && cdims(B), g = c.gap;
  const mk = (P, x, y, w, h) => {
    if (!P) return null;
    const q = cr(P), fw = w/(1-q.l-q.r), fh = h/(1-q.t-q.b);
    return {x, y, w, h, full: {x: x - q.l*fw, y: y - q.t*fh, w: fw, h: fh}};
  };
  let W, H, split, pa, pb;
  if (pair.single){ const d = cdims(A); W = d.w; H = d.h; split = d.w; pa = mk(A,0,0,d.w,d.h); pb = null; }
  else if (c.sizing === 'uniform'){
    const cw = cell.w, ch = cell.h;
    W = cw*2 + g; H = ch; split = cw + g/2;
    const put = (P, d, x0) => { if (!P) return null; const f = fitRect(d, cell); return mk(P, x0 + f.x, f.y, f.w, f.h); };
    pa = put(A, a, 0); pb = put(B, b, cw + g);
  } else {
    const da = a || b, db = b || a;
    H = Math.max(da.h, db.h);
    const wa = da.w * H/da.h, wb = db.w * H/db.h;
    W = wa + g + wb; split = wa + g/2;
    pa = mk(A, 0, 0, wa, H); pb = mk(B, wa + g, 0, wb, H);
  }
  const res = {W, H, split, items: [{page:A, pos:pa}, {page:B, pos:pb}]};
  if (c.sameW && c.tw){      // final pass: scale every sheet (stitched or not) to the common width
    const f = c.tw / W, sc = r => r && {x:r.x*f, y:r.y*f, w:r.w*f, h:r.h*f};
    res.W = W*f; res.H = H*f; res.split = split*f;
    res.items.forEach(it => { if (it.pos){ const full = sc(it.pos.full); it.pos = sc(it.pos); it.pos.full = full; } });
  }
  return res;
}
function setTarget(c, pairs, cell){     // decide the common sheet width (pt)
  c.tw = null;
  if (!c.sameW || !pairs.length) return c;
  if (c.wMode === 'custom'){ c.tw = c.wIn*72; return c; }
  const st = pairs.filter(p => !p.single), base = st.length ? st : pairs;   // measure stitched sheets if any
  const ws = base.map(p => layout(p, c, cell).W).sort((a,b) => a-b);
  c.tw = c.wMode === 'widest' ? ws[ws.length-1] : c.wMode === 'narrowest' ? ws[0] : ws[ws.length >> 1];
  return c;
}
async function pairColors(pair, c){
  if (c.layout === 'single') return [[255,255,255],[255,255,255]];     // nothing is extended, so no sheet colour is needed
  if (c.bgMode === 'custom'){ const h = c.color; const v = [1,3,5].map(i => parseInt(h.substr(i,2),16)); return [v,v]; }
  const [A,B] = pair;
  const ca = A ? await autoBg(A) : null, cb = B ? await autoBg(B) : null;
  return [ca || cb || [255,255,255], cb || ca || [255,255,255]];
}

/* ---------- step 3: export preview ---------- */
let prevTimer = null, prevToken = 0;
function schedulePreview(){ clearTimeout(prevTimer); prevTimer = setTimeout(renderPreview, 120); }
function renderPreview(){
  if (!pages.length) return;
  const c = cfg(), cell = cellSize(c), pairs = buildPairs(c), grid = $('#pairGrid');
  setTarget(c, pairs, cell);
  const tok = ++prevToken, single = c.layout === 'single';
  document.body.dataset.layout = c.layout;
  grid.innerHTML = ''; grid.className = 'sheets ' + c.layout;
  $('#optColor').style.opacity = c.bgMode === 'custom' ? 1 : .35;
  $('#optCell').disabled = c.sizing !== 'uniform';
  $('#optWin').disabled = !c.sameW || c.wMode !== 'custom'; $('#optW').disabled = !c.sameW;
  $('#optColor').disabled = c.bgMode !== 'custom';
  $('#scopeBox').hidden = c.scope !== 'sel';
  $('#optOthers').disabled = c.scope !== 'sel';
  const nSingle = pairs.filter(p => p.single).length;
  const used = pairs.reduce((n, p) => n + p.filter(Boolean).length, 0), plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  $('#stitchInfo').textContent = single ? `${plural(pages.length, 'page')}, one per sheet`
    : c.scope === 'sel' && !sel.size ? (c.others === 'drop' ? 'No pages selected, so nothing will be exported' : 'No pages selected, so every page is kept single') : `${plural(used, 'page')} become ${plural(pairs.length, 'sheet')}` + (nSingle ? ` (${nSingle} left single)` : '');
  const PW = single ? 300 : 640;
  pairs.forEach((pair, i) => {
    const d = document.createElement('figure'); d.className = 'sheet';
    const paper = document.createElement('div'); paper.className = 'paper';
    const cv = document.createElement('canvas'); cv.className = 'pending'; paper.appendChild(cv); d.appendChild(paper);
    const L = layout(pair, c, cell), k = PW / L.W;
    const idx = pair.map(p => p ? pages.indexOf(p)+1 : null);
    if (!single && pair[0] && pair[1]){ const st = document.createElement('span'); st.className = 'stitch'; st.style.left = (L.split/L.W*100) + '%'; paper.appendChild(st); }
    const lb = document.createElement('figcaption');
    lb.textContent = single ? `Page ${idx[0]}` : pair.single ? `Page ${idx[0]}, left single` : `Sheet ${i+1} · pages ${idx[0] || '–'} + ${idx[1] || '–'} · ${(L.W/72).toFixed(1)} × ${(L.H/72).toFixed(1)} in`;
    d.appendChild(lb);
    cv.width = PW; cv.height = Math.max(1, Math.round(L.H * k));
    d._draw = async () => {
      const [c1,c2] = await pairColors(pair, c);
      const bms = await Promise.all(L.items.map(it => it.page ? getBitmap(it.page) : null));
      if (tok !== prevToken) return;
      const x = cv.getContext('2d');
      x.fillStyle = `rgb(${c1})`; x.fillRect(0,0,L.split*k,cv.height);
      x.fillStyle = `rgb(${c2})`; x.fillRect(L.split*k,0,cv.width,cv.height);
      L.items.forEach((it,j) => {
        if (!it.pos || !bms[j]) return;
        const q = it.pos, F = q.full;
        x.save(); x.beginPath(); x.rect(q.x*k, q.y*k, q.w*k, q.h*k); x.clip();
        x.drawImage(bms[j], F.x*k, F.y*k, F.w*k, F.h*k); x.restore();
      });
      cv.classList.remove('pending'); d.classList.add('in');
    };
    grid.appendChild(d); lazy.observe(d);
  });
}
['optScope','optOthers','optSizing','optSameW','optW','optWin','optCell','optBg','optColor','optGap','optCover','optRtl'].forEach(id => {
  $('#'+id).addEventListener('input', schedulePreview); $('#'+id).addEventListener('change', schedulePreview);
});
$$('input[name=layout]').forEach(r => r.addEventListener('change', schedulePreview));
function download(bytes, name){
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], {type:'application/pdf'}));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function srcLoader(){
  const cache = new Map();
  return async id => {
    if (!cache.has(id)) cache.set(id, await PDFLib.PDFDocument.load(fileById(id).bytes.slice(0), {ignoreEncryption:true}));
    return cache.get(id);
  };
}
$('#dlBtn').onclick = async () => {
  try{
    const {PDFDocument, degrees, rgb} = PDFLib, c = cfg(), cell = cellSize(c), pairs = buildPairs(c);
    if (!pairs.length) return toast('Nothing to export yet. Select some pages first.');
    setTarget(c, pairs, cell);
    const out = await PDFDocument.create(), load = await srcLoader(), emb = new Map();
    for (let i = 0; i < pairs.length; i++){
      busy(`Stitching sheet ${i+1} of ${pairs.length}…`);
      await nextFrame();
      const pair = pairs[i], L = layout(pair, c, cell), cols = await pairColors(pair, c);
      const sh = out.addPage([L.W, L.H]);
      const col = v => rgb(v[0]/255, v[1]/255, v[2]/255);
      sh.drawRectangle({x:0, y:0, width:L.split, height:L.H, color:col(cols[0]), borderWidth:0});
      if (L.W - L.split > .01) sh.drawRectangle({x:L.split, y:0, width:L.W-L.split, height:L.H, color:col(cols[1]), borderWidth:0});
      for (const it of L.items){
        if (!it.page || !it.pos || it.page.kind !== 'pdf') continue;
        const p = it.page; let e = emb.get(p.id), r;
        if (p.fixed){
          if (!e){ e = await out.embedJpg(p.fixed.jpg); emb.set(p.id, e); }
          r = norm(p.rot);
        } else {
          const src = await load(p.fileId), sp = src.getPage(p.index);
          if (!e){
            const cb = sp.getCropBox();
            e = await out.embedPage(sp, {left:cb.x, bottom:cb.y, right:cb.x+cb.width, top:cb.y+cb.height});
            emb.set(p.id, e);
          }
          r = norm(sp.getRotation().angle + p.rot);
        }
        const F = it.pos.full, sw = r % 180 ? F.h : F.w, shh = r % 180 ? F.w : F.h;   // unrotated drawn size
        const th = -r*Math.PI/180, cs = Math.cos(th), sn = Math.sin(th);
        const xs = [0,sw].flatMap(u => [0,shh].map(v => u*cs - v*sn)), ys = [0,sw].flatMap(u => [0,shh].map(v => u*sn + v*cs));
        const bx = F.x - Math.min(...xs), by = (L.H - F.y - F.h) - Math.min(...ys);
        const q = it.pos, {pushGraphicsState, popGraphicsState, rectangle, clip, endPath} = PDFLib;
        sh.drawRectangle({x:q.x, y:L.H - q.y - q.h, width:q.w, height:q.h, color:rgb(1,1,1), borderWidth:0});   // pages without their own background must not show the sheet colour
        sh.pushOperators(pushGraphicsState(), rectangle(q.x, L.H - q.y - q.h, q.w, q.h), clip(), endPath());
        const opts = {x:bx, y:by, width:sw, height:shh, rotate:degrees(-r)};
        if (p.fixed) sh.drawImage(e, opts); else sh.drawPage(e, opts);
        sh.pushOperators(popGraphicsState());
      }
    }
    busy('Saving…');
    const base = $('#outName').value.replace(/[\\/:*?"<>|]+/g, '-').replace(/\.pdf\s*$/i, '').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120);
    const name = (base || 'stitched') + '.pdf';
    download(await out.save(), name);
    toast(`Saved ${name} to your Downloads.`);
  }catch(e){ console.error(e); toast('Export failed: ' + (e.message || e), {ms: 9000}); }
  busy();
};

/* ---------- step 2: enhance ---------- */
let cvPromise = null;
function loadCV(){
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((res, rej) => {
    const sc = document.createElement('script'); sc.src = 'lib/opencv.js';
    sc.onload = () => {
      const m = window.cv, done = () => res(true);
      if (m && m.Mat) return done();
      if (m && typeof m.then === 'function') m.then(mm => { window.cv = mm; done(); });
      else m.onRuntimeInitialized = done;
    };
    sc.onerror = () => { cvPromise = null; rej(new Error('Could not load lib/opencv.js')); };
    document.head.appendChild(sc);
  });
  return cvPromise;
}
const FULL = [[0,0],[1,0],[1,1],[0,1]];
const baseRotOf = p => p.fixed ? norm(p.scan.baseRot + p.rot) : p.rot;      // orientation of the original, including a later rotation
async function renderOriginal(p, rot, maxSide){
  return limit(async () => {
    const pg = await fileById(p.fileId).doc.getPage(p.index+1), rr = (p.intrinsic + rot) % 360;
    const b = pg.getViewport({scale:1, rotation:rr}), sc = maxSide / Math.max(b.width, b.height);
    const vp = pg.getViewport({scale:sc, rotation:rr}), c = document.createElement('canvas');
    c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0,0,c.width,c.height);
    await pg.render({canvasContext:x, viewport:vp}).promise;
    return {canvas:c, scale:sc};
  });
}
function orderQuad(pts){
  const sum = pts.map(p => p[0]+p[1]), dif = pts.map(p => p[1]-p[0]);
  return [pts[sum.indexOf(Math.min(...sum))], pts[dif.indexOf(Math.min(...dif))], pts[sum.indexOf(Math.max(...sum))], pts[dif.indexOf(Math.max(...dif))]];
}
function quadFromContour(cnt){
  const hull = new cv.Mat(); cv.convexHull(cnt, hull, false, true);
  const peri = cv.arcLength(hull, true); let pts = null;
  for (const e of [.01,.015,.02,.03,.04,.06,.08]){
    const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, e*peri, true);
    if (ap.rows === 4){ pts = []; for (let i = 0; i < 4; i++) pts.push([ap.data32S[i*2], ap.data32S[i*2+1]]); ap.delete(); break; }
    ap.delete();
  }
  if (!pts){
    const r = cv.minAreaRect(hull), q = cv.RotatedRect.points(r); pts = q.map(p => [p.x, p.y]);
  }
  hull.delete(); return orderQuad(pts);
}
// returns {status:'ok'|'check'|'clean'|'none', quad (normalised TL,TR,BR,BL), conf}
function detectQuad(canvas){
  const trash = [], T = m => (trash.push(m), m);
  try{
    const W = canvas.width, H = canvas.height, total = W*H;
    const src = T(cv.imread(canvas)), gray = T(new cv.Mat()), blur = T(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY); cv.GaussianBlur(gray, blur, new cv.Size(7,7), 0);
    const odd = n => Math.max(3, Math.round(n) | 1);
    const masks = [];
    const m1 = T(new cv.Mat()); cv.threshold(blur, m1, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    const kc = T(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(W/60), odd(W/60))));
    const ko = T(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(W/30), odd(W/30))));
    cv.morphologyEx(m1, m1, cv.MORPH_CLOSE, kc); cv.morphologyEx(m1, m1, cv.MORPH_OPEN, ko); masks.push(m1);
    const ed = T(new cv.Mat()); cv.Canny(blur, ed, 30, 100);
    const k5 = T(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5,5)));
    cv.dilate(ed, ed, k5, new cv.Point(-1,-1), 2); cv.morphologyEx(ed, ed, cv.MORPH_CLOSE, kc); masks.push(ed);
    const cands = [];
    for (const mk of masks){
      const cs = new cv.MatVector(), hi = new cv.Mat(); cv.findContours(mk, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      const arr = []; for (let i = 0; i < cs.size(); i++) arr.push({i, a: cv.contourArea(cs.get(i))});
      arr.sort((p,q) => q.a - p.a);
      for (const {i, a} of arr.slice(0,3)){
        if (a < total*.15) continue;
        const q = quadFromContour(cs.get(i));
        const pm = T(cv.Mat.zeros(H, W, cv.CV_8UC1)), pv = T(cv.matFromArray(4,1,cv.CV_32SC2, q.flat()));
        const pvs = new cv.MatVector(); pvs.push_back(pv); cv.fillPoly(pm, pvs, new cv.Scalar(255)); pvs.delete();
        const ratio = cv.countNonZero(pm) / total;
        if (ratio < .15) continue;
        let contrast = 0;
        if (ratio < .96){ const inv = T(new cv.Mat()); cv.bitwise_not(pm, inv); contrast = cv.mean(gray, pm)[0] - cv.mean(gray, inv)[0]; }
        cands.push({q, ratio, contrast});
      }
      cs.delete(); hi.delete();
    }
    if (!cands.length) return {status:'none'};
    const best = cands.filter(c => c.ratio < .96).sort((p,q) => q.contrast*Math.sqrt(q.ratio) - p.contrast*Math.sqrt(p.ratio))[0];
    if (!best){ return {status:'clean'}; }
    if (best.contrast < 8) return {status: cands.some(c => c.ratio >= .96) ? 'clean' : 'none'};
    const conf = Math.max(0, Math.min(1, (best.contrast - 8)/40)) * (best.ratio > .3 ? 1 : .6);
    return {status: conf >= .5 ? 'ok' : 'check', conf, ratio: best.ratio, quad: best.q.map(([x,y]) => [Math.min(1,Math.max(0,x/W)), Math.min(1,Math.max(0,y/H))])};
  } finally { trash.forEach(m => { try{ m.delete(); }catch(e){} }); }
}
// plain frame (white padding etc.) around the content? returns the content box in px, or null
function borderTrim(canvas){
  const W = canvas.width, H = canvas.height, d = canvas.getContext('2d').getImageData(0,0,W,H).data;
  const t = Math.max(3, Math.round(Math.min(W,H)*.012)), ring = [];
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2){
    if (x < t || x >= W-t || y < t || y >= H-t){ const i = (y*W + x)*4; ring.push([d[i], d[i+1], d[i+2]]); }
  }
  if (!ring.length) return null;
  const med = k => { const a = ring.map(v => v[k]).sort((p,q) => p-q); return a[a.length>>1]; };
  const bc = [med(0), med(1), med(2)];
  const diff = i => Math.max(Math.abs(d[i]-bc[0]), Math.abs(d[i+1]-bc[1]), Math.abs(d[i+2]-bc[2]));
  const same = ring.filter(v => Math.max(Math.abs(v[0]-bc[0]), Math.abs(v[1]-bc[1]), Math.abs(v[2]-bc[2])) < 16).length / ring.length;
  if (same < .92) return null;                         // border isn't a plain frame
  const col = new Uint32Array(W), row = new Uint32Array(H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (diff((y*W + x)*4) > 24){ col[x]++; row[y]++; }
  const rt = Math.max(2, W*.004), ct = Math.max(2, H*.004);
  let x0 = 0, x1 = W-1, y0 = 0, y1 = H-1;
  while (x0 < W && col[x0] < ct) x0++; while (x1 > x0 && col[x1] < ct) x1--;
  while (y0 < H && row[y0] < rt) y0++; while (y1 > y0 && row[y1] < rt) y1--;
  if (x1 <= x0 || y1 <= y0) return null;
  const ratio = (x1-x0+1)*(y1-y0+1)/(W*H);
  if (ratio > .94 || ratio < .08) return null;         // nothing to trim, or nothing left
  return {x0, y0, x1: x1+1, y1: y1+1};
}
// frame trimming first, then paper-on-background detection inside what remains
function detectAll(canvas){
  const W = canvas.width, H = canvas.height, b = borderTrim(canvas);
  if (!b) return detectQuad(canvas);
  const sw = b.x1 - b.x0, sh = b.y1 - b.y0, sub = document.createElement('canvas'); sub.width = sw; sub.height = sh;
  sub.getContext('2d').drawImage(canvas, b.x0, b.y0, sw, sh, 0, 0, sw, sh);
  const inner = detectQuad(sub);
  if (inner.quad && inner.status === 'ok')
    return {status:'ok', conf:inner.conf, quad: inner.quad.map(([qx,qy]) => [(b.x0 + qx*sw)/W, (b.y0 + qy*sh)/H])};
  return {status:'ok', conf:.8, quad: [[b.x0,b.y0],[b.x1,b.y0],[b.x1,b.y1],[b.x0,b.y1]].map(([x,y]) => [x/W, y/H])};
}
function expandQuad(q, m, w, h){
  const cx = q.reduce((a,p) => a+p[0], 0)/4, cy = q.reduce((a,p) => a+p[1], 0)/4, mx = Math.max(w,h);
  return q.map(([x,y]) => {
    const dx = (x-cx)*w, dy = (y-cy)*h, L = Math.hypot(dx,dy) || 1;
    return [Math.min(1, Math.max(0, x + dx/L*m*mx/w)), Math.min(1, Math.max(0, y + dy/L*m*mx/h))];
  });
}
async function applyQuad(p, quad, maxSide = 2600){          // original page -> straightened JPEG
  await loadCV();
  const o = await renderOriginal(p, p.scan.baseRot, maxSide), cvs = o.canvas, W = cvs.width, H = cvs.height;
  const pts = quad.map(([x,y]) => [x*W, y*H]), d = (a,b) => Math.hypot(a[0]-b[0], a[1]-b[1]);
  const ow = Math.max(8, Math.round(Math.max(d(pts[0],pts[1]), d(pts[3],pts[2])))), oh = Math.max(8, Math.round(Math.max(d(pts[0],pts[3]), d(pts[1],pts[2]))));
  const src = cv.imread(cvs), dst = new cv.Mat();
  const sT = cv.matFromArray(4,1,cv.CV_32FC2, pts.flat()), dT = cv.matFromArray(4,1,cv.CV_32FC2, [0,0, ow,0, ow,oh, 0,oh]);
  const M = cv.getPerspectiveTransform(sT, dT);
  cv.warpPerspective(src, dst, M, new cv.Size(ow, oh), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
  const out = document.createElement('canvas'); cv.imshow(out, dst);
  [src, dst, sT, dT, M].forEach(m => m.delete());
  const blob = await new Promise(r => out.toBlob(r, 'image/jpeg', .9));
  p.fixed = {jpg: new Uint8Array(await blob.arrayBuffer()), w:ow, h:oh};
  p.bw = ow/o.scale; p.bh = oh/o.scale; p.rot = 0; p.crop = null; p.ver = (p.ver || 0) + 1;
}
function unfix(p){
  if (!p.fixed) return;
  p.bw = p.orig.bw; p.bh = p.orig.bh; p.rot = norm(p.scan.baseRot + p.rot); p.fixed = null; p.enh = null; p.crop = null; p.ver = (p.ver || 0) + 1;
}

const LEVELS = {straighten:{light:false, ai:false}, tidy:{light:true, ai:false}, crisp:{light:true, ai:true}};
const RATE = {straighten:1.5, tidy:3.5, crisp:35};          // seconds per page; refined after each run
const level = () => document.querySelector('input[name=level]:checked').value;
// text-only PDF pages (no pictures) are already sharp; rasterising them would only make them worse
async function isVectorOnly(p){
  const pg = await fileById(p.fileId).doc.getPage(p.index+1);
  if ((await pg.getTextContent()).items.length <= 20) return false;
  const O = pdfjsLib.OPS, img = new Set([O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintJpegXObject].filter(v => v !== undefined));
  return !(await pg.getOperatorList()).fnArray.some(f => img.has(f));
}
// light tidy + optional AI on the straightened JPEG. Returns false when AI was wanted but failed.
async function polish(p, L, signal, onStage){
  const bmp = await createImageBitmap(new Blob([p.fixed.jpg], {type:'image/jpeg'}));
  let cvs = Enhance.canvasFrom(bmp); if (bmp.close) bmp.close();
  let aiOk = true;
  if (L.ai){
    onStage('AI sharpening, about 30 seconds…');
    try{ cvs = await Enhance.ai(cvs, {signal}); }
    catch(e){ if (e.name === 'AbortError') throw e; console.warn(e); aiOk = false; polish.lastError = e.message; }
  }
  onStage('Tidying the light…');
  await Enhance.flatten(cvs);
  p.fixed = {jpg: await Enhance.toJpeg(cvs, .92), w: cvs.width, h: cvs.height};
  p.ver = (p.ver || 0) + 1;
  return aiOk;
}
async function enhancePage(p, lv, margin, signal, onStage){
  let L = LEVELS[lv];
  unfix(p); if (!p.orig) p.orig = {bw:p.bw, bh:p.bh};
  const baseRot = p.rot;
  const skip = () => { p.scan = {baseRot, quad:null, status:'text', conf:0}; p.ver = (p.ver || 0) + 1; return true; };
  if (await isVectorOnly(p)) return skip();
  onStage('Finding the paper…');
  const small = await renderOriginal(p, baseRot, 800);
  if (borderTrim(small.canvas)) L = LEVELS.straighten;     // a plain frame means a digital page: trim it as before, but never brighten or AI-process it
  const det = detectAll(small.canvas);
  if (det.status === 'clean') det.status = 'none';     // a photo is never 'already clean': flag it so the user checks it
  const quad = det.quad ? expandQuad(det.quad, margin, small.canvas.width, small.canvas.height) : null;
  p.scan = {baseRot, quad, status:det.status, conf:det.conf || 0};
  const maxSide = L.ai ? 1400 : 2600;                      // the AI never sees more than ~1300 px anyway
  if (quad) await applyQuad(p, quad, maxSide);
  else if (L.light) await applyQuad(p, FULL, maxSide);     // no paper found: still brighten the whole frame
  else { p.ver = (p.ver || 0) + 1; return true; }
  const ok = L.light ? await polish(p, L, signal, onStage) : true;
  if (!ok){                                                // AI failed: redo this page at full tidy quality instead of leaving a 1400 px version
    onStage('AI is not responding, tidying instead…');
    await applyQuad(p, quad || FULL, 2600); await polish(p, LEVELS.tidy, signal, onStage);
  }
  if (L.light) p.enh = ok ? lv : 'tidy';
  return ok;
}
const enhTargets = () => (document.querySelector('input[name=escope]:checked').value === 'sel' ? selPages() : pages).filter(p => p.kind === 'pdf');
const fmtTime = s => s < 90 ? `about ${Math.max(5, Math.round(s/5)*5)} seconds` : `about ${Math.round(s/60)} min`;
function updateEnhanceUI(){
  const pdf = pages.filter(p => p.kind === 'pdf'), nSel = selPages().filter(p => p.kind === 'pdf').length;
  $('#nAll').textContent = `(${pdf.length})`; $('#nSel').textContent = `(${nSel})`;
  const selRadio = document.querySelector('input[name=escope][value=sel]'), allRadio = document.querySelector('input[name=escope][value=all]');
  selRadio.disabled = !nSel;
  if (!nSel && selRadio.checked) allRadio.checked = true;
  if (nSel && sel.size && step === 2 && !updateEnhanceUI.touched) selRadio.checked = true;
  const n = enhTargets().length, lv = level();
  $('#enhGo').textContent = n ? `Enhance ${n} page${n === 1 ? '' : 's'}` : 'Nothing to enhance';
  $('#enhGo').disabled = !n || enhRunning;
  $('#enhEta').textContent = n ? `${fmtTime(n * RATE[lv])}${lv === 'crisp' ? ', runs on this Mac' : ''}` : '';
}
$$('input[name=level]').forEach(r => r.onchange = updateEnhanceUI);
$$('input[name=escope]').forEach(r => r.onchange = () => { updateEnhanceUI.touched = true; updateEnhanceUI(); });

let enhRunning = false, enhCtl = null;
function setLocked(on){            // nothing may edit the page list while pages are being processed
  $('.top .stepper').inert = on; $('#s1').inert = on; $('#s3').inert = on;
  $('#s2 .toolbar').inert = on; $('#enhGrid').inert = on;
  $$('#s2 .panel > *').forEach(e => { e.inert = on && e.id !== 'scanProg'; });
}
async function runEnhance(){
  if (enhRunning) return;
  const lv = level(), list = enhTargets(); if (!list.length) return;
  undoStack.length = 0; enhRunning = true; enhCtl = new AbortController(); setLocked(true); updateEnhanceUI();
  $('#scanProg').hidden = false; $('#scanCancel').focus({preventScroll:true});
  const prog = $('#scanProg'), txt = $('#scanText'), bar = $('#scanBar'), pbar = bar.parentElement, margin = +$('#optMargin').value;
  prog.hidden = false; bar.style.width = '0'; pbar.setAttribute('aria-valuenow', 0); txt.textContent = 'Loading the paper finder (first time only)…';
  let done = 0, aiFail = 0, consecutive = 0, skipped = 0, stopped = false, aiOff = false;
  const t0 = performance.now();
  try{
    await loadCV();
    for (const p of list){
      if (enhCtl.signal.aborted){ stopped = true; break; }
      const useLv = aiOff ? 'tidy' : lv;
      try{
        const ok = await enhancePage(p, useLv, margin, enhCtl.signal, t => { txt.textContent = `Page ${done+1} of ${list.length}: ${t}`; });
        if (ok === false){ aiFail++; if (++consecutive >= 2) aiOff = true; } else if (useLv === lv) consecutive = 0;
      }catch(e){
        if (e.name === 'AbortError'){ unfix(p); p.scan = null; stopped = true; break; }     // do not leave a half-processed page
        console.error(e); skipped++;
      }
      done++; refreshScanCard(p);
      bar.style.width = (done/list.length*100) + '%'; pbar.setAttribute('aria-valuenow', Math.round(done/list.length*100));
      const per = (performance.now() - t0)/1000/done; if (!aiOff) RATE[lv] = per;
      if (done < list.length) txt.textContent = `Page ${done+1} of ${list.length} · ${fmtTime(per * (list.length - done))} left`;
      await nextFrame();
    }
  }catch(e){ console.error(e); toast('Enhance failed: ' + (e.message || e), {ms: 9000}); }
  enhRunning = false; setLocked(false); undoStack.length = 0; prog.hidden = true; renderAll(); $('#enhGo').focus({preventScroll:true});
  refreshAI();
  const digital = list.filter(p => p.scan && p.scan.status === 'text').length, changed = list.filter(p => p.fixed).length;
  const noPaper = list.filter(p => p.scan && p.scan.status === 'none' && !p.fixed).length;
  const bits = [stopped ? `Stopped after ${done} of ${list.length}` : `${changed} page${changed === 1 ? '' : 's'} enhanced`];
  if (digital && !stopped) bits.push(`${digital} digital page${digital === 1 ? '' : 's'} left as they are`);
  if (noPaper && !stopped) bits.push(`no paper found on ${noPaper}, check those`);
  if (aiOff) bits.push(`AI sharpen stopped responding${polish.lastError ? ' (' + polish.lastError + ')' : ''}, so the rest were tidied without it`);
  else if (aiFail) bits.push(`AI sharpen failed on ${aiFail}, so they were only tidied`);
  if (skipped) bits.push(`${skipped} could not be processed`);
  toast(bits.join(' · '), {ms: 9000});
}
$('#enhGo').onclick = runEnhance;
$('#revertBtn').onclick = () => {
  const l = enhTargets().filter(p => p.fixed || (p.scan && p.scan.status !== 'text'));
  if (!l.length) return toast('Nothing to revert.');
  l.forEach(p => { unfix(p); p.scan = null; }); undoStack.length = 0; renderAll();
  toast(`Reverted ${l.length} page${l.length > 1 ? 's' : ''} to the originals.`);
};
$('#scanCancel').onclick = () => { if (enhCtl) enhCtl.abort(); window.Enhance && Enhance.cancel(); };   // frees the GPU instead of leaving the job running

const STAT = {ok:['Straightened','ok'], manual:['Adjusted by hand','ok'], check:['Check the edges','warn'], none:['No paper found','warn'], clean:['Already clean','none'], text:['Digital page, left sharp','none']};
function statusBase(p){
  if (!p.scan) return ['Not enhanced yet','none'];
  const base = STAT[p.scan.status] || ['', 'none'];
  if (p.enh && !p.scan.quad) return [p.enh === 'crisp' ? 'Light tidied, AI sharpened' : 'Light tidied', 'ok'];
  return [base[0] + (p.enh === 'crisp' ? ' · light + AI' : p.enh === 'tidy' ? ' · light tidied' : ''), base[1]];
}
function statusOf(p){ const s = statusBase(p); return p.crop ? [s[0] + ' · trimmed', s[1]] : s; }
const beforeCache = new Map();
function getBefore(p){
  const r = baseRotOf(p), key = p.id + '|' + r;
  if (!beforeCache.has(key)){ beforeCache.set(key, renderOriginal(p, r, 360)); if (beforeCache.size > 150) beforeCache.delete(beforeCache.keys().next().value); }
  return beforeCache.get(key);
}
function renderClean(){
  const grid = $('#enhGrid'); grid.innerHTML = '';
  const only = $('#onlyCheck').checked;
  pages.forEach((p, i) => {
    if (p.kind !== 'pdf') return;
    if (only && !(p.scan && (p.scan.status === 'check' || p.scan.status === 'none'))) return;
    const c = document.createElement('div'); c.className = 'page enh'; c.dataset.pid = p.id; c.dataset.i = i;
    c.innerHTML = `<div class="wells" tabindex="0" role="checkbox" aria-checked="false" aria-label="Page ${i+1}">
        <div class="well b"><em>Before</em><canvas class="bef pending" width="3" height="4"></canvas></div>
        <div class="well a"><em>After</em><canvas class="aft pending" width="3" height="4"></canvas><span class="tick">${icon('check')}</span></div></div>
      <div class="cap"><span class="no">${i+1}</span><span class="st"></span>
        <span class="acts"><button type="button" data-a="edit" aria-label="Adjust edges of page ${i+1}">Adjust</button><button type="button" data-a="rev" aria-label="Undo enhancement on page ${i+1}">Undo</button></span></div>`;
    const st0 = statusOf(p); c.querySelector('.st').textContent = st0[0]; c.querySelector('.st').className = 'st tone-' + st0[1];
    c.querySelector('[data-a=rev]').hidden = !p.scan && !p.fixed; c.classList.toggle('raw', !p.scan && !p.fixed);
    c._draw = () => drawEnhCard(c, p);
    c.addEventListener('click', ev => { if (ev.target.closest('.acts')) return; selectClick(i, ev.shiftKey); });
    c.querySelector('.wells').addEventListener('keydown', ev => { if (ev.key === ' ' || ev.key === 'Enter'){ ev.preventDefault(); selectClick(i, ev.shiftKey); } });
    c.querySelector('[data-a=edit]').onclick = () => openEditor(p);
    c.querySelector('[data-a=rev]').onclick = () => { unfix(p); p.scan = null; undoStack.length = 0; refreshScanCard(p); };
    grid.appendChild(c); lazy.observe(c);
  });
  refreshScanInfo(); refreshSel();
}
function refreshScanInfo(){
  const pdf = pages.filter(p => p.kind === 'pdf'), done = pdf.filter(p => p.scan), chk = pdf.filter(p => p.scan && (p.scan.status === 'check' || p.scan.status === 'none')).length;
  const trimmed = pdf.filter(p => p.crop).length;
  $('#scanInfo').textContent = `${done.length} of ${pdf.length} enhanced` + (chk ? ` · ${chk} to check` : '') + (trimmed ? ` · ${trimmed} trimmed` : '');
}
function refreshScanCard(p){
  const c = document.querySelector(`#enhGrid .page[data-pid="${p.id}"]`);
  if (c) drawEnhCard(c, p);
  refreshScanInfo();
}
async function drawEnhCard(c, p){
  const st = statusOf(p), sp = c.querySelector('.st'); sp.textContent = st[0]; sp.className = 'st tone-' + st[1];
  const bef = c.querySelector('.bef'), aft = c.querySelector('.aft');
  const o = await getBefore(p); bef.width = o.canvas.width; bef.height = o.canvas.height;
  const x = bef.getContext('2d'); x.drawImage(o.canvas, 0, 0);
  if (p.fixed && p.scan.quad){
    x.beginPath(); p.scan.quad.forEach(([qx,qy], k) => k ? x.lineTo(qx*bef.width, qy*bef.height) : x.moveTo(qx*bef.width, qy*bef.height)); x.closePath();
    x.lineWidth = 3; x.strokeStyle = '#d4552b'; x.stroke();
  }
  drawCropInto(aft, await getBitmap(p), p);
  bef.classList.remove('pending'); aft.classList.remove('pending');
  const raw = !p.scan && !p.fixed; c.classList.toggle('raw', raw); c.querySelector('[data-a=rev]').hidden = raw;
}
$$('.seg [data-view]').forEach(b => b.onclick = () => {
  $('#enhGrid').dataset.view = b.dataset.view;
  $$('.seg [data-view]').forEach(x => x.setAttribute('aria-pressed', x === b));
});
$('#onlyCheck').onchange = renderClean;

/* ---------- manual corner editor ---------- */
let ed = null;
async function openEditor(p){
  if (!p.orig) p.orig = {bw:p.bw, bh:p.bh};
  ed = {p, baseRot: baseRotOf(p), quad: p.scan && p.scan.quad ? p.scan.quad.map(q => q.slice()) : FULL.map(q => q.slice())};
  $('#edTitle').textContent = `Page ${pages.indexOf(p)+1}: adjust the paper edges`;
  $('#editDlg').showModal();
  await edLoad();
}
async function edLoad(){
  const o = await renderOriginal(ed.p, ed.baseRot, 1100), cv_ = $('#edCanvas');
  cv_.width = o.canvas.width; cv_.height = o.canvas.height; cv_.getContext('2d').drawImage(o.canvas, 0, 0);
  ed.dim = {w:o.canvas.width, h:o.canvas.height}; edBuild();
}
let edHandles = [];
function edBuild(){                       // create the handles once; dragging only moves them
  const wrap = $('#edWrap'); wrap.querySelectorAll('.hd').forEach(h => h.remove()); edHandles = [];
  const cl = v => Math.min(1, Math.max(0, v));
  const add = (cls, pos, onDrag, label) => {
    const h = document.createElement('div'); h.className = 'hd ' + cls; h.tabIndex = 0; h.setAttribute('role', 'button');
    h.setAttribute('aria-label', label + ' (arrow keys move it)'); wrap.appendChild(h);
    h.addEventListener('keydown', e => {
      const k = {ArrowLeft:[-1,0], ArrowRight:[1,0], ArrowUp:[0,-1], ArrowDown:[0,1]}[e.key]; if (!k) return;
      e.preventDefault(); const st = e.shiftKey ? .02 : e.altKey ? .001 : .005;
      onDrag(ed.quad.map(q => q.slice()), k[0]*st, k[1]*st); edDraw();
    });
    h.addEventListener('pointerdown', e => {
      e.preventDefault(); e.stopPropagation();
      const r = wrap.getBoundingClientRect(), start = ed.quad.map(p => p.slice()), sx = e.clientX, sy = e.clientY;
      const mv = ev => { onDrag(start, (ev.clientX - sx)/r.width, (ev.clientY - sy)/r.height); edDraw(); };
      const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
    });
    edHandles.push({h, pos});
  };
  for (let i = 0; i < 4; i++){
    const j = (i+1) % 4, horiz = i % 2 === 0;
    add('c', () => ed.quad[i], (st, dx, dy) => { ed.quad[i] = [cl(st[i][0]+dx), cl(st[i][1]+dy)]; }, ['Top-left corner','Top-right corner','Bottom-right corner','Bottom-left corner'][i]);
    add(horiz ? 'eh' : 'ev', () => [(ed.quad[i][0]+ed.quad[j][0])/2, (ed.quad[i][1]+ed.quad[j][1])/2], (st, dx, dy) => {
      if (horiz){ ed.quad[i] = [st[i][0], cl(st[i][1]+dy)]; ed.quad[j] = [st[j][0], cl(st[j][1]+dy)]; }
      else { ed.quad[i] = [cl(st[i][0]+dx), st[i][1]]; ed.quad[j] = [cl(st[j][0]+dx), st[j][1]]; }
    }, ['Top edge','Right edge','Bottom edge','Left edge'][i]);
  }
  edDraw();
}
function edDraw(){
  const P = ed.quad.map(([x,y]) => [x*100, y*100]);
  $('#edPoly').setAttribute('points', P.map(p => p.join(',')).join(' '));
  $('#edDim').setAttribute('d', 'M0 0H100V100H0Z M' + P.map(p => p.join(' ')).join(' L') + ' Z');
  edHandles.forEach(({h, pos}) => { const [x,y] = pos(); h.style.left = x*100 + '%'; h.style.top = y*100 + '%'; });
}
$('#edRotL').onclick = async () => { ed.baseRot = norm(ed.baseRot - 90); ed.quad = orderQuad(ed.quad.map(([x,y]) => [y, 1-x])); await edLoad(); };
$('#edRotR').onclick = async () => { ed.baseRot = norm(ed.baseRot + 90); ed.quad = orderQuad(ed.quad.map(([x,y]) => [1-y, x])); await edLoad(); };
$('#edFull').onclick = () => { ed.quad = FULL.map(q => q.slice()); edDraw(); };
$('#edAuto').onclick = async () => {
  try{ await loadCV(); const o = await renderOriginal(ed.p, ed.baseRot, 800), det = detectAll(o.canvas);
    ed.quad = det.quad ? expandQuad(det.quad, +$('#optMargin').value, o.canvas.width, o.canvas.height) : FULL.map(q => q.slice()); edDraw();
  }catch(e){ toast(e.message || String(e)); }
};
$('#edCancel').onclick = () => $('#editDlg').close();
$('#editDlg').addEventListener('close', () => { if (!ed || !ed.applying) ed = null; });
$('#edApply').onclick = async () => {
  if (!ed || ed.applying) return;
  const {p, baseRot, quad} = ed; ed.applying = true; $('#editDlg').close(); busy('Applying…');   // close first: a modal would hide the progress overlay
  try{
    unfix(p); p.rot = baseRot; undoStack.length = 0;
    const isFull = quad.every(([x,y], k) => Math.abs(x - [0,1,1,0][k]) < .004 && Math.abs(y - [0,0,1,1][k]) < .004);
    const L = LEVELS[level()];
    p.scan = {baseRot, quad: isFull ? null : quad, status:'manual', conf:1};
    if (!isFull) await applyQuad(p, quad, L.ai ? 1400 : 2600);
    else if (L.light) await applyQuad(p, FULL, L.ai ? 1400 : 2600);
    else p.ver = (p.ver || 0) + 1;
    if (p.fixed && L.light){
      if (await polish(p, L, null, busy)) p.enh = level();
      else { busy('AI is not responding, tidying instead…'); await applyQuad(p, p.scan.quad || FULL, 2600); await polish(p, LEVELS.tidy, null, busy); p.enh = 'tidy'; toast('AI sharpen did not respond, so this page was only tidied.', {ms: 7000}); }
    }
  }catch(e){ console.error(e); toast('Failed: ' + (e.message || e), {ms: 8000}); }
  busy(); ed = null; beforeCache.clear(); renderClean();
};

/* ---------- trim edges together (group crop) ---------- */
const crop = {l:0, r:0, t:0, b:0};      // editor trim, fractions of the blend canvas
const resetCrop = () => { Object.assign(crop, {l:0,r:0,t:0,b:0}); syncCrop(); };
let cropMode = 'blend', cropIdx = 0, cropTok = 0;
const groupCell = list => commonDims(list.filter(p => p.kind === 'pdf').length ? list.filter(p => p.kind === 'pdf') : list, 'common', dims);
const edK = cell => Math.min(560/cell.w, 520/cell.h);
async function drawBlend(x, list, cell, k, alpha, tok, status){
  x.fillStyle = '#fff'; x.fillRect(0, 0, cell.w*k, cell.h*k);
  x.globalCompositeOperation = 'multiply'; x.globalAlpha = alpha;
  for (let i = 0; i < list.length; i++){
    const bm = await getBitmap(list[i]);
    if (tok !== cropTok) { x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1; return false; }
    const f = fitRect(dims(list[i]), cell, k);
    x.drawImage(bm, f.x, f.y, f.w, f.h);
    if (status) status(i+1);
  }
  x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1;
  return true;
}
async function renderEditor(){
  const list = selPages(), tok = ++cropTok;
  $('#editor').style.display = list.length ? '' : 'none';
  $('#edHint').hidden = !!list.length;
  $('#applyCrop').disabled = $('#clearCrop').disabled = !list.length;
  $('#cropInfo').textContent = list.length ? `${list.length} page${list.length > 1 ? 's' : ''}` : '';
  if (!list.length) return;
  const cell = groupCell(list), k = edK(cell), cv = $('#cropCanvas');
  cv.width = Math.round(cell.w*k); cv.height = Math.round(cell.h*k);
  $('#pager').style.display = cropMode === 'page' ? '' : 'none';
  $('#mBlend').setAttribute('aria-pressed', cropMode === 'blend'); $('#mPage').setAttribute('aria-pressed', cropMode === 'page');
  syncCrop();
  const x = cv.getContext('2d'), st = $('#cropStatus');
  if (cropMode === 'blend'){
    st.textContent = 'Rendering…';
    const ok = await drawBlend(x, list, cell, k, Math.min(1, Math.max(.08, 4/list.length)), tok, i => st.textContent = `Blending ${i} of ${list.length}…`);
    if (ok) st.textContent = `${list.length} page${list.length > 1 ? 's' : ''} blended. Drag the edges to trim.`;
  } else {
    cropIdx = (cropIdx % list.length + list.length) % list.length;
    const p = list[cropIdx]; $('#pNum').textContent = `${cropIdx+1} / ${list.length}`;
    const bm = await getBitmap(p), col = await autoBg(p);
    if (tok !== cropTok) return;
    x.fillStyle = `rgb(${col})`; x.fillRect(0, 0, cv.width, cv.height);
    const f = fitRect(dims(p), cell, k); x.drawImage(bm, f.x, f.y, f.w, f.h);
    st.textContent = 'The shaded area will be removed.';
  }
}
function syncCrop(){
  const list = selPages(); if (!list.length) return;
  const cell = groupCell(list), b = $('#cropBox').style;
  b.left = crop.l*100 + '%'; b.right = crop.r*100 + '%'; b.top = crop.t*100 + '%'; b.bottom = crop.b*100 + '%';
  const set = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = v.toFixed(2); };
  set('#nL', crop.l*cell.w/72); set('#nR', crop.r*cell.w/72); set('#nT', crop.t*cell.h/72); set('#nB', crop.b*cell.h/72);
  $('#nW').textContent = (cell.w*(1-crop.l-crop.r)/72).toFixed(2) + ' in';
  $('#nH').textContent = (cell.h*(1-crop.t-crop.b)/72).toFixed(2) + ' in';
}
[['#nL','l','w'],['#nR','r','w'],['#nT','t','h'],['#nB','b','h']].forEach(([id,key,ax]) => $(id).addEventListener('input', e => {
  const cell = groupCell(selPages()), v = Math.max(0, +e.target.value || 0)*72 / cell[ax];
  const other = {l:'r', r:'l', t:'b', b:'t'}[key];
  crop[key] = Math.min(v, 0.95 - crop[other]); syncCrop();
}));
$('#cropBox').addEventListener('pointerdown', e => {
  const h = e.target.closest('i'); if (!h) return;
  e.preventDefault(); h.setPointerCapture(e.pointerId);
  const dir = h.dataset.d, r = $('#cropWrap').getBoundingClientRect(), s0 = {...crop}, sx = e.clientX, sy = e.clientY;
  const mv = ev => {
    const dx = (ev.clientX - sx)/r.width, dy = (ev.clientY - sy)/r.height, m = .95, cl = (v, hi) => Math.min(Math.max(v, 0), Math.max(0, hi));
    if (dir.includes('w')) crop.l = cl(s0.l + dx, m - crop.r);
    if (dir.includes('e')) crop.r = cl(s0.r - dx, m - crop.l);
    if (dir.includes('n')) crop.t = cl(s0.t + dy, m - crop.b);
    if (dir.includes('s')) crop.b = cl(s0.b - dy, m - crop.t);
    syncCrop();
  };
  const up = () => { h.removeEventListener('pointermove', mv); h.removeEventListener('pointerup', up); };
  h.addEventListener('pointermove', mv); h.addEventListener('pointerup', up);
});
$('#resetCrop').onclick = resetCrop;
$('#autoCrop').onclick = async () => {
  const list = selPages(); if (!list.length) return;
  const cell = groupCell(list), k = edK(cell), tok = ++cropTok;
  const c = document.createElement('canvas'); c.width = Math.round(cell.w*k); c.height = Math.round(cell.h*k);
  $('#cropStatus').textContent = 'Finding where the content is…';
  const ok = await drawBlend(c.getContext('2d'), list, cell, k, 1, tok);
  if (!ok) return;
  const {width:w, height:h} = c, d = c.getContext('2d').getImageData(0,0,w,h).data;
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++){
    const i = (y*w + x)*4;
    if (d[i] < 215 || d[i+1] < 215 || d[i+2] < 215){ if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0){ $('#cropStatus').textContent = 'No content found.'; return; }
  const pad = 0.012;
  crop.l = Math.max(0, x0/w - pad); crop.r = Math.max(0, 1 - (x1+1)/w - pad);
  crop.t = Math.max(0, y0/h - pad); crop.b = Math.max(0, 1 - (y1+1)/h - pad);
  if (crop.l + crop.r + crop.t + crop.b < .01) $('#cropStatus').textContent = 'No blank margin found. Drag the edges by hand.';
  else renderEditor();
};
$('#applyCrop').onclick = () => {
  const list = selPages(); if (!list.length) return;
  const cell = groupCell(list), L = crop.l*cell.w, R = crop.r*cell.w, T = crop.t*cell.h, B = crop.b*cell.h;
  list.forEach(p => {
    if (p.kind !== 'pdf') return;
    const f = fitRect(dims(p), cell), padR = cell.w - f.x - f.w, padB = cell.h - f.y - f.h;
    let l = Math.max(0, (L - f.x)/f.w), r = Math.max(0, (R - padR)/f.w), t = Math.max(0, (T - f.y)/f.h), b = Math.max(0, (B - padB)/f.h);
    if (l + r > .95){ const q = .95/(l+r); l *= q; r *= q; }
    if (t + b > .95){ const q = .95/(t+b); t *= q; b *= q; }
    p.crop = (l || r || t || b) ? {l, r, t, b} : null;
  });
  undoStack.length = 0; $('#trimDlg').close(); renderClean();
  const n = list.filter(p => p.crop).length;
  toast(n ? `Trimmed ${n} page${n > 1 ? 's' : ''}.` : 'Nothing to trim: all four edges were at 0.');
};
$('#clearCrop').onclick = () => { const l = selPages().filter(p => p.crop); l.forEach(p => p.crop = null); undoStack.length = 0; $('#trimDlg').close(); renderClean(); toast(l.length ? `Removed the trim from ${l.length} page${l.length > 1 ? 's' : ''}.` : 'None of those pages were trimmed.'); };
$('#trimClose').onclick = () => $('#trimDlg').close();
$('#mBlend').onclick = () => { cropMode = 'blend'; renderEditor(); };
$('#mPage').onclick = () => { cropMode = 'page'; renderEditor(); };
$('#pPrev').onclick = () => { cropIdx--; renderEditor(); };
$('#pNext').onclick = () => { cropIdx++; renderEditor(); };
$('#trimBtn').onclick = () => {
  if (!sel.size){      // default group: pages of the most common size, skipping digital pages
    const cand = pages.filter(p => p.kind === 'pdf' && !(p.scan && p.scan.status === 'text')), cd = groupCell(cand.length ? cand : pages);
    setSel((i, p) => cand.includes(p) && Math.abs(dims(p).w/cd.w - 1) < .03 && Math.abs(dims(p).h/cd.h - 1) < .03);
  }
  resetCrop(); cropMode = 'blend'; renderEditor(); $('#trimDlg').showModal(); if (sel.size) $('#mBlend').focus();
};

/* ---------- watermark remover ---------- */
let wmCands = [];
function wmRefreshRestore(){ $('#wmRestore').hidden = !files.some(f => f.origBytes); }
$('#wmBtn').onclick = async () => {
  const pdfs = files.filter(f => !f.isImg);
  if (!pdfs.length) return toast('Watermark removal needs a PDF. Photos have none to remove.');
  busy('Looking for watermarks…');
  try{
    const merged = new Map();
    for (const f of pdfs){
      const r = await Watermark.scan(f.bytes.slice(0));
      r.candidates.forEach(c => {
        const m = merged.get(c.key) || {...c, files:new Set()}; m.files.add(f.id); m.share = Math.max(m.share, c.share); m.suggest = m.suggest || c.suggest; merged.set(c.key, m);
      });
    }
    wmCands = [...merged.values()].sort((a,b) => b.score - a.score);
  }catch(e){ console.error(e); busy(); return toast('Scan failed: ' + (e.message || e), {ms: 8000}); }
  busy(); wmOpen();
};
function wmOpen(){
  const box = $('#wmList'); box.innerHTML = '';
  const all = wmCands.map((c, i) => ({c, i})), likely = all.filter(x => x.c.suggest), other = all.filter(x => !x.c.suggest);
  $('#wmIntro').textContent = likely.length ? 'Found these repeated items. Tick the ones that are watermarks.'
    : other.length ? 'Nothing here looks like a watermark, but these repeat on many pages. Tick one only if it is.'
    : 'No repeated watermark was found automatically. You can type its text below.';
  const row = ({c, i}) => {
    const r = document.createElement('label'); r.className = 'wmrow';
    const tags = c.kind === 'image' ? '<span class="tag">image</span>' : (c.rot ? '<span class="tag">diagonal</span>' : '') + (c.alpha ? '<span class="tag">see-through</span>' : '');
    r.innerHTML = `<input type="checkbox" ${c.suggest ? 'checked' : ''} data-i="${i}"><div><b></b>${tags}<div class="info">on ${Math.round(c.share*100)}% of pages</div></div>`;
    r.querySelector('b').textContent = c.label; return r;
  };
  likely.forEach(x => box.appendChild(row(x)));
  if (other.length){
    const d = document.createElement('details'); d.className = 'watermark-more'; d.open = !likely.length;
    d.innerHTML = `<summary>Other repeated text (${other.length})</summary>`;
    const inner = document.createElement('div'); inner.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:8px';
    other.forEach(x => inner.appendChild(row(x))); d.appendChild(inner); box.appendChild(d);
  }
  wmRefreshRestore(); $('#wmDlg').showModal();
}
$('#wmCancel').onclick = () => $('#wmDlg').close();
async function wmReload(f, bytes){
  f.bytes = bytes; f.doc = await pdfjsLib.getDocument({data: bytes.slice(0)}).promise;
  pages.filter(p => p.fileId === f.id).forEach(p => { if (p.fixed){ unfix(p); p.scan = null; } p.ver = (p.ver || 0) + 1; });
}
$('#wmGo').onclick = async () => {
  const picked = [...document.querySelectorAll('#wmList input:checked')].map(x => wmCands[+x.dataset.i]);
  const custom = Watermark.norm($('#wmCustom').value);
  if (!picked.length && !custom) return toast('Tick at least one watermark, or type its text.');
  $('#wmDlg').close(); let total = 0; undoStack.length = 0;
  try{
    for (const f of files.filter(f => !f.isImg)){
      busy(`Cleaning ${f.name}…`);
      const spec = {texts: picked.filter(c => c.kind === 'text').map(c => c.key.slice(2)), imgs: picked.filter(c => c.kind === 'image' && c.files.has(f.id)).map(c => c.ref)};
      if (custom) spec.texts.push(custom);
      if (!spec.texts.length && !spec.imgs.length) continue;
      const r = await Watermark.apply(f.bytes.slice(0), spec, (i, n) => busy(`Cleaning ${f.name}: page ${i} of ${n}`));
      if (r.removed){ if (!f.origBytes) f.origBytes = f.bytes; await wmReload(f, new Uint8Array(r.bytes)); total += r.removed; }
    }
  }catch(e){ console.error(e); busy(); return toast('Failed: ' + (e.message || e), {ms: 8000}); }
  busy(); beforeCache.clear(); bgCache.clear(); renderAll();
  toast(total ? `Removed ${total} watermark${total > 1 ? 's' : ''}. Open this dialog again to restore the original.` : 'Nothing matching was found to remove.', {ms: 7000});
};
$('#wmRestore').onclick = async () => {
  busy('Restoring…');
  for (const f of files.filter(f => f.origBytes)){ const b = f.origBytes; f.origBytes = null; await wmReload(f, b); }
  busy(); $('#wmDlg').close(); beforeCache.clear(); bgCache.clear(); renderAll();
};

/* ---------- AI status ---------- */
async function refreshAI(userGesture){
  const info = window.Enhance ? await Enhance.status({userGesture}) : {ai:false, reason:'Enhance module did not load'};
  $('#aiStatus').dataset.state = info.ai ? 'ready' : 'off';
  $('#aiText').textContent = info.ai ? 'AI sharpen ready' : info.connect ? 'AI sharpen: connect' : 'AI sharpen off';
  $('#aiStatus').title = info.ai ? 'Runs on this Mac. Nothing is uploaded.' : info.reason;
  $('#aiStatus').onclick = async () => {
    if (info.connect || (!info.ai && Enhance.hosted)){   // straight from the click: may ask the browser's one-time permission, and re-checks after you fix the cause
      const next = await Enhance.status({userGesture: true});
      await refreshAI(); toast(next.ai ? 'AI sharpen is ready. It runs on this Mac, and nothing is uploaded.' : next.reason, {ms: 9000}); return;
    }
    toast(info.ai ? 'AI sharpen is ready. It runs on this Mac, and nothing is uploaded.' : info.reason, {ms: 9000});
  };
  const crisp = document.querySelector('input[name=level][value=crisp]');
  crisp.disabled = !info.ai; $('#crispNote').textContent = info.ai ? '' : info.reason;
  if (!info.ai && crisp.checked) document.querySelector('input[name=level][value=tidy]').checked = true;
  updateEnhanceUI();
}
window.addEventListener('focus', () => { if (!enhRunning) refreshAI(); });

refreshAI();
renderAll();
