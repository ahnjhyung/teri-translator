// 화면 동작: 녹음/파일 → 분석(앱 규칙 + 공개 모델) → 통역(지식 DB) → 맞아/아니야 → 저장
import { analyze, SOUND_TYPES } from './analyzer.js';
import { interpret, sentenceFor, categoryName, contextLabel } from './interpreter.js';
import { SAMPLE_RATE, MAX_SEC, decodeToMono16k, micSupported, startRecording, encodeWav } from './audio.js';
import { loadDogModel, classifyDog, DOG_MIN } from './dogsound.js';
import { saveRecord, deleteRecord, countRecords, allRecords, buildExportZip } from './store.js';

const $ = (id) => document.getElementById(id);
const TRAIN_GOAL = 30;
const MODEL_WAIT_MS = 20000; // 공개 모델이 이보다 늦게 오면 앱 규칙만으로 먼저 보여 준다
const PROBLEMS = {
  too_short: '너무 짧아요. 1초 이상 녹음해 주세요.',
  too_quiet: '소리가 너무 작아요. 테리 가까이에서 다시 해 주세요.',
  no_sound: '테리 소리를 못 찾았어요. 소리 앞뒤로 조용한 순간이 조금 있게 녹음해 주세요.',
};
const LEVEL_TEXT = { high: '꽤 확실', mid: '아마도', low: '잘 모르겠어요' };

const kb = await fetch('data/knowledge.json').then((r) => r.json());
const EVIDENCE_NAME = Object.fromEntries(Object.entries(kb.meta.evidenceLevels).map(([k, v]) => [k, v.split(':')[0]]));

let context = null; // 고른 상황 id (없으면 '잘 모르겠음')
let current = null; // 화면에 떠 있는 분석 결과
let recording = null;
let timer = null;
let playerUrl = null;

const pct = (x) => `${Math.round(x * 100)}%`;

// ---------- 공통 UI ----------
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function showMessage(text) {
  $('message').textContent = text;
  $('message').hidden = false;
}

function hideMessage() {
  $('message').hidden = true;
}

let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function chipRow(box, items, isOn, onPick) {
  box.replaceChildren();
  for (const it of items) {
    const b = el('button', 'chip', it.text);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(isOn(it.id)));
    b.addEventListener('click', () => onPick(it.id));
    box.append(b);
  }
}

// 출처 한 줄: "근거 보통 · Yin & McCowan 2004, Molnár 외 2008"
function sourceLine(evidence, sourceIds) {
  const names = (sourceIds ?? []).map((id) => kb.sources[id]?.short).filter(Boolean);
  const parts = [];
  if (evidence) parts.push(`근거 ${EVIDENCE_NAME[evidence]}`);
  if (names.length) parts.push(names.join(', '));
  return parts.join(' · ');
}

// ---------- 상황 ----------
function renderContextChips() {
  const items = kb.contexts.filter((c) => c.id !== 'unknown').map((c) => ({ id: c.id, text: c.label }));
  chipRow($('contextChips'), items, (id) => id === context, (id) => {
    context = context === id ? null : id; // 다시 누르면 해제
    renderContextChips();
    if (current) renderResult(); // 상황이 바뀌면 다시 통역
  });
}

// ---------- 녹음 / 파일 ----------
function setIdleStatus() {
  $('recStatus').textContent = '눌러서 테리 소리 녹음';
}

$('recBtn').addEventListener('click', async () => {
  if (recording) return stopRecording();
  hideMessage();
  if (!micSupported()) {
    return showMessage('이 주소에서는 마이크를 쓸 수 없어요. https 주소로 열거나 아래 파일 버튼을 써 주세요.');
  }
  try {
    recording = await startRecording();
  } catch {
    return showMessage('마이크를 켤 수 없어요. 브라우저 설정에서 마이크 권한을 허용해 주세요.');
  }
  loadDogModel().catch(() => {}); // 녹음하는 동안 공개 모델을 미리 받아 둔다
  hideResult();
  const t0 = Date.now();
  $('recBtn').classList.add('on');
  $('recBtn').setAttribute('aria-label', '녹음 멈춤');
  $('recStatus').textContent = '녹음 중 0초 · 다시 누르면 멈춤';
  timer = setInterval(() => {
    const sec = (Date.now() - t0) / 1000;
    $('recStatus').textContent = `녹음 중 ${Math.floor(sec)}초 · 다시 누르면 멈춤`;
    if (sec >= MAX_SEC) stopRecording();
  }, 250);
});

