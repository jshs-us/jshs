// 과학구리 알림 (웹·앱 공용)
//
// 처음 로그인했을 때 알림을 받을지 한 번 묻고, 켜면 이 기기를 서버에 등록합니다. 마이페이지에서 언제든 바꿀 수 있습니다.
//   앱       FCM으로 DM과 아침 급식 알림을 받습니다.
//   브라우저  Web Push(sw.js)로 DM 알림을 받습니다. 사이트를 닫아도 브라우저가 켜져 있으면 옵니다.
(function () {
  const api = window.GwakuriApi;
  if (!api) return; // 로그인 전
  const isNative = !!(window.GwakuriRuntime && window.GwakuriRuntime.isNativeApp);
  const plugins = window.Capacitor && window.Capacitor.Plugins || {};
  const push = plugins.PushNotifications;
  const local = plugins.LocalNotifications;
  const CHOICE_KEY = 'gwakuriNotify:' + String(api.session.username || '').trim().toLowerCase();
  const TOKEN_KEY = 'gwakuriPushToken';
  const BLOCKED = isNative
    ? '휴대폰 설정 > 앱 > 과학구리 > 알림에서 알림을 허용한 뒤 다시 켜주세요.'
    : '주소창 왼쪽의 사이트 설정에서 알림을 허용한 뒤 다시 켜주세요.';

  // 알림을 켰는지는 기기마다, 회원마다 따로 기억합니다. (on / off / 아직 안 물어봄)
  function read(key) { try { return localStorage.getItem(key) || ''; } catch (error) { return ''; } }
  function write(key, value) {
    try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch (error) {}
  }

  const supported = isNative
    ? !!push && !(window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'ios')
    : window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  // ── 앱 ─────────────────────────────────────────────────────────────
  async function nativePermission(ask) {
    let state = (await push.checkPermissions()).receive;
    if (ask && state !== 'granted') state = (await push.requestPermissions()).receive;
    return state === 'granted';
  }

  /** 휴대폰의 FCM 토큰을 받습니다. */
  function nativeToken() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('휴대폰의 알림 서비스가 응답하지 않아요. 잠시 후 다시 시도해주세요.')), 15000);
      push.addListener('registration', result => { clearTimeout(timer); resolve(result.value); });
      push.addListener('registrationError', () => {
        clearTimeout(timer);
        reject(new Error('이 휴대폰에서는 알림을 켤 수 없어요. (Google Play 서비스가 필요해요)'));
      });
      push.register();
    });
  }

  async function registerNative() {
    const token = await nativeToken();
    await api.rpc('push_register', { p_kind: 'fcm', p_token: token });
    write(TOKEN_KEY, token);
  }

  if (isNative && push) {
    // 앱을 보고 있을 때는 휴대폰이 알림을 띄우지 않으므로 직접 띄웁니다. (읽고 있는 대화는 서버가 보내지 않습니다)
    push.addListener('pushNotificationReceived', notice => {
      const data = notice && notice.data || {};
      if (!local || !data.title) return;
      local.schedule({ notifications: [{
        id: Date.now() % 2147483647, title: data.title, body: data.body || '',
        channelId: data.channel || 'dm_notice', extra: { route: data.route || '' }
      }] }).catch(() => {});
    });
    if (local) local.addListener('localNotificationActionPerformed', action => {
      const route = action && action.notification && action.notification.extra && action.notification.extra.route;
      if (route) location.href = route;
    });
  }

  // ── 브라우저 ───────────────────────────────────────────────────────
  function keyBytes(text) {
    return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  }
  function sameKey(subscription, key) {
    const used = subscription.options && subscription.options.applicationServerKey;
    if (!used) return true;
    const bytes = new Uint8Array(used);
    return bytes.length === key.length && bytes.every((byte, index) => byte === key[index]);
  }

  async function registerWeb() {
    await navigator.serviceWorker.register('sw.js');
    const worker = await navigator.serviceWorker.ready;
    const response = await fetch(window.APP_CONFIG.SUPABASE_URL + '/functions/v1/push');
    const { publicKey } = await response.json();
    if (!publicKey) throw new Error('알림 서버가 아직 준비되지 않았어요. 잠시 후 다시 시도해주세요.');
    const key = keyBytes(publicKey);
    let subscription = await worker.pushManager.getSubscription();
    if (subscription && !sameKey(subscription, key)) { await subscription.unsubscribe(); subscription = null; }
    if (!subscription) {
      try {
        subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      } catch (error) {
        throw new Error('이 브라우저의 알림 서비스에 연결하지 못했어요. 시크릿 창이 아닌지 확인하거나 다른 브라우저를 써주세요.');
      }
    }
    const { endpoint, keys } = subscription.toJSON();
    await api.rpc('push_register', { p_kind: 'web', p_token: endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth });
    write(TOKEN_KEY, endpoint);
  }

  if (!isNative && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
      if (event.data && event.data.type === 'open' && new URL(event.data.url).origin === location.origin) location.href = event.data.url;
    });
  }

  // ── 켜고 끄기 ──────────────────────────────────────────────────────
  async function enable() {
    if (!supported) throw new Error('이 기기에서는 알림을 쓸 수 없어요.');
    // 브라우저는 버튼을 누른 순간에만 허용 창을 띄워 주므로 가장 먼저 묻습니다.
    const allowed = isNative ? await nativePermission(true) : await Notification.requestPermission() === 'granted';
    if (!allowed) throw new Error(BLOCKED);
    await (isNative ? registerNative() : registerWeb());
    write(CHOICE_KEY, 'on');
  }

  /** 이 기기를 서버에서 지웁니다. 로그아웃할 때도 부르며, 다시 로그인하면 고른 대로 되돌아갑니다. */
  async function release() {
    const token = read(TOKEN_KEY);
    if (!token) return;
    await api.rpc('push_unregister', { p_token: token });
    write(TOKEN_KEY, '');
  }

  async function disable() {
    await release();
    write(CHOICE_KEY, 'off');
  }

  async function status() {
    if (!supported) return 'unsupported';
    if (read(CHOICE_KEY) !== 'on' || !read(TOKEN_KEY)) return 'off';
    const allowed = isNative ? await nativePermission(false) : Notification.permission === 'granted';
    return allowed ? 'on' : 'blocked';
  }

  /** 시험 알림을 보내고 서버가 보낸 결과를 돌려줍니다. ('ok' 또는 오류 문구) */
  async function test() {
    const token = read(TOKEN_KEY);
    await api.rpc('push_test', { p_token: token });
    for (let i = 0; i < 12; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const result = await api.rpc('push_result', { p_token: token });
      if (result) return result;
    }
    return '알림 서버가 응답하지 않아요.';
  }

  // ── 처음 한 번 묻기 ────────────────────────────────────────────────
  function ask() {
    const style = document.createElement('style');
    style.textContent = `
      .notify-ask{position:fixed;left:16px;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:9000;max-width:420px;margin:0 auto;
        background:#fff;color:var(--ink);border:1px solid var(--line);border-radius:16px;padding:20px;box-shadow:0 12px 36px rgba(6,20,66,.24);}
      .notify-ask h2{font-size:17px;font-weight:800;color:var(--navy2);margin-bottom:6px;}
      .notify-ask p{font-size:14px;line-height:1.6;color:var(--muted);word-break:keep-all;}
      .notify-ask p.err{color:#c23b3b;margin-top:8px;}
      .notify-ask div{display:flex;gap:8px;margin-top:16px;}
      .notify-ask button{flex:1;min-height:44px;border:0;border-radius:10px;font:inherit;font-size:15px;font-weight:700;cursor:pointer;background:#eef1f8;color:var(--ink);}
      .notify-ask button.yes{background:var(--navy);color:#fff;}
      @media(min-width:681px){.notify-ask{left:auto;right:24px;bottom:24px;}}`;
    document.head.appendChild(style);
    const card = document.createElement('section');
    card.className = 'notify-ask';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-labelledby', 'notify-ask-title');
    card.innerHTML = `<h2 id="notify-ask-title">DM이 오면 알려드릴까요?</h2>
      <p>${isNative ? '새 DM과 평일 아침 7시 급식 소식을 휴대폰 알림으로 알려드려요.'
        : '이 사이트를 닫아 두어도 브라우저 알림으로 알려드려요. 여럿이 쓰는 컴퓨터에서는 켜지 마세요.'}
        마이페이지에서 바꿀 수 있어요.</p>
      <p class="err" role="alert" hidden></p>
      <div><button type="button" class="no">나중에</button><button type="button" class="yes">알림 받기</button></div>`;
    document.body.appendChild(card);
    const error = card.querySelector('.err');
    const yes = card.querySelector('.yes');
    card.querySelector('.no').addEventListener('click', () => { write(CHOICE_KEY, 'off'); card.remove(); });
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      if (window.GwakuriLoader) window.GwakuriLoader.button(yes, true);
      try {
        await enable();
        card.remove();
      } catch (problem) {
        error.textContent = problem.message;
        error.hidden = false;
        yes.disabled = false;
        if (window.GwakuriLoader) window.GwakuriLoader.button(yes, false);
      }
    });
  }

  async function start() {
    if (!supported) return;
    const choice = read(CHOICE_KEY);
    const allowed = isNative ? await nativePermission(false) : Notification.permission === 'granted';
    if (choice === 'on') {
      // 토큰은 가끔 바뀌므로 앱이나 탭을 켤 때마다 한 번씩 다시 등록합니다.
      const key = 'notifySynced';
      if (!allowed || read(TOKEN_KEY) && sessionStorage.getItem(key)) return;
      await (isNative ? registerNative() : registerWeb());
      sessionStorage.setItem(key, '1');
      return;
    }
    await release(); // 같은 기기를 쓰던 앞사람의 알림이 남아 있으면 끕니다.
    if (choice || !isNative && Notification.permission === 'denied') return;
    setTimeout(ask, 1200);
  }

  window.GwakuriNotify = { enable, disable, release, status, test, isNative };
  start().catch(error => console.warn('[notify]', error && error.message));
})();
