// 과학구리 회원 (로그인, 가입, 이메일 인증, 내 정보, 회원 관리, 파일 업로드 서명, 반별 시간표, 앱 버전, 이스터에그)
//
// 웹·앱이 {action, authToken, ...}을 보내면 {success, ...}로 답합니다. 업데이트하지 않은 예전 앱의 요청은
// Apps Script가 그대로 넘겨줍니다. 권한과 중복 검사는 DB 함수(supabase/schema.sql의 7번)가 합니다.
// 서명이 붙은 요청(x-bridge-signature)은 Apps Script가 회원을 옮기거나 매일 백업할 때 씁니다. (bridge.ts)
//
// 배포: supabase functions deploy member --no-verify-jwt
import { codeHash, decryptSetting, loginToken, passwordSecret, readLoginToken } from "../_shared/keys.ts";
import { admin, clientAddress, corsHeaders, isAllowedOrigin, login, secret, sessionTicket, TOKEN_TTL_SEC } from "../_shared/login.ts";
import { callScript } from "../_shared/script.ts";
import { bridge } from "./bridge.ts";
import { latestApp } from "./release.ts";
import { openTimetable, saveTimetable, sheetUrl } from "./timetable.ts";
import { type Cloudinary, createAccount, memberFields, removeAccount, rpc, uploadFolder, UserError } from "./common.ts";

type Input = Record<string, unknown>;
type Member = {
  id: string; username: string; role: string; muted: boolean;
  studentId: string; profileImageUrl: string; email: string; login: string;
};
type Action = {
  run: (input: Input, me: Member, request: Request) => Promise<Record<string, unknown>>;
  limit?: [number, number]; // [횟수, 초]. 없으면 1분에 60번입니다.
  open?: boolean;           // 로그인하지 않아도 되는 요청
  always?: boolean;         // 회원을 옮기는 동안에도 되는 요청
};

const RAW_EXTENSIONS = ["hwp", "hwpx", "cell", "show", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "csv", "txt", "md",
  "zip", "7z", "rar", "json", "ipynb", "py", "c", "cpp", "java", "tex", "ggb", "stl"];
// 이스터에그. goals는 별 1·2·3개를 받는 점수, max는 저장할 수 있는 가장 높은 점수입니다.
const EGGS: Record<string, { name: string; max: number; goals: [number, number, number] }> = {
  home: { name: "전자 포획", max: 20000, goals: [150, 350, 700] },
  homework: { name: "조별과제", max: 2000, goals: [300, 600, 850] },
  timetable: { name: "학점 사수작전", max: 200000, goals: [500, 1200, 2200] },
  calendar: { name: "요일 맞추기", max: 2160, goals: [700, 1200, 1700] },
  meal: { name: "급식실 탈출 작전", max: 20000, goals: [120, 300, 600] },
  board: { name: "오타 탐정", max: 20000, goals: [200, 450, 750] },
  activities: { name: "원소 융합", max: 20000000, goals: [1000, 3500, 8000] },
  school: { name: "맨 앞자리 눈치게임", max: 20000, goals: [300, 650, 1000] },
};
const EGG_GOALS = Object.fromEntries(Object.entries(EGGS).map(([id, { goals }]) => [id, goals]));
/** 이스터에그 아이템의 값(그 게임에서 모은 별). 이름은 "게임-아이템"이고, 설명과 효과는 앱의 eggs 폴더에 있습니다. */
const ITEMS: Record<string, number> = {
  "home-spare": 3, "home-net": 2, "home-slow": 2,
  "homework-drink": 2, "homework-trust": 2, "homework-clue": 3,
  "timetable-hammer": 1, "timetable-mallet": 3, "timetable-swap": 2,
  "calendar-eraser": 2, "calendar-clock": 1, "calendar-retry": 3,
  "meal-bubble": 3, "meal-magnet": 2, "meal-slow": 2,
  "board-lens": 2, "board-time": 3, "board-guard": 1,
  "activities-undo": 1, "activities-remove": 2, "activities-boost": 3,
  "school-mirror": 2, "school-model": 3, "school-double": 2,
};
/** 칭호. 이름표에 조건이 들어 있습니다: 상점에서 산 수(shop), 레벨(level), 별 3개를 받은 게임(star). 보여 줄 이름은 앱의 egg-hub.js에 있습니다. */
const TITLES = new Set([
  "shop-10", "shop-30", "shop-50", "shop-100",
  "level-3", "level-6", "level-10", "level-16", "level-25",
  ...Object.keys(EGGS).map((id) => `star-${id}`),
]);
const starsOf = (id: string, score: number) => EGGS[id].goals.filter((goal) => score >= goal).length;

