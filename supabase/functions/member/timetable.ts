// 반별 시간표. 반마다 하나씩 있는 구글 스프레드시트의 첫 번째 탭을 읽고, 반장과 관리자가 고친 칸을 거기에 적습니다.
//
// 파일 이름이 반 이름(1-1 ~ 3-4)입니다. 1-3 파일이 든 폴더에서 이름으로 찾으므로, 복제해서 이름만 바꾸면 됩니다.
// 탭의 모양: 요일(월~금)이 적힌 줄이 하나 있고, 그 아래 줄마다 한 교시입니다. '시간'과 '교시' 칸은 있으면 함께 보여 줍니다.
// 서비스 계정(FIREBASE_SERVICE_ACCOUNT)으로 읽고 쓰므로 Google Sheets API를 켜고, 폴더를 그 계정에게 편집자로 공유해야 합니다.
import { callGoogle, GoogleError, readDrive, serviceAccount } from "../_shared/google.ts";
import { rpc, UserError } from "./common.ts";

const FIRST = { className: "1-3", id: "1805dauCoh0LrNuDFR2fAf-TvBS_shl-QkwcdJCu2f4k" }; // 이 파일이 든 폴더에서 다른 반을 찾습니다.
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const DAYS = ["월", "화", "수", "목", "금", "토"];
const CACHE_MS = 60000; // 시트를 직접 고치면 1분 안에 보입니다.
const FILES_MS = 10 * 60000;
const MAX_LENGTH = 40;

type Period = { row: number; label: string; time: string; subjects: string[] };
export type Timetable = { days: string[]; periods: Period[] };
type Layout = Timetable & { columns: number[] }; // 요일마다 시트의 몇 번째 칸인지

const setting = async (key: string) => JSON.parse(await rpc("server_setting_get", { p_key: key }) || "null");
const remember = (key: string, value: unknown) => rpc("server_setting_set", { p_key: key, p_value: JSON.stringify(value) });

const missing = (className: string, isAdmin: boolean) =>
  new UserError(`${className.replace("-", "학년 ")}반 시간표가 아직 없어요.` + (isAdmin
    ? ` '1-3' 파일과 같은 폴더에 '${className}'이라는 이름으로 만들고, 그 폴더를 ${serviceAccount().client_email}에게 '편집자'로 공유해주세요.`
    : ""), "MISSING");

/** 반 이름으로 스프레드시트를 찾습니다. 폴더는 10분에 한 번, 찾는 반이 없으면 1분에 한 번 다시 봅니다. */
async function fileOf(className: string, isAdmin: boolean): Promise<string> {
  let saved = await setting("timetable_files") as { at: number; files: Record<string, string> } | null;
  if (!saved || Date.now() - saved.at > (saved.files[className] ? FILES_MS : CACHE_MS)) {
    const files: Record<string, string> = {};
    const { parents } = await (await readDrive(`files/${FIRST.id}`, { fields: "parents" })).json() as { parents?: string[] };
    if (parents?.length) { // 폴더를 공유하지 않았으면 보이지 않습니다.
      const found = await (await readDrive("files", {
        q: `'${parents[0]}' in parents and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`,
        orderBy: "createdTime", pageSize: "100", fields: "files(id,name)", includeItemsFromAllDrives: "true",
      })).json() as { files: { id: string; name: string }[] };
      for (const { id, name } of found.files) if (/^[1-3]-[1-4]$/.test(name.trim())) files[name.trim()] ??= id;
    }
    files[FIRST.className] = FIRST.id;
    saved = { at: Date.now(), files };
    await remember("timetable_files", saved);
  }
  if (!saved.files[className]) throw missing(className, isAdmin);
  return saved.files[className];
}

const sheets = async (file: string, path: string, params: Record<string, string> = {}, body?: unknown) =>
  await (await callGoogle(SCOPE, `https://sheets.googleapis.com/v4/spreadsheets/${file}/values${path}`, params, body)).json();

/** 시트의 내용에서 요일 줄을 찾아 교시별로 정리합니다. */
function arrange(rows: string[][]): Layout {
  const head = rows.findIndex((row) => row.some((cell) => cell.trim() === "월"));
  if (head < 0) return { days: [], periods: [], columns: [] };
  const titles = rows[head].map((cell) => cell.trim());
  const days = DAYS.filter((day) => titles.includes(day));
  const columns = days.map((day) => titles.indexOf(day));
  const time = titles.indexOf("시간");
  let label = titles.findIndex((title) => title === "구분" || title === "교시");
  if (label < 0) label = titles.findIndex((_, i) => i !== time && !columns.includes(i));
  const at = (row: string[], i: number) => (row[i] ?? "").trim();
  const periods = rows.slice(head + 1).map((row, i) => ({
    row: head + 2 + i, label: at(row, label).replace(/^\d+$/, "$&교시"), time: at(row, time), subjects: columns.map((column) => at(row, column)),
  })).filter((period) => period.label || period.time || period.subjects.some(Boolean));
  return { days, periods, columns };
}

