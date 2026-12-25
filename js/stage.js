/**
 * AcaRaca Stage Live Mode (무대 전용 큐시트 & 공연 관리)
 * - 행사이름 및 셋리스트(곡순서) 관리
 * - 파트별 첫음 잡기 (Web Audio API 연동)
 * - 직접 적는 곡 소개 멘트
 * - 컴팩트 한 화면 집중 UI (Screen Wake Lock 지원)
 * - 공연 히스토리 누적 관리 (최신순 정렬)
 */

import { el, icon, button, toast } from './ui.js';
import { resolveStageItemTranspose, classifyHorizontalSwipe, localDateString } from './practiceLogic.js';
import { read as readStorage } from './storage.js';
import { qrDataUrl, loadQrLibrary } from './qr.js';
import {
  parseNoteString,
  transposeNoteString,
  transposeMusicalKey,
  getNoteFrequency,
  playPitch,
  stopPitch,
  playPitchSequence,
  stopPitchSequence,
  isPitchSequencePlaying,
  playChordStrings,
  subscribePitchState,
  getCurrentPlaying,
  pitchPipeInfo,
  playPitchPipe
} from './pitch.js';
import { requestWakeLock, releaseWakeLock, isWakeLockActive } from './backgroundPlay.js';
import { createPlayer } from './player.js';
import { loadScores, getScoresForSong, prefetchOfflineUrls } from './archive.js';
// 공연 목록·저장·공유 링크 자료는 stageStore.js에 있다 (앱 시작 시 필요). 이 파일은 무대 화면 전용.
import {
  STAGE_STOPWATCH_KEY,
  getSongStartingPitchEntries,
  getStagePartSinger,
  STAGE_EXTRA_SONG_METADATA,
  estimateSetlistDurationSeconds,
  resolveSongData,
  getStageHistory,
  saveStageHistory,
  getChronologicalPerformanceList,
  getActiveStageSession,
  saveActiveStageSession,
  createNewStageSession,
  deleteStageHistoryItem,
  promptStagePassword,
  serializeStageSession,
  parseImportedStageSession,
  buildStageShareUrl
} from './stageStore.js';
export {
  STAGE_HISTORY_KEY,
  STAGE_ACTIVE_KEY,
  STAGE_DELETED_KEY,
  STAGE_STOPWATCH_KEY,
  getSongStartingPitchEntries,
  getStagePartSinger,
  STAGE_EXTRA_SONG_METADATA,
  parseDurationSeconds,
  estimateSetlistDurationSeconds,
  resolveSongData,
  DEFAULT_STAGE_HISTORY,
  DUMMY_STAGE_IDS,
  isDummyStage,
  getStageHistory,
  saveStageHistory,
  getChronologicalPerformanceList,
  findUpcomingStage,
  getActiveStageSession,
  saveActiveStageSession,
  createNewStageSession,
  deleteStageHistoryItem,
  STAGE_ADMIN_PASSWORD,
  promptStagePassword,
  serializeStageSession,
  parseImportedStageSession,
  encodeStageSessionShareParam,
  decodeStageSessionShareParam,
  buildStageShareUrl
} from './stageStore.js';

/** 공연 스톱워치 상태 { startedAt: 시작 시각(ms) | null, accumulatedMs: 일시정지 전까지 쌓인 시간 } */
export function readStageStopwatch() {
  try {
    const raw = JSON.parse(localStorage.getItem(STAGE_STOPWATCH_KEY) || 'null');
    const startedAt = Number(raw?.startedAt);
    const accumulatedMs = Number(raw?.accumulatedMs);
    return {
      startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
      accumulatedMs: Number.isFinite(accumulatedMs) && accumulatedMs > 0 ? accumulatedMs : 0
    };
  } catch {
    return { startedAt: null, accumulatedMs: 0 };
  }
}
export function writeStageStopwatch(state) {
  try { localStorage.setItem(STAGE_STOPWATCH_KEY, JSON.stringify(state)); } catch {}
}

let activeStageLiveCleanup = null;

/**
 * 무대 전용 큐시트 화면 렌더러 (한 화면 집중 UI)
 */
