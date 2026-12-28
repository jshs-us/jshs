// Google Apps Script 부르기 (인증 메일 발송, 배포 확인)

const SCRIPT_URL = Deno.env.get("APPS_SCRIPT_URL") ||
  "https://script.google.com/macros/s/AKfycbzW-xU_o08DAb9ygIlwUjjCWttoQlHbrdmOSjv1chavfcinSrbhxXjotSonOF6T5QoVeQ/exec";
const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export async function signText(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}

export async function callScript(secret: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await signText(secret, `member.${timestamp}.${body}`);
  const response = await fetch(`${SCRIPT_URL}?bridge=member&ts=${timestamp}&sig=${signature}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body,
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Apps Script: HTTP ${response.status} ${text.slice(0, 120)}`);
  }
}
