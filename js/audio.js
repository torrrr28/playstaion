/**
 * PS Lounge Manager — Web Audio API Chime Engine
 * 100% offline synthesized alerts (zero external sound files or URLs).
 */
(function (global) {
  'use strict';

  const PSL = (global.PSL = global.PSL || {});

  let audioCtx = null;
  let muted = false;

  function ensureContext() {
    if (muted) return null;
    const AudioContextClass = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioCtx) {
      audioCtx = new AudioContextClass();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone(ctx, { freq, startOffset = 0, duration = 0.25, gainPeak = 0.16, type = 'sine' }) {
    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    // Smooth envelope to avoid clicks/pops
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.03);
  }

  /**
   * Unlocks Web Audio on the first user gesture.
   */
  function unlock() {
    ensureContext();
  }

  function setMuted(isMuted) {
    muted = Boolean(isMuted);
  }

  function isMuted() {
    return muted;
  }

  /**
   * Warm harmonic 3-note chime played 5 minutes before countdown ends.
   */
  function playFiveMinWarning() {
    const ctx = ensureContext();
    if (!ctx) return false;
    playTone(ctx, { freq: 587.33, startOffset: 0.0, duration: 0.28, gainPeak: 0.14, type: 'triangle' }); // D5
    playTone(ctx, { freq: 783.99, startOffset: 0.18, duration: 0.32, gainPeak: 0.15, type: 'triangle' }); // G5
    playTone(ctx, { freq: 1046.5, startOffset: 0.38, duration: 0.55, gainPeak: 0.14, type: 'sine' });     // C6
    return true;
  }

  /**
   * Clear double-chime played when a countdown reaches 00:00.
   */
  function playTimeUpAlert() {
    const ctx = ensureContext();
    if (!ctx) return false;
    [0, 0.52].forEach((delay) => {
      playTone(ctx, { freq: 880, startOffset: delay, duration: 0.2, gainPeak: 0.16, type: 'triangle' });       // A5
      playTone(ctx, { freq: 659.25, startOffset: delay + 0.18, duration: 0.28, gainPeak: 0.15, type: 'sine' }); // E5
    });
    return true;
  }

  /**
   * Subtle confirmation ping on session start / settle / order add.
   */
  function playSoftChime(kind = 'info') {
    const ctx = ensureContext();
    if (!ctx) return false;
    if (kind === 'success') {
      playTone(ctx, { freq: 523.25, startOffset: 0, duration: 0.16, gainPeak: 0.1, type: 'sine' });
      playTone(ctx, { freq: 783.99, startOffset: 0.1, duration: 0.26, gainPeak: 0.1, type: 'sine' });
    } else {
      playTone(ctx, { freq: 660, startOffset: 0, duration: 0.14, gainPeak: 0.08, type: 'sine' });
    }
    return true;
  }

  PSL.audio = {
    unlock,
    setMuted,
    isMuted,
    playFiveMinWarning,
    playTimeUpAlert,
    playSoftChime
  };
})(window);
