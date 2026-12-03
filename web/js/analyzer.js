// 테리 소리 분석기
// 16kHz 모노 PCM에서 소리 구간을 찾고, 구간마다 길이·음높이·맑음·밝기를 잰 뒤
// 짖음 / 낑낑 / 으르렁 / 하울링 으로 나눈다.
// 브라우저와 Node(테스트) 양쪽에서 쓰는 순수 함수만 둔다.

// 기준값은 소형견(말티푸)을 가정한 추정치다. 테리 기록이 쌓이면 다시 맞춘다.
export const CONFIG = {
  blockSize: 256,        // 에너지 계산 단위 (16kHz에서 16ms)
  pitchFrame: 1024,      // 음높이 계산 창 (16kHz에서 64ms)
  minF0: 80,             // Hz
  maxF0: 2000,           // Hz
  yinThreshold: 0.2,
  floorMarginDb: 12,     // 배경 소음보다 이만큼 커야 '소리'로 본다
  minPeakDb: -55,        // 가장 큰 소리가 이보다 작으면 너무 조용한 녹음
  mergeGapSec: 0.06,     // 이보다 짧은 끊김은 한 소리로 합친다
  minEventSec: 0.04,     // 이보다 짧은 소리는 버린다
  tonalHarmonicity: 0.6, // 이 이상이면 음정이 또렷한 '맑은' 소리
  whineMinSec: 0.3,
  howlMinSec: 0.8,
  howlMaxF0: 800,
  growlMinSec: 0.5,
  growlMaxF0: 350,
};

export const SOUND_TYPES = { bark: '짖음', whine: '낑낑', growl: '으르렁', howl: '하울링' };

export function analyze(samples, sampleRate) {
  const C = CONFIG;
  const hop = C.blockSize;
  const nBlocks = Math.floor(samples.length / hop);
  const duration = samples.length / sampleRate;
  const empty = { duration, events: [], summary: null };
  if (nBlocks < 4) return { ...empty, problem: 'too_short' };

  const blockDb = new Float32Array(nBlocks);
  for (let i = 0; i < nBlocks; i++) {
    let s = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) s += samples[j] * samples[j];
    blockDb[i] = 10 * Math.log10(s / hop + 1e-12);
  }
  const sorted = Array.from(blockDb).sort((a, b) => a - b);
  // 녹음 중 가장 조용한 5% 를 배경 소음으로 본다 (앞뒤로 조용한 순간이 있어야 함)
  const floor = sorted[Math.floor(nBlocks * 0.05)];
  const peak = sorted[nBlocks - 1];
  if (peak < C.minPeakDb) return { ...empty, problem: 'too_quiet' };
  const threshold = floor + C.floorMarginDb;

  // 1) 소리가 나는 구간 찾기
  const segs = [];
  let start = -1;
  for (let i = 0; i <= nBlocks; i++) {
    const on = i < nBlocks && blockDb[i] >= threshold;
    if (on && start < 0) start = i;
    if (!on && start >= 0) { segs.push([start, i - 1]); start = -1; }
  }
  // 2) 짧은 끊김은 한 소리로 합치고, 너무 짧은 소리는 버리기
  const gapBlocks = Math.round((C.mergeGapSec * sampleRate) / hop);
  const merged = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && s[0] - last[1] - 1 <= gapBlocks) last[1] = s[1];
    else merged.push([s[0], s[1]]);
  }
  const minBlocks = Math.ceil((C.minEventSec * sampleRate) / hop);
  const events = merged
    .filter(([a, b]) => b - a + 1 >= minBlocks)
    .map(([a, b]) => describeEvent(samples, sampleRate, a, b, blockDb));
  if (!events.length) return { ...empty, problem: 'no_sound' };
  return { duration, events, summary: summarize(events) };
}

function describeEvent(samples, sr, a, b, blockDb) {
  const C = CONFIG;
  const hop = C.blockSize;
  const f0s = [];
  const harms = [];
  const cents = [];
  let peakDb = -Infinity;
  for (let i = a; i <= b; i++) {
    peakDb = Math.max(peakDb, blockDb[i]);
    const frame = frameAt(samples, Math.round((i + 0.5) * hop), C.pitchFrame);
    const p = yin(frame, sr);
    harms.push(p.harmonicity);
    if (p.voiced) f0s.push(p.f0);
    cents.push(spectralCentroid(frame, sr));
  }
  const n = b - a + 1;
  const e = {
    start: (a * hop) / sr,
    duration: (n * hop) / sr,
    peakDb,
    // 절반 가까이 음정이 잡혀야 음높이를 믿는다
    f0: f0s.length >= Math.max(1, n * 0.3) ? median(f0s) : null,
    harmonicity: median(harms),
    centroid: mean(cents),
  };
  e.type = soundType(e);
  return e;
}

