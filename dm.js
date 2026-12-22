// 과학구리 DM 통신 (웹·앱 공용)
//
// 화면 코드는 window.GwakuriDM만 사용합니다. 로그인은 기존 과학구리 로그인(GwakuriAuth)을
// 그대로 쓰고, 처음 한 번만 Apps Script에서 1회용 토큰을 받아 Supabase 세션으로 바꿉니다.
// 그다음부터 DM은 Apps Script를 거치지 않고 Supabase와 직접 주고받습니다.
(function () {
  const auth = window.GwakuriAuth;
  const config = window.APP_CONFIG || {};
  const session = auth && auth.getSession();
  if (!session || !window.supabase) return;

  const OWNER_KEY = 'gwakuriDmOwner';
  const AUTH_KEY = 'gwakuriDmAuth';
  const POLL_MS = 5000;               // 실시간 연결이 막힌 네트워크에서 새 메시지를 확인하는 간격
  const REQUEST_TIMEOUT_MS = 15000;
  const SUSPEND_AFTER_MS = 5 * 60000; // 화면을 오래 안 보면 연결을 닫아 동시 접속 수를 아낍니다.
  const STALE_AFTER_MS = 20000;       // 이보다 오래 숨어 있었으면 돌아왔을 때 새로 연결합니다.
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

  // ── 이벤트 ─────────────────────────────────────────────────────────
  // message: 새 메시지 / resync: 놓친 메시지가 있을 수 있으니 다시 읽기 / status: 실시간 연결 여부
  const handlers = { message: [], resync: [], status: [] };
  function emit(type, value) {
    handlers[type].forEach(handler => {
      try { handler(value); } catch (error) { console.error('[DM]', error); }
    });
  }

  // ── 로그인 연결 ────────────────────────────────────────────────────
  let opening = null;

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
    if (!renew && store.getItem(OWNER_KEY) === owner) {
      const { data, error } = await client.auth.getSession();
      if (data && data.session) return data.session.user.id;
      if (error && error.name === 'AuthRetryableFetchError') throw new Error(OFFLINE_MESSAGE);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let issued;
      try {
        issued = await auth.call('getDmSession', {});
      } catch (error) {
        throw new Error(OFFLINE_MESSAGE);
      }
      if (!issued || !issued.success) throw new Error(issued && issued.message || 'DM에 연결하지 못했어요.');
      const { data, error } = await client.auth.verifyOtp({ token_hash: issued.tokenHash, type: 'magiclink' });
      if (data && data.session) {
        store.setItem(OWNER_KEY, owner);
        return data.session.user.id;
      }
      if (error && error.status === 429) throw new Error('지금 접속이 몰리고 있어요. 1분 뒤에 다시 시도해주세요.');
      // 다른 기기와 동시에 연결하면 토큰이 바뀔 수 있어 한 번 더 받아 봅니다.
    }
    throw new Error('DM에 연결하지 못했어요. 잠시 후 다시 시도해주세요.');
  }

  async function rpc(name, params, retried) {
    await ready();
    const { data, error, status } = await client.rpc(name, params);
    if (!error) return data;
    const expired = status === 401 || error.message === 'DM_NOT_MEMBER';
    if (expired && !retried) {
      await ready(true);
      listen();
      return rpc(name, params, true);
    }
    const failure = new Error(
      expired ? 'DM 연결이 만료됐어요. 페이지를 새로고침해주세요.'
        : error.code === 'P0001' ? error.message
          : status ? 'DM 서버에서 요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요.' : OFFLINE_MESSAGE
    );
    failure.code = error.message === 'DM_PEER_NOT_FOUND' ? 'PEER' : '';
    throw failure;
  }

  // 상대가 아직 DM을 연 적이 없으면 계정을 준비한 뒤 한 번 더 시도합니다.
  async function withPeer(peer, task) {
    try {
      return await task();
    } catch (error) {
      if (error.code !== 'PEER') throw error;
      const prepared = await auth.call('ensureDmPeer', { peerUsername: peer });
      if (!prepared || !prepared.success) {
        throw new Error(prepared && prepared.message || '대화 상대 회원을 찾을 수 없어요.');
      }
      return task();
    }
  }

  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  function toMessage(row, fromMe) {
    return {
      id: row.id, fromMe: fromMe, content: row.content || '',
      fileUrl: row.file_url || '', fileName: row.file_name || '', createdAt: row.created_at
    };
  }

  // ── 실시간 수신 ────────────────────────────────────────────────────
  let live = null;
  let listenId = 0;
  let retries = 0;
  let retryTimer = null;
  let pollTimer = null;
  let suspendTimer = null;
  let suspended = false;
  let hiddenAt = 0;

  function setLive(value) {
    if (value === live) return;
    live = value;
    clearInterval(pollTimer);
    pollTimer = live ? null : setInterval(() => {
      if (!document.hidden && !suspended) emit('resync');
    }, POLL_MS);
    emit('status', live);
  }

  function retryLater() {
    setLive(false);
    clearTimeout(retryTimer);
    if (suspended) return;
    retryTimer = setTimeout(listen, Math.min(30000, 1000 * Math.pow(2, retries++)));
  }

  async function disconnect() {
    // 끊긴 소켓에서는 응답이 오지 않을 수 있으므로 오래 기다리지 않습니다.
    await Promise.race([
      (async () => { await client.realtime.disconnect(); await client.removeAllChannels(); })().catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 2000))
    ]);
  }

  async function listen() {
    const id = ++listenId;
    suspended = false;
    clearTimeout(retryTimer);
    try {
      await disconnect();
      const userId = await ready();
      await client.realtime.setAuth();
      if (id !== listenId) return;
      client.channel('dm:' + userId, { config: { private: true } })
        .on('broadcast', { event: 'message' }, event => {
          const row = event.payload;
          if (!row || !row.id) return;
          const fromMe = same(row.sender, session.username);
          emit('message', { peer: fromMe ? row.recipient : row.sender, message: toMessage(row, fromMe) });
        })
        .subscribe(status => {
          if (id !== listenId) return;
          if (status === 'SUBSCRIBED') {
            retries = 0;
            setLive(true);
            emit('resync'); // 연결되기 직전에 도착한 메시지를 놓치지 않습니다.
          } else {
            listenId++;
            retryLater();
          }
        });
    } catch (error) {
      if (id === listenId) retryLater();
    }
  }

  function suspend() {
    suspended = true;
    listenId++;
    clearTimeout(retryTimer);
    setLive(false);
    disconnect();
  }

  document.addEventListener('visibilitychange', () => {
    clearTimeout(suspendTimer);
    if (document.hidden) {
      hiddenAt = Date.now();
      suspendTimer = setTimeout(suspend, SUSPEND_AFTER_MS);
      return;
    }
    emit('resync');
    if (!live || Date.now() - hiddenAt > STALE_AFTER_MS) { retries = 0; listen(); }
  });
  window.addEventListener('online', () => { retries = 0; emit('resync'); listen(); });

  // ── 화면에서 쓰는 기능 ─────────────────────────────────────────────
  window.GwakuriDM = {
    on(type, handler) { handlers[type].push(handler); },
    start() { listen(); },

    async threads() {
      return (await rpc('dm_threads', {})).map(row => ({
        peer: row.peer, image: row.image || '', preview: row.preview || '',
        lastAt: row.last_at, lastFromMe: !!row.last_from_me
      }));
    },

    /** before를 주면 그 메시지보다 오래된 메시지를 읽습니다. */
    async history(peer, before) {
      const result = await withPeer(peer, () => rpc('dm_history', Object.assign(
        { p_peer: peer }, before ? { p_before_at: before.createdAt, p_before_id: before.id } : {}
      )));
      return {
        peer: result.peer, hasMore: result.has_more,
        messages: result.messages.map(row => toMessage(row, row.from_me))
      };
    },

    /** id는 화면이 만든 UUID입니다. 같은 id로 다시 보내도 메시지는 하나만 저장됩니다. */
    async send(peer, message) {
      const row = await withPeer(peer, () => rpc('dm_send', {
        p_id: message.id, p_peer: peer, p_content: message.content,
        p_file_url: message.fileUrl || null, p_file_name: message.fileName || null
      }));
      return { peer: row.recipient, message: toMessage(row, true) };
    }
  };

  ready().catch(() => {}); // 화면이 그려지는 동안 미리 연결해 둡니다.
})();
