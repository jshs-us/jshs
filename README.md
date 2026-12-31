# 과학구리
전남과학고 학생을 위한 정보 제공 웹사이트입니다. 과제, 시간표, 학사일정, 급식과 게시판 등의 정보를 한곳에서 확인할 수 있습니다
웹사이트: <https://jshs-us.github.io/jshs/>

## 버전
`jshs-us v2.7.0 [반별 시간표와 반장]`

## 주요 기능
- 과제 및 최근 과제 미리보기
- 시간표 및 오늘의 시간표 미리보기
- 학사일정 및 월간 일정 미리보기
- 급식 메뉴와 원산지 정보
- 로그인 기반 게시판 (본인 글 수정·삭제, 댓글, 좋아요, 첨부파일)
- Supabase(bcrypt)로 확인하는 빠른 로그인과 기존 Apps Script 예비 로그인
- 학년·반별 학생 목록과 탐구활동 신청서
- 마이페이지의 학번 등록·변경과 Cloudinary 프로필 사진 관리
- 학급별 학교 명단, 1:1 실시간 DM(Supabase, 공감·답장·읽음·접속 상태 표시) 및 Cloudinary 파일 공유
- 교사만 발급·수정하는 탐활서(날짜·시간·인원·담당교사·장소·비고), 학교 페이지의 관리자 회원 관리
- 게시판의 관리자·매니저 게시글 관리
- 새 DM 알림(앱 푸시, 브라우저 알림)과 평일 아침 7시 급식 알림(앱)
- 모바일 화면 및 PWA 지원
- Capacitor 네이티브 앱에서 실행할 때 외부 링크, 뒤로가기, 네트워크 상태 등을 처리하는 브리지
- 과제, 시간표, 학사일정, 급식 데이터는 각 페이지에서 참조하는 Google 스프레드시트와 연동

## 페이지
| 파일 | 내용 |
| --- | --- |
| `index.html` | 홈 및 주요 정보 미리보기 |
| `homework.html` | 과제 |
| `timetable.html` | 시간표 |
| `calendar.html` | 학사일정 |
| `meal.html` | 급식 |
| `board.html` | 게시판 및 관리자·매니저 게시글 관리 |
| `activities.html` | 탐활서 목록 및 권한별 발급·수정·삭제 |
| `mypage.html` | 마이페이지 |
| `school.html` | 학년·반별 학생 목록, DM 및 관리자 학생 관리 |

## 배포
GitHub Pages는 GitHub Actions가 `dist` 폴더의 최소화된 파일만 배포하도록 구성합니다.

1. 저장소 Settings > Pages에서 Build and deployment의 Source를 **GitHub Actions**로 설정합니다.
2. 기본 브랜치에 변경 사항을 푸시하거나 Actions에서 `Deploy minified site to GitHub Pages`를 수동 실행합니다.
3. 로컬 빌드는 Node.js 설치 후 `npm ci`와 `npm run build`를 실행합니다. 산출물은 `dist`에 생성됩니다.

빌드 과정은 HTML·인라인 CSS·인라인 JavaScript의 공백과 주석을 제거하고 외부 JavaScript를 압축합니다. 백엔드 `.gs`, 문서, 빌드 도구 및 원본 소스 디렉터리는 Pages 산출물에 포함되지 않습니다.

최소화는 코드를 숨기는 보안 기능이 아닙니다. 사이트에 전달된 코드는 브라우저 개발자 도구로 확인할 수 있고, 저장소가 공개라면 원본도 저장소에서 볼 수 있습니다. 비밀번호, API 비밀키, 토큰 서명키 등 비밀값은 프론트엔드에 넣지 말고 서버 스크립트 속성에만 보관하세요. 저장소 원본까지 비공개로 유지하려면 저장소 공개 범위와 GitHub Pages 사용 조건을 확인해야 합니다.

## Supabase 설치

| 데이터 | 원본 | 화면이 읽고 쓰는 곳 |
| --- | --- | --- |
| 회원, 비밀번호, 이메일, 이스터에그 | Supabase | `member` 함수 (`common.js`) |
| DM(최근 7~10일), 게시판, 탐활서 | Supabase | Supabase (`api.js`) |
| 그보다 오래된 DM | Google Sheets(암호화) | `dm-archive` 함수 |
| 알림 받을 기기 | Supabase | Supabase (`notify.js`), 발송은 `push` 함수 |
| 과제, 시간표, 학사일정, 급식 | Google Sheets | 화면이 시트를 직접 읽음 |

