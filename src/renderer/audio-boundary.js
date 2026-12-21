/* 采音边界纯逻辑模块（无 DOM 依赖，可 Node 直接 require 测试）。
 *
 * 职责：
 *  - A4 预热：开始后 3 秒只做观察，不做低音量判定；
 *  - A1 校准：5 秒静音采集噪声底，换算建议开口阈值（丢弃开头 300ms 启动瞬态）；
 *  - A3 低音量判定：仅在 listening 阶段，连续 2 秒「明显高于底噪但远低于开口阈值」
 *    的语音帧才提示，安静环境不会误报；
 *  - 每 100ms 输出一次 meter 数据供探测台 / 提示条展示。
 *
 * 加载后挂 window.AudioBoundary、window.AudioBoundaryMath，同时 module.exports 供测试。
 */
(function (root) {
  'use strict';

  const PCT_SCALE = 320;              // 显示百分比：pct = min(100, rms * 320)
  const FLOOR_MIN_PCT = 0.5;          // 噪声底下限 0.5%
  const THRESHOLD_CAP_PCT = 25;       // 开口阈值上限 25%
  const WARMUP_MS = 3000;             // A4 预热 3 秒
  const CALIBRATE_MS = 5000;          // A1 校准 5 秒
  const CALIBRATE_SKIP_MS = 300;      // 校准丢弃开头 300ms（启动瞬态）
  const LOW_HOLD_MS = 2000;           // A3 连续低电平累计 2 秒
  const LOW_GAP_MS = 400;             // 低电平片段间 >400ms 停顿则重新累计
  const LOW_CLEAR_MS = 300;           // 高于阈值持续 300ms 撤销提示
  const METER_MS = 100;               // 每 100ms 输出一次
  const LOW_FLOOR_MULT = 1.35;        // 说话迹象：高于底噪 1.35 倍
  const LOW_FLOOR_DELTA = 0.0015;     // 或至少高于底噪 0.0015（原始 RMS）
  const LOW_THRESHOLD_MULT = 0.6;     // 低音量：低于阈值 0.6 倍

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  /* 换算 */
  function rmsToPct(rms) {
    return clamp(rms * PCT_SCALE, 0, 100);
  }

  function pctToRms(pct) {
    return pct / PCT_SCALE;
  }

  function computeThresholdPct(floorPct) {
    return Math.min(THRESHOLD_CAP_PCT, Math.max(floorPct * 2.2, floorPct + 6));
  }

  function validCalibration(cal) {
    if (!cal) return null;
    const nums = [cal.floorPct, cal.thresholdPct, cal.floorRms, cal.thresholdRms];
    if (!nums.every((n) => Number.isFinite(Number(n)))) return null;
    if (Number(cal.floorRms) <= 0 || Number(cal.thresholdRms) <= 0) return null;
    return {
      floorPct: Number(cal.floorPct),
      thresholdPct: Number(cal.thresholdPct),
      floorRms: Number(cal.floorRms),
      thresholdRms: Number(cal.thresholdRms),
    };
  }

  class AudioBoundary {
    constructor(handlers) {
      const opts = handlers || {};
      this.onMeter = opts.onMeter || (() => {});
      this.onEvent = opts.onEvent || (() => {});
      this.reset();
    }

    reset() {
      this.started = false;
      this.phase = 'warmup';        // 'warmup' | 'listening' | 'calibrating'
      this.warmupEnd = 0;
      this.calibration = null;
      this.calibStart = 0;
      this.calibSamples = [];
      this.skippedSamples = [];
      this.smoothedPct = null;      // 校准/重置时清空
      this.lowMs = 0;
      this.lowVolume = false;
      this.lastLowAt = 0;
      this.clearMs = 0;
      this.lastAdaptiveNoise = 0;
      // meter 窗口
      this.winStart = 0;
      this.winRmsSum = 0;
      this.winFrames = 0;
      this.winPeak = 0;
    }

    start(options) {
      const opts = options || {};
      const now = Number.isFinite(opts.now) ? opts.now : Date.now();
      this.reset();
      this.started = true;
      this.calibration = validCalibration(opts.calibration);
      this.phase = 'warmup';
      this.warmupEnd = now + WARMUP_MS;
      this.winStart = now;
      this.emit('phase', { phase: this.phase });
    }

    /* 开始一次 5 秒校准；已在校准中返回 false。 */
    beginCalibration(now) {
      if (!this.started || this.phase === 'calibrating') return false;
      const t = Number.isFinite(now) ? now : Date.now();
      this.phase = 'calibrating';
      this.calibStart = t;
      this.calibSamples = [];
      this.skippedSamples = [];
      this.lowMs = 0;
      this.lastLowAt = 0;
      if (this.lowVolume) this._clearLow();
      this.emit('phase', { phase: this.phase });
      return true;
    }

    cancelCalibration() {
      if (this.phase !== 'calibrating') return;
      this.calibSamples = [];
      this.skippedSamples = [];
      this.calibStart = 0;
      this.phase = 'listening';
      this.emit('phase', { phase: this.phase });
      this.emit('normal', {});
    }

    getCalibration() {
      return this.calibration;
    }

    push(frame) {
      if (!this.started) return;
      const f = frame || {};
      const rms = Number.isFinite(f.rms) ? Math.max(0, f.rms) : 0;
      const peak = Number.isFinite(f.peak) ? Math.max(Math.abs(f.peak), rms) : rms;
      const voiceLike = f.voiceLike !== false;
      const frameMs = Number.isFinite(f.frameMs) && f.frameMs > 0 ? f.frameMs : 32;
      const now = Number.isFinite(f.now) ? f.now : Date.now();
      const adaptiveNoise = Number.isFinite(f.adaptiveNoise) ? Math.max(0, f.adaptiveNoise) : 0;
      this.lastAdaptiveNoise = adaptiveNoise;

      // 阶段推进
      if (this.phase === 'warmup' && now >= this.warmupEnd) {
        this.phase = 'listening';
        this.emit('phase', { phase: this.phase });
      }
      if (this.phase === 'calibrating') {
        this._collectCalibration(rms, frameMs, now);
      } else {
        this._judgeLowVolume(rms, voiceLike, frameMs, now, adaptiveNoise);
      }

      // meter 窗口累计
      this.winRmsSum += rms;
      this.winFrames += 1;
      if (peak > this.winPeak) this.winPeak = peak;
      if (now - this.winStart >= METER_MS) {
        this._emitMeter(now);
      }
    }

    _collectCalibration(rms, frameMs, now) {
      const elapsed = now - this.calibStart;
      if (elapsed < CALIBRATE_SKIP_MS) {
        this.skippedSamples.push(rms); // 丢弃启动瞬态样本（但样本不足时兜底采用）
        return;
      }
      this.calibSamples.push(rms);
      if (elapsed < CALIBRATE_MS) return;
      // 丢弃后样本不足（整个校准期都落在 300ms 跳过窗内）则采用全部样本
      const samples = this.calibSamples.length ? this.calibSamples : this.skippedSamples;
      let mean = 0;
      for (const s of samples) mean += s;
      mean /= samples.length || 1;
      const floorPct = Math.max(FLOOR_MIN_PCT, Math.min(100, rmsToPct(mean)));
      const thresholdPct = computeThresholdPct(floorPct);
      this.calibration = {
        floorPct,
        thresholdPct,
        floorRms: pctToRms(floorPct),
        thresholdRms: pctToRms(thresholdPct),
      };
      this.phase = 'listening';
      this.lowMs = 0;
      this.lastLowAt = 0;
      this.clearMs = 0;
      this.emit('calibrated', this.calibration);
      this.emit('phase', { phase: this.phase });
    }

    /* 当前生效的底噪/阈值（原始 RMS 量纲）。
     * 未校准：底噪取 0.5% 下限与自适应噪声估计的较大值，阈值由底噪换算。 */
    currentLevels(adaptiveNoise) {
      if (this.calibration) {
        return {
          floorRms: this.calibration.floorRms,
          thresholdRms: this.calibration.thresholdRms,
        };
      }
      const floorRms = Math.max(pctToRms(FLOOR_MIN_PCT), adaptiveNoise || 0);
      const thresholdPct = computeThresholdPct(rmsToPct(floorRms));
      return { floorRms, thresholdRms: pctToRms(thresholdPct) };
    }

    _judgeLowVolume(rms, voiceLike, frameMs, now, adaptiveNoise) {
      if (this.phase !== 'listening') {
        this.lowMs = 0;
        if (this.lowVolume) this._clearLow();
        return;
      }
      const levels = this.currentLevels(adaptiveNoise);
      const lowFloor = Math.max(levels.floorRms * LOW_FLOOR_MULT, levels.floorRms + LOW_FLOOR_DELTA);
      const lowCeil = levels.thresholdRms * LOW_THRESHOLD_MULT;
      const isLowVoice = voiceLike && rms > lowFloor && rms < lowCeil;

      if (isLowVoice) {
        if (!this.lowVolume && this.lastLowAt && now - this.lastLowAt > LOW_GAP_MS) this.lowMs = 0;
        this.lowMs += frameMs;
        this.lastLowAt = now;
        if (!this.lowVolume && this.lowMs >= LOW_HOLD_MS) {
          this.lowVolume = true;
          this.clearMs = 0;
          this.emit('low-volume', {});
        }
      } else if (!this.lowVolume) {
        if (this.lastLowAt && now - this.lastLowAt > LOW_GAP_MS) this.lowMs = 0;
      }

      if (this.lowVolume) {
        if (rms >= levels.thresholdRms) {
          this.clearMs += frameMs;
          if (this.clearMs >= LOW_CLEAR_MS) {
            this._clearLow();
          }
        } else {
          this.clearMs = 0;
        }
      }
    }

    _clearLow() {
      this.lowVolume = false;
      this.lowMs = 0;
      this.clearMs = 0;
      this.emit('normal', {});
    }

    _emitMeter(now) {
      const meanRms = this.winFrames ? this.winRmsSum / this.winFrames : 0;
      const curPct = rmsToPct(meanRms);
      this.smoothedPct = this.smoothedPct == null ? curPct : this.smoothedPct * 0.7 + curPct * 0.3;
      const levels = this.currentLevels(this.lastAdaptiveNoise);
      const meter = {
        rms: meanRms,
        peak: this.winPeak,
        rmsPct: this.smoothedPct,
        peakPct: rmsToPct(this.winPeak),
        floorPct: rmsToPct(levels.floorRms),
        thresholdPct: computeThresholdPct(rmsToPct(levels.floorRms)),
        phase: this.phase,
        calibrated: Boolean(this.calibration),
        warmupLeftMs: this.phase === 'warmup' ? Math.max(0, this.warmupEnd - now) : 0,
        calibrateLeftMs: this.phase === 'calibrating'
          ? Math.max(0, this.calibStart + CALIBRATE_MS - now)
          : 0,
        lowVolume: this.lowVolume,
        at: now,
      };
      this.winStart = now;
      this.winRmsSum = 0;
      this.winFrames = 0;
      this.winPeak = 0;
      try {
        this.onMeter(meter);
      } catch (err) {
        // 展示层失败不能影响采集
      }
    }

    emit(type, payload) {
      try {
        this.onEvent({ type, ...(payload || {}) });
      } catch (err) {
        // 展示层失败不能影响采集
      }
    }
  }

  const math = {
    PCT_SCALE,
    FLOOR_MIN_PCT,
    THRESHOLD_CAP_PCT,
    WARMUP_MS,
    CALIBRATE_MS,
    CALIBRATE_SKIP_MS,
    LOW_HOLD_MS,
    LOW_GAP_MS,
    LOW_CLEAR_MS,
    METER_MS,
    LOW_FLOOR_MULT,
    LOW_FLOOR_DELTA,
    LOW_THRESHOLD_MULT,
    rmsToPct,
    pctToRms,
    computeThresholdPct,
    validCalibration,
  };

  const api = { AudioBoundary, math };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AudioBoundary = AudioBoundary;
    root.AudioBoundaryMath = math;
  }
})(typeof window !== 'undefined' ? window : globalThis);