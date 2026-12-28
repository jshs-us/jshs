// 비밀번호 로그인 (member, member-login이 함께 씁니다)
import { createClient } from "npm:@supabase/supabase-js@2";
import { decryptSetting, legacyPasswordHash, loginToken, passwordSecret, secretKey } from "./keys.ts";

export const TOKEN_TTL_SEC = 60 * 60 * 24 * 7;
const FAILURE_MS = 400; // 실패 응답 시간을 맞춰 실패 이유를 짐작할 수 없게 합니다.
const allowedOrigins = [
  "https://jshs-us.github.io", // 웹사이트
  "https://localhost", // Android 앱
  "capacitor://localhost", // iOS 앱
];

export const secret = Deno.env.get("DM_BRIDGE_SECRET") || "";
export const admin = createClient(Deno.env.get("SUPABASE_URL") || "", secretKey(), {
  auth: { autoRefreshToken: false, persistSession: false },
});

export function isAllowedOrigin(origin: string): boolean {
  return allowedOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export function corsHeaders(origin: string): Headers {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", "Vary": "Origin" });
  if (isAllowedOrigin(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Headers", "authorization, apikey, content-type, x-client-info");
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return headers;
}

export function clientAddress(request: Request): string {
  return request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
}

// 시트에서 옮겨 온 비밀번호를 확인할 때만 필요한 값. 한 번 읽으면 함수가 살아 있는 동안 다시 읽지 않습니다.
let legacyPepper: Promise<string> | null = null;

function readLegacyPepper(): Promise<string> {
  legacyPepper ??= (async () => {
    const { data, error } = await admin.rpc("server_setting_get", { p_key: "legacy_password_pepper" });
    if (error || !data) throw new Error(`legacy pepper: ${error?.message || "없음"}`);
    return await decryptSetting(secret, data);
  })().catch((error) => {
    legacyPepper = null;
    throw error;
  });
  return legacyPepper;
}

/** 게시판·DM용 Supabase 로그인에 쓸 1회용 토큰. 메일은 발송되지 않습니다. */
export async function sessionTicket(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (error || !data.properties?.hashed_token) throw new Error(`generateLink: ${error?.message}`);
  return data.properties.hashed_token;
}

/** 맞으면 회원 정보와 토큰을, 틀리면 이유를 구분하지 않는 실패를 돌려줍니다. */
export async function login(request: Request, input: { username?: unknown; password?: unknown }): Promise<Record<string, unknown>> {
  const started = Date.now();
  let result: Record<string, unknown> | null = null;
  try {
    result = await attemptLogin(request, input);
  } catch (error) {
    console.error("[login]", error instanceof Error ? error.message : error);
    return { success: false, message: "서버에서 로그인을 처리하지 못했어요. 잠시 후 다시 시도해주세요." };
  }
  if (result?.success) return result;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, FAILURE_MS - (Date.now() - started))));
  return result || { success: false, message: "아이디 또는 비밀번호를 확인해주세요." };
}

async function attemptLogin(request: Request, input: { username?: unknown; password?: unknown }) {
  if (secret.length < 32) throw new Error("DM_BRIDGE_SECRET(32자 이상)이 없습니다.");
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (username.length < 2 || username.length > 30 || !password || password.length > 128) return null;

  const passwordKey = await passwordSecret(secret, password);
  const attempt = async (legacy: string | null) => {
    const { data, error } = await admin.rpc("member_login", {
      p_username: username,
      p_secret: passwordKey,
      p_address: clientAddress(request),
      p_legacy: legacy,
    });
    if (error) throw new Error(`member_login: ${error.message}`);
    return data;
  };
  let data = await attempt(null);
  if (data?.legacy_salt) {
    data = await attempt(await legacyPasswordHash(readLegacyPepper, data.legacy_salt, password));
  }
  if (data?.locked) {
    // 없는 아이디도 똑같이 잠기므로, 이 문구로 가입 여부를 알 수는 없습니다.
    return { success: false, message: "여러 번 틀려서 잠시 잠겼어요. 5분 뒤에 다시 시도해주세요." };
  }
  if (!data?.username) return null;

  // 1회용 토큰은 없어도 로그인은 되고, 화면이 나중에 다시 요청합니다.
  const ticket = await sessionTicket(data.email).catch((error) => {
    console.error("[login]", error.message);
    return "";
  });
  return {
    success: true,
    username: data.username,
    role: data.role,
    muted: data.muted,
    studentId: data.student_id || "",
    profileImageUrl: data.image || "",
    ticket,
    token: await loginToken(secret, data.username, TOKEN_TTL_SEC),
  };
}
