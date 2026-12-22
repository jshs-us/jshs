// Edge Function들이 함께 쓰는 비밀값 처리

const encoder = new TextEncoder();

/** 데이터베이스 관리용 키. 새 형식(SUPABASE_SECRET_KEYS)을 먼저 쓰고 없으면 이전 형식을 씁니다. */
export function secretKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    try {
      const parsed = JSON.parse(keys) as Record<string, string>;
      const key = parsed.default || Object.values(parsed)[0];
      if (key) return key;
    } catch {
      console.error("SUPABASE_SECRET_KEYS를 읽지 못했습니다.");
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}

async function hmac(key: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 용도마다 다른 열쇠를 만들어, 한쪽에서 쓴 값을 다른 쪽에 쓸 수 없게 합니다. */
function derivedKey(secret: string, purpose: string) {
  return hmac(encoder.encode(secret), purpose);
}

/**
 * 비밀번호를 비밀키로 변환한 값(pepper). DB에는 이 값의 bcrypt 해시만 저장하므로,
 * DB만 유출되면 비밀번호를 대입해 볼 수 없습니다. 길이가 일정해 bcrypt의 72바이트 제한도 피합니다.
 */
export async function passwordSecret(secret: string, password: string): Promise<string> {
  return base64Url(await hmac(await derivedKey(secret, "gwakuri-password-v1"), password));
}

/** Apps Script(Security.gs의 verifyFastToken_)가 확인할 수 있는 로그인 토큰을 만듭니다. */
export async function loginToken(secret: string, username: string, ttlSec: number): Promise<string> {
  const now = Date.now();
  const body = base64Url(encoder.encode(JSON.stringify({
    u: username,
    iat: now,
    exp: Math.floor(now / 1000) + ttlSec,
  })));
  return `f1_${body}.${base64Url(await hmac(await derivedKey(secret, "gwakuri-login-token-v1"), body))}`;
}

// ── 시트에서 옮겨 온 비밀번호 확인 ──
// Apps Script의 passwordHash_(v2)와 같은 계산입니다. 여기에 필요한 PASSWORD_PEPPER는
// DM_BRIDGE_SECRET으로 암호화해 저장하므로, DB만 유출되어서는 쓸 수 없습니다.

export async function legacyPasswordHash(pepper: string, salt: string, password: string): Promise<string> {
  const hash = await hmac(encoder.encode(pepper), `gwakuri-password-v2\u0000${salt}\u0000${password}`);
  return "v2$" + btoa(String.fromCharCode(...hash));
}

async function settingsKey(secret: string): Promise<CryptoKey> {
  const raw = await derivedKey(secret, "gwakuri-settings-v1");
  return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSetting(secret: string, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await settingsKey(secret), encoder.encode(value));
  return `${btoa(String.fromCharCode(...iv))}.${btoa(String.fromCharCode(...new Uint8Array(data)))}`;
}

export async function decryptSetting(secret: string, stored: string): Promise<string> {
  const [iv, data] = stored.split(".").map((part) => Uint8Array.from(atob(part), (char) => char.charCodeAt(0)));
  return new TextDecoder().decode(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await settingsKey(secret), data),
  );
}
