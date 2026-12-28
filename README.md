# 과학구리
전남과학고 학생을 위한 정보 제공 웹사이트입니다. 과제, 시간표, 학사일정, 급식과 게시판 등의 정보를 한곳에서 확인할 수 있습니다
웹사이트: <https://jshs-us.github.io/jshs/>

## 버전
`jshs-us v2.0.0 beta [DM 기록 보관]`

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
| 회원, 비밀번호, 이메일 | Google Sheets | 로그인·명단은 Supabase 사본, 변경은 Apps Script |
| DM(최근 7~10일), 게시판, 탐활서 | Supabase | Supabase (`api.js`) |
| 그보다 오래된 DM | Google Sheets(암호화) | `dm-archive` 함수 |
| 알림 받을 기기 | Supabase | Supabase (`notify.js`), 발송은 `push` 함수 |
| 벌금, 이스터에그 | Google Sheets | Apps Script |

- **로그인:** `member-login` 함수가 비밀번호를 비밀키로 변환한 뒤 bcrypt 해시와 비교합니다. 시트의 기존 해시(v2)는 bcrypt로 한 번 더 감싸 옮기고, 첫 로그인 때 새 형식으로 바꿉니다. 아이디당 5분에 8번 틀리면 잠깁니다. 실패하거나 멈추면 기존 Apps Script 로그인으로 자동 전환됩니다.
- **권한:** 게시판·탐활서·DM은 표에 직접 접근할 수 없고, 로그인한 회원과 권한을 검사하는 DB 함수로만 읽고 씁니다.
- **회원 변경:** 가입, 권한, 작성 금지, 학번, 프로필, 탈퇴는 바로 반영되고, 시트를 직접 고친 내용은 매일 새벽 점검 때 반영됩니다(`setupInactivityMaintenance` 필요). 비밀번호와 탈퇴는 시트에서 직접 고치지 말고 화면이나 `resetMemberPasswordFromEditor`를 사용하세요.
- 회원의 실제 이메일은 Supabase로 보내지 않습니다. 시트의 `DM`, `게시글`, `댓글`, `좋아요`, `탐활` 탭은 옮기기 전 기록으로만 남습니다.

1. Supabase SQL Editor에서 `supabase/schema.sql` 전체를 실행합니다. 이전 버전을 실행한 적이 있어도 됩니다.
2. Authentication에서 새 회원가입 허용(Allow new users to sign up)을 끕니다. Email 제공자는 켜 둡니다. 여러 명이 같은 IP를 쓰는 학교에서는 Rate Limits의 토큰 확인(token verifications) 한도를 150 정도로 올립니다.
3. Apps Script에 `.gs` 파일 3개를 넣고, 스크립트 속성에 `SUPABASE_URL`을 추가한 뒤 `setupDmBridge`를 실행합니다.
4. 스크립트 속성에 생긴 `DM_BRIDGE_SECRET` 값을 Supabase Edge Functions > Secrets에 같은 이름으로 넣고, 함수를 배포합니다.
   - `supabase functions deploy dm-bridge --no-verify-jwt`
   - `supabase functions deploy member-login --no-verify-jwt`
   - `supabase functions deploy push --no-verify-jwt`
   - `supabase functions deploy dm-archive --no-verify-jwt`
5. Apps Script 배포 관리에서 기존 배포를 **새 버전**으로 수정합니다. 새 배포를 만들면 주소가 바뀌므로 주의하세요.
6. Apps Script에서 `migrateToSupabase`를 실행한 뒤 사이트를 푸시합니다. 이 함수는 여러 번 실행해도 중복되지 않고, 사이트에서 고치거나 지운 내용을 되돌리지 않습니다.

`DM_BRIDGE_SECRET`은 저장소나 프론트엔드에 넣지 마세요. 이 값을 바꾸면 회원들이 한 번씩 기존 로그인을 거쳐야 하고, 다시 `migrateToSupabase`를 실행해야 합니다. `config.js`의 `SUPABASE_PUBLISHABLE_KEY`는 공개용 키라 노출되어도 됩니다. 사이트 주소가 바뀌면 `member-login/index.ts`의 `allowedOrigins`도 바꿔야 합니다. `vendor/supabase.js`는 supabase-js 배포본(MIT)입니다.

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

