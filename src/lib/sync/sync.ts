// GOAL.md M1 AC-005／AC-006：同步流程（與 provider 無關的純邏輯 + 套用到 store）
import { emailKey, phoneKey, type ImportResult } from "../contact-import";
import { newId } from "../domain";
import type { Contact, ContactPayload, ID, ISODate } from "../types";
import {
  SYNC_FIELDS,
  type ContactSyncProvider,
  type PushResult,
  type RemoteContact,
  type SyncConflict,
  type SyncFieldKey,
  type SyncFields,
} from "./types";

export function fieldsOf(payload: ContactPayload): SyncFields {
  const out = {} as SyncFields;
  for (const key of SYNC_FIELDS) out[key] = payload[key];
  return out;
}

/** 認定為同一人的鍵：Email（小寫）優先，其次電話（只取數字）；兩者皆無則無法比對 */
export function matchKeys(fields: SyncFields): string[] {
  const keys: string[] = [];
  const e = emailKey(fields.email);
  const p = phoneKey(fields.phone);
  if (e) keys.push(`email:${e}`);
  if (p) keys.push(`tel:${p}`);
  return keys;
}

export function diffFields(a: SyncFields, b: SyncFields): SyncFieldKey[] {
  return SYNC_FIELDS.filter((key) => (a[key] ?? "").trim() !== (b[key] ?? "").trim());
}

export interface MatchedPair {
  local: Contact;
  remote: RemoteContact;
  matchedBy: string;
}

export type LinkLookup = (remoteId: string) => ID | null;

/**
 * 把本機與遠端聯絡人配對；每筆遠端最多配到一筆本機。
 * 先用已同步過的對應（links），再用 Email／電話。
 */
export function pairContacts(
  local: Contact[],
  remote: RemoteContact[],
  links: LinkLookup = () => null,
): { pairs: MatchedPair[]; localOnly: Contact[]; remoteOnly: RemoteContact[] } {
  const active = local.filter((x) => x.status === "active");
  const byId = new Map(active.map((c) => [c.id, c]));
  const used = new Set<string>();
  const usedLocal = new Set<ID>();
  const pairs: MatchedPair[] = [];
  for (const r of remote) {
    const id = links(r.remoteId);
    const c = id ? byId.get(id) : undefined;
    if (!c || usedLocal.has(c.id)) continue;
    used.add(r.remoteId);
    usedLocal.add(c.id);
    pairs.push({ local: c, remote: r, matchedBy: `link:${r.remoteId}` });
  }
  const index = new Map<string, RemoteContact>();
  for (const r of remote) {
    if (used.has(r.remoteId)) continue;
    for (const key of matchKeys(r.fields)) if (!index.has(key)) index.set(key, r);
  }
  const localOnly: Contact[] = [];
  for (const c of active) {
    if (usedLocal.has(c.id)) continue;
    const key = matchKeys(fieldsOf(c.payload)).find((k) => index.has(k) && !used.has(index.get(k)!.remoteId));
    const r = key ? index.get(key) : undefined;
    if (!key || !r) {
      localOnly.push(c);
      continue;
    }
    used.add(r.remoteId);
    pairs.push({ local: c, remote: r, matchedBy: key });
  }
  return { pairs, localOnly, remoteOnly: remote.filter((r) => !used.has(r.remoteId)) };
}

function changedSince(updatedAt: ISODate, lastSyncedAt: ISODate | null): boolean {
  return lastSyncedAt === null || new Date(updatedAt).getTime() > new Date(lastSyncedAt).getTime();
}

/**
 * 衝突判定：同一聯絡人、內容不同、且兩邊都在上次同步之後修改過。
 * 以 updatedAt 較新者為準（相同時以本機為準），另一版本列入 discarded。
 * 沒有上次同步時間（第一次同步）時，內容不同即視為兩邊都改過。
 */
export function detectConflicts(
  local: Contact[],
  remote: RemoteContact[],
  lastSyncedAt: ISODate | null,
  links?: LinkLookup,
): SyncConflict[] {
  const conflicts: SyncConflict[] = [];
  for (const { local: c, remote: r, matchedBy } of pairContacts(local, remote, links).pairs) {
    const mine = fieldsOf(c.payload);
    const differingFields = diffFields(mine, r.fields);
    if (differingFields.length === 0) continue;
    if (!changedSince(c.updatedAt, lastSyncedAt) || !changedSince(r.updatedAt, lastSyncedAt)) continue;
    const winner = new Date(r.updatedAt).getTime() > new Date(c.updatedAt).getTime() ? "remote" : "local";
    conflicts.push({
      localId: c.id,
      remoteId: r.remoteId,
      matchedBy,
      winner,
      localUpdatedAt: c.updatedAt,
      remoteUpdatedAt: r.updatedAt,
      differingFields,
      local: mine,
      remote: r.fields,
      discarded: winner === "local" ? r.fields : mine,
    });
  }
  return conflicts;
}