- **로그인:** `member` 함수가 비밀번호를 비밀키로 변환한 뒤 bcrypt 해시와 비교합니다. 시트에서 옮겨 온 해시는 bcrypt로 한 번 더 감싸 두었다가 첫 로그인 때 새 형식으로 바꿉니다. 아이디당 5분에 8번 틀리면 잠깁니다.
- **권한:** 회원 정보는 `member` 함수로만, 게시판·탐활서·DM은 로그인한 회원과 권한을 검사하는 DB 함수로만 읽고 씁니다. 표에는 직접 접근할 수 없습니다.
- **이메일:** `member_details` 표에만 있고, 본인의 마이페이지와 관리자의 Supabase 화면·백업 시트에서만 볼 수 있습니다.
- **예전 앱:** 업데이트하지 않은 앱은 `member-login` 함수와 Apps Script로 요청합니다. Apps Script는 받은 요청을 `member` 함수로 그대로 넘깁니다.

### 처음 설치

1. Supabase SQL Editor에서 `supabase/schema.sql` 전체를 실행합니다. 이전 버전을 실행한 적이 있어도 됩니다.
2. Authentication에서 새 회원가입 허용(Allow new users to sign up)을 끕니다. Email 제공자는 켜 둡니다. 여러 명이 같은 IP를 쓰는 학교에서는 Rate Limits의 토큰 확인(token verifications) 한도를 150 정도로 올립니다.
3. 스프레드시트에서 Apps Script를 열고 `AppsScriptEntryPoint.gs`(기본 `Code.gs`에 붙여넣기)와 `DmArchive.gs`를 넣습니다.
4. 스크립트 속성에 아래 값을 넣습니다.
   - `SUPABASE_URL`: Supabase 프로젝트 주소
   - `DM_BRIDGE_SECRET`: 32자 이상의 임의 문자열. Supabase Edge Functions > Secrets에도 같은 이름과 값으로 넣습니다.
   - `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`: 용도별로 계정을 나누려면 `CLOUDINARY_BOARD_…`, `CLOUDINARY_DM_…`, `CLOUDINARY_PROFILE_…`를 씁니다. 나중에 바꾸면 `updateUploadSettings`를 실행합니다.
5. Apps Script를 웹 앱으로 배포합니다(실행: 나, 액세스: 모든 사용자). 주소가 다르면 `supabase/functions/_shared/script.ts`와 `dm-archive/index.ts`의 주소를 바꿉니다. 이후 코드를 고치면 배포 관리에서 기존 배포를 **새 버전**으로 수정합니다. 새 배포를 만들면 주소가 바뀝니다.
6. 함수를 배포합니다.
   - `supabase functions deploy member --no-verify-jwt`
   - `supabase functions deploy push --no-verify-jwt`
   - `supabase functions deploy dm-archive --no-verify-jwt`
   - `supabase functions deploy member-login --no-verify-jwt` (예전 앱용)
7. Apps Script에서 `setupDmArchive`와 `moveMembersToSupabase`를 한 번씩 실행합니다.

`moveMembersToSupabase`는 `회원`·`이스터에그기록` 탭을 옮긴 뒤 시트와 비교해서 모두 같을 때만 Supabase를 원본으로 바꿉니다. 중간에 멈추면 다시 실행하면 됩니다. 옮긴 뒤에는 `회원` 탭을 고쳐도 반영되지 않습니다. 회원이 한 명도 없는 새 프로젝트라면 SQL Editor에서 `select server_setting_set('members_moved', now()::text);`를 실행하고 `updateUploadSettings`를 실행합니다. 첫 관리자는 가입한 뒤 SQL Editor에서 `update profiles set role = 'admin', founder = true where username = '아이디';`로 정합니다.

`DM_BRIDGE_SECRET`은 저장소나 프론트엔드에 넣지 마세요. 이 값을 바꾸면 모든 회원의 비밀번호를 확인할 수 없게 됩니다. `config.js`의 `SUPABASE_PUBLISHABLE_KEY`는 공개용 키라 노출되어도 됩니다. 사이트 주소가 바뀌면 `_shared/login.ts`의 `allowedOrigins`도 바꿔야 합니다. `vendor/supabase.js`는 supabase-js 배포본(MIT)입니다.

### 회원 관리와 백업

