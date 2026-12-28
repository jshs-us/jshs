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

/** 로그인 토큰을 만듭니다. */
export async function loginToken(secret: string, username: string, ttlSec: number, now = Date.now()): Promise<string> {
  const body = base64Url(encoder.encode(JSON.stringify({
    u: username,
    iat: now,
    exp: Math.floor(now / 1000) + ttlSec,
  })));
  return `f1_${body}.${base64Url(await hmac(await derivedKey(secret, "gwakuri-login-token-v1"), body))}`;
}

/** 로그인 토큰의 서명과 만료를 확인합니다. 로그아웃·탈퇴 여부는 DB(member_auth)에서 확인합니다. */
export async function readLoginToken(secret: string, token: unknown): Promise<{ username: string; issued: number } | null> {
  const parts = typeof token === "string" && token.length < 2000 ? /^f1_([\w-]+)\.([\w-]+)$/.exec(token) : null;
  if (!parts) return null;
  const expected = base64Url(await hmac(await derivedKey(secret, "gwakuri-login-token-v1"), parts[1]));
  if (!sameText(parts[2], expected)) return null;
  try {
    const bytes = Uint8Array.from(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (!payload.u || !payload.iat || !(payload.exp > Date.now() / 1000)) return null;
    return { username: String(payload.u), issued: Number(payload.iat) };
  } catch {
    return null;
  }
}

/** 어디까지 같은지 걸린 시간으로 알 수 없게 비교합니다. */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** 인증번호는 이 값으로만 저장합니다. 여섯 자리라 그냥 해시하면 모두 대입해 볼 수 있기 때문입니다. */
export async function codeHash(secret: string, email: string, code: string): Promise<string> {
  return base64Url(await hmac(await derivedKey(secret, "gwakuri-email-code-v1"), `${email}\n${code}`));
}

// ── 구글 시트에서 옮겨 온 비밀번호 확인 ──
// 예전 Apps Script와 같은 계산입니다. 어떤 형식이었는지는 salt 앞부분으로 구분합니다.
// v2 형식에 필요한 PASSWORD_PEPPER는 DM_BRIDGE_SECRET으로 암호화해 저장하므로, DB만 유출되어서는 쓸 수 없습니다.

export async function legacyPasswordHash(pepper: () => Promise<string>, salt: string, password: string): Promise<string> {
  const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
  if (salt.startsWith("sha256$")) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(password)));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (salt.startsWith("pbkdf2$")) {
    const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
    const params = { name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt.slice(7)), iterations: 60000 };
    return toBase64(new Uint8Array(await crypto.subtle.deriveBits(params, key, 256)));
  }
  const hash = await hmac(encoder.encode(await pepper()), `gwakuri-password-v2\u0000${salt}\u0000${password}`);
  return "v2$" + toBase64(hash);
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
