// member 함수의 공용 도구
import { admin } from "../_shared/login.ts";

type Cloud = { cloud: string; key: string; secret: string };
export type Cloudinary = Record<"board" | "dm" | "profile", Cloud>;

/** 화면에 그대로 보여 줄 오류 */
export class UserError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

// deno-lint-ignore no-explicit-any
export async function rpc(name: string, params: Record<string, unknown>): Promise<any> {
  const { data, error } = await admin.rpc(name, params);
  if (error?.code === "P0001") throw new UserError(error.message);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

/** 회원마다 다른 업로드 폴더 */
export async function uploadFolder(purpose: string, username: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(username)));
  return `gwakuri-${purpose}/${Array.from(digest.subarray(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** member_save에 넣을 회원 정보 */
export async function memberFields(cloudinary: Cloudinary, member: {
  username: string; studentId?: string; role?: string; muted?: boolean; founder?: boolean; image?: string;
}): Promise<Record<string, unknown>> {
  return {
    username: member.username,
    student_id: member.studentId || "",
    role: ["user", "leader", "manager", "admin", "teacher"].includes(member.role || "") ? member.role : "user",
    muted: member.muted === true,
    founder: member.founder === true,
    image: /^https:\/\/res\.cloudinary\.com\/[^\s"<>]{1,950}$/.test(member.image || "") ? member.image : "",
    cloud: cloudinary.dm.cloud,
    folder: await uploadFolder("dm", member.username),
    board_cloud: cloudinary.board.cloud,
  };
}

/** Supabase 계정을 만듭니다. 메일을 받을 수 없는 내부 전용 주소를 쓰며, 실제 이메일은 member_details에만 있습니다. */
export async function createAccount(): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({
    email: `m-${crypto.randomUUID()}@dm.gwakuri.invalid`,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
  return data.user.id;
}

/** 계정과 DM·이메일·비밀번호·이스터에그 기록을 함께 지웁니다. 게시글과 댓글은 이름만 남습니다. */
export async function removeAccount(id: string): Promise<void> {
  const { error } = await admin.auth.admin.deleteUser(id);
  if (error) throw new Error(`deleteUser: ${error.message}`);
}
