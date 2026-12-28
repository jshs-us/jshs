// 과학구리 DM 기록 보관
//
// Supabase의 dm-archive 함수가 오래된 DM을 압축·암호화해 보내면 구글 시트에 적어 두고,
// '디엠 기록 보기'를 누르면 그 줄을 다시 읽어 돌려줍니다. 요청에는 DM_BRIDGE_SECRET 서명이 있어야 합니다.
//
// 내용은 암호화되어 있어 시트를 열어도 읽을 수 없습니다. 시트를 직접 고치거나 줄을 지우거나 정렬하지 마세요.

const DM_ARCHIVE_SHEET = '기록';
const DM_ARCHIVE_PROPERTY = 'DM_ARCHIVE_FILE';
const DM_ARCHIVE_CHUNK = 45000;          // 시트 한 칸에는 5만 자까지만 들어갑니다.
const DM_ARCHIVE_COLUMNS = 24;           // 번호, 보관 시각, 칸 수, 내용 21칸
const DM_ARCHIVE_MAX_CHARS = 40000000;   // 파일이 너무 커지면 느려지므로 새 파일로 넘어갑니다.
const DM_ARCHIVE_MAX_ROWS = 20000;

/** 편집기에서 한 번 실행합니다. 권한을 확인하고 첫 기록 파일을 만듭니다. 여러 번 실행해도 괜찮습니다. */
function setupDmArchive() {
  const file = dmArchiveFile_(0, 0);
  PropertiesService.getScriptProperties().setProperty(DM_ARCHIVE_PROPERTY, JSON.stringify(file));
  const message = 'DM 기록 파일 준비 완료: ' + SpreadsheetApp.openById(file.id).getName();
  console.log(message);
  return message;
}

function handleDmArchive_(e) {
  try {
    const body = e && e.postData && e.postData.contents || '';
    if (!validDmArchiveSignature_(e.parameter, body)) return jsonOutput_({ success: false, message: '서명이 맞지 않아요.' });
    const payload = JSON.parse(body);
    if (payload.op === 'save') return jsonOutput_({ success: true, rows: saveDmArchive_(payload.rows) });
    if (payload.op === 'read') return jsonOutput_({ success: true, rows: readDmArchive_(payload.items) });
    return jsonOutput_({ success: false, message: '지원하지 않는 요청이에요.' });
  } catch (error) {
    console.error('[DM archive] ' + (error && error.stack || error));
    return jsonOutput_({ success: false, message: String(error && error.message || error) });
  }
}

function jsonOutput_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

function validDmArchiveSignature_(parameter, body) {
  const secret = String(PropertiesService.getScriptProperties().getProperty('DM_BRIDGE_SECRET') || '').trim();
  const timestamp = String(parameter.ts || '');
  const given = String(parameter.sig || '');
  if (secret.length < 32 || !/^\d{10}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(given)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 120) return false;
  // 'archive.'을 붙여, dm-bridge로 가는 서명을 여기에 다시 쓸 수 없게 합니다.
  const expected = hexText_(Utilities.computeHmacSha256Signature(
    'archive.' + timestamp + '.' + body, secret, Utilities.Charset.UTF_8));
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return difference === 0;
}

function hexText_(bytes) {
  return bytes.map(function (byte) { return ('0' + (byte < 0 ? byte + 256 : byte).toString(16)).slice(-2); }).join('');
}

/** 지금 적고 있는 파일. 달이 바뀌거나 너무 커지면 새로 만듭니다. */
function dmArchiveFile_(addedChars, addedRows) {
  const properties = PropertiesService.getScriptProperties();
  const month = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM');
  let current = null;
  try { current = JSON.parse(properties.getProperty(DM_ARCHIVE_PROPERTY) || 'null'); } catch (error) { /* 새로 만듭니다 */ }
  const full = current && (current.chars + addedChars > DM_ARCHIVE_MAX_CHARS || current.rows + addedRows > DM_ARCHIVE_MAX_ROWS);
  if (!current || current.month !== month || full) {
    const part = current && current.month === month ? current.part + 1 : 1;
    const book = SpreadsheetApp.create('과학구리 DM 기록 ' + month + ' (' + part + ')', 1, DM_ARCHIVE_COLUMNS);
    book.getSheets()[0].setName(DM_ARCHIVE_SHEET);
    book.getSheets()[0].getRange(1, 1, 1, 4).setValues([['번호', '보관 시각', '칸 수', '내용 (암호화됨 - 고치거나 지우지 마세요)']]);
    current = { id: book.getId(), month: month, part: part, rows: 0, chars: 0 };
  }
  return current;
}