async function stopRecording() {
  if (!recording) return;
  const r = recording;
  recording = null;
  clearInterval(timer);
  $('recBtn').classList.remove('on');
  $('recBtn').setAttribute('aria-label', '녹음 시작');
  const blob = await r.stop();
  await handleAudio(await blob.arrayBuffer(), 'mic', null);
}

$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  loadDogModel().catch(() => {});
  await handleAudio(await file.arrayBuffer(), 'file', file.name);
});

// 공개 모델 판별. 실패하거나 너무 늦으면 null (앱 규칙으로 대신)
async function runDogModel(samples) {
  $('recStatus').textContent = '공개 모델로 듣는 중… (처음 한 번은 약 10MB 받아요)';
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), MODEL_WAIT_MS));
  try {
    return await Promise.race([classifyDog(samples, SAMPLE_RATE), timeout]);
  } catch {
    return null;
  }
}

async function handleAudio(arrayBuffer, source, fileName) {
  hideMessage();
  hideResult();
  $('recStatus').textContent = '듣는 중…';
  let decoded;
  try {
    decoded = await decodeToMono16k(arrayBuffer);
  } catch {
    setIdleStatus();
    return showMessage('이 파일에서 소리를 꺼내지 못했어요. 다른 파일로 해 주세요.');
  }
  await new Promise((r) => setTimeout(r, 30)); // '듣는 중…'이 먼저 보이게
  const analysis = analyze(decoded.samples, SAMPLE_RATE);
  if (analysis.problem) {
    setIdleStatus();
    return showMessage(PROBLEMS[analysis.problem]);
  }
  const dog = await runDogModel(decoded.samples);
  setIdleStatus();
  if (decoded.truncated) showMessage(`앞 ${MAX_SEC}초만 들었어요.`);
  current = {
    analysis,
    dog,
    wav: new Blob([encodeWav(decoded.samples, SAMPLE_RATE)], { type: 'audio/wav' }),
    source,
    fileName,
    truncated: decoded.truncated,
    sentence: null,
    sentenceKey: null,
  };
  renderResult();
  $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- 결과 ----------
function renderResult() {
  const ctx = context ?? 'unknown';
  const s = current.analysis.summary;
  const dog = current.dog;
  const useModel = !!(dog && dog.mix && dog.dogScore >= DOG_MIN);
  const r = interpret(s, ctx, kb, useModel ? dog.mix : null);
  current.interp = r;
  const key = `${r.top}|${ctx}`;
  if (current.sentenceKey !== key) {
    current.sentence = sentenceFor(r.top, ctx);
    current.sentenceKey = key;
  }

  $('quote').textContent = `“${current.sentence}”`;
  $('result').dataset.level = r.level;
  $('catName').textContent = categoryName(kb, r.top);
  $('confText').textContent = `${LEVEL_TEXT[r.level]} · ${pct(r.confidence)}`;

  const bars = $('bars');
  bars.replaceChildren();
  const order = kb.categories.map((c) => c.id).sort((a, b) => r.probs[b] - r.probs[a]);
  for (const id of order) {
    const row = el('div', id === r.top ? 'bar top' : 'bar');
    const track = el('span', 'track');
    const fill = el('span', 'fill');
    fill.style.width = pct(r.probs[id]);
    track.append(fill);
    row.append(el('span', 'name', categoryName(kb, id)), track, el('span', 'val', pct(r.probs[id])));
    bars.append(row);
  }

  const kinds = Object.keys(SOUND_TYPES).filter((t) => s.counts[t]).map((t) => `${SOUND_TYPES[t]} ${s.counts[t]}번`);
  const modelKinds = useModel
    ? Object.entries(dog.mix).filter(([, v]) => v >= 0.1).sort((a, b) => b[1] - a[1]).map(([t, v]) => `${SOUND_TYPES[t]} ${pct(v)}`)
    : [];
  $('soundLine').textContent = useModel
    ? `공개 모델: ${modelKinds.join(', ')} · 소리 ${s.count}번, ${s.activeSec.toFixed(1)}초`
    : `앱 분석: ${kinds.join(', ')} · ${s.activeSec.toFixed(1)}초`;

  const note = $('modelNote');
  if (!dog) {
    note.textContent = '공개 모델을 불러오지 못해 앱 자체 규칙으로 판단했어요.';
  } else if (!useModel) {
    const heard = dog.top.map((x) => `${x.name} ${pct(x.score)}`).join(', ');
    note.textContent = `공개 모델은 강아지 소리를 확실히 못 들었어요 (들린 소리: ${heard}). 앱 자체 규칙으로 판단했어요.`;
  }
  note.hidden = useModel;

  $('reasons').replaceChildren(
    ...r.reasons.map((x) => {
      const li = el('li', '', x.text);
      const src = sourceLine(x.evidence, x.sources);
      if (src) li.append(el('span', 'src', src));
      return li;
    }),
  );

  if (playerUrl) URL.revokeObjectURL(playerUrl);
  playerUrl = URL.createObjectURL(current.wav);
  $('player').src = playerUrl;

  $('careNote').hidden = r.top !== 'discomfort';
  $('fixBox').hidden = true;
  $('noteInput').value = '';
  $('result').hidden = false;
}

function hideResult() {
  $('result').hidden = true;
  current = null;
}

$('yesBtn').addEventListener('click', () => save(current.interp.top));
$('noBtn').addEventListener('click', () => {
  const items = kb.categories.filter((c) => c.id !== current.interp.top).map((c) => ({ id: c.id, text: c.name }));
  chipRow($('fixChips'), items, () => false, (id) => save(id));
  $('fixBox').hidden = false;
});
$('discardBtn').addEventListener('click', () => {
  hideResult();
  hideMessage();
});

async function save(label) {
  const r = current.interp;
  const rec = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
    context: context ?? 'unknown',
    note: $('noteInput').value.trim(),
    label,
    guess: r.top,
    confidence: r.confidence,
    probs: r.probs,
    sentence: current.sentence,
    summary: current.analysis.summary,
    events: current.analysis.events,
    dogModel: current.dog,
    knowledgeVersion: kb.meta.version,
    source: current.source,
    fileName: current.fileName,
    truncated: current.truncated,
    audio: current.wav,
  };
  try {
    await saveRecord(rec);
  } catch {
    return showMessage('저장하지 못했어요. 폰 저장 공간을 확인해 주세요.');
  }
  hideResult();
  hideMessage();
  const n = await updateCount();
  toast(label === r.top ? `맞혔다! 저장했어요 (${n}개째)` : `알려줘서 고마워요. 저장했어요 (${n}개째)`);
}

