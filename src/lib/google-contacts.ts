// GOAL.md M1 AC-004：Google 聯絡人 — 檔案互通（不連線 Google、不需要任何憑證）
//
//   - exportGoogleCSV：產生 Google 聯絡人「匯入」可讀的 CSV（Google CSV 格式）
//   - parseGoogleCSV ：讀取 Google 聯絡人匯出的 Google CSV（新版與舊版標頭都接受）
//   - parseVCards    ：讀取 vCard 3.0（Google 聯絡人與本 app 都能匯出）
//   - parseContactsFile：依內容自動判斷三種格式（含本 app 自己的 CSV）
//
// 欄位對照表見 PRD/SPEC.md §5.2。匯出欄位依 Google 聯絡人官方說明
// 「Import your contacts into Google Contacts」（support.google.com/contacts/answer/15147365，
// 2026-11-22 查閱）的匯入範本欄位；尚未用測試帳號＋假資料實際匯入驗證（狀態記錄在 STATUS.md）。
// 匯入時同時接受官方範本、Google 匯出檔常見的變體（E-mail、Address Formatted）與舊版標頭。
//
// 去重與免費層上限不在這裡處理，統一由 store.importContacts（contact-import.ts）負責。

import type { Contact, ContactPayload } from "./types";
import { newId } from "./domain";
import type { ImportMatchValues } from "./contact-import";

/** Google CSV 多值欄位（標籤、多個 Email）的分隔符號 */
const MULTI = " ::: ";

/** Google 聯絡人匯入範本的欄位（官方說明列出的欄名；本 app 用到的子集，依官方順序） */
export const GOOGLE_CSV_HEADERS = [
  "First Name",
  "Middle Name",
  "Last Name",
  "Name Prefix",
  "Name Suffix",
  "Nickname",
  "File as",
  "Email 1 - Label",
  "Email 1 - Value",
  "Phone 1 - Label",
  "Phone 1 - Value",
  "Address 1 - Label",
  "Address 1 - Country",
  "Address 1 - Street",
  "Address 1 - Extended Address",
  "Address 1 - City",
  "Address 1 - Region",
  "Address 1 - Postal Code",
  "Address 1 - PO Box",
  "Organization Name",
  "Organization Title",
  "Organization Department",
  "Birthday",
  "Website 1 - Label",
  "Website 1 - Value",
  "Notes",
  "Labels",
] as const;

type GoogleHeader = (typeof GOOGLE_CSV_HEADERS)[number];

/** 本 app 欄位 → Google CSV 欄位（匯出用；地址是單一字串，整段放在 Street） */
export const GOOGLE_CSV_FIELD_MAP: Record<Exclude<keyof ContactPayload, "ocrConfidence" | "ocrLowConfidenceFields">, GoogleHeader> = {
  name: "First Name",
  company: "Organization Name",
  title: "Organization Title",
  phone: "Phone 1 - Value",
  email: "Email 1 - Value",
  address: "Address 1 - Street",
  website: "Website 1 - Value",
  notes: "Notes",
  tags: "Labels",
};

/** 匯入時同一欄位可接受的其他標頭：Google 匯出檔的寫法與舊版（2024 年以前）標頭 */
const LEGACY_ALIASES: Record<string, string[]> = {
  "Organization Name": ["Organization 1 - Name"],
  "Organization Title": ["Organization 1 - Title"],
  Labels: ["Group Membership"],
  "First Name": ["Given Name"],
  "Middle Name": ["Additional Name"],
  "Last Name": ["Family Name"],
  "File as": ["File As"],
};

/** 編號欄位（Email 1 - Value、E-mail 2 - Value、Phone 3 - Value…）：類別 → 標頭的正規式 */
const NUMBERED = {
  email: /^(?:E-?mail) (\d+) - Value$/i,
  phone: /^Phone (\d+) - Value$/i,
  website: /^Website (\d+) - Value$/i,
} as const;

/** 結構化地址欄位，依台灣常見閱讀順序組合 */
const ADDRESS_PARTS = ["Postal Code", "Country", "Region", "City", "Street", "Extended Address", "PO Box"] as const;

