// Android 앱 알림(Firebase Cloud Messaging)
//
// FIREBASE_SERVICE_ACCOUNT 비밀값에는 Firebase 콘솔 > 프로젝트 설정 > 서비스 계정에서 받은
// 비공개 키 파일(JSON)의 내용 전체를 넣습니다.
import { base64Url } from "./keys.ts";

type ServiceAccount = { project_id: string; client_email: string; private_key: string };
type Message = { title: string; body: string; route: string; channel: string; tag: string };

const encoder = new TextEncoder();
let cached: { token: string; expiresAt: number } | null = null;

function serviceAccount(): ServiceAccount {
  const raw = Deno.env.get("FIREBASE_SERVICE_ACCOUNT");
  if (!raw) throw new Error("Supabase에 FIREBASE_SERVICE_ACCOUNT 비밀값이 없습니다.");
  try {
    const account = JSON.parse(raw) as ServiceAccount;
    if (account.project_id && account.client_email && account.private_key) return account;
  } catch { /* 아래에서 처리 */ }
  throw new Error("FIREBASE_SERVICE_ACCOUNT 값이 올바르지 않습니다. JSON 파일 내용 전체를 넣어주세요.");
}

async function accessToken(account: ServiceAccount): Promise<string> {
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${
    part({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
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
    throw new Error(`Firebase 인증 실패: ${result.error_description || result.error || response.status}`);
  }
  cached = { token: result.access_token, expiresAt: Date.now() + 50 * 60000 };
  return cached.token;
}

/** 보낸 결과를 돌려줍니다. ok / gone(앱을 지웠거나 만료된 기기) / 그 밖의 오류 문구 */
export async function sendFcm(token: string, message: Message): Promise<string> {
  const account = serviceAccount();
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${await accessToken(account)}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: message.title, body: message.body },
        data: { route: message.route, title: message.title, body: message.body, channel: message.channel },
        android: {
          priority: "HIGH",
          ttl: "43200s",
          notification: { channel_id: message.channel, tag: message.tag },
        },
      },
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (response.ok) return "ok";
  const result = await response.json().catch(() => ({}));
  const code = result.error?.details?.find((item: { errorCode?: string }) => item.errorCode)?.errorCode || "";
  if (response.status === 401) cached = null;
  if (code === "UNREGISTERED" || response.status === 404) return "gone";
  return `FCM ${response.status} ${code} ${result.error?.message || ""}`.trim();
}