// ---------- 기록 ----------
async function updateCount() {
  const n = await countRecords();
  $('recordCount').textContent = n ? String(n) : '';
  return n;
}

const fmtDate = (iso) =>
  new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const listPlayer = new Audio();
let listUrl = null;

async function renderRecords() {
  const list = await allRecords();
  const stats = $('stats');
  if (!list.length) {
    stats.textContent = '아직 기록이 없어요. 통역 화면에서 맞아/아니야를 누르면 쌓여요.';
  } else {
    const hit = list.filter((r) => r.guess === r.label).length;
    stats.replaceChildren(
      el('span', 'big', `${list.length}개`),
      el('span', '', ` 기록 · 통역기가 맞힌 비율 ${pct(hit / list.length)}`),
    );
  }

  const progress = $('progress');
  progress.replaceChildren();
  for (const c of kb.categories) {
    const n = list.filter((r) => r.label === c.id).length;
    const row = el('div', 'bar');
    const track = el('span', 'track');
    const fill = el('span', 'fill');
    fill.style.width = pct(Math.min(1, n / TRAIN_GOAL));
    track.append(fill);
    row.append(el('span', 'name', c.name), track, el('span', 'val', `${n}/${TRAIN_GOAL}`));
    progress.append(row);
  }

  const ul = $('recordList');
  ul.replaceChildren();
  for (const r of list) {
    const li = el('li', 'rec');
    const main = el('div', 'rec-main');
    main.append(
      el('p', 'rec-title', categoryName(kb, r.label)),
      el('p', 'rec-meta', `${contextLabel(kb, r.context)} · ${SOUND_TYPES[r.summary.dominant]} · ${fmtDate(r.createdAt)}`),
    );
    if (r.note) main.append(el('p', 'rec-note', r.note));
    if (r.guess !== r.label) main.append(el('p', 'rec-miss', `통역기는 '${categoryName(kb, r.guess)}'(으)로 봤어요`));
    const play = el('button', 'icon-btn', '▶');
    play.setAttribute('aria-label', '재생');
    play.addEventListener('click', () => {
      if (listUrl) URL.revokeObjectURL(listUrl);
      listUrl = URL.createObjectURL(r.audio);
      listPlayer.src = listUrl;
      listPlayer.play();
    });
    const del = el('button', 'icon-btn danger', '✕');
    del.setAttribute('aria-label', '삭제');
    del.addEventListener('click', async () => {
      if (!confirm('이 기록을 지울까요? 되돌릴 수 없어요.')) return;
      await deleteRecord(r.id);
      await updateCount();
      renderRecords();
    });
    li.append(main, play, del);
    ul.append(li);
  }
}

