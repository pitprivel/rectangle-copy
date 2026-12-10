// Kalkulator na zaznaczonej liczbie: rozpoznaje kwoty (123,30 · 123.30 · 1 234,56 · 1.234,56 · $1,234.56 ·
// 12,30 zł), wykonuje działania typu "+10%", "-5%", "+5", "*1,1" i zaokrągla wynik do 0,01.
// Liczy na dokładnych ułamkach BigInt – bez błędów w rodzaju 123.3 * 1.1 = 135.63000000000002.

const SPACE = String.raw`\s   `;
const CUR = String.raw`(?:zł|zl|pln|eur|euro|usd|gbp|chf|czk|kč|uah|грн\.?|€|\$|£|₴)`;
const NUM = String.raw`\d(?:[\d${SPACE}'’.,]*\d)?`;
const NUMBER_RE = new RegExp(
  String.raw`^([-−+])?[${SPACE}]*(?:${CUR}[${SPACE}]*)?([-−+])?(${NUM})[${SPACE}]*(?:${CUR})?$`,
  'iu',
);
const GROUP_SEP = new RegExp(String.raw`[${SPACE}'’.,]`, 'u');

const abs = (n) => (n < 0n ? -n : n);
function gcd(a, b) {
  a = abs(a);
  b = abs(b);
  while (b) [a, b] = [b, a % b];
  return a || 1n;
}
function frac(n, d = 1n) {
  if (d < 0n) [n, d] = [-n, -d];
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}
const add = (a, b) => frac(a.n * b.d + b.n * a.d, a.d * b.d);
const mul = (a, b) => frac(a.n * b.n, a.d * b.d);
const div = (a, b) => (b.n === 0n ? null : frac(a.n * b.d, a.d * b.n));
const ONE = { n: 1n, d: 1n };
const HUNDRED = { n: 100n, d: 1n };

// Tekst zaznaczenia -> { n, d } (ułamek) albo null, gdy to nie jest dokładnie jedna liczba.
// Jeden separator (123,30 / 123.30 / 6,789) to zawsze część dziesiętna; dwa rodzaje – ostatni jest
// dziesiętny; ten sam znak kilka razy albo spacje – grupowanie tysięcy (grupy po 3 cyfry).
export function parseNumber(text) {
  const m = NUMBER_RE.exec(String(text).trim());
  if (!m || (m[1] && m[2])) return null;
  const neg = /[-−]/.test(m[1] || m[2] || '');
  const s = m[3];
  const dot = s.lastIndexOf('.'), comma = s.lastIndexOf(',');
  let dec = -1;
  if (dot >= 0 && comma >= 0) dec = Math.max(dot, comma);
  else if (dot >= 0 || comma >= 0) {
    const ch = dot >= 0 ? '.' : ',';
    if (s.indexOf(ch) === s.lastIndexOf(ch)) dec = s.indexOf(ch);
  }
  const intPart = dec >= 0 ? s.slice(0, dec) : s;
  const fracPart = dec >= 0 ? s.slice(dec + 1) : '';
  if (!/^\d*$/.test(fracPart) || (dec >= 0 && intPart.includes(s[dec]))) return null;
  const groups = intPart.split(GROUP_SEP);
  if (groups.length > 1 && !(/^\d{1,3}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g)))) return null;
  const digits = groups.join('') + fracPart;
  if (!/^\d+$/.test(digits)) return null;
  const n = BigInt(digits);
  return { n: neg ? -n : n, d: 10n ** BigInt(fracPart.length) };
}

const OP_RE = /^\s*([+\-−*×xX/:÷])?\s*(\d+(?:[.,]\d+)?|[.,]\d+)\s*(%)?/;
const OP_NAMES = { '−': '-', '×': '*', x: '*', X: '*', ':': '/', '÷': '/' };

// "+10%", "-5 %", "+5", "*1,1", "/2", "+10% +5" (po kolei), "15%" (= +15%) -> lista działań albo null.
export function parseExpr(expr) {
  let s = String(expr ?? '').trim();
  if (!s) return null;
  const ops = [];
  while (s) {
    const m = OP_RE.exec(s);
    if (!m) return null;
    let op = m[1];
    if (!op) {
      if (ops.length || !m[3]) return null; // sama liczba bez % niczego nie mówi
      op = '+';
    }
    const [i, f = ''] = m[2].replace(',', '.').split('.');
    ops.push({ op: OP_NAMES[op] || op, v: frac(BigInt((i || '0') + f), 10n ** BigInt(f.length)), pct: !!m[3] });
    s = s.slice(m[0].length).trim();
  }
  return ops;
}

export function applyOps(value, ops) {
  let x = value;
  for (const { op, v, pct } of ops) {
    if (!x) return null;
    const k = pct ? div(v, HUNDRED) : v;
    if (op === '+') x = pct ? mul(x, add(ONE, k)) : add(x, k);
    else if (op === '-') x = pct ? mul(x, add(ONE, { n: -k.n, d: k.d })) : add(x, { n: -k.n, d: k.d });
    else if (op === '*') x = mul(x, k);
    else if (op === '/') x = div(x, k);
    else return null;
  }
  return x;
}

// Zaokrąglenie handlowe (połówki od zera) do groszy.
export function toCents({ n, d }) {
  const c = (abs(n) * 200n + d) / (2n * d);
  return n < 0n && c ? -c : c;
}

export function formatCents(cents, dec = ',') {
  const a = abs(cents);
  const s = `${a / 100n}${dec}${String(a % 100n).padStart(2, '0')}`;
  return cents < 0n ? `-${s}` : s;
}

// Wynik działania w postaci do wklejenia ("135,63") albo null (zły zapis, dzielenie przez 0).
export function calculate(value, expr, dec = ',') {
  const ops = typeof expr === 'string' ? parseExpr(expr) : expr;
  const r = ops && applyOps(value, ops);
  return r ? formatCents(toCents(r), dec) : null;
}

// Liczba z zaznaczenia do pokazania (z odstępami tysięcy, żeby było widać, jak ją odczytano)
// albo do wklejenia bez zmian (group = false). Co najmniej 2 miejsca po przecinku, jeśli są.
export function formatNumber({ n, d }, dec = ',', group = true) {
  let k = 0;
  for (let x = d; x > 1n; x /= 10n) k++;
  const a = abs(n);
  let int = String(a / d);
  if (group) int = int.replace(/\B(?=(\d{3})+$)/g, ' ');
  const f = k ? dec + String(a % d).padStart(k, '0').padEnd(2, '0') : '';
  return (n < 0n ? '-' : '') + int + f;
}

// Ustawienie 'auto' | 'comma' | 'dot' -> znak; 'auto' według języka przeglądarki.
export function decimalSep(setting, lang = 'en') {
  if (setting === 'comma') return ',';
  if (setting === 'dot') return '.';
  return /^en\b/i.test(lang) ? '.' : ',';
}

// Lista z ustawień -> poprawne działania (najwyżej max) i niezrozumiałe wpisy.
export function readPresets(list, max = 6) {
  const ok = [], bad = [];
  for (const raw of list || []) {
    const label = String(raw).trim();
    if (!label) continue;
    const ops = parseExpr(label);
    if (ops) ok.length < max && ok.push({ label, ops });
    else bad.push(label);
  }
  return { ok, bad };
}
