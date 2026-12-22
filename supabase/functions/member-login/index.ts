// 과학구리 빠른 로그인
//
// 웹·앱의 로그인 화면이 직접 호출합니다. 성공하면 기존 Apps Script 토큰과 똑같이 쓰는 로그인 토큰을
// 돌려주고, 그 밖의 모든 경우(틀린 비밀번호, 없는 아이디, 횟수 초과, 준비 안 됨)에는 이유를 구분하지
// 않고 실패로만 답합니다. 화면은 실패하면 기존 로그인으로 한 번 더 확인합니다.
//
// 배포: supabase functions deploy member-login --no-verify-jwt
import { createClient } from "npm:@supabase/supabase-js@2";
import { loginToken, passwordSecret, secretKey } from "../_shared/keys.ts";

const TOKEN_TTL_SEC = 60 * 60 * 24 * 7;
const FAILURE_MS = 400; // 실패 응답 시간을 맞춰 실패 이유를 짐작할 수 없게 합니다.
const allowedOrigins = [
  "https://jshs-us.github.io", // 웹사이트
  "https://localhost", // Android 앱
  "capacitor://localhost", // iOS 앱
];

function isAllowedOrigin(origin: string): boolean {
  return allowedOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

const secret = Deno.env.get("DM_BRIDGE_SECRET") || "";
const admin = createClient(Deno.env.get("SUPABASE_URL") || "", secretKey(), {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function login(request: Request): Promise<Record<string, unknown> | null> {
  if (secret.length < 32) {
    console.error("[member-login] DM_BRIDGE_SECRET(32자 이상)이 없습니다.");
    return null;
  }
  const body = await request.json().catch(() => null) as { username?: unknown; password?: unknown } | null;
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (username.length < 2 || username.length > 30 || !password || password.length > 128) return null;

  const address = request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  const { data, error } = await admin.rpc("member_login", {
    p_username: username,
    p_secret: await passwordSecret(secret, password),
    p_address: address,
  });
  if (error) {
    console.error("[member-login]", error.message);
    return null;
  }
  if (!data) return null;
  return {
    success: true,
    username: data.username,
    role: data.role,
    muted: data.muted,
    studentId: data.student_id || "",
    profileImageUrl: data.image || "",
    token: await loginToken(secret, data.username, TOKEN_TTL_SEC),
  };
}

Deno.serve(async (request: Request): Promise<Response> => {
  const started = Date.now();
  const origin = request.headers.get("Origin") || "";
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", "Vary": "Origin" });
  if (isAllowedOrigin(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Headers", "authorization, apikey, content-type, x-client-info");
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Max-Age", "86400");
  }
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST" || !isAllowedOrigin(origin)) {
    return new Response(JSON.stringify({ success: false }), { status: 403, headers });
  }
  const result = await login(request);
  if (result) return new Response(JSON.stringify(result), { status: 200, headers });
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, FAILURE_MS - (Date.now() - started))));
  return new Response(JSON.stringify({ success: false }), { status: 200, headers });
});
