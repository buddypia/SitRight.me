/**
 * Feature-map viewer, browser side. `client` is never called in Node: view-html.mjs embeds its source
 * text (`client.toString()`) as the page's only script, so it must stay self-contained — no imports,
 * no closure over module scope.
 *
 * Why a real function instead of a string: the code is parsed, linted and formatted like any other
 * module, and no template-literal escaping stands between the source and what the browser runs.
 *
 * Safety: document text reaches the DOM through `esc` first; links are limited to http(s) and to
 * documents inside the map. The page's CSP allows this script by hash and nothing else.
 *
 * Korean only: the builder reads this page in Korean and there is no language switch. Raw state names
 * stay in the data; the page shows their Korean labels (DATA.labels).
 *
 * Two hosts: standalone (a generated project, file://) the page owns its theme toggle and starts dark;
 * framed by Console (`?embed=1`) it hides its own brand row, sends links that leave the page to the top
 * window, and follows Console's theme by watching `data-theme` on the parent document's root element.
 * Why the attribute and not a storage key: the attribute is what Console's own stylesheet obeys, so the two
 * cannot disagree; a copied storage key name drifted once (`console-theme` vs Console's real key) and left
 * the map dark inside a light Console. A frame that cannot reach its parent (another origin) keeps its own
 * toggle, like standalone.
 *
 * Boundary-uniform: node built-ins and relative imports only (this file has neither).
 */

/* global document, window, navigator, buildWorkOrder, URLSearchParams, MutationObserver */

