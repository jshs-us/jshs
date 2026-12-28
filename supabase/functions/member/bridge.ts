// Apps Script만 부르는 요청 (회원 옮기기, 매일 백업, 관리자 비밀번호 초기화)
import { decryptSetting, encryptSetting, passwordSecret, sameText } from "../_shared/keys.ts";
import { secret } from "../_shared/login.ts";
import { callScript, signText } from "../_shared/script.ts";
import { type Cloudinary, createAccount, memberFields, removeAccount, rpc, UserError } from "./common.ts";

const SCRIPT_VERSION = 3; // AppsScriptEntryPoint.gs의 SCRIPT_VERSION과 같아야 합니다.
const MAX_ROWS = 50;

type Row = {
  username: string; studentId: string; role: string; muted: boolean; founder: boolean; image: string; email: string;
  joinedAt?: string; lastLoginAt?: string; notice3At?: string; notice5At?: string; tokensAfter?: number;
  eggs?: Record<string, number>; salt?: string; hash?: string; sealed?: string;
};
type Payload = {
  op: string; rows?: Row[]; restore?: boolean; removed?: string[]; usernames?: string[]; pepper?: string;
  cloudinary?: Cloudinary; items?: { id: string; stage: number }[]; username?: string; password?: string;
};

const names = (list: string[]) => list.map((name) => name.trim().toLowerCase());
const isMoved = () => rpc("members_moved", {});

