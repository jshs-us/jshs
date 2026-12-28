// 과학구리 Google Apps Script
//
// 회원·DM·게시판은 모두 Supabase에 있고, 여기서는 구글에서만 할 수 있는 일을 합니다.
//   1. 인증 메일과 안내 메일 보내기
//   2. 오래된 DM을 시트에 보관하기 (DmArchive.gs)
//   3. 매일 새벽 회원 명단 백업과 미접속 계정 안내
//   4. 업데이트하지 않은 예전 앱의 요청을 Supabase로 넘겨주기
//
// 스크립트 속성
//   SUPABASE_URL      예: https://xxxx.supabase.co
//   DM_BRIDGE_SECRET  Supabase Edge Functions > Secrets에 같은 이름으로 넣은 값
//   CLOUDINARY_*      파일 업로드 설정. 바꿨다면 updateUploadSettings를 실행하세요.

const SCRIPT_VERSION = 3; // supabase/functions/member/bridge.ts의 SCRIPT_VERSION과 같아야 합니다.
const APP_DB_SPREADSHEET_ID = '1YKZiIhG2btyLzf49e10yl3HjpDhNi-wtZ2b1kSC9G4c';
const BACKUP_SHEET = '회원 백업';
const BACKUP_COLUMNS = [
  ['username', '아이디'], ['studentId', '학번'], ['role', '권한'], ['muted', '작성금지'], ['founder', '최초관리자'],
  ['email', '이메일'], ['joinedAt', '가입일'], ['lastLoginAt', '최근 접속'], ['image', '프로필 사진'],
  ['eggs', '이스터에그'], ['sealed', '비밀번호(암호화됨)']
];

function doPost(e) {
  const parameter = e && e.parameter || {};
  if (parameter.bridge === 'archive') return handleDmArchive_(e); // DmArchive.gs
  if (parameter.bridge === 'member') return handleMemberBridge_(e);
  return forwardOldClient_(parameter);
}

function nowIso_() {
  return new Date().toISOString();
}

// ── 예전 앱 ──────────────────────────────────────────────────────────

/** 예전 앱과 새로고침하지 않은 화면은 계속 이 주소로 요청합니다. 그대로 넘기고 답을 돌려줍니다. */
function forwardOldClient_(parameter) {
  try {
    const response = UrlFetchApp.fetch(supabase_().url + '/functions/v1/member', {
      method: 'post', contentType: 'application/json', headers: {}, payload: JSON.stringify(parameter), muteHttpExceptions: true
    });
    const result = JSON.parse(response.getContentText());
    return jsonOutput_(result);
  } catch (error) {
    console.error('[예전 앱 요청] ' + (error && error.message || error));
    return jsonOutput_({ success: false, message: '서버에 연결하지 못했어요. 잠시 후 다시 시도해주세요.' });
  }
}

// ── Supabase가 보내는 요청 (인증 메일) ───────────────────────────────

function handleMemberBridge_(e) {
  let result;
  try {
    const body = e.postData && e.postData.contents || '';
    if (!validSignature_(e.parameter, 'member', body)) {
      result = { success: false, message: '서명이 맞지 않아요.' };
    } else {
      const payload = JSON.parse(body);
      result = payload.op === 'version' ? { success: true, version: SCRIPT_VERSION }
        : payload.op === 'code' ? sendCodeMail_(String(payload.to), String(payload.code))
        : { success: false, message: '지원하지 않는 요청이에요.' };
    }
  } catch (error) {
    console.error('[인증 메일] ' + (error && error.stack || error));
    result = { success: false, message: String(error && error.message || error) };
  }
  return jsonOutput_(result);
}

function sendCodeMail_(to, code) {
  if (MailApp.getRemainingDailyQuota() < 1) return { success: false, code: 'QUOTA' };
  MailApp.sendEmail({
    to: to,
    name: '과학구리',
    subject: '[과학구리] 이메일 인증번호 ' + code,
    htmlBody: '<div style="font-family:sans-serif"><p>인증번호는 <b style="font-size:22px;letter-spacing:3px">' +
      code + '</b> 입니다.</p><p>10분 안에 입력해주세요. 본인이 요청하지 않았다면 이 메일을 무시하세요.</p></div>'
  });
  return { success: true };
}