/** 只有 Google CSV 才會出現的標頭（用來與本 app 的小寫標頭 CSV 區分） */
const GOOGLE_MARKERS = /^(?:First Name|Last Name|Given Name|Family Name|File as|Organization Name|Organization 1 - Name|Labels|Group Membership|(?:E-?mail|Phone|Address|Website) \d+ - .+)$/i;

/** 匯入檔中每筆聯絡人「所有」的 Email 與電話（含第二個以後的值），只用來去重，不寫入聯絡人 */
type MatchValues = ImportMatchValues;

const HAS_CJK = /[㐀-鿿豈-﫿]/;

// ── CSV 基本讀寫（RFC 4180：引號、跳脫、欄位內換行）──────────────────────────

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function parseCsvRows(input: string): string[][] {
  const text = input.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

// ── 匯出 ────────────────────────────────────────────────────────────────

/** Google 聯絡人可匯入的 CSV。只輸出 active 聯絡人；不含 OCR 中繼資料與回訪紀錄。 */
export function exportGoogleCSV(contacts: Contact[]): string {
  const rows = contacts
    .filter((c) => c.status === "active")
    .map((c) => {
      const p = c.payload;
      const row: Partial<Record<GoogleHeader, string>> = {
        "First Name": p.name ?? "",
        "Organization Name": p.company ?? "",
        "Organization Title": p.title ?? "",
        Notes: p.notes ?? "",
        // 「* myContacts」是 Google 的系統標籤，匯入後才會出現在「聯絡人」清單
        Labels: [...p.tags, "* myContacts"].join(MULTI),
        "Email 1 - Label": p.email ? "Work" : "",
        "Email 1 - Value": p.email ?? "",
        "Phone 1 - Label": p.phone ? (/^(?:\+?886)?0?9/.test(p.phone.replace(/\D/g, "")) ? "Mobile" : "Work") : "",
        "Phone 1 - Value": p.phone ?? "",
        "Address 1 - Label": p.address ? "Work" : "",
        "Address 1 - Street": p.address ?? "",
        "Website 1 - Label": p.website ? "Work" : "",
        "Website 1 - Value": p.website ?? "",
      };
      return GOOGLE_CSV_HEADERS.map((h) => csvCell(row[h] ?? "")).join(",");
    });
  return `${[GOOGLE_CSV_HEADERS.join(","), ...rows].join("\r\n")}\r\n`;
}

// ── 匯入 ────────────────────────────────────────────────────────────────

function blankToNull(value: string | undefined): string | null {
  const v = (value ?? "").trim();
  return v === "" ? null : v;
}

function splitMulti(value: string | undefined): string[] {
  return (value ?? "")
    .split(":::")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

function newContact(payload: ContactPayload, prefix: string): Contact {
  const now = new Date().toISOString();
  return { id: newId(prefix), ownerId: null, status: "active", version: 1, createdAt: now, updatedAt: now, payload };
}

/** 姓名：中文為「姓＋名」不加空白；其他語言為「First Middle Last」 */
function joinName(first: string, middle: string, last: string): string | null {
  const parts = [first, middle, last].map((s) => s.trim());
  if (parts.every((s) => s === "")) return null;
  if (parts.some((s) => HAS_CJK.test(s)) && parts[2]) return `${parts[2]}${parts[0]}${parts[1]}`;
  return parts.filter(Boolean).join(" ");
}

export function isGoogleCSV(input: string): boolean {
  const header = parseCsvRows(input.split(/\r?\n/, 1)[0] ?? "")[0] ?? [];
  return header.some((h) => GOOGLE_MARKERS.test(h.trim()));
}

/** 讀取 Google CSV（官方匯入範本或 Google 匯出檔）；沒有姓名也沒有公司的列會略過並計入 skipped */
export function parseGoogleCSV(input: string): { contacts: Contact[]; skipped: number; matchValues: Map<string, MatchValues> } {
  const rows = parseCsvRows(input);
  const header = (rows[0] ?? []).map((h) => h.trim());
  const index = new Map(header.map((h, i) => [h.toLowerCase(), i]));
  const numbered = (pattern: RegExp): number[] =>
    header
      .map((h, i) => ({ m: pattern.exec(h), i }))
      .filter((x): x is { m: RegExpExecArray; i: number } => x.m !== null)
      .sort((a, b) => Number(a.m[1]) - Number(b.m[1]) || a.i - b.i)
      .map((x) => x.i);
  const columns = { email: numbered(NUMBERED.email), phone: numbered(NUMBERED.phone), website: numbered(NUMBERED.website) };
  const addressFormatted = numbered(/^Address (\d+) - Formatted$/i);
  const addressParts = ADDRESS_PARTS.map((part) => index.get(`address 1 - ${part.toLowerCase()}`));

  const contacts: Contact[] = [];
  const matchValues = new Map<string, MatchValues>();
  let skipped = 0;
  for (const row of rows.slice(1)) {
    const cell = (i: number | undefined): string => (i === undefined ? "" : (row[i] ?? "").trim());
    const get = (name: string): string => {
      for (const key of [name, ...(LEGACY_ALIASES[name] ?? [])]) {
        const v = cell(index.get(key.toLowerCase()));
        if (v !== "") return v;
      }
      return "";
    };
    const all = (cols: number[]): string[] => cols.flatMap((i) => splitMulti(cell(i)));

    // 舊版有完整的 "Name" 欄；新版只有 First／Middle／Last
    const name = blankToNull(get("Name")) ?? joinName(get("First Name"), get("Middle Name"), get("Last Name")) ?? blankToNull(get("File as"));
    const company = blankToNull(get("Organization Name"));
    if (!name && !company) {
      skipped += 1;
      continue;
    }
    const emails = all(columns.email);
    const phones = all(columns.phone);
    const formatted = all(addressFormatted)[0];
    const composed = addressParts.map((i) => cell(i)).filter(Boolean).join(" ");
    const tags = splitMulti(get("Labels")).filter((t) => !t.startsWith("*"));
    const contact = newContact(
      {
        name,
        company,
        title: blankToNull(get("Organization Title")),
        phone: phones[0] ?? null,
        email: emails[0] ?? null,
        address: blankToNull(formatted ?? composed),
        website: all(columns.website)[0] ?? null,
        notes: blankToNull(get("Notes")),
        tags,
        ocrConfidence: null,
        ocrLowConfidenceFields: [],
      },
      "gcsv",
    );
    contacts.push(contact);
    matchValues.set(contact.id, { emails, phones });
  }
  return { contacts, skipped, matchValues };
}

// ── vCard 3.0 ────────────────────────────────────────────────────────────

function vUnescape(value: string): string {
  return value.replace(/\\([nN,;:\\])/g, (_, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
}

/** 以未跳脫的分號切開（N、ORG、ADR 的結構化值） */
function vSplit(value: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      cur += ch + value[i + 1];
      i += 1;
    } else if (ch === sep) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => vUnescape(s).trim());
}

interface VProp {
  name: string;
  params: string;
  value: string;
}

/** 讀取 vCard 3.0（可含多張）；沒有姓名也沒有公司的卡片略過並計入 skipped */
export function parseVCards(input: string): { contacts: Contact[]; skipped: number; matchValues: Map<string, MatchValues> } {
  // 行折疊：CRLF 後接空白或 tab 表示接續上一行
  const lines = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const contacts: Contact[] = [];
  const matchValues = new Map<string, MatchValues>();
  let skipped = 0;
  let props: VProp[] | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^BEGIN:VCARD$/i.test(line)) {
      props = [];
      continue;
    }
    if (/^END:VCARD$/i.test(line)) {
      if (props) {
        const payload = vcardToPayload(props);
        if (payload) {
          const contact = newContact(payload, "vcf");
          contacts.push(contact);
          const values = (name: string) =>
            props!.filter((p) => p.name === name).map((p) => vUnescape(p.value).trim()).filter(Boolean);
          matchValues.set(contact.id, { emails: values("EMAIL"), phones: values("TEL") });
        } else skipped += 1;
      }
      props = null;
      continue;
    }
    if (!props) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    const [rawName = "", ...params] = head.split(";");
    // Google 會輸出群組前綴（item1.EMAIL）
    const name = rawName.replace(/^[^.]+\./, "").toUpperCase();
    props.push({ name, params: params.join(";").toUpperCase(), value: line.slice(colon + 1) });
  }
  return { contacts, skipped, matchValues };
}