const operations: Record<string, (payload: Payload) => Promise<Record<string, unknown>>> = {
  /** 옮기기 전에, 배포된 Apps Script가 새 버전인지 확인합니다. 예전 버전이면 시트에 계속 저장되어 내용이 갈립니다. */
  async start({ pepper, cloudinary, restore }) {
    if (await isMoved() && !restore) return { moved: true };
    const script = await callScript(secret, { op: "version" }).catch(() => ({} as Record<string, unknown>));
    if (script.version !== SCRIPT_VERSION) {
      throw new UserError("Apps Script가 아직 새 버전으로 배포되지 않았어요. 배포 관리 > 연필 > 새 버전 > 배포를 누른 뒤 다시 실행하세요.");
    }
    for (const purpose of ["board", "dm", "profile"] as const) {
      const item = cloudinary?.[purpose];
      if (!item?.key || !item.secret || !/^[A-Za-z0-9_-]{1,100}$/.test(item.cloud || "")) {
        throw new UserError(`스크립트 속성에서 ${purpose}용 Cloudinary 설정을 찾지 못했어요.`);
      }
    }
    await rpc("server_setting_set", { p_key: "cloudinary", p_value: await encryptSetting(secret, JSON.stringify(cloudinary)) });
    if (pepper) {
      await rpc("server_setting_set", { p_key: "legacy_password_pepper", p_value: await encryptSetting(secret, pepper) });
    }
    return { moved: false };
  },

  async import({ rows = [], restore }) {
    if (await isMoved() && !restore) throw new UserError("이미 옮겼어요.");
    if (rows.length > MAX_ROWS) throw new UserError("한 번에 보낸 회원이 너무 많아요.");
    const settings = JSON.parse(await decryptSetting(secret, await rpc("server_setting_get", { p_key: "cloudinary" }))) as Cloudinary;
    const fresh: Row[] = [];
    for (const row of rows) {
      const existing = await rpc("dm_find_member", { p_username: row.username });
      if (existing && restore) continue; // 되살릴 때는 이미 있는 회원을 건드리지 않습니다.
      const id = existing || await createAccount();
      const saved = await rpc("member_save", { p_id: id, p_member: await memberFields(settings, row), p_fresh: true });
      if (saved !== id) await removeAccount(id);
      fresh.push(row);
    }
    await rpc("member_import_details", {
      p_rows: fresh.map((row) => ({
        username: row.username, email: row.email, joined_at: row.joinedAt || null, last_login_at: row.lastLoginAt || null,
        notice3_at: row.notice3At || null, notice5_at: row.notice5At || null, tokens_after: row.tokensAfter || 0,
        eggs: row.eggs || {},
      })),
    });
    if (restore) {
      await rpc("member_restore_credentials", {
        p_rows: await Promise.all(fresh.filter((row) => row.sealed).map(async (row) => ({
          username: row.username, ...JSON.parse(await decryptSetting(secret, row.sealed!)),
        }))),
      });
    } else {
      await rpc("member_import_credentials", {
        p_items: fresh.filter((row) => row.hash).map(({ username, salt, hash }) => ({ username, salt, hash })),
      });
    }
    return { count: fresh.length };
  },

  /** 옮긴 결과. 비밀번호는 암호화해서 보냅니다. */
  async export() {
    const rows = await rpc("member_export", {}) as (Row & { hash: string | null; salt: string | null })[];
    return {
      rows: await Promise.all(rows.map(async ({ hash, salt, ...row }) => ({
        ...row, sealed: hash ? await encryptSetting(secret, JSON.stringify({ hash, salt })) : "",
      }))),
    };
  },

  /** 시트와 비교가 끝나면 부릅니다. 이때부터 회원의 원본은 Supabase입니다. */
  async finish({ usernames = [], removed = [] }) {
    const current = await rpc("member_export", {}) as Row[];
    const kept = new Set(names(usernames));
    const missing = names(usernames).filter((name) => !current.some((row) => row.username.trim().toLowerCase() === name));
    if (!usernames.length || missing.length) throw new UserError(`아직 옮기지 못한 회원이 있어요: ${missing.join(", ") || "회원 없음"}`);
    // 탈퇴 처리했지만 Supabase에서 지우지 못하고 남아 있던 회원
    for (const name of names(removed).filter((name) => !kept.has(name))) {
      const id = await rpc("dm_find_member", { p_username: name });
      if (id) await removeAccount(id);
    }
    await rpc("server_setting_set", { p_key: "members_moved", p_value: new Date().toISOString() });
    const left = await rpc("member_export", {}) as Row[];
    return { extra: left.map((row) => row.username).filter((name) => !kept.has(name.trim().toLowerCase())) };
  },

  /** 매일 한 번: 오래 접속하지 않은 계정을 정리하고, 안내 메일을 보낼 회원을 알려 줍니다. */
  async daily() {
    if (!await isMoved()) return { notices: [], removed: 0, moved: false };
    const list = await rpc("member_inactive", {}) as { id: string; username: string; email: string; stage: number }[];
    let removed = 0;
    for (const member of list.filter((item) => item.stage === 6)) {
      await removeAccount(member.id);
      removed++;
    }
    return { moved: true, removed, notices: list.filter((item) => item.stage !== 6) };
  },

  async noticed({ items = [] }) {
    await rpc("member_noticed", { p_items: items });
    return {};
  },

  /** 관리자도 로그인하지 못할 때 Apps Script 편집기에서 비밀번호를 다시 정합니다. */
  async password({ username = "", password = "" }) {
    if (password.length < 8 || password.length > 128) throw new UserError("비밀번호는 8자 이상 128자 이하로 정해주세요.");
    const id = await rpc("dm_find_member", { p_username: username });
    if (!id) throw new UserError(`회원을 찾을 수 없어요: ${username}`);
    await rpc("member_set_credential", { p_username: username, p_secret: await passwordSecret(secret, password), p_fresh: true });
    await rpc("member_sign_out", { p_user: id, p_now: Date.now() });
    return {};
  },
};

export async function bridge(request: Request): Promise<Response> {
  const reply = (body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  if (secret.length < 32) return reply({ success: false, message: "DM_BRIDGE_SECRET이 Supabase에 설정되지 않았어요." });

  const body = await request.text();
  const timestamp = request.headers.get("x-bridge-timestamp") || "";
  const fresh = /^\d{10}$/.test(timestamp) && Math.abs(Date.now() / 1000 - Number(timestamp)) <= 120;
  if (!fresh || !sameText(request.headers.get("x-bridge-signature") || "", await signText(secret, `bridge.${timestamp}.${body}`))) {
    return reply({ success: false, message: "연결 서명이 맞지 않아요. 양쪽 DM_BRIDGE_SECRET을 확인해주세요." });
  }
  try {
    const payload = JSON.parse(body) as Payload;
    if (!Object.hasOwn(operations, payload.op)) throw new UserError("지원하지 않는 요청이에요.");
    return reply({ success: true, ...await operations[payload.op](payload) });
  } catch (error) {
    if (!(error instanceof UserError)) console.error("[member bridge]", error instanceof Error ? error.message : error);
    return reply({ success: false, message: error instanceof Error ? error.message : String(error) });
  }
}