// ── 서명 (hexText_, jsonOutput_은 DmArchive.gs에 있습니다) ───────────

function supabase_() {
  const properties = PropertiesService.getScriptProperties();
  const url = String(properties.getProperty('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const secret = String(properties.getProperty('DM_BRIDGE_SECRET') || '').trim();
  if (!url || secret.length < 32) throw new Error('스크립트 속성에 SUPABASE_URL과 DM_BRIDGE_SECRET이 필요해요.');
  return { url: url, secret: secret };
}

function signature_(text) {
  return hexText_(Utilities.computeHmacSha256Signature(text, supabase_().secret, Utilities.Charset.UTF_8));
}

/** Supabase가 보낸 요청인지 확인합니다. 용도(purpose)마다 서명이 달라 다른 요청에 다시 쓸 수 없습니다. */
function validSignature_(parameter, purpose, body) {
  const timestamp = String(parameter.ts || '');
  const given = String(parameter.sig || '');
  if (!/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(given)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 120) return false;
  const expected = signature_(purpose + '.' + timestamp + '.' + body);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return difference === 0;
}

function callMember_(payload) {
  const config = supabase_();
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = UrlFetchApp.fetch(config.url + '/functions/v1/member', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signature_('bridge.' + timestamp + '.' + body) },
    payload: body,
    muteHttpExceptions: true
  });
  let result = null;
  try { result = JSON.parse(response.getContentText()); } catch (error) { /* 아래에서 처리 */ }
  if (!result || !result.success) {
    throw new Error(result && result.message || (response.getResponseCode() === 404
      ? 'Supabase에 member 함수가 배포되지 않았어요.'
      : 'Supabase에 연결하지 못했어요. (HTTP ' + response.getResponseCode() + ')'));
  }
  return result;
}

// ── 매일 새벽: 회원 명단 백업, 미접속 계정 안내 ──────────────────────

/** 매일 새벽 3시에 실행되도록 예약합니다. 여러 번 실행해도 하나만 남습니다. */
function setupInactivityMaintenance() {
  const handler = 'runInactivityAccountMaintenance';
  const triggers = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === handler;
  });
  if (triggers.length === 1) return '매일 점검이 이미 예약되어 있어요.';
  triggers.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  ScriptApp.newTrigger(handler).timeBased().everyDays(1).atHour(3).create();
  return '매일 새벽 3시 점검을 예약했어요.';
}

function runInactivityAccountMaintenance() {
  const day = callMember_({ op: 'daily' });
  if (!day.moved) return '아직 회원을 옮기지 않았어요. moveMembersToSupabase를 먼저 실행하세요.';
  let sent = 0;
  day.notices.forEach(function (member) {
    if (MailApp.getRemainingDailyQuota() <= 20) return; // 가입 인증 메일을 보낼 몫은 남겨 두고, 나머지는 내일 보냅니다.
    try {
      sendInactivityNotice_(member.email, member.stage);
      callMember_({ op: 'noticed', items: [{ id: member.id, stage: member.stage }] });
      sent++;
    } catch (error) {
      console.error('[미접속 안내] ' + member.username + ': ' + (error && error.message || error));
    }
  });
  const count = backupMembers();
  const message = '매일 점검 완료: 백업 ' + count + '명, 안내 메일 ' + sent + '건, 계정 삭제 ' + day.removed + '건';
  console.log(message);
  return message;
}

