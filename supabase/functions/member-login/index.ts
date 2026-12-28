// 과학구리 로그인 (예전 앱용)
//
// 지금 화면은 member 함수로 로그인합니다. 업데이트하지 않은 앱이 이 주소를 부르므로 남겨 둡니다.
//
// 배포: supabase functions deploy member-login --no-verify-jwt
import { corsHeaders, isAllowedOrigin, login } from "../_shared/login.ts";

Deno.serve(async (request: Request): Promise<Response> => {
  const origin = request.headers.get("Origin") || "";
  const headers = corsHeaders(origin);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST" || !isAllowedOrigin(origin)) {
    return new Response(JSON.stringify({ success: false }), { status: 403, headers });
  }
  const body = await request.json().catch(() => null);
  return new Response(JSON.stringify(await login(request, body || {})), { status: 200, headers });
});
