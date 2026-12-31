// 반별 시간표 불러오기 (시간표 화면과 홈 화면이 함께 씁니다)
//
// member 함수가 학번으로 내 반을 찾아 그 반의 구글 스프레드시트를 읽어 줍니다. (supabase/functions/member/timetable.ts)
// 마지막으로 본 시간표를 이 기기에 적어 두고 먼저 보여 준 뒤 새로 받은 것으로 바꿉니다.
(function () {
  const auth = window.GwakuriAuth;
  const session = auth && auth.getSession();
  if (!session) return;
  const KEY = 'gwakuriTimetable:' + String(session.username || '').trim().toLowerCase();

  function saved() {
    try { return JSON.parse(localStorage.getItem(KEY)); } catch (error) { return null; }
  }
  function keep(result) {
    try { localStorage.setItem(KEY, JSON.stringify(result)); } catch (error) { /* 저장하지 못해도 볼 수 있습니다. */ }
  }

  window.GwakuriTimetable = {
    /** 이 기기에 적어 둔 마지막 시간표. 없으면 null입니다. */
    saved,
    keep,
    /** 시간표를 받습니다. className이 없으면 마지막에 고른 반이나 내 반입니다. */
    async load(className) {
      const last = saved();
      const chosen = className || (last && last.canChoose && last.className) || '';
      const result = await auth.call('timetable', { className: chosen });
      if (!result || !result.success) throw new Error((result && result.message) || '시간표를 불러오지 못했어요.');
      if (result.periods) keep(result);
      return result;
    },
    async save(className, changes) {
      const result = await auth.call('saveTimetable', { className, changes });
      if (!result || !result.success) throw new Error((result && result.message) || '저장하지 못했어요.');
      return result;
    },
    /** 오늘 요일 (일~토) */
    today: () => '일월화수목금토'[new Date().getDay()],
    className: name => name.replace('-', '학년 ') + '반'
  };
})();