- **관리:** `우리 학교` 화면에서 관리자가 권한·학번·작성 금지·비밀번호 초기화·강제 탈퇴를 처리합니다. 최초 관리자와 본인 계정은 바꿀 수 없습니다.
- **매일 새벽 3시:** Apps Script의 `runInactivityAccountMaintenance`가 회원 명단을 `회원 백업` 탭에 적습니다. 비밀번호는 암호화되어 있고, 이 탭을 고쳐도 사이트에는 반영되지 않습니다. 회원이 절반 아래로 줄어 있으면 백업을 덮어쓰지 않고 오류를 냅니다.
- **되살리기:** Supabase의 데이터가 사라졌다면 `schema.sql`을 다시 실행하고 `restoreMembersFromBackup`을 실행합니다. 회원, 비밀번호, 이스터에그 기록이 돌아오고, DM·게시판·탐활서는 돌아오지 않습니다.
- **미접속 계정:** 3개월·5개월에 안내 메일을 보내고, 5개월 안내를 보낸 지 20일이 지나고 마지막 접속에서 6개월이 넘으면 계정을 지웁니다. 최초 관리자, 마지막 관리자, 이메일이 없는 회원은 지우지 않습니다.
- **비밀번호를 잊은 관리자:** 스크립트 속성에 `RESET_MEMBER_USERNAME`과 `RESET_MEMBER_TEMP_PASSWORD`를 넣고 `resetMemberPasswordFromEditor`를 실행합니다. 실행이 끝나면 두 속성은 지워집니다.
- **메일 한도:** 일반 Gmail 계정의 Apps Script는 하루 100명까지만 메일을 보냅니다. 많은 회원이 한꺼번에 가입할 때는 날짜를 나눠 주세요.

### DM 기록 보관과 무료 한도

- **보관:** `pg_cron`이 매시 41분에 `dm-archive` 함수를 부릅니다. 10일이 지난 메시지가 있는 대화에서 7일이 지난 메시지를 묶어 압축·암호화하고, Apps Script(`DmArchive.gs`)가 구글 드라이브의 `과학구리 DM 기록 연-월` 시트에 적습니다. 시트에서 다시 읽은 내용이 같을 때만 DB에서 지웁니다. DB가 300MB를 넘으면 3일만 남깁니다.
- **암호화:** 열쇠는 대화마다 다르고 DB(`dm_archive_keys`)에만 있습니다. 시트만으로는 내용을 읽을 수 없고, 회원이 탈퇴해 대화가 지워지면 열쇠도 지워집니다. 기록 시트를 고치거나 지우지 마세요.
- **실시간 전송:** 받는 사람이 DM 화면을 보고 있을 때만 보냅니다. 무료 한도는 한 달 200만 건, 동시 연결 200개입니다. 한도를 넘거나 연결이 안 되면 화면이 5초마다 새 메시지를 확인합니다.
- **정리:** 매시 23분에 이미 전달된 실시간 전송 기록(`realtime.messages`)을 지웁니다.

### 알림

- **흐름:** 새 DM이 저장되면 DB가 `pg_net`으로 `push` 함수를 부르고, 함수가 2.5초 뒤에도 읽지 않은 상대의 기기로만 보냅니다. 급식 알림은 `pg_cron`이 평일 7시(한국 시각)에 부르며, 공휴일·대체공휴일이거나 급식표에 그날 메뉴가 없으면 보내지 않습니다. 선거일이나 임시공휴일은 SQL Editor에서 `select server_setting_set('extra_holidays', '2028-04-12, 2028-05-04');`처럼 적어 둡니다.
- **앱(FCM):** Firebase 콘솔 > 프로젝트 설정 > 서비스 계정에서 새 비공개 키를 만들고, 받은 JSON 파일 내용 전체를 Supabase Edge Functions > Secrets에 `FIREBASE_SERVICE_ACCOUNT`로 넣습니다. 이 파일은 저장소에 올리지 마세요.
- **브라우저(Web Push):** 필요한 열쇠는 `push` 함수가 처음 실행될 때 만들어 `DM_BRIDGE_SECRET`으로 암호화해 DB에 둡니다. 여럿이 쓰는 컴퓨터를 생각해 메시지 내용은 넣지 않으며, 2주 동안 다시 로그인하지 않은 브라우저에는 보내지 않습니다. `DM_BRIDGE_SECRET`을 바꿨다면 `server_settings`에서 `vapid_keys` 행을 지우고 함수를 다시 배포하세요.
- **확인:** 알림이 오지 않으면 Supabase의 `push` 함수 Logs나 `push_devices` 표의 `last_result`에서 실패 이유를 볼 수 있습니다.

### 반별 시간표와 반장

시간표 화면과 홈 화면은 학번으로 반을 찾아 그 반의 구글 스프레드시트를 보여 줍니다. 선생님과 관리자, 학번이 없는 회원은 반을 골라서 봅니다.