function sendInactivityNotice_(email, months) {
  const last = months >= 5;
  const body = last
    ? '5개월 이상 접속하지 않아 계정 삭제 예정임을 안내드립니다. 마지막 접속일로부터 6개월이 지나면 계정이 삭제됩니다. 계정을 유지하려면 그 전에 로그인해주세요.'
    : '3개월 이상 접속하지 않아 장기 미접속 계정임을 안내드립니다. 마지막 접속일로부터 6개월 동안 접속하지 않으면 계정이 삭제됩니다. 계정을 계속 이용하려면 로그인해주세요.';
  MailApp.sendEmail({
    to: email,
    name: '과학구리',
    subject: last ? '[과학구리] 1개월 내 계정 삭제 예정 안내' : '[과학구리] 장기 미접속 계정 안내',
    body: body,
    htmlBody: '<div style="font-family:sans-serif"><p>' + body + '</p></div>'
  });
}

/** Supabase의 회원을 '회원 백업' 탭에 적습니다. 이 탭을 고쳐도 사이트에는 반영되지 않습니다. */
function backupMembers() {
  const rows = callMember_({ op: 'export' }).rows;
  const ss = SpreadsheetApp.openById(APP_DB_SPREADSHEET_ID);
  const sheet = ss.getSheetByName(BACKUP_SHEET) || ss.insertSheet(BACKUP_SHEET);
  const before = Math.max(0, sheet.getLastRow() - 1);
  // 데이터베이스에 문제가 생겼을 때 멀쩡한 백업을 덮어쓰지 않습니다.
  if (!rows.length || rows.length < before / 2) {
    throw new Error('회원이 ' + before + '명에서 ' + rows.length + '명으로 크게 줄어 백업을 덮어쓰지 않았어요. 정상이라면 "' +
      BACKUP_SHEET + '" 탭의 이름을 바꾸고 다시 실행하세요.');
  }
  const values = [BACKUP_COLUMNS.map(function (column) { return column[1]; })].concat(rows.map(function (row) {
    return BACKUP_COLUMNS.map(function (column) {
      const value = row[column[0]];
      return value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    });
  }));
  const extra = before - rows.length;
  if (extra > 0) for (let i = 0; i < extra; i++) values.push(BACKUP_COLUMNS.map(function () { return ''; }));
  const missing = values.length - sheet.getMaxRows();
  if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);
  sheet.getRange(1, 1, values.length, BACKUP_COLUMNS.length).setNumberFormat('@').setValues(values);
  SpreadsheetApp.flush();
  return rows.length;
}

// ── 편집기에서 직접 실행하는 함수 ────────────────────────────────────

/**
 * '회원' 탭과 '이스터에그기록' 탭을 Supabase로 옮깁니다. 옮긴 뒤 시트와 하나씩 비교해서 모두 같을 때만
 * Supabase를 원본으로 바꿉니다. 중간에 멈추면 다시 실행하면 되고, 시트의 내용은 지우지 않습니다.
 */
function moveMembersToSupabase() {
  const properties = PropertiesService.getScriptProperties();
  if (callMember_({ op: 'start', pepper: properties.getProperty('PASSWORD_PEPPER') || '', cloudinary: cloudinarySettings_() }).moved) {
    return report_('이미 옮겼어요. 지금은 Supabase가 회원의 원본입니다.');
  }
  const members = readSheetMembers_();
  if (!members.length) throw new Error("'회원' 탭에서 회원을 찾지 못했어요.");
  importMembers_(members, false);

  const saved = {};
  callMember_({ op: 'export' }).rows.forEach(function (row) { saved[nameKey_(row.username)] = row; });
  const different = [];
  members.forEach(function (member) {
    const row = saved[nameKey_(member.username)];
    ['studentId', 'role', 'muted', 'founder', 'email', 'eggs'].forEach(function (key) {
      if (!row || eggText_(row[key]) !== eggText_(member[key])) different.push(member.username + '(' + key + ')');
    });
  });
  if (different.length) throw new Error('옮긴 내용이 시트와 달라 멈췄어요: ' + different.slice(0, 20).join(', '));

  const deleted = properties.getKeys().filter(function (key) { return key.indexOf('dmdel:') === 0; });
  const result = callMember_({
    op: 'finish',
    usernames: members.map(function (member) { return member.username; }),
    removed: deleted.map(function (key) { return key.slice(6); })
  });
  const noPassword = members.filter(function (member) { return !saved[nameKey_(member.username)].sealed; });
  const lines = ['회원 ' + members.length + '명을 모두 옮기고 시트와 같은 것을 확인했어요.'];
  if (noPassword.length) {
    lines.push('비밀번호를 옮기지 못한 회원(관리자가 비밀번호 초기화 필요): ' + noPassword.map(function (m) { return m.username; }).join(', '));
  }
  if (result.extra.length) lines.push("'회원' 탭에는 없고 Supabase에만 있는 회원: " + result.extra.join(', '));
  try {
    lines.push(setupInactivityMaintenance());
    lines.push('백업 ' + backupMembers() + '명 저장');
  } catch (error) {
    lines.push('회원은 옮겼지만 백업 준비에 실패했어요. runInactivityAccountMaintenance를 실행해보세요: ' + (error && error.message || error));
  }
  return report_(lines.join('\n'));
}

