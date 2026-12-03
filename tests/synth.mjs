// 테스트용 가짜 강아지 소리 (16kHz). 실제 테리 소리를 대신하지 못한다:
// 분석 코드가 의도대로 계산하는지만 확인하는 용도.
export const SR = 16000;

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

export function silence(sec, noiseDb = -50, seed = 1) {
  const r = rng(seed);
  const amp = Math.pow(10, noiseDb / 20) * Math.sqrt(3);
  return Float32Array.from({ length: Math.round(sec * SR) }, () => r() * amp);
}

function mixInto(base, sig, atSec) {
  const off = Math.round(atSec * SR);
  for (let i = 0; i < sig.length && off + i < base.length; i++) base[off + i] += sig[i];
  return base;
}

// 짖음: 짧고, 배음 + 잡음, 빠르게 올라가 빠르게 사라짐
export function bark(f0 = 750, dur = 0.12, seed = 2) {
  const r = rng(seed);
  const n = Math.round(dur * SR);
  return Float32Array.from({ length: n }, (_, i) => {
    const t = i / SR;
    const env = Math.min(1, t / 0.005) * Math.exp(-t / 0.04);
    const tone = Math.sin(2 * Math.PI * f0 * t) + 0.5 * Math.sin(2 * Math.PI * 2 * f0 * t) + 0.25 * Math.sin(2 * Math.PI * 3 * f0 * t);
    return 0.3 * env * (tone + 0.15 * r());
  });
}

export function barkTrain(n, intervalSec, f0 = 750, seed = 3) {
  const total = 0.3 + n * intervalSec + 0.3;
  const base = silence(total, -50, seed);
  for (let k = 0; k < n; k++) mixInto(base, bark(f0, 0.12, seed + k), 0.3 + k * intervalSec);
  return base;
}

// 낑낑: 높고 맑은 소리가 길게, 음이 살짝 올라감
export function whine(dur = 1.0, f0a = 1000, f0b = 1200) {
  const base = silence(dur + 0.6, -50, 4);
  const n = Math.round(dur * SR);
  let phase = 0;
  const sig = Float32Array.from({ length: n }, (_, i) => {
    const t = i / SR;
    const f = f0a + ((f0b - f0a) * t) / dur;
    phase += (2 * Math.PI * f) / SR;
    const env = Math.min(1, t / 0.05, (dur - t) / 0.05);
    return 0.2 * env * (Math.sin(phase) + 0.3 * Math.sin(2 * phase));
  });
  return mixInto(base, sig, 0.3);
}

// 하울링: 중간 높이 맑은 소리가 길게, 떨림(비브라토)
export function howl(dur = 1.5, f0 = 600) {
  const base = silence(dur + 0.6, -50, 5);
  const n = Math.round(dur * SR);
  let phase = 0;
  const sig = Float32Array.from({ length: n }, (_, i) => {
    const t = i / SR;
    const f = f0 * (1 + 0.03 * Math.sin(2 * Math.PI * 5 * t));
    phase += (2 * Math.PI * f) / SR;
    const env = Math.min(1, t / 0.1, (dur - t) / 0.1);
    return 0.25 * env * (Math.sin(phase) + 0.4 * Math.sin(2 * phase) + 0.2 * Math.sin(3 * phase));
  });
  return mixInto(base, sig, 0.3);
}

// 으르렁: 낮은 음 + 저음 잡음, 길게, 덜덜 떨림
export function growl(dur = 1.5, f0 = 180) {
  const r = rng(6);
  const base = silence(dur + 0.6, -50, 7);
  const n = Math.round(dur * SR);
  let lp = 0;
  const sig = Float32Array.from({ length: n }, (_, i) => {
    const t = i / SR;
    lp += 0.25 * (r() - lp); // 저음만 남긴 잡음
    const saw = 2 * ((f0 * t) % 1) - 1;
    const flutter = 0.6 + 0.4 * Math.sin(2 * Math.PI * 25 * t);
    const env = Math.min(1, t / 0.05, (dur - t) / 0.05);
    return 0.3 * env * flutter * (0.6 * saw + 1.2 * lp);
  });
  return mixInto(base, sig, 0.3);
}
