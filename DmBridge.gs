// 과학구리 DM·빠른 로그인 ↔ Supabase 연결
//
// 회원·로그인의 원본은 계속 Google Sheets입니다. 이 파일은 로그인된 회원임을 Supabase의
// dm-bridge 함수에 서명해서 알려 주고, 1회용 로그인 토큰을 받아 화면에 전달합니다.
//
// 스크립트 속성
//   SUPABASE_URL      예: https://xxxx.supabase.co
//   DM_BRIDGE_SECRET  setupDmBridge가 만듭니다. Supabase 함수 비밀값에도 같은 값을 넣습니다.

const DM_DELETE_PREFIX = 'dmdel:';

function dmBridgeConfig_() {
  const properties = PropertiesService.getScriptProperties();
  const url = String(properties.getProperty('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const secret = String(properties.getProperty('DM_BRIDGE_SECRET') || '').trim();
  return url && secret ? { url: url, secret: secret } : null;
}

function callDmBridge_(payload) {
  const config = dmBridgeConfig_();
  if (!config) throw new Error('DM 서버 연결 설정이 아직 안 되어 있어요. 관리자에게 문의해주세요.');
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = Utilities.computeHmacSha256Signature(
    timestamp + '.' + body, config.secret, Utilities.Charset.UTF_8
  ).map(function (byte) {
    return ('0' + (byte < 0 ? byte + 256 : byte).toString(16)).slice(-2);
  }).join('');
  const response = UrlFetchApp.fetch(config.url + '/functions/v1/dm-bridge', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-dm-timestamp': timestamp, 'x-dm-signature': signature },
    payload: body,
    muteHttpExceptions: true
  });
  let result = null;
  try { result = JSON.parse(response.getContentText()); } catch (error) { /* 아래에서 처리 */ }
  if (response.getResponseCode() !== 200 || !result || !result.success) {
    console.error('[DM bridge] ' + payload.op + ' 실패: HTTP ' + response.getResponseCode() + ' ' +
      response.getContentText().slice(0, 300));
    throw new Error(result && result.message || 'DM 서버에 연결하지 못했어요. 잠시 후 다시 시도해주세요.');
  }
  return result;
}

function dmMemberPayload_(member) {
  const username = String(member.username || '').trim();
  const properties = PropertiesService.getScriptProperties();
  const image = String(member.profileImageUrl || '');
  return {
    username: username,
    role: normalizeRole_(member.role),
    studentId: String(member.studentId || ''),
    muted: truthy_(member.muted),
    image: image && cloudinaryUrl_(image, userUploadFolder_('profile', username), 'image') ? image : '',
    cloud: String(properties.getProperty('CLOUDINARY_DM_CLOUD_NAME') ||
      properties.getProperty('CLOUDINARY_CLOUD_NAME') || ''),
    folder: userUploadFolder_('dm', username)
  };
}

// ── 화면에서 호출하는 요청 ───────────────────────────────────────────

/** 로그인된 회원에게 Supabase 1회용 로그인 토큰을 발급합니다. */
function actionGetDmSession_(p) {
  const member = findMember_(p.username);
  if (!member) throw new Error('회원 정보를 찾을 수 없어요.');
  flushDmDelete_(member.username);
  const result = callDmBridge_({ op: 'session', member: dmMemberPayload_(member) });
  return { success: true, username: String(member.username).trim(), tokenHash: result.tokenHash };
}

/** 아직 DM을 한 번도 열지 않은 회원에게 처음 말을 걸 때 상대 계정을 준비합니다. */
function actionEnsureDmPeer_(p) {
  const peer = findMember_(requiredText_(p.peerUsername, '대화 상대', 30));
  if (!peer) throw new Error('대화 상대 회원을 찾을 수 없어요.');
  flushDmDelete_(peer.username);
  callDmBridge_({ op: 'upsert', members: [dmMemberPayload_(peer)] });
  return { success: true, peerUsername: String(peer.username).trim() };
}

// ── 회원 정보 변경 반영 ──────────────────────────────────────────────

/** 권한·학번·작성금지·프로필 사진 변경을 반영합니다. 실패하면 false를 돌려줍니다. */
function syncDmMember_(username) {
  if (!dmBridgeConfig_()) return true;
  try {
    const member = findMember_(username);
    if (member) callDmBridge_({ op: 'upsert', members: [dmMemberPayload_(member)] });
    return true;
  } catch (error) {
    console.error('[DM bridge] 회원 정보 반영 실패: ' + (error && error.message || error));
    return false;
  }
}

/** 로그아웃·비밀번호 변경 때 모든 기기의 DM 연결을 끊습니다. */
function revokeDmSessions_(username) {
  if (!dmBridgeConfig_() || !username) return;
  try {
    callDmBridge_({ op: 'revoke', username: String(username).trim() });
  } catch (error) {
    console.error('[DM bridge] DM 연결 해제 실패: ' + (error && error.message || error));
  }
}

/**
 * 탈퇴한 회원의 DM 삭제를 예약합니다. 삭제가 실패해도 기록이 남아 다음에 다시 시도하고,
 * 같은 이름으로 새로 가입한 사람이 예전 DM을 보게 되는 일을 막습니다.
 */
function queueDmDelete_(username) {
  if (!dmBridgeConfig_()) return;
  PropertiesService.getScriptProperties()
    .setProperty(DM_DELETE_PREFIX + String(username).trim().toLowerCase(), '1');
}

function flushDmDelete_(username) {
  const properties = PropertiesService.getScriptProperties();
  const name = String(username).trim().toLowerCase();
  if (!properties.getProperty(DM_DELETE_PREFIX + name)) return;
  callDmBridge_({ op: 'delete', username: name });
  properties.deleteProperty(DM_DELETE_PREFIX + name);
}

function flushDmDeletes_() {
  if (!dmBridgeConfig_()) return;
  PropertiesService.getScriptProperties().getKeys().filter(function (key) {
    return key.indexOf(DM_DELETE_PREFIX) === 0;
  }).forEach(function (key) {
    try {
      flushDmDelete_(key.slice(DM_DELETE_PREFIX.length));
    } catch (error) {
      console.error('[DM bridge] 탈퇴 회원 DM 삭제 실패(다음 점검 때 재시도): ' + (error && error.message || error));
    }
  });
}

// ── 빠른 로그인 ──────────────────────────────────────────────────────
// 비밀번호의 원본은 계속 회원 탭입니다. Supabase에는 한 번 로그인에 성공한 회원의 bcrypt 해시만
// 두고, 비밀번호가 바뀔 때는 예전 해시를 먼저 지워서 옛 비밀번호가 남지 않게 합니다.

/** 빠른 로그인 토큰을 확인할 열쇠. 설정 전이면 null입니다. */
function fastLoginKey_() {
  const config = dmBridgeConfig_();
  return config ? Utilities.computeHmacSha256Signature('gwakuri-login-token-v1', config.secret, Utilities.Charset.UTF_8) : null;
}

/** 비밀번호가 맞는 것을 확인한 뒤에만 부릅니다. 실패해도 기존 로그인이 그대로 동작합니다. */
function saveLoginCredential_(username, password, recheck) {
  if (!dmBridgeConfig_()) return;
  try {
    const member = findMember_(username);
    if (!member) return;
    const payload = dmMemberPayload_(member);
    callDmBridge_({ op: 'credential', member: payload, password: String(password) });
    // 저장하는 사이에 비밀번호가 바뀌었다면 방금 저장한 옛 비밀번호를 지웁니다.
    if (recheck) {
      const latest = findMember_(username);
      if (!latest || String(latest.passwordHash) !== String(member.passwordHash) ||
          !passwordMatches_(password, String(latest.passwordSalt || ''), String(latest.passwordHash || ''))) {
        forgetLoginCredential_(username);
      }
    }
  } catch (error) {
    console.error('[빠른 로그인] 준비 실패(기존 로그인은 정상): ' + (error && error.message || error));
  }
}

/** 빠른 로그인에 저장된 비밀번호를 지웁니다. 실패하면 오류를 내서 비밀번호 변경을 멈춥니다. */
function forgetLoginCredential_(username) {
  if (!dmBridgeConfig_()) return;
  callDmBridge_({ op: 'forget', username: String(username).trim() });
}

/**
 * 빠른 로그인은 시트를 거치지 않으므로, 토큰을 처음 쓸 때 마지막 로그인 시각을 기록합니다.
 * 기록하지 않으면 자주 쓰는 회원이 비활성 계정으로 삭제될 수 있습니다.
 */
function recordFastLogin_(username) {
  const cache = CacheService.getScriptCache();
  const key = 'seen:' + Utilities.base64EncodeWebSafe(Utilities.newBlob(username).getBytes());
  if (cache.get(key)) return;
  try {
    withWriteLock_(function () {
      const member = findMember_(username);
      if (!member) return;
      const sheet = table_('members');
      setByHeader_(sheet, member.__row, 'lastLoginAt', nowIso_());
      if (member.inactivity3MonthNoticeAt) setByHeader_(sheet, member.__row, 'inactivity3MonthNoticeAt', '');
      if (member.inactivity5MonthNoticeAt) setByHeader_(sheet, member.__row, 'inactivity5MonthNoticeAt', '');
    });
    cache.put(key, '1', 21600);
  } catch (error) {
    console.error('[빠른 로그인] 접속 기록 실패(다음 요청 때 재시도): ' + (error && error.message || error));
  }
}

// ── 편집기에서 직접 실행하는 함수 ────────────────────────────────────

/** 1단계: Supabase와 나눠 가질 연결용 비밀값을 만듭니다. */
function setupDmBridge() {
  const properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty('SUPABASE_URL')) {
    throw new Error('프로젝트 설정 > 스크립트 속성에 SUPABASE_URL을 먼저 추가하세요.');
  }
  if (!properties.getProperty('DM_BRIDGE_SECRET')) {
    properties.setProperty('DM_BRIDGE_SECRET', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  }
  // 비밀값은 실행 기록에 남기지 않습니다. 스크립트 속성 화면에서 직접 복사하세요.
  console.log('준비됐어요. 프로젝트 설정 > 스크립트 속성의 DM_BRIDGE_SECRET 값을 복사해서 ' +
    'Supabase의 Edge Functions > Secrets에 같은 이름으로 넣으세요.');
}

/**
 * 2단계: 연결을 확인하고, 모든 회원과 기존 DM 탭의 메시지를 Supabase로 옮깁니다.
 * 여러 번 실행해도 중복되지 않으며 DM 탭의 원본은 지우지 않습니다.
 */
function migrateDmToSupabase() {
  flushDmDeletes_();
  const members = tableRows_('members').filter(function (row) {
    return String(row.username || '').trim().length >= 2;
  });
  for (let i = 0; i < members.length; i += 20) {
    callDmBridge_({ op: 'upsert', members: members.slice(i, i + 20).map(dmMemberPayload_) });
  }

  const rows = tableRows_('dms');
  const messages = rows.map(dmImportObject_).filter(Boolean);
  let matched = 0;
  let inserted = 0;
  for (let i = 0; i < messages.length; i += 200) {
    const result = callDmBridge_({ op: 'import', messages: messages.slice(i, i + 200) });
    matched += result.matched;
    inserted += result.inserted;
  }
  const summary = '회원 ' + members.length + '명 준비, DM ' + rows.length + '건 중 새로 옮김 ' + inserted +
    '건, 이미 옮겨져 있음 ' + (matched - inserted) + '건, 건너뜀 ' + (rows.length - matched) +
    '건(탈퇴 회원이거나 내용이 비정상)';
  console.log(summary);
  return summary;
}

function dmImportObject_(row) {
  const createdAt = new Date(row.createdAt);
  const content = String(row.content == null ? '' : row.content).trim();
  const fileUrl = String(row.fileUrl || '').trim();
  const fileName = String(row.fileName || '').trim();
  if (isNaN(createdAt.getTime()) || content.length > MAX_DM_LENGTH || (!content && !fileUrl) ||
      !!fileUrl !== !!fileName || (fileUrl && !/^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]+\//.test(fileUrl))) {
    return null;
  }
  let id = String(row.id || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    // UUID가 아닌 옛 id는 내용으로 항상 같은 UUID를 만들어 중복 이관을 막습니다.
    const hex = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
      [id, row.sender, row.recipient, createdAt.toISOString(), content, fileUrl].join('\n'),
      Utilities.Charset.UTF_8
    ).map(function (byte) {
      return ('0' + (byte < 0 ? byte + 256 : byte).toString(16)).slice(-2);
    }).join('');
    id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
  }
  return {
    id: id, sender: String(row.sender || ''), recipient: String(row.recipient || ''), content: content,
    file_url: fileUrl, file_name: fileName, created_at: createdAt.toISOString()
  };
}