export function remoteToContact(remote: RemoteContact): Contact {
  return {
    id: newId("sync"),
    ownerId: null,
    status: "active",
    version: 1,
    createdAt: remote.updatedAt,
    updatedAt: remote.updatedAt,
    payload: { ...remote.fields, tags: [], ocrConfidence: null, ocrLowConfidenceFields: [] },
  };
}

/** 同步需要的 store 操作（由 useStore.getState() 提供；獨立成介面方便測試） */
export interface SyncStore {
  contacts: Contact[];
  importContacts(contacts: Contact[]): ImportResult;
  updateContact(id: ID, payload: ContactPayload): { ok: boolean; error?: string };
}

export interface SyncOutcome {
  provider: { id: string; label: string; isMock: boolean };
  /** 遠端新聯絡人匯入本機的結果（遵守 plan.maxContacts） */
  pulled: ImportResult;
  /** 以遠端版本更新的本機聯絡人數 */
  updatedLocal: number;
  pushed: PushResult;
  /** 已依規則自動解決、但需要使用者確認的衝突（含被捨棄的版本） */
  conflicts: SyncConflict[];
}

/** listConflicts 等待期間本機資料一直變動時，最多重新讀取幾次 */
const MAX_SNAPSHOT_RETRIES = 5;

/**
 * 雙向同步一次：
 *   1. pull；配對本機與遠端（先用已同步過的對應，再用 Email／電話）；
 *   2. 兩邊都改過 → 記入衝突，較新者勝；只有遠端改過 → 更新本機；
 *   3. 遠端獨有 → 經 store.importContacts 匯入（去重、遵守免費層上限）；
 *   4. push：本機獨有者新增到遠端、本機較新者更新遠端。
 *
 * 等待 provider 期間使用者可能編輯或刪除聯絡人：衝突判定完成後若本機資料已變，
 * 以最新資料重新判定，確定「判定用的資料」與「要套用的資料」相同後，才同步地一次套用。
 */
export async function syncContacts(
  provider: ContactSyncProvider,
  getStore: () => SyncStore,
  options: { now?: () => ISODate } = {},
): Promise<SyncOutcome> {
  const lastSyncedAt = provider.lastSyncedAt;
  const links: LinkLookup = (remoteId) => provider.localIdFor(remoteId);
  const remote = await provider.pull();

  let before = getStore().contacts;
  let conflicts: SyncConflict[] = [];
  for (let attempt = 0; ; attempt++) {
    conflicts = await provider.listConflicts(before);
    const current = getStore().contacts;
    if (current === before) break;
    if (attempt + 1 >= MAX_SNAPSHOT_RETRIES) throw new Error("同步期間本機資料持續變動，請稍後再同步");
    before = current;
  }
  const remoteWins = new Set(conflicts.filter((c) => c.winner === "remote").map((c) => c.localId));
  const localWins = new Set(conflicts.filter((c) => c.winner === "local").map((c) => c.localId));

  // 以下到 push 之前沒有 await：套用的就是剛才判定用的那份資料
  const { pairs, remoteOnly } = pairContacts(before, remote, links);
  let updatedLocal = 0;
  for (const { local, remote: r } of pairs) {
    provider.link(r.remoteId, local.id);
    if (diffFields(fieldsOf(local.payload), r.fields).length === 0) continue;
    const remoteChanged = changedSince(r.updatedAt, lastSyncedAt);
    const localChanged = changedSince(local.updatedAt, lastSyncedAt);
    const takeRemote = remoteWins.has(local.id) || (!localWins.has(local.id) && remoteChanged && !localChanged);
    if (!takeRemote) continue;
    const result = getStore().updateContact(local.id, { ...local.payload, ...r.fields });
    if (result.ok) updatedLocal += 1;
  }

  const incoming = remoteOnly.map((r) => ({ remoteId: r.remoteId, contact: remoteToContact(r) }));
  const pulled = getStore().importContacts(incoming.map((x) => x.contact));
  const added = new Set(getStore().contacts.map((c) => c.id));
  for (const { remoteId, contact } of incoming) if (added.has(contact.id)) provider.link(remoteId, contact.id);

  // 同步時間取在 push 之前：push 等待期間的本機編輯 updatedAt 會晚於它，下次同步仍會推送
  const syncedAt = (options.now ?? (() => new Date().toISOString()))();
  const pushed = await provider.push(getStore().contacts);
  provider.markSynced(syncedAt);

  return {
    provider: { id: provider.id, label: provider.label, isMock: provider.isMock },
    pulled,
    updatedLocal,
    pushed,
    conflicts,
  };
}
