import { useState, useRef, useCallback, useEffect } from 'react';
import { Mode, Settings, CapturedResult } from '../types';
import { captureVideoFrame, compositeFinalImage } from '../utils/canvasComposite';
import { CSS_FILTERS } from '../utils/filters';
import { drawFrame } from '../utils/frames';
import { canvasToBlob } from '../utils/exportPng';
import { createGifFromFrames } from '../utils/exportGif';
import { printCanvas } from '../utils/printJob';
import { getCustomFrameFor } from '../context/SettingsContext';

interface UseCaptureEngineProps {
  settings: Settings;
  onResultReady: (result: CapturedResult) => void;
}

export const useCaptureEngine = ({ settings, onResultReady }: UseCaptureEngineProps) => {
  const [isCapturing, setIsCapturing] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [currentFrameIndex, setCurrentFrameIndex] = useState(0);
  const [totalFrames, setTotalFrames] = useState(1);
  const [flash, setFlash] = useState(false);

  const abortRef = useRef(false);
  const timedIntervalRef = useRef<number | null>(null);
  const timedBusyRef = useRef(false);

  useEffect(() => {
    return () => {
      abortRef.current = true;
      if (timedIntervalRef.current) {
        clearInterval(timedIntervalRef.current);
        timedIntervalRef.current = null;
      }
    };
  }, []);

  const triggerFlash = () => {
    setFlash(true);
    setTimeout(() => setFlash(false), 120);
  };

  const waitCountdown = async (seconds: number): Promise<boolean> => {
    if (seconds <= 0) return true;
    for (let i = seconds; i > 0; i--) {
      if (abortRef.current) return false;
      setCountdown(i);
      await new Promise((res) => setTimeout(res, 1000));
    }
    setCountdown(null);
    return !abortRef.current;
  };

  const cancelCapture = useCallback(() => {
    abortRef.current = true;
    if (timedIntervalRef.current) {
      clearInterval(timedIntervalRef.current);
      timedIntervalRef.current = null;
    }
    setIsCapturing(false);
    setCountdown(null);
  }, []);

  const startCapture = useCallback(
    async (video: HTMLVideoElement, modeOverride?: Mode) => {
      const mode = modeOverride || settings.capture.defaultMode;
      const layout = settings.capture.modeLayouts[mode] || 'standard';
      const customFrameUrl = getCustomFrameFor(settings.capture, mode, layout);
      const isMirrored = settings.camera.mirrored;

      abortRef.current = false;
      setIsCapturing(true);

      const count =
        mode === 'single'
          ? 1
          : mode === 'strip4' || mode === 'booth' || mode === 'grid2x2'
            ? 4
            : mode === 'grid3x3'
              ? 9
              : mode === 'burst'
                ? settings.capture.burstCount
                : 1;

      setTotalFrames(count);
      setCurrentFrameIndex(0);

      try {
        if (mode === 'gif') {
          // GIF capture sequence
          const ok = await waitCountdown(settings.camera.countdown);
          if (!ok) return;

          const fps = settings.capture.gifFps;
          const duration = settings.capture.gifDuration;
          const frameCount = fps * duration;
          const intervalMs = Math.round(1000 / fps);

          setTotalFrames(frameCount);
          const rawFrames: HTMLCanvasElement[] = [];

          for (let i = 0; i < frameCount; i++) {
            if (abortRef.current) return;
            setCurrentFrameIndex(i + 1);
            const frame = captureVideoFrame(video, isMirrored);
            rawFrames.push(frame);
            await new Promise((res) => setTimeout(res, intervalMs));
          }

          let filterStr = CSS_FILTERS[settings.capture.filter] || 'none';
          if (settings.print.colorMode === 'grayscale' && !filterStr.includes('grayscale')) {
            filterStr = filterStr === 'none' ? 'grayscale(100%)' : `${filterStr} grayscale(100%)`;
          }

          const gifFrames: HTMLCanvasElement[] = [];
          const hasFilter = filterStr !== 'none';
          const hasFrameOverlay = Boolean(customFrameUrl) || settings.capture.framePreset !== 'none';

          if (hasFilter || hasFrameOverlay) {
            for (const raw of rawFrames) {
              const processed = document.createElement('canvas');
              processed.width = raw.width;
              processed.height = raw.height;
              const pCtx = processed.getContext('2d')!;
              pCtx.save();
              pCtx.filter = filterStr;
              pCtx.drawImage(raw, 0, 0);
              pCtx.restore();
              if (hasFrameOverlay) {
                await drawFrame(pCtx, raw.width, raw.height, settings.capture.framePreset, customFrameUrl);
              }
              gifFrames.push(processed);
            }
          } else {
            gifFrames.push(...rawFrames);
          }

          const gifBlob = createGifFromFrames(gifFrames, {
            fps: settings.capture.gifFps,
            width: 480,
          });

          const dataUrl = URL.createObjectURL(gifBlob);
          onResultReady({
            type: 'gif',
            dataUrl,
            blob: gifBlob,
            frames: gifFrames.slice(0, 4).map((c) => c.toDataURL('image/jpeg', 0.6)),
            mode,
            layout,
            timestamp: Date.now(),
          });
          return;
        }

        if (mode === 'timed') {
          // Continuous timed shots until canceled
          const ok = await waitCountdown(settings.camera.countdown);
          if (!ok) return;

          const takeTimedShot = async () => {
            if (abortRef.current || timedBusyRef.current) return;
            timedBusyRef.current = true;
            try {
              triggerFlash();
              const frame = captureVideoFrame(video, isMirrored);
              const comp = await compositeFinalImage([frame], 'single', {
                filter: settings.capture.filter,
                framePreset: settings.capture.framePreset,
                customFrameUrl,
                watermark: settings.output.watermark,
                watermarkPosition: settings.output.watermarkPosition,
                layout,
                colorMode: settings.print.colorMode,
                mirrored: isMirrored,
              });
              if (abortRef.current) return;
              const blob = await canvasToBlob(comp, settings.output.pngQuality);
              onResultReady({
                type: 'image',
                dataUrl: comp.toDataURL('image/png'),
                blob,
                frames: [frame.toDataURL('image/jpeg', 0.7)],
                mode,
                layout,
                timestamp: Date.now(),
              });
              if (settings.print.autoPrint) {
                await printCanvas(comp, {
                  paperSize: settings.print.paperSize,
                  colorMode: settings.print.colorMode,
                  copies: settings.print.copies,
                });
              }
            } finally {
              timedBusyRef.current = false;
            }
          };

          await takeTimedShot();
          if (abortRef.current) return;
          timedIntervalRef.current = window.setInterval(
            takeTimedShot,
            settings.capture.timedInterval * 1000
          );
          return;
        }

        // Single, Strip4, Booth, Grids, Burst
        const capturedFrames: HTMLCanvasElement[] = [];

        for (let i = 0; i < count; i++) {
          if (abortRef.current) return;
          setCurrentFrameIndex(i + 1);

          // For 'booth' mode: countdown before EVERY shot!
          // For other modes: countdown only before the FIRST shot.
          if (mode === 'booth' || i === 0) {
            const ok = await waitCountdown(settings.camera.countdown);
            if (!ok) return;
          } else if (mode === 'burst') {
            await new Promise((res) => setTimeout(res, 250));
          } else {
            // Strip / grid inter-frame interval
            await new Promise((res) => setTimeout(res, 800));
          }

          triggerFlash();
          const frame = captureVideoFrame(video, isMirrored);
          capturedFrames.push(frame);
        }

        // Composite final image
        const finalCanvas = await compositeFinalImage(capturedFrames, mode, {
          filter: settings.capture.filter,
          framePreset: settings.capture.framePreset,
          customFrameUrl,
          watermark: settings.output.watermark,
          watermarkPosition: settings.output.watermarkPosition,
          layout,
          colorMode: settings.print.colorMode,
          mirrored: isMirrored,
        });

        const blob = await canvasToBlob(finalCanvas, settings.output.pngQuality);
        const dataUrl = finalCanvas.toDataURL('image/png');

        onResultReady({
          type: 'image',
          dataUrl,
          blob,
          frames: capturedFrames.map((c) => c.toDataURL('image/jpeg', 0.7)),
          mode,
          layout,
          timestamp: Date.now(),
        });

        // Auto print if enabled
        if (settings.print.autoPrint) {
          await printCanvas(finalCanvas, {
            paperSize: settings.print.paperSize,
            colorMode: settings.print.colorMode,
            copies: settings.print.copies,
          });
        }
      } catch (err) {
        console.error('Capture engine error:', err);
      } finally {
        if (!timedIntervalRef.current) {
          setIsCapturing(false);
          setCountdown(null);
        }
      }
    },
    [settings, onResultReady]
  );

  return {
    isCapturing,
    countdown,
    currentFrameIndex,
    totalFrames,
    flash,
    startCapture,
    cancelCapture,
  };
};