/** 칭호 조건을 채웠는지. 레벨 n은 모두 50 × n × (n - 1) EXP부터이고, EXP는 egg_ranking과 같은 계산입니다. */
function earned(title: string, scores: Record<string, number>): boolean {
  if (!TITLES.has(title)) return false;
  const [kind, value] = title.split("-");
  if (kind === "shop") return scores.bought >= Number(value);
  if (kind === "star") return starsOf(value, scores[value] || 0) === 3;
  const exp = Object.entries(EGGS).reduce((sum, [id, { goals }]) => sum + Math.floor((scores[`${id}.total`] || 0) * 100 / goals[2]), 0);
  return exp >= 50 * Number(value) * (Number(value) - 1);
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

function emailOf(input: Input): string {
  const email = text(input.email).toLowerCase();
  if (email.length > 120 || !/^[^\s@]+@ai\.jne\.kr$/.test(email)) {
    throw new UserError("학교 이메일 주소(@ai.jne.kr)를 확인해주세요.");
  }
  return email;
}

function purposeOf(input: Input): "signup" | "update" {
  if (input.purpose !== "signup" && input.purpose !== "update") throw new UserError("잘못된 요청이에요.");
  return input.purpose;
}

function newPasswordOf(value: unknown): string {
  const password = typeof value === "string" ? value : "";
  if (password.length < 8 || password.length > 128) throw new UserError("비밀번호는 8자 이상 128자 이하로 입력해주세요.");
  return password;
}

const proofOf = (value: unknown) => /^[0-9a-f-]{36}$/.test(text(value)) ? text(value) : crypto.randomUUID();

/** 이메일 인증 요청의 주인. 가입이면 없고(null), 이메일 변경이면 로그인한 회원입니다. */
async function codeOwner(input: Input, purpose: string): Promise<string | null> {
  if (purpose === "signup") return null;
  const me = await authenticate(input, "email", [20, 600]);
  return me.id;
}

async function authenticate(input: Input, action: string, limit: [number, number]): Promise<Member> {
  const token = await readLoginToken(secret, input.authToken);
  const me = token && await rpc("member_auth", {
    p_username: token.username, p_issued: token.issued, p_action: action, p_limit: limit[0], p_seconds: limit[1],
  });
  if (!me) throw new UserError("로그인이 필요해요. 다시 로그인해주세요.", "AUTH");
  if (me.limited) throw new UserError("요청이 너무 많아요. 잠시 후 다시 시도해주세요.", "RATE");
  return me as Member;
}

// 파일 업로드 설정(Cloudinary). 회원을 옮길 때 Apps Script에서 받아 암호화해 둔 값입니다.
let cloudinary: Promise<Cloudinary> | null = null;
function uploadSettings(): Promise<Cloudinary> {
  cloudinary ??= (async () => {
    const stored = await rpc("server_setting_get", { p_key: "cloudinary" });
    if (!stored) throw new UserError("업로드 설정이 아직 안 되어 있어요. 관리자에게 문의해주세요.");
    return JSON.parse(await decryptSetting(secret, stored));
  })().catch((error) => {
    cloudinary = null;
    throw error;
  });
  return cloudinary;
}

let moved = false;
async function requireMoved(): Promise<void> {
  moved ||= await rpc("members_moved", {}) === true;
  if (!moved) throw new UserError("회원 정보를 새 서버로 옮기고 있어요. 잠시 후 다시 시도해주세요.");
}

/** 학번(2026-1-3-05)에서 반(1-3)을 꺼냅니다. */
const classOf = (studentId: string): string => /^\d{4}-([1-3]-[1-4])-\d{2}$/.exec(studentId)?.[1] || "";

/** 시간표는 관리자가 모든 반을, 반장이 자기 반을 고칠 수 있습니다. */
const canEditTimetable = (me: Member, className: string): boolean =>
  me.role === "admin" || (me.role === "leader" && className !== "" && className === classOf(me.studentId));

async function manage(me: Member, action: string, input: Input, value: string | null = null, extra: Input = {}): Promise<string> {
  return await rpc("member_manage", {
    p_actor: me.id, p_action: action, p_target: text(input.targetUsername), p_value: value, ...extra,
  });
}

const actions: Record<string, Action> = {
  login: { open: true, always: true, run: (input, _me, request) => login(request, input) },

  signup: {
    open: true,
    async run(input, _me, request) {
      const username = text(input.username);
      if (!/^[가-힣A-Za-z0-9._ -]{2,30}$/.test(username)) {
        throw new UserError("아이디는 한글, 영문, 숫자, 공백, ., _, -를 사용해 2~30자로 입력해주세요.");
      }
      if (!text(input.studentId)) throw new UserError("학번을 입력해주세요.");
      const password = newPasswordOf(input.password);
      const email = emailOf(input);
      if (!await rpc("rate_hit", { p_key: `signup:${clientAddress(request)}`, p_limit: 60, p_seconds: 3600 })) {
        throw new UserError("요청이 너무 많아요. 잠시 후 다시 시도해주세요.", "RATE");
      }
      const member = await memberFields(await uploadSettings(), { username, studentId: text(input.studentId), role: "user" });
      const id = await createAccount();
      try {
        await rpc("member_signup", {
          p_id: id, p_member: member, p_email: email, p_secret: await passwordSecret(secret, password),
          p_proof: proofOf(input.emailProof),
        });
      } catch (error) {
        await removeAccount(id).catch((failure) => console.error("[member] 가입 실패 계정 정리:", failure));
        throw error;
      }
      return { message: "가입되었습니다. 로그인해주세요." };
    },
  },

  requestEmailCode: {
    open: true,
    async run(input, _me, request) {
      const purpose = purposeOf(input);
      const owner = await codeOwner(input, purpose);
      const email = emailOf(input);
      if (await rpc("member_email_used", { p_email: email, p_except: owner })) {
        throw new UserError("이미 다른 계정에서 쓰는 이메일이에요.");
      }
      const allowed = await rpc("rate_hit", { p_key: `code:${email}`, p_limit: 3, p_seconds: 3600 }) &&
        await rpc("rate_hit", { p_key: `code-from:${clientAddress(request)}`, p_limit: 60, p_seconds: 3600 });
      if (!allowed) throw new UserError("인증번호 요청이 너무 많아요. 한 시간 뒤에 다시 시도해주세요.", "RATE");

      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      await rpc("email_code_save", {
        p_email: email, p_purpose: purpose, p_user: owner, p_hash: await codeHash(secret, email, code),
      });
      const sent = await callScript(secret, { op: "code", to: email, code });
      if (sent.code === "QUOTA") {
        throw new UserError("오늘 보낼 수 있는 인증 메일을 모두 보냈어요. 내일 다시 시도해주세요.", "RATE");
      }
      if (!sent.success) throw new Error(`인증 메일: ${sent.message}`);
      return { message: "인증번호를 보냈어요. 메일함(스팸함 포함)을 확인해주세요." };
    },
  },

  verifyEmailCode: {
    open: true,
    async run(input) {
      const purpose = purposeOf(input);
      const owner = await codeOwner(input, purpose);
      const email = emailOf(input);
      if (!/^\d{6}$/.test(text(input.code))) throw new UserError("인증번호를 확인해주세요.");
      const result = await rpc("email_code_check", {
        p_email: email, p_purpose: purpose, p_user: owner, p_hash: await codeHash(secret, email, text(input.code)),
      });
      if (result.error) {
        throw new UserError({
          expired: "인증번호가 만료됐거나 요청하지 않았어요. 다시 받아주세요.",
          tries: "시도 횟수를 넘었어요. 인증번호를 다시 받아주세요.",
          wrong: "인증번호가 맞지 않아요.",
        }[result.error as "expired" | "tries" | "wrong"]);
      }
      return { emailProof: result.proof, message: "이메일이 인증됐어요." };
    },
  },

  updateEmail: {
    async run(input, me) {
      const email = emailOf(input);
      await rpc("member_update", { p_user: me.id, p_field: "email", p_value: email, p_proof: proofOf(input.emailProof) });
      return { email, message: "이메일을 변경했어요." };
    },
  },

  changePassword: {
    limit: [10, 600],
    async run(input, me) {
      const password = newPasswordOf(input.newPassword);
      const now = Date.now();
      await rpc("member_change_password", {
        p_user: me.id,
        p_old: await passwordSecret(secret, typeof input.oldPassword === "string" ? input.oldPassword : ""),
        p_new: await passwordSecret(secret, password),
        p_now: now,
      });
      return {
        message: "비밀번호를 변경했어요.",
        token: await loginToken(secret, me.username, TOKEN_TTL_SEC, now + 1),
      };
    },
  },

  logout: {
    always: true,
    async run(_input, me) {
      await rpc("member_sign_out", { p_user: me.id, p_now: Date.now() });
      return {};
    },
  },

  getMyInfo: {
    always: true,
    run: (_input, { id: _id, login: _login, ...info }) => Promise.resolve(info),
  },

  getDmSession: {
    always: true,
    limit: [30, 300],
    run: async (_input, me) => ({ username: me.username, tokenHash: await sessionTicket(me.login) }),
  },

  /** 예전 앱이 DM을 처음 보내기 전에 부릅니다. 지금은 모든 회원이 이미 준비되어 있습니다. */
  ensureDmPeer: {
    always: true,
    async run(input) {
      if (!await rpc("dm_find_member", { p_username: text(input.peerUsername) })) {
        throw new UserError("대화 상대 회원을 찾을 수 없어요.");
      }
      return { peerUsername: text(input.peerUsername) };
    },
  },

  updateStudentId: {
    limit: [5, 60],
    async run(input, me) {
      const studentId = text(input.studentId);
      await rpc("member_update", { p_user: me.id, p_field: "studentId", p_value: studentId });
      return { studentId };
    },
  },

  saveProfileImage: {
    async run(input, me) {
      const url = text(input.profileImageUrl);
      if (url) {
        const prefix = `https://res.cloudinary.com/${(await uploadSettings()).profile.cloud}/image/upload/`;
        const path = url.startsWith(prefix) ? url.slice(prefix.length).replace(/^v[0-9]+\//, "") : "";
        const folder = `${await uploadFolder("profile", me.username)}/`;
        if (url.length > 1000 || !path.startsWith(folder) || !/^[A-Za-z0-9_.%-]+$/.test(path.slice(folder.length))) {
          throw new UserError("본인이 올린 프로필 사진만 사용할 수 있어요.");
        }
      }
      await rpc("member_update", { p_user: me.id, p_field: "image", p_value: url });
      return { profileImageUrl: url };
    },
  },

  getUploadSignature: {
    limit: [20, 3600],
    async run(input, me) {
      const purpose = text(input.purpose) || "board";
      if (purpose !== "board" && purpose !== "profile" && purpose !== "dm") throw new UserError("업로드 용도가 올바르지 않아요.");
      if (purpose !== "profile" && me.muted) throw new UserError("작성 금지 상태예요.", "MUTED");
      const { cloud, key, secret: apiSecret } = (await uploadSettings())[purpose];
      const folder = await uploadFolder(purpose, me.username);
      // Cloudinary는 한글·오피스 같은 일반 파일의 확장자를 저장 이름에서만 가져옵니다.
      // 붙이지 않으면 받은 파일이 확장자 없이 저장되어 열리지 않습니다.
      const extension = (/\.([A-Za-z0-9]{1,8})$/.exec(text(input.fileName)) || ["", ""])[1].toLowerCase();
      const publicId = crypto.randomUUID() + (purpose !== "profile" && RAW_EXTENSIONS.includes(extension) ? `.${extension}` : "");
      const timestamp = Math.floor(Date.now() / 1000);
      const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(
        `folder=${folder}&overwrite=false&public_id=${publicId}&timestamp=${timestamp}${apiSecret}`,
      ));
      return {
        cloud, apiKey: key, timestamp, folder, publicId, overwrite: false,
        signature: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
        resourceType: purpose === "profile" ? "image" : "auto",
      };
    },
  },

  // ── 회원 관리 (관리자) ──

  setRole: { run: async (input, me) => (await manage(me, "role", input, text(input.newRole)), {}) },
  setMuted: { run: async (input, me) => (await manage(me, "muted", input, String(text(input.muted) === "true" || input.muted === true)), {}) },
  setStudentId: {
    async run(input, me) {
      const studentId = text(input.studentId);
      await manage(me, "studentId", input, studentId);
      return { studentId };
    },
  },
  resetPassword: {
    async run(input, me) {
      const password = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      await manage(me, "password", input, null, { p_secret: await passwordSecret(secret, password), p_now: Date.now() });
      return { message: `임시 비밀번호: ${password} (로그인 후 즉시 변경해주세요.)` };
    },
  },
  kickUser: { run: async (input, me) => (await removeAccount(await manage(me, "kick", input)), {}) },

  /** 반별 시간표. className이 없으면 내 학번의 반입니다. */
  timetable: {
    async run(input, me) {
      const mine = classOf(me.studentId), canChoose = !mine || me.role === "admin" || me.role === "teacher";
      const className = canChoose && text(input.className) || mine;
      if (className && !/^[1-3]-[1-4]$/.test(className)) throw new UserError("없는 반이에요.");
      const info = { mine, className, canChoose, canEdit: canEditTimetable(me, className), needId: !mine && me.role !== "admin" && me.role !== "teacher" };
      if (!className) return info;
      try {
        const table = await openTimetable(className, me.role === "admin");
        return { ...info, ...table, ...(me.role === "admin" ? { sheetUrl: await sheetUrl(className) } : {}) };
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        return { ...info, error: error.message }; // 반을 고르는 칸은 그대로 보여 줘야 합니다.
      }
    },
  },
  saveTimetable: {
    limit: [30, 600],
    async run(input, me) {
      const className = text(input.className);
      if (!canEditTimetable(me, className)) throw new UserError("시간표는 우리 반 반장과 관리자만 고칠 수 있어요.");
      return { ...await saveTimetable(className, input.changes, me.role === "admin") };
    },
  },

  /** 드라이브에 올린 앱의 버전 */
  appVersion: { run: async () => ({ version: await latestApp() }) },

  // ── 이스터에그 ──

  eggSubmitScore: {
    limit: [120, 600],
    async run(input, me) {
      const id = text(input.eggId);
      const score = Number(input.score);
      if (!Object.hasOwn(EGGS, id) || !Number.isFinite(score) || score < 0) {
        throw new UserError("점수 정보가 올바르지 않아요.");
      }
      const saved = Math.min(Math.floor(score), EGGS[id].max);
      const result = await rpc("egg_play", { p_user: me.id, p_egg: id, p_score: saved,
        p_key: text(input.key).slice(0, 40) || null, p_stars: starsOf(id, saved) });
      return { ...result, score: result.best, stars: starsOf(id, result.best) };
    },
  },
  eggMyProgress: {
    async run(_input, me) {
      const scores = await rpc("egg_progress", { p_user: me.id });
      return {
        bought: scores.bought, titles: scores.titles,
        eggs: Object.entries(EGGS).map(([id, { name, goals }]) => ({
          id, name, goals, found: id in scores, score: scores[id] || 0,
          total: scores[`${id}.total`] || 0, stars: starsOf(id, scores[id] || 0), wallet: scores[`${id}.stars`] || 0,
          items: Object.entries(ITEMS).filter(([item]) => item.startsWith(`${id}-`))
            .map(([item, cost]) => ({ id: item, cost, count: scores[`${item}.item`] || 0 })),
        })),
      };
    },
  },
  /** 그 게임에서 모은 별로 아이템을 하나 삽니다. key가 같은 요청은 한 번만 처리합니다. */
  eggBuyItem: {
    limit: [60, 600],
    async run(input, me) {
      const id = text(input.itemId), key = text(input.key).slice(0, 40);
      if (!Object.hasOwn(ITEMS, id) || !key) throw new UserError("없는 아이템이에요.");
      const result = await rpc("egg_buy", { p_user: me.id, p_egg: id.split("-")[0], p_item: id, p_cost: ITEMS[id], p_key: key });
      if (!result.ok) throw new UserError(result.count >= 99 ? "한 아이템은 99개까지 가질 수 있어요." : "별이 모자라요.");
      return { wallet: result.wallet, count: result.count, bought: result.bought };
    },
  },
  eggUseItem: {
    limit: [200, 600],
    async run(input, me) {
      const id = text(input.itemId), key = text(input.key).slice(0, 40);
      if (!Object.hasOwn(ITEMS, id) || !key) throw new UserError("없는 아이템이에요.");
      await rpc("egg_use", { p_user: me.id, p_item: id, p_key: key });
      return {};
    },
  },
  /** 이름 앞에 붙일 칭호를 고릅니다. 조건을 채운 칭호만 3개까지 됩니다. */
  eggSetTitles: {
    limit: [60, 600],
    async run(input, me) {
      const titles = Array.isArray(input.titles) ? [...new Set(input.titles.map(text))] : [];
      if (titles.length > 3) throw new UserError("칭호는 3개까지 고를 수 있어요.");
      const scores = await rpc("egg_progress", { p_user: me.id });
      if (!titles.every((title) => earned(title, scores))) throw new UserError("아직 받지 못한 칭호예요.");
      await rpc("egg_set_titles", { p_user: me.id, p_titles: titles });
      return { titles };
    },
  },
  /** eggId가 있으면 그 게임의 최고 점수 순위(total이 true면 총점 순위), 없고 exp가 true면 경험치 순위. week가 true면 이번 주 기록만 봅니다. */
  eggLeaderboard: {
    async run(input, me) {
      const id = text(input.eggId);
      if (id && !Object.hasOwn(EGGS, id)) throw new UserError("없는 이스터에그예요.");
      return await rpc("egg_ranking", {
        p_user: me.id, p_egg: id || null, p_week: input.week === true, p_goals: EGG_GOALS,
        p_total: input.total === true, p_exp: input.exp === true,
        p_limit: Math.max(1, Math.min(20, Math.floor(Number(input.limit)) || 5)),
      });
    },
  },
};

async function handle(request: Request, input: Input): Promise<Record<string, unknown>> {
  const name = text(input.action);
  if (!name) return { success: false }; // 로그인 화면이 함수를 미리 깨울 때
  const action = Object.hasOwn(actions, name) ? actions[name] : null;
  if (!action) throw new UserError("지원하지 않는 요청이에요. 페이지를 새로고침하거나 앱을 업데이트해주세요.", "ACTION");
  if (!action.always) await requireMoved();
  const me = action.open ? {} as Member : await authenticate(input, name, action.limit || [60, 60]);
  return { success: true, ...await action.run(input, me, request) };
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.headers.has("x-bridge-signature")) return await bridge(request);

  // 주소(Origin)가 없는 요청은 예전 앱의 요청을 넘겨주는 Apps Script에서 옵니다.
  const origin = request.headers.get("Origin") || "";
  const headers = corsHeaders(origin);
  const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST" || (origin && !isAllowedOrigin(origin))) return reply(403, { success: false });
  try {
    if (secret.length < 32) throw new Error("DM_BRIDGE_SECRET(32자 이상)이 없습니다.");
    const input = await request.json().catch(() => null);
    return reply(200, await handle(request, input && typeof input === "object" ? input : {}));
  } catch (error) {
    if (error instanceof UserError) return reply(200, { success: false, message: error.message, code: error.code });
    console.error("[member]", error instanceof Error ? error.message : error);
    return reply(200, { success: false, message: "서버에서 요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요." });
  }
});