/** Supabase의 데이터가 사라졌을 때, '회원 백업' 탭으로 회원을 되살립니다. 이미 있는 회원은 건드리지 않습니다. */
function restoreMembersFromBackup() {
  const sheet = SpreadsheetApp.openById(APP_DB_SPREADSHEET_ID).getSheetByName(BACKUP_SHEET);
  const members = readRows_(sheet).filter(function (row) { return row['아이디']; }).map(function (row) {
    const member = {};
    BACKUP_COLUMNS.forEach(function (column) { member[column[0]] = String(row[column[1]] == null ? '' : row[column[1]]); });
    member.muted = member.muted === 'true';
    member.founder = member.founder === 'true';
    member.eggs = JSON.parse(member.eggs || '{}');
    return member;
  });
  if (!members.length) throw new Error("'" + BACKUP_SHEET + "' 탭에 회원이 없어요.");
  callMember_({
    op: 'start', restore: true, cloudinary: cloudinarySettings_(),
    pepper: PropertiesService.getScriptProperties().getProperty('PASSWORD_PEPPER') || ''
  });
  const count = importMembers_(members, true);
  callMember_({ op: 'finish', usernames: members.map(function (member) { return member.username; }) });
  return report_('백업의 회원 ' + members.length + '명 중 없어진 ' + count + '명을 되살렸어요.');
}

/** 관리자도 로그인하지 못할 때 씁니다. 스크립트 속성 RESET_MEMBER_USERNAME, RESET_MEMBER_TEMP_PASSWORD를 먼저 넣으세요. */
function resetMemberPasswordFromEditor() {
  const properties = PropertiesService.getScriptProperties();
  callMember_({
    op: 'password',
    username: String(properties.getProperty('RESET_MEMBER_USERNAME') || '').trim(),
    password: String(properties.getProperty('RESET_MEMBER_TEMP_PASSWORD') || '')
  });
  properties.deleteProperty('RESET_MEMBER_USERNAME');
  properties.deleteProperty('RESET_MEMBER_TEMP_PASSWORD');
  return report_('임시 비밀번호를 설정하고 기존 로그인을 모두 끊었어요.');
}

/** 스크립트 속성의 Cloudinary 설정을 바꾼 뒤 실행합니다. */
function updateUploadSettings() {
  callMember_({ op: 'start', restore: true, cloudinary: cloudinarySettings_() });
  return report_('파일 업로드 설정을 저장했어요. 몇 분 안에 적용됩니다.');
}

function report_(message) {
  console.log(message);
  return message;
}

// ── 옮기기 도구 ──

function importMembers_(members, restore) {
  let count = 0;
  for (let i = 0; i < members.length; i += 25) {
    count += callMember_({ op: 'import', restore: restore, rows: members.slice(i, i + 25) }).count;
  }
  return count;
}

function cloudinarySettings_() {
  const properties = PropertiesService.getScriptProperties();
  const settings = {};
  ['board', 'dm', 'profile'].forEach(function (purpose) {
    const read = function (name) {
      return String(properties.getProperty('CLOUDINARY_' + purpose.toUpperCase() + '_' + name) ||
        properties.getProperty('CLOUDINARY_' + name) || '').trim();
    };
    settings[purpose] = { cloud: read('CLOUD_NAME'), key: read('API_KEY'), secret: read('API_SECRET') };
  });
  return settings;
}

