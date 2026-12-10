// Zaznaczanie prostokątem: Alt + przeciągnięcie rysuje prostokąt, po puszczeniu myszy
// zawartość trafia do schowka. W tabeli bierze całe komórki, poza tabelą – znaki w prostokącie.
import { DEFAULTS, loadSettings, onSettingsChanged, modifierMatches, siteKey, isSiteDisabled } from './lib/settings.js';
import { t, plural, uiLang } from './lib/i18n.js';
import { buildGrid, pickBlock, blockRows, cleanCellText, formatRows } from './lib/table.js';
import { inside, charsToText } from './lib/text.js';
import { parseNumber, calculate, formatNumber, decimalSep, readPresets } from './lib/calc.js';

/* global __TEST__ */
const DRAG_THRESHOLD = 4; // px – mniejszy ruch to zwykłe kliknięcie
const EDGE = 40; // px od krawędzi, przy których zaczyna się autoprzewijanie
const MAX_BOXES = 3000;
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'textarea', 'select', 'option', 'rect-select-overlay']);

let settings = { ...DEFAULTS };
let session = null;
let suppressClickUntil = 0;
let suppressAltUntil = 0;
// Strona nadrzędna (w ramkach liczy się adres karty, nie ramki).
const SITE = siteKey(location.ancestorOrigins?.length ? location.ancestorOrigins[location.ancestorOrigins.length - 1] : location.href);

if (!globalThis.__rectSelectLoaded) {
  globalThis.__rectSelectLoaded = true;
  loadSettings().then((s) => (settings = s));
  onSettingsChanged((s) => (settings = s));
  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('mouseup', onMouseUp, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('dragstart', (e) => session && e.preventDefault(), true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('keypress', stopCalcKeys, true);
  window.addEventListener('pointerdown', onFieldDown, true);
  window.addEventListener('pointerup', onFieldUp, true);
  window.addEventListener('blur', () => cancel());
  // Okienko pod ikoną pyta, na jakiej stronie jest karta (bez uprawnienia do adresów kart).
  if (window === window.top) {
    try {
      chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
        if (msg?.type === 'rect-copy:site') reply({ site: SITE });
      });
    } catch {
      /* strona rozszerzenia bez runtime.onMessage */
    }
  }
}

// ---------- współrzędne ----------
// Wszystko liczymy we "współrzędnych dokumentu": pozycja w oknie + przewinięcie okna i
// przewijanych przodków elementu, od którego zaczęto. Dzięki temu prostokąt "przykleja się"
// do treści przy autoprzewijaniu.

function scrollChain(el) {
  const out = [];
  const se = document.scrollingElement;
  for (let e = el; e && e !== document.documentElement; e = e.parentElement || e.getRootNode()?.host || null) {
    if (e !== se) out.push(e);
  }
  return out;
}

function scrollOffset(chain) {
  let x = window.scrollX, y = window.scrollY;
  for (const el of chain) {
    x += el.scrollLeft;
    y += el.scrollTop;
  }
  return { x, y };
}

const toDoc = (r, off) => ({ x: r.left + off.x, y: r.top + off.y, w: r.width, h: r.height });

function selection(s) {
  const off = scrollOffset(s.chain);
  const ax = s.start.x + s.startOff.x, ay = s.start.y + s.startOff.y;
  const bx = s.cur.x + off.x, by = s.cur.y + off.y;
  // Co najmniej 1 px w każdą stronę: przeciągnięcie idealnie pionowo w dół kolumny też ją wybiera.
  const w = Math.max(1, Math.abs(bx - ax)), h = Math.max(1, Math.abs(by - ay));
  return { sel: { x: Math.min(ax, bx) - (w - Math.abs(bx - ax)) / 2, y: Math.min(ay, by) - (h - Math.abs(by - ay)) / 2, w, h }, off };
}

// ---------- zdarzenia ----------

