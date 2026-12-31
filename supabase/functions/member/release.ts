// 드라이브에 올린 앱(APK)의 버전. 앱의 홈 화면이 설치된 버전과 비교해 업데이트를 안내합니다.
//
// 폴더 목록과 파일은 Google Drive API로 읽습니다. 앱을 빌드할 때 APK 안에 넣은 version.json으로 버전을 알 수 있어서,
// 파일 이름이 늘 app-release.apk여도 됩니다. 결과는 server_settings의 app_release에 적어 두고, 읽지 못한 이유도 거기에 남깁니다.
import { accessToken, forgetToken, serviceAccount } from "../_shared/google.ts";
import { rpc } from "./common.ts";

const FOLDER = "1YhU8LICXZA2sjI2C_dniD297dgKX7vcf"; // index.html의 내려받기 링크와 같은 폴더
const SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const VERSION_FILE = "assets/public/version.json";
const CHECK_MS = 10 * 60000;
const MAX_SIZE = 60 * 1024 * 1024;

type File = { id: string; name: string; size?: string; md5Checksum?: string };
// files: 이미 읽은 파일의 버전 { md5: 버전 }. 과학구리 앱이 아니면 빈 글자입니다.
type Saved = { version: string; checkedAt: number; files: Record<string, string>; error?: string };

async function drive(path: string, params: Record<string, string>): Promise<Response> {
  const response = await fetch(`https://www.googleapis.com/drive/v3/${path}?${new URLSearchParams(params)}`, {
    headers: { "Authorization": `Bearer ${await accessToken(SCOPE)}` },
    signal: AbortSignal.timeout(30000),
  });
  if (response.ok) return response;
  if (response.status === 401) forgetToken(SCOPE);
  const result = await response.json().catch(() => ({}));
  throw new Error(`드라이브 ${response.status}: ${result.error?.message || ""}`);
}

/** APK(zip)에서 글자 파일 하나를 꺼냅니다. 없으면 null입니다. */
async function unzip(data: Uint8Array<ArrayBuffer>, name: string): Promise<string | null> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const short = (at: number) => view.getUint16(at, true), long = (at: number) => view.getUint32(at, true);
  let end = data.length - 22;
  while (end >= 0 && long(end) !== 0x06054b50) end--;
  if (end < 0) return null;
  let entry = long(end + 16);
  for (let left = short(end + 10); left > 0; left--) {
    const size = short(entry + 28);
    if (new TextDecoder().decode(data.subarray(entry + 46, entry + 46 + size)) === name) {
      const local = long(entry + 42);
      const start = local + 30 + short(local + 26) + short(local + 28);
      const stream = new Blob([data.subarray(start, start + long(entry + 20))]).stream();
      return await new Response(short(entry + 10) === 8 ? stream.pipeThrough(new DecompressionStream("deflate-raw")) : stream).text();
    }
    entry += 46 + size + short(entry + 30) + short(entry + 32);
  }
  return null;
}

async function versionOf(file: File): Promise<string> {
  if (Number(file.size) > MAX_SIZE) return "";
  const data = new Uint8Array(await (await drive(`files/${file.id}`, { alt: "media" })).arrayBuffer());
  const text = await unzip(data, VERSION_FILE);
  const version = text && String(JSON.parse(text).version);
  return version && /^\d+(\.\d+){2}$/.test(version) ? version : "";
}

const isNewer = (a: string, b: string): boolean => {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  const at = left.findIndex((part, i) => part !== (right[i] || 0));
  return at >= 0 && left[at] > (right[at] || 0);
};

async function check(saved: Saved): Promise<Saved> {
  const { files } = await (await drive("files", {
    q: `'${FOLDER}' in parents and trashed = false`, orderBy: "modifiedTime desc", pageSize: "20",
    fields: "files(id,name,size,md5Checksum)", supportsAllDrives: "true", includeItemsFromAllDrives: "true",
  })).json() as { files: File[] };
  const apps = files.filter((file) => /\.apk$/i.test(file.name) && file.md5Checksum).slice(0, 5);
  if (!apps.length) throw new Error(`폴더에서 APK를 찾지 못했습니다. 올려 두었다면 폴더를 ${serviceAccount().client_email}에게 '뷰어'로 공유하세요.`);
  const read: Record<string, string> = {};
  for (const file of apps) read[file.md5Checksum!] = saved.files[file.md5Checksum!] ?? await versionOf(file);
  const version = Object.values(read).filter(Boolean).reduce((best, item) => isNewer(item, best) ? item : best, "0.0.0");
  return { version: version === "0.0.0" ? "" : version, checkedAt: Date.now(), files: read };
}

let checking: Promise<string> | null = null;

/** 드라이브에 있는 앱의 가장 높은 버전. 모르면 빈 글자입니다. 10분에 한 번만 드라이브를 봅니다. */
export function latestApp(): Promise<string> {
  checking ??= (async () => {
    const saved: Saved = { version: "", checkedAt: 0, files: {}, ...JSON.parse(await rpc("server_setting_get", { p_key: "app_release" }) || "{}") };
    if (Date.now() - saved.checkedAt < CHECK_MS) return saved.version;
    const result = await check(saved).catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error("[member] 앱 버전 확인 실패:", reason);
      return { ...saved, checkedAt: Date.now(), error: reason };
    });
    await rpc("server_setting_set", { p_key: "app_release", p_value: JSON.stringify(result) });
    return result.version;
  })().finally(() => { checking = null; });
  return checking;
}
