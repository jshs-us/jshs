/* 과학구리 로딩 애니메이션 — 구리 원자
 *
 * 구리의 전자 29개가 실제 배치(2·8·18·1)대로 핵을 돕니다. 바깥 껍질에 혼자 있는 노란 전자가
 * 안쪽으로 떨어질 때마다 구리의 불꽃 반응 색인 청록빛을 냅니다.
 *
 * 쓰는 법
 *   - 불러오는 칸(BLOCKS)의 문구가 "중..."으로 끝나면 원자가 자동으로 붙습니다.
 *   - 안내 문구(STATUS)가 "중..."으로 끝나면 글자 앞에 작은 원자가 자동으로 붙습니다.
 *   - 버튼: GwakuriLoader.button(버튼, true) / GwakuriLoader.button(버튼, false)
 *   - 직접 넣기: 칸.appendChild(GwakuriLoader.atom({ size: 72 }))
 * 이 파일은 웹(jshs)과 앱(JSHSapp/www)에서 똑같이 씁니다.
 */
(function(){
  if(window.GwakuriLoader) return;

  const SHELLS = [[2, 20, 2.7], [8, 30, 2.4], [18, 41, 2.2]]; // [전자 수, 껍질 반지름, 전자 크기]
  const OUTER = 54;
  const BLOCKS = '.loading,.bw-preview-empty,.hw-loading,.tt-loading,.cal-loading,.meal-loading,.mp-loading,.activity-loading,.school-loading';
  const STATUS = '.bw-authmsg,.msg,.mp-msg,.mp-profile-hint,.activity-status,.school-message-time,.school-messages-older,.bw-egg-empty,#activity-result-count,#mp-email,#meal-current';
  const WORKING = /중(\.\.\.|…)( \d+%)?$/;
  const WELCOME = 'gwakuriWelcome';
  const FACTS = [
    '구리의 원자번호는 29번이에요. 지금 도는 전자도 29개예요.',
    '구리의 전자는 안쪽부터 2, 8, 18, 1개씩 돌아요.',
    '혼자 도는 노란 전자 덕분에 구리는 전기가 잘 통해요.',
    '구리를 불꽃에 넣으면 이 청록빛이 나와요.'
  ];

  const style = document.createElement('style');
  style.textContent = `
.gw-atom{--gw:72px;--gw-dot:#12296f;--gw-ring:rgba(9,31,98,.14);--gw-free:#e0a800;--gw-flame:#12a88c;
  position:relative;display:inline-block;width:var(--gw);height:var(--gw);vertical-align:middle;flex:none;}
.gw-atom.on-dark{--gw-dot:#b9c6ee;--gw-ring:rgba(255,255,255,.17);--gw-free:#ffec00;--gw-flame:#3fe0c0;}
.gw-atom svg,.gw-orbit,.gw-wave{position:absolute;top:0;left:0;width:100%;height:100%;display:block;}
.gw-atom svg{overflow:visible;will-change:transform;}
.gw-ring{fill:none;stroke:var(--gw-ring);stroke-width:1;}
.gw-e{fill:var(--gw-dot);transition:opacity .16s;}
.gw-free{fill:var(--gw-free);}
.gw-trail{fill:none;stroke:var(--gw-free);stroke-width:2.6;}
.gw-core{position:absolute;top:50%;left:50%;width:22%;height:22%;margin:-11% 0 0 -11%;border-radius:50%;
  background:radial-gradient(circle at 34% 30%,#f3b98a 0%,#c8713a 46%,#8a4119 100%);}
.gw-wave{border-radius:50%;box-sizing:border-box;border:2px solid var(--gw-flame);opacity:0;transform:scale(.66);}
.gw-s0{animation:gw-turn 3.2s linear infinite;}
.gw-s1{animation:gw-turn 6.4s linear infinite reverse;}
.gw-s2{animation:gw-turn 12s linear infinite;}
.gw-s3{animation:gw-turn 1.6s linear infinite;}
.gw-orbit{animation:gw-drop 3.2s ease-in-out infinite;}
.gw-wave{animation:gw-emit 3.2s ease-out infinite;}
.gw-core{animation:gw-glow 3.2s ease-out infinite;}
@keyframes gw-turn{to{transform:rotate(360deg);}}
@keyframes gw-drop{0%,58%,100%{transform:scale(1);}70%{transform:scale(.76);}80%{transform:scale(.76);}}
@keyframes gw-emit{0%,69%{opacity:0;transform:scale(.72);}71%{opacity:.95;transform:scale(.76);}100%{opacity:0;transform:scale(1.32);}}
@keyframes gw-glow{0%,69%,100%{box-shadow:0 0 0 0 rgba(63,224,192,0);}76%{box-shadow:0 0 calc(var(--gw)*.12) calc(var(--gw)*.03) rgba(63,224,192,.75);}}
.gw-atom.is-filling svg,.gw-atom.is-filling .gw-orbit,.gw-atom.is-filling .gw-wave,.gw-atom.is-filling .gw-core{animation:none;}
.gw-off{opacity:0;}

.gw-load{display:flex!important;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;
  animation:gw-in .3s .1s both;}
@keyframes gw-in{from{opacity:0;}to{opacity:1;}}

.gw-busy::before,.gw-working::after{content:"";display:inline-block;width:1.25em;height:1.25em;border-radius:50%;
  background:radial-gradient(circle at 50% 6%,#e0a800 0 11%,transparent 14%),
    radial-gradient(circle,#c0692f 0 24%,transparent 28%),
    radial-gradient(circle,transparent 0 53%,rgba(110,125,170,.5) 56% 62%,transparent 65%);
  animation:gw-turn .9s linear infinite;}
.gw-busy::before{margin-right:.5em;vertical-align:-.25em;}
.gw-working{position:relative;color:transparent!important;opacity:1!important;}
.gw-working>*{visibility:hidden;}
.gw-working::after{position:absolute;top:50%;left:50%;margin:-.7em 0 0 -.7em;width:1.4em;height:1.4em;font-size:15px;}

.gw-stage{position:absolute;top:0;right:0;bottom:0;left:0;display:flex;flex-direction:column;align-items:center;justify-content:center;
  padding:24px;text-align:center;color:#fff;opacity:0;visibility:hidden;transition:opacity .25s,visibility 0s .25s;}
.gw-stage .gw-atom{--gw:168px;}
.gw-stage-text{margin-top:30px;font-size:18px;font-weight:800;letter-spacing:-.02em;}
.gw-stage-fact{margin-top:8px;min-height:3.2em;max-width:19em;font-size:14px;line-height:1.6;color:rgba(255,255,255,.72);word-break:keep-all;transition:opacity .3s;}
.gw-on .gw-stage{opacity:1;visibility:visible;transition:opacity .25s;}
.gw-on .bw-authbox{opacity:0;visibility:hidden;transform:scale(.96);}
.bw-authbox{transition:opacity .2s,transform .25s;}

.gw-cover{position:fixed;top:0;right:0;bottom:0;left:0;z-index:999998;display:flex;align-items:center;justify-content:center;}
.gw-cover.is-page{background:rgba(244,246,251,.78);animation:gw-in .2s both;}
.gw-cover.is-welcome{z-index:999999;pointer-events:none;background:linear-gradient(155deg,var(--navy,#091f62) 0%,var(--navy2,#061442) 100%);animation:gw-leave .8s ease-in both;}
.is-welcome .gw-stage{opacity:1;visibility:visible;}
.is-welcome .gw-s0,.is-welcome .gw-s1,.is-welcome .gw-s2,.is-welcome .gw-orbit{animation:gw-fly .8s cubic-bezier(.3,0,.6,1) both;}
.is-welcome .gw-wave{animation:gw-burst .8s ease-out both;}
@keyframes gw-leave{0%,35%{opacity:1;}100%{opacity:0;}}
@keyframes gw-fly{to{transform:scale(2.3) rotate(80deg);opacity:0;}}
@keyframes gw-burst{0%{opacity:1;transform:scale(.4);}100%{opacity:0;transform:scale(3.4);}}

.gw-pull{display:flex;align-items:center;justify-content:center;gap:10px;}
.gw-pull .gw-atom{--gw:40px;}

@media(prefers-reduced-motion:reduce){
  .gw-atom svg,.gw-orbit,.gw-wave,.gw-load{animation:none;}
  .gw-core,.gw-busy::before,.gw-working::after{animation:gw-dim 1.8s ease-in-out infinite;}
  .gw-cover.is-welcome{animation-duration:.3s;}
  .is-welcome .gw-s0,.is-welcome .gw-s1,.is-welcome .gw-s2,.is-welcome .gw-orbit,.is-welcome .gw-wave{animation:none;}
}
@keyframes gw-dim{50%{opacity:.45;}}
`;
  document.head.appendChild(style);

  const point = (radius, turn)=>{
    const a = turn * Math.PI * 2 - Math.PI / 2;
    return [(60 + radius * Math.cos(a)).toFixed(2), (60 + radius * Math.sin(a)).toFixed(2)];
  };
  const shellMarkup = SHELLS.map(([count, radius, size], index)=>{
    const dots = Array.from({ length: count }, (_, i)=>{
      const [x, y] = point(radius, i / count);
      return `<circle class="gw-e" cx="${x}" cy="${y}" r="${size}"/>`;
    }).join('');
    return `<svg class="gw-s${index}" viewBox="0 0 120 120"><circle class="gw-ring" cx="60" cy="60" r="${radius}"/>${dots}</svg>`;
  }).join('');
  const trail = Array.from({ length: 7 }, (_, i)=>{
    const [x1, y1] = point(OUTER, -.035 * (i + 1)), [x2, y2] = point(OUTER, -.035 * i);
    return `<path class="gw-trail" opacity="${(.62 * (1 - i / 7)).toFixed(2)}" d="M${x1} ${y1}A${OUTER} ${OUTER} 0 0 1 ${x2} ${y2}"/>`;
  }).join('');
  const [freeX, freeY] = point(OUTER, 0);
  const markup = `<span class="gw-wave"></span>${shellMarkup}<span class="gw-orbit"><svg class="gw-s3" viewBox="0 0 120 120">` +
    `<circle class="gw-ring" cx="60" cy="60" r="${OUTER}"/>${trail}<circle class="gw-e gw-free" cx="${freeX}" cy="${freeY}" r="4.6"/></svg></span><span class="gw-core"></span>`;

  /** 원자 하나를 만듭니다. size: 지름(px), dark: 어두운 배경 위에 놓을 때 true */
  function atom(options){
    const { size, dark } = options || {};
    const node = document.createElement('span');
    node.className = 'gw-atom' + (dark ? ' on-dark' : '');
    node.setAttribute('aria-hidden', 'true');
    if(size) node.style.setProperty('--gw', size + 'px');
    node.innerHTML = markup;
    return node;
  }

  /** 전자를 안쪽부터 ratio(0~1)만큼 채웁니다. 1이면 29개가 모두 차고 돌기 시작합니다. */
  function fill(node, ratio){
    const electrons = node.querySelectorAll('.gw-e');
    const count = Math.floor(Math.max(0, Math.min(1, ratio)) * electrons.length);
    electrons.forEach((electron, i)=>electron.classList.toggle('gw-off', i >= count));
    node.querySelectorAll('.gw-trail').forEach(part=>part.classList.toggle('gw-off', count < electrons.length));
    node.classList.toggle('is-filling', count < electrons.length);
  }

  /** 버튼 글자 자리에 작은 원자를 돌립니다. 0.15초 안에 끝나는 일은 깜빡이지 않게 그냥 둡니다. */
  const buttonTimers = new WeakMap();
  function button(element, working){
    clearTimeout(buttonTimers.get(element));
    if(working){
      element.setAttribute('aria-busy', 'true');
      buttonTimers.set(element, setTimeout(()=>element.classList.add('gw-working'), 150));
    }else{
      element.removeAttribute('aria-busy');
      element.classList.remove('gw-working');
    }
  }

  // ── 문구가 "중..."으로 끝나는 칸에 자동으로 붙이기 ──
  function decorate(element){
    if(element.children.length) return;
    const text = element.textContent.trim();
    if(element.matches(BLOCKS)){
      if(!WORKING.test(text)){ element.classList.remove('gw-load'); return; }
      const label = document.createElement('span');
      label.textContent = text.replace(/(\.\.\.|…)$/, '');
      element.textContent = '';
      element.classList.add('gw-load');
      element.append(atom({ size: element.matches('.bw-preview-empty,.school-loading') ? 56 : 84 }), label);
    }else if(element.matches(STATUS)){
      element.classList.toggle('gw-busy', WORKING.test(text));
    }
  }
  const targets = BLOCKS + ',' + STATUS;
  function scan(root){
    if(root.nodeType !== 1) return;
    if(root.matches(targets)) decorate(root);
    root.querySelectorAll(targets).forEach(decorate);
  }
  new MutationObserver(records=>records.forEach(record=>{
    const parent = record.target.nodeType === 1 ? record.target : record.target.parentElement;
    if(!parent) return;
    // 불러오기가 끝나 내용이 바뀐 칸은 가운데 정렬을 풉니다.
    if(parent.classList.contains('gw-load') && !parent.querySelector('.gw-atom')) parent.classList.remove('gw-load');
    if(parent.matches(targets)) decorate(parent);
    record.addedNodes.forEach(scan);
  })).observe(document.documentElement, { childList: true, characterData: true, subtree: true });
  scan(document.documentElement);

  // ── 로그인·가입: 카드가 물러나고 원자가 화면을 채웁니다 ──
  function stageNode(){
    const node = document.createElement('div');
    node.className = 'gw-stage';
    node.setAttribute('role', 'status');
    node.appendChild(atom({ dark: true }));
    const text = document.createElement('p'), fact = document.createElement('p');
    text.className = 'gw-stage-text';
    text.textContent = '\u00a0'; // 글자가 없을 때도 원자가 같은 자리에 있게 합니다.
    fact.className = 'gw-stage-fact';
    fact.setAttribute('aria-hidden', 'true');
    node.append(text, fact);
    return { node, text, fact };
  }
  function stage(gate){
    const { node, text, fact } = stageNode();
    gate.appendChild(node);
    let startedAt = 0, timer = 0, index = 0;
    function nextFact(){
      fact.style.opacity = 0;
      timer = setTimeout(()=>{
        fact.textContent = FACTS[index++ % FACTS.length];
        fact.style.opacity = 1;
        timer = setTimeout(nextFact, 4500);
      }, 300);
    }
    return {
      start(message){
        text.textContent = message;
        fact.textContent = '';
        index = 0;
        startedAt = Date.now();
        gate.scrollTop = 0;
        gate.classList.add('gw-on');
        clearTimeout(timer);
        timer = setTimeout(nextFact, 2500); // 금방 끝나면 읽을거리를 띄우지 않습니다.
      },
      say(message){ text.textContent = message; },
      /** 실패했을 때 입력 카드로 돌아갑니다. 너무 빨리 끝나면 깜빡이지 않게 잠깐 기다립니다. */
      async stop(){
        await new Promise(resolve=>setTimeout(resolve, Math.max(0, 600 - (Date.now() - startedAt))));
        clearTimeout(timer);
        gate.classList.remove('gw-on');
      },
      /** 성공: 다음 화면이 준비되면 그 위에서 원자가 퍼지며 사라집니다. 기다리는 시간은 늘지 않습니다. */
      success(){ clearTimeout(timer); try{ sessionStorage.setItem(WELCOME, String(Date.now())); }catch(e){} }
    };
  }
  function welcome(){
    let at = 0;
    try{ at = Number(sessionStorage.getItem(WELCOME)); sessionStorage.removeItem(WELCOME); }catch(e){}
    if(!at || Date.now() - at > 15000 || !document.body) return;
    const cover = document.createElement('div');
    cover.className = 'gw-cover is-welcome';
    cover.setAttribute('aria-hidden', 'true');
    cover.appendChild(stageNode().node);
    document.body.appendChild(cover);
    setTimeout(()=>cover.remove(), 900);
  }

  // ── 다른 화면으로 넘어갈 때: 0.4초 안에 안 열리면 원자를 보여 줍니다 ──
  let pageTimer = 0, pageCover = null;
  function clearPage(){
    clearTimeout(pageTimer);
    if(pageCover){ pageCover.remove(); pageCover = null; }
  }
  document.addEventListener('click', event=>{
    const link = event.target.closest && event.target.closest('a[href]');
    if(!link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if(link.target && link.target !== '_self' || link.hasAttribute('download')) return;
    const url = new URL(link.href, location.href);
    if(url.origin !== location.origin || url.pathname === location.pathname && url.hash) return;
    clearPage();
    pageTimer = setTimeout(()=>{
      pageCover = document.createElement('div');
      pageCover.className = 'gw-cover is-page';
      pageCover.setAttribute('role', 'status');
      pageCover.setAttribute('aria-label', '화면을 여는 중');
      pageCover.appendChild(atom({ size: 96 }));
      document.body.appendChild(pageCover);
      pageTimer = setTimeout(clearPage, 12000); // 연결이 끊겨 못 넘어가면 원래 화면을 돌려줍니다.
    }, 400);
  });
  window.addEventListener('pageshow', clearPage);

  window.GwakuriLoader = { atom, fill, button, stage, welcome };
})();
