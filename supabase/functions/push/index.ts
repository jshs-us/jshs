// 과학구리 알림 보내기 (앱: FCM / 브라우저: Web Push)
//
// GET   브라우저가 알림을 켤 때 필요한 공개 키를 돌려줍니다.
// POST  데이터베이스만 부릅니다(x-push-secret). 새 DM, 평일 아침 급식, 시험 알림을 보냅니다.
//
// 배포: supabase functions deploy push --no-verify-jwt
import { createClient } from "npm:@supabase/supabase-js@2";
import { decryptSetting, encryptSetting, secretKey } from "../_shared/keys.ts";
import { sendFcm } from "../_shared/fcm.ts";
import { isSchoolDay } from "../_shared/holidays.ts";
import { createVapidKeys, sendWebPush, type VapidKeys } from "../_shared/webpush.ts";

const READ_GRACE_MS = 2500; // 대화창을 보고 있으면 그 사이 읽음으로 바뀌므로 알리지 않습니다.
const MEAL_SHEET = "https://docs.google.com/spreadsheets/d/1HZv8yXIzpJppLV6F7zPOhlquw3Ywv_JN45MbHyXhvaQ" +
  "/gviz/tq?tqx=out:json&sheet=" + encodeURIComponent("급식_가져오기");

type Device = { id: string; kind: "fcm" | "web"; token: string; p256dh: string; auth: string };
type Notice = { title: string; body: string; webBody?: string; route: string; channel: string; tag: string };

const secret = Deno.env.get("DM_BRIDGE_SECRET") || "";
const admin = createClient(Deno.env.get("SUPABASE_URL") || "", secretKey(), {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function rpc(name: string, params: Record<string, unknown>) {
  const { data, error } = await admin.rpc(name, params);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

// 브라우저 알림용 열쇠. 처음 한 번 만들어 DB에 암호화해 두고 계속 씁니다.
let vapid: Promise<VapidKeys> | null = null;

function vapidKeys(): Promise<VapidKeys> {
  vapid ??= (async () => {
    if (secret.length < 32) throw new Error("DM_BRIDGE_SECRET(32자 이상)이 없습니다.");
    const stored = await rpc("server_setting_get", { p_key: "vapid_keys" }) ||
      await rpc("server_setting_init", {
        p_key: "vapid_keys",
        p_value: await encryptSetting(secret, JSON.stringify(await createVapidKeys())),
      });
    return JSON.parse(await decryptSetting(secret, stored)) as VapidKeys;
  })().catch((error) => {
    vapid = null;
    throw error;
  });
  return vapid;
}

async function deliver(device: Device, notice: Notice): Promise<string> {
  if (device.kind === "fcm") return await sendFcm(device.token, notice);
  const response = await sendWebPush(device, {
    title: notice.title,
    body: notice.webBody ?? notice.body,
    tag: notice.tag,
    route: notice.route,
  }, await vapidKeys());
  if (response.ok) return "ok";
  if (response.status === 404 || response.status === 410) return "gone";
  return `브라우저 알림 서버 ${response.status} ${(await response.text()).slice(0, 150)}`.trim();
}

async function sendAll(devices: Device[], notice: Notice): Promise<void> {
  for (let i = 0; i < devices.length; i += 20) {
    const results = await Promise.all(devices.slice(i, i + 20).map(async (device) => ({
      id: device.id,
      result: await deliver(device, notice).catch((error) => String(error instanceof Error ? error.message : error)),
    })));
    results.filter((item) => item.result !== "ok" && item.result !== "gone")
      .forEach((item) => console.error("[push]", item.result));
    await rpc("push_report", { p_results: results });
  }
}

async function sendDm(id: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, READ_GRACE_MS));
  const target = await rpc("push_dm_targets", { p_id: id }) as
    | { sender: string; preview: string; devices: Device[] }
    | null;
  if (!target) return;
  await sendAll(target.devices, {
    title: target.sender,
    body: target.preview,
    webBody: "새 DM을 보냈어요.", // 여럿이 쓰는 컴퓨터일 수 있어 브라우저에는 내용을 보이지 않습니다.
    route: "school.html#dm=" + encodeURIComponent(target.sender),
    channel: "dm_notice",
    tag: "dm:" + target.sender,
  });
}

/** 급식표에 그날 메뉴가 있는지 확인합니다. */
async function hasMeal(date: string): Promise<boolean> {
  const response = await fetch(MEAL_SHEET, { signal: AbortSignal.timeout(20000) });
  const text = await response.text();
  const start = text.indexOf("{");
  if (!response.ok || start < 0) throw new Error(`급식표를 읽지 못했습니다: HTTP ${response.status}`);
  const rows = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)).table?.rows || [];
  return rows.some((row: { c?: ({ v?: unknown } | null)[] }) => {
    const [day, kind, menu] = [0, 1, 2].map((index) => String(row.c?.[index]?.v ?? "").trim());
    const gviz = /^Date\((\d+),(\d+),(\d+)/.exec(day);
    const plain = /^(\d{4})\D+(\d{1,2})\D+(\d{1,2})/.exec(day);
    const parts = gviz ? [gviz[1], String(Number(gviz[2]) + 1), gviz[3]] : plain ? plain.slice(1, 4) : null;
    return !!parts && !!kind && !!menu &&
      parts.map((value) => value.padStart(2, "0")).join("-") === date;
  });
}

