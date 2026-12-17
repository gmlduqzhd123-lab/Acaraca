import { read, write } from './storage.js';
import { getMediaBlobUrl, deleteMediaFile } from './mediaStorage.js';

// 직접 등록한 자료 목록을 읽을 때 깨진 항목(null, 객체가 아닌 값, id 없음)은 건너뛴다.
// 잘못된 백업을 가져와 저장된 경우에도 화면이 멈추지 않고 정상 항목만 보이게 한다.
function readEntries(key) {
  const list = read(key, []);
  return Array.isArray(list) ? list.filter((x) => x && typeof x === 'object' && !Array.isArray(x) && typeof x.id === 'string' && x.id) : [];
}
function readPlainObject(key) {
  const obj = read(key, {});
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

let cachedPerformances = null;
let cachedRehearsals = null;

export async function loadPerformances() {
  if (cachedPerformances) return cachedPerformances;
  try {
    const res = await fetch('./data/performances.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('공연 데이터를 불러올 수 없습니다.');
    const json = await res.json();
    cachedPerformances = Array.isArray(json.performances) ? json.performances : [];
  } catch (error) {
    console.warn('loadPerformances error:', error);
    cachedPerformances = [];
  }
  return cachedPerformances;
}

export async function loadRehearsals(forceReload = false) {
  if (cachedRehearsals && !forceReload) return cachedRehearsals;
  let serverRehearsals = [];
  try {
    const res = await fetch('./data/rehearsals.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('연습 일지 데이터를 불러올 수 없습니다.');
    const json = await res.json();
    serverRehearsals = Array.isArray(json.rehearsals) ? json.rehearsals : [];
  } catch (error) {
    console.warn('loadRehearsals error:', error);
    serverRehearsals = [];
  }

  // Load custom rehearsals and attached media overrides from local storage
  const customRehearsals = readEntries('custom_rehearsals');
  const mediaOverrides = readPlainObject('rehearsal_media_overrides');

  const allRehearsals = [...(Array.isArray(customRehearsals) ? customRehearsals : []), ...serverRehearsals];

  // Resolve any local blob URLs for attached audio/video
  for (const reh of allRehearsals) {
    const override = mediaOverrides[reh.id];
    if (override) {
      if (override.mediaId) {
        const blobUrl = await getMediaBlobUrl(override.mediaId);
        if (blobUrl) {
          if (override.isVideo) {
            reh.video = {
              type: 'local-video',
              url: blobUrl,
              label: override.fileName || '업로드된 연습 영상'
            };
          } else {
            reh.audio = {
              url: blobUrl,
              label: override.fileName || '업로드된 연습 녹음본',
              duration: override.duration || 0,
              isLocal: true
            };
          }
        }
      } else if (override.mediaUrl) {
        if (override.isVideo) {
          reh.video = {
            type: (override.mediaUrl.includes('youtube.com') || override.mediaUrl.includes('youtu.be')) ? 'video' : 'local-video',
            url: override.mediaUrl,
            label: override.fileName || '온라인 영상'
          };
        } else {
          reh.audio = {
            url: override.mediaUrl,
            label: override.fileName || '온라인 녹음본',
            duration: override.duration || 0
          };
        }
      }
    }
  }

  initFeedbacksFromData(allRehearsals);
  cachedRehearsals = allRehearsals;
  return cachedRehearsals;
}

/**
 * Initialize public feedback list in storage with seed version check,
 * and non-destructively merge any newly added seed initialFeedbacks.
 */
export function initFeedbacksFromData(rehearsals) {
  const version = read('feedbacks_seed_v', 0);
  const seedItems = [];
  for (const reh of Array.isArray(rehearsals) ? rehearsals : []) {
    if (Array.isArray(reh.initialFeedbacks)) {
      for (const fb of reh.initialFeedbacks) {
        seedItems.push({
          ...fb,
          rehearsalId: reh.id,
          songId: reh.songId,
        });
      }
    }
  }

  if (version < 2) {
    write('team_feedbacks', seedItems);
    write('feedbacks_seed_v', 2);
    return;
  }

  const existing = readEntries('team_feedbacks');
  const currentList = Array.isArray(existing) ? existing : [];
  const existingIds = new Set(currentList.map((fb) => fb && fb.id).filter(Boolean));
  const missingSeeds = seedItems.filter((fb) => fb.id && !existingIds.has(fb.id));
  if (missingSeeds.length > 0) {
    write('team_feedbacks', [...currentList, ...missingSeeds]);
  }
}

export function getAllFeedbacks(rehearsalId = null) {
  const all = readEntries('team_feedbacks');
  if (!Array.isArray(all)) return [];
  if (rehearsalId) {
    return all.filter((fb) => fb.rehearsalId === rehearsalId);
  }
  return all;
}

export function addFeedback({ rehearsalId, songId, author, part, time, content }) {
  if (!content || !content.trim()) return null;
  const all = getAllFeedbacks();
  const newFeedback = {
    id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    rehearsalId,
    songId: songId || '',
    author: (author && author.trim()) || '익명의 단원',
    part: part || 'all',
    time: typeof time === 'number' && Number.isFinite(time) ? Math.max(0, time) : 0,
    content: content.trim(),
    createdAt: new Date().toISOString(),
    likes: 0,
  };
  const updated = [newFeedback, ...all];
  write('team_feedbacks', updated);
  return newFeedback;
}

export function toggleFeedbackLike(feedbackId) {
  const all = getAllFeedbacks();
  const likedKeys = new Set(read('liked_feedbacks', []));
  const isLiked = likedKeys.has(feedbackId);

  const updated = all.map((fb) => {
    if (fb.id === feedbackId) {
      const likes = Math.max(0, (fb.likes || 0) + (isLiked ? -1 : 1));
      return { ...fb, likes };
    }
    return fb;
  });

  if (isLiked) {
    likedKeys.delete(feedbackId);
  } else {
    likedKeys.add(feedbackId);
  }
  write('liked_feedbacks', [...likedKeys]);
  write('team_feedbacks', updated);
  return !isLiked;
}

export function getPerformancesForSong(performances, songId) {
  if (!Array.isArray(performances) || !songId) return [];
  const baseId = String(songId).replace(/-[0-9]+$/, '');
  return performances.filter((perf) =>
    Array.isArray(perf.setlist) && perf.setlist.some((item) => {
      const itemSongId = typeof item === 'string' ? item : item?.songId;
      if (!itemSongId) return false;
      const itemBase = String(itemSongId).replace(/-[0-9]+$/, '');
      return itemSongId === songId || itemBase === baseId;
    })
  );
}

export function getRehearsalsForSong(rehearsals, songId) {
  if (!Array.isArray(rehearsals) || !songId) return [];
  const baseId = String(songId).replace(/-[0-9]+$/, '');
  return rehearsals
    .filter((reh) => {
      if (!reh?.songId) return false;
      const itemBase = String(reh.songId).replace(/-[0-9]+$/, '');
      return reh.songId === songId || itemBase === baseId;
    })
    .sort((a, b) => (a.songId === songId ? 0 : 1) - (b.songId === songId ? 0 : 1));
}

export function addCustomRehearsal(newReh) {
  const customList = readEntries('custom_rehearsals');
  const updated = [newReh, ...customList];
  write('custom_rehearsals', updated);
  cachedRehearsals = null;
  return newReh;
}

export function attachMediaToRehearsal(rehearsalId, mediaInfo) {
  const overrides = readPlainObject('rehearsal_media_overrides');
  overrides[rehearsalId] = mediaInfo;
  write('rehearsal_media_overrides', overrides);
  cachedRehearsals = null;
}

export async function deleteCustomRehearsal(rehearsalId) {
  const customList = readEntries('custom_rehearsals');
  const updated = customList.filter(r => r.id !== rehearsalId);
  write('custom_rehearsals', updated);

  const overrides = readPlainObject('rehearsal_media_overrides');
  const override = overrides[rehearsalId];
  if (override?.mediaId) {
    await deleteMediaFile(override.mediaId);
    delete overrides[rehearsalId];
    write('rehearsal_media_overrides', overrides);
  }
  cachedRehearsals = null;
}

let cachedScores = null;
let cachedMemories = null;

async function fetchServerScores() {
  const res = await fetch('./data/scores.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error('악보 데이터를 불러올 수 없습니다.');
  const json = await res.json();
  return Array.isArray(json.scores) ? json.scores : [];
}

async function readCachedServerScores() {
  try {
    if (typeof caches === 'undefined') return null;
    const hit = await caches.match('./data/scores.json', { ignoreSearch: true });
    if (!hit) return null;
    const json = await hit.json();
    return Array.isArray(json.scores) ? json.scores : null;
  } catch {
    return null;
  }
}

async function combineScores(serverScores) {
  const customScores = readEntries('custom_scores');
  const allScores = [...(Array.isArray(customScores) ? customScores : []), ...serverScores];

  // Resolve blob URLs for scores stored in IndexedDB
  for (const sc of allScores) {
    if (sc.mediaId) {
      const blobUrl = await getMediaBlobUrl(sc.mediaId);
      if (blobUrl) {
        sc.blobUrl = blobUrl;
      }
    }
  }
  return allScores;
}

// 저장해 둔 악보 목록을 먼저 보여주고, 새 목록은 뒤에서 받아 바뀐 경우에만 알린다.
export async function loadScores(forceReload = false) {
  if (cachedScores && !forceReload) return cachedScores;

  if (!forceReload) {
    const saved = await readCachedServerScores();
    if (saved) {
      cachedScores = await combineScores(saved);
      const savedKey = JSON.stringify(saved);
      fetchServerScores().then(async (fresh) => {
        if (JSON.stringify(fresh) === savedKey) return;
        cachedScores = await combineScores(fresh);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('acaroom:scores-updated', { detail: cachedScores }));
        }
      }).catch((error) => console.warn('loadScores refresh error:', error));
      return cachedScores;
    }
  }

  let serverScores = [];
  try {
    serverScores = await fetchServerScores();
  } catch (error) {
    console.warn('loadScores error:', error);
    serverScores = [];
  }
  cachedScores = await combineScores(serverScores);
  return cachedScores;
}

export function addCustomScore(newScore) {
  const customList = readEntries('custom_scores');
  const updated = [newScore, ...customList];
  write('custom_scores', updated);
  cachedScores = null;
  return newScore;
}

export async function deleteCustomScore(scoreId) {
  const customList = readEntries('custom_scores');
  const target = customList.find(s => s.id === scoreId);
  const updated = customList.filter(s => s.id !== scoreId);
  write('custom_scores', updated);
  if (target?.mediaId) {
    await deleteMediaFile(target.mediaId);
  }
  cachedScores = null;
}

export function getScoresForSong(scores, songId) {
  if (!Array.isArray(scores) || !songId) return [];
  const baseId = String(songId).replace(/-[0-9]+$/, '');
  return scores
    .filter((s) => {
      if (!s?.songId) return false;
      const itemBase = String(s.songId).replace(/-[0-9]+$/, '');
      return s.songId === songId || itemBase === baseId;
    })
    .sort((a, b) => (a.songId === songId ? 0 : 1) - (b.songId === songId ? 0 : 1));
}

export async function loadMemories(forceReload = false) {
  if (cachedMemories && !forceReload) return cachedMemories;
  let serverMemories = [];
  try {
    const res = await fetch('./data/memories.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('기록 데이터를 불러올 수 없습니다.');
    const json = await res.json();
    serverMemories = Array.isArray(json.memories) ? json.memories : [];
  } catch (error) {
    console.warn('loadMemories error:', error);
    serverMemories = [];
  }

  const customMemories = readEntries('custom_memories');
  const allMemories = [...(Array.isArray(customMemories) ? customMemories : []), ...serverMemories];

  // Resolve blob URLs for memories stored in IndexedDB
  for (const m of allMemories) {
    if (m.mediaId) {
      const blobUrl = await getMediaBlobUrl(m.mediaId);
      if (blobUrl) {
        m.mediaUrl = blobUrl;
        if (m.type === 'photo' || !m.thumbnail) {
          m.thumbnail = blobUrl;
        }
      }
    }
  }

  // Sync likes with liked_memories
  const customLikeCounts = read('memory_like_counts', {});
  for (const m of allMemories) {
    if (typeof customLikeCounts[m.id] === 'number') {
      m.likes = customLikeCounts[m.id];
    }
  }

  cachedMemories = allMemories;
  return cachedMemories;
}

export function addCustomMemory(newMemory) {
  const customList = readEntries('custom_memories');
  const updated = [newMemory, ...customList];
  write('custom_memories', updated);
  cachedMemories = null;
  return newMemory;
}

export async function deleteCustomMemory(memoryId) {
  const customList = readEntries('custom_memories');
  const target = customList.find(m => m.id === memoryId);
  const updated = customList.filter(m => m.id !== memoryId);
  write('custom_memories', updated);
  if (target?.mediaId) {
    await deleteMediaFile(target.mediaId);
  }
  cachedMemories = null;
}

export function toggleMemoryLike(memoryId) {
  const likedKeys = new Set(read('liked_memories', []));
  const customLikeCounts = read('memory_like_counts', {});
  const isLiked = likedKeys.has(memoryId);

  let currentLikes = 0;
  if (cachedMemories) {
    const mem = cachedMemories.find(m => m.id === memoryId);
    if (mem) {
      currentLikes = mem.likes || 0;
    }
  }
  if (typeof customLikeCounts[memoryId] === 'number') {
    currentLikes = customLikeCounts[memoryId];
  }

  const nextLikes = Math.max(0, currentLikes + (isLiked ? -1 : 1));
  customLikeCounts[memoryId] = nextLikes;
  write('memory_like_counts', customLikeCounts);

  if (isLiked) {
    likedKeys.delete(memoryId);
  } else {
    likedKeys.add(memoryId);
  }
  write('liked_memories', [...likedKeys]);

  if (cachedMemories) {
    const mem = cachedMemories.find(m => m.id === memoryId);
    if (mem) mem.likes = nextLikes;
  }

  return { isLiked: !isLiked, count: nextLikes };
}

let cachedEducation = null;

export async function loadEducation(forceReload = false) {
  if (cachedEducation && !forceReload) return cachedEducation;
  let serverResources = [];
  try {
    const res = await fetch('./data/education.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('교육 자료 데이터를 불러올 수 없습니다.');
    const json = await res.json();
    serverResources = Array.isArray(json.resources) ? json.resources : [];
  } catch (error) {
    console.warn('loadEducation error:', error);
    serverResources = [];
  }

  const customEdu = readEntries('custom_education');
  const allEdu = [...(Array.isArray(customEdu) ? customEdu : []), ...serverResources];

  // Resolve blob URLs for materials stored in IndexedDB
  for (const item of allEdu) {
    if (item.mediaId) {
      const blobUrl = await getMediaBlobUrl(item.mediaId);
      if (blobUrl) {
        item.blobUrl = blobUrl;
      }
    }
  }

  cachedEducation = allEdu;
  return cachedEducation;
}

export function addCustomEducation(newEdu) {
  const customList = readEntries('custom_education');
  const updated = [newEdu, ...customList];
  write('custom_education', updated);
  cachedEducation = null;
  return newEdu;
}

export async function deleteCustomEducation(eduId) {
  const customList = readEntries('custom_education');
  const target = customList.find(e => e.id === eduId);
  const updated = customList.filter(e => e.id !== eduId);
  write('custom_education', updated);
  if (target?.mediaId) {
    await deleteMediaFile(target.mediaId);
  }
  cachedEducation = null;
}

let cachedPracticeVideos = null;

export async function loadPracticeVideos(forceReload = false) {
  if (cachedPracticeVideos && !forceReload) return cachedPracticeVideos;
  let serverVideos = [];
  try {
    const res = await fetch('./data/practice_videos.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('연습 영상 데이터를 불러올 수 없습니다.');
    const json = await res.json();
    serverVideos = Array.isArray(json.videos) ? json.videos : [];
  } catch (error) {
    console.warn('loadPracticeVideos error:', error);
    serverVideos = [];
  }

  const customVideos = readEntries('custom_practice_videos');
  const allVideos = [...(Array.isArray(customVideos) ? customVideos : []), ...serverVideos];

  // Resolve blob URLs for video files stored in IndexedDB
  for (const item of allVideos) {
    if (item.mediaId) {
      const blobUrl = await getMediaBlobUrl(item.mediaId);
      if (blobUrl) {
        item.blobUrl = blobUrl;
      }
    }
  }

  cachedPracticeVideos = allVideos;
  return cachedPracticeVideos;
}

export function addCustomPracticeVideo(newVideo) {
  const customList = readEntries('custom_practice_videos');
  const updated = [newVideo, ...customList];
  write('custom_practice_videos', updated);
  cachedPracticeVideos = null;
  return newVideo;
}

export async function deleteCustomPracticeVideo(videoId) {
  const customList = readEntries('custom_practice_videos');
  const target = customList.find(v => v.id === videoId);
  const updated = customList.filter(v => v.id !== videoId);
  write('custom_practice_videos', updated);
  if (target?.mediaId) {
    await deleteMediaFile(target.mediaId);
  }
  cachedPracticeVideos = null;
}

let cachedAppreciation = null;

export async function loadAppreciation(forceReload = false) {
  if (cachedAppreciation && !forceReload) return cachedAppreciation;
  let serverVideos = [];
  try {
    const res = await fetch('./data/appreciation.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('아카펠라 감상 데이터를 불러올 수 없습니다.');
    const json = await res.json();
    serverVideos = Array.isArray(json.videos) ? json.videos : [];
  } catch (error) {
    console.warn('loadAppreciation error:', error);
    serverVideos = [];
  }

  const customVideos = readEntries('custom_appreciation');
  const allVideos = [...(Array.isArray(customVideos) ? customVideos : []), ...serverVideos];

  cachedAppreciation = allVideos;
  return cachedAppreciation;
}

export function addCustomAppreciation(newVideo) {
  const customList = readEntries('custom_appreciation');
  const updated = [newVideo, ...customList];
  write('custom_appreciation', updated);
  cachedAppreciation = null;
  return newVideo;
}

export function deleteCustomAppreciation(videoId) {
  const customList = readEntries('custom_appreciation');
  const updated = customList.filter(v => v.id !== videoId);
  write('custom_appreciation', updated);
  cachedAppreciation = null;
}

export function getAppreciationForSong(videos, songId) {
  if (!Array.isArray(videos) || !songId) return [];
  const baseId = String(songId).replace(/-[0-9]+$/, '');
  return videos
    .filter((v) => {
      if (!v?.songId) return false;
      const itemBase = String(v.songId).replace(/-[0-9]+$/, '');
      return v.songId === songId || itemBase === baseId;
    })
    .sort((a, b) => (a.songId === songId ? 0 : 1) - (b.songId === songId ? 0 : 1));
}

/**
 * 선택한 악보·자료 URL 목록을 브라우저 Cache Storage에 미리 내려받아 오프라인(지하 연습실·무전파 공연장)에서도 즉시 열람되도록 보장
 */
// '오프라인 저장'한 악보·PDF 전용 캐시. 앱 캐시(acaroom-cache-v*)는 업데이트 때마다 통째로 지워지므로
// 이름이 그 규칙에 걸리지 않는 별도 캐시에 둔다. 서비스워커는 오프라인일 때 모든 캐시에서 찾아 준다.
export const OFFLINE_FILES_CACHE = 'acaroom-offline-files';

const safeEncodePath = (u) => {
  try { return encodeURI(decodeURI(u)); } catch { return encodeURI(u); }
};

export async function prefetchOfflineUrls(urls = [], onProgress = null) {
  const uniqueUrls = [...new Set(
    (Array.isArray(urls) ? urls : [])
      .filter((u) => typeof u === 'string' && u.trim() && !u.startsWith('http') && !u.startsWith('blob:'))
      .map((u) => safeEncodePath(u.trim()))
  )];
  if (!uniqueUrls.length) return { total: 0, succeeded: 0, failed: 0 };

  let cache = null;
  if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
    try {
      cache = await caches.open(OFFLINE_FILES_CACHE);
    } catch {}
  }

  let succeeded = 0;
  let failed = 0;
  for (let i = 0; i < uniqueUrls.length; i++) {
    const targetUrl = uniqueUrls[i];
    try {
      const res = await fetch(targetUrl, { cache: 'reload' });
      if (res && res.ok) {
        if (cache) {
          try { await cache.put(targetUrl, res.clone()); } catch {}
        }
        succeeded++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
    if (typeof onProgress === 'function') {
      onProgress({ done: i + 1, total: uniqueUrls.length, succeeded, failed });
    }
  }
  return { total: uniqueUrls.length, succeeded, failed };
}