## Apps Script 백엔드 설치

백엔드 소스는 `AppsScriptEntryPoint.gs`, `Security.gs`, `DmBridge.gs`입니다. `AppsScriptEntryPoint.gs`의 내용을 Apps Script 프로젝트의 `Code.gs`에 넣고, `Security.gs`와 `DmBridge.gs`는 별도 파일로 추가합니다. 기존 `doPost`가 있다면 중복으로 남겨두지 마세요.

1. 게시판 스프레드시트에서 Apps Script 프로젝트를 열고 세 파일을 추가합니다.
2. 스크립트 속성에 Cloudinary 값을 설정합니다. 하나의 Cloudinary 계정을 쓰면 공통 키를, 용도별로 계정을 나누려면 해당 기능의 전용 키를 설정합니다.
   - `CLOUDINARY_CLOUD_NAME`
   - `CLOUDINARY_API_KEY`
   - `CLOUDINARY_API_SECRET`
   - 또는 `CLOUDINARY_BOARD_CLOUD_NAME`, `CLOUDINARY_BOARD_API_KEY`, `CLOUDINARY_BOARD_API_SECRET`, `CLOUDINARY_FINE_CLOUD_NAME`, `CLOUDINARY_FINE_API_KEY`, `CLOUDINARY_FINE_API_SECRET`, `CLOUDINARY_PROFILE_CLOUD_NAME`, `CLOUDINARY_PROFILE_API_KEY`, `CLOUDINARY_PROFILE_API_SECRET`, `CLOUDINARY_DM_CLOUD_NAME`, `CLOUDINARY_DM_API_KEY`, `CLOUDINARY_DM_API_SECRET`
3. Apps Script 편집기에서 `authorizeBackend`, `setupSecurityOnce`, `setupBackend`, `setupInactivityMaintenance`를 각각 한 번 실행해 스프레드시트·메일 권한, 토큰 비밀키, 비활성 계정 점검 트리거를 준비합니다. 비활성 계정 점검은 매일 실행되며, 마지막 로그인 후 3개월·5개월 시점에 이메일을 보내고 6개월 시점에 계정을 삭제합니다. 기존 회원은 과거 로그인 시각을 알 수 없으므로 최초 트리거 설정 시점부터 비활성 기간을 계산해 기존 활동 회원이 잘못 삭제되지 않게 합니다. 최초 관리자와 마지막 관리자는 자동 삭제 대상에서 보호됩니다. `setupBackend`는 기존 탭을 확인하고 필요한 보조 열을 추가하며, 기존 `앱_...` 탭 데이터는 표준 탭으로 중복 없이 복사합니다. 원본 탭과 기존 행은 삭제하지 않습니다.
4. 웹 앱으로 배포할 때 실행 주체는 소유자, 호출 권한은 사이트에서 요청을 보낼 수 있는 범위로 설정합니다. 웹 앱 호출은 `Security.gs`의 토큰·역할 검사를 거칩니다. 배포된 `/exec` 주소를 [config.js](./config.js)의 `SCRIPT_URL`에 반영하세요.
5. 회원가입 후 `BOOTSTRAP_ADMIN_USERNAME` 스크립트 속성에 해당 계정명을 임시로 설정하고 `bootstrapFounder`를 실행합니다. 최초 관리자가 이미 지정되어 있으면 다시 지정할 수 없습니다.
6. 새 비밀번호는 평문으로 저장하지 않습니다. `passwordSalt`와 `passwordHash`에 솔트와 해시를 저장합니다. 해시용 `PASSWORD_PEPPER` 스크립트 속성은 최초 가입·비밀번호 설정 시 자동 생성되므로 삭제하거나 바꾸지 마세요. 기존 평문 또는 이전 반복 해시 계정은 올바른 비밀번호로 로그인하면 새 해시로 자동 전환됩니다. 이전 반복 해시 계정의 첫 로그인은 전환 때문에 느릴 수 있지만 이후 로그인은 빨라집니다. `회원` 탭에 기존 `password` 또는 `비밀번호` 열이 남아 있다면 `removeLegacyPasswordColumns`를 한 번 실행해 삭제할 수 있습니다. 이 함수는 모든 이름 있는 회원의 솔트와 지원되는 해시가 확인될 때만 열을 삭제하고, 조건을 충족하지 않으면 삭제를 거부합니다. 다른 형식의 해시이거나 로그인이 안 되는 계정은 계정별로 `RESET_MEMBER_USERNAME`과 `RESET_MEMBER_TEMP_PASSWORD` 스크립트 속성을 설정한 뒤 `resetMemberPasswordFromEditor`를 실행해 임시 비밀번호를 발급하세요. 실행이 끝나면 두 속성은 삭제됩니다.

