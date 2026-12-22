// 과학구리 회원 연결 함수 (회원·비밀번호 반영, 시트 데이터 옮기기)
//
// Google Apps Script(회원·로그인 원본)만 호출합니다. 브라우저와 앱은 호출하지 않습니다.
// 모든 요청은 DM_BRIDGE_SECRET으로 만든 HMAC 서명이 있어야 하며, 2분이 지나면 거부됩니다.
//
// 배포: supabase functions deploy dm-bridge --no-verify-jwt
// 비밀값: supabase secrets set DM_BRIDGE_SECRET=...
import { createClient } from "npm:@supabase/supabase-js@2";
import { encryptSetting, passwordSecret, secretKey } from "../_shared/keys.ts";

const MAX_CLOCK_SKEW_SEC = 120;
const MAX_MEMBERS = 50;
const MAX_ROWS = 300;

type Member = {
  username: string;
  image: string;
  role: string;
  student_id: string;
  muted: boolean;
  founder: boolean;
  cloud: string;
  folder: string;
  board_cloud: string;
};

class BridgeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function hasValidSignature(
  secret: string,
  timestamp: string,
  signature: string,
  body: string,
): Promise<boolean> {
  if (!/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_CLOCK_SKEW_SEC) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = new Uint8Array(signature.match(/../g)!.map((pair) => parseInt(pair, 16)));
  return await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(`${timestamp}.${body}`));
}

function readUsername(value: unknown): string {
  const username = typeof value === "string" ? value.trim() : "";
  if (username.length < 2 || username.length > 30) {
    throw new BridgeError(400, "회원 이름이 올바르지 않아요.");
  }
  return username;
}

function readMember(value: unknown): Member {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (key: string) => typeof raw[key] === "string" ? (raw[key] as string).trim() : "";
  const cloudName = (key: string) => /^[A-Za-z0-9_-]{1,100}$/.test(text(key)) ? text(key) : "";
  const folder = text("folder");
  const image = text("image");
  return {
    username: readUsername(raw.username),
    image: image.startsWith("https://res.cloudinary.com/") && image.length <= 1000 ? image : "",
    role: ["user", "manager", "admin", "teacher"].includes(text("role")) ? text("role") : "user",
    student_id: text("studentId").slice(0, 20),
    founder: raw.founder === true,
    muted: raw.muted === true,
    // 아래 두 값은 DB에서 주소 검사용 패턴에 들어가므로 안전한 글자만 받습니다.
    cloud: cloudName("cloud"),
    board_cloud: cloudName("boardCloud"),
    folder: /^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(folder) ? folder : "",
  };
}