export function renderStageLiveView({ container, songs, scores = [], navigate, onSwitchView, onOpenScore = null }) {
  if (typeof activeStageLiveCleanup === 'function') {
    activeStageLiveCleanup();
    activeStageLiveCleanup = null;
  }

  const session = getActiveStageSession(songs);
  if (!session.songs || session.songs.length === 0) {
    session.songs = (songs.slice(0, 5) || []).map(s => ({
      songId: s.id,
      title: s.title,
      note: ''
    }));
    saveActiveStageSession(session);
  }

  let activeIndex = typeof session.currentIndex === 'number' ? session.currentIndex : 0;
  if (activeIndex < 0) activeIndex = 0;
  if (activeIndex >= session.songs.length) activeIndex = session.songs.length - 1;

  let liveMode = 'focus'; // 'focus' | 'overview'
  try {
    const savedMode = localStorage.getItem('acaroom_stage_live_submode');
    if (savedMode === 'overview' || savedMode === 'focus') liveMode = savedMode;
  } catch {}

  let prompterExpanded = false;

  // 큐시트 곡별 값 → 없으면 연습실에서 저장한 곡 조바꿈 (홈 '다음 무대' 카드와 같은 규칙)
  const getItemTranspose = (it) => resolveStageItemTranspose(it, readStorage('song_transpositions', {}));
  const formatTransposeTag = (semi) => (semi === 0 ? '원키' : semi > 0 ? `♯ +${semi}` : `♭ ${semi}`);

  // 공연 스톱워치: 시작 시각·누적 시간을 저장해 두고 시계(Date.now)로 계산한다.
  // 화면을 다시 그리거나 다른 탭에 다녀와도, 화면이 꺼져 타이머가 느려져도 시간이 맞는다.
  let stageTimerInterval = null;
  let stopwatchBtnEl = null;
  const isStageTimerRunning = () => Boolean(readStageStopwatch().startedAt);
  const stageTimerElapsedSecNow = () => {
    const t = readStageStopwatch();
    return (t.accumulatedMs + (t.startedAt ? Date.now() - t.startedAt : 0)) / 1000;
  };

  const formatStopwatch = (sec) => {
    const s = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  };

  function syncStopwatchText() {
    if (!stopwatchBtnEl) return;
    const running = isStageTimerRunning();
    stopwatchBtnEl.textContent = `⏱️ ${formatStopwatch(stageTimerElapsedSecNow())} ${running ? '⏸' : '▶'}`;
    stopwatchBtnEl.classList.toggle('running', running);
  }

  // 화면 표시만 갱신하는 타이머 (멈춰도 스톱워치 시간 자체는 저장된 시각으로 계속 흐른다)
  function startStopwatchTicker() {
    if (stageTimerInterval || !isStageTimerRunning()) return;
    stageTimerInterval = setInterval(syncStopwatchText, 500);
  }
  function stopStopwatchTicker() {
    if (stageTimerInterval) {
      clearInterval(stageTimerInterval);
      stageTimerInterval = null;
    }
  }

  function toggleStageTimer() {
    const t = readStageStopwatch();
    if (t.startedAt) {
      writeStageStopwatch({ startedAt: null, accumulatedMs: t.accumulatedMs + (Date.now() - t.startedAt) });
      stopStopwatchTicker();
      syncStopwatchText();
      toast(`⏱️ 공연 경과 타이머 일시정지 (${formatStopwatch(stageTimerElapsedSecNow())})`);
      return;
    }
    writeStageStopwatch({ startedAt: Date.now(), accumulatedMs: t.accumulatedMs });
    syncStopwatchText();
    startStopwatchTicker();
    toast('⏱️ 실전 공연 경과 스톱워치를 시작했습니다.');
  }

  function openStageSongScore(targetSongId, songTitle = '악보', transposeSemi = 0) {
    if (!targetSongId || typeof onOpenScore !== 'function') return;
    const matched = getScoresForSong(scores, targetSongId);
    if (!matched.length) {
      toast('이 곡에 연결된 악보 파일이 없습니다.');
      return;
    }
    const semiOpt = Number.isFinite(Number(transposeSemi)) ? { transpose: Number(transposeSemi) } : {};
    if (matched.length === 1) {
      onOpenScore(matched[0], semiOpt);
      return;
    }
    const existing = document.getElementById('stage-score-picker-dialog');
    if (existing) existing.remove();
    const dialog = el('dialog', {
      id: 'stage-score-picker-dialog',
      class: 'stage-modal-dialog',
      'aria-label': `${songTitle} 악보 선택`
    });
    const mHeader = el('div', { class: 'stage-modal-header' },
      el('div', {},
        el('h3', { text: `🎼 ${songTitle} · 인앱 악보 선택` }),
        el('p', { style: 'font-size: 12.5px; color: var(--muted); margin-top: 3px;', text: '무대 큐시트를 벗어나지 않고 즉시 악보를 띄웁니다.' })
      ),
      button('✕', () => dialog.close(), 'icon-button', null, { 'aria-label': '닫기' })
    );
    const listWrap = el('div', { class: 'stage-modal-body', style: 'display: flex; flex-direction: column; gap: 8px;' },
      ...matched.map((sc) => el('button', {
        type: 'button',
        class: 'stage-score-pick-item',
        onclick: () => {
          dialog.close();
          onOpenScore(sc, semiOpt);
        }
      },
        el('strong', { text: sc.title || sc.fileName || songTitle }),
        el('span', { class: 'badge', text: (sc.format || sc.ext || '악보').toUpperCase() })
      ))
    );
    dialog.append(mHeader, listWrap);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }

  const shell = el('section', {
    class: 'stage-live-shell',
    role: 'region',
    'aria-label': '아카라카 무대 전용 큐시트'
  });
  container.replaceChildren(shell);

  // Screen Wake Lock 자동 요청
  requestWakeLock().then(() => {
    updateWakeLockBtnState();
  });

  // Pitch Subscription for real-time wave/active note highlight
  let currentPitchPart = null;
  const unsubscribePitch = subscribePitchState((playing) => {
    currentPitchPart = playing ? playing.note : null;
    if (!playing) {
      clearStagePitchAutoStop();
    }
    updatePitchPlayingUI(playing);
    updateOverviewPitchUI(playing);
  });

  function navigateToPerformance(target) {
    if (!target) return;
    clearStagePitchAutoStop();
    stopPitch(true);
    if (typeof activeStageLiveCleanup === 'function') {
      activeStageLiveCleanup();
    }
    saveActiveStageSession(target);
    renderStageLiveView({ container, songs, scores, navigate, onSwitchView, onOpenScore });
    toast(`[${target.eventTitle}] 큐시트로 이동했습니다.`);
  }

  let stageVisualPulseTimer = null;
  let stageVisualBeat = 0;
  let activeTempoBtnEl = null;

  function stopStageVisualTempo() {
    if (stageVisualPulseTimer) {
      clearInterval(stageVisualPulseTimer);
      stageVisualPulseTimer = null;
    }
    stageVisualBeat = 0;
    if (activeTempoBtnEl) {
      const bpmVal = activeTempoBtnEl.dataset.bpm || '';
      activeTempoBtnEl.classList.remove('pulsing', 'accent-beat');
      activeTempoBtnEl.textContent = `⏱️ 무음 템포 ♩=${bpmVal}`;
    }
  }

  function toggleStageVisualTempo(bpm, btnEl = activeTempoBtnEl) {
    const safeBpm = Number(bpm);
    if (!Number.isFinite(safeBpm) || safeBpm < 30 || safeBpm > 260) return;
    if (stageVisualPulseTimer) {
      stopStageVisualTempo();
      return;
    }
    activeTempoBtnEl = btnEl;
    stageVisualBeat = 0;
    const renderBeat = () => {
      const beatNum = (stageVisualBeat % 4) + 1;
      if (activeTempoBtnEl) {
        activeTempoBtnEl.classList.add('pulsing');
        activeTempoBtnEl.classList.toggle('accent-beat', beatNum === 1);
        activeTempoBtnEl.textContent = `${beatNum === 1 ? '🟢' : '⚪'} ${beatNum}/4박 (${safeBpm} BPM)`;
      }
      stageVisualBeat++;
    };
    renderBeat();
    stageVisualPulseTimer = setInterval(renderBeat, Math.round(60000 / safeBpm));
  }

  // Keyboard navigation on stage (arrow keys, space for pitch, P for pitch pipe, B for visual tempo, Ctrl+Arrow for performance switch)
  function handleKeyDown(e) {
    if (e.target && e.target.matches('input, textarea, select, [contenteditable="true"]')) return;
    if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) return;

    // Ctrl+ArrowLeft / Ctrl+ArrowRight: 그 전 공연 / 그 후 공연 전환
    if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowLeft' || e.key === 'PageUp')) {
      const perfList = getChronologicalPerformanceList();
      const curIdx = perfList.findIndex(p => p.id === session.id);
      const resIdx = curIdx >= 0 ? curIdx : perfList.findIndex(p => p.eventTitle === session.eventTitle);
      if (resIdx > 0) {
        e.preventDefault();
        stopStageVisualTempo();
        navigateToPerformance(perfList[resIdx - 1]);
        return;
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowRight' || e.key === 'PageDown')) {
      const perfList = getChronologicalPerformanceList();
      const curIdx = perfList.findIndex(p => p.id === session.id);
      const resIdx = curIdx >= 0 ? curIdx : perfList.findIndex(p => p.eventTitle === session.eventTitle);
      if (resIdx >= 0 && resIdx < perfList.length - 1) {
        e.preventDefault();
        stopStageVisualTempo();
        navigateToPerformance(perfList[resIdx + 1]);
        return;
      }
    }

    if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      if (activeIndex < session.songs.length - 1) {
        stopPitch(true);
        stopStageVisualTempo();
        activeIndex++;
        session.currentIndex = activeIndex;
        saveActiveStageSession(session);
        if (liveMode === 'focus') renderCurrentSong();
        else renderOverviewView();
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      if (activeIndex > 0) {
        stopPitch(true);
        stopStageVisualTempo();
        activeIndex--;
        session.currentIndex = activeIndex;
        saveActiveStageSession(session);
        if (liveMode === 'focus') renderCurrentSong();
        else renderOverviewView();
      }
    } else if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      if (liveMode === 'focus' && playAllBtn) playAllBtn.click();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'p' || e.key === 'P')) {
      const curItem = session.songs[activeIndex];
      const curSong = curItem ? resolveSongData(songs, curItem.songId, curItem.title) : null;
      const semi = getItemTranspose(curItem);
      const rawPp = curSong?.pitchPipe ? (semi !== 0 ? transposeNoteString(curSong.pitchPipe, semi) : curSong.pitchPipe) : '';
      const pp = pitchPipeInfo(rawPp);
      if (pp) {
        e.preventDefault();
        clearStagePitchAutoStop();
        if (playPitchPipe(pp.note)) toast(`🎵 피치파이프 대표음 ${pp.display} (${pp.korean})`);
      }
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
      const curItem = session.songs[activeIndex];
      const curSong = curItem ? resolveSongData(songs, curItem.songId, curItem.title) : null;
      if (curSong?.bpm && liveMode === 'focus') {
        e.preventDefault();
        toggleStageVisualTempo(curSong.bpm, activeTempoBtnEl);
      }
    } else if (e.key === 'Escape') {
      clearStagePitchAutoStop();
      stopStageVisualTempo();
      stopPitch(true);
      updatePitchPlayingUI(null);
      updateOverviewPitchUI(null);
    }
  }
  window.addEventListener('keydown', handleKeyDown);

  // Shell 컴포넌트들
  let stageLargeText = false;
  let stageSwipeLocked = false;
  try {
    stageLargeText = localStorage.getItem('acaroom_stage_large_text') === '1';
    stageSwipeLocked = localStorage.getItem('acaroom_stage_swipe_locked') === '1';
  } catch {}
  shell.classList.toggle('stage-large-text', stageLargeText);

  const header = el('div', { class: 'stage-live-header' });
  const focusViewArea = el('div', { class: 'stage-focus-view-area' });
  const setlistBar = el('div', { class: 'stage-setlist-bar', role: 'tablist', 'aria-label': '곡 순서 셋리스트' });
  const heroCard = el('div', { class: 'stage-hero-card' });
  const pitchCard = el('div', { class: 'stage-pitch-card' });
  const mcCard = el('div', { class: 'stage-mc-card' });
  const nextPreviewBar = el('div', { class: 'stage-next-preview', hidden: true });
  const navBar = el('div', { class: 'stage-nav-bar' });
  focusViewArea.append(setlistBar, heroCard, pitchCard, mcCard, nextPreviewBar, navBar);

  let swipeStart = null;
  function handleFocusTouchStart(e) {
    if (stageSwipeLocked || liveMode !== 'focus' || !e.touches || e.touches.length !== 1) {
      swipeStart = null;
      return;
    }
    const target = e.target;
    if (target?.closest?.('.stage-setlist-bar, input, textarea, select, dialog')) {
      swipeStart = null;
      return;
    }
    swipeStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }
  function handleFocusTouchEnd(e) {
    if (!swipeStart || stageSwipeLocked || liveMode !== 'focus' || !e.changedTouches || !e.changedTouches.length) {
      swipeStart = null;
      return;
    }
    const dx = e.changedTouches[0].clientX - swipeStart.x;
    const dy = e.changedTouches[0].clientY - swipeStart.y;
    swipeStart = null;
    const dir = classifyHorizontalSwipe(dx, dy, 52);
    if (dir === 'next' && activeIndex < session.songs.length - 1) {
      stopPitch(true);
      stopStageVisualTempo();
      activeIndex++;
      session.currentIndex = activeIndex;
      saveActiveStageSession(session);
      renderCurrentSong();
      toast(`▶ 다음 곡: ${activeIndex + 1}. ${session.songs[activeIndex]?.title || ''}`);
    } else if (dir === 'prev' && activeIndex > 0) {
      stopPitch(true);
      stopStageVisualTempo();
      activeIndex--;
      session.currentIndex = activeIndex;
      saveActiveStageSession(session);
      renderCurrentSong();
      toast(`◀ 이전 곡: ${activeIndex + 1}. ${session.songs[activeIndex]?.title || ''}`);
    }
  }
  focusViewArea.addEventListener('touchstart', handleFocusTouchStart, { passive: true });
  focusViewArea.addEventListener('touchend', handleFocusTouchEnd, { passive: true });

  const overviewViewArea = el('div', { class: 'stage-overview-view-area' });

  shell.append(header, focusViewArea, overviewViewArea);

  let wakeLockBtn;
  let fullscreenBtn;

  function updateWakeLockBtnState() {
    if (!wakeLockBtn) return;
    const active = isWakeLockActive();
    wakeLockBtn.textContent = active ? '● 화면 켜짐 유지 ON' : '○ 화면 유지 OFF';
    wakeLockBtn.className = `stage-wake-pill${active ? '' : ' inactive'}`;
    wakeLockBtn.setAttribute('aria-pressed', String(active));
  }

  // 아이폰 Safari는 화면 일부를 전체화면으로 만드는 기능이 없다 → 버튼을 '홈 화면에 추가' 안내로 바꾼다
  const fullscreenSupported = Boolean(shell.requestFullscreen || shell.webkitRequestFullscreen);
  let stageToolsOpen = (() => {
    try {
      const saved = localStorage.getItem('acaroom_stage_tools_open');
      if (saved === '1' || saved === '0') return saved === '1';
    } catch {}
    return typeof matchMedia === 'function' ? matchMedia('(min-width: 601px)').matches : true;
  })();

  function updateFsBtn() {
    if (!fullscreenBtn || !fullscreenSupported) return;
    const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    fullscreenBtn.textContent = isFs ? '✕ 전체화면 끄기' : '🔲 전체화면';
    fullscreenBtn.title = isFs ? '전체화면 나가기' : '전체화면 전환';
  }
  document.addEventListener('fullscreenchange', updateFsBtn);
  document.addEventListener('webkitfullscreenchange', updateFsBtn);

  function renderHeader() {
    wakeLockBtn = button(
      isWakeLockActive() ? '● 화면 켜짐 유지 ON' : '○ 화면 유지 OFF',
      async () => {
        if (isWakeLockActive()) {
          await releaseWakeLock();
          toast('화면 자동 꺼짐 방지가 해제되었습니다.');
        } else {
          const success = await requestWakeLock();
          if (success) toast('무대 모드: 화면 켜짐이 유지됩니다.');
        }
        updateWakeLockBtnState();
      },
      `stage-wake-pill${isWakeLockActive() ? '' : ' inactive'}`,
      null,
      { 'aria-label': '화면 켜짐 유지 토글', title: '무대 조명 아래에서 스마트폰 화면이 꺼지지 않게 고정합니다' }
    );

    const liveBadge = el('div', { class: 'stage-live-pill' },
      el('span', { class: 'stage-live-dot' }),
      'LIVE 무대'
    );

    stopwatchBtnEl = button(
      `⏱️ ${formatStopwatch(stageTimerElapsedSecNow())} ${isStageTimerRunning() ? '⏸' : '▶'}`,
      toggleStageTimer,
      `stage-stopwatch-pill${isStageTimerRunning() ? ' running' : ''}`,
      null,
      { title: '실전 무대 경과 시간 스톱워치 시작/일시정지' }
    );

    const stopwatchResetBtn = button('↺', () => {
      stopStopwatchTicker();
      writeStageStopwatch({ startedAt: null, accumulatedMs: 0 });
      syncStopwatchText();
      toast('⏱️ 공연 스톱워치를 00:00으로 초기화했습니다.');
    }, 'stage-stopwatch-reset-btn', null, { title: '스톱워치 00:00 초기화', 'aria-label': '스톱워치 초기화' });

    const stopwatchWrap = el('div', { class: 'stage-stopwatch-wrap' }, stopwatchBtnEl, stopwatchResetBtn);
    startStopwatchTicker(); // 다시 그려진 화면에서도 진행 중이던 스톱워치 표시를 이어 간다

    const runtimeEst = estimateSetlistDurationSeconds(session, songs);
    const titleEl = el('h2', { class: 'stage-event-title', text: session.eventTitle || '2026 아카라카 공연' });
    const metaEl = el('div', {
      class: 'stage-event-meta',
      text: `📅 ${session.date || ''} · 📍 ${session.venue || '공연 무대'} · ⏳ 예상 러닝타임 ${runtimeEst.formatted} (${session.songs.length}곡+멘트)`
    });

    const perfList = getChronologicalPerformanceList();
    const curPerfIdx = perfList.findIndex(p => p.id === session.id);
    const resolvedPerfIdx = curPerfIdx >= 0 ? curPerfIdx : perfList.findIndex(p => p.eventTitle === session.eventTitle);
    const prevPerf = resolvedPerfIdx > 0 ? perfList[resolvedPerfIdx - 1] : null;
    const nextPerf = (resolvedPerfIdx >= 0 && resolvedPerfIdx < perfList.length - 1) ? perfList[resolvedPerfIdx + 1] : null;

    const prevPerfBtn = button('◀ 그 전 공연', () => {
      if (prevPerf) navigateToPerformance(prevPerf);
    }, 'stage-perf-nav-btn prev', null, {
      disabled: !prevPerf,
      title: prevPerf ? `그 전 공연으로 이동: ${prevPerf.eventTitle} (${prevPerf.date || ''})` : '그 전 공연이 없습니다 (첫 번째 공연)'
    });

    const perfCountBadge = el('button', {
      type: 'button',
      class: 'stage-perf-nav-count-btn',
      title: `현재 공연: ${session.eventTitle} (${(resolvedPerfIdx >= 0 ? resolvedPerfIdx + 1 : 1)}/${perfList.length || 1}) · 클릭 시 전체 공연 목록 열기`,
      onclick: () => {
        openStageHistoryModal({
          songs,
          onSelectSession: (selected) => {
            saveActiveStageSession(selected);
            renderStageLiveView({ container, songs, scores, navigate, onSwitchView, onOpenScore });
          }
        });
      }
    }, `${resolvedPerfIdx >= 0 ? resolvedPerfIdx + 1 : 1} / ${perfList.length || 1}`);

    const nextPerfBtn = button('그 후 공연 ▶', () => {
      if (nextPerf) navigateToPerformance(nextPerf);
    }, 'stage-perf-nav-btn next', null, {
      disabled: !nextPerf,
      title: nextPerf ? `그 후 공연으로 이동: ${nextPerf.eventTitle} (${nextPerf.date || ''})` : '그 후 공연이 없습니다 (마지막 공연)'
    });

    const perfNavWrap = el('div', { class: 'stage-perf-nav-wrap', role: 'group', 'aria-label': '공연 목록 이동' },
      prevPerfBtn,
      perfCountBadge,
      nextPerfBtn
    );

    const titleRow = el('div', { class: 'stage-event-title-wrap' },
      titleEl,
      button('✏️', () => {
        promptStagePassword({
          actionName: '행사명 및 셋리스트 편집',
          onSuccess: () => {
            openSetlistEditModal({
              session,
              songs,
              onSaveSession: (updated) => {
                Object.assign(session, updated);
                saveActiveStageSession(session);
                if (activeIndex >= session.songs.length) {
                  activeIndex = Math.max(0, session.songs.length - 1);
                  session.currentIndex = activeIndex;
                }
                renderAll();
              }
            });
          }
        });
      }, 'text-button', null, { title: '행사명 및 셋리스트 편집' }),
      perfNavWrap
    );

    const modeFocusBtn = button('🎤 1곡 보기', () => {
      if (liveMode === 'focus') return;
      stopPitch(true);
      liveMode = 'focus';
      try { localStorage.setItem('acaroom_stage_live_submode', 'focus'); } catch {}
      renderAll();
    }, `stage-mode-btn${liveMode === 'focus' ? ' active' : ''}`, null, { role: 'radio', 'aria-checked': String(liveMode === 'focus'), title: '1곡씩 크게 조율하며 진행하는 실전 1곡 보기 모드' });

    const modeOverviewBtn = button('📋 전체 큐시트 목록', () => {
      if (liveMode === 'overview') return;
      stopPitch(true);
      liveMode = 'overview';
      try { localStorage.setItem('acaroom_stage_live_submode', 'overview'); } catch {}
      renderAll();
    }, `stage-mode-btn${liveMode === 'overview' ? ' active' : ''}`, null, { role: 'radio', 'aria-checked': String(liveMode === 'overview'), title: '전체 셋리스트와 파트별 첫 음을 한눈에 보는 큐시트 목록' });

    const modeSwitcher = el('div', { class: 'stage-live-mode-switch', role: 'radiogroup', 'aria-label': '큐시트 보기 방식' },
      modeFocusBtn, modeOverviewBtn
    );

    const largeTextBtn = button(
      stageLargeText ? '가+ 큰 글씨 ON' : '가 글자 크게',
      () => {
        stageLargeText = !stageLargeText;
        shell.classList.toggle('stage-large-text', stageLargeText);
        try { localStorage.setItem('acaroom_stage_large_text', stageLargeText ? '1' : '0'); } catch {}
        renderHeader();
        toast(stageLargeText ? '가+ 무대 큰 글씨 모드를 켰습니다.' : '기본 글씨 크기로 돌아왔습니다.');
      },
      `stage-ux-pill${stageLargeText ? ' active' : ''}`,
      null,
      { 'aria-pressed': String(stageLargeText), title: '곡명·첫 소절 큐·파트 첫 음을 크게 표시합니다' }
    );

    const swipeLockBtn = button(
      stageSwipeLocked ? '🔒 밀기 잠금' : '👆 밀어 넘기기',
      () => {
        stageSwipeLocked = !stageSwipeLocked;
        try { localStorage.setItem('acaroom_stage_swipe_locked', stageSwipeLocked ? '1' : '0'); } catch {}
        renderHeader();
        if (liveMode === 'focus') renderNavBar();
        toast(stageSwipeLocked ? '🔒 스와이프 곡 넘김을 잠갔습니다. 버튼으로만 이동합니다.' : '👆 화면을 좌우로 밀어 이전/다음 곡을 넘길 수 있습니다.');
      },
      `stage-ux-pill${stageSwipeLocked ? ' locked' : ''}`,
      null,
      { 'aria-pressed': String(stageSwipeLocked), title: '모바일에서 화면 좌우 스와이프로 곡을 넘길지 잠글지 전환합니다' }
    );

    const headerLeft = el('div', { class: 'stage-header-left' },
      el('div', { class: 'stage-live-badge-row' }, liveBadge, wakeLockBtn, stopwatchWrap, modeSwitcher),
      titleRow,
      metaEl
    );

    const copyBtn = button('📋 셋리스트 복사', copyFullSetlist, 'button secondary small', null, { title: '단원 공지용 전체 셋리스트 텍스트 복사' });

    const qrShareBtn = button('📱 큐시트 QR·공유', () => openStageShareModal(session, songs), 'button secondary small', 'qr', { title: '원클릭 공유 링크 및 현장 스캔용 QR 코드 열기' });

    const printBtn = button('🖨️ 큐시트 인쇄', () => printStageCueSheet(session, songs), 'button secondary small', null, { title: '무대 바닥·보면대 부착용 A4 큐시트 인쇄' });

    const historyBtn = button('📜 공연 히스토리', () => {
      openStageHistoryModal({
        songs,
        onSelectSession: (selected) => {
          saveActiveStageSession(selected);
          renderStageLiveView({ container, songs, scores, navigate, onSwitchView, onOpenScore });
        }
      });
    }, 'button secondary small', null, { title: '역대 공연 셋리스트 보관함 열기' });

    const archiveBtn = button('🎬 무대 영상', () => {
      if (typeof onSwitchView === 'function') onSwitchView('list');
    }, 'button secondary small', null, { title: '아카라카 실황 영상 아카이브로 전환' });

    const editBtn = button('⚙️ 셋리스트 편집', () => {
      promptStagePassword({
        actionName: '셋리스트 편집',
        onSuccess: () => {
          openSetlistEditModal({
            session,
            songs,
            onSaveSession: (updated) => {
              Object.assign(session, updated);
              saveActiveStageSession(session);
              if (activeIndex >= session.songs.length) {
                activeIndex = Math.max(0, session.songs.length - 1);
                session.currentIndex = activeIndex;
              }
              renderAll();
            }
          });
        }
      });
    }, 'button secondary small', null, { title: '곡 순서 변경 및 추가/삭제' });

    const isFsNow = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    fullscreenBtn = button(fullscreenSupported ? (isFsNow ? '✕ 전체화면 끄기' : '🔲 전체화면') : '📲 전체화면 안내', () => {
      if (!fullscreenSupported) {
        const standalone = (typeof navigator !== 'undefined' && navigator.standalone) ||
          (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);
        toast(standalone
          ? '이미 홈 화면 앱으로 실행 중이라 주소창 없이 넓게 보고 있습니다.'
          : '아이폰은 Safari 아래쪽 공유 버튼(⬆️) → "홈 화면에 추가"로 설치해 열면 주소창 없이 전체화면처럼 쓸 수 있습니다.');
        return;
      }
      const isFs = document.fullscreenElement || document.webkitFullscreenElement;
      if (!isFs) {
        if (shell.requestFullscreen) {
          shell.requestFullscreen().catch(() => {});
        } else if (shell.webkitRequestFullscreen) {
          shell.webkitRequestFullscreen();
        }
      } else {
        if (document.exitFullscreen) {
          document.exitFullscreen().catch(() => {});
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      }
    }, 'button secondary small stage-fullscreen-btn', null, {
      title: fullscreenSupported ? '전체화면 전환' : '아이폰에서 전체화면처럼 쓰는 방법 안내',
      'aria-label': '전체화면'
    });

    const actions = el('div', { class: 'stage-header-actions' }, copyBtn, historyBtn, archiveBtn, editBtn, fullscreenBtn);
    actions.insertBefore(qrShareBtn, historyBtn);
    actions.insertBefore(printBtn, historyBtn);

    // 자주 안 쓰는 도구는 접어 두어 휴대폰에서 지금 곡 카드가 바로 보이게 한다
    const toolsDrawer = el('details', { class: 'stage-tools-drawer' },
      el('summary', { class: 'stage-tools-summary' },
        el('span', { text: '🛠 무대 도구' }),
        el('small', { text: '글씨 크기 · 밀어 넘기기 · 공유 · 인쇄 · 편집' })
      ),
      el('div', { class: 'stage-tools-body' },
        el('div', { class: 'stage-tools-pills' }, largeTextBtn, swipeLockBtn),
        actions
      )
    );
    toolsDrawer.open = stageToolsOpen;
    toolsDrawer.addEventListener('toggle', () => {
      stageToolsOpen = toolsDrawer.open;
      try { localStorage.setItem('acaroom_stage_tools_open', stageToolsOpen ? '1' : '0'); } catch {}
    });

    header.replaceChildren(headerLeft, toolsDrawer);
  }

  function renderSetlistBar() {
    setlistBar.replaceChildren();
    session.songs.forEach((item, idx) => {
      const isCur = idx === activeIndex;
      const isDone = idx < activeIndex;
      const chip = button(
        `${idx + 1}. ${item.title}${item.note ? ` (${item.note})` : ''}`,
        () => {
          stopPitch(true);
          activeIndex = idx;
          session.currentIndex = activeIndex;
          saveActiveStageSession(session);
          renderCurrentSong();
        },
        `stage-chip-btn${isCur ? ' active' : ''}${isDone ? ' completed' : ''}`,
        isDone ? 'check' : null,
        {
          role: 'tab',
          'aria-selected': String(isCur),
          title: `${idx + 1}번째 곡으로 이동`
        }
      );
      setlistBar.append(chip);
      if (isCur) {
        // Active chip이 잘 보이게 자동 스크롤
        setTimeout(() => {
          chip.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }, 50);
      }
    });
  }

  function getCurrentSongData() {
    const item = session.songs[activeIndex];
    if (!item) return null;
    return resolveSongData(songs, item.songId, item.title);
  }

  let playAllBtn;
  let partButtons = [];
  let stagePitchAutoStopTimer = null;

  function clearStagePitchAutoStop() {
    if (stagePitchAutoStopTimer) {
      clearTimeout(stagePitchAutoStopTimer);
      stagePitchAutoStopTimer = null;
    }
  }

  function scheduleStagePitchAutoStop(duration = 3000) {
    clearStagePitchAutoStop();
    if (duration > 0) {
      stagePitchAutoStopTimer = setTimeout(() => {
        stagePitchAutoStopTimer = null;
        stopPitch(true);
        updatePitchPlayingUI(null);
        updateOverviewPitchUI(null);
      }, duration);
    }
  }

  function updatePitchPlayingUI(playing) {
    const isPlaying = isPitchSequencePlaying() || Boolean(playing);
    if (playAllBtn) {
      playAllBtn.classList.toggle('playing', isPlaying);
      playAllBtn.textContent = isPlaying ? '⏹ 첫 음 재생 멈추기' : '▶ 첫 음 전체 듣기 (아르페지오 + 화음)';
      if (!isPlaying) {
        try { playAllBtn.blur(); } catch {}
      }
    }

    partButtons.forEach(({ btn, part, semitone, octave, noteStr }) => {
      if (!playing) {
        btn.classList.remove('active', 'playing');
        try { btn.blur(); } catch {}
      } else if (playing.isChord) {
        btn.classList.add('active');
      } else if (playing.part && playing.part === part) {
        btn.classList.add('active');
      } else if (typeof semitone === 'number' && typeof octave === 'number' && playing.semitone === semitone && playing.octave === octave) {
        btn.classList.add('active');
      } else {
        const isMatch = (playing.displayNote && playing.displayNote === noteStr) || (playing.note && playing.note === noteStr);
        btn.classList.toggle('active', Boolean(isMatch));
        if (!isMatch) {
          try { btn.blur(); } catch {}
        }
      }
    });
  }

  let overviewPitchItems = [];
  let activeOverviewElement = null;

  function updateOverviewPitchUI(playing) {
    if (!overviewPitchItems || !overviewPitchItems.length) return;
    if (!playing) {
      activeOverviewElement = null;
      overviewPitchItems.forEach(item => {
        item.el.classList.remove('playing', 'active');
        try { item.el.blur(); } catch {}
      });
      return;
    }

    overviewPitchItems.forEach(item => {
      if (activeOverviewElement) {
        const isMatch = item.el === activeOverviewElement;
        item.el.classList.toggle('playing', isMatch);
        if (!isMatch) {
          try { item.el.blur(); } catch {}
        }
      } else if (item.type === 'chord' && playing.isChord) {
        item.el.classList.add('playing');
      } else if (item.type === 'single' && !playing.isChord) {
        const match = (playing.semitone === item.parsed?.semitone && playing.octave === item.parsed?.octave);
        item.el.classList.toggle('playing', Boolean(match));
        if (!match) {
          try { item.el.blur(); } catch {}
        }
      } else {
        item.el.classList.remove('playing', 'active');
        try { item.el.blur(); } catch {}
      }
    });
  }

  function renderHero(songData, item) {
    const rawKey = songData?.musicalKey || songData?.startingPitches?.key;
    const semi = getItemTranspose(item);
    const displayKey = rawKey ? (semi !== 0 ? `${transposeMusicalKey(rawKey, semi)} (${formatTransposeTag(semi)})` : rawKey) : (semi !== 0 ? formatTransposeTag(semi) : '');
    const title = `${activeIndex + 1}. ${songData ? songData.title : (item?.title || '곡명 미지정')}`;
    const artistArrangement = `${songData?.artist || '아카라카'} · ${songData?.arrangement || '혼성 아카펠라'}`;

    const badges = el('div', { class: 'stage-hero-meta-row' },
      el('span', { class: 'stage-hero-badge', text: `진행: ${activeIndex + 1} / ${session.songs.length} 곡` }),
      songData?.category ? el('span', { class: 'stage-hero-badge', text: songData.category }) : null,
      displayKey ? el('span', { class: 'stage-hero-badge', text: `조성: ${displayKey}` }) : null,
      songData?.bpm ? el('span', { class: 'stage-hero-badge', text: `템포: ♩=${songData.bpm}` }) : null,
      songData?.duration ? el('span', { class: 'stage-hero-badge', text: `연주: ${songData.duration}` }) : null,
      item?.note ? el('span', { class: 'stage-hero-badge', style: 'background: rgba(234, 179, 8, 0.2); color: #fde047;', text: item.note }) : null
    );

    const resolvedSong = songData || resolveSongData(songs, item?.songId || item?.id, item?.title);
    const targetSongId = resolvedSong?.id || item?.songId || item?.id;
    const matchedScores = targetSongId ? getScoresForSong(scores, targetSongId) : [];

    const scoreBtn = (matchedScores.length > 0 && typeof onOpenScore === 'function')
      ? button(`🎼 인앱 악보${matchedScores.length > 1 ? ` (${matchedScores.length})` : ''}`, () => {
          openStageSongScore(targetSongId, resolvedSong?.title || item?.title || '악보', semi);
        }, 'stage-practice-video-btn stage-inapp-score-btn', null, { title: '무대 화면을 벗어나지 않고 바로 악보 미리보기 모달을 띄웁니다' })
      : null;

    const videoBtn = button('🎬 연습실 영상', () => {
      stopPitch(true);
      cleanupStageLive();
      if (typeof navigate === 'function' && targetSongId) {
        navigate({ song: targetSongId });
      } else if (typeof navigate === 'function') {
        navigate({ tab: 'songs' });
      }
    }, 'stage-practice-video-btn', null, { title: `${resolvedSong?.title || item?.title || '해당 곡'} 아카라카 연습실 상세 페이지로 바로 이동` });

    const topRow = el('div', { class: 'stage-hero-top-row' },
      badges,
      el('div', { class: 'stage-hero-actions-group' }, scoreBtn, videoBtn)
    );

    const titleEl = el('h3', { class: 'stage-hero-title', text: title });
    const artistEl = el('p', { class: 'stage-hero-artist', text: artistArrangement });
    const cueEl = songData?.openingCue
      ? el('div', { class: 'stage-opening-cue-bar' },
          el('span', { class: 'stage-opening-cue-label', text: '🎤 첫 소절 큐' }),
          el('span', { class: 'stage-opening-cue-text', text: songData.openingCue })
        )
      : null;

    heroCard.replaceChildren(...[topRow, titleEl, artistEl, cueEl].filter(Boolean));
  }

  function renderPitchCard(songData) {
    partButtons = [];
    stopStageVisualTempo();
    const curItem = session.songs[activeIndex];
    const semi = getItemTranspose(curItem);
    const pitchEntries = getSongStartingPitchEntries(songData).map(([part, noteStr]) => [
      part,
      semi !== 0 ? transposeNoteString(noteStr, semi) : noteStr
    ]);

    const rawPp = songData?.pitchPipe ? (semi !== 0 ? transposeNoteString(songData.pitchPipe, semi) : songData.pitchPipe) : '';
    const ppInfo = pitchPipeInfo(rawPp);
    const ppChip = ppInfo ? el('button', {
      type: 'button',
      class: 'stage-pitchpipe-chip',
      'data-pitch-trigger': 'true',
      title: '무대에서 피치파이프로 불어 줄 대표음 (단축키: P)',
      onclick: (e) => { e.stopPropagation(); clearStagePitchAutoStop(); if (playPitchPipe(ppInfo.note)) toast(`🎵 피치파이프 대표음 ${ppInfo.display} (${ppInfo.korean})`); }
    }, `🎵 피치파이프 ${ppInfo.display} (${ppInfo.korean})`) : null;

    const tempoChip = songData?.bpm ? el('button', {
      type: 'button',
      class: 'stage-pitchpipe-chip stage-tempo-btn',
      'data-pitch-trigger': 'true',
      'data-bpm': String(songData.bpm),
      title: '무대 위에서 소리 없이 눈으로만 템포(박자)를 확인하는 리더용 시각 점멸기 (단축키: B)',
      onclick: (e) => {
        e.stopPropagation();
        toggleStageVisualTempo(songData.bpm, e.currentTarget);
      }
    }, `⏱️ 무음 템포 ♩=${songData.bpm}`) : null;
    activeTempoBtnEl = tempoChip;

    const applyStageTranspose = (nextSemi) => {
      if (!curItem) return;
      const clamped = Math.max(-6, Math.min(6, nextSemi));
      clearStagePitchAutoStop();
      stopPitch(true);
      // 무대에서 정한 키는 0(원키)까지 그대로 저장한다. 지우면 연습실에서 저장한 곡 조바꿈으로 돌아가 버린다.
      curItem.transpose = clamped;
      saveActiveStageSession(session);
      renderCurrentSong();
      const rawKey = songData?.musicalKey || songData?.startingPitches?.key || '';
      const keyNotice = rawKey ? ` → ${transposeMusicalKey(rawKey, clamped)}` : '';
      toast(`🎹 무대 조바꿈: ${formatTransposeTag(clamped)}${keyNotice}`);
    };

    const transposeGroup = el('div', { class: 'stage-transpose-group', role: 'group', 'aria-label': '무대 반음 조바꿈' },
      el('button', {
        type: 'button',
        class: 'stage-transpose-btn pitch-transpose-btn',
        'data-pitch-trigger': 'true',
        disabled: semi <= -6,
        title: '반음 내리기 (-1 반음)',
        onclick: (e) => { e.stopPropagation(); applyStageTranspose(semi - 1); }
      }, '♭ -1'),
      el('button', {
        type: 'button',
        class: `stage-transpose-btn pitch-transpose-btn status${semi !== 0 ? ' shifted' : ''}`,
        'data-pitch-trigger': 'true',
        title: semi === 0 ? '현재 원키 상태입니다' : '클릭하면 원키(0)로 복원합니다',
        onclick: (e) => { e.stopPropagation(); if (semi !== 0) applyStageTranspose(0); }
      }, formatTransposeTag(semi)),
      el('button', {
        type: 'button',
        class: 'stage-transpose-btn pitch-transpose-btn',
        'data-pitch-trigger': 'true',
        disabled: semi >= 6,
        title: '반음 올리기 (+1 반음)',
        onclick: (e) => { e.stopPropagation(); applyStageTranspose(semi + 1); }
      }, '♯ +1')
    );

    const header = el('div', { class: 'stage-pitch-header' },
      el('div', { class: 'stage-pitch-title' },
        icon('music'),
        '파트별 첫 음 조율',
        ppChip,
        tempoChip,
        transposeGroup
      ),
      button('정지 ⏹', () => {
        clearStagePitchAutoStop();
        stopStageVisualTempo();
        stopPitch(true);
        updatePitchPlayingUI(null);
        updateOverviewPitchUI(null);
      }, 'text-button', null, { title: '소리 및 템포 점멸 즉시 멈추기' })
    );

    playAllBtn = button('▶ 첫 음 전체 듣기 (아르페지오 + 화음)', () => {
      clearStagePitchAutoStop();
      if (isPitchSequencePlaying()) {
        stopPitchSequence();
        updatePitchPlayingUI(null);
        return;
      }

      if (!pitchEntries.length) {
        toast('이 곡의 첫 음 정보가 등록되어 있지 않습니다.');
        return;
      }

      // Convert pitch entries to notes array for playPitchSequence
      const noteItems = pitchEntries.map(([part, noteStr]) => ({
        part,
        noteStr,
        parsed: parseNoteString(noteStr),
        label: `${part.toUpperCase()}: ${noteStr}`
      })).filter(it => it.parsed);

      playPitchSequence(noteItems, {
        keepOrder: true,
        noteDuration: 650,
        gapDuration: 120,
        chordDuration: 2000,
        onStep: (step) => {
          if (step.type === 'note' && step.item) {
            updatePitchPlayingUI({ ...step.item.parsed, part: step.item.part });
          } else if (step.type === 'chord') {
            updatePitchPlayingUI({ isChord: true });
          } else if (step.type === 'finish') {
            updatePitchPlayingUI(null);
          }
        }
      });
      updatePitchPlayingUI({ isPlaying: true });
    }, 'stage-pitch-play-all-btn');

    const grid = el('div', { class: 'stage-pitch-parts-grid' });

    if (pitchEntries.length === 0) {
      grid.append(el('p', { style: 'color: #94a3b8; font-size: 13px;', text: '등록된 첫 음이 없습니다.' }));
    } else {
      const partLabels = {
        soprano: 'SOPRANO',
        alto: 'ALTO',
        tenor: 'TENOR',
        baritone: 'BARITONE',
        bass: 'BASS',
        lead: 'SOLO',
        vp: 'VP',
        part1: '1번 파트',
        part2: '2번 파트',
        part3: '3번 파트',
        part4: '4번 파트',
        part5: '5번 파트',
        part6: '6번 파트',
        part7: '7번 파트'
      };

      pitchEntries.forEach(([part, noteStr]) => {
        const parsed = parseNoteString(noteStr);
        const partName = partLabels[part] || part.toUpperCase();
        const singer = getStagePartSinger(songData, part);
        const displayNote = parsed ? parsed.displayNote : noteStr;
        const koreanNote = parsed ? parsed.koreanNote : '';

        const partBtn = el('button', {
          type: 'button',
          class: 'stage-part-sound-btn',
          'data-pitch-trigger': 'true',
          'aria-label': `${partName} 파트 첫 음 ${displayNote} (${koreanNote}) 재생 (3초 후 자동 종료)`,
          onclick: (e) => {
            e.stopPropagation();
            if (isPitchSequencePlaying()) {
              stopPitchSequence();
              updatePitchPlayingUI(null);
              clearStagePitchAutoStop();
              return;
            }
            if (parsed) {
              const current = getCurrentPlaying();
              if (current && !current.isChord && current.semitone === parsed.semitone && current.octave === parsed.octave) {
                // 이미 재생 중인 음을 다시 누르면 즉시 멈춤 및 초기화 (토글)
                clearStagePitchAutoStop();
                stopPitch(true);
                updatePitchPlayingUI(null);
                try { partBtn.blur(); } catch {}
                return;
              }
              clearStagePitchAutoStop();
              const res = playPitch(parsed.semitone, parsed.octave, 0.6, true, 3000, { part, displayNote });
              if (res) {
                res.part = part;
                res.displayNote = displayNote;
                updatePitchPlayingUI(res);
                scheduleStagePitchAutoStop(3000);
              } else {
                updatePitchPlayingUI(null);
              }
            }
          }
        },
          el('span', { class: 'stage-part-name', text: partName }),
          singer ? el('span', { class: 'stage-part-singer', text: singer }) : null,
          el('span', { class: 'stage-part-note', text: displayNote }),
          koreanNote ? el('span', { style: 'font-size: 11px; opacity: 0.85;', text: koreanNote }) : null
        );

        partButtons.push({
          btn: partBtn,
          part,
          semitone: parsed ? parsed.semitone : null,
          octave: parsed ? parsed.octave : null,
          noteStr: displayNote
        });
        grid.append(partBtn);
      });
    }

    pitchCard.replaceChildren(header, playAllBtn, grid);
    updatePitchPlayingUI(getCurrentPlaying());
  }

  function renderMCCard(songData) {
    mcCard.classList.toggle('prompter-expanded', prompterExpanded);
    const item = session.songs[activeIndex];
    const header = el('div', { class: 'stage-mc-header' },
      el('div', { class: 'stage-mc-title' },
        icon('mic'),
        prompterExpanded ? '초대형 무대 프롬프터 (멘트 · 첫 소절 큐)' : '곡 소개 멘트'
      )
    );

    // 직접 적은 멘트만 보여준다. 적어 둔 것이 없으면 안내 문구(CSS)가 보인다.
    const bubble = el('div', {
      class: 'stage-speech-bubble',
      contenteditable: 'true',
      spellcheck: 'false',
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': '곡 소개 멘트 직접 적기',
      'data-placeholder': '여기를 눌러 멘트를 적어 두세요',
      oninput: (e) => {
        const val = e.target.textContent.trim();
        if (!val) e.target.replaceChildren();
        if (item) {
          if (val) item.customComment = val;
          else delete item.customComment;
          saveActiveStageSession(session);
        }
        copyBtn.hidden = !val;
      }
    }, item?.customComment || '');

    let prompterCueBox = null;
    if (prompterExpanded) {
      const semi = getItemTranspose(item);
      const shortLabels = {
        soprano: 'S', alto: 'A', tenor: 'T', baritone: 'Bar', bass: 'B', lead: 'Solo', vp: 'VP',
        part1: 'P1', part2: 'P2', part3: 'P3', part4: 'P4', part5: 'P5', part6: 'P6', part7: 'P7'
      };
      const pSummary = getSongStartingPitchEntries(songData)
        .map(([p, n]) => {
          const tn = semi !== 0 ? transposeNoteString(n, semi) : n;
          return `${shortLabels[p] || p}: ${parseNoteString(tn)?.displayNote || tn}`;
        })
        .join('  ·  ');
      prompterCueBox = el('div', { class: 'stage-prompter-cue-box' },
        songData?.openingCue ? el('div', { class: 'stage-prompter-opening' }, `🎤 첫 소절: ${songData.openingCue}`) : null,
        pSummary ? el('div', { class: 'stage-prompter-pitches' }, `🎵 첫 음: ${pSummary}`) : null
      );
    }

    const prompterBtn = button(prompterExpanded ? '🔍 기본 크기로' : '🔍 대형 프롬프터', () => {
      prompterExpanded = !prompterExpanded;
      renderMCCard(songData);
    }, `button ${prompterExpanded ? 'primary' : 'secondary'} small`, null, {
      'aria-pressed': String(prompterExpanded),
      title: '무대 바닥 보면대·태블릿에서도 한눈에 읽히도록 멘트와 첫 소절 큐를 초대형 글씨로 확대합니다'
    });

    const copyBtn = button('📋 멘트 복사', async () => {
      const text = bubble.textContent.trim();
      let copied = false;
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {}
      }
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          copied = true;
        } catch {}
      }
      toast(copied ? '곡소개 멘트가 복사되었습니다!' : '멘트 복사를 지원하지 않는 브라우저입니다.');
    }, 'button secondary small', null, { title: '클립보드에 복사' });

    copyBtn.hidden = !item?.customComment;

    const actions = el('div', { class: 'stage-mc-actions' }, prompterBtn, copyBtn);

    mcCard.replaceChildren(...[header, bubble, prompterCueBox, actions].filter(Boolean));
  }

  function renderNavBar() {
    const isFirst = activeIndex === 0;
    const isLast = activeIndex >= session.songs.length - 1;

    const prevBtn = button('◀ 이전 곡', () => {
      if (activeIndex > 0) {
        stopPitch(true);
        activeIndex--;
        session.currentIndex = activeIndex;
        saveActiveStageSession(session);
        renderCurrentSong();
      }
    }, 'stage-nav-btn prev', null, { disabled: isFirst, title: '이전 곡으로 돌아가기' });

    let nextBtn;
    if (isLast) {
      nextBtn = button('🏁 공연 완료 및 기록 저장', () => {
        stopPitch(true);
        session.updatedAt = Date.now();
        saveActiveStageSession(session);
        toast('🎉 멋진 공연 수고하셨습니다! 이번 공연 기록이 히스토리에 안전하게 저장되었습니다.');
      }, 'stage-nav-btn next', null, { title: '공연 셋리스트를 히스토리에 최종 보관합니다' });
    } else {
      nextBtn = button('다음 곡 진행 ▷', () => {
        stopPitch(true);
        activeIndex++;
        session.currentIndex = activeIndex;
        saveActiveStageSession(session);
        renderCurrentSong();
      }, 'stage-nav-btn next', null, { title: '다음 순서 곡으로 이동' });
    }

    const nextItem = !isLast ? session.songs[activeIndex + 1] : null;
    if (nextItem) {
      const nextSongData = resolveSongData(songs, nextItem.songId, nextItem.title);
      const nextSemi = getItemTranspose(nextItem);
      const rawNextPp = nextSongData?.pitchPipe ? (nextSemi !== 0 ? transposeNoteString(nextSongData.pitchPipe, nextSemi) : nextSongData.pitchPipe) : '';
      const nextPp = pitchPipeInfo(rawNextPp);
      nextPreviewBar.hidden = false;
      nextPreviewBar.replaceChildren(
        el('span', { class: 'stage-next-preview-text', text: `다음 곡: ${activeIndex + 2}. ${nextItem.title}${nextPp ? ` · 피치파이프 ${nextPp.display}` : ''}` }),
        el('span', { class: 'stage-swipe-hint', text: stageSwipeLocked ? '🔒 밀기 잠금' : '👆 좌우로 밀어 전환' })
      );
    } else if (session.songs.length > 0) {
      nextPreviewBar.hidden = false;
      nextPreviewBar.replaceChildren(
        el('span', { class: 'stage-next-preview-text', text: '마지막 곡입니다 ✨' }),
        el('span', { class: 'stage-swipe-hint', text: stageSwipeLocked ? '🔒 밀기 잠금' : '👆 오른쪽으로 밀어 이전 곡' })
      );
    } else {
      nextPreviewBar.hidden = true;
    }

    navBar.replaceChildren(prevBtn, nextBtn);
  }

  function renderCurrentSong() {
    if (!session.songs || session.songs.length === 0) {
      setlistBar.replaceChildren();
      nextPreviewBar.hidden = true;
      heroCard.replaceChildren(
        el('h3', { class: 'stage-hero-title', text: '등록된 셋리스트 곡이 없습니다' }),
        el('p', { class: 'stage-hero-artist', text: '상단의 [⚙️ 셋리스트 편집] 버튼을 눌러 공연 곡들을 추가해 주세요.' })
      );
      pitchCard.replaceChildren();
      mcCard.replaceChildren();
      navBar.replaceChildren(
        button('⚙️ 셋리스트 편집하기', () => {
          promptStagePassword({
            actionName: '셋리스트 편집',
            onSuccess: () => {
              openSetlistEditModal({
                session,
                songs,
                onSaveSession: (updated) => {
                  saveActiveStageSession(updated);
                  renderAll();
                }
              });
            }
          });
        }, 'stage-nav-btn next')
      );
      return;
    }
    const item = session.songs[activeIndex] || session.songs[0];
    const songData = getCurrentSongData();
    renderSetlistBar();
    renderHero(songData, item);
    renderPitchCard(songData);
    renderMCCard(songData);
    renderNavBar();
  }

  function copyFullSetlist() {
    const runtimeEst = estimateSetlistDurationSeconds(session, songs);
    const lines = [
      `[ACARACA 공연 큐시트]`,
      `행사명: ${session.eventTitle || '아카라카 공연'}`,
      `일시: ${session.date || ''} · 장소: ${session.venue || '공연장'}`,
      `총 ${session.songs.length}곡 레퍼토리 · 예상 러닝타임 ${runtimeEst.formatted}`,
      ``,
      ...session.songs.map((item, i) => {
        const sd = resolveSongData(songs, item.songId, item.title);
        const semi = getItemTranspose(item);
        const rawKey = sd?.musicalKey || sd?.startingPitches?.key || '';
        const keyLabel = rawKey
          ? ` (Key: ${semi !== 0 ? `${transposeMusicalKey(rawKey, semi)} [${formatTransposeTag(semi)}]` : rawKey})`
          : (semi !== 0 ? ` (${formatTransposeTag(semi)})` : '');
        const dur = sd?.duration ? ` [${sd.duration}]` : '';
        const note = item.note ? ` - ${item.note}` : '';
        return `${i + 1}. ${item.title}${keyLabel}${dur}${note}`;
      }),
      ``,
      `* AcaRaca 아카펠라 무대 큐시트`
    ];
    const text = lines.join('\n');
    let copied = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        toast('전체 셋리스트가 클립보드에 복사되었습니다! (카톡 공지용)');
      }).catch(() => {});
      copied = true;
    }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        toast('전체 셋리스트가 클립보드에 복사되었습니다! (카톡 공지용)');
      } catch {
        toast('클립보드 복사를 지원하지 않는 브라우저입니다.');
      }
    }
  }

  function renderOverviewView() {
    overviewViewArea.replaceChildren();
    overviewPitchItems = [];

    const offlineBtn = button('📥 큐시트 악보 오프라인 저장', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      await prefetchStageScoresOffline(session, songs, btn);
      btn.disabled = false;
    }, 'button secondary small', 'download', { title: '공연장 무전파 환경에 대비해 이번 큐시트 전 곡의 악보 파일을 기기에 미리 내려받습니다' });

    const runtimeEst = estimateSetlistDurationSeconds(session, songs);
    const topBar = el('div', { class: 'stage-overview-top-bar' },
      el('div', { class: 'stage-overview-top-left' },
        el('span', { class: 'stage-hero-badge', text: `총 ${session.songs.length}곡 · 예상 ${runtimeEst.formatted}` }),
        el('span', { class: 'stage-overview-hint-text', text: '곡을 누르면 1곡 보기 모드로 이동하며, 첫 음 배지를 누르면 조율음을 듣습니다.' })
      ),
      el('div', { class: 'stage-overview-top-actions' },
        offlineBtn,
        button('📋 셋리스트 텍스트 복사', copyFullSetlist, 'button secondary small', 'copy', { title: '단원 공유용 텍스트 복사' })
      )
    );

    if (!session.songs || session.songs.length === 0) {
      overviewViewArea.append(
        topBar,
        el('div', { style: 'text-align: center; color: #94a3b8; padding: 40px 20px;' },
          el('p', { text: '등록된 셋리스트 곡이 없습니다. 상단 [⚙️ 셋리스트 편집] 버튼을 눌러 곡을 추가해 주세요.' })
        )
      );
      return;
    }

    const list = el('div', { class: 'stage-overview-list' });

    session.songs.forEach((item, idx) => {
      const isCur = idx === activeIndex;
      const songData = resolveSongData(songs, item.songId, item.title);
      const semi = getItemTranspose(item);
      const rawKey = songData?.musicalKey || songData?.startingPitches?.key;
      const keyStr = rawKey ? (semi !== 0 ? `${transposeMusicalKey(rawKey, semi)} (${formatTransposeTag(semi)})` : rawKey) : (semi !== 0 ? formatTransposeTag(semi) : '');
      const pitchEntries = getSongStartingPitchEntries(songData).map(([part, noteStr]) => [
        part,
        semi !== 0 ? transposeNoteString(noteStr, semi) : noteStr
      ]);

      const card = el('article', {
        class: `stage-overview-card${isCur ? ' is-current' : ''}`,
        'aria-current': isCur ? 'true' : null
      });

      const numBadge = el('div', { class: 'stage-overview-num-badge', text: String(idx + 1) });
      const songTitle = el('h4', {
        class: 'stage-overview-song-title',
        text: item.title,
        title: `${item.title} 1곡 보기 모드로 이동`,
        onclick: () => {
          stopPitch(true);
          activeIndex = idx;
          session.currentIndex = activeIndex;
          saveActiveStageSession(session);
          liveMode = 'focus';
          try { localStorage.setItem('acaroom_stage_live_submode', 'focus'); } catch {}
          renderAll();
        }
      });
      const songMeta = el('span', {
        class: 'stage-overview-song-meta',
        text: `${songData.artist || '아카라카'} · ${songData.arrangement || '혼성 아카펠라'}${songData.duration ? ` · ${songData.duration}` : ''}`
      });

      const titleRow = el('div', { class: 'stage-overview-title-row' },
        songTitle,
        keyStr ? el('span', { class: 'stage-key-badge', text: `Key: ${keyStr}` }) : null,
        item.note ? el('span', { class: 'stage-note-badge', text: item.note }) : null,
        isCur ? el('span', { class: 'stage-current-badge', text: '현재 진행곡' }) : null,
        songMeta
      );

      const leftWrap = el('div', { class: 'stage-overview-card-left' },
        numBadge,
        titleRow
      );

      const resolvedSong = songData || resolveSongData(songs, item?.songId || item?.id, item?.title);
      const targetSongId = resolvedSong?.id || item?.songId || item?.id;
      const matchedScores = targetSongId ? getScoresForSong(scores, targetSongId) : [];

      const ovScoreBtn = (matchedScores.length > 0 && typeof onOpenScore === 'function')
        ? button('🎼 인앱 악보', (e) => {
            e.stopPropagation();
            openStageSongScore(targetSongId, item.title || resolvedSong?.title || '악보', semi);
          }, 'button secondary small stage-overview-score-btn', null, { title: '무대 모드를 벗어나지 않고 바로 악보 열기' })
        : null;

      const videoBtn = button('🎬 연습실 영상', (e) => {
        e.stopPropagation();
        stopPitch(true);
        cleanupStageLive();
        if (typeof navigate === 'function' && targetSongId) {
          navigate({ song: targetSongId });
        } else if (typeof navigate === 'function') {
          navigate({ tab: 'songs' });
        }
      }, 'button secondary small stage-overview-video-btn', null, { title: `${item.title} 아카라카 연습실 상세 페이지로 바로 이동` });

      const focusBtn = button('🎤 1곡 보기', () => {
        stopPitch(true);
        activeIndex = idx;
        session.currentIndex = activeIndex;
        saveActiveStageSession(session);
        liveMode = 'focus';
        try { localStorage.setItem('acaroom_stage_live_submode', 'focus'); } catch {}
        renderAll();
      }, 'button secondary small stage-overview-focus-btn', null, { title: `${idx + 1}번 곡 1곡 보기 모드로 전환` });

      const headerActions = el('div', { class: 'stage-overview-header-actions' },
        ovScoreBtn,
        videoBtn,
        focusBtn
      );

      const cardHeader = el('div', { class: 'stage-overview-card-header' }, leftWrap, headerActions);

      const pitchChipsWrap = el('div', { class: 'stage-overview-pitch-chips' });
      if (pitchEntries.length === 0) {
        pitchChipsWrap.append(el('span', { style: 'font-size: 11.5px; color: #94a3b8;', text: '첫 음 정보 없음' }));
      } else {
        const shortLabels = {
          soprano: 'S', alto: 'A', tenor: 'T', baritone: 'Bar', bass: 'B', lead: 'Solo', vp: 'VP',
          part1: 'P1', part2: 'P2', part3: 'P3', part4: 'P4', part5: 'P5', part6: 'P6', part7: 'P7'
        };

        pitchEntries.forEach(([part, noteStr]) => {
          const parsed = parseNoteString(noteStr);
          const shortPart = shortLabels[part] || part.toUpperCase().slice(0, 3);
          const displayNote = parsed ? parsed.displayNote : noteStr;

          const chip = el('button', {
            type: 'button',
            class: 'stage-overview-pitch-chip',
            'data-pitch-trigger': 'true',
            title: `${part} 첫 음 ${displayNote} 재생 (3초 후 자동 종료, 빈 화면 터치 시 꺼짐)`,
            onclick: (e) => {
              e.stopPropagation();
              if (isPitchSequencePlaying()) {
                stopPitchSequence();
                updateOverviewPitchUI(null);
                clearStagePitchAutoStop();
                return;
              }
              if (parsed) {
                const current = getCurrentPlaying();
                if (current && !current.isChord && current.semitone === parsed.semitone && current.octave === parsed.octave) {
                  clearStagePitchAutoStop();
                  stopPitch(true);
                  activeOverviewElement = null;
                  updateOverviewPitchUI(null);
                  try { chip.blur(); } catch {}
                  return;
                }
                clearStagePitchAutoStop();
                const res = playPitch(parsed.semitone, parsed.octave, 0.6, true, 3000, { part, displayNote });
                activeOverviewElement = res ? chip : null;
                updateOverviewPitchUI(res);
                if (res) {
                  scheduleStagePitchAutoStop(3000);
                }
              }
            }
          },
            el('strong', { text: shortPart }),
            document.createTextNode(`${getStagePartSinger(songData, part) ? ` ${getStagePartSinger(songData, part)}` : ''} ${displayNote}`)
          );
          overviewPitchItems.push({ type: 'single', el: chip, parsed, songIndex: idx, part });
          pitchChipsWrap.append(chip);
        });
      }

      let chordBtn = null;
      if (pitchEntries.length > 0) {
        const notesList = pitchEntries.map(([, noteStr]) => noteStr);
        chordBtn = button('🔊 전체 화음', (e) => {
          e.stopPropagation();
          if (isPitchSequencePlaying()) {
            stopPitchSequence();
            updateOverviewPitchUI(null);
            clearStagePitchAutoStop();
            return;
          }
          const current = getCurrentPlaying();
          if (current && current.isChord) {
            clearStagePitchAutoStop();
            stopPitch(true);
            activeOverviewElement = null;
            updateOverviewPitchUI(null);
            try { chordBtn.blur(); } catch {}
            return;
          }
          clearStagePitchAutoStop();
          stopPitch(true);
          // 첫 음 순서대로 아르페지오 후 마지막에 2초 화음
          const seqItems = pitchEntries.map(([part, noteStr]) => ({ part, noteStr, parsed: parseNoteString(noteStr), label: part })).filter(it => it.parsed);
          activeOverviewElement = chordBtn;
          updateOverviewPitchUI({ isChord: true });
          playPitchSequence(seqItems, {
            keepOrder: true,
            noteDuration: 650,
            gapDuration: 120,
            chordDuration: 2000,
            onStep: (step) => {
              if (step.type === 'finish') {
                activeOverviewElement = null;
                updateOverviewPitchUI(null);
              } else {
                activeOverviewElement = chordBtn;
                updateOverviewPitchUI(step.type === 'chord' ? { isChord: true } : { ...step.item?.parsed, part: step.item?.part });
              }
            }
          });
        }, 'stage-overview-chord-btn', null, { title: '이 곡의 첫 음을 순서대로 울린 뒤 2초 화음 (다시 누르면 정지)' });
        chordBtn.dataset.pitchTrigger = 'true';
        overviewPitchItems.push({ type: 'chord', el: chordBtn, notesList, songIndex: idx });
      }

      const rawOvPp = songData?.pitchPipe ? (semi !== 0 ? transposeNoteString(songData.pitchPipe, semi) : songData.pitchPipe) : '';
      const ovPp = pitchPipeInfo(rawOvPp);
      const ovPpBtn = ovPp ? el('button', {
        type: 'button',
        class: 'stage-overview-pitchpipe',
        'data-pitch-trigger': 'true',
        title: '무대에서 피치파이프로 불어 줄 대표음',
        onclick: (e) => { e.stopPropagation(); clearStagePitchAutoStop(); if (playPitchPipe(ovPp.note)) toast(`🎵 피치파이프 대표음 ${ovPp.display} (${ovPp.korean})`); }
      }, `🎵 피치파이프 ${ovPp.display} (${ovPp.korean})`) : null;
      const pitchBar = el('div', { class: 'stage-overview-pitch-bar' },
        el('span', { class: 'stage-overview-pitch-label' }, icon('music'), document.createTextNode('첫 음')),
        pitchChipsWrap,
        ovPpBtn,
        chordBtn
      );

      const mcBox = item.customComment
        ? el('div', { class: 'stage-overview-mc-box' }, icon('mic'), el('span', { class: 'stage-overview-mc-text', text: item.customComment }))
        : null;

      const cardBody = el('div', { class: 'stage-overview-card-body' }, pitchBar, mcBox);

      card.append(cardHeader, cardBody);
      list.append(card);
    });

    overviewViewArea.append(topBar, list);
    updateOverviewPitchUI(getCurrentPlaying());
  }

  function updateLiveModeDisplay() {
    const isFocus = liveMode === 'focus';
    focusViewArea.hidden = !isFocus;
    overviewViewArea.hidden = isFocus;

    if (isFocus) {
      renderCurrentSong();
    } else {
      renderOverviewView();
    }
  }

  function renderAll() {
    renderHeader();
    updateLiveModeDisplay();
  }

  renderAll();

  activeStageLiveCleanup = () => {
    clearStagePitchAutoStop();
    stopStageVisualTempo();
    stopStopwatchTicker(); // 표시만 멈춘다. 진행 중인 스톱워치는 저장돼 있어 돌아오면 이어서 보인다.
    unsubscribePitch();
    stopPitch(true);
    releaseWakeLock();
    window.removeEventListener('keydown', handleKeyDown);
    focusViewArea.removeEventListener('touchstart', handleFocusTouchStart);
    focusViewArea.removeEventListener('touchend', handleFocusTouchEnd);
    document.removeEventListener('fullscreenchange', updateFsBtn);
    document.removeEventListener('webkitfullscreenchange', updateFsBtn);
  };

  return activeStageLiveCleanup;
}