function vcardToPayload(props: VProp[]): ContactPayload | null {
  const all = (name: string) => props.filter((p) => p.name === name && p.value.trim() !== "");
  const one = (name: string) => all(name)[0];
  const preferred = (name: string, type: RegExp) => all(name).find((p) => type.test(p.params)) ?? one(name);

  let name = blankToNull(vUnescape(one("FN")?.value ?? ""));
  if (!name) {
    const n = one("N");
    if (n) {
      const [family = "", given = "", additional = ""] = vSplit(n.value, ";");
      name = joinName(given, additional, family);
    }
  }
  const org = one("ORG");
  const company = org ? blankToNull(vSplit(org.value, ";")[0] ?? "") : null;
  if (!name && !company) return null;

  const adr = one("ADR");
  const address = adr ? blankToNull(vSplit(adr.value, ";").filter(Boolean).join(" ")) : null;
  const tags = all("CATEGORIES")
    .flatMap((p) => vSplit(p.value, ","))
    .filter((t) => t !== "" && t !== "myContacts");

  return {
    name,
    company,
    title: blankToNull(vUnescape(one("TITLE")?.value ?? "")),
    phone: blankToNull(vUnescape(preferred("TEL", /CELL|MOBILE/)?.value ?? "")),
    email: blankToNull(vUnescape(preferred("EMAIL", /PREF/)?.value ?? "")),
    address,
    website: blankToNull(vUnescape(one("URL")?.value ?? "")),
    notes: blankToNull(vUnescape(one("NOTE")?.value ?? "")),
    tags,
    ocrConfidence: null,
    ocrLowConfidenceFields: [],
  };
}

