// Google API 부르기 (알림, 드라이브, 스프레드시트)
//
// FIREBASE_SERVICE_ACCOUNT 비밀값에는 Firebase 콘솔 > 프로젝트 설정 > 서비스 계정에서 받은
// 비공개 키 파일(JSON)의 내용 전체를 넣습니다.
import { base64Url } from "./keys.ts";

type ServiceAccount = { project_id: string; client_email: string; private_key: string };

const encoder = new TextEncoder();
const cached = new Map<string, { token: string; expiresAt: number }>();

export function serviceAccount(): ServiceAccount {
  const raw = Deno.env.get("FIREBASE_SERVICE_ACCOUNT");
  if (!raw) throw new Error("Supabase에 FIREBASE_SERVICE_ACCOUNT 비밀값이 없습니다.");
  try {
    const account = JSON.parse(raw) as ServiceAccount;
    if (account.project_id && account.client_email && account.private_key) return account;
  } catch { /* 아래에서 처리 */ }
  throw new Error("FIREBASE_SERVICE_ACCOUNT 값이 올바르지 않습니다. JSON 파일 내용 전체를 넣어주세요.");
}

/** scope에 쓸 수 있는 토큰. 50분 동안 다시 씁니다. */
export async function accessToken(scope: string): Promise<string> {
  const saved = cached.get(scope);
  if (saved && saved.expiresAt > Date.now()) return saved.token;
  const account = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${
    part({ iss: account.client_email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })
  }`;
  const pem = account.private_key.replace(/-----[^-]+-----|\\n|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (char) => char.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned)));
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${base64Url(signature)}`,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.access_token) {
    throw new Error(`Google 인증 실패: ${result.error_description || result.error || response.status}`);
  }
  cached.set(scope, { token: result.access_token, expiresAt: Date.now() + 50 * 60000 });
  return result.access_token;
}

/** 토큰이 거절됐을 때 다음에 새로 받게 합니다. */
export function forgetToken(scope: string): void {
  cached.delete(scope);
}

export class GoogleError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Google API를 부릅니다. body가 있으면 JSON으로 보냅니다. 실패하면 구글이 알려 준 이유로 오류를 냅니다. */
export async function callGoogle(scope: string, url: string, params: Record<string, string> = {}, body?: unknown): Promise<Response> {
  const response = await fetch(`${url}?${new URLSearchParams(params)}`, {
    method: body ? "POST" : "GET",
    headers: { "Authorization": `Bearer ${await accessToken(scope)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (response.ok) return response;
  if (response.status === 401) forgetToken(scope);
  const result = await response.json().catch(() => ({}));
  throw new GoogleError(response.status, result.error?.message || `HTTP ${response.status}`);
}

/** 드라이브 읽기. 폴더 목록과 파일 내용에 씁니다. */
export const readDrive = (path: string, params: Record<string, string>): Promise<Response> =>
  callGoogle("https://www.googleapis.com/auth/drive.readonly", `https://www.googleapis.com/drive/v3/${path}`, {
    supportsAllDrives: "true", ...params,
  });