export function client() {
  const DATA = JSON.parse(document.getElementById('fm-data').textContent);

  // A file: page or a private window may refuse storage; the page then keeps what it holds in memory,
  // which lasts until the tab closes — the packet and the basket still work inside one sitting.
  const memory = new Map();
  const store = {
    get(key) {
      if (memory.has(key)) return memory.get(key);
      try {
        const raw = window.localStorage.getItem(key);
        return raw === null ? null : JSON.parse(raw);
      } catch {
        return null;
      }
    },
    set(key, value) {
      memory.set(key, value);
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* memory already holds it */
      }
    },
  };
  const PREFS_KEY = 'featureMap.prefs.v1';
  const SCOPE = DATA.storeScope || 'default';
  const scoped = (key) => `${key}.${SCOPE}`;
  const REVIEW_KEY = scoped('featureMap.review.v1');
  const prefs = store.get(PREFS_KEY) || {};

  // ── host: standalone or framed by Console ──────────────────────────────────────

  const EMBED = new URLSearchParams(window.location.search).get('embed') === '1';
  const root = document.documentElement;

  /** The parent document's root when framed by a same-origin host (Console); null standalone or cross-origin. */
  const themeHost = (() => {
    if (!EMBED || window.parent === window) return null;
    try {
      return window.parent.document.documentElement;
    } catch {
      return null;
    }
  })();
  const themeOf = (value) => (value === 'light' ? 'light' : 'dark');
  const currentTheme = () => themeOf(themeHost ? themeHost.dataset.theme : prefs.theme);
  const applyTheme = () => {
    root.dataset.theme = currentTheme();
  };
  applyTheme();
  if (EMBED) root.dataset.embed = '1';
  if (themeHost) new MutationObserver(applyTheme).observe(themeHost, { attributes: true, attributeFilter: ['data-theme'] });

  const TEXT = {
    title: '기능 지도',
    features: '기능',
    progress: '전체 진행도',
    done: '완료',
    active: '진행 중',
    stopped: '멈춤',
    archived: '보관',
    flow: '흐름',
    search: '기능 · ID 검색',
    noMatch: '조건에 맞는 기능이 없습니다.',
    noFeatures: '아직 기능이 없습니다.',
    pick: '왼쪽 목록이나 아래 요약에서 기능을 고르면 상태와 문서를 볼 수 있습니다.',
    domains: '도메인별 진행',
    domain: '도메인',
    count: '기능 수',
    issues: '원천 문제',
    noIssues: '원천 문제 없음.',
    code: '코드',
    message: '메시지',
    summary: '요약',
    state: '상태',
    next: '다음 파이프라인',
    task: '현재 작업',
    nextActions: '다음 할 일',
    blockers: '막힌 것',
    why: '왜',
    frs: '기능 요구사항',
    weight: '가중치',
    history: '이력',
    docs: '문서',
    noDocs: '이 기능 폴더에 문서가 없습니다.',
    truncated: '일부만 표시합니다 — 파일이 뷰어 한도보다 큽니다. 나머지는 파일을 여세요.',
    none: '—',
    all: '현황으로',
    phase_idle: '대기',
    phase_discovery: '발견',
    phase_spec: '스펙',
    phase_ui: '화면 승인',
    phase_build: '구현',
    phase_review: '검증',
    phase_done: '완료',
    phase_stopped: '멈춤',
    phase_archived: '보관',
    kind_brief: '브리프',
    kind_spec: '스펙',
    kind_screen: '화면',
    kind_doc: '문서',
    journey: '프로덕트 여정',
    pipeline: '생성 파이프라인',
    nowStep: '지금 여기',
    whyStep: '왜 하나요?',
    goal: '이유',
    yourPart: '내가 할 일',
    aiPart: 'AI 가 할 일',
    evidence: '끝났다는 증거',
    howTo: '방법',
    queue: '지금 할 일',
    queueEmpty: '기다리는 일이 없습니다.',
    you: '나',
    ai: 'AI',
    timebox: '기한',
    source: '출처',
    copy: '지시 복사',
    copied: '복사됨',
    humanNeeded: '사람 조치 필요',
    humanNeededSub: '아래 칸에서 바로 처리',
    activeSub: '발견부터 검증 단계까지',
    stoppedSub: '차단 · 사용자 대기 · 실패',
    doneSub: '보관 제외 기준',
    reach: '어디까지 왔나',
    reachHint: '기능이 지금 머무는 단계 · 누르면 그 단계 기능만 목록에 보입니다',
    outOfFlow: '흐름 밖',
    stageCount: '개',
    asks: '사람이 처리할 것',
    asksHint: '급한 순 · 칸 안은 우선순위 점수가 큰 순 (점수 뜻: 아래 기능 상세에 설명)',
    asksNone: '지금 사람이 처리할 일이 없습니다.',
    seeAll: '모두 보기',
    more: '외',
    activeHead: '진행 중 · 다음 할 일',
    activeHint: '우선순위 점수가 큰 기능 8개',
    noActive: '진행 중인 기능이 없습니다.',
    next1: '다음',
    badge_override: '건너뜀',
    badge_stale_snapshot: '오래된 안내일 수 있음',
    sev_block: '막힘',
    sev_act: '할 일',
    sev_info: '참고',
    status_done: '완료',
    status_current: '지금',
    status_attention: '확인 필요',
    status_blocked: '막힘',
    status_pending: '대기',
    status_unknown: '기록 없음',
    home: '현황',
    board: '요구사항',
    lens: '묶기',
    lens_domain: '도메인',
    lens_step: '단계',
    lens_approval: '화면 승인',
    noStep: '단계 없음',
    noApproval: '요청 전',
    noScreens: '화면 없음',
    stepRail: '기능 STEP',
    ask: '나에게 묻는 것',
    purpose: '왜 / 성공 기준',
    noWhy: 'CONTEXT·BRIEF·SPEC 어디에도 목적이 없습니다. 목적이 적히기 전에는 이 기능을 승인하지 마세요.',
    decisions: '결정 이력',
    noDecisions: '기록된 결정이 없습니다.',
    approval: '화면 승인',
    approvedAt: '승인일',
    revisions: '수정 횟수',
    note: '메모',
    rice: '우선순위 점수',
    riceHelp: '우선순위 점수(RICE) = 얼마나 많은 사람에게 닿고 × 얼마나 효과가 크고 × 얼마나 확신하는가 ÷ 만드는 데 드는 노력. 클수록 먼저 만들 기능입니다.',
    source_docs: '원문',
    feature: '기능',
    query: '요구사항 검색',
    anyStatus: '모든 상태',
    anyDomain: '모든 도메인',
    noFrs: '조건에 맞는 요구사항이 없습니다.',
    verdict: '화면 판정',
    v_ok: 'OK',
    v_fix: '요수정',
    v_hold: '보류',
    verdictNote: '메모 (요수정은 필수 — 판정 패킷에 포함)',
    nextUnjudged: '다음 미판정 기능',
    packetCopy: '화면 판정 결과 복사',
    basket: '작업 바구니',
    add: '+ 바구니',
    added: '담김',
    basketEmpty: '바구니가 비었습니다. + 바구니 로 기능·요구사항·STEP 을 담으세요.',
    workType: '작업 유형',
    workNote: '하고 싶은 일',
    orderCopy: 'CLI 지시 복사',
    clear: '비우기',
    remove: '빼기',
    declareLaunched: '출시함 선언',
    launchDate: '출시일',
    declareNote: '메모',
    review_D7: 'D7 확인함',
    review_D30: 'D30 확인함',
    declared: '판정 패킷에 담김 (record 가 기록)',
    decl_launched: '출시',
    decl_signal_review: '신호 확인',
    type_new: '새 기능',
    type_modify: '기능 수정',
    type_bug: '버그 수정',
    type_ui: '화면 수정',
    type_experiment: '검증 실험',
    type_docs: '문서 정리',
    themeLight: '밝게',
    themeDark: '어둡게',
    tab_all: '전체',
    tab_todo: '미판정',
    tab_done: '판정함',
    queueTitle: '리뷰 큐',
    shown: '개 기능',
    clearFilters: '필터 해제',
    stage: '단계',
    attn: '처리 필요',
    statesFilter: '상태',
    reviewsFilter: '승인',
    driftFilter: '괴리·차단',
    driftBadge: '진척 괴리',
    successCriteria: '성공 기준',
    codeMap: '코드 지도',
    noCodeMap: '연결된 코드 경로가 없습니다.',
    contracts: '실행 계약 (@contract)',
    acHead: '완료 조건 (AC)',
    ecHead: '경계 상황 (EC)',
    efHead: '예외 흐름 (EF)',
    implFiles: '구현 파일',
    crumbMap: '지도',
    unrecorded: '증거가 기록되지 않은 단계',
    unrecordedNote: '완료로 기록된 기능이라 경고하지 않습니다. 참고용입니다.',
    keys: '단축키: j 다음 기능 · k 이전 기능 · 1 OK · 2 요수정 · 3 보류 (화면 판정) · n 다음 미판정 기능 · / 검색 · r 요구사항 · c 작업 바구니 · m 현황 · b 뒤로',
  };
  const t = (key) => TEXT[key] ?? key;

  const stateLabel = (state) => (state ? DATA.labels.states[state] || state : '(상태 없음)');
  const uiLabel = (status) => DATA.labels.ui[status] || status;
  const FR_LABELS = { completed: '완료', in_progress: '진행 중', pending: '대기', unknown: '알 수 없음' };
  const frLabel = (status) => FR_LABELS[status] || status;

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  /**
   * h('a', { class: 'x', href }, child, …): attributes set to null/false are skipped, strings become text nodes.
   * Framed by Console, a link that leaves this page (anything but a #fragment) opens in the top window.
   */
  const leavesPage = (el) => {
    const target = el.getAttribute('href');
    return target !== null && !target.startsWith('#') && !el.hasAttribute('target');
  };

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : String(v));
    }
    if (EMBED && tag === 'a' && leavesPage(el)) el.setAttribute('target', '_top');
    for (const kid of kids.flat(Infinity)) {
      if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
    }
    return el;
  }

  const featureById = new Map(DATA.features.map((f) => [f.id, f]));
  const docOwner = new Map();
  for (const f of DATA.features) for (const d of f.docs) docOwner.set(d.path, f.id);

  const href = (featureId, docPath) =>
    `#/${encodeURIComponent(featureId)}${docPath ? `/${encodeURIComponent(docPath)}` : ''}`;

  const BOARD = '~requirements';
  const FLOW = '~flow';

  /** The hash without its `?filters` tail, split into [id, doc]. */
  function route() {
    const [id, doc] = window.location.hash
      .replace(/^#\/?/, '')
      .split('?')[0]
      .split('/')
      .map((part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return '';
        }
      });
    const feature = featureById.get(id) || null;
    return { feature, doc: (feature && feature.docs.find((d) => d.path === doc)) || null, board: id === BOARD, flow: id === FLOW };
  }

  // ── list filters: kept in the address and in storage ────────────────────────

  const FILTERS_KEY = scoped('featureMap.filters.v1');
  const FILTER_DEFAULTS = { tab: 'all', lens: 'domain', stage: '', attn: '', q: '', states: '', reviews: '', drift: '' };
  const FILTER_ALLOWED = { tab: ['all', 'todo', 'done'], lens: ['domain', 'step', 'approval'], drift: ['', '1'] };
  const filters = { ...FILTER_DEFAULTS };

  const csvList = (v) => (typeof v === 'string' && v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
  const toggleCsv = (csv, value) => {
    const arr = csvList(csv);
    const idx = arr.indexOf(value);
    if (idx >= 0) arr.splice(idx, 1);
    else arr.push(value);
    return arr.join(',');
  };

  /** An address that carries filters wins over storage, so a pasted link shows what its sender saw. */
  function readFilters() {
    const query = window.location.hash.replace(/^#\/?/, '').split('?')[1];
    const fromAddress = query !== undefined && query !== '';
    const source = fromAddress ? Object.fromEntries(new URLSearchParams(query)) : store.get(FILTERS_KEY) || {};
    for (const key of Object.keys(FILTER_DEFAULTS)) {
      const value = source[key];
      const ok = typeof value === 'string' && (!FILTER_ALLOWED[key] || FILTER_ALLOWED[key].includes(value));
      filters[key] = ok ? value : FILTER_DEFAULTS[key];
    }
  }

  /** Writes the filters to storage and, when any differs from its default, to the address (without a history entry). */
  function persistFilters() {
    store.set(FILTERS_KEY, { ...filters });
    const query = new URLSearchParams();
    for (const key of Object.keys(FILTER_DEFAULTS)) if (filters[key] !== FILTER_DEFAULTS[key]) query.set(key, filters[key]);
    const hadQuery = window.location.hash.includes('?');
    if (!query.toString() && !hadQuery) return;
    const base = window.location.hash.replace(/^#/, '').split('?')[0] || '/';
    const next = `#${base}${query.toString() ? `?${query}` : ''}`;
    if (next === window.location.hash) return;
    try {
      window.history.replaceState(null, '', next);
    } catch {
      /* an opaque origin may refuse; the filters are still held in storage */
    }
  }
  readFilters();

  // ── markdown ────────────────────────────────────────────────────────────────

  /** `a/b/c.md` + `../x.md` → `a/x.md`; null when the link climbs above the root. */
  function resolvePath(fromPath, link) {
    const parts = fromPath.split('/').slice(0, -1);
    for (const seg of link.split(/[?#]/)[0].split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (!parts.length) return null;
        parts.pop();
      } else parts.push(seg);
    }
    return parts.join('/');
  }

  function linkHtml(text, rawHref, docPath) {
    const target = rawHref.replace(/&amp;/g, '&');
    if (/^https?:\/\//i.test(target)) {
      return `<a href="${rawHref}" target="_blank" rel="noopener noreferrer">${text}</a>`;
    }
    let decoded = target;
    try {
      decoded = decodeURI(target);
    } catch {
      // keep the raw target
    }
    const resolved = /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#') ? null : resolvePath(docPath, decoded);
    const owner = resolved ? docOwner.get(resolved) : null;
    if (owner) return `<a href="${esc(href(owner, resolved))}">${text}</a>`;
    return `<span class="ref" title="${rawHref}">${text}</span>`;
  }

  function inline(source, docPath) {
    return source
      .split(/(`[^`\n]+`)/)
      .map((part) => {
        if (/^`[^`\n]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
        return esc(part)
          .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt) => `<span class="ref">[${alt || 'image'}]</span>`)
          .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, text, target) => linkHtml(text, target, docPath))
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
          .replace(/~~([^~]+)~~/g, '<del>$1</del>');
      })
      .join('');
  }

  const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const FENCE = /^\s*(```|~~~)/;
  const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
  const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

  const cells = (row) =>
    row
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'));

  function listHtml(items, docPath) {
    let html = '';
    const stack = [];
    for (const item of items) {
      while (stack.length && item.indent < stack[stack.length - 1].indent) html += `</li></${stack.pop().tag}>`;
      if (!stack.length || item.indent > stack[stack.length - 1].indent) {
        const tag = item.ordered ? 'ol' : 'ul';
        html += `<${tag}>`;
        stack.push({ indent: item.indent, tag });
      } else html += '</li>';
      const task = item.text.match(/^\[([ xX])\]\s+(.*)$/);
      html += task
        ? `<li class="task"><span class="box" data-on="${task[1] !== ' '}"></span>${inline(task[2], docPath)}`
        : `<li>${inline(item.text, docPath)}`;
    }
    while (stack.length) html += `</li></${stack.pop().tag}>`;
    return html;
  }

  const isTableStart = (line, next) => line.includes('|') && next !== undefined && TABLE_RULE.test(next);
  const startsBlock = (line, next) =>
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    LIST_ITEM.test(line) ||
    /^\s*>/.test(line) ||
    isTableStart(line, next);

  // Block readers take (lines, i, docPath) and return [html or null, index after the block], or null when line i is not theirs.

  function fenceBlock(lines, i) {
    const fence = lines[i].match(FENCE);
    if (!fence) return null;
    const body = [];
    i++;
    while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
    return [`<pre><code>${esc(body.join('\n'))}</code></pre>`, i + 1];
  }

  function commentBlock(lines, i) {
    if (!/^\s*<!--/.test(lines[i])) return null;
    while (i < lines.length && !lines[i].includes('-->')) i++;
    return [null, i + 1];
  }

  function headingBlock(lines, i, docPath) {
    const heading = lines[i].match(HEADING);
    if (!heading) return null;
    const level = heading[1].length;
    return [`<h${level}>${inline(heading[2], docPath)}</h${level}>`, i + 1];
  }

  const ruleBlock = (lines, i) => (RULE.test(lines[i]) ? ['<hr>', i + 1] : null);

  function tableBlock(lines, i, docPath) {
    if (!isTableStart(lines[i], lines[i + 1])) return null;
    const head = cells(lines[i]);
    i += 2;
    const rows = [];
    while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') rows.push(cells(lines[i++]));
    const html = `<div class="scroll"><table><thead><tr>${head.map((c) => `<th>${inline(c, docPath)}</th>`).join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr>${head.map((_, n) => `<td>${inline(r[n] ?? '', docPath)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>`;
    return [html, i];
  }

  function quoteBlock(lines, i, docPath) {
    if (!/^\s*>/.test(lines[i])) return null;
    const body = [];
    while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
    return [`<blockquote>${markdown(body.join('\n'), docPath)}</blockquote>`, i];
  }

  const continuesItem = (line) => line.trim() !== '' && /^\s+/.test(line) && !FENCE.test(line);
  const blankBetweenItems = (line, next) => line.trim() === '' && next !== undefined && LIST_ITEM.test(next);

  function listBlock(lines, i, docPath) {
    if (!LIST_ITEM.test(lines[i])) return null;
    const items = [];
    for (; i < lines.length; i++) {
      const item = lines[i].match(LIST_ITEM);
      if (item) items.push({ indent: item[1].length, ordered: /\d/.test(item[2]), text: item[3] });
      else if (continuesItem(lines[i])) items[items.length - 1].text += ` ${lines[i].trim()}`;
      else if (!blankBetweenItems(lines[i], lines[i + 1])) break; // a blank line between items keeps the list going
    }
    return [listHtml(items, docPath), i];
  }

  function paragraphBlock(lines, i, docPath) {
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i], lines[i + 1])) para.push(lines[i++]);
    return [`<p>${inline(para.join('\n'), docPath).replace(/\n/g, '<br>')}</p>`, i];
  }

  const BLOCKS = [fenceBlock, commentBlock, headingBlock, ruleBlock, tableBlock, quoteBlock, listBlock, paragraphBlock];

  /** A small CommonMark subset: headings, fences, tables, lists, quotes, rules, paragraphs. Raw HTML is shown as text. */
  function markdown(source, docPath) {
    const lines = source.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      if (lines[i].trim() === '') {
        i++;
        continue;
      }
      let read = null;
      for (const block of BLOCKS) if ((read = block(lines, i, docPath))) break;
      if (read[0] !== null) out.push(read[0]);
      i = read[1];
    }
    return out.join('\n');
  }

  // ── pieces ──────────────────────────────────────────────────────────────────

  const TONES = { done: 'good', stopped: 'bad', archived: 'mute', idle: 'mute' };
  const tone = (feature) => TONES[feature.phase] || 'live';
  const badge = (feature) => h('span', { class: 'badge', 'data-tone': tone(feature) }, stateLabel(feature.state));

  function bar(percentage, toneName) {
    const value = Math.max(0, Math.min(100, Number(percentage) || 0));
    const fill = h('span', { class: 'fill' });
    fill.style.width = `${value}%`;
    return h('span', { class: 'bar', role: 'img', 'aria-label': `${value}%`, 'data-tone': toneName || 'live' }, fill);
  }

  const shortId = (id) => (id.match(/^\d+/) || [id])[0];

  // ── stages: the phases a person tracks, grouped as the overview shows them ──

  const STAGES = [
    { id: 'plan', label: '기획·스펙', phases: ['idle', 'discovery', 'spec'] },
    { id: 'approve', label: '승인', phases: ['ui'] },
    { id: 'build', label: '구현', phases: ['build'] },
    { id: 'verify', label: '검증', phases: ['review'] },
    { id: 'done', label: '완료', phases: ['done'] },
  ];
  const OUT_OF_FLOW = [
    { id: 'stopped', label: '멈춤', phases: ['stopped'] },
    { id: 'archived', label: '보관', phases: ['archived'] },
  ];
  const STAGE_OF_PHASE = new Map([...STAGES, ...OUT_OF_FLOW].flatMap((s) => s.phases.map((p) => [p, s.id])));
  const stageOf = (feature) => STAGE_OF_PHASE.get(feature.phase) || 'stopped';
  const stageLabel = (id) => [...STAGES, ...OUT_OF_FLOW].find((s) => s.id === id)?.label || id;

  // ── what waits on a person: the guide's human items, grouped ────────────────

  const ASK_GROUPS = [
    { key: 'blocked', prefix: 'blocked:', title: '차단 · 사용자 대기', hint: '막힌 이유를 풀거나 결정한다', tone: 'bad', badge: '차단' },
    { key: 'uiwait', prefix: 'uiwait:', title: '화면 승인 대기', hint: '화면을 보고 승인한다', tone: 'signal', badge: '화면 승인 대기' },
    { key: 'verdict', prefix: 'verdict:', title: '화면 수정 필요', hint: '반려된 화면을 고치게 한다', tone: 'warn', badge: '화면 수정' },
    { key: 'reapprove', prefix: 'reapprove:', title: '재승인 필요', hint: '승인 뒤 바뀐 화면·설계를 다시 본다', tone: 'warn', badge: '재승인 필요' },
    { key: 'journey', prefix: null, title: '여정 · 결정과 검증', hint: '지금 여정 STEP 의 일', tone: 'signal', badge: '여정' },
  ];
  const humanItems = DATA.guide.filter((i) => i.owner === 'human');
  const askKeyOf = (item) => {
    const group = ASK_GROUPS.find((g) => g.prefix && item.id.startsWith(g.prefix));
    if (group) return group.key;
    return item.featureId ? null : 'journey';
  };
  /** feature id → the ask group that waits on it (the first one the guide ordered). */
  const askOfFeature = new Map();
  for (const item of humanItems) {
    const key = askKeyOf(item);
    if (item.featureId && key && !askOfFeature.has(item.featureId)) askOfFeature.set(item.featureId, key);
  }
  const askBadge = (feature) => {
    const key = askOfFeature.get(feature.id);
    const group = ASK_GROUPS.find((g) => g.key === key);
    return group ? h('span', { class: 'badge attn', 'data-tone': group.tone === 'bad' ? 'bad' : 'warn', 'data-ask': group.key }, group.badge) : null;
  };

  // ── the list's tabs: a verdict judges screens, so only a feature with screens can wait for one ──

  const isJudged = (f) => Boolean((reviews[f.id] && reviews[f.id].verdict) || ['approved', 'rejected'].includes(f.uiApproval && f.uiApproval.status));
  const needsVerdict = (f) => f.hasScreens && f.phase !== 'archived';
  const inTab = (f) => (filters.tab === 'done' ? isJudged(f) : filters.tab === 'todo' ? needsVerdict(f) && !isJudged(f) : true);

  const reviewStatusOf = (f) => {
    const local = reviews[f.id]?.verdict;
    if (local) return { ok: 'approved', fix: 'rejected', hold: 'in_review' }[local] || local;
    return f.uiApproval?.status || 'not_reviewed';
  };

  function matchesSearchQuery(f, q) {
    if (!q) return true;
    return `${f.id} ${f.title} ${f.state} ${stateLabel(f.state)} ${f.domain || ''}`.toLowerCase().includes(q);
  }

  function matchesFeatureFilters(f, q, stateSet, reviewSet) {
    if (!inTab(f)) return false;
    if (filters.stage && stageOf(f) !== filters.stage) return false;
    if (filters.attn && askOfFeature.get(f.id) !== filters.attn) return false;
    if (stateSet.length && !stateSet.includes(f.state || '')) return false;
    if (reviewSet.length && !reviewSet.includes(reviewStatusOf(f))) return false;
    if (filters.drift === '1' && !(f.progressDrift || (f.blockers && f.blockers.length))) return false;
    return matchesSearchQuery(f, q);
  }

  function visibleFeatures() {
    const q = filters.q.trim().toLowerCase();
    const stateSet = csvList(filters.states);
    const reviewSet = csvList(filters.reviews);
    return DATA.features.filter((f) => matchesFeatureFilters(f, q, stateSet, reviewSet));
  }

  // ── header ──────────────────────────────────────────────────────────────────

  function header(current) {
    const totals = DATA.totals;
    const navLink = (key, label, target) =>
      h('a', { href: target, 'aria-current': current === key ? 'page' : null, 'data-nav': key }, label);
    return h(
      'header',
      { class: 'top' },
      // Framed by Console, Console's own top bar is the brand and the way home; repeating them here is noise.
      EMBED
        ? null
        : h(
            'div',
            { class: 'brand' },
            DATA.home && h('a', { class: 'home', href: DATA.home.href }, `← ${DATA.home.label}`),
            h('a', { class: 'name', href: '#/' }, h('h1', null, t('title'))),
            h('span', { class: 'project mono' }, DATA.project.name),
          ),
      h('nav', { class: 'topNav', 'aria-label': t('title') }, navLink('home', t('home'), '#/'), navLink('flow', t('flow'), `#/${FLOW}`), navLink('board', t('board'), `#/${BOARD}`)),
      h('div', { class: 'overall', title: t('progress') }, h('span', { class: 'qKey' }, t('progress')), h('strong', { class: 'mono' }, `${totals.progress}%`), bar(totals.progress)),
      (toolsSlot = h('div', { class: 'toolsSlot' })),
    );
  }

  // ── flow: the kanban of phases, a view of its own ───────────────────────────

  function chip(feature, current) {
    return h(
      'a',
      { class: 'chip', href: href(feature.id), 'aria-current': current ? 'true' : null, title: `${feature.id} · ${stateLabel(feature.state)}` },
      h('span', { class: 'mono id' }, shortId(feature.id)),
      h('span', { class: 'label' }, feature.title),
      bar(feature.percentage, tone(feature)),
    );
  }

  function flowView() {
    const lane = (phase) =>
      h(
        'li',
        { class: 'lane', 'data-track': String(phase.track), 'data-empty': String(phase.featureIds.length === 0) },
        h('div', { class: 'laneHead' }, h('span', null, t(`phase_${phase.id}`)), h('span', { class: 'mono n' }, String(phase.featureIds.length))),
        h(
          'div',
          { class: 'chips' },
          phase.featureIds.map((id) => chip(featureById.get(id), false)),
        ),
      );
    const track = DATA.phases.filter((p) => p.track);
    const side = DATA.phases.filter((p) => !p.track && p.featureIds.length);
    return h(
      'section',
      { class: 'sheet flow', 'aria-label': t('flow') },
      h('h2', null, t('flow')),
      h('ol', { class: 'track' }, track.map(lane)),
      side.length ? h('ul', { class: 'side' }, side.map(lane)) : null,
    );
  }

  // ── the review queue (left) ─────────────────────────────────────────────────

  /** The list's groups for the chosen lens, in the order the lens defines. */
  function lensGroups() {
    const ids = (pred) => DATA.features.filter(pred).map((f) => f.id);
    if (filters.lens === 'step') {
      return [
        ...DATA.catalog.feature.map((s) => ({ key: s.id, name: `${s.id} ${s.title}`, ids: ids((f) => f.currentStep === s.id) })),
        { key: 'none', name: t('noStep'), ids: ids((f) => !f.currentStep) },
      ];
    }
    if (filters.lens === 'approval') {
      const statuses = [...new Set(DATA.features.map((f) => f.uiApproval && f.uiApproval.status).filter(Boolean))].sort();
      return [
        ...statuses.map((st) => ({ key: st, name: uiLabel(st), ids: ids((f) => f.uiApproval && f.uiApproval.status === st) })),
        { key: 'none', name: t('noApproval'), ids: ids((f) => !f.uiApproval && f.hasScreens) },
        { key: 'na', name: t('noScreens'), ids: ids((f) => !f.uiApproval && !f.hasScreens) },
      ];
    }
    return [
      ...DATA.domains.map((d) => ({ key: d.name, name: d.name, ids: d.featureIds })),
      { key: 'none', name: t('none'), ids: ids((f) => !f.domain) },
    ];
  }

  function featureList(selected) {
    const shown = new Set(visibleFeatures().map((f) => f.id));
    const groups = lensGroups()
      .map((g) => ({ ...g, features: g.ids.filter((id) => shown.has(id)).map((id) => featureById.get(id)) }))
      .filter((g) => g.features.length);
    if (!groups.length) return h('p', { class: 'empty' }, DATA.features.length ? t('noMatch') : t('noFeatures'));
    return groups.map((g) =>
      h(
        'section',
        { class: 'group', 'data-key': g.key },
        h('h3', { 'data-key': g.key }, h('span', null, g.name), h('span', { class: 'mono gcount' }, `${g.features.filter((f) => f.phase === 'done').length}/${g.features.length}`)),
        h(
          'ul',
          null,
          g.features.map((f) =>
            h(
              'li',
              null,
              h(
                'a',
                { class: 'row', href: href(f.id), 'aria-current': selected && selected.id === f.id ? 'page' : null, 'data-judged': String(isJudged(f)) },
                h('span', { class: 'rowTitle' }, h('span', { class: 'mono id' }, shortId(f.id)), f.title),
                h(
                  'span',
                  { class: 'rowMeta' },
                  badge(f),
                  askBadge(f),
                  f.currentStep ? h('span', { class: 'mono sid' }, f.currentStep) : null,
                  f.uiApproval ? h('span', { class: 'badge', 'data-tone': 'mute' }, uiLabel(f.uiApproval.status)) : null,
                  h('span', { class: 'mono pct' }, `${f.percentage}%`),
                ),
                bar(f.percentage, tone(f)),
              ),
            ),
          ),
        ),
      ),
    );
  }

  /** The whole left column: tabs, search, lens, active filters and the grouped rows. */
  function queuePane(selected) {
    const refresh = () => {
      persistFilters();
      renderQueue();
      renderStage();
    };
    const count = (pred) => DATA.features.filter(pred).length;
    const counts = { all: DATA.features.length, todo: count((f) => needsVerdict(f) && !isJudged(f)), done: count(isJudged) };
    const tabs = h(
      'div',
      { class: 'qtabs', role: 'group', 'aria-label': t('queueTitle') },
      ['all', 'todo', 'done'].map((key) => {
        const button = h('button', { type: 'button', 'data-tab': key, 'aria-pressed': String(filters.tab === key) }, t(`tab_${key}`), h('span', { class: 'mono n' }, String(counts[key])));
        button.addEventListener('click', () => {
          filters.tab = key;
          refresh();
        });
        return button;
      }),
    );
    search = h('input', { type: 'search', class: 'search', placeholder: t('search'), 'aria-label': t('search') });
    search.value = filters.q;
    search.addEventListener('input', () => {
      filters.q = search.value;
      persistFilters();
      listSlot.replaceChildren(...[featureList(route().feature)].flat());
      shownSlot.replaceChildren(...shownLine());
    });
    const lensButtons = ['domain', 'step', 'approval'].map((key) => {
      const button = h('button', { type: 'button', 'data-lens': key, 'aria-pressed': String(key === filters.lens) }, t(`lens_${key}`));
      button.addEventListener('click', () => {
        filters.lens = key;
        for (const b of lensButtons) b.setAttribute('aria-pressed', String(b === button));
        persistFilters();
        listSlot.replaceChildren(...[featureList(route().feature)].flat());
      });
      return button;
    });
    const lenses = h('div', { class: 'lenses', role: 'group', 'aria-label': t('lens') }, h('span', { class: 'qKey' }, t('lens')), lensButtons);

    const distinctStates = [...new Set(DATA.features.map((f) => f.state).filter(Boolean))];
    const distinctReviews = [...new Set(DATA.features.map(reviewStatusOf))];
    const driftCount = DATA.features.filter((f) => f.progressDrift || (f.blockers && f.blockers.length)).length;
    const activeStates = csvList(filters.states);
    const activeReviews = csvList(filters.reviews);
    const statusLenses = DATA.features.length
      ? h(
          'div',
          { class: 'statusLenses', role: 'group', 'aria-label': t('statesFilter') },
          h(
            'div',
            { class: 'lensRow' },
            h('span', { class: 'qKey' }, t('statesFilter')),
            distinctStates.map((st) => {
              const cnt = DATA.features.filter((f) => f.state === st).length;
              const btn = h(
                'button',
                {
                  type: 'button',
                  class: 'lensChip',
                  'data-lens-state': st,
                  'aria-pressed': String(activeStates.includes(st)),
                },
                `${stateLabel(st)} ${cnt}`,
              );
              btn.addEventListener('click', () => {
                filters.states = toggleCsv(filters.states, st);
                refresh();
              });
              return btn;
            }),
          ),
          h(
            'div',
            { class: 'lensRow' },
            h('span', { class: 'qKey' }, t('reviewsFilter')),
            distinctReviews.map((rv) => {
              const cnt = DATA.features.filter((f) => reviewStatusOf(f) === rv).length;
              const label = rv === 'not_reviewed' ? t('noApproval') : uiLabel(rv);
              const btn = h(
                'button',
                {
                  type: 'button',
                  class: 'lensChip',
                  'data-lens-review': rv,
                  'aria-pressed': String(activeReviews.includes(rv)),
                },
                `${label} ${cnt}`,
              );
              btn.addEventListener('click', () => {
                filters.reviews = toggleCsv(filters.reviews, rv);
                refresh();
              });
              return btn;
            }),
            driftCount
              ? (() => {
                  const btn = h(
                    'button',
                    {
                      type: 'button',
                      class: 'lensChip',
                      'data-lens-drift': '1',
                      'aria-pressed': String(filters.drift === '1'),
                    },
                    `${t('driftFilter')} ${driftCount}`,
                  );
                  btn.addEventListener('click', () => {
                    filters.drift = filters.drift === '1' ? '' : '1';
                    refresh();
                  });
                  return btn;
                })()
              : null,
          ),
        )
      : null;

    shownSlot = h('div', { class: 'shown' });
    shownSlot.replaceChildren(...shownLine());
    listSlot = h('div', { class: 'listBody' });
    listSlot.replaceChildren(...[featureList(selected)].flat());
    return [tabs, search, lenses, statusLenses, shownSlot, listSlot].filter(Boolean);
  }

  /** "n / m개 기능" plus a chip for each filter that came from the overview, each with a way to drop it. */
  function shownLine() {
    const chips = [];
    const drop = (key, label) => {
      const button = h('button', { type: 'button', class: 'dropFilter', 'data-drop': key, title: t('clearFilters') }, `${label} ×`);
      button.addEventListener('click', () => {
        filters[key] = '';
        persistFilters();
        renderQueue();
        renderStage();
      });
      return button;
    };
    if (filters.stage) chips.push(drop('stage', `${t('stage')}: ${stageLabel(filters.stage)}`));
    if (filters.attn) chips.push(drop('attn', `${t('attn')}: ${ASK_GROUPS.find((g) => g.key === filters.attn)?.title || filters.attn}`));
    if (filters.states) chips.push(drop('states', `${t('statesFilter')}: ${csvList(filters.states).map(stateLabel).join(', ')}`));
    if (filters.reviews) chips.push(drop('reviews', `${t('reviewsFilter')}: ${csvList(filters.reviews).join(', ')}`));
    if (filters.drift === '1') chips.push(drop('drift', t('driftFilter')));
    return [h('span', { class: 'mono' }, `${visibleFeatures().length} / ${DATA.features.length}${t('shown')}`), ...chips];
  }

  // ── overview tables ─────────────────────────────────────────────────────────

  function table(head, rows) {
    return h(
      'div',
      { class: 'scroll' },
      h(
        'table',
        null,
        h('thead', null, h('tr', null, head.map((c) => h('th', null, c)))),
        h('tbody', null, rows.map((r) => h('tr', null, r.map((c) => h('td', null, c))))),
      ),
    );
  }

  function issuesBlock() {
    return h(
      'section',
      { class: 'issues' },
      h('h3', null, t('issues')),
      DATA.issues.length
        ? table(
            ['', t('code'), t('features'), t('message')],
            DATA.issues.map((i) => [
              h('span', { class: 'badge', 'data-tone': i.severity === 'error' ? 'bad' : 'warn' }, i.severity === 'error' ? '오류' : '경고'),
              h('span', { class: 'mono' }, i.code),
              i.featureId && featureById.has(i.featureId) ? h('a', { href: href(i.featureId) }, i.featureId) : i.featureId || t('none'),
              i.message,
            ]),
          )
        : h('p', { class: 'empty' }, t('noIssues')),
    );
  }

  /** One stacked bar per domain: how its features spread over the stages. */
  function domainBars() {
    const order = [...STAGES, ...OUT_OF_FLOW];
    const rows = DATA.domains
      .filter((d) => d.featureIds.length)
      .map((d) => {
        const features = d.featureIds.map((id) => featureById.get(id));
        const segments = order
          .map((s) => ({ s, n: features.filter((f) => stageOf(f) === s.id).length }))
          .filter(({ n }) => n)
          .map(({ s, n }) => {
            const seg = h('span', { class: 'seg', 'data-stage': s.id, title: `${s.label} ${n}` });
            seg.style.flexGrow = String(n);
            return seg;
          });
        const done = features.filter((f) => f.phase === 'done').length;
        return h(
          'li',
          { 'data-domain': d.name },
          h('span', { class: 'dname' }, d.name),
          h('span', { class: 'stack', role: 'img', 'aria-label': `${d.name} ${done}/${features.length} ${t('done')}` }, segments),
          h('span', { class: 'mono n' }, `${done}/${features.length}`),
        );
      });
    if (!rows.length) return null;
    return h(
      'section',
      { class: 'domainBars' },
      h('h3', null, t('domains')),
      h('ul', { class: 'stackList' }, rows),
    );
  }

  // ── home: the journey step and the guide queue ───────────────────────────────

  const stepCatalog = new Map([...DATA.catalog.journey, ...DATA.catalog.feature].map((s) => [s.id, s]));

  function journeyRail() {
    const journey = DATA.journey;
    if (!journey || journey.kind === 'none' || !journey.steps.length) return null;
    const label = (step) => (journey.kind === 'generator' ? DATA.catalog.generator[step.id] || step.id : stepCatalog.get(step.id)?.title || step.id);
    return h(
      'section',
      { class: 'journey', 'data-kind': journey.kind, 'aria-label': t(journey.kind === 'generator' ? 'pipeline' : 'journey') },
      h('h2', null, t(journey.kind === 'generator' ? 'pipeline' : 'journey')),
      h(
        'ol',
        { class: 'rail' },
        journey.steps.map((step) =>
          h(
            'li',
            {
              'data-step': step.id,
              'data-status': step.status,
              'aria-current': step.id === journey.currentId ? 'step' : null,
              title: step.reason || null,
            },
            h('span', { class: 'mono sid' }, journey.kind === 'generator' ? '' : step.id),
            h('span', { class: 'slabel' }, label(step)),
            h('span', { class: 'sstatus' }, t(`status_${step.status}`)),
            step.override ? h('span', { class: 'badge', 'data-tone': 'warn', 'data-badge': 'override' }, t('badge_override')) : null,
            step.orderViolation ? h('span', { class: 'badge', 'data-tone': 'warn' }, '!') : null,
            journey.kind === 'product' ? addButton(`journey:${step.id}`) : null,
          ),
        ),
      ),
    );
  }

  function stepCard() {
    const journey = DATA.journey;
    const step = journey && journey.kind === 'product' ? stepCatalog.get(journey.currentId) : null;
    if (!step) return null;
    const part = (key, value) => (value ? h('div', { class: 'field' }, h('dt', null, t(key)), h('dd', null, value)) : null);
    return h(
      'section',
      { class: 'stepCard', 'data-step': step.id },
      h('p', { class: 'kicker' }, `${t('nowStep')} · ${step.id}`),
      h('h2', null, step.title),
      h('p', { class: 'lead' }, step.human || step.ai),
      h(
        'details',
        null,
        h('summary', null, t('whyStep')),
        h('dl', { class: 'fields' }, part('goal', step.goal), part('yourPart', step.human), part('aiPart', step.ai), part('evidence', step.evidence), part('howTo', step.how)),
      ),
      declareBar(step),
    );
  }

  function copyButton(text) {
    const button = h('button', { type: 'button', class: 'copy' }, t('copy'));
    button.addEventListener('click', () => {
      const done = () => {
        button.textContent = t('copied');
      };
      clip(text).then(done, () => {});
    });
    return button;
  }

  function queueItem(item) {
    const line = (key, value) => (value ? h('div', { class: 'qLine' }, h('span', { class: 'qKey' }, t(key)), h('span', null, value)) : null);
    return h(
      'li',
      { class: 'qItem', 'data-id': item.id, 'data-owner': item.owner, 'data-severity': item.severity },
      h(
        'div',
        { class: 'qHead' },
        h('span', { class: 'owner', 'data-owner': item.owner }, t(item.owner === 'human' ? 'you' : 'ai')),
        h('span', { class: 'badge', 'data-tone': item.severity === 'block' ? 'bad' : item.severity === 'act' ? 'live' : 'mute' }, t(`sev_${item.severity}`)),
        item.step ? h('span', { class: 'mono sid' }, item.step) : null,
        item.featureId && featureById.has(item.featureId) ? h('a', { class: 'mono', href: href(item.featureId) }, item.featureId) : null,
        item.badge ? h('span', { class: 'badge', 'data-tone': 'warn', 'data-badge': item.badge }, t(`badge_${item.badge}`)) : null,
      ),
      h(
        'p',
        { class: 'qTitle' },
        item.title,
        // Text the project recorded in English stays as written; it is marked so the reader knows it is a quote.
        item.originalLanguage ? h('span', { class: 'badge', 'data-tone': 'mute' }, item.originalLanguage === 'ja' ? '일본어 원문' : '영어 원문') : null,
      ),
      line('why', item.why),
      line('howTo', item.how),
      line('evidence', item.evidenceNeeded),
      line('timebox', item.timebox),
      h(
        'div',
        { class: 'qFoot' },
        item.source ? h('span', { class: 'mono path' }, item.source) : null,
        item.copyInstruction ? copyButton(item.copyInstruction) : null,
        addButton(`guide:${item.id}`),
      ),
    );
  }

  function queue() {
    // The guide is already ordered by urgency; the person's own items come first so they are never under the AI's.
    // Framed by Console the generator's "next pipeline step" line is about the active run, not about this map: hidden.
    const shown = DATA.guide.filter((i) => !(EMBED && DATA.journey?.kind === 'generator' && i.id === 'status'));
    const items = [...shown.filter((i) => i.owner === 'human'), ...shown.filter((i) => i.owner !== 'human')];
    return h(
      'section',
      { class: 'queue' },
      h('h3', null, t('queue')),
      items.length ? h('ol', { class: 'qList' }, items.map(queueItem)) : h('p', { class: 'empty' }, t('queueEmpty')),
    );
  }

  function kpis() {
    const planned = DATA.features.filter((f) => f.phase !== 'archived').length;
    const donePct = planned ? Math.round((DATA.totals.done / planned) * 100) : 0;
    const card = (key, label, value, sub, extra) =>
      h('div', { class: 'kpi', 'data-kpi': key }, h('dt', null, label), h('dd', null, String(value), extra ? h('small', null, extra) : null), h('p', { class: 'sub' }, sub));
    return h(
      'dl',
      { class: 'kpis' },
      card('done', t('done'), DATA.totals.done, `${t('done')} ${donePct}% · ${t('doneSub')}`, `/${planned}`),
      card('active', t('active'), DATA.totals.active, t('activeSub')),
      card('human', t('humanNeeded'), humanItems.length, t('humanNeededSub')),
      card('stopped', t('stopped'), DATA.totals.stopped, t('stoppedSub')),
    );
  }

  /** "어디까지 왔나": one segment per stage, each a filter on the list. */
  function reach() {
    const live = DATA.features.filter((f) => f.phase !== 'archived');
    if (!live.length) return null;
    const inStage = (id) => DATA.features.filter((f) => stageOf(f) === id);
    const max = Math.max(1, ...STAGES.map((s) => inStage(s.id).length));
    const breakdown = (list) => {
      const counts = new Map();
      for (const f of list) counts.set(stateLabel(f.state), (counts.get(stateLabel(f.state)) || 0) + 1);
      return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, n]) => `${name} ${n}`).join(' · ');
    };
    const toggle = (id) => {
      filters.stage = filters.stage === id ? '' : id;
      persistFilters();
      renderQueue();
      renderStage();
    };
    const segment = (s) => {
      const list = inStage(s.id);
      const button = h(
        'button',
        { type: 'button', class: 'stageBtn', 'data-stage': s.id, 'data-count': String(list.length), 'aria-pressed': String(filters.stage === s.id) },
        h('span', { class: 'sname' }, s.label),
        h('span', { class: 'big' }, String(list.length)),
        bar((list.length / max) * 100, s.id),
        h('span', { class: 'sub' }, breakdown(list) || t('none')),
      );
      button.addEventListener('click', () => toggle(s.id));
      return h('li', null, button);
    };
    const outside = OUT_OF_FLOW.map((s) => ({ s, n: inStage(s.id).length })).filter(({ n }) => n);
    return h(
      'section',
      { class: 'reach' },
      h('div', { class: 'cardHead' }, h('h3', null, t('reach')), h('span', { class: 'hint' }, t('reachHint'))),
      h('ol', { class: 'stages' }, STAGES.map(segment)),
      outside.length
        ? h(
            'div',
            { class: 'outside' },
            h('span', { class: 'qKey' }, t('outOfFlow')),
            outside.map(({ s, n }) => {
              const button = h('button', { type: 'button', class: 'pill', 'data-stage': s.id, 'aria-pressed': String(filters.stage === s.id) }, `${s.label} `, h('span', { class: 'mono' }, String(n)));
              button.addEventListener('click', () => toggle(s.id));
              return button;
            }),
          )
        : null,
    );
  }

  /** The stage segments mark which one filters the list; redrawing only the marks keeps focus where it is. */
  function renderStage() {
    for (const el of document.querySelectorAll('[data-stage].stageBtn, [data-stage].pill')) {
      el.setAttribute('aria-pressed', String(filters.stage === el.getAttribute('data-stage')));
    }
  }

  /** "사람이 처리할 것": one card per kind of waiting, with the first features it holds. */
  function asks() {
    const cards = ASK_GROUPS.map((g) => ({ g, items: humanItems.filter((i) => askKeyOf(i) === g.key) })).filter(({ items }) => items.length);
    const card = ({ g, items }) => {
      const rows = items.slice(0, 3).map((item) => {
        const f = item.featureId ? featureById.get(item.featureId) : null;
        return h(
          'li',
          null,
          f ? h('a', { href: href(f.id) }, h('span', { class: 'mono id' }, shortId(f.id)), ' ', f.title) : h('span', null, item.title),
          f && f.domain ? h('span', { class: 'dom' }, f.domain) : null,
        );
      });
      const see = items.some((i) => i.featureId)
        ? h('button', { type: 'button', class: 'seeAll', 'data-ask': g.key }, `${t('seeAll')} →`)
        : null;
      if (see) {
        see.addEventListener('click', () => {
          filters.attn = filters.attn === g.key ? '' : g.key;
          persistFilters();
          renderQueue();
        });
      }
      return h(
        'li',
        { class: 'askCard', 'data-ask': g.key, 'data-tone': g.tone },
        h('div', { class: 'askHead' }, h('strong', null, g.title), h('span', { class: 'n' }, String(items.length))),
        h('p', { class: 'sub' }, g.hint),
        h('ul', { class: 'askRows' }, rows, items.length > 3 ? h('li', { class: 'more' }, `${t('more')} ${items.length - 3}`) : null),
        see,
      );
    };
    return h(
      'section',
      { class: 'asks' },
      h('div', { class: 'cardHead' }, h('h3', null, t('asks')), h('span', { class: 'hint' }, t('asksHint'))),
      cards.length ? h('ul', { class: 'askGrid' }, cards.map(card)) : h('p', { class: 'empty' }, t('asksNone')),
    );
  }

  function activeList() {
    const rice = (f) => (typeof f.rice === 'number' ? f.rice : -Infinity);
    const active = DATA.features
      .filter((f) => !['done', 'archived', 'idle'].includes(f.phase))
      .sort((a, b) => rice(b) - rice(a))
      .slice(0, 8);
    return h(
      'section',
      { class: 'activeList' },
      h('div', { class: 'cardHead' }, h('h3', null, t('activeHead')), h('span', { class: 'hint' }, t('activeHint'))),
      active.length
        ? h(
            'ul',
            null,
            active.map((f) =>
              h(
                'li',
                null,
                h('a', { href: href(f.id) }, h('span', { class: 'mono id' }, shortId(f.id)), ' ', f.title),
                f.currentStep ? h('span', { class: 'mono sid' }, f.currentStep) : null,
                badge(f),
                h('span', { class: 'mono pct' }, `${f.percentage}%`),
                bar(f.percentage, tone(f)),
                f.nextActions.length ? h('span', { class: 'next' }, h('b', null, t('next1')), ' ', f.nextActions[0]) : null,
              ),
            ),
          )
        : h('p', { class: 'empty' }, t('noActive')),
    );
  }

  function homeView() {
    // The journey rail is drawn full width above the grid by render(); the person first needs the current
    // step and what waits on them, then the counts, the stages and the per-domain spread.
    return h(
      'div',
      { class: 'sheet home' },
      stepCard(),
      queue(),
      kpis(),
      reach(),
      h('div', { class: 'duo' }, asks(), activeList()),
      domainBars(),
      issuesBlock(),
    );
  }


  const PURPOSE_HEADING = /^#{1,6}\s*(why|purpose|problem|goal|success|background|목적|왜|문제|목표|성공|배경)/i;

  /** The purpose section of a markdown document, as plain text: from its heading to the next heading. */
  function purposeSection(content) {
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    const at = lines.findIndex((line) => PURPOSE_HEADING.test(line));
    if (at < 0) return null;
    const body = [];
    for (let i = at + 1; i < lines.length && !/^#{1,6}\s/.test(lines[i]); i++) body.push(lines[i]);
    const text = body.join('\n').trim();
    return text || null;
  }

  /** CONTEXT why first, then BRIEF, then SPEC (DESIGN §5.5-3); null when none of them says it. */
  function purpose(feature) {
    if (feature.why) return { text: feature.why, origin: 'CONTEXT.json' };
    for (const kind of ['brief', 'spec']) {
      for (const doc of feature.docs.filter((d) => d.kind === kind)) {
        const text = purposeSection(doc.content);
        if (text) return { text, origin: doc.name };
      }
    }
    return null;
  }

  /** Which document proves each step, so the rail can open it. */
  function stepDoc(feature, stepId) {
    const kind = { F1: 'brief', F2: 'spec', F3: 'screen' }[stepId];
    return kind ? feature.docs.find((d) => d.kind === kind) || null : null;
  }

  function featureRail(feature) {
    if (!feature.steps || !feature.steps.length) return null;
    return h(
      'section',
      { 'aria-label': t('stepRail') },
      h('h3', null, t('stepRail')),
      h(
        'ol',
        { class: 'rail frail' },
        feature.steps.map((step) => {
          const doc = stepDoc(feature, step.id);
          const label = stepCatalog.get(step.id)?.title || step.id;
          return h(
            'li',
            {
              'data-step': step.id,
              'data-status': step.status,
              'aria-current': step.id === feature.currentStep ? 'step' : null,
              title: step.reason || null,
            },
            h('span', { class: 'mono sid' }, step.id),
            doc ? h('a', { class: 'slabel', href: href(feature.id, doc.path) }, label) : h('span', { class: 'slabel' }, label),
            h('span', { class: 'sstatus' }, t(`status_${step.status}`)),
          );
        }),
      ),
      feature.unrecorded && feature.unrecorded.length
        ? h('p', { class: 'hint unrecorded' }, `${t('unrecorded')}: ${feature.unrecorded.join(', ')} — ${t('unrecordedNote')}`)
        : null,
    );
  }

  function renderFrAcRow(a) {
    return h(
      'li',
      null,
      a.id ? h('span', { class: 'mono' }, `${a.id} `) : null,
      a.given ? `Given ${a.given} · ` : '',
      a.when ? `When ${a.when} · ` : '',
      `Then ${a.then}`,
      a.observation ? h('span', { class: 'mono hint' }, ` [${a.observation}]`) : null,
    );
  }

  function renderFrAcSection(ac) {
    if (!ac.length) return null;
    return [h('h4', null, t('acHead')), h('ol', { class: 'frAcList' }, ac.map(renderFrAcRow))];
  }

  function renderFrEfSection(ef) {
    if (!ef.length) return null;
    return [
      h('h4', null, t('efHead')),
      table(
        ['트리거', '시스템', '피드백', '복구'],
        ef.map((x) => [x.trigger || t('none'), x.system || t('none'), x.feedback || t('none'), x.recovery || t('none')]),
      ),
    ];
  }

  function renderFrFilesSection(featureId, files) {
    if (!files.length) return null;
    return [
      h('h4', null, t('implFiles')),
      h('ul', { class: 'frFileList' }, files.map((p) => h('li', null, h('code', { class: 'mono' }, p), addButton(`file:${featureId}:${p}`)))),
    ];
  }

  function renderFrBodyDetails(feature, fr) {
    const ac = Array.isArray(fr.acceptance) ? fr.acceptance : [];
    const ec = Array.isArray(fr.edgeCases) ? fr.edgeCases : [];
    const ef = Array.isArray(fr.exceptions) ? fr.exceptions : [];
    const files = Array.isArray(fr.files) ? fr.files : [];
    if (!ac.length && !ec.length && !ef.length && !files.length) return null;
    const summaryLabel = [
      ac.length ? `AC ${ac.length}` : '',
      ec.length ? `EC ${ec.length}` : '',
      ef.length ? `EF ${ef.length}` : '',
      files.length ? `파일 ${files.length}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return h(
      'details',
      { class: 'frDetails', open: fr.status !== 'completed' ? true : null },
      h('summary', { class: 'hint' }, summaryLabel),
      h(
        'div',
        { class: 'frCardBody' },
        renderFrAcSection(ac),
        ec.length ? [h('h4', null, t('ecHead')), h('ul', { class: 'frEcList' }, ec.map((x) => h('li', null, x)))] : null,
        renderFrEfSection(ef),
        renderFrFilesSection(feature.id, files),
      ),
    );
  }

  function renderFrCardItem(feature, fr) {
    return h(
      'li',
      { class: 'frCardItem', 'data-status': fr.status, 'data-fr-id': fr.id },
      h(
        'div',
        { class: 'frCardHead' },
        h('span', { class: 'mono' }, fr.id),
        fr.name ? h('strong', null, fr.name) : null,
        h('span', { class: 'badge', 'data-tone': fr.status === 'completed' ? 'good' : 'live' }, frLabel(fr.status)),
        h('span', { class: 'mono pct' }, `${t('weight')} ${fr.weight}`),
        addButton(`fr:${feature.id}:${fr.id}`),
      ),
      fr.summary ? h('p', { class: 'frCardSum' }, fr.summary) : null,
      renderFrBodyDetails(feature, fr),
    );
  }

  function renderCodeMapSection(feature) {
    const cm = feature.codeMap;
    if (!cm || (!cm.groups?.length && !cm.edge_functions?.length && !cm.db_tables?.length)) return null;
    return [
      h('h3', null, t('codeMap')),
      h(
        'div',
        { class: 'codeMap' },
        cm.groups.map((grp) =>
          h(
            'details',
            { class: 'cmLayer', open: grp.paths.length <= 10 ? true : null },
            h('summary', null, h('span', null, grp.label), h('span', { class: 'mono hint' }, String(grp.paths.length))),
            h(
              'ul',
              { class: 'cmFiles' },
              grp.paths.map((p) => h('li', null, h('code', { class: 'mono' }, p), addButton(`file:${feature.id}:${p}`))),
            ),
          ),
        ),
        cm.edge_functions?.length
          ? h('p', { class: 'hint' }, `Edge Functions: ${cm.edge_functions.join(', ')}`)
          : null,
        cm.db_tables?.length
          ? h('p', { class: 'hint' }, `DB Tables: ${cm.db_tables.join(', ')}`)
          : null,
      ),
    ];
  }

  function renderContractsSection(feature) {
    const cs = feature.contractsSummary;
    if (!cs) return null;
    return [
      h('h3', null, t('contracts')),
      h(
        'div',
        { class: 'contractsBox' },
        h(
          'p',
          { class: 'hint' },
          `모드: ${cs.traceabilityMode || 'absent'} · 계약 블록: ${cs.totalBlocks} · 스키마: ${cs.schemas.length} · 불변식: ${cs.invariants.length}`,
        ),
        cs.schemas.length
          ? h(
              'ul',
              { class: 'plain' },
              cs.schemas.map((s) => h('li', { class: 'mono' }, `${s.id} (${s.direction}) → ${s.href}${s.fingerprint ? ` [${s.fingerprint}]` : ''}`)),
            )
          : null,
      ),
    ];
  }

  function summaryFields(feature, field, items) {
    const stateBadge = h(
      'span',
      null,
      badge(feature),
      feature.progressDrift
        ? h('span', { class: 'driftWarn' }, ` ⚠ ${t('driftBadge')} (${feature.percentage}% vs FR ${feature.progressDerived}%)`)
        : null,
    );
    return h(
      'dl',
      { class: 'fields' },
      field(t('state'), stateBadge),
      field(t('next'), h('span', { class: 'mono' }, feature.nextPipeline)),
      field(t('domain'), feature.domain || t('none')),
      field(t('task'), feature.currentTask || t('none')),
      feature.nextActions.length ? field(t('nextActions'), items(feature.nextActions)) : null,
      field(t('blockers'), feature.blockers.length ? items(feature.blockers) : t('none')),
    );
  }

  function summary(feature) {
    const field = (label, value) => h('div', { class: 'field' }, h('dt', null, label), h('dd', null, value));
    const items = (list) => h('ul', { class: 'plain' }, list.map((x) => h('li', null, x)));
    const asked = DATA.guide.filter((i) => i.featureId === feature.id && i.owner === 'human');
    const why = purpose(feature);
    const ui = feature.uiApproval;
    const sc = feature.successCriteria?.items?.length ? feature.successCriteria : null;
    const frList = feature.frs.length
      ? [h('h3', null, t('frs')), h('ul', { class: 'frCards frCardList' }, feature.frs.map((fr) => renderFrCardItem(feature, fr)))]
      : null;
    return h(
      'div',
      { class: 'summary' },
      featureRail(feature),
      asked.length ? h('section', { class: 'ask' }, h('h3', null, t('ask')), h('ol', { class: 'qList' }, asked.map(queueItem))) : null,
      summaryFields(feature, field, items),
      h('h3', null, t('purpose')),
      why
        ? h('div', { class: 'whyBlock' }, h('p', null, why.text), h('p', { class: 'mono path' }, `${t('source')}: ${why.origin}`))
        : h('p', { class: 'notice noWhy' }, t('noWhy')),
      sc ? [h('h3', null, t('successCriteria')), items(sc.items), h('p', { class: 'mono path' }, `${t('source')}: ${sc.source}`)] : null,
      frList,
      renderCodeMapSection(feature),
      renderContractsSection(feature),
      h('h3', null, t('decisions')),
      ui
        ? h(
            'dl',
            { class: 'fields' },
            field(t('approval'), uiLabel(ui.status)),
            ui.approvedAt ? field(t('approvedAt'), ui.approvedAt.slice(0, 10)) : null,
            ui.rejectedReason ? field(t('why'), ui.rejectedReason) : null,
            field(t('revisions'), String(ui.revisionCount)),
            ui.note ? field(t('note'), ui.note) : null,
          )
        : h('p', { class: 'empty' }, t('noDecisions')),
      feature.history.length
        ? [
            h('h3', null, t('history')),
            h(
              'ol',
              { class: 'timeline' },
              feature.history.map((entry) =>
                h(
                  'li',
                  null,
                  h('span', { class: 'mono when' }, (entry.at || '').slice(0, 10) || t('none')),
                  h('span', { class: 'move' }, entry.from && entry.from !== entry.to ? `${entry.from} → ${entry.to}` : entry.to),
                  entry.note ? h('span', { class: 'note' }, entry.note) : null,
                ),
              ),
            ),
          ]
        : null,
      h('h3', null, t('source_docs')),
      feature.docs.length
        ? h(
            'ul',
            { class: 'docList' },
            feature.docs.map((d) =>
              h(
                'li',
                null,
                h('a', { href: href(feature.id, d.path) }, h('span', { class: 'kind' }, t(`kind_${d.kind}`)), h('span', null, d.name)),
                h('span', { class: 'mono path' }, d.path),
              ),
            ),
          )
        : h('p', { class: 'empty' }, t('noDocs')),
    );
  }

  // ── requirement board ───────────────────────────────────────────────────────

  const boardFilter = { status: '', domain: '', q: '' };

  function frRows() {
    const q = boardFilter.q.trim().toLowerCase();
    return DATA.features
      .flatMap((f) => f.frs.map((fr) => ({ fr, f })))
      .filter(({ fr, f }) => !boardFilter.status || fr.status === boardFilter.status)
      .filter(({ f }) => !boardFilter.domain || f.domain === boardFilter.domain)
      .filter(({ fr, f }) => !q || `${fr.id} ${f.id} ${f.title}`.toLowerCase().includes(q));
  }

  function frBoard() {
    const all = DATA.features.flatMap((f) => f.frs);
    const select = (name, anyLabel, values) => {
      const el = h('select', { name, 'aria-label': anyLabel }, h('option', { value: '' }, anyLabel), values.map((v) => h('option', { value: v }, name === 'status' ? frLabel(v) : v)));
      el.value = boardFilter[name];
      el.addEventListener('change', () => {
        boardFilter[name] = el.value;
        body.replaceChildren(...rows());
      });
      return el;
    };
    const query = h('input', { type: 'search', class: 'search', name: 'q', placeholder: t('query'), 'aria-label': t('query') });
    query.value = boardFilter.q;
    query.addEventListener('input', () => {
      boardFilter.q = query.value;
      body.replaceChildren(...rows());
    });
    const rows = () => {
      const found = frRows();
      if (!found.length) return [h('tr', { class: 'emptyRow' }, h('td', { colspan: '4' }, t('noFrs')))];
      return found.map(({ fr, f }) =>
        h(
          'tr',
          { 'data-status': fr.status },
          h('td', null, h('span', { class: 'mono' }, fr.id)),
          h('td', null, h('a', { href: href(f.id) }, f.title)),
          h('td', null, f.domain || t('none')),
          h('td', null, h('span', { class: 'badge', 'data-tone': fr.status === 'completed' ? 'good' : 'live' }, frLabel(fr.status))),
        ),
      );
    };
    const body = h('tbody', null, rows());
    return h(
      'div',
      { class: 'sheet frBoard' },
      h('h2', null, t('board')),
      h(
        'div',
        { class: 'filters' },
        select('status', t('anyStatus'), [...new Set(all.map((fr) => fr.status))].sort()),
        select('domain', t('anyDomain'), DATA.domains.map((d) => d.name)),
        query,
      ),
      h(
        'div',
        { class: 'scroll' },
        h('table', null, h('thead', null, h('tr', null, ['요구사항', t('feature'), t('domain'), t('state')].map((c) => h('th', null, c)))), body),
      ),
    );
  }

  function detail(feature, doc) {
    if (!feature) return homeView();
    const tab = (label, target, current, kind) =>
      h('a', { class: 'tab', href: target, 'aria-current': current ? 'page' : null }, kind ? h('span', { class: 'kind' }, kind) : null, label);
    let body;
    if (doc) {
      const article = h('article', { class: 'md' });
      article.innerHTML = markdown(doc.content, doc.path);
      body = [
        h('p', { class: 'mono path' }, doc.path),
        doc.truncated ? h('p', { class: 'notice' }, t('truncated')) : null,
        article,
      ];
    } else body = summary(feature);
    return h(
      'div',
      { class: 'sheet detailSheet' },
      h(
        'div',
        { class: 'detailHead' },
        h(
          'nav',
          { class: 'crumbs', 'aria-label': t('crumbMap') },
          h('a', { class: 'back', href: '#/' }, t('crumbMap')),
          ' › ',
          h('span', null, feature.domain || t('none')),
          ' › ',
          h('span', { class: 'mono' }, feature.id),
        ),
        h('h2', null, feature.title),
        h(
          'div',
          { class: 'detailMeta' },
          h('span', { class: 'easy' }, t(`phase_${feature.phase}`)),
          badge(feature),
          h('span', { class: 'mono pct' }, `${feature.percentage}%`),
          feature.uiApproval ? h('span', { class: 'badge', 'data-tone': 'mute' }, `${t('approval')}: ${uiLabel(feature.uiApproval.status)}`) : null,
          typeof feature.rice === 'number' ? h('span', { class: 'mono', title: t('riceHelp') }, `${t('rice')} ${feature.rice}`) : null,
          typeof feature.rice === 'number' ? h('span', { class: 'hint' }, t('riceHelp')) : null,
          addButton(`feature:${feature.id}`),
        ),
        bar(feature.percentage, tone(feature)),
      ),
      h(
        'nav',
        { class: 'tabs', 'aria-label': t('docs') },
        tab(t('summary'), href(feature.id), !doc),
        feature.docs.map((d) => tab(d.name, href(feature.id, d.path), doc === d, t(`kind_${d.kind}`))),
      ),
      body,
      verdictBar(feature),
    );
  }

  // ── review verdicts and the work basket ─────────────────────────────────────

  const VERDICTS = ['ok', 'fix', 'hold'];
  const WORK_TYPES = ['new', 'modify', 'bug', 'ui', 'experiment', 'docs'];
  /** feature id → { verdict: 'ok'|'fix'|'hold'|null, note }. Insertion order is the packet order. */
  const RECORDED_STATUS = { ok: 'approved', fix: 'rejected', hold: 'in_review' };
  // A verdict the record already holds would change nothing; keeping it would re-send it with every packet.
  const loadReviews = () => {
    const kept = {};
    for (const [id, r] of Object.entries(store.get(REVIEW_KEY) || {})) {
      const f = featureById.get(id);
      const held = r && f && f.uiApproval && f.uiApproval.status === RECORDED_STATUS[r.verdict];
      if (r && !held) kept[id] = r;
    }
    return kept;
  };
  const reviews = loadReviews();
  const BASKET_KEY = scoped('featureMap.basket.v1');
  /** Basket entries in the order they were added: feature:<id> · fr:<feature>:<fr> · journey:<step> · guide:<item>. */
  let basket = (store.get(BASKET_KEY) || []).filter((k) => typeof k === 'string');
  let basketOpen = false;
  let workType = 'modify';
  let workNote = '';

  const DECLARE_KEY = scoped('featureMap.declare.v1');
  const RECORDED = DATA.recorded || {};
  const alreadyRecorded = (d) =>
    (d.declare === 'launched' && RECORDED.launchedAt === d.at) ||
    (d.declare === 'mode' && RECORDED.mode === d.mode) ||
    (d.declare === 'signal_review' && (RECORDED.signalWindows || []).includes(d.window));
  /** Journey declarations waiting for the packet: launch date (J7) and the D7/D30 reviews (J8). */
  let declarations = (store.get(DECLARE_KEY) || []).filter((d) => d && typeof d.declare === 'string' && !alreadyRecorded(d));

  /** One pending entry per launch and per review window: declaring again replaces it. */
  function declare(entry) {
    const same = (d) => d.declare === entry.declare && (d.window || null) === (entry.window || null);
    declarations = [...declarations.filter((d) => !same(d)), entry];
    store.set(DECLARE_KEY, declarations);
    renderTools();
  }

  function undeclare(index) {
    declarations = declarations.filter((_, i) => i !== index);
    store.set(DECLARE_KEY, declarations);
    renderTools();
  }

  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  /** The declarations a journey step asks the person for; other steps have none. */
  function declareBar(step) {
    if (step.id !== 'J7' && step.id !== 'J8') return null;
    const note = h('textarea', { rows: '2', 'aria-label': t('declareNote'), placeholder: t('declareNote') });
    const controls = [];
    let bar;
    const refresh = () => bar.replaceWith((bar = declareBar(step)));
    const action = (attrs, label, entry) => {
      const button = h('button', { type: 'button', ...attrs }, label);
      button.addEventListener('click', () => {
        declare({ ...entry(), note: note.value.trim() });
        refresh();
      });
      return button;
    };
    if (step.id === 'J7') {
      const date = h('input', { type: 'date', 'aria-label': t('launchDate') });
      date.value = today();
      controls.push(
        h('label', null, `${t('launchDate')} `, date),
        action({ 'data-declare': 'launched' }, t('declareLaunched'), () => ({ step: 'J7', declare: 'launched', at: date.value || today() })),
      );
    } else {
      for (const win of ['D7', 'D30']) {
        controls.push(
          action({ 'data-declare': 'signal_review', 'data-window': win }, t(`review_${win}`), () => ({
            step: 'J8',
            declare: 'signal_review',
            window: win,
            at: today(),
          })),
        );
      }
    }
    const pending = declarations
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => d.step === step.id)
      .map(({ d, i }) => {
        const remove = h('button', { type: 'button', class: 'remove' }, t('remove'));
        remove.addEventListener('click', () => {
          undeclare(i);
          refresh();
        });
        return h('li', null, `${t(`decl_${d.declare}`)}${d.window ? ` ${d.window}` : ''} · ${d.at}${d.note ? ` · ${d.note}` : ''} `, remove);
      });
    bar = h(
      'section',
      { class: 'declareBar', 'aria-label': step.human },
      h('div', { class: 'verdicts' }, controls),
      note,
      pending.length ? h('div', { class: 'declared' }, h('p', { class: 'qKey' }, t('declared')), h('ul', null, pending)) : null,
    );
    return bar;
  }

  function setReview(featureId, change) {
    reviews[featureId] = { verdict: null, note: '', ...reviews[featureId], ...change };
    store.set(REVIEW_KEY, reviews);
    renderTools();
    renderQueue();
  }

  /** The packet `feature-map.mjs record` reads (DESIGN §5.7). Verdicts judge screens, so they belong to F3. */
  function reviewPacket() {
    const items = Object.entries(reviews)
      .filter(([id, r]) => r.verdict && featureById.has(id))
      .map(([id, r]) => ({ feature_id: id, verdict: r.verdict, note: r.note || '', step: 'F3' }));
    return { packet: 'feature-map-review/v1', at: new Date().toISOString(), items, journey: declarations.map((d) => ({ ...d })) };
  }

  function clip(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return Promise.reject(new Error('no clipboard'));
  }

  function verdictBar(feature) {
    // A verdict judges screens; a feature without any has nothing to judge.
    if (!feature.hasScreens) return null;
    const record = reviews[feature.id] || { verdict: null, note: '' };
    const buttons = VERDICTS.map((v, i) => {
      const button = h('button', { type: 'button', 'data-verdict': v, 'aria-pressed': String(record.verdict === v) }, `${i + 1} ${t(`v_${v}`)}`);
      button.addEventListener('click', () => {
        setReview(feature.id, { verdict: v });
        for (const b of buttons) b.setAttribute('aria-pressed', String(b === button));
      });
      return button;
    });
    const note = h('textarea', { rows: '2', 'aria-label': t('verdictNote'), placeholder: t('verdictNote') });
    note.value = record.note || '';
    note.addEventListener('input', () => setReview(feature.id, { note: note.value }));
    const next = h('button', { type: 'button', class: 'nextUnjudged' }, `${t('nextUnjudged')} (n)`);
    next.addEventListener('click', () => nextUnjudged());
    return h('section', { class: 'verdictBar', 'aria-label': t('verdict') }, h('span', { class: 'qKey' }, t('verdict')), h('div', { class: 'verdicts' }, buttons), note, next);
  }

  function addButton(key) {
    const button = h('button', { type: 'button', class: 'add', 'aria-pressed': String(basket.includes(key)) }, basket.includes(key) ? t('added') : t('add'));
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      basket = basket.includes(key) ? basket.filter((k) => k !== key) : [...basket, key];
      store.set(BASKET_KEY, basket);
      button.setAttribute('aria-pressed', String(basket.includes(key)));
      button.textContent = basket.includes(key) ? t('added') : t('add');
      renderTools();
      renderBasket();
    });
    return button;
  }

  function featureTarget(feature, frs) {
    const step = stepCatalog.get(feature.currentStep);
    return {
      kind: 'feature',
      id: feature.id,
      title: feature.title,
      domain: feature.domain,
      stateLabel: t(`phase_${feature.phase}`),
      pct: feature.percentage,
      docs: [...new Set([`${feature.dir}/CONTEXT.json`, ...feature.docs.map((d) => d.path)])],
      frs,
      step: step ? { id: step.id, title: step.title, human: step.human || null } : null,
    };
  }

  function journeyTarget(stepId, title, sources) {
    return { kind: 'journey', step: stepId, title, sources: [...new Set(sources.filter(Boolean))] };
  }

  function splitBasketKey(key) {
    const i = key.indexOf(':');
    if (i < 0) return [key, '', ''];
    const kind = key.slice(0, i);
    const rest = key.slice(i + 1);
    const j = rest.indexOf(':');
    return j < 0 ? [kind, rest, ''] : [kind, rest.slice(0, j), rest.slice(j + 1)];
  }

  /** Basket entries as buildWorkOrder targets; requirements/files of a basketed feature join that feature's target, otherwise emit granular fr/file targets. */
  function basketTargets() {
    const targets = [];
    const byFeature = new Map();
    const hasFeatureKey = new Set(basket.map((k) => splitBasketKey(k)).filter(([kind]) => kind === 'feature').map(([, id]) => id));
    const forFeature = (feature) => {
      if (!byFeature.has(feature.id)) {
        const target = featureTarget(feature, []);
        byFeature.set(feature.id, target);
        targets.push(target);
      }
      return byFeature.get(feature.id);
    };
    const add = {
      feature(id) {
        if (featureById.has(id)) forFeature(featureById.get(id)).frs = featureById.get(id).frs;
      },
      fr(id, frId) {
        const feature = featureById.get(id);
        if (!feature) return;
        const fr = feature.frs.find((x) => x.id === frId);
        if (!fr) return;
        if (hasFeatureKey.has(id)) {
          const target = forFeature(feature);
          if (!target.frs.includes(fr)) target.frs = [...target.frs, fr];
        } else {
          targets.push({
            kind: 'fr',
            id: fr.id,
            featureId: feature.id,
            featureTitle: feature.title,
            name: fr.name || '',
            status: fr.status,
            summary: fr.summary || '',
            files: fr.files || [],
          });
        }
      },
      file(id, filePath) {
        const feature = featureById.get(id);
        const layer = feature?.codeMap?.groups?.find((g) => g.paths.includes(filePath))?.label || '';
        if (hasFeatureKey.has(id) && feature) {
          const target = forFeature(feature);
          target.files = [...new Set([...(target.files || []), filePath])];
        } else {
          targets.push({ kind: 'file', featureId: id, path: filePath, layer });
        }
      },
      journey(stepId) {
        const sources = DATA.guide.filter((i) => i.step === stepId).map((i) => i.source);
        targets.push(journeyTarget(stepId, stepCatalog.get(stepId)?.title || stepId, sources));
      },
      guide(id) {
        const item = DATA.guide.find((i) => i.id === id);
        if (!item) return;
        if (item.featureId && featureById.has(item.featureId)) forFeature(featureById.get(item.featureId));
        else targets.push(journeyTarget(item.step || '', item.title, [item.source]));
      },
    };
    for (const key of basket) {
      const [kind, a, b] = splitBasketKey(key);
      if (Object.hasOwn(add, kind)) add[kind](a, b);
    }
    return targets;
  }

  function basketLabel(key) {
    const [kind, a, b] = splitBasketKey(key);
    if (kind === 'feature') return `${a} ${featureById.get(a)?.title || ''}`;
    if (kind === 'fr') return `${b} · ${a}`;
    if (kind === 'file') return `${b} · ${a}`;
    if (kind === 'journey') return `${a} ${stepCatalog.get(a)?.title || ''}`;
    return DATA.guide.find((i) => i.id === a)?.title || a;
  }

  function basketPanel() {
    const type = h('select', { name: 'type', 'aria-label': t('workType') }, WORK_TYPES.map((v) => h('option', { value: v }, t(`type_${v}`))));
    type.value = workType;
    type.addEventListener('change', () => {
      workType = type.value;
    });
    const note = h('textarea', { name: 'note', rows: '3', 'aria-label': t('workNote'), placeholder: t('workNote') });
    note.value = workNote;
    note.addEventListener('input', () => {
      workNote = note.value;
    });
    const copy = h('button', { type: 'button', class: 'orderCopy' }, t('orderCopy'));
    copy.addEventListener('click', () => {
      const text = buildWorkOrder({ type: workType, note: workNote, targets: basketTargets(), commands: DATA.project.commands });
      clip(text).then(
        () => {
          copy.textContent = t('copied');
        },
        () => {},
      );
    });
    const clear = h('button', { type: 'button', class: 'clear' }, t('clear'));
    clear.addEventListener('click', () => {
      basket = [];
      store.set(BASKET_KEY, basket);
      render(false);
    });
    return [
      h('h2', null, `${t('basket')} (${basket.length})`),
      basket.length
        ? h(
            'ol',
            { class: 'basketList' },
            basket.map((key) => {
              const remove = h('button', { type: 'button', class: 'remove', 'aria-label': t('remove') }, '×');
              remove.addEventListener('click', () => {
                basket = basket.filter((k) => k !== key);
                store.set(BASKET_KEY, basket);
                render(false);
              });
              return h('li', { 'data-key': key }, h('span', null, basketLabel(key)), remove);
            }),
          )
        : h('p', { class: 'empty' }, t('basketEmpty')),
      h('label', null, h('span', { class: 'qKey' }, t('workType')), type),
      note,
      h('div', { class: 'qFoot' }, copy, clear),
    ];
  }

  function tools() {
    const button = (cls, label, onClick) => {
      const el = h('button', { type: 'button', class: cls }, label);
      el.addEventListener('click', onClick);
      return el;
    };
    const judged = Object.values(reviews).filter((r) => r.verdict).length + declarations.length;
    const packet = button('packetCopy', `${t('packetCopy')} (${judged})`, () => {
      clip(JSON.stringify(reviewPacket(), null, 2)).then(
        () => {
          packet.textContent = t('copied');
        },
        () => {},
      );
    });
    return h(
      'div',
      { class: 'tools' },
      packet,
      button('basketToggle', `${t('basket')} (${basket.length})`, () => toggleBasket()),
      themeHost
        ? null
        : button('themeToggle', currentTheme() === 'dark' ? t('themeLight') : t('themeDark'), () => {
            prefs.theme = currentTheme() === 'dark' ? 'light' : 'dark';
            store.set(PREFS_KEY, prefs);
            applyTheme();
            renderTools();
          }),
    );
  }


  // ── mount ───────────────────────────────────────────────────────────────────

  const app = document.getElementById('app');
  let search, listSlot, shownSlot, detailSlot, toolsSlot, basketSlot, queueSlot, headerSlot;

  function renderTools() {
    if (toolsSlot) toolsSlot.replaceChildren(tools());
  }

  function renderBasket() {
    if (!basketSlot) return;
    basketSlot.hidden = !basketOpen;
    basketSlot.replaceChildren(...(basketOpen ? basketPanel() : []));
  }

  function toggleBasket(open = !basketOpen) {
    basketOpen = open;
    renderBasket();
    if (basketOpen) basketSlot.querySelector('textarea')?.focus();
  }

  /** The whole left column is rebuilt: its tabs, counts and groups all depend on the filters and the verdicts. */
  function renderQueue() {
    if (!queueSlot) return;
    const typing = document.activeElement === search;
    queueSlot.replaceChildren(...queuePane(route().feature));
    if (typing) search.focus();
  }

  function mount() {
    document.documentElement.lang = 'ko';
    document.title = `${t('title')} · ${DATA.project.name}`;
    headerSlot = h('div', { class: 'headerSlot' });
    queueSlot = h('aside', { class: 'list', 'aria-label': t('queueTitle') });
    detailSlot = h('main', { class: 'detail' });
    basketSlot = h('aside', { class: 'basket', 'aria-label': t('basket') });
    app.replaceChildren(
      headerSlot,
      basketSlot,
      h('div', { class: 'grid' }, queueSlot, detailSlot),
      h('p', { class: 'keys' }, t('keys')),
    );
    render(false);
  }

  function render(scroll) {
    const { feature, doc, board, flow } = route();
    const current = feature ? 'feature' : board ? 'board' : flow ? 'flow' : 'home';
    headerSlot.replaceChildren(header(current));
    renderTools();
    renderBasket();
    renderQueue();
    let view;
    if (board) view = frBoard();
    else if (flow) view = flowView();
    else if (feature) view = detail(feature, doc);
    // Framed by Console the eight generator stages would describe the active run (not the one being viewed) and show
    // every stage as waiting when no run is active, so the row is left out; its data is real only standalone.
    else view = [EMBED && DATA.journey?.kind === 'generator' ? null : journeyRail(), homeView()];
    detailSlot.replaceChildren(...[view].flat().filter(Boolean));
    document.body.dataset.view = current;
    if (scroll) (feature ? detailSlot : document.body).scrollIntoView({ block: 'start' });
    persistFilters();
  }

  // ── keyboard ────────────────────────────────────────────────────────────────

  const rowOrder = () => [...document.querySelectorAll('a.row')].map((a) => a.getAttribute('href'));

  function go(delta) {
    const rows = rowOrder();
    if (!rows.length) return;
    const { feature } = route();
    const at = feature ? rows.indexOf(href(feature.id)) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + delta));
    window.location.hash = rows[next];
  }

  /** The next feature with screens and no verdict yet, after the current one in list order. */
  function nextUnjudged() {
    const rows = rowOrder();
    const { feature } = route();
    const at = feature ? rows.indexOf(href(feature.id)) : -1;
    const ordered = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
    const target = ordered.find((link) => {
      const id = decodeURIComponent(link.replace(/^#\//, ''));
      const f = featureById.get(id);
      return f && needsVerdict(f) && f.currentStep === 'F3' && !isJudged(f);
    });
    if (target) window.location.hash = target;
  }

  const KEY_ACTIONS = {
    j: () => go(1),
    k: () => go(-1),
    n: () => nextUnjudged(),
    '/': () => search.focus(),
    c: () => toggleBasket(),
    r: () => {
      window.location.hash = `#/${BOARD}`;
    },
    m: () => {
      window.location.hash = '#/';
    },
    b: () => window.history.back(),
  };
  const isTyping = (target) =>
    Boolean(target) && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable);

  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape' && basketOpen) return toggleBasket(false);
    if (isTyping(event.target)) return;
    const verdict = { 1: 'ok', 2: 'fix', 3: 'hold' }[event.key];
    if (verdict) {
      const { feature } = route();
      // Verdicts judge screens: a feature without any takes none.
      if (!feature || !feature.hasScreens) return;
      setReview(feature.id, { verdict });
      render(false);
    } else if (Object.hasOwn(KEY_ACTIONS, event.key)) KEY_ACTIONS[event.key]();
    else return;
    event.preventDefault();
  });

  window.addEventListener('hashchange', () => {
    // A pasted or followed link that carries filters replaces the ones held; a plain link keeps them.
    if (window.location.hash.includes('?')) readFilters();
    render(true);
  });
  mount();
}