function nameKey_(value) {
  return String(value || '').trim().toLowerCase();
}

function eggText_(value) {
  if (!value || typeof value !== 'object') return String(value == null ? '' : value);
  return Object.keys(value).sort().map(function (key) { return key + ':' + value[key]; }).join(',');
}

/** 첫 줄을 이름으로 삼아 탭을 읽습니다. */
function readRows_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(function (value) { return String(value).trim(); });
  return values.slice(1).map(function (cells) {
    const row = {};
    headers.forEach(function (header, index) { if (header && !(header in row)) row[header] = cells[index]; });
    return row;
  });
}

function readSheetMembers_() {
  const ss = SpreadsheetApp.openById(APP_DB_SPREADSHEET_ID);
  const properties = PropertiesService.getScriptProperties();
  const time = function (value) {
    const date = value ? new Date(value) : null;
    return date && !isNaN(date.getTime()) ? date.toISOString() : '';
  };
  const yes = function (value) {
    return ['true', 'y', 'yes', '1', 'o', '금지', '작성금지'].indexOf(nameKey_(value)) >= 0;
  };
  const roles = { admin: 'admin', '관리자': 'admin', manager: 'manager', '매니저': 'manager', teacher: 'teacher', '선생님': 'teacher' };

  const eggs = {};
  readRows_(ss.getSheetByName('이스터에그기록')).forEach(function (row) {
    const key = nameKey_(row.username);
    if (!key || ['calendar', 'meal'].indexOf(String(row.eggId)) < 0) return;
    eggs[key] = eggs[key] || {};
    eggs[key][row.eggId] = Math.max(eggs[key][row.eggId] || 0, Math.floor(Number(row.best)) || 0);
  });

  const seen = {};
  return readRows_(ss.getSheetByName('회원')).map(function (row) {
    const username = String(row.username || '').trim();
    const key = nameKey_(username);
    if (username.length < 2 || username.length > 30 || seen[key]) return null; // 같은 이름이면 지금까지도 첫 줄만 쓰였습니다.
    seen[key] = true;
    const member = {
      username: username,
      studentId: String(row.studentId || '').trim(),
      role: roles[nameKey_(row.role)] || 'user',
      muted: yes(row.muted),
      founder: yes(row.isFounder),
      email: nameKey_(row.email),
      image: String(row.profileImageUrl || ''),
      joinedAt: time(row.createdAt),
      lastLoginAt: time(row.lastLoginAt) || time(row.inactivityBaselineAt), // 기록이 없으면 옮긴 날부터 셉니다.
      notice3At: time(row.inactivity3MonthNoticeAt),
      notice5At: time(row.inactivity5MonthNoticeAt),
      tokensAfter: Number(properties.getProperty('tm:' + key)) || 0,
      eggs: eggs[key] || {}
    };
    return Object.assign(member, sheetPassword_(row));
  }).filter(Boolean);
}

/** 시트의 비밀번호 형식을 알아내 salt에 표시합니다. 처음 로그인할 때 새 형식으로 바뀝니다. */
function sheetPassword_(row) {
  const hash = String(row.passwordHash || '');
  const salt = String(row.passwordSalt || '');
  if (/^v2\$[A-Za-z0-9+/]{43}=$/.test(hash) && salt) return { salt: salt, hash: hash };
  if (/^[a-f0-9]{64}$/i.test(hash)) return { salt: 'sha256$', hash: hash.toLowerCase() };
  if (/^[A-Za-z0-9+/]{43}=$/.test(hash) && salt) return { salt: 'pbkdf2$' + salt, hash: hash };
  const plain = String(row.password || row['비밀번호'] || '');
  if (!plain) return {};
  return {
    salt: 'sha256$',
    hash: hexText_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, plain, Utilities.Charset.UTF_8))
  };
}
