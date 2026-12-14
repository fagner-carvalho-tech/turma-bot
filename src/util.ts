/** Minúsculas, sem acento, sem emojis/pontuação estranha. */
export const norm = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@!$,.\/#\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Para casar frases curtas ("vou!", "tô dentro.") ignorando pontuação. */
export const plain = (s: string): string => norm(s).replace(/[!.,@$\/#]/g, '').replace(/\s+/g, ' ').trim();

/** "25", "25,50", "R$ 1.250,00" -> centavos. */
export function parseMoney(s: string): number | null {
  let t = s.replace(/r\$/i, '').replace(/\s/g, '');
  if (!/^\d[\d.,]*$/.test(t)) return null;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, ''); // "1.250" = mil duzentos e cinquenta
  const v = parseFloat(t);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null;
}

export const fmtMoney = (cents: number): string =>
  (cents < 0 ? '−' : '') + 'R$ ' + (Math.abs(cents) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');

export const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? name;

export const onlyDigits = (s: string): string => s.replace(/\D/g, '');

// ───────── datas ─────────
export const DEFAULT_TZ = 'America/Sao_Paulo';

/** 'AAAA-MM-DD' no fuso do bot. */
export function isoDate(d = new Date(), tz = DEFAULT_TZ): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** 'AAAA-MM' no fuso do bot. */
export const currentMonth = (d = new Date(), tz = DEFAULT_TZ): string => isoDate(d, tz).slice(0, 7);

const validDay = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const pad = (n: number) => String(n).padStart(2, '0');
const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

export const DATE_TOKEN = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/;

/** "12/03", "12/03/26", "12/03/2026" -> 'AAAA-MM-DD'. Sem ano = ano de `today`. */
export function parseDateBR(s: string, today: string): string | null {
  const m = s.trim().match(DATE_TOKEN);
  if (!m) return null;
  const y = m[3] ? fullYear(m[3]) : Number(today.slice(0, 4));
  const mo = Number(m[2]);
  const d = Number(m[1]);
  return validDay(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
}

export const MONTH_TOKEN = /^(\d{1,2})\/(\d{4}|\d{2})$/;

/** "03/2026", "3/26" -> 'AAAA-MM'. */
export function parseMonthBR(s: string): string | null {
  const m = s.trim().match(MONTH_TOKEN);
  if (!m) return null;
  const mo = Number(m[1]);
  return mo >= 1 && mo <= 12 ? `${fullYear(m[2]!)}-${pad(mo)}` : null;
}

/** '2026-03-12' -> '12/03/2026' */
export const fmtDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
/** '2026-03-12' -> '12/03' */
export const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
/** '2026-03' -> '03/2026' */
export const fmtMonth = (ym: string) => `${ym.slice(5, 7)}/${ym.slice(0, 4)}`;

/** Diferença em dias entre duas datas 'AAAA-MM-DD' (b - a). */
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** Soma dias a 'AAAA-MM-DD'. */
export function addDays(iso: string, n: number): string {
  const d = new Date(Date.parse(iso) + n * 86_400_000);
  return d.toISOString().slice(0, 10);
}

const WEEKDAYS: Record<string, number> = { dom: 0, seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6 };

/** Se o texto cita um dia da semana ("Quinta 20h"), devolve a próxima data desse dia (hoje inclusive). */
export function nextWeekdayIn(text: string, today: string): string | null {
  for (const w of plain(text).split(' ')) {
    const k = w.slice(0, 3);
    if (w.length >= 3 && k in WEEKDAYS && (w === k || /^(domingo|segunda|terca|quarta|quinta|sexta|sabado)/.test(w))) {
      const cur = new Date(Date.parse(today)).getUTCDay();
      return addDays(today, (WEEKDAYS[k]! - cur + 7) % 7);
    }
  }
  return null;
}