// ── 自動判斷格式 ─────────────────────────────────────────────────────────

export type ContactsFileFormat = "vcard" | "google-csv" | "app-csv";

export interface ParsedContactsFile {
  format: ContactsFileFormat;
  contacts: Contact[];
  /** 檔案中無法成為聯絡人的筆數（沒有姓名也沒有公司） */
  skipped: number;
  /** 每筆聯絡人在檔案中的所有 Email／電話（去重用；本 app CSV 只有單一值） */
  matchValues: Map<string, MatchValues>;
}

/**
 * 讀取本 app 匯出的 CSV（export.ts 的 exportCSV；開頭有 `# schema-version` 等 meta 行）。
 * 與 export.ts 的 parseCSV 不同處：依 RFC 4180 解析，備註欄位內的換行與逗號能正確讀回，
 * 且沒有姓名也沒有公司的列（例如結尾空行）不會變成空白聯絡人。
 */
export function parseAppCSV(input: string): { contacts: Contact[]; skipped: number } {
  const lines = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  let start = 0;
  while (start < lines.length && (lines[start] ?? "").startsWith("#")) start += 1;
  const rows = parseCsvRows(lines.slice(start).join("\n"));
  const header = (rows[0] ?? []).map((h) => h.trim());
  const contacts: Contact[] = [];
  let skipped = 0;
  for (const row of rows.slice(1)) {
    const get = (name: string) => blankToNull(row[header.indexOf(name)]);
    const name = get("name");
    const company = get("company");
    if (!name && !company) {
      skipped += 1;
      continue;
    }
    contacts.push(
      newContact(
        {
          name,
          company,
          title: get("title"),
          phone: get("phone"),
          email: get("email"),
          address: get("address"),
          website: get("website"),
          notes: get("notes"),
          tags: (get("tags") ?? "").split("|").map((t) => t.trim()).filter(Boolean),
          ocrConfidence: null,
          ocrLowConfidenceFields: [],
        },
        "csv",
      ),
    );
  }
  return { contacts, skipped };
}

/** 設定頁的「匯入」用：vCard、Google CSV、本 app 的 CSV 都走這裡 */
export function parseContactsFile(text: string): ParsedContactsFile {
  // 只看第一個非空白行：CSV 的備註欄位裡出現 BEGIN:VCARD 不會讓整份檔案被當成 vCard
  const firstLine = text.replace(/^\uFEFF/, "").trimStart().split(/\r?\n/, 1)[0] ?? "";
  if (/^BEGIN:VCARD\s*$/i.test(firstLine)) return { format: "vcard", ...parseVCards(text) };
  if (isGoogleCSV(text)) return { format: "google-csv", ...parseGoogleCSV(text) };
  return { format: "app-csv", ...parseAppCSV(text), matchValues: new Map() };
}
