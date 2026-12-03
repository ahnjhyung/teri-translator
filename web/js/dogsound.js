// 공개 모델 YAMNet으로 강아지 소리 종류 판별
// YAMNet: 구글이 AudioSet(유튜브 약 200만 클립, 사람 라벨)으로 학습해 공개한 소리 분류 모델 (Apache-2.0).
// MediaPipe(Apache-2.0)로 폰 브라우저 안에서 돌린다. 소리는 밖으로 나가지 않는다.
// 처음 한 번 약 10MB(실행기 6.4MB + 모델 4.1MB)를 받고, 이후엔 브라우저에 캐시된다.

const MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@1.2.3';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite';

// YAMNet 분류 이름 → 앱의 소리 종류
const TYPE_OF = { Bark: 'bark', Yip: 'bark', 'Bow-wow': 'bark', Growling: 'growl', 'Whimper (dog)': 'whine', Howl: 'howl' };
const DOG_CLASSES = new Set(['Dog', ...Object.keys(TYPE_OF)]);

// 강아지 소리 점수가 이보다 낮으면 '강아지 소리가 아닐 수 있음'으로 보고 앱 자체 분석을 쓴다.
// YAMNet 점수는 확률로 보정돼 있지 않아서, 실제 녹음으로 맞춘 대략값이다.
export const DOG_MIN = 0.2;

let loading = null;

export function loadDogModel() {
  if (!loading) {
    loading = (async () => {
      const { AudioClassifier, FilesetResolver } = await import(`${MP_BASE}/audio_bundle.mjs`);
      const fileset = await FilesetResolver.forAudioTasks(`${MP_BASE}/wasm`);
      return AudioClassifier.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL },
        maxResults: -1,
        scoreThreshold: 0,
      });
    })();
    loading.catch(() => (loading = null)); // 실패하면 다음 녹음 때 다시 시도
  }
  return loading;
}

// samples: 16kHz 모노. 반환: { dogScore, mix(합 1) | null, raw, top }
export async function classifyDog(samples, sampleRate) {
  const model = await loadDogModel();
  const results = model.classify(samples, sampleRate); // 약 1초 조각마다 521개 분류 점수
  const raw = { bark: 0, whine: 0, growl: 0, howl: 0 };
  const best = {};
  let dogScore = 0;
  for (const r of results) {
    for (const c of r.classifications[0]?.categories ?? []) {
      const name = c.categoryName;
      best[name] = Math.max(best[name] ?? 0, c.score);
      if (DOG_CLASSES.has(name)) dogScore = Math.max(dogScore, c.score);
      const t = TYPE_OF[name];
      if (t) raw[t] = Math.max(raw[t], c.score);
    }
  }
  const total = Object.values(raw).reduce((s, v) => s + v, 0);
  const mix = total > 0 ? Object.fromEntries(Object.entries(raw).map(([t, v]) => [t, v / total])) : null;
  const top = Object.entries(best)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, score]) => ({ name, score }));
  return { dogScore, mix, raw, top };
}