async function sendMeal(): Promise<void> {
  const date = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10); // 한국 날짜
  const extra = await rpc("server_setting_get", { p_key: "extra_holidays" }) as string | null;
  if (!isSchoolDay(date, extra || "")) {
    console.log(`[push] ${date}: 주말이나 공휴일이라 급식을 알리지 않습니다.`);
    return;
  }
  if (!await hasMeal(date)) {
    console.log(`[push] ${date}: 등록된 급식이 없어 알리지 않습니다.`);
    return;
  }
  const devices = await rpc("push_meal_targets", { p_date: date }) as Device[];
  await sendAll(devices, {
    title: "과학구리 급식",
    body: "오늘의 급식을 확인해보세요",
    route: "meal.html",
    channel: "meal_reminder",
    tag: "meal",
  });
  console.log(`[push] ${date}: 급식 알림 ${devices.length}대`);
}

async function sendTest(id: string): Promise<void> {
  await sendAll(await rpc("push_test_targets", { p_id: id }) as Device[], {
    title: "과학구리",
    body: "알림이 잘 도착했어요.",
    route: "mypage.html",
    channel: "dm_notice",
    tag: "test",
  });
}

/** 길이가 달라도 걸리는 시간이 같게 비교합니다. */
async function sameText(a: string, b: string): Promise<boolean> {
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  return left.reduce((difference, byte, index) => difference | (byte ^ right[index]), 0) === 0;
}

const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  try {
    if (request.method === "GET") return reply(200, { publicKey: (await vapidKeys()).publicKey });
    if (request.method !== "POST") return reply(405, { success: false });

    const expected = await rpc("server_setting_get", { p_key: "push_hook_secret" }) as string | null;
    if (!expected || !await sameText(request.headers.get("x-push-secret") || "", expected)) {
      return reply(401, { success: false });
    }
    const body = await request.json() as { type?: string; id?: string };
    const task = body.type === "dm" ? sendDm(String(body.id))
      : body.type === "test" ? sendTest(String(body.id))
      : body.type === "meal" ? sendMeal()
      : null;
    if (!task) return reply(400, { success: false });

    // 데이터베이스를 기다리게 하지 않고 바로 답한 뒤, 뒤에서 마저 보냅니다.
    const work = task.catch((error) => console.error("[push]", error instanceof Error ? error.message : error));
    // deno-lint-ignore no-explicit-any
    (globalThis as any).EdgeRuntime?.waitUntil?.(work);
    return reply(202, { success: true });
  } catch (error) {
    console.error("[push]", error instanceof Error ? error.message : error);
    return reply(500, { success: false });
  }
});
