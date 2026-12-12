import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { norm, onlyDigits, parseMoney } from './util.ts';

/**
 * Leitura de comprovante de Pix, sem custo: PDF tem o texto dentro (unpdf);
 * imagem passa por OCR local (Tesseract, roda no próprio servidor).
 */
export interface Receipt {
  /** O texto parece mesmo um comprovante de Pix (e não uma foto qualquer do grupo). */
  looksLikeReceipt: boolean;
  amountCents: number | null;
  /** Data do Pix, 'AAAA-MM-DD'. */
  date: string | null;
  /** ID da transação (E2E), quando legível. */
  e2e: string | null;
  /** O texto cita a chave ou o nome de quem recebe (null = nada configurado para conferir). */
  toMatches: boolean | null;
}

const MONTHS: Record<string, number> = { jan: 1, fev: 2, mar: 3, abr: 4, mai: 5, jun: 6, jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12 };
const pad = (n: number) => String(n).padStart(2, '0');

export function parseReceipt(text: string, opts: { pixKey?: string; pixName?: string } = {}): Receipt {
  const t = text.replace(/\r/g, '');
  const n = norm(t);
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);

  // Valor: de preferência na linha que fala "valor"; senão o maior R$ do texto (ignorando tarifa).
  const moneyIn = (s: string) => [...s.matchAll(/R\s?\$\s*(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})/gi)].map((m) => parseMoney(m[1]!)).filter((v): v is number => !!v);
  let amountCents: number | null = null;
  for (let i = 0; i < lines.length && amountCents === null; i++) {
    const l = norm(lines[i]!);
    if (/\bvalor\b/.test(l) && !/tarifa|taxa/.test(l)) {
      const v = moneyIn(lines[i]!)[0] ?? moneyIn(lines[i + 1] ?? '')[0];
      if (v) amountCents = v;
    }
  }
  if (amountCents === null) {
    const all = lines.filter((l) => !/tarifa|taxa/i.test(l)).flatMap(moneyIn);
    if (all.length) amountCents = Math.max(...all);
  }

  // Data: 11/12/2026 ou "11 dez 2026" / "11 de dezembro de 2026".
  let date: string | null = null;
  const d1 = t.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
  const d2 = n.match(/\b(\d{1,2})\s*(?:de\s+)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-z]*\.?\s*(?:de\s+)?(\d{4})\b/);
  const pick = [d1 && { i: d1.index!, y: +d1[3]!, m: +d1[2]!, d: +d1[1]! }, d2 && { i: n.indexOf(d2[0]) , y: +d2[3]!, m: MONTHS[d2[2]!]!, d: +d2[1]! }]
    .filter((x): x is { i: number; y: number; m: number; d: number } => !!x && x.m >= 1 && x.m <= 12 && x.d >= 1 && x.d <= 31)
    .sort((a, b) => a.i - b.i)[0];
  if (pick) date = `${pick.y}-${pad(pick.m)}-${pad(pick.d)}`;

  // E2E: "E" + ISPB (8 dígitos) + data/hora (12 dígitos) + 11 caracteres. O OCR às vezes quebra com espaço.
  const e2e = t.replace(/\s+/g, '').match(/[Ee](\d{20}[0-9A-Za-z]{11})/)?.[0]?.toUpperCase() ?? null;

  // Destinatário: chave (e-mail, telefone, chave aleatória) ou nome do titular.
  let toMatches: boolean | null = null;
  if (opts.pixKey || opts.pixName) {
    const compact = n.replace(/\s+/g, '');
    const key = (opts.pixKey ?? '').trim().toLowerCase();
    const keyHit = !!key && (key.includes('@') || /[a-f]/.test(key)
      ? compact.includes(key.replace(/\s+/g, ''))
      : onlyDigits(key).length >= 8 && onlyDigits(t).includes(onlyDigits(key).slice(-8)));
    const words = norm(opts.pixName ?? '').split(' ').filter((w) => w.length > 2);
    const nameHit = words.length > 0 && [words[0]!, words[words.length - 1]!].every((w) => n.includes(w));
    toMatches = keyHit || nameHit;
  }

  const looksLikeReceipt = amountCents !== null && /\bpix\b/.test(n) &&
    /comprovante|transferencia|pagamento|enviado|recebedor|destino|favorecido|para\b/.test(n);

  return { looksLikeReceipt, amountCents, date, e2e, toMatches };
}

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// ───────── extração de texto ─────────
const require = createRequire(import.meta.url);

let workerP: Promise<import('tesseract.js').Worker> | null = null;
function ocrWorker() {
  workerP ??= (async () => {
    const { createWorker } = await import('tesseract.js');
    // Dicionário de português já vem no pacote (nada é baixado da internet em produção).
    const langPath = join(dirname(require.resolve('@tesseract.js-data/por/package.json')), '4.0.0_best_int');
    return createWorker('por', 1, { langPath, gzip: true, cacheMethod: 'none' });
  })();
  return workerP;
}

/** Desliga o OCR (testes e encerramento do servidor). */
export async function stopOcr() {
  if (!workerP) return;
  const w = await workerP;
  workerP = null;
  await w.terminate();
}

/** Texto do comprovante. PDF: texto embutido. Imagem: OCR. */
export async function readReceiptText(bytes: Uint8Array, mimetype: string): Promise<string> {
  if (/pdf/i.test(mimetype)) {
    const { extractText } = await import('unpdf');
    const { text } = await extractText(new Uint8Array(bytes), { mergePages: true });
    return text;
  }
  const w = await ocrWorker();
  const { data } = await w.recognize(Buffer.from(bytes));
  return data.text;
}
