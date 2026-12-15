import { useState, useEffect, useRef, useCallback } from 'react';
import { Resolution } from '../types';

interface UseCameraProps {
  deviceId: string;
  resolution: Resolution;
  mirrored?: boolean;
  onDeviceSelect?: (deviceId: string) => void;
}

const RES_MAP: Record<Resolution, { width: number; height: number }> = {
  '480p': { width: 640, height: 480 },
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
};

export const useCamera = ({ deviceId, resolution, onDeviceSelect }: UseCameraProps) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const onDeviceSelectRef = useRef(onDeviceSelect);
  const activeDeviceIdRef = useRef<string>(deviceId);
  const requestIdRef = useRef(0);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string>(deviceId);
  const [restartTrigger, setRestartTrigger] = useState(0);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isAutoplayBlocked, setIsAutoplayBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onDeviceSelectRef.current = onDeviceSelect;
  }, [onDeviceSelect]);

  useEffect(() => {
    activeDeviceIdRef.current = activeDeviceId;
  }, [activeDeviceId]);

  useEffect(() => {
    if (deviceId !== activeDeviceIdRef.current) {
      activeDeviceIdRef.current = deviceId;
      setActiveDeviceId(deviceId);
      setRestartTrigger((n) => n + 1);
    }
  }, [deviceId]);

  // Enumerate cameras without restarting an already-running stream
  const refreshDevices = useCallback(async (allowAutoSelect = false) => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) {
        return;
      }
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const videoDevs = allDevices.filter((d) => d.kind === 'videoinput');
      setDevices(videoDevs);

      const currentId = activeDeviceIdRef.current;
      const hasCurrent = videoDevs.some((d) => d.deviceId === currentId);

      if (videoDevs.length > 0 && (!currentId || !hasCurrent)) {
        const trackDeviceId = streamRef.current?.getVideoTracks()[0]?.getSettings?.().deviceId;
        const nextId = (trackDeviceId && videoDevs.some((d) => d.deviceId === trackDeviceId))
          ? trackDeviceId
          : videoDevs[0].deviceId;

        if (allowAutoSelect || !hasCurrent) {
          activeDeviceIdRef.current = nextId;
          setActiveDeviceId(nextId);
          onDeviceSelectRef.current?.(nextId);
        }
      }
    } catch (err: unknown) {
      console.warn('Failed to enumerate devices:', err);
    }
  }, []);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.onloadedmetadata = null;
      videoRef.current.onloadeddata = null;
      videoRef.current.oncanplay = null;
      videoRef.current.onplaying = null;
      videoRef.current.srcObject = null;
    }
    setIsStreaming(false);
  }, []);

  const attachStreamToVideo = useCallback((stream: MediaStream) => {
    const video = videoRef.current;
    if (!video) return;

    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', 'true');
    video.setAttribute('webkit-playsinline', 'true');
    video.setAttribute('muted', 'true');
    video.setAttribute('autoplay', 'true');

    const markStreaming = () => {
      if (streamRef.current !== stream) return;
      setIsStreaming(true);
      setIsAutoplayBlocked(false);
    };

    const handlePlayError = (err: unknown) => {
      if (streamRef.current !== stream) return;
      const domErr = err as { name?: string };
      if (domErr?.name === 'AbortError') {
        return;
      }
      console.warn('Camera video play error:', err);
      // Browser blocked autoplay without user gesture
      setIsAutoplayBlocked(true);
    };

    const attemptPlay = () => {
      if (streamRef.current !== stream || !videoRef.current) return;
      videoRef.current.play().then(markStreaming).catch(handlePlayError);
    };

    video.onplaying = markStreaming;
    video.onloadeddata = () => {
      if (videoRef.current && !videoRef.current.paused && videoRef.current.readyState >= 2) {
        markStreaming();
      }
    };
    video.oncanplay = () => {
      if (videoRef.current && !videoRef.current.paused && videoRef.current.readyState >= 2) {
        markStreaming();
      }
    };

    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }

    if (video.readyState >= 2 && !video.paused) {
      markStreaming();
    } else if (video.readyState >= 1) {
      video.onloadedmetadata = null;
      attemptPlay();
    } else {
      video.onloadedmetadata = () => {
        video.onloadedmetadata = null;
        attemptPlay();
      };
    }
  }, []);

  const startStream = useCallback(async () => {
    const currentRequestId = ++requestIdRef.current;
    stopStream();
    setError(null);
    setIsAutoplayBlocked(false);

    if (!navigator.mediaDevices?.getUserMedia) {
      setError(
        !window.isSecureContext
          ? 'Camera requires HTTPS or localhost. Open the app over https:// or http://localhost.'
          : 'Camera API is not supported on this browser or platform.'
      );
      return;
    }

    const { width, height } = RES_MAP[resolution] || RES_MAP['720p'];
    const targetDeviceId = activeDeviceIdRef.current;

    // Flexible constraints with ideal values to prevent OverconstrainedError
    const primaryConstraints: MediaStreamConstraints = {
      audio: false,
      video: {
        ...(targetDeviceId ? { deviceId: { ideal: targetDeviceId } } : { facingMode: 'user' }),
        width: { ideal: width },
        height: { ideal: height },
      },
    };

    let stream: MediaStream | null = null;

    try {
      stream = await navigator.mediaDevices.getUserMedia(primaryConstraints);
    } catch (primaryErr: unknown) {
      console.warn('Primary constraints failed, falling back to basic camera:', primaryErr);
      try {
        // Fallback to basic unconstrained camera request (drop stale deviceId)
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: true,
        });
      } catch (fallbackErr: unknown) {
        if (currentRequestId !== requestIdRef.current) return;
        const e = fallbackErr as Error;
        console.error('All camera attempts failed:', e);
        setError(
          e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError'
            ? 'Camera permission denied. Please allow camera access in browser / OS settings.'
            : e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError'
              ? 'No camera found on this device.'
              : e.name === 'NotReadableError' || e.name === 'TrackStartError'
                ? 'Camera is already in use by another app or failed to start.'
                : `Camera error: ${e.message || 'Unable to start camera feed'}`
        );
        setIsStreaming(false);
        return;
      }
    }

    if (currentRequestId !== requestIdRef.current) {
      stream?.getTracks().forEach((track) => track.stop());
      return;
    }

    if (stream) {
      streamRef.current = stream;
      attachStreamToVideo(stream);
      await refreshDevices(true);
    }
  }, [resolution, refreshDevices, stopStream, attachStreamToVideo]);

  useEffect(() => {
    startStream();
    return () => {
      requestIdRef.current += 1;
      stopStream();
    };
  }, [restartTrigger, resolution, startStream, stopStream]);

  useEffect(() => {
    const handleDeviceChange = () => {
      refreshDevices(false);
    };
    navigator.mediaDevices?.addEventListener('devicechange', handleDeviceChange);
    return () => {
      navigator.mediaDevices?.removeEventListener('devicechange', handleDeviceChange);
    };
  }, [refreshDevices]);

  const switchDevice = useCallback((newDeviceId: string) => {
    if (newDeviceId === activeDeviceIdRef.current) return;
    activeDeviceIdRef.current = newDeviceId;
    setActiveDeviceId(newDeviceId);
    onDeviceSelectRef.current?.(newDeviceId);
    setRestartTrigger((n) => n + 1);
  }, []);

  const resumePlayback = useCallback(() => {
    if (videoRef.current) {
      videoRef.current.play().then(() => {
        setIsStreaming(true);
        setIsAutoplayBlocked(false);
      }).catch((err) => {
        console.warn('Manual resume playback error:', err);
      });
    }
  }, []);

  return {
    videoRef,
    devices,
    activeDeviceId,
    isStreaming,
    isAutoplayBlocked,
    error,
    refreshDevices,
    switchDevice,
    restartStream: startStream,
    resumePlayback,
  };
};