/**
 * 활성 무대 뷰의 리스너 및 오디오 정지 정리
 */
export function cleanupStageLive() {
  if (typeof activeStageLiveCleanup === 'function') {
    activeStageLiveCleanup();
    activeStageLiveCleanup = null;
  }
}

function downloadStageSessionJSON(session) {
  try {
    const json = serializeStageSession(session);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const safeTitle = (session.eventTitle || 'cuesheet').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40);
    const link = el('a', { href: url, download: `acaraca-cuesheet-${safeTitle}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('📤 무대 큐시트 JSON 파일을 다운로드했습니다. 단원들과 공유해 보세요!');
  } catch (err) {
    toast(`큐시트 내보내기 실패: ${err.message}`);
  }
}

/**
 * 무대 바닥·보면대 부착용 A4 큐시트 인쇄 뷰 생성 및 브라우저 인쇄 호출
 */
export function printStageCueSheet(session, songs = []) {
  if (!session || typeof document === 'undefined') return null;
  const existing = document.getElementById('stage-print-sheet');
  if (existing) existing.remove();

  const shortLabels = {
    soprano: 'S', alto: 'A', tenor: 'T', baritone: 'Bar', bass: 'B', lead: 'Solo', vp: 'VP',
    part1: 'P1', part2: 'P2', part3: 'P3', part4: 'P4', part5: 'P5', part6: 'P6', part7: 'P7'
  };

  const runtimeEst = estimateSetlistDurationSeconds(session, songs);

  const rows = (Array.isArray(session.songs) ? session.songs : []).map((item, idx) => {
    const songData = resolveSongData(songs, item.songId, item.title);
    const semi = resolveStageItemTranspose(item, readStorage('song_transpositions', {}));
    const semiTag = semi === 0 ? '' : (semi > 0 ? `♯ +${semi}` : `♭ ${semi}`);
    const rawKey = songData?.musicalKey || songData?.startingPitches?.key || '';
    const keyStr = rawKey
      ? (semi !== 0 ? `${transposeMusicalKey(rawKey, semi)} (${semiTag})` : rawKey)
      : (semiTag || '-');
    const rawPp = songData?.pitchPipe ? (semi !== 0 ? transposeNoteString(songData.pitchPipe, semi) : songData.pitchPipe) : '';
    const ppInfo = pitchPipeInfo(rawPp);
    const ppStr = ppInfo ? `피치파이프: ${ppInfo.display} (${ppInfo.korean})` : '';
    const pitchEntries = getSongStartingPitchEntries(songData).map(([p, n]) => [
      p,
      semi !== 0 ? transposeNoteString(n, semi) : n
    ]);
    const pitchText = pitchEntries.length
      ? pitchEntries.map(([part, noteStr]) => {
          const parsed = parseNoteString(noteStr);
          const shortPart = shortLabels[part] || part.toUpperCase().slice(0, 3);
          const singer = getStagePartSinger(songData, part);
          const displayNote = parsed ? parsed.displayNote : noteStr;
          return `${shortPart}${singer ? `(${singer})` : ''}: ${displayNote}`;
        }).join(' · ')
      : '첫 음 정보 없음';

    const mcComment = (item.customComment || '').replace(/\n+/g, ' ');

    return el('tr', {},
      el('td', { class: 'stage-print-col-num', text: String(idx + 1) }),
      el('td', { class: 'stage-print-col-song' },
        el('strong', { text: item.title || songData?.title || '-' }),
        el('div', { class: 'stage-print-sub', text: `${songData?.artist || '아카라카'} · ${songData?.arrangement || '다성부'}${songData?.duration ? ` · ${songData.duration}` : ''}` })
      ),
      el('td', { class: 'stage-print-col-key' },
        el('strong', { text: keyStr }),
        songData?.bpm ? el('div', { class: 'stage-print-sub', text: `템포: ♩=${songData.bpm}` }) : null,
        ppStr ? el('div', { class: 'stage-print-sub', text: ppStr }) : null
      ),
      el('td', { class: 'stage-print-col-pitch', text: pitchText }),
      el('td', { class: 'stage-print-col-note' },
        songData?.openingCue ? el('div', { class: 'stage-print-memo', text: `[첫 소절] ${songData.openingCue}` }) : null,
        item.note ? el('div', { class: 'stage-print-memo', text: `[진행] ${item.note}` }) : null,
        mcComment ? el('div', { class: 'stage-print-mc', text: mcComment }) : null
      )
    );
  });

  const sheet = el('section', { id: 'stage-print-sheet', class: 'stage-print-sheet', 'aria-label': '인쇄용 무대 큐시트' },
    el('header', { class: 'stage-print-header' },
      el('div', {},
        el('div', { class: 'stage-print-kicker', text: 'ACARACA LIVE STAGE CUE SHEET' }),
        el('h1', { class: 'stage-print-title', text: session.eventTitle || '아카라카 공연 무대 큐시트' }),
        el('p', {
          class: 'stage-print-meta',
          text: `일시: ${session.date || '미정'}  |  장소: ${session.venue || '공연 무대'}  |  총 ${rows.length}곡 (예상 ${runtimeEst.formatted})`
        }),
        session.notes ? el('p', { class: 'stage-print-notes', text: `메모: ${session.notes}` }) : null
      )
    ),
    el('table', { class: 'stage-print-table' },
      el('thead', {},
        el('tr', {},
          el('th', { text: '#' }),
          el('th', { text: '곡명 / 편성' }),
          el('th', { text: '조성 / 기준음' }),
          el('th', { text: '파트별 첫 음 (담당자)' }),
          el('th', { text: '진행 메모 & MC 멘트' })
        )
      ),
      el('tbody', {}, ...rows)
    ),
    el('footer', { class: 'stage-print-footer', text: `출력 일시: ${new Date().toLocaleDateString('ko-KR')} · 아카라카 연습실 (AcaRaca)` })
  );

  document.body.appendChild(sheet);
  const cleanup = () => {
    try { sheet.remove(); } catch {}
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('afterprint', cleanup, { once: true });
    if (typeof window.print === 'function') {
      window.print();
    }
  }
  return sheet;
}

/**
 * 무대 큐시트 셋리스트에 포함된 모든 곡의 연결 악보(.nwc, .pdf, .mid 등)를 기기 오프라인 캐시에 일괄 프리패치
 */
export async function prefetchStageScoresOffline(session, songs = [], statusBtn = null) {
  if (!session || !Array.isArray(session.songs) || !session.songs.length) {
    toast('큐시트에 등록된 곡이 없습니다.');
    return { total: 0, succeeded: 0, failed: 0 };
  }
  const origLabel = statusBtn ? statusBtn.textContent : '';
  try {
    if (statusBtn) statusBtn.textContent = '⏳ 악보 저장 중…';
    const allScores = await loadScores();
    const urls = [];
    for (const item of session.songs) {
      const resolved = resolveSongData(songs, item.songId, item.title);
      const targetId = resolved?.id || item.songId;
      if (!targetId) continue;
      const matched = getScoresForSong(allScores, targetId);
      for (const sc of matched) {
        if (sc.fileUrl) urls.push(sc.fileUrl);
      }
    }
    if (!urls.length) {
      toast('이 큐시트 곡들에 연결된 로컬 악보 파일이 없습니다.');
      return { total: 0, succeeded: 0, failed: 0 };
    }
    const res = await prefetchOfflineUrls(urls, ({ done, total }) => {
      if (statusBtn) statusBtn.textContent = `⏳ 저장 중 (${done}/${total})`;
    });
    toast(`📥 '${session.eventTitle || '이번 공연'}' 연결 악보 ${res.succeeded}개를 오프라인 보관 완료! 통신이 없어도 열람됩니다.`);
    return res;
  } finally {
    if (statusBtn) statusBtn.textContent = origLabel;
  }
}

/**
 * 현장 단원들과 즉시 큐시트를 공유하는 QR 코드 & 원클릭 링크 모달
 */
export function openStageShareModal(session, songs = [], qrLibraryTried = false) {
  if (!session) return;
  // QR 라이브러리는 앱이 뜬 뒤 받는다. 아직이면 받은 다음 연다 (실패해도 링크 공유는 되도록 한 번만 시도).
  if (!qrLibraryTried && typeof globalThis.qrcode !== 'function') {
    loadQrLibrary().then(() => openStageShareModal(session, songs, true));
    return;
  }
  const existing = document.getElementById('stage-share-dialog');
  if (existing) existing.remove();

  const shareUrl = buildStageShareUrl(session);
  const qrSrc = qrDataUrl(shareUrl);

  const dialog = el('dialog', {
    id: 'stage-share-dialog',
    class: 'stage-modal-dialog',
    'aria-labelledby': 'stage-share-modal-title'
  });

  const header = el('div', { class: 'stage-modal-header' },
    el('div', {},
      el('h3', { id: 'stage-share-modal-title', text: '📱 무대 큐시트 QR & 원클릭 링크 공유' }),
      el('p', { style: 'font-size: 13px; color: var(--muted); margin-top: 4px;', text: '단원들이 카메라로 스캔하거나 링크를 열면 이 큐시트가 즉시 무대 모드로 열립니다.' })
    ),
    button('✕', () => dialog.close(), 'icon-button', null, { 'aria-label': '닫기' })
  );

  const qrImg = qrSrc ? el('img', {
    src: qrSrc,
    alt: `${session.eventTitle || '무대 큐시트'} 공유 QR 코드`,
    width: 220,
    height: 220,
    style: 'display: block; margin: 0 auto; border-radius: 14px; background: #fff; padding: 10px; box-shadow: 0 6px 20px rgba(0,0,0,0.12);'
  }) : el('p', {
    class: 'notice warning',
    style: 'display: block; text-align: center;',
    text: '큐시트 내용이 많아 QR 한 장에 담을 수 없어요. 아래 링크를 복사해 공유해 주세요.'
  });

  const urlInput = el('input', {
    type: 'text',
    class: 'search-input',
    readonly: true,
    value: shareUrl,
    style: 'font-size: 12px; font-family: ui-monospace, monospace;',
    onclick: () => urlInput.select()
  });

  const copyLinkBtn = button('🔗 공유 링크 복사', async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        toast('🔗 무대 큐시트 원클릭 공유 링크를 복사했습니다!');
        return;
      }
    } catch {}
    urlInput.focus();
    urlInput.select();
    toast('링크가 선택되었습니다. 복사해 공유해 주세요.');
  }, 'button primary small');

  const nativeShareBtn = (typeof navigator !== 'undefined' && typeof navigator.share === 'function')
    ? button('📤 카톡·메시지 공유', async () => {
        try {
          await navigator.share({
            title: `${session.eventTitle || '아카라카 무대 큐시트'} | AcaRaca`,
            text: `🎤 [${session.eventTitle || '아카라카 공연'}] 무대 큐시트 (${session.songs?.length || 0}곡)`,
            url: shareUrl
          });
        } catch (err) {
          if (err?.name !== 'AbortError') toast('공유 창을 열지 못했습니다.');
        }
      }, 'button secondary small')
    : null;

  const offlineScoresBtn = button('📥 악보 오프라인 보관', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    await prefetchStageScoresOffline(session, songs, btn);
    btn.disabled = false;
  }, 'button secondary small');
  const jsonDownloadBtn = button('📄 JSON 파일 저장', () => downloadStageSessionJSON(session), 'button secondary small');
  const printSheetBtn = button('🖨️ A4 큐시트 인쇄', () => {
    dialog.close();
    printStageCueSheet(session, songs);
  }, 'button secondary small');

  const body = el('div', { class: 'stage-modal-body', style: 'text-align: center; display: flex; flex-direction: column; gap: 14px;' },
    el('div', { style: 'padding: 10px 14px; border-radius: 12px; background: var(--surface-alt, rgba(25,77,70,0.06));' },
      el('strong', { style: 'display: block; font-size: 16px;', text: session.eventTitle || '아카라카 공연' }),
      el('span', { style: 'font-size: 12.5px; color: var(--muted);', text: `📅 ${session.date || '일정 미정'} · 📍 ${session.venue || '공연 무대'} · 총 ${session.songs?.length || 0}곡` })
    ),
    qrImg,
    el('div', { style: 'text-align: left; display: flex; flex-direction: column; gap: 6px;' },
      el('label', { style: 'font-size: 12px; font-weight: 700; color: var(--muted);', text: '원클릭 큐시트 접속 주소' }),
      urlInput
    ),
    el('div', { style: 'display: flex; justify-content: center; gap: 8px; flex-wrap: wrap; margin-top: 4px;' },
      copyLinkBtn,
      nativeShareBtn,
      offlineScoresBtn,
      printSheetBtn,
      jsonDownloadBtn,
      button('닫기', () => dialog.close(), 'button ghost small')
    )
  );

  dialog.append(header, body);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * 공연 히스토리 & 보관함 모달 (최신순 정렬)
 */
export function openStageHistoryModal({ songs, onSelectSession }) {
  const existing = document.getElementById('stage-history-dialog');
  if (existing) existing.remove();

  const dialog = el('dialog', {
    id: 'stage-history-dialog',
    class: 'stage-modal-dialog',
    'aria-labelledby': 'stage-history-modal-title'
  });

  const header = el('div', { class: 'stage-modal-header' },
    el('div', {},
      el('h3', { id: 'stage-history-modal-title', text: '📜 공연 히스토리 & 셋리스트 보관함' }),
      el('p', { style: 'font-size: 13px; color: var(--muted); margin-top: 4px;', text: '최신 공연이 항상 상단에 표시됩니다. 과거 공연 셋리스트를 불러와 무대를 시작할 수 있습니다.' })
    ),
    button('✕', () => dialog.close(), 'icon-button', null, { 'aria-label': '닫기' })
  );

  const importInput = el('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const imported = parseImportedStageSession(await file.text());
        const currentHist = getStageHistory().filter((h) => h.id !== imported.id);
        saveStageHistory([imported, ...currentHist]);
        renderHistoryCards();
        toast(`📥 '${imported.eventTitle}' 큐시트(${imported.songs.length}곡)를 가져왔습니다.`);
      } catch (err) {
        toast(`큐시트 파일 가져오기 오류: ${err.message}`);
      } finally {
        e.target.value = '';
      }
    }
  });

  const importBtn = button('📥 큐시트 가져오기', () => importInput.click(), 'button secondary small');

  const newBtn = button('+ 새 공연 셋리스트 만들기', () => {
    promptStagePassword({
      actionName: '새 공연 셋리스트 생성',
      onSuccess: () => {
        const newSession = createNewStageSession('새 아카라카 공연');
        dialog.close();
        if (typeof onSelectSession === 'function') onSelectSession(newSession);
      }
    });
  }, 'button primary small');

  const topBar = el('div', { style: 'display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 14px;' },
    el('strong', { text: '역대 공연 목록' }),
    el('div', { style: 'display: flex; gap: 8px; flex-wrap: wrap;' }, importInput, importBtn, newBtn)
  );

  const historyContainer = el('div', { class: 'stage-history-list' });

  function renderHistoryCards() {
    historyContainer.replaceChildren();
    const history = getStageHistory();

    if (!history.length) {
      historyContainer.append(el('p', { style: 'text-align: center; color: var(--muted); padding: 30px;', text: '저장된 공연 히스토리가 없습니다.' }));
      return;
    }

    history.forEach((item) => {
      const card = el('article', { class: 'stage-history-card' });

      const top = el('div', { class: 'stage-history-top' },
        el('div', {},
          el('h4', { class: 'stage-history-title', text: item.eventTitle || '아카라카 공연' }),
          el('div', { class: 'stage-history-date', text: `📅 ${item.date || ''} · 📍 ${item.venue || '공연장'}` })
        ),
        el('span', { class: 'stage-hero-badge', text: `${item.songs?.length || 0}곡` })
      );

      const songsRow = el('div', { class: 'stage-history-songs-row' },
        (item.songs || []).map((s, i) => el('span', { class: 'stage-history-song-tag', text: `${i + 1}. ${s.title}` }))
      );

      const loadBtn = button('무대 큐시트 시작', () => {
        dialog.close();
        if (typeof onSelectSession === 'function') onSelectSession(item);
      }, 'button primary small', 'play');

      const shareItemBtn = button('📱 QR·공유', () => openStageShareModal(item, songs), 'button secondary small');

      const cloneBtn = button('📋 복제', () => {
        promptStagePassword({
          actionName: `'${item.eventTitle}' 셋리스트 복제`,
          onSuccess: () => {
            const cloned = JSON.parse(JSON.stringify(item));
            cloned.id = `stage-${Date.now()}`;
            cloned.eventTitle = `${item.eventTitle} (복사본)`;
            cloned.date = localDateString(new Date(), '.');
            cloned.updatedAt = Date.now();
            const currentHist = getStageHistory();
            saveStageHistory([cloned, ...currentHist]);
            toast('셋리스트가 복제되었습니다.');
            renderHistoryCards();
          }
        });
      }, 'button secondary small');

      const deleteBtn = button('🗑️', () => {
        promptStagePassword({
          actionName: `'${item.eventTitle}' 공연 기록 삭제`,
          onSuccess: () => {
            if (confirm(`'${item.eventTitle}' 공연 기록을 완전히 삭제하시겠습니까?`)) {
              deleteStageHistoryItem(item.id);
              toast('공연 기록이 삭제되었습니다.');
              renderHistoryCards();
            }
          }
        });
      }, 'button secondary small icon-only', null, { title: '공연 기록 삭제' });

      const actions = el('div', { class: 'stage-history-actions' }, loadBtn, cloneBtn, deleteBtn);
      actions.insertBefore(shareItemBtn, cloneBtn);

      card.append(top, songsRow, actions);
      historyContainer.append(card);
    });
  }

  renderHistoryCards();

  const body = el('div', { class: 'stage-modal-body' }, topBar, historyContainer);
  dialog.append(header, body);

  dialog.addEventListener('close', () => {
    dialog.remove();
  });

  document.body.append(dialog);
  dialog.showModal();
}

/**
 * 셋리스트 편집 및 공연 정보 설정 모달
 */
export function openSetlistEditModal({ session, songs, onSaveSession }) {
  const existing = document.getElementById('stage-setlist-dialog');
  if (existing) existing.remove();

  const draft = JSON.parse(JSON.stringify(session));

  const dialog = el('dialog', {
    id: 'stage-setlist-dialog',
    class: 'stage-modal-dialog',
    'aria-labelledby': 'stage-setlist-modal-title'
  });

  const header = el('div', { class: 'stage-modal-header' },
    el('h3', { id: 'stage-setlist-modal-title', text: '⚙️ 셋리스트 편집 및 공연 정보' }),
    button('✕', () => dialog.close(), 'icon-button', null, { 'aria-label': '닫기' })
  );

  // Form Fields
  const preventEnter = (e) => { if (e.key === 'Enter') e.preventDefault(); };
  const titleInput = el('input', { type: 'text', class: 'search-input', value: draft.eventTitle || '', placeholder: '공연/행사 이름', onkeydown: preventEnter });
  const dateInput = el('input', { type: 'text', class: 'search-input', value: draft.date || '', placeholder: '공연 일자 (예: 2026.10.12)', onkeydown: preventEnter });
  const venueInput = el('input', { type: 'text', class: 'search-input', value: draft.venue || '', placeholder: '공연 장소 (예: 백양콘서트홀)', onkeydown: preventEnter });

  const fieldsGrid = el('div', { class: 'stage-edit-fields-grid' },
    el('label', { style: 'display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600;' }, '행사 이름', titleInput),
    el('label', { style: 'display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600;' }, '공연 일자', dateInput),
    el('label', { style: 'display: flex; flex-direction: column; gap: 4px; font-size: 13px; font-weight: 600; grid-column: span 2;' }, '공연 장소', venueInput)
  );

  const allAvailableSongs = [...songs];
  for (const extra of Object.values(STAGE_EXTRA_SONG_METADATA)) {
    if (!allAvailableSongs.some(s => s.id === extra.id)) {
      allAvailableSongs.push(extra);
    }
  }

  // Song Adder Dropdown
  const songSelect = el('select', { class: 'search-input', style: 'flex: 1;' },
    allAvailableSongs.map(s => el('option', { value: s.id, text: `${s.title} (${s.arrangement || s.category || ''})` }))
  );

  const addSongBtn = button('+ 곡 추가', () => {
    const selectedId = songSelect.value;
    const selectedSong = allAvailableSongs.find(s => s.id === selectedId);
    if (selectedSong) {
      draft.songs.push({
        songId: selectedSong.id,
        title: selectedSong.title,
        note: ''
      });
      renderSongList();
    }
  }, 'button secondary small');

  const addRow = el('div', { style: 'display: flex; gap: 8px; margin: 12px 0;' }, songSelect, addSongBtn);

  // Songs list
  const listContainer = el('div', { class: 'stage-edit-list' });

  function renderSongList() {
    listContainer.replaceChildren();
    if (!draft.songs.length) {
      listContainer.append(el('p', { style: 'color: var(--muted); text-align: center; padding: 20px;', text: '등록된 곡이 없습니다. 위에서 곡을 추가해 주세요.' }));
      return;
    }

    draft.songs.forEach((s, idx) => {
      const row = el('div', { class: 'stage-edit-item' });

      const left = el('div', { class: 'stage-edit-item-left' },
        el('span', { class: 'stage-edit-num', text: `${idx + 1}` }),
        el('span', { class: 'stage-edit-name', text: s.title })
      );

      const noteInput = el('input', {
        type: 'text',
        class: 'search-input small',
        placeholder: '메모 (오프닝, 앙코르 등)',
        value: s.note || '',
        style: 'max-width: 140px; padding: 4px 8px; font-size: 12px;',
        oninput: (e) => { s.note = e.target.value; }
      });

      const upBtn = button('▲', () => {
        if (idx > 0) {
          const temp = draft.songs[idx - 1];
          draft.songs[idx - 1] = draft.songs[idx];
          draft.songs[idx] = temp;
          renderSongList();
        }
      }, 'button secondary small icon-only', null, { disabled: idx === 0, title: '위로 이동' });

      const downBtn = button('▼', () => {
        if (idx < draft.songs.length - 1) {
          const temp = draft.songs[idx + 1];
          draft.songs[idx + 1] = draft.songs[idx];
          draft.songs[idx] = temp;
          renderSongList();
        }
      }, 'button secondary small icon-only', null, { disabled: idx === draft.songs.length - 1, title: '아래로 이동' });

      const delBtn = button('🗑️', () => {
        draft.songs.splice(idx, 1);
        renderSongList();
      }, 'button secondary small icon-only danger', null, { title: '이 곡 삭제' });

      const actions = el('div', { class: 'stage-edit-actions' }, noteInput, upBtn, downBtn, delBtn);

      row.append(left, actions);
      listContainer.append(row);
    });
  }

  renderSongList();

  const importDraftInput = el('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const imported = parseImportedStageSession(await file.text());
        draft.eventTitle = imported.eventTitle;
        draft.date = imported.date;
        draft.venue = imported.venue;
        draft.songs = imported.songs;
        titleInput.value = draft.eventTitle;
        dateInput.value = draft.date;
        venueInput.value = draft.venue;
        renderSongList();
        toast(`📥 '${draft.eventTitle}' 큐시트(${draft.songs.length}곡)를 불러왔습니다. '저장 및 큐시트 적용'을 눌러 확정하세요.`);
      } catch (err) {
        toast(`큐시트 파일 가져오기 오류: ${err.message}`);
      } finally {
        e.target.value = '';
      }
    }
  });

  const shareDraftBtn = button('📱 QR·링크 공유', () => {
    draft.eventTitle = titleInput.value.trim() || '아카라카 공연';
    draft.date = dateInput.value.trim();
    draft.venue = venueInput.value.trim();
    openStageShareModal(draft);
  }, 'button secondary small');

  const exportDraftBtn = button('📤 큐시트 내보내기', () => {
    draft.eventTitle = titleInput.value.trim() || '아카라카 공연';
    draft.date = dateInput.value.trim();
    draft.venue = venueInput.value.trim();
    downloadStageSessionJSON(draft);
  }, 'button secondary small');

  const importDraftBtn = button('📥 큐시트 가져오기', () => importDraftInput.click(), 'button secondary small');

  const footerActions = el('div', { style: 'display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 16px;' },
    el('div', { style: 'display: flex; gap: 8px; flex-wrap: wrap;' }, importDraftInput, shareDraftBtn, exportDraftBtn, importDraftBtn),
    el('div', { style: 'display: flex; gap: 8px; flex-wrap: wrap;' },
      button('취소', () => dialog.close(), 'button secondary small'),
      button('저장 및 큐시트 적용', () => {
        draft.eventTitle = titleInput.value.trim() || '아카라카 공연';
        draft.date = dateInput.value.trim();
        draft.venue = venueInput.value.trim();
        draft.currentIndex = Math.max(0, Math.min(draft.currentIndex || 0, Math.max(0, draft.songs.length - 1)));
        dialog.close();
        if (typeof onSaveSession === 'function') onSaveSession(draft);
        toast('셋리스트가 저장되었습니다.');
      }, 'button primary small')
    )
  );

  const body = el('div', { class: 'stage-modal-body' },
    fieldsGrid,
    el('strong', { text: '곡 순서 셋리스트 (순서 변경 / 삭제)' }),
    addRow,
    listContainer,
    footerActions
  );

  dialog.append(header, body);

  dialog.addEventListener('close', () => {
    dialog.remove();
  });

  document.body.append(dialog);
  dialog.showModal();
}

/**
 * 무대 큐시트에서 곡별 아카라카 연습실 영상 및 파트별 영상을 즉시 재생하는 팝업 모달
 */
export function openSongPracticeVideoModal({ song, songs, navigate }) {
  if (!song) return;
  const songId = song.songId || song.id || '';
  const fullSong = resolveSongData(songs, songId, song.title || '');
  const targetId = fullSong?.id || songId;

  // 상세 페이지로 바로 이동 (사용자 요구사항 반영)
  if (typeof navigate === 'function' && targetId) {
    stopPitch(true);
    cleanupStageLive();
    navigate({ song: targetId });
    return;
  }

  const songTitle = fullSong.title || song.title || '곡명 미지정';
  // 조바꿈 표시 도우미 (무대 화면 안에만 있던 것을 이 팝업에서도 쓸 수 있게 따로 둔다)
  const getItemTranspose = (it) => resolveStageItemTranspose(it, readStorage('song_transpositions', {}));
  const formatTransposeTag = (semi) => (semi === 0 ? '원키' : semi > 0 ? `♯ +${semi}` : `♭ ${semi}`);

  const existing = document.getElementById('stage-practice-video-dialog');
  if (existing) {
    existing.close();
    existing.remove();
  }

  const dialog = el('dialog', {
    id: 'stage-practice-video-dialog',
    class: 'stage-modal-dialog stage-practice-video-modal',
    'aria-labelledby': 'stage-practice-video-title'
  });

  const closeBtn = el('button', {
    type: 'button',
    class: 'dialog-close-x',
    'aria-label': '닫기',
    onclick: () => dialog.close()
  }, '✕');

  const categoryBadge = fullSong.category ? el('span', { class: 'stage-hero-badge', text: fullSong.category }) : null;
  const rawKeyStr = fullSong.musicalKey || fullSong.startingPitches?.key;
  const modalSemi = getItemTranspose(song);
  const keyStr = rawKeyStr
    ? (modalSemi !== 0 ? `${transposeMusicalKey(rawKeyStr, modalSemi)} (${formatTransposeTag(modalSemi)})` : rawKeyStr)
    : (modalSemi !== 0 ? formatTransposeTag(modalSemi) : '');
  const keyBadge = keyStr ? el('span', { class: 'stage-key-badge', text: `Key: ${keyStr}` }) : null;

  const header = el('div', { class: 'stage-modal-header' },
    el('div', { style: 'flex: 1; min-width: 0;' },
      el('div', { style: 'display: flex; gap: 6px; align-items: center; margin-bottom: 6px; flex-wrap: wrap;' },
        el('span', { class: 'badge', style: 'background: rgba(45, 212, 191, 0.2); color: #2dd4bf; border-color: rgba(45, 212, 191, 0.4);', text: '🎬 아카라카 연습실 영상' }),
        categoryBadge,
        keyBadge
      ),
      el('h3', { id: 'stage-practice-video-title', text: songTitle }),
      fullSong.artist ? el('p', { style: 'margin: 4px 0 0; font-size: 13px; color: var(--muted);', text: `${fullSong.artist} · ${fullSong.arrangement || '아카펠라'}` }) : null
    ),
    closeBtn
  );

  const partLabels = {
    full: '전체 합창 영상',
    lead: '리드 (Lead)',
    soprano: '소프라노 (Soprano)',
    alto: '알토 (Alto)',
    tenor: '테너 (Tenor)',
    baritone: '바리톤 (Baritone)',
    bass: '베이스 (Bass)',
    vp: '보컬퍼커션 (VP)',
    part1: '1번 파트',
    part2: '2번 파트',
    part3: '3번 파트',
    part4: '4번 파트',
    part5: '5번 파트',
    part6: '6번 파트',
    part7: '7번 파트'
  };

  const videoEntries = [];
  if (fullSong && fullSong.videos && typeof fullSong.videos === 'object') {
    for (const [key, vData] of Object.entries(fullSong.videos)) {
      if (!vData) continue;
      const url = typeof vData === 'string' ? vData : vData.url;
      if (url && typeof url === 'string' && url.trim().length > 0) {
        videoEntries.push({
          key,
          label: partLabels[key] || key.toUpperCase(),
          url: url.trim()
        });
      }
    }
  }

  let activePlayer = null;
  const playerHost = el('div', { class: 'stage-practice-player-host' });

  function mountActiveVideo(videoItem) {
    if (activePlayer) {
      try { activePlayer.destroy?.(); } catch {}
      activePlayer = null;
    }
    if (videoItem && videoItem.url) {
      activePlayer = createPlayer(playerHost, videoItem.url, `${songTitle} - ${videoItem.label}`);
    } else {
      const query = encodeURIComponent(`아카펠라 ${songTitle} ${fullSong?.artist || ''}`);
      const ytSearchUrl = `https://www.youtube.com/results?search_query=${query}`;
      playerHost.replaceChildren(
        el('div', { class: 'stage-video-empty-state', style: 'padding: 28px 16px; text-align: center; background: rgba(0,0,0,0.3); border-radius: 12px; border: 1px dashed rgba(255,255,255,0.15);' },
          el('p', { style: 'font-size: 15px; font-weight: 700; color: #f1f5f9; margin-bottom: 8px;', text: '등록된 공식 연습실 영상이 없습니다' }),
          el('p', { style: 'font-size: 12.5px; color: #94a3b8; margin-bottom: 16px;', text: 'YouTube에서 해당 곡의 다양한 아카펠라 영상을 직접 검색해 보실 수 있습니다.' }),
          el('a', {
            href: ytSearchUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            class: 'button secondary small',
            text: 'YouTube에서 영상 검색하기 ↗'
          })
        )
      );
    }
  }

  const partSelectorBar = el('div', { class: 'stage-video-part-bar' });
  if (videoEntries.length > 1) {
    videoEntries.forEach((vItem, i) => {
      const partBtn = button(vItem.label, () => {
        mountActiveVideo(vItem);
        partSelectorBar.querySelectorAll('.stage-video-part-chip').forEach(b => b.classList.remove('active'));
        partBtn.classList.add('active');
      }, `stage-video-part-chip${i === 0 ? ' active' : ''}`);
      partSelectorBar.append(partBtn);
    });
  }

  mountActiveVideo(videoEntries[0] || null);

  const footerActions = el('div', { class: 'stage-video-modal-footer' });

  const gotoPracticeRoomBtn = button('아카라카 연습실 상세 페이지로 이동 ↗', () => {
    dialog.close();
    if (typeof navigate === 'function' && fullSong.id) {
      navigate({ song: fullSong.id });
    }
  }, 'button primary small', 'arrow', { title: '악보 창고, 가사 및 전체 파트 연습 페이지로 이동' });

  const dismissBtn = button('닫기', () => dialog.close(), 'button secondary small');

  footerActions.append(gotoPracticeRoomBtn, dismissBtn);

  const body = el('div', { class: 'stage-modal-body' },
    partSelectorBar.children.length ? partSelectorBar : null,
    playerHost,
    footerActions
  );

  dialog.append(header, body);
  document.body.append(dialog);
  dialog.showModal();

  dialog.addEventListener('close', () => {
    if (activePlayer) {
      try { activePlayer.destroy?.(); } catch {}
      activePlayer = null;
    }
    dialog.remove();
  });
}
