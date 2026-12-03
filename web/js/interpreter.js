// 통역 엔진
// 지식 DB(web/data/knowledge.json)를 받아 점수를 낸다:
//   점수 = 상황별 사전 확률 × 소리 종류별 가능도 × 음향 단서 배율 → 합이 1이 되게 정규화
// 판단 근거(숫자, 출처)는 전부 DB에 있고, 이 파일은 계산만 한다.

import { SOUND_TYPES } from './analyzer.js';

export const findContext = (kb, id) => kb.contexts.find((c) => c.id === id) ?? kb.contexts.find((c) => c.id === 'unknown');
export const categoryName = (kb, id) => kb.categories.find((c) => c.id === id)?.name ?? id;
export const contextLabel = (kb, id) => findContext(kb, id).label;

// 앱 자체 분석(소리 낸 시간 비율)으로 만든 소리 종류 비율
export function heuristicMix(summary) {
  const mix = {};
  for (const t of Object.keys(SOUND_TYPES)) mix[t] = summary.seconds[t] / summary.activeSec;
  return mix;
}

// 규칙 조건. DB에 모르는 조건이 있으면 바로 오류를 내서 오타를 잡는다.
const CONDITIONS = {
  ioiBelow: (v, s) => s.meanIoi !== null && s.meanIoi < v,
  ioiAbove: (v, s) => s.meanIoi !== null && s.meanIoi > v,
  f0Below: (v, s) => s.f0 !== null && s.f0 < v,
  f0Above: (v, s) => s.f0 !== null && s.f0 >= v,
  harmonicityBelow: (v, s) => s.harmonicity < v,
  harmonicityAbove: (v, s) => s.harmonicity >= v,
  context: (v, s, ctxId) => ctxId === v,
  soundShareAbove: (v, s, ctxId, mix) => Object.entries(v).every(([t, share]) => (mix[t] ?? 0) > share),
};

export function matches(when, summary, ctxId, mix) {
  return Object.entries(when).every(([key, v]) => {
    const test = CONDITIONS[key];
    if (!test) throw new Error(`지식 DB에 모르는 조건: ${key}`);
    return test(v, summary, ctxId, mix);
  });
}

function fill(template, s) {
  return template
    .replace('{f0}', s.f0 === null ? '?' : String(Math.round(s.f0)))
    .replace('{rate}', s.meanIoi ? (1 / s.meanIoi).toFixed(1) : '?')
    .replace('{ioi}', s.meanIoi ? s.meanIoi.toFixed(1) : '?');
}

// typeMix: 공개 모델이 준 소리 종류 비율 {bark, whine, growl, howl}. 없으면 앱 자체 분석을 쓴다.
export function interpret(summary, contextId, kb, typeMix = null) {
  const ctx = findContext(kb, contextId);
  const mix = typeMix ?? heuristicMix(summary);
  const cats = kb.categories.map((c) => c.id);
  const reasons = [];
  const score = {};

  for (const c of cats) score[c] = ctx.prior[c];
  if (ctx.id !== 'unknown') reasons.push({ text: `상황: ${ctx.label}`, sources: ctx.sources });

  for (const c of cats) {
    let like = 0;
    for (const [t, share] of Object.entries(mix)) like += share * kb.soundTypes[t].likelihood[c];
    score[c] *= like;
  }
  const counted = Object.keys(SOUND_TYPES).filter((t) => summary.counts[t] > 0).map((t) => `${SOUND_TYPES[t]} ${summary.counts[t]}번`);
  const mainType = Object.keys(mix).reduce((a, b) => (mix[b] > mix[a] ? b : a));
  const typeText = typeMix
    ? `공개 모델이 들은 소리: ${kb.soundTypes[mainType].name} 위주 (${Math.round(mix[mainType] * 100)}%)`
    : `소리: ${counted.join(', ')}`;
  reasons.push({ text: typeText, evidence: kb.soundTypes[mainType].evidence, sources: kb.soundTypes[mainType].sources });

  for (const cue of kb.cues) {
    if (!matches(cue.when, summary, ctx.id, mix)) continue;
    for (const [c, m] of Object.entries(cue.effects)) score[c] *= m;
    reasons.push({ text: fill(cue.reason, summary), evidence: cue.evidence, sources: cue.sources });
  }

  const total = cats.reduce((s, c) => s + score[c], 0);
  const probs = {};
  for (const c of cats) probs[c] = score[c] / total;
  const top = cats.reduce((a, b) => (probs[b] > probs[a] ? b : a));
  const confidence = probs[top];
  const level = confidence >= 0.6 ? 'high' : confidence >= 0.4 ? 'mid' : 'low';
  return { probs, top, confidence, level, reasons, mainType };
}

// 테리 말투 문장. 상황에 맞는 문장이 있으면 그걸, 없으면 기본 문장에서 고른다.
const LINES = {
  greet: {
    default: ['왔다! 진짜 보고 싶었어!', '너무 좋아! 나 좀 봐봐!', '신난다 신난다!'],
    arrive: ['왔다왔다! 어디 갔다 왔어? 보고 싶었어!', '드디어 왔구나! 빨리 안아줘!'],
    walk: ['산책이야? 진짜야? 신난다!', '빨리 나가자! 빨리빨리!'],
  },
  demand: {
    default: ['그거 줘! 나 여기 있어!', '나 좀 봐줘, 할 말 있어!', '계속 기다리고 있었어. 빨리~'],
    food: ['배고파! 맛있는 거 줘!', '그 간식 내 거지? 빨리 줘!'],
    walk: ['문 열어줘! 나가고 싶어!', '산책 가자, 지금 당장!'],
    together: ['이리 와! 나 따라와!', '같이 가자~ 빨리 따라와!'],
    alone: ['나도 데려가! 문 열어줘!'],
    stranger: ['누구야? 나 좀 소개해 줘!'],
  },
  play: {
    default: ['놀자! 한 번 더!', '잡아봐라~ 나 잡을 수 있어?', '이거 재밌다! 또 해줘!'],
    touch: ['간지러워! 그래도 더 놀자!'],
  },
  alert: {
    default: ['누구야? 수상한 소리 났어!', '조심해! 내가 지키고 있어!', '저게 뭐야? 나 지금 경계 중이야!'],
    outside: ['밖에 누가 있어! 내가 알려줄게!', '누구세요! 함부로 못 들어와!'],
    arrive: ['누구야? 처음 맡는 냄새야!'],
  },
  anxious: {
    default: ['무서워… 옆에 있어줘.', '불안해, 나 혼자 두지 마.', '괜찮은 거 맞지? 안아줘.'],
    alone: ['어디 가? 나 두고 가지 마…', '언제 와? 혼자 있기 싫어…'],
  },
  discomfort: {
    default: ['그만! 지금은 싫어.', '불편해, 잠깐만 놔줘.', '어딘가 불편해…'],
    touch: ['거기 만지지 마! 싫어.', '안는 거 지금은 별로야, 내려줘.'],
    food: ['내 밥이야! 건드리지 마!', '이건 내 거야, 가까이 오지 마!'],
  },
};

export function sentenceFor(categoryId, contextId, rand = Math.random) {
  const set = LINES[categoryId];
  const pool = set[contextId] ?? set.default;
  return pool[Math.floor(rand() * pool.length)];
}
