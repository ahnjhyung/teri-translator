// 기록 저장소: 이 폰 브라우저의 IndexedDB.
// 여러 사람이 공유하려면 내보낸 ZIP을 보내거나, 나중에 클라우드 저장소를 붙인다.

import { makeZipParts } from './zip.js';

const DB_NAME = 'teri-translator';
const STORE = 'records';

const dbPromise = new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function run(mode, fn) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error); // 저장 공간 부족 등
  });
}

export const saveRecord = (rec) => run('readwrite', (s) => s.put(rec));
export const deleteRecord = (id) => run('readwrite', (s) => s.delete(id));
export const countRecords = () => run('readonly', (s) => s.count());
export const allRecords = () =>
  run('readonly', (s) => s.getAll()).then((list) => list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));

const CSV_COLUMNS = [
  'id', 'created_at', 'context', 'label', 'guess', 'confidence', 'dominant_sound',
  'sound_count', 'active_sec', 'mean_ioi_sec', 'f0_hz', 'harmonicity', 'centroid_hz',
  'model_dog_score', 'model_bark', 'model_whine', 'model_growl', 'model_howl', 'source', 'audio_file', 'note',
];

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 학습용 묶음: labels.csv(요약) + records.json(전체 특징) + audio/*.wav
export async function buildExportZip() {
  const list = await allRecords();
  const enc = new TextEncoder();
  const files = [];
  const rows = [CSV_COLUMNS.join(',')];
  const meta = [];
  for (const r of list) {
    const audioFile = `audio/${r.id}.wav`;
    const s = r.summary;
    const m = r.dogModel; // 공개 모델 원점수 (없으면 빈칸)
    rows.push([
      r.id, r.createdAt, r.context, r.label, r.guess, r.confidence, s.dominant,
      s.count, s.activeSec, s.meanIoi, s.f0, s.harmonicity, s.centroid,
      m?.dogScore, m?.raw.bark, m?.raw.whine, m?.raw.growl, m?.raw.howl, r.source, audioFile, r.note,
    ].map(csvCell).join(','));
    const { audio, ...rest } = r;
    meta.push({ ...rest, audioFile });
    files.push({ name: audioFile, data: new Uint8Array(await audio.arrayBuffer()) });
  }
  files.unshift(
    { name: 'labels.csv', data: enc.encode('﻿' + rows.join('\n') + '\n') },
    { name: 'records.json', data: enc.encode(JSON.stringify(meta, null, 2)) },
  );
  return new Blob(makeZipParts(files), { type: 'application/zip' });
}