백엔드는 기존 탭인 `회원`, `게시글`, `좋아요`, `댓글`, `벌금`, `기기토큰`, `DM`, `탐활`, `이스터에그기록`을 사용합니다. `setupBackend`는 이전 실행에서 만들어진 `앱_게시글`, `앱_댓글`, `앱_벌금`, `앱_기기토큰`, `앱_이스터에그`의 데이터를 기존 탭으로 중복 없이 이관하며, 원본 탭과 기존 행은 자동 삭제하지 않습니다. DM 대화는 Supabase에 저장되고 참여자만 읽을 수 있습니다. `DM` 탭은 이전 기록의 원본으로만 남습니다. 대화마다 어디까지 읽었는지와 지금 접속 중인지를 서버에 기록해 대화 상대에게 보여 주며, 메시지 기록은 계정이 강제·자동 삭제될 때 함께 삭제됩니다. 이관은 ID, 기기 토큰, 사용자·이스터에그 조합을 기준으로 반복 실행해도 중복되지 않습니다.

`setupBackend`는 `회원`에 비밀번호 해시·최초 관리자·로그인 이력·비활성 기준일·알림 상태·학번·프로필 사진 URL용 열과 `DM` 탭에 메시지·첨부파일 열, `탐활` 탭을 추가합니다. 신규 가입은 `입학연도-학년-반-두 자리 번호` 형식(1~3학년, 1~4반)의 학번을 요구하며 중복 학번은 허용하지 않습니다. 마이페이지에서 학번을 등록·변경할 수 있고, 이때도 형식과 중복 여부를 확인합니다. 교사 계정에는 학번을 등록할 수 없습니다. 학년·반별 학생 명단은 로그인한 회원에게만 공개되고, 교사는 학급별 명단에 들어가지 않고 별도의 `선생님` 목록에 표시됩니다. 학교 페이지에서 관리자는 회원 권한·학번·작성 제한·비밀번호 초기화·강제 탈퇴를 관리할 수 있습니다. `teacher` 권한은 관리자만 부여할 수 있고, 탐활서는 교사만 발급·수정할 수 있고, 관리자는 삭제만 할 수 있으며, 일반 회원은 볼 수만 있습니다. 탐활서에는 날짜, 시간(오후 1·2면학, 저녁 1~3면학 중 여러 개), 대표 학생과 함께하는 학생, 담당교사(교사 권한 회원), 장소, 비고를 저장합니다. 저녁 3면학은 비고에 ‘3면학 전자기기 필요’가 있을 때만 전자기기를 허용합니다. `탐활` 탭에 필요한 열은 자동으로 추가되고 예전 기록은 그대로 표시됩니다. 관리자·매니저는 게시판에서 글을 삭제할 수 있습니다. 접속 중 여부는 대화 상대에게만 표시하고, 지난 접속 기록은 남기지 않습니다. DM 첨부 URL은 Cloudinary 공개 URL이므로 링크를 가진 사람은 로그인하지 않아도 파일에 접근할 수 있습니다. 프로필 사진은 마이페이지에서 Cloudinary에 업로드하며, 기본적으로 게시판과 같은 Cloudinary 설정을 사용합니다.

이메일 인증은 `ai.jne.kr` 주소만 허용합니다. DM 파일 업로드는 메시지당 50MB 이하이며 Cloudinary 계정의 실제 업로드 제한도 적용됩니다. 메시지 행을 삭제해도 Cloudinary에 올라간 DM 파일은 자동 삭제되지 않으므로, 민감한 자료 공유는 피하고 Cloudinary에서 별도로 관리해야 합니다. 이스터에그 점수는 클라이언트가 제출하므로 순위는 변조 방지 보상에 사용하면 안 됩니다. 벌금·게시판 알림은 앱에 알림 종류만 있고 아직 보내지 않습니다.
