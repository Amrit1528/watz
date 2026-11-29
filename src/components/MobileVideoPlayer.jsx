import { useEffect, useRef } from "react";
import Hls from "hls.js";

// Native HTML5 video player used on Android/iOS for direct MP4/HLS streams.
// Restores the saved position on load and reports progress so the app can
// persist it across restarts.
export default function MobileVideoPlayer({
  src,
  startTime = 0,
  poster,
  onProgress,
  videoRef: externalRef,
}) {
  const internalRef = useRef(null);
  const videoRef = externalRef || internalRef;
  const hlsRef = useRef(null);
  const onProgressRef = useRef(onProgress);
  useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;

    const isHls = /\.m3u8?(\?|$)/i.test(src) || src.includes("m3u8");
    let hls = null;

    if (isHls && video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
    } else if (isHls && Hls.isSupported()) {
      hls = new Hls({ enableWorker: true });
      hls.loadSource(src);
      hls.attachMedia(video);
      hlsRef.current = hls;
    } else {
      video.src = src;
    }

    const restore = () => {
      if (startTime > 0 && isFinite(video.duration) && video.duration > 0) {
        try { video.currentTime = Math.min(startTime, video.duration - 1); } catch {}
      }
    };
    video.addEventListener("loadedmetadata", restore);
    video.addEventListener("canplay", restore);
    video.addEventListener("durationchange", restore);

    const report = () => {
      if (!isFinite(video.duration) || video.duration <= 0) return;
      onProgressRef.current?.(Math.floor(video.currentTime), Math.floor(video.duration));
    };
    video.addEventListener("timeupdate", report);
    video.addEventListener("pause", report);

    // Ensure audio is enabled by default (not muted) when playback starts.
    try { video.muted = false; video.volume = 1; } catch {}
    video.play().catch(() => {});

    return () => {
      // Flush the latest position so playback can resume where it stopped.
      try {
        if (isFinite(video.duration) && video.duration > 0) {
          onProgressRef.current?.(Math.floor(video.currentTime), Math.floor(video.duration));
        }
      } catch {}
      video.removeEventListener("loadedmetadata", restore);
      video.removeEventListener("canplay", restore);
      video.removeEventListener("durationchange", restore);
      video.removeEventListener("timeupdate", report);
      video.removeEventListener("pause", report);
      if (hls) hls.destroy();
      hlsRef.current = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [src, startTime]);

  return (
    <video
      ref={videoRef}
      poster={poster}
      controls
      playsInline
      autoPlay
      muted={false}
      preload="auto"
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        background: "#000",
      }}
    />
  );
}