- **반마다 파일 하나:** 파일 이름이 반 이름(`1-1` ~ `3-4`)이고, 첫 번째 탭을 읽습니다. [`1-3`](https://docs.google.com/spreadsheets/d/1805dauCoh0LrNuDFR2fAf-TvBS_shl-QkwcdJCu2f4k/edit) 파일이 든 폴더에서 이름으로 찾으므로, `1-3`을 같은 폴더에 복제하고 이름만 바꾸면 됩니다. 새 파일은 1분 안에 나옵니다.
- **탭의 모양:** 요일(월~금)이 적힌 줄 아래로 한 줄이 한 교시입니다. `시간`과 `교시` 칸은 있으면 함께 보여 줍니다.
- **준비:** 알림에 쓰는 서비스 계정(`FIREBASE_SERVICE_ACCOUNT`)으로 읽고 씁니다. 그 Google Cloud 프로젝트에서 Google Sheets API와 Google Drive API를 켜고, 시간표 폴더를 서비스 계정의 이메일에게 편집자로 공유합니다. 첫 번째 탭에 시트 보호가 걸려 있으면 앱에서 고칠 수 없습니다.
- **반장(`leader`):** 일반 회원과 같고, 자기 반 시간표를 고칠 수 있습니다. 선생님과 관리자가 '우리 학교'에서 정합니다. 학번이 바뀌어 다른 반이 되면 자동으로 일반으로 돌아갑니다. 관리자는 모든 반 시간표를 고칠 수 있습니다.
- **반영:** 화면에서 고치면 바로, 스프레드시트에서 직접 고치면 1분 안에 보입니다.

### 앱 업데이트 안내

구글 드라이브의 앱 폴더에 올린 APK가 설치된 앱보다 새 버전이면 앱 홈 화면에 내려받는 링크가 나옵니다. 앱을 빌드할 때 넣은 버전을 `member` 함수가 APK 안에서 읽으므로 파일 이름은 `app-release.apk` 그대로 올리면 됩니다. 드라이브는 10분에 한 번만 확인합니다.

- **준비:** 알림에 쓰는 `FIREBASE_SERVICE_ACCOUNT`로 드라이브를 읽습니다. 그 Google Cloud 프로젝트에서 Google Drive API를 한 번 사용 설정합니다. 폴더는 "링크가 있는 모든 사용자"에게 공개되어 있어야 합니다.
- **확인:** SQL Editor에서 `select value from server_settings where key = 'app_release';`를 실행하면 읽은 버전(`version`)이나 읽지 못한 이유(`error`)가 나옵니다.
- **폴더를 바꿀 때:** `supabase/functions/member/release.ts`의 `FOLDER`와 `index.html`의 링크(웹·앱)를 함께 바꿉니다.

## 이용 규칙

신규 가입은 `입학연도-학년-반-두 자리 번호` 형식(1~3학년, 1~4반)의 학번을 요구하며 중복 학번은 허용하지 않습니다. 교사 계정에는 학번을 등록할 수 없습니다. 학년·반별 학생 명단은 로그인한 회원에게만 공개되고, 교사는 별도의 `선생님` 목록에 표시됩니다. `teacher` 권한은 관리자만 부여할 수 있고, 탐활서는 교사만 발급·수정할 수 있고, 관리자는 삭제만 할 수 있으며, 일반 회원은 볼 수만 있습니다. 저녁 3면학은 비고에 ‘3면학 전자기기 필요’가 있을 때만 전자기기를 허용합니다. 관리자·매니저는 게시판에서 글을 삭제할 수 있습니다. 접속 중 여부는 대화 상대에게만 표시합니다. DM 첨부 URL은 Cloudinary 공개 URL이므로 링크를 가진 사람은 로그인하지 않아도 파일에 접근할 수 있습니다.

이메일 인증은 `ai.jne.kr` 주소만 허용합니다. DM 파일 업로드는 메시지당 50MB 이하이며 Cloudinary 계정의 실제 업로드 제한도 적용됩니다. 메시지 행을 삭제해도 Cloudinary에 올라간 DM 파일은 자동 삭제되지 않으므로, 민감한 자료 공유는 피하고 Cloudinary에서 별도로 관리해야 합니다. 이스터에그 점수는 클라이언트가 제출하므로 순위는 변조 방지 보상에 사용하면 안 됩니다. 게시판 알림은 앱에 알림 종류만 있고 아직 보내지 않습니다.