/** rows: [{ id, data }]. 적은 뒤 다시 읽은 내용의 지문(digest)을 돌려줘서, 보낸 쪽이 제대로 저장됐는지 확인합니다. */
function saveDmArchive_(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 50) throw new Error('보관할 내용이 올바르지 않아요.');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const chars = rows.reduce(function (sum, row) { return sum + String(row.data).length; }, 0);
    const file = dmArchiveFile_(chars, rows.length);
    const sheet = SpreadsheetApp.openById(file.id).getSheetByName(DM_ARCHIVE_SHEET);
    const now = nowIso_();
    const values = rows.map(function (row) {
      const chunks = [];
      // 앞에 ~를 붙여 +나 =로 시작하는 내용을 시트가 수식으로 바꾸지 못하게 합니다.
      for (let i = 0; i < row.data.length; i += DM_ARCHIVE_CHUNK) chunks.push('~' + row.data.slice(i, i + DM_ARCHIVE_CHUNK));
      if (chunks.length > DM_ARCHIVE_COLUMNS - 3) throw new Error('보관할 묶음이 너무 커요.');
      const cells = [String(row.id), now, chunks.length].concat(chunks);
      while (cells.length < DM_ARCHIVE_COLUMNS) cells.push('');
      return cells;
    });
    const start = sheet.getLastRow() + 1;
    const missing = start + values.length - 1 - sheet.getMaxRows();
    if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);
    const range = sheet.getRange(start, 1, values.length, DM_ARCHIVE_COLUMNS);
    range.setNumberFormat('@').setValues(values);
    SpreadsheetApp.flush();

    file.rows += rows.length;
    file.chars += chars;
    PropertiesService.getScriptProperties().setProperty(DM_ARCHIVE_PROPERTY, JSON.stringify(file));
    return range.getValues().map(function (cells, index) {
      return { id: String(cells[0]), file: file.id, row: start + index, digest: sha256Hex_(joinDmArchive_(cells)) };
    });
  } finally {
    lock.releaseLock();
  }
}

function joinDmArchive_(cells) {
  return cells.slice(3, 3 + Number(cells[2])).map(function (cell) { return String(cell).slice(1); }).join('');
}

function sha256Hex_(text) {
  return hexText_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text));
}

/** items: [{ id, file, row }] */
function readDmArchive_(items) {
  if (!Array.isArray(items) || items.length > 10) throw new Error('읽을 기록이 올바르지 않아요.');
  const sheets = {};
  return items.map(function (item) {
    if (!sheets[item.file]) {
      try {
        sheets[item.file] = SpreadsheetApp.openById(item.file).getSheetByName(DM_ARCHIVE_SHEET);
      } catch (error) { /* 아래에서 처리 */ }
      if (!sheets[item.file]) throw new Error('DM 기록 파일을 찾을 수 없어요. 구글 드라이브에서 지워졌는지 확인해주세요.');
    }
    const sheet = sheets[item.file];
    let row = Number(item.row);
    if (row > sheet.getLastRow() || String(sheet.getRange(row, 1).getDisplayValue()) !== item.id) {
      // 누가 줄을 옮겼으면 번호로 다시 찾습니다.
      const found = sheet.getRange(1, 1, sheet.getLastRow(), 1).createTextFinder(item.id).findNext();
      if (!found) throw new Error('DM 기록을 찾을 수 없어요.');
      row = found.getRow();
    }
    return { id: item.id, data: joinDmArchive_(sheet.getRange(row, 1, 1, DM_ARCHIVE_COLUMNS).getValues()[0]) };
  });
}
