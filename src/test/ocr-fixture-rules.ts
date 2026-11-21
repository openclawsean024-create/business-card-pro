// GOAL.md M1 AC-003：OCR 合成測試集的結構與假資料規則
// `npm test`（ocr-accuracy.test.ts）與獨立評估指令（scripts/eval/*.eval.ts）共用，
// 確保 `npm run eval:ocr` 不能用一筆或不合規的資料通過。
// 回傳問題清單（空陣列＝通過），不依賴測試框架。
import type { OcrTruth } from "../lib/ocr/evaluate";
import { digitsOnly } from "../lib/ocr/normalize";

export interface TextFixtureCase {
  id: string;
  category: string;
  rawText: string;
  truth: OcrTruth;
}

export interface ImageFixtureCase {
  id: string;
  image: string;
  printed?: string[];
  truth: OcrTruth;
}

export const TEXT_CATEGORIES = ["zh-horizontal", "zh-vertical", "mixed", "english", "noisy"] as const;
export const MIN_TEXT_CASES = 60;
export const MIN_PER_CATEGORY = 10;
export const MIN_IMAGE_CASES = 30;

/** 0900-000-001～099、02-0000-0001～0099（可帶分機） */
const FAKE_PHONE = /^(?:0900000(?!000)0\d{2}|02000000(?!00)\d{2})\d{0,5}$/;

function toHalfWidth(s: string): string {
  return s.replace(/[！-～]/g, (ch) => String.fromCodePoint((ch.codePointAt(0) ?? 0) - 0xfee0)).replace(/　/g, " ");
}

export function truthProblems(truth: OcrTruth, id: string): string[] {
  const out: string[] = [];
  if (!/^(測試|Test) /.test(truth.name ?? "")) out.push(`${id} 姓名不是「測試／Test」開頭`);
  if (!/範例|Example/.test(truth.company ?? "")) out.push(`${id} 公司不含「範例／Example」`);
  if (!/^[^@\s]+@example\.com$/.test(truth.email ?? "")) out.push(`${id} Email 不是 @example.com`);
  if (!FAKE_PHONE.test(digitsOnly(truth.phone ?? ""))) out.push(`${id} 電話不在保留號段`);
  return out;
}

/** 印在名片上的文字（原始 OCR 文字或影像的 printed）：Email 網域與所有電話都必須是假資料 */
export function printedTextProblems(text: string, id: string): string[] {
  const out: string[] = [];
  const half = toHalfWidth(text);
  // Email 可能被斷行或插入空白：去掉空白後，每個 @ 後面必須正好是 example.com
  const compact = half.replace(/\s+/g, "");
  for (const m of compact.matchAll(/@/g)) {
    const rest = compact.slice((m.index ?? 0) + 1);
    if (!rest.startsWith("example.com") || /^[.-]/.test(rest.slice("example.com".length))) {
      out.push(`${id} Email 網域不是 example.com：${rest.slice(0, 24)}`);
    }
  }
  // 網域不得在 .com 後面直接接其他字元（例：example.com.invalid）
  for (const m of half.matchAll(/\.com[A-Za-z0-9.-]+/g)) out.push(`${id} 網域在 .com 之後還有字元：${m[0]}`);
  // 每一個像電話的數字串（同一行內）都必須在保留號段；統編等全 0 的號碼除外
  for (const m of half.matchAll(/\+?\(?\d[\d \t\-()]{6,}\d(?:[ \t]*(?:#|ext\.?|轉)[ \t]*\d+)?/g)) {
    const digits = m[0].replace(/\D/g, "");
    if (!FAKE_PHONE.test(digits) && !/^0+$/.test(digits)) out.push(`${id} 號碼不在保留號段：${m[0]}`);
  }
  return out;
}

export function textCaseProblems(cases: TextFixtureCase[]): string[] {
  const out: string[] = [];
  if (cases.length < MIN_TEXT_CASES) out.push(`文字層只有 ${cases.length} 筆，需 ≥${MIN_TEXT_CASES}`);
  for (const category of TEXT_CATEGORIES) {
    const n = cases.filter((c) => c.category === category).length;
    if (n < MIN_PER_CATEGORY) out.push(`類別 ${category} 只有 ${n} 筆，需 ≥${MIN_PER_CATEGORY}`);
  }
  const ids = new Set(cases.map((c) => c.id));
  if (ids.size !== cases.length) out.push("文字層有重複的 id");
  for (const c of cases) out.push(...truthProblems(c.truth, c.id), ...printedTextProblems(c.rawText, c.id));
  return out;
}

export function imageCaseProblems(cases: ImageFixtureCase[], filesInDir: string[]): string[] {
  const out: string[] = [];
  if (cases.length < MIN_IMAGE_CASES) out.push(`影像層只有 ${cases.length} 張，需 ≥${MIN_IMAGE_CASES}`);
  const files = new Set(filesInDir);
  const images = new Set(cases.map((c) => c.image));
  if (images.size !== cases.length) out.push(`影像層有 ${cases.length - images.size} 筆指向重複的 PNG`);
  for (const c of cases) {
    if (!files.has(c.image)) out.push(`${c.id} 找不到影像 ${c.image}`);
    out.push(...truthProblems(c.truth, c.id));
    if (!c.printed || c.printed.length === 0) out.push(`${c.id} 缺少 printed（印在名片上的文字）`);
    else out.push(...printedTextProblems(c.printed.join("\n"), c.id));
  }
  return out;
}