function onMouseDown(e) {
  if (calcState) {
    // Kliknięcie w kalkulator nie dociera do strony; kliknięcie gdzie indziej go zamyka.
    if (e.target === host) return e.stopImmediatePropagation();
    closeCalc();
  }
  if (!settings.enabled || isSiteDisabled(settings, SITE) || e.button !== 0 || session || !modifierMatches(e, settings.modifier)) return;
  const target = e.composedPath()[0];
  const el = target?.nodeType === 1 ? target : target?.parentElement;
  if (!el || el === host) return;
  // W polach tekstowych zostawiamy domyślne zachowanie przeglądarki.
  if (el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
  e.preventDefault();
  e.stopPropagation();
  const chain = scrollChain(el);
  session = {
    el,
    chain,
    start: { x: e.clientX, y: e.clientY },
    cur: { x: e.clientX, y: e.clientY },
    startOff: scrollOffset(chain),
    active: false,
    raf: 0,
    result: null,
  };
}

function onMouseMove(e) {
  if (!session) return;
  if (!(e.buttons & 1)) return finish();
  session.cur = { x: e.clientX, y: e.clientY };
  e.preventDefault();
  if (session.active) e.stopPropagation();
  else if (Math.hypot(e.clientX - session.start.x, e.clientY - session.start.y) >= DRAG_THRESHOLD) activate();
}

function onMouseUp(e) {
  if (!session) return stopCalcKeys(e);
  if (e.button !== 0) return;
  if (session.active) {
    e.preventDefault();
    e.stopPropagation();
  }
  session.cur = { x: e.clientX, y: e.clientY };
  finish();
}

function onClick(e) {
  if (calcState && e.target === host) {
    e.stopImmediatePropagation();
    const btn = shadow.elementFromPoint(e.clientX, e.clientY)?.closest('button');
    if (btn) calcAction(btn);
    return;
  }
  if (performance.now() < suppressClickUntil) {
    suppressClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }
}

function onKeyDown(e) {
  if (calcState) {
    if (e.target === host) {
      // Klawisze w kalkulatorze nie uruchamiają skrótów strony (np. w Gmailu).
      e.stopImmediatePropagation();
      const focused = shadow.activeElement;
      if (e.key === 'Escape') closeCalc();
      else if (e.key === 'Enter' && focused?.localName === 'button') calcAction(focused);
      else if (e.key === 'Enter') calcEnter();
      else return;
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') closeCalc();
  }
  if (e.key === 'Escape' && session) {
    e.preventDefault();
    e.stopPropagation();
    cancel();
  }
}

// Puszczenie Alt po przeciągnięciu nie powinno aktywować menu przeglądarki.
function onKeyUp(e) {
  if (e.key === 'Alt' && (session?.active || performance.now() < suppressAltUntil)) {
    e.preventDefault();
    e.stopPropagation();
  }
  stopCalcKeys(e);
}

function stopCalcKeys(e) {
  if (calcState && e.target === host) e.stopImmediatePropagation();
}

// ---------- przebieg zaznaczania ----------

function activate() {
  const s = session;
  s.active = true;
  ensureOverlay();
  host.style.pointerEvents = 'auto';
  const table = s.el.closest('table');
  if (table && table.rows.length) prepareTable(s, table);
  else prepareText(s);
  const loop = () => {
    if (session !== s) return;
    autoscroll(s);
    update(s);
    s.raf = requestAnimationFrame(loop);
  };
  loop();
}

function prepareTable(s, table) {
  const off = scrollOffset(s.chain);
  const rows = Array.from(table.rows, (tr) => Array.from(tr.cells, (td) => ({ el: td, colSpan: td.colSpan, rowSpan: td.rowSpan })));
  const g = buildGrid(rows);
  for (const cell of g.cells) cell.box = toDoc(cell.el.getBoundingClientRect(), off);
  s.mode = 'table';
  s.grid = g;
  s.rowBoxes = Array.from(table.rows, (tr) => toDoc(tr.getBoundingClientRect(), off));
}

function prepareText(s) {
  const off = scrollOffset(s.chain);
  const range = document.createRange();
  const nodes = [];
  const root = document.body || document.documentElement;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!/\S/.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      return p && !SKIP_TAGS.has(p.localName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  for (let n; (n = walker.nextNode()); ) {
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (r.width || r.height) nodes.push({ node: n, box: toDoc(r, off), chars: null });
  }
  s.mode = 'text';
  s.nodes = nodes;
}

const intersects = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function nodeChars(entry, off) {
  const n = entry.node;
  const p = n.parentElement;
  if (p?.checkVisibility && !p.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return [];
  const s = n.nodeValue;
  const range = document.createRange();
  const out = [];
  for (let i = 0; i < s.length; ) {
    const len = s.codePointAt(i) > 0xffff ? 2 : 1;
    const ch = s.slice(i, i + len);
    if (/\S/.test(ch)) {
      range.setStart(n, i);
      range.setEnd(n, i + len);
      const r = range.getClientRects()[0];
      if (r && r.width > 0 && r.height > 0) out.push({ ch, ...toDoc(r, off) });
    }
    i += len;
  }
  return out;
}

function update(s) {
  const { sel, off } = selection(s);
  let boxes = [];
  if (s.mode === 'table') {
    const block = pickBlock(s.grid, sel, s.rowBoxes);
    s.result = block;
    if (block) boxes = [...blockRows(s.grid, block).ids].map((id) => s.grid.cells[id].box);
  } else {
    const chars = [];
    for (const entry of s.nodes) {
      if (!intersects(entry.box, sel)) continue;
      entry.chars ??= nodeChars(entry, off);
      for (const c of entry.chars) if (inside(c, sel)) chars.push(c);
    }
    s.result = charsToText(chars);
    boxes = s.result.lines.map((l) => ({ x: l.x0, y: l.y0, w: l.x1 - l.x0, h: l.y1 - l.y0 }));
  }
  draw(sel, boxes, off);
}

function resultText(s) {
  if (s.mode === 'table') {
    const block = s.result;
    if (!block) return { text: '', info: '' };
    for (let r = block.r0; r <= block.r1; r++) {
      for (let c = block.c0; c <= block.c1; c++) {
        const cell = s.grid.cells[s.grid.grid[r][c]];
        if (cell && cell.text === undefined) cell.text = cleanCellText(cell.el.innerText);
      }
    }
    const { rows } = blockRows(s.grid, block);
    const cols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    return {
      text: formatRows(rows, settings.separator),
      info: t('infoTable', plural('cols', cols), plural('rows', rows.length)),
    };
  }
  const n = s.result?.lines.length || 0;
  return { text: s.result?.text || '', info: plural('lines', n) };
}

function finish() {
  const s = session;
  if (!s) return;
  session = null;
  cancelAnimationFrame(s.raf);
  if (!s.active) return;
  update(s);
  suppressClickUntil = performance.now() + 500;
  suppressAltUntil = performance.now() + 2000;
  host.style.pointerEvents = 'none';
  const { text, info } = resultText(s);
  if (!text.trim()) {
    toast(t('toastNothing'), s.cur);
    clearDrawing(0);
    return;
  }
  const num = (settings.calc || settings.calcAuto) && parseNumber(text);
  if (num) finishNumber(num, text, s.cur);
  else {
    const ok = copyText(text);
    if (__TEST__) document.documentElement.dataset.rectSelectCopied = text;
    toast(ok ? t('toastCopied', info) : t('toastFailed'), s.cur);
  }
  clearDrawing(250);
}

function cancel() {
  const s = session;
  if (!s) return;
  session = null;
  cancelAnimationFrame(s.raf);
  if (s.active) {
    host.style.pointerEvents = 'none';
    suppressAltUntil = performance.now() + 2000;
    clearDrawing(0);
  }
}

// ---------- autoprzewijanie ----------

function speed(d) {
  return Math.min(40, Math.max(2, (EDGE - d) / 2));
}

function scrollable(el, axis) {
  const st = getComputedStyle(el);
  const ov = axis === 'y' ? st.overflowY : st.overflowX;
  if (!/(auto|scroll|overlay)/.test(ov)) return false;
  return axis === 'y' ? el.scrollHeight > el.clientHeight : el.scrollWidth > el.clientWidth;
}

function autoscroll(s) {
  const { x, y } = s.cur;
  let doneX = false, doneY = false;
  for (const el of s.chain) {
    if (doneX && doneY) break;
    const r = el.getBoundingClientRect();
    if (!doneY && scrollable(el, 'y')) {
      if (y < r.top + EDGE && el.scrollTop > 0) { el.scrollTop -= speed(y - r.top); doneY = true; }
      else if (y > r.bottom - EDGE && el.scrollTop + el.clientHeight < el.scrollHeight) { el.scrollTop += speed(r.bottom - y); doneY = true; }
    }
    if (!doneX && scrollable(el, 'x')) {
      if (x < r.left + EDGE && el.scrollLeft > 0) { el.scrollLeft -= speed(x - r.left); doneX = true; }
      else if (x > r.right - EDGE && el.scrollLeft + el.clientWidth < el.scrollWidth) { el.scrollLeft += speed(r.right - x); doneX = true; }
    }
  }
  let dx = 0, dy = 0;
  if (!doneY) {
    if (y < EDGE) dy = -speed(y);
    else if (y > innerHeight - EDGE) dy = speed(innerHeight - y);
  }
  if (!doneX) {
    if (x < EDGE) dx = -speed(x);
    else if (x > innerWidth - EDGE) dx = speed(innerWidth - x);
  }
  if (dx || dy) window.scrollBy(dx, dy);
}

// ---------- nakładka (Shadow DOM, nie zmienia strony) ----------

let host = null, shadow, rectEl, boxLayer, toastEl, toastTimer, clearTimer;
let calcEl, calcSrc, calcStatus, calcBtns, calcIn, calcOut, calcState = null;
const pool = [];

function ensureOverlay() {
  clearTimeout(clearTimer);
  if (host?.isConnected) {
    boxLayer.style.opacity = '1';
    return;
  }
  host = document.createElement('rect-select-overlay');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; display: block; cursor: crosshair;';
  // Zamknięty Shadow DOM: strona nie widzi nakładki (w teście otwarty, żeby dało się klikać).
  const root = (shadow = host.attachShadow({ mode: __TEST__ ? 'open' : 'closed' }));
  root.innerHTML = `<style>
    :host { all: initial; }
    .rect { position: fixed; display: none; border: 1px dashed #2563eb; background: rgba(37, 99, 235, 0.06); box-sizing: border-box; }
    .boxes { position: fixed; inset: 0; transition: opacity 0.25s; }
    .boxes div { position: fixed; background: rgba(37, 99, 235, 0.22); border-radius: 2px; }
    .toast { position: fixed; display: none; padding: 6px 10px; border-radius: 6px; background: rgba(17, 24, 39, 0.92); color: #fff;
      font: 13px/1.3 system-ui, "Segoe UI", sans-serif; white-space: nowrap; box-shadow: 0 2px 8px rgba(0,0,0,.25); transition: opacity 0.3s; }
    [hidden] { display: none !important; }
    .calc { position: fixed; pointer-events: auto; cursor: default; box-sizing: border-box; min-width: 230px; max-width: 360px;
      padding: 8px 10px 10px; border-radius: 8px; background: rgba(17, 24, 39, 0.97); color: #f9fafb;
      font: 13px/1.35 system-ui, "Segoe UI", sans-serif; box-shadow: 0 4px 18px rgba(0,0,0,.35); font-variant-numeric: tabular-nums; }
    .head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; }
    .src { font-size: 15px; font-weight: 600; white-space: nowrap; }
    .status { flex: 1; min-width: 0; color: #86efac; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    button { all: unset; cursor: pointer; }
    button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 1px; }
    .x { padding: 0 4px; color: #9ca3af; font-size: 17px; line-height: 1; }
    .x:hover { color: #fff; }
    .btns { display: flex; flex-wrap: wrap; gap: 4px; }
    .btns button { padding: 4px 8px; border-radius: 6px; background: rgba(255,255,255,.1); white-space: nowrap; }
    .btns button:hover { background: rgba(96,165,250,.35); }
    .btns b { font-weight: 600; color: #93c5fd; }
    .btns .orig b { font-weight: 400; color: #d1d5db; }
    .btns .on { box-shadow: inset 0 0 0 1px #86efac; }
    .row { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
    .in { all: unset; flex: 1; min-width: 0; padding: 4px 8px; border-radius: 6px; cursor: text;
      background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.25); }
    .in::placeholder { color: #9ca3af; }
    .in.bad { border-color: #f87171; }
    .out { white-space: nowrap; }
  </style><div class="boxes"></div><div class="rect"></div><div class="toast"></div>
  <div class="calc" hidden>
    <div class="head"><span class="src"></span><span class="status"></span><button type="button" class="x">×</button></div>
    <div class="btns"></div>
    <div class="row"><input class="in" autocomplete="off" spellcheck="false"><span class="out"></span></div>
  </div>`;
  rectEl = root.querySelector('.rect');
  boxLayer = root.querySelector('.boxes');
  toastEl = root.querySelector('.toast');
  calcEl = root.querySelector('.calc');
  calcSrc = root.querySelector('.src');
  calcStatus = root.querySelector('.status');
  calcBtns = root.querySelector('.btns');
  calcIn = root.querySelector('.in');
  calcOut = root.querySelector('.out');
  calcIn.placeholder = t('calcPlaceholder');
  root.querySelector('.x').title = t('calcClose');
  calcIn.addEventListener('input', onCalcInput);
  document.documentElement.appendChild(host);
}

function draw(sel, boxes, off) {
  Object.assign(rectEl.style, {
    display: 'block',
    left: `${sel.x - off.x}px`,
    top: `${sel.y - off.y}px`,
    width: `${sel.w}px`,
    height: `${sel.h}px`,
  });
  const n = Math.min(boxes.length, MAX_BOXES);
  while (pool.length < n) pool.push(boxLayer.appendChild(document.createElement('div')));
  for (let i = 0; i < pool.length; i++) {
    const d = pool[i];
    if (i >= n) {
      d.style.display = 'none';
      continue;
    }
    const b = boxes[i];
    d.style.cssText = `display:block;left:${b.x - off.x}px;top:${b.y - off.y}px;width:${b.w}px;height:${b.h}px`;
  }
}

function clearDrawing(delay) {
  rectEl.style.display = 'none';
  boxLayer.style.opacity = '0';
  clearTimer = setTimeout(() => {
    for (const d of pool) d.style.display = 'none';
    boxLayer.style.opacity = '1';
  }, delay + 50);
}

function toast(msg, at) {
  if (__TEST__) document.documentElement.dataset.rectSelectToast = msg;
  if (!settings.toast || !msg) return;
  ensureOverlay();
  toastEl.textContent = msg;
  Object.assign(toastEl.style, { display: 'block', opacity: '1', left: '0px', top: '0px' });
  const w = toastEl.offsetWidth, h = toastEl.offsetHeight;
  toastEl.style.left = `${Math.max(8, Math.min(at.x + 14, innerWidth - w - 8))}px`;
  toastEl.style.top = `${Math.max(8, Math.min(at.y + 18, innerHeight - h - 8))}px`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.style.opacity = '0';
    toastTimer = setTimeout(() => (toastEl.style.display = 'none'), 300);
  }, 1600);
}

// ---------- kalkulator na zaznaczonej liczbie ----------
// Zaznaczono jedną liczbę: kopiujemy ją (albo od razu wynik pierwszego działania) i pokazujemy
// dymek z gotowymi wynikami działań z ustawień oraz polem na własne działanie.

const decSep = () => decimalSep(settings.calcDecimal, uiLang());

// Liczba w polu formularza (np. kwota w polu tylko do odczytu, także w komponentach z Shadow DOM):
// prostokąt w polach nie działa, więc Alt + kliknięcie (albo przeciągnięcie) bierze wartość pola –
// zaznaczony fragment, jeśli sam jest liczbą, w przeciwnym razie całą wartość.
let fieldPress = null;

function fieldOf(e) {
  const el = e.composedPath().find((n) => n.nodeType === 1);
  if (!el || !/^(input|textarea)$/.test(el.localName)) return null;
  return el.type === 'password' || el.type === 'hidden' ? null : el;
}

function onFieldDown(e) {
  fieldPress = null;
  if (!settings.enabled || isSiteDisabled(settings, SITE) || e.button !== 0 || !modifierMatches(e, settings.modifier)) return;
  if (!settings.calc && !settings.calcAuto) return;
  const el = fieldOf(e);
  if (el) fieldPress = { el };
}

function fieldText(el) {
  try {
    const { selectionStart: a, selectionEnd: b, value } = el;
    if (a != null && b > a && parseNumber(value.slice(a, b))) return value.slice(a, b);
  } catch {
    /* pola typu number nie mają zaznaczenia */
  }
  return el.value;
}

function onFieldUp(e) {
  const p = fieldPress;
  fieldPress = null;
  if (!p || e.button !== 0 || session) return;
  const text = fieldText(p.el);
  const num = parseNumber(text);
  if (!num) return;
  suppressAltUntil = performance.now() + 2000;
  finishNumber(num, text, { x: e.clientX, y: e.clientY });
}

function finishNumber(num, text, at) {
  const dec = decSep();
  const first = settings.calcAuto ? readPresets(settings.calcPresets).ok[0] : null;
  const result = first ? calculate(num, first.ops, dec) : null;
  const out = result || text.trim();
  const ok = copyText(out);
  if (__TEST__) document.documentElement.dataset.rectSelectCopied = out;
  const msg = !ok ? t('toastFailed') : result ? t('toastCalc', result, formatNumber(num, dec), first.label) : t('toastCopied', out);
  if (settings.calc) openCalc(num, at, msg, result ? first.label : null);
  else toast(msg, at);
}

function openCalc(num, at, status, active) {
  ensureOverlay();
  clearTimeout(calcState?.timer);
  const dec = decSep();
  calcState = { num, dec, timer: 0 };
  const items = readPresets(settings.calcPresets)
    .ok.map((p) => ({ label: p.label, value: calculate(num, p.ops, dec) }))
    .filter((b) => b.value);
  items.push({ label: t('calcOriginal'), value: formatNumber(num, dec, false), orig: true });
  calcBtns.replaceChildren(
    ...items.map((b) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.dataset.value = b.value;
      el.className = (b.orig ? 'orig' : '') + (b.label === active ? ' on' : '');
      const label = document.createElement('b');
      label.textContent = b.label;
      el.append(label, ` ${b.value}`);
      return el;
    }),
  );
  calcSrc.textContent = formatNumber(num, dec);
  calcIn.value = '';
  onCalcInput();
  setCalcStatus(status);
  calcEl.hidden = false;
  Object.assign(calcEl.style, { left: '0px', top: '0px' });
  const w = calcEl.offsetWidth, h = calcEl.offsetHeight;
  calcEl.style.left = `${Math.max(8, Math.min(at.x + 14, innerWidth - w - 8))}px`;
  calcEl.style.top = `${Math.max(8, Math.min(at.y + 18, innerHeight - h - 8))}px`;
  calcIn.focus({ preventScroll: true });
}

function setCalcStatus(msg) {
  calcStatus.textContent = msg;
  calcStatus.title = msg;
  if (__TEST__) document.documentElement.dataset.rectSelectToast = msg;
}

function onCalcInput() {
  const expr = calcIn.value.trim();
  const v = expr && calcState ? calculate(calcState.num, expr, calcState.dec) : null;
  calcOut.textContent = v ? `= ${v}` : expr ? '?' : '';
  calcIn.classList.toggle('bad', !!expr && !v);
}

function calcAction(btn) {
  if (btn.classList.contains('x')) return closeCalc();
  if (btn.dataset.value) copyCalcResult(btn.dataset.value, btn);
}

// Enter: własne działanie z pola, a przy pustym polu – pierwszy przycisk.
function calcEnter() {
  const expr = calcIn.value.trim();
  if (!expr) {
    const first = calcBtns.querySelector('button');
    return first && calcAction(first);
  }
  const v = calculate(calcState.num, expr, calcState.dec);
  if (v) copyCalcResult(v, null);
}

function copyCalcResult(value, btn) {
  const ok = copyText(value);
  if (__TEST__) document.documentElement.dataset.rectSelectCopied = value;
  for (const b of calcBtns.children) b.classList.toggle('on', b === btn);
  setCalcStatus(ok ? t('calcCopied', value) : t('toastFailed'));
  clearTimeout(calcState.timer);
  if (ok) calcState.timer = setTimeout(closeCalc, 900);
}

function closeCalc() {
  if (!calcState) return;
  clearTimeout(calcState.timer);
  calcState = null;
  calcEl.hidden = true;
  shadow.activeElement?.blur();
}

// ---------- schowek ----------
// execCommand('copy') działa synchronicznie w obsłudze mouseup (także na stronach http);
// navigator.clipboard jako zapas.
function copyText(text) {
  let ok = false;
  const onCopy = (e) => {
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
    e.stopImmediatePropagation();
    ok = true;
  };
  window.addEventListener('copy', onCopy, true);
  try {
    document.execCommand('copy');
  } catch {
    /* ignoruj */
  }
  window.removeEventListener('copy', onCopy, true);
  if (!ok && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
    ok = true;
  }
  return ok;
}