/** 탭 이름을 적지 않으면 첫 번째 탭입니다. */
async function read(file: string): Promise<Layout> {
  const { values } = await sheets(file, "/A1:L40") as { values?: unknown[][] };
  return arrange((values || []).map((row) => row.map(String)));
}

/** 구글 오류를 화면에 보여 줄 문구로 바꿉니다. 설정이 필요한 문제는 관리자에게만 이유를 보여 줍니다. */
function explain(error: unknown, isAdmin: boolean): UserError {
  if (error instanceof UserError) return error;
  const reason = error instanceof Error ? error.message : String(error);
  console.error("[member] 시간표:", reason);
  const status = error instanceof GoogleError ? error.status : 0;
  const locked = /protected/i.test(reason), denied = locked || (status === 403 && /permission/i.test(reason));
  if (!isAdmin) return new UserError(denied ? "아직 시트에 저장할 수 없어요. 관리자에게 알려 주세요." : "시간표에 연결하지 못했어요. 잠시 후 다시 시도해주세요.");
  const { client_email } = serviceAccount();
  return new UserError("시트에 연결하지 못했어요. " + (locked
    ? "첫 번째 탭이 보호되어 있어요. 시트의 데이터 > 시트 및 범위 보호에서 보호를 지워주세요."
    : denied ? `시간표 폴더를 ${client_email}에게 '편집자'로 공유해주세요.` : reason));
}

const plain = ({ days, periods }: Layout): Timetable => ({ days, periods });
const opening = new Map<string, Promise<Timetable>>(); // 여러 명이 한꺼번에 열어도 시트는 한 번만 읽습니다.

/** 1분 안에 읽은 것이 있으면 그것을, 없으면 시트를 읽습니다. 시트가 잠깐 안 되면 마지막으로 읽은 것을 보여 줍니다. */
export function openTimetable(className: string, isAdmin: boolean): Promise<Timetable> {
  const key = `${className}:${isAdmin}`;
  const task = opening.get(key) || load(className, isAdmin).finally(() => opening.delete(key));
  opening.set(key, task);
  return task;
}

async function load(className: string, isAdmin: boolean): Promise<Timetable> {
  const key = `timetable:${className}`, saved = await setting(key) as { at: number; table: Timetable } | null;
  if (saved && Date.now() - saved.at < CACHE_MS) return saved.table;
  try {
    const table = plain(await read(await fileOf(className, isAdmin)));
    await remember(key, { at: Date.now(), table });
    return table;
  } catch (error) {
    const reason = explain(error, isAdmin);
    if (saved && reason.code !== "MISSING") return saved.table;
    throw reason;
  }
}

/** 고친 칸만 시트에 적습니다. changes: [{ row, day, value }] */
export async function saveTimetable(className: string, changes: unknown, isAdmin: boolean): Promise<Timetable> {
  if (!Array.isArray(changes) || !changes.length || changes.length > 200) throw new UserError("고친 내용이 없어요.");
  try {
    const file = await fileOf(className, isAdmin);
    const layout = await read(file); // 그 사이 시트의 모양이 바뀌었을 수 있어 새로 읽고 확인합니다.
    const data = changes.map(({ row, day, value }: Record<string, unknown>) => {
      const period = layout.periods.find((item) => item.row === row), index = layout.days.indexOf(String(day));
      const subject = String(value ?? "").replace(/\s+/g, " ").trim();
      if (!period || index < 0) throw new UserError("시트의 모양이 바뀌었어요. 새로고침한 뒤 다시 고쳐주세요.");
      if (subject.length > MAX_LENGTH) throw new UserError(`한 칸에는 ${MAX_LENGTH}자까지 쓸 수 있어요.`);
      period.subjects[index] = subject;
      return { range: `${String.fromCharCode(65 + layout.columns[index])}${row}`, values: [[subject]] };
    });
    await sheets(file, ":batchUpdate", {}, { valueInputOption: "RAW", data }); // RAW: 적은 글자 그대로. 수식으로 바뀌지 않습니다.
    await remember(`timetable:${className}`, { at: Date.now(), table: plain(layout) });
    return plain(layout);
  } catch (error) {
    throw explain(error, isAdmin);
  }
}

/** 관리자가 시트를 바로 열 수 있는 주소. 모르면 빈 글자입니다. */
export async function sheetUrl(className: string): Promise<string> {
  const saved = await setting("timetable_files") as { files: Record<string, string> } | null;
  return saved?.files[className] ? `https://docs.google.com/spreadsheets/d/${saved.files[className]}/edit` : "";
}
