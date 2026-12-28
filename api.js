// 과학구리 데이터 연결 (웹·앱 공용)
//
// 게시판·탐활서·학생 명단·DM은 Apps Script를 거치지 않고 Supabase에서 바로 읽고 씁니다.
// 로그인은 기존 과학구리 로그인(GwakuriAuth)을 그대로 쓰며, 로그인할 때 함께 받은 1회용 토큰을
// Supabase 세션으로 바꿉니다. 권한 검사는 모두 서버(DB 함수)에서 합니다.
(function () {
  const auth = window.GwakuriAuth;
  const config = window.APP_CONFIG || {};
  const session = auth && auth.getSession();
  if (!session || !window.supabase) return;

  const OWNER_KEY = 'gwakuriDmOwner';
  const AUTH_KEY = 'gwakuriDmAuth';
  const TICKET_KEY = 'gwakuriTicket';
  const TICKET_TTL_MS = 50 * 60000;
  const REQUEST_TIMEOUT_MS = 15000;
  const OFFLINE_MESSAGE = '연결이 원활하지 않아요. 인터넷 연결을 확인해주세요.';

  // 로그인 유지 방식을 common.js와 똑같이 맞춥니다. (앱: 계속 유지 / 웹: 탭을 닫으면 끝)
  const store = window.GwakuriRuntime && window.GwakuriRuntime.isNativeApp
    ? window.localStorage : window.sessionStorage;
  const owner = String(session.username || '').trim().toLowerCase();

  function timedFetch(input, init) {
    const options = Object.assign({}, init);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    if (options.signal) options.signal.addEventListener('abort', () => controller.abort());
    options.signal = controller.signal;
    return fetch(input, options).finally(() => clearTimeout(timer));
  }

  const client = window.supabase.createClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      storage: store, storageKey: AUTH_KEY,
      persistSession: true, autoRefreshToken: true, detectSessionInUrl: false
    },
    global: { fetch: timedFetch }
  });

  /** 로그인할 때 받아 둔 1회용 토큰을 꺼냅니다. */
  function takeTicket() {
    try {
      const ticket = JSON.parse(store.getItem(TICKET_KEY));
      store.removeItem(TICKET_KEY);
      return ticket && ticket.owner === owner && Date.now() - ticket.at < TICKET_TTL_MS ? ticket.hash : '';
    } catch (error) {
      return '';
    }
  }

  async function requestTicket() {
    let issued;
    try {
      issued = await auth.call('getDmSession', {});
    } catch (error) {
      throw new Error(OFFLINE_MESSAGE);
    }
    if (!issued || !issued.success) throw new Error(issued && issued.message || '서버에 연결하지 못했어요.');
    return issued.tokenHash;
  }

  let opening = null;
  const renewHandlers = [];

  /** Supabase 로그인을 준비하고 사용자 id를 돌려줍니다. renew면 지금 세션을 버리고 새로 받습니다. */
  function ready(renew) {
    if (!opening || (renew && opening.settled)) {
      const task = open(!!renew);
      task.settled = false;
      task.then(() => { task.settled = true; }, () => { if (opening === task) opening = null; });
      opening = task;
    }
    return opening;
  }

  async function open(renew) {
    const ticket = takeTicket();
    // 방금 로그인했다면 받은 토큰을 먼저 쓰고, 아니면 저장된 세션을 이어서 씁니다.
    if (!ticket && !renew && store.getItem(OWNER_KEY) === owner) {
      const { data, error } = await client.auth.getSession();
      if (data && data.session) return data.session.user.id;
      if (error && error.name === 'AuthRetryableFetchError') throw new Error(OFFLINE_MESSAGE);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const hash = attempt === 0 && ticket ? ticket : await requestTicket();
      const { data, error } = await client.auth.verifyOtp({ token_hash: hash, type: 'magiclink' });
      if (data && data.session) {
        store.setItem(OWNER_KEY, owner);
        return data.session.user.id;
      }
      if (error && error.status === 429) throw new Error('지금 접속이 몰리고 있어요. 1분 뒤에 다시 시도해주세요.');
      if (error && error.name === 'AuthRetryableFetchError') throw new Error(OFFLINE_MESSAGE);
      // 다른 기기와 동시에 연결하면 토큰이 바뀔 수 있어 새로 받아 다시 시도합니다.
    }
    throw new Error('서버에 연결하지 못했어요. 잠시 후 다시 시도해주세요.');
  }

  /** DB 함수를 호출합니다. 실패하면 화면에 그대로 보여 줄 수 있는 문구로 오류를 냅니다. */
  async function rpc(name, params, retried) {
    await ready();
    const { data, error, status } = await client.rpc(name, params || {});
    if (!error) return data;
    const expired = status === 401 || error.message === 'DM_NOT_MEMBER';
    if (expired && !retried) {
      await ready(true);
      renewHandlers.forEach(handler => handler());
      return rpc(name, params, true);
    }
    const failure = new Error(
      expired ? '연결이 만료됐어요. 페이지를 새로고침해주세요.'
        : error.code === 'P0001' ? error.message
          : status ? '서버에서 요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요.' : OFFLINE_MESSAGE
    );
    failure.code = error.message === 'DM_PEER_NOT_FOUND' ? 'PEER' : '';
    throw failure;
  }

  /** 새 글·메시지의 고유 번호. 같은 번호로 다시 보내도 서버에는 하나만 저장됩니다. */
  function newId() {
    if (window.crypto.randomUUID) return window.crypto.randomUUID();
    const bytes = window.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  // ── 접속 상태 알리기 ───────────────────────────────────────────────
  // 화면을 보고 있는 동안 30초마다, DM 화면(dm.js가 있는 화면)인지와 함께 알립니다. 서버는 DM 화면에만 실시간으로 보냅니다. 다른 앱이나 탭으로 가면 15초 뒤 나간 것으로 하고,
  // 창을 그냥 닫으면 서버가 75초 뒤에 나간 것으로 봅니다.
  const HERE_KEY = 'presenceClient';
  let awayTimer = null;
  let here = '';
  try {
    here = sessionStorage.getItem(HERE_KEY) || newId();
    sessionStorage.setItem(HERE_KEY, here); // 화면을 옮겨 다녀도 같은 접속으로 셉니다.
  } catch (error) { here = here || newId(); }

  function ping(isHere) {
    return ready()
      .then(() => rpc('presence_ping', { p_client: here, p_here: isHere, p_dm: !!window.GwakuriDM }))
      .catch(() => {}); // 실패해도 다른 기능은 그대로 씁니다.
  }
  setInterval(() => { if (!document.hidden) ping(true); }, 30000);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(awayTimer);
    if (document.hidden) awayTimer = setTimeout(() => ping(false), 15000);
    else ping(true);
  });
  if (!document.hidden) ping(true);

  window.GwakuriApi = { client, session, ready, rpc, newId, ping, leave() { return ping(false); }, onRenew(handler) { renewHandlers.push(handler); } };

  ready().catch(() => {}); // 화면이 그려지는 동안 미리 연결해 둡니다.
})();