export function soundType(e) {
  const C = CONFIG;
  const tonal = e.f0 !== null && e.harmonicity >= C.tonalHarmonicity;
  const low = e.f0 !== null && e.f0 < C.growlMaxF0;
  // 길면서 낮거나 거친 소리 = 으르렁
  if (e.duration >= C.growlMinSec && (low || !tonal)) return 'growl';
  if (tonal && e.duration >= C.howlMinSec && e.f0 <= C.howlMaxF0) return 'howl';
  if (tonal && e.duration >= C.whineMinSec) return 'whine';
  return 'bark';
}

function summarize(events) {
  const counts = {};
  const seconds = {};
  for (const t of Object.keys(SOUND_TYPES)) { counts[t] = 0; seconds[t] = 0; }
  for (const e of events) { counts[e.type]++; seconds[e.type] += e.duration; }
  // 가장 오래 낸 소리 종류를 대표로 삼는다
  const dominant = Object.keys(seconds).reduce((x, y) => (seconds[y] > seconds[x] ? y : x));
  const onsets = events.map((e) => e.start);
  const iois = onsets.slice(1).map((t, i) => t - onsets[i]);
  const voiced = events.filter((e) => e.f0 !== null);
  const activeSec = events.reduce((s, e) => s + e.duration, 0);
  const weighted = (key) => events.reduce((s, e) => s + e[key] * e.duration, 0) / activeSec;
  return {
    count: events.length,
    activeSec,
    counts,
    seconds,
    dominant,
    meanIoi: iois.length ? mean(iois) : null, // 소리 시작 사이 평균 간격(초)
    meanEventSec: activeSec / events.length,
    f0: voiced.length ? median(voiced.map((e) => e.f0)) : null,
    harmonicity: weighted('harmonicity'),
    centroid: weighted('centroid'),
  };
}

function frameAt(samples, center, size) {
  const out = new Float32Array(size);
  const from = center - size / 2;
  for (let i = 0; i < size; i++) {
    const j = from + i;
    if (j >= 0 && j < samples.length) out[i] = samples[j];
  }
  return out;
}

// YIN 음높이 추정 (de Cheveigné & Kawahara, 2002)
// harmonicity: 1에 가까울수록 음정이 또렷한 소리, 0에 가까울수록 잡음
export function yin(frame, sr) {
  const C = CONFIG;
  const maxLag = Math.floor(sr / C.minF0);
  const minLag = Math.max(2, Math.floor(sr / C.maxF0));
  const W = frame.length - maxLag;
  const cmnd = new Float32Array(maxLag + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    let d = 0;
    for (let j = 0; j < W; j++) {
      const diff = frame[j] - frame[j + tau];
      d += diff * diff;
    }
    running += d;
    cmnd[tau] = running > 0 ? (d * tau) / running : 1;
  }
  let best = -1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmnd[tau] < C.yinThreshold) {
      while (tau + 1 <= maxLag && cmnd[tau + 1] < cmnd[tau]) tau++;
      best = tau;
      break;
    }
  }
  let voiced = true;
  if (best < 0) {
    voiced = false;
    best = minLag;
    for (let tau = minLag; tau <= maxLag; tau++) if (cmnd[tau] < cmnd[best]) best = tau;
  }
  let shift = 0;
  if (best > 1 && best < maxLag) {
    const x0 = cmnd[best - 1], x1 = cmnd[best], x2 = cmnd[best + 1];
    const denom = x0 + x2 - 2 * x1;
    if (denom !== 0) shift = (0.5 * (x0 - x2)) / denom;
  }
  return { f0: sr / (best + shift), harmonicity: Math.max(0, Math.min(1, 1 - cmnd[best])), voiced };
}

// 스펙트럼 무게중심(Hz): 낮으면 묵직한 소리, 높으면 날카로운 소리
export function spectralCentroid(frame, sr) {
  const N = frame.length;
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i < N; i++) re[i] = frame[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  fft(re, im);
  let num = 0;
  let den = 0;
  for (let k = 1; k < N / 2; k++) {
    const mag = Math.hypot(re[k], im[k]);
    num += (mag * k * sr) / N;
    den += mag;
  }
  return den > 0 ? num / den : 0;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

function mean(xs) {
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