$('exportBtn').addEventListener('click', async () => {
  if (!(await countRecords())) return toast('내보낼 기록이 없어요.');
  const btn = $('exportBtn');
  btn.disabled = true;
  btn.textContent = '묶는 중…';
  try {
    const blob = await buildExportZip();
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    const name = `teri-data-${stamp}.zip`;
    const file = new File([blob], name, { type: 'application/zip' });
    // 폰에서는 공유 창(카카오톡 등)으로, 안 되면 다운로드로
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: '테리 통역기 데이터' });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch {
    showMessage('내보내기에 실패했어요.');
  } finally {
    btn.disabled = false;
    btn.textContent = '데이터 내보내기 (ZIP)';
  }
});

// ---------- 근거 (지식 DB 보기) ----------
function knowledgeCard(title, finding, evidence, sourceIds, extra) {
  const card = el('article', 'kcard');
  const head = el('div', 'khead');
  head.append(el('h3', '', title), el('span', `badge ${evidence}`, EVIDENCE_NAME[evidence]));
  card.append(head, el('p', 'kfind', finding));
  if (extra) card.append(el('p', 'knote', extra));
  const ul = el('ul', 'ksrc');
  for (const id of sourceIds) {
    const s = kb.sources[id];
    const li = el('li');
    if (s.url.startsWith('https://')) {
      const a = el('a', '', s.cite);
      a.href = s.url;
      a.target = '_blank';
      a.rel = 'noopener';
      li.append(a);
    } else {
      li.textContent = s.cite;
    }
    ul.append(li);
  }
  card.append(ul);
  return card;
}

let knowledgeRendered = false;
function renderKnowledge() {
  if (knowledgeRendered) return;
  knowledgeRendered = true;
  $('kbAbout').textContent = kb.meta.about;
  $('kbCues').replaceChildren(
    ...kb.cues.map((q) => knowledgeCard(q.title, q.finding, q.evidence, q.sources, q.appNote ? `앱 추정: ${q.appNote}` : '')),
    ...Object.values(kb.soundTypes).map((t) => knowledgeCard(`${t.name} 소리`, t.finding, t.evidence, t.sources)),
  );
  $('kbRefs').replaceChildren(
    ...kb.references.map((x) => knowledgeCard(x.title, x.finding, x.evidence, x.sources, `쓰는 곳: ${x.usedFor}`)),
  );
}

// ---------- 탭 ----------
for (const tab of document.querySelectorAll('[role=tab]')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('[role=tab]')) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      $(`tab-${t.dataset.tab}`).hidden = !on;
    }
    if (tab.dataset.tab === 'records') renderRecords();
    if (tab.dataset.tab === 'knowledge') renderKnowledge();
  });
}

// ---------- 시작 ----------
renderContextChips();
updateCount();
navigator.storage?.persist?.(); // 브라우저가 기록을 함부로 지우지 않게 요청
