// True when running inside the Capacitor Android/iOS WebView rather than
// Electron or a desktop browser.
export const IS_MOBILE =
  typeof window !== "undefined" &&
  (!!window.Capacitor || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));

// Android TV / Google TV / Fire TV detection. These devices run the Android
// WebView but expose no touch screen, so they are treated like mobile for
// orientation/fullscreen handling while getting TV-specific (10-foot) styling.
export const IS_TV =
  typeof window !== "undefined" &&
  IS_MOBILE &&
  (
    !("ontouchstart" in window) ||
    (navigator.maxTouchPoints || 0) === 0 ||
    /TV|GoogleTV|FireTV|AndroidTV|SmartTV|AFT/i.test(navigator.userAgent)
  );

const viteEnv = typeof import.meta !== "undefined" ? import.meta.env : undefined;

// The Android APK hides Settings/Downloads/external links and provisions a TMDB
// key automatically. Windows builds made with VITE_APK_FEATURES=1 mirror that
// same feature set while still using the Electron player.
export const IS_APK_MODE =
  IS_MOBILE || viteEnv?.VITE_APK_FEATURES === "1";