// deno-lint-ignore no-explicit-any
function createBridge(admin: any, bridgeSecret: string) {
  async function rpc(name: string, params: Record<string, unknown>) {
    const { data, error } = await admin.rpc(name, params);
    if (error) throw new Error(`${name}: ${error.message}`);
    return data;
  }

  async function findMember(username: string): Promise<string | null> {
    return (await rpc("dm_find_member", { p_username: username })) as string | null;
  }

  async function save(id: string, member: Member): Promise<string> {
    return (await rpc("member_save", { p_id: id, p_member: member })) as string;
  }

  /** 회원의 Supabase 계정을 찾거나 만들고, 최신 정보로 맞춘 뒤 id를 돌려줍니다. */
  async function ensureMember(member: Member): Promise<string> {
    const existing = await findMember(member.username);
    if (existing) return await save(existing, member);

    // 메일을 받을 수 없는 내부 전용 주소입니다. 실제 이메일은 Supabase로 보내지 않습니다.
    const { data, error } = await admin.auth.admin.createUser({
      email: `m-${crypto.randomUUID()}@dm.gwakuri.invalid`,
      email_confirm: true,
    });
    if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
    const saved = await save(data.user.id, member);
    if (saved !== data.user.id) {
      // 동시에 들어온 다른 요청이 먼저 만들었으면 방금 만든 계정은 지웁니다.
      await admin.auth.admin.deleteUser(data.user.id);
    }
    return saved;
  }

  return {
    async session(payload: Record<string, unknown>) {
      const id = await ensureMember(readMember(payload.member));
      const found = await admin.auth.admin.getUserById(id);
      if (found.error || !found.data.user?.email) {
        throw new Error(`getUserById: ${found.error?.message}`);
      }
      // 이메일은 발송되지 않습니다. 1회용 로그인 토큰만 만들어 돌려줍니다.
      const { data, error } = await admin.auth.admin.generateLink({
        type: "magiclink",
        email: found.data.user.email,
      });
      if (error || !data.properties?.hashed_token) {
        throw new Error(`generateLink: ${error?.message}`);
      }
      return { tokenHash: data.properties.hashed_token };
    },

    async upsert(payload: Record<string, unknown>) {
      if (!Array.isArray(payload.members) || payload.members.length > MAX_MEMBERS) {
        throw new BridgeError(400, "회원 목록이 올바르지 않아요.");
      }
      const members = payload.members.map(readMember);
      for (let i = 0; i < members.length; i += 5) {
        await Promise.all(members.slice(i, i + 5).map(ensureMember));
      }
      return { count: members.length };
    },

    async delete(payload: Record<string, unknown>) {
      const id = await findMember(readUsername(payload.username));
      if (id) {
        const { error } = await admin.auth.admin.deleteUser(id);
        if (error) throw new Error(`deleteUser: ${error.message}`);
      }
      return { deleted: !!id };
    },

    async revoke(payload: Record<string, unknown>) {
      await rpc("dm_revoke_sessions", { p_username: readUsername(payload.username) });
      return {};
    },

    /** Apps Script가 비밀번호를 확인한 회원의 빠른 로그인을 준비합니다. */
    async credential(payload: Record<string, unknown>) {
      const member = readMember(payload.member);
      const password = typeof payload.password === "string" ? payload.password : "";
      if (!password || password.length > 128) throw new BridgeError(400, "비밀번호를 확인해주세요.");
      await ensureMember(member);
      await rpc("member_set_credential", {
        p_username: member.username,
        p_secret: await passwordSecret(bridgeSecret, password),
      });
      return {};
    },

    /** 시트에 있던 비밀번호 해시를 옮겨, 첫 로그인부터 빠른 경로를 쓰게 합니다. */
    async legacyCredentials(payload: Record<string, unknown>) {
      const pepper = typeof payload.pepper === "string" ? payload.pepper : "";
      if (pepper.length < 32 || !Array.isArray(payload.items) || payload.items.length > MAX_MEMBERS) {
        throw new BridgeError(400, "비밀번호 정보가 올바르지 않아요.");
      }
      await rpc("server_setting_set", {
        p_key: "legacy_password_pepper",
        p_value: await encryptSetting(bridgeSecret, pepper),
      });
      return { count: await rpc("member_import_credentials", { p_items: payload.items }) };
    },

    /** 게시글·댓글·좋아요·탐활서를 옮깁니다. */
    async content(payload: Record<string, unknown>) {
      const data = (payload.data || {}) as Record<string, unknown>;
      if (Object.values(data).some((rows) => !Array.isArray(rows) || rows.length > MAX_ROWS)) {
        throw new BridgeError(400, "옮길 데이터가 올바르지 않아요.");
      }
      return (await rpc("content_import", { p_data: data })) as Record<string, unknown>;
    },

    async forget(payload: Record<string, unknown>) {
      await rpc("member_set_credential", { p_username: readUsername(payload.username), p_secret: null });
      return {};
    },

    async import(payload: Record<string, unknown>) {
      if (!Array.isArray(payload.messages) || payload.messages.length > MAX_ROWS) {
        throw new BridgeError(400, "메시지 목록이 올바르지 않아요.");
      }
      return (await rpc("dm_import", { p_messages: payload.messages })) as Record<string, unknown>;
    },
  };
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method !== "POST") {
    return reply(405, { success: false, message: "지원하지 않는 요청이에요." });
  }
  const secret = Deno.env.get("DM_BRIDGE_SECRET") || "";
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = secretKey();
  if (secret.length < 32 || !url || !key) {
    console.error("[dm-bridge] DM_BRIDGE_SECRET(32자 이상) 또는 Supabase 기본 비밀값이 없습니다.");
    return reply(500, { success: false, message: "DM_BRIDGE_SECRET이 Supabase에 설정되지 않았어요." });
  }

  const body = await request.text();
  const authentic = await hasValidSignature(
    secret,
    request.headers.get("x-dm-timestamp") || "",
    request.headers.get("x-dm-signature") || "",
    body,
  );
  if (!authentic) {
    return reply(401, { success: false, message: "DM 연결 서명이 맞지 않아요. 양쪽 DM_BRIDGE_SECRET을 확인해주세요." });
  }

  try {
    const payload = JSON.parse(body) as Record<string, unknown>;
    const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    const bridge = createBridge(admin, secret);
    const op = String(payload.op || "");
    if (!Object.hasOwn(bridge, op)) {
      throw new BridgeError(400, "지원하지 않는 요청이에요.");
    }
    const result = await bridge[op as keyof typeof bridge](payload);
    return reply(200, { success: true, ...result });
  } catch (error) {
    if (error instanceof BridgeError) {
      return reply(error.status, { success: false, message: error.message });
    }
    console.error("[dm-bridge]", error instanceof Error ? error.message : error);
    return reply(500, { success: false, message: "DM 서버에서 요청을 처리하지 못했어요." });
  }
});
