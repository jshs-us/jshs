// 과학구리 DM 기록 보관
//
// {type:'run'}      데이터베이스가 한 시간마다 부릅니다(x-push-secret). 오래된 DM을 압축·암호화해 구글 시트로 옮깁니다.
// {peer, before}    로그인한 회원이 '디엠 기록 보기'를 누르면 구글 시트에서 자기 대화의 예전 기록을 읽어 줍니다.
//
// 순서: 시트에 저장 → 시트에서 다시 읽은 내용의 지문이 같은지 확인 → 그다음에만 DB에서 지웁니다.
//
// 배포: supabase functions deploy dm-archive --no-verify-jwt
import { createClient } from "npm:@supabase/supabase-js@2";
import { secretKey } from "../_shared/keys.ts";

const SCRIPT_URL = Deno.env.get("APPS_SCRIPT_URL") ||
  "https://script.google.com/macros/s/AKfycbzW-xU_o08DAb9ygIlwUjjCWttoQlHbrdmOSjv1chavfcinSrbhxXjotSonOF6T5QoVeQ/exec";
const RUN_MS = 90000;  // 함수는 150초까지만 실행되므로 그 전에 멈추고 다음 시간에 이어서 합니다.
const BATCH = 10;      // 한 번에 옮기는 대화 수

type Bytes = Uint8Array<ArrayBuffer>;
type Quote = { i: string; s: "a" | "b"; c?: string; n?: string };
type Stored = {
  i: string; s: "a" | "b"; t: string; c?: string; u?: string; n?: string;
  r?: Quote; e?: Partial<Record<"a" | "b", string>>;
};
type Batch = { conversation: string; key: string; messages: Stored[] };

