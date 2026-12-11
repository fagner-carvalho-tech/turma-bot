/** Minúsculas, sem acento, sem emojis/pontuação estranha. */
export const norm = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@!$,.\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Para casar frases curtas ("vou!", "tô dentro.") ignorando pontuação. */
export const plain = (s: string): string => norm(s).replace(/[!.,@$]/g, '').replace(/\s+/g, ' ').trim();

/** "25", "25,50", "R$ 1.250,00" -> centavos. */
export function parseMoney(s: string): number | null {
  let t = s.replace(/r\$/i, '').replace(/\s/g, '');
  if (!/^[\d.,]+$/.test(t)) return null;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const v = parseFloat(t);
  return Number.isFinite(v) ? Math.round(v * 100) : null;
}

export const fmtMoney = (cents: number): string =>
  'R$ ' + (cents / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');

export const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? name;

export const currentMonth = (d = new Date()): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

export const onlyDigits = (s: string): string => s.replace(/\D/g, '');
