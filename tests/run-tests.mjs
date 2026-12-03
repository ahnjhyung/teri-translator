// 실행: node tests/run-tests.mjs
// 가짜 강아지 소리로 분석기·통역기·WAV·ZIP 이 의도대로 동작하는지 확인한다.
// 브라우저 확인용 샘플 WAV 도 tests/samples/ 에 만든다.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../web/js/analyzer.js';
import { interpret, sentenceFor, matches } from '../web/js/interpreter.js';
import { encodeWav } from '../web/js/audio.js';
import { makeZipParts } from '../web/js/zip.js';
import * as S from './synth.mjs';

let failed = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failed++;
}

const clips = {
  barkFast: S.barkTrain(5, 0.3),
  barkSlow: S.barkTrain(3, 1.2),
  whine: S.whine(),
  howl: S.howl(),
  growl: S.growl(),
};

// 1) 소리 종류
const expectType = { barkFast: 'bark', barkSlow: 'bark', whine: 'whine', howl: 'howl', growl: 'growl' };
const res = {};
for (const [k, v] of Object.entries(clips)) {
  res[k] = analyze(v, S.SR);
  const m = res[k].summary;
  check(`소리 종류 ${k}`, m?.dominant === expectType[k], `dominant=${m?.dominant} n=${m?.count}`);
}
check('짖음 개수 = 5', res.barkFast.summary.count === 5);
check('짖음 간격 ≈ 0.3초', Math.abs(res.barkFast.summary.meanIoi - 0.3) < 0.03, res.barkFast.summary.meanIoi.toFixed(3));
check('짖음 음높이 ≈ 750Hz', Math.abs(res.barkFast.summary.f0 - 750) < 30, res.barkFast.summary.f0.toFixed(0));
check('조용한 녹음 거부', analyze(S.silence(2, -70), S.SR).problem === 'too_quiet');
check('배경 소음만 있으면 소리 없음', analyze(S.silence(2, -50), S.SR).problem === 'no_sound');

// 2) 지식 DB 무결성
const kb = JSON.parse(readFileSync(new URL('../web/data/knowledge.json', import.meta.url), 'utf8'));
const cats = kb.categories.map((c) => c.id);
const sameKeys = (obj) => cats.every((c) => typeof obj[c] === 'number') && Object.keys(obj).length === cats.length;
check('DB: 상황별 사전 확률이 모든 마음을 가짐', kb.contexts.every((c) => sameKeys(c.prior)));
check('DB: 소리 종류별 가능도가 모든 마음을 가짐', Object.values(kb.soundTypes).every((t) => sameKeys(t.likelihood)));
check('DB: 단서 배율이 아는 마음만 씀', kb.cues.every((q) => Object.keys(q.effects).every((c) => cats.includes(c))));
let condOk = true;
try { for (const q of kb.cues) matches(q.when, res.barkFast.summary, 'food', { bark: 1, whine: 0, growl: 0, howl: 0 }); } catch { condOk = false; }
check('DB: 단서 조건이 모두 아는 조건', condOk);
const cited = [
  ...kb.contexts.flatMap((c) => c.sources),
  ...Object.values(kb.soundTypes).flatMap((t) => t.sources),
  ...kb.cues.flatMap((q) => q.sources),
  ...kb.references.flatMap((r) => r.sources),
];
const missing = cited.filter((id) => !kb.sources[id]);
check('DB: 인용한 출처가 모두 출처 목록에 있음', missing.length === 0, missing.join(','));
check('DB: 출처 링크가 모두 https', Object.values(kb.sources).every((s) => s.url.startsWith('https://')));
const levels = Object.keys(kb.meta.evidenceLevels);
check('DB: 근거 수준 표기가 정의된 값', [...Object.values(kb.soundTypes), ...kb.cues, ...kb.references].every((x) => levels.includes(x.evidence)));

// 3) 상황 + 소리 → 마음
const expectCat = [
  ['barkFast', 'arrive', 'greet'],
  ['barkFast', 'outside', 'alert'],
  ['barkSlow', 'food', 'demand'],
  ['whine', 'alone', 'anxious'],
  ['whine', 'food', 'demand'],
  ['howl', 'alone', 'anxious'],
  ['growl', 'play', 'play'],
  ['growl', 'touch', 'discomfort'],
  ['growl', 'food', 'discomfort'],
];
for (const [clip, ctx, want] of expectCat) {
  const r = interpret(res[clip].summary, ctx, kb);
  check(`통역 ${clip} + ${ctx} → ${want}`, r.top === want, `top=${r.top} ${(r.confidence * 100).toFixed(0)}%`);
}
const r0 = interpret(res.barkFast.summary, 'unknown', kb);
const sum = Object.values(r0.probs).reduce((s, x) => s + x, 0);
check('확률 합 = 1', Math.abs(sum - 1) < 1e-9);
check('근거마다 출처 표시', r0.reasons.every((x) => Array.isArray(x.sources)));
// 공개 모델이 '하울링'이라고 하면 앱 자체 분석(짖음)보다 우선
const rm = interpret(res.barkFast.summary, 'alone', kb, { bark: 0, whine: 0, growl: 0, howl: 1 });
check('공개 모델 소리 비율 우선 적용', rm.mainType === 'howl' && rm.top === 'anxious', `${rm.mainType} ${rm.top}`);
let sentences = true;
for (const c of cats) for (const x of kb.contexts) if (typeof sentenceFor(c, x.id) !== 'string') sentences = false;
check('모든 마음 × 상황에 문장 있음', sentences);

// 4) WAV + ZIP
const wav = encodeWav(clips.barkFast, S.SR);
check('WAV 크기', wav.length === 44 + clips.barkFast.length * 2);
const here = dirname(fileURLToPath(import.meta.url));
const sampleDir = join(here, 'samples');
mkdirSync(sampleDir, { recursive: true });
for (const [k, v] of Object.entries(clips)) writeFileSync(join(sampleDir, `${k}.wav`), encodeWav(v, S.SR));

const zipPath = join(tmpdir(), `teri-test-${Date.now()}.zip`);
const parts = makeZipParts([
  { name: 'labels.csv', data: new TextEncoder().encode('﻿id,label\n1,greet\n') },
  { name: 'audio/테리.wav', data: wav },
]);
writeFileSync(zipPath, Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength))));
try {
  const out = execFileSync('python', ['-I', '-c',
    'import sys,zipfile;sys.stdout.reconfigure(encoding="utf-8");z=zipfile.ZipFile(sys.argv[1]);print(z.testzip());print(",".join(z.namelist()))', zipPath], { encoding: 'utf8' });
  check('ZIP 무결성 (python zipfile)', out.startsWith('None') && out.includes('audio/테리.wav'), out.trim().replace('\n', ' | '));
} catch (e) {
  check('ZIP 무결성 (python zipfile)', false, e.message);
}

console.log(failed ? `\n${failed}개 실패` : '\n모두 통과');
process.exit(failed ? 1 : 0);