const encoder = new TextEncoder();
const secret = Deno.env.get("DM_BRIDGE_SECRET") || "";
const admin = createClient(Deno.env.get("SUPABASE_URL") || "", secretKey(), {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function rpc(name: string, params: Record<string, unknown>) {
  const { data, error } = await admin.rpc(name, params);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

async function callScript(payload: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  if (secret.length < 32) throw new Error("DM_BRIDGE_SECRET(32자 이상)이 없습니다.");
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`archive.${timestamp}.${body}`)));
  const response = await fetch(`${SCRIPT_URL}?bridge=archive&ts=${timestamp}&sig=${signature}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body,
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  let result: { success?: boolean; message?: string; rows?: Record<string, unknown>[] } = {};
  try { result = JSON.parse(text); } catch { /* 아래에서 처리 */ }
  if (!result.success || !Array.isArray(result.rows)) {
    throw new Error(`Apps Script: ${result.message || `HTTP ${response.status} ${text.slice(0, 120)}`}`);
  }
  return result.rows;
}

// ── 압축과 암호화 ──

async function transform(bytes: Bytes, stream: CompressionStream | DecompressionStream): Promise<Bytes> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

function aesKey(key: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const bytes = new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16)));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

// 대화와 묶음의 번호를 함께 묶어, 시트에서 줄을 바꿔치기하면 열리지 않게 합니다.
const label = (conversation: string, id: string) => encoder.encode(`${conversation}/${id}`);

function toBase64(bytes: Bytes): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
}

async function seal(batch: Batch, id: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await transform(encoder.encode(JSON.stringify(batch.messages)), new CompressionStream("gzip"));
  const data = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: label(batch.conversation, id) },
    await aesKey(batch.key, "encrypt"),
    packed,
  ));
  const joined = new Uint8Array(iv.length + data.length);
  joined.set(iv);
  joined.set(data, iv.length);
  return toBase64(joined);
}

async function unseal(data: string, key: string, conversation: string, id: string): Promise<Stored[]> {
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  const packed = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: label(conversation, id) },
    await aesKey(key, "decrypt"),
    bytes.slice(12),
  ));
  return JSON.parse(new TextDecoder().decode(await transform(packed, new DecompressionStream("gzip"))));
}

// ── 옮기기 ──

async function run(): Promise<void> {
  const startedAt = Date.now();
  let conversations = 0, messages = 0;
  while (Date.now() - startedAt < RUN_MS) {
    const batches = await rpc("dm_archive_next", { p_limit: BATCH }) as Batch[];
    if (!batches.length) break;

    const sealed: { id: string; batch: Batch; data: string }[] = [];
    for (const batch of batches) {
      const id = crypto.randomUUID();
      try {
        sealed.push({ id, batch, data: await seal(batch, id) });
      } catch (error) { // 대화 하나가 잘못되어도 나머지는 옮깁니다.
        console.error("[dm-archive]", batch.conversation, error instanceof Error ? error.message : error);
      }
    }
    if (!sealed.length) break;
    const saved = await callScript({ op: "save", rows: sealed.map(({ id, data }) => ({ id, data })) });

    let moved = 0;
    for (const { id, batch, data } of sealed) {
      const row = saved.find((item) => item.id === id);
      const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(data)));
      if (!row || row.digest !== digest) {
        console.error("[dm-archive] 시트에 저장된 내용이 달라 지우지 않았습니다.");
        continue;
      }
      try {
        await rpc("dm_archive_done", {
          p_id: id, p_conversation: batch.conversation, p_file: row.file, p_row: row.row,
          p_messages: batch.messages.map((message) => message.i),
        });
        moved++;
        messages += batch.messages.length;
      } catch (error) {
        console.error("[dm-archive]", error instanceof Error ? error.message : error);
      }
    }
    conversations += moved;
    if (!moved) break; // 계속 실패하면 같은 내용을 시트에 거듭 적지 않게 멈춥니다.
  }
  if (messages) console.log(`[dm-archive] 대화 묶음 ${conversations}개, 메시지 ${messages}개를 옮겼습니다.`);
}

// ── 읽기 ──

async function read(userId: string, peer: string, before: string | null) {
  const found = await rpc("dm_archive_find", { p_user: userId, p_peer: peer, p_before: before }) as {
    conversation: string; key: string; a: string; b: string; me: "a" | "b"; more: boolean;
    items: { id: string; file: string; row: number }[];
  } | null;
  if (!found || !found.items.length) return { messages: [], hasMore: false };

  const rows = await callScript({ op: "read", items: found.items });
  const parts = await Promise.all(rows.map((row) =>
    unseal(String(row.data), found.key, found.conversation, String(row.id))
  ));
  const messages = parts.flat().sort((x, y) => x.t < y.t ? -1 : x.t > y.t ? 1 : 0).map((item) => ({
    id: item.i,
    from_me: item.s === found.me,
    content: item.c || "",
    file_url: item.u || null,
    file_name: item.n || null,
    created_at: item.t,
    reply: item.r ? { id: item.r.i, sender: found[item.r.s], content: item.r.c || "", file_name: item.r.n || null } : null,
    reactions: Object.entries(item.e || {}).map(([side, emoji]) => ({ user: found[side as "a" | "b"], emoji })),
  }));
  return { messages, hasMore: found.more };
}

const headers = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

/** 길이가 달라도 걸리는 시간이 같게 비교합니다. */
async function sameText(a: string, b: string): Promise<boolean> {
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  return left.reduce((difference, byte, index) => difference | (byte ^ right[index]), 0) === 0;
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return reply(405, { success: false });
  try {
    const hook = request.headers.get("x-push-secret");
    if (hook) {
      const expected = await rpc("server_setting_get", { p_key: "push_hook_secret" }) as string | null;
      if (!expected || !await sameText(hook, expected)) return reply(401, { success: false });
      const work = run().catch((error) => console.error("[dm-archive]", error instanceof Error ? error.message : error));
      // deno-lint-ignore no-explicit-any
      (globalThis as any).EdgeRuntime?.waitUntil?.(work);
      return reply(202, { success: true });
    }

    const token = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
    const { data } = await admin.auth.getUser(token);
    if (!data.user) return reply(401, { success: false, message: "연결이 만료됐어요. 페이지를 새로고침해주세요." });
    const body = await request.json() as { peer?: unknown; before?: unknown };
    const before = typeof body.before === "string" && !isNaN(Date.parse(body.before)) ? body.before : null;
    return reply(200, { success: true, ...await read(data.user.id, String(body.peer || ""), before) });
  } catch (error) {
    console.error("[dm-archive]", error instanceof Error ? error.message : error);
    return reply(500, { success: false, message: "예전 기록을 불러오지 못했어요. 잠시 후 다시 눌러주세요." });
  }
});
