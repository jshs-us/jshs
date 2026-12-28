// 과학구리 DM (웹·앱 공용)
//
// 화면 코드는 window.GwakuriDM만 사용합니다. 로그인과 요청은 api.js가 맡고,
// 여기서는 실시간 수신과 재연결을 다룹니다.
(function () {
  const api = window.GwakuriApi;
  if (!api) return;
  const { client, session, ready, rpc } = api;

  const POLL_MS = 5000;               // 실시간 연결이 막힌 네트워크에서 새 메시지를 확인하는 간격
  const SUSPEND_AFTER_MS = 60000;     // 화면을 안 보면 연결을 닫습니다. 동시에 연결할 수 있는 수가 200개뿐입니다.
  const STALE_AFTER_MS = 20000;       // 이보다 오래 숨어 있었으면 돌아왔을 때 새로 연결합니다.

  // ── 이벤트 ─────────────────────────────────────────────────────────
  // message: 새 메시지 / reaction: 공감이 바뀜 / read: 누가 어디까지 읽었는지
  // resync: 놓친 메시지가 있을 수 있으니 다시 읽기 / status: 실시간 연결 여부
  const handlers = { message: [], reaction: [], read: [], resync: [], status: [] };
  function emit(type, value) {
    handlers[type].forEach(handler => {
      try { handler(value); } catch (error) { console.error('[DM]', error); }
    });
  }

  // 상대가 아직 DM을 연 적이 없으면 계정을 준비한 뒤 한 번 더 시도합니다.
  async function withPeer(peer, task) {
    try {
      return await task();
    } catch (error) {
      if (error.code !== 'PEER') throw error;
      const prepared = await window.GwakuriAuth.call('ensureDmPeer', { peerUsername: peer });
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
      fileUrl: row.file_url || '', fileName: row.file_name || '', createdAt: row.created_at,
      reply: row.reply ? {
        id: row.reply.id, sender: row.reply.sender, content: row.reply.content || '', fileName: row.reply.file_name || ''
      } : null,
      reactions: row.reactions || []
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
        .on('broadcast', { event: 'reaction' }, event => {
          const row = event.payload;
          if (!row || !row.id) return;
          emit('reaction', { peer: same(row.by, session.username) ? row.to : row.by, id: row.id, reactions: row.reactions || [] });
        })
        .on('broadcast', { event: 'read' }, event => {
          const row = event.payload;
          if (!row || !row.at) return;
          const byMe = same(row.reader, session.username);
          emit('read', { peer: byMe ? row.peer : row.reader, byMe, at: row.at });
        })
        .subscribe(status => {
          if (id !== listenId) return;
          if (status === 'SUBSCRIBED') {
            retries = 0;
            setLive(true);
            // 서버가 이 화면으로 보내기 시작한 뒤에 다시 읽어, 그 사이 도착한 메시지를 놓치지 않습니다.
            api.ping(true).then(() => { if (id === listenId) emit('resync'); });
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
    api.ping(true).then(() => emit('resync'));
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
        lastAt: row.last_at, lastFromMe: !!row.last_from_me, myReadAt: row.my_read_at || ''
      }));
    },

    /** before를 주면 그 메시지보다 오래된 메시지를 읽습니다. */
    async history(peer, before) {
      const result = await withPeer(peer, () => rpc('dm_history', Object.assign(
        { p_peer: peer }, before ? { p_before_at: before.createdAt, p_before_id: before.id } : {}
      )));
      return {
        peer: result.peer, hasMore: result.has_more, archived: !!result.archived, peerReadAt: result.peer_read_at || '',
        messages: result.messages.map(row => toMessage(row, row.from_me))
      };
    },

    /** 구글 시트로 옮긴 예전 기록을 읽습니다. before(메시지)보다 오래된 것부터 거슬러 올라갑니다. */
    async archive(peer, before) {
      await ready();
      const { data, error } = await client.functions.invoke('dm-archive', {
        body: { peer: peer, before: before ? before.createdAt : null }
      });
      if (error) {
        const detail = error.context && error.context.json ? await error.context.json().catch(() => null) : null;
        throw new Error(detail && detail.message || '예전 기록을 불러오지 못했어요. 잠시 후 다시 눌러주세요.');
      }
      return {
        hasMore: data.hasMore,
        messages: data.messages.map(row => Object.assign(toMessage(row, row.from_me), { archived: true }))
      };
    },

    /** 상대의 메시지에 공감합니다. emoji가 null이면 취소합니다. 바뀐 공감 목록을 돌려줍니다. */
    react(id, emoji) { return rpc('dm_react', { p_id: id, p_emoji: emoji }); },

    /** at 시각까지 온 메시지를 읽었다고 상대에게 알립니다. */
    read(peer, at) { return rpc('dm_read', { p_peer: peer, p_at: at }); },

    /** online: 지금 접속 중인 사람들(대화한 적이 있는 사람과 peer) / last: 내 마지막 메시지의 시각 */
    poll(peer) { return rpc('dm_poll', { p_peer: peer || null }); },

    /** id는 화면이 만든 UUID입니다. 같은 id로 다시 보내도 메시지는 하나만 저장됩니다. */
    async send(peer, message) {
      const row = await withPeer(peer, () => rpc('dm_send', Object.assign({
        p_id: message.id, p_peer: peer, p_content: message.content,
        p_file_url: message.fileUrl || null, p_file_name: message.fileName || null
      }, message.reply ? { p_reply_to: message.reply.id } : {})));
      return { peer: row.recipient, message: toMessage(row, true) };
    }
  };

  api.onRenew(() => { if (listenId) listen(); });
})();
