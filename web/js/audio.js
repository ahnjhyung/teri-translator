// 녹음, 파일 디코딩, WAV 저장
// 모든 소리는 16kHz 모노로 맞춘다 (나중에 학습할 음성 모델들이 쓰는 표준 형식).

export const SAMPLE_RATE = 16000;
export const MAX_SEC = 15;

// 녹음 파일이나 갤러리 영상에서 소리만 꺼내 16kHz 모노로 바꾼다. 앞 15초만 쓴다.
export async function decodeToMono16k(arrayBuffer) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, SAMPLE_RATE, SAMPLE_RATE);
  const buf = await ctx.decodeAudioData(arrayBuffer); // 문맥의 샘플레이트로 자동 변환됨
  const n = Math.min(buf.length, MAX_SEC * SAMPLE_RATE);
  const out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels;
  }
  return { samples: out, truncated: buf.length > n, originalSec: buf.length / SAMPLE_RATE };
}

export function micSupported() {
  return !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
}

// 마이크 녹음. 폰의 잡음 제거·자동 음량은 강아지 소리를 깎아 먹으므로 끈다.
export async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const rec = new MediaRecorder(stream);
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((resolve) => {
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      resolve(new Blob(chunks, { type: rec.mimeType }));
    };
  });
  rec.start();
  return {
    stop() {
      if (rec.state === 'recording') rec.stop();
      return done;
    },
  };
}

// 16bit PCM WAV
export function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (off, s) => [...s].forEach((ch, i) => v.setUint8(off + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // 모노
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}
