// ── IPC: Player launch, window controls, auto-updater ─────────────────────────

const { ipcMain, shell, app } = require("electron");
const { spawn, spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const https = require("https");
const http = require("http");
const os = require("os");

let _updateAbortController = null;

// ── Trusted release sources for the auto-updater ──────────────────────────────
// Same validation logic applies to every entry below, adding a new source
// means adding a row here, not a new code path.
//
// IMPORTANT: GitHub and Codeberg use completely different asset URL structures:
//   GitHub:   https://github.com/<owner>/<repo>/releases/download/<tag>/<file>
//   Codeberg: https://codeberg.org/attachments/<uuid>
//             (Gitea stores release attachments under /attachments/, not under the repo path)
const TRUSTED_UPDATE_SOURCES = [
  {
    id: "github",
    origin: "https://github.com",
    // Must match the full repo path so an attacker can't use
    // a different repo on github.com to serve a malicious binary.
    pathPrefix: "/truelockmc/madcineama/releases/download/",
    redirectHosts: [
      "github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
    ],
  },
  {
    id: "codeberg",
    origin: "https://codeberg.org",
    // Codeberg (Gitea) release assets are served from /attachments/<uuid>.
    // The UUID is random and unguessable.
    pathPrefix: "/attachments/",
    redirectHosts: ["codeberg.org"],
  },
];

// Returns the matching trusted source for a parsed URL, or null.
function findTrustedUpdateSource(parsedUrl) {
  return (
    TRUSTED_UPDATE_SOURCES.find(
      (s) =>
        parsedUrl.origin === s.origin &&
        parsedUrl.pathname.startsWith(s.pathPrefix),
    ) || null
  );
}

// ── Stream metadata (Referer / UA) remembered per captured m3u8 URL ──────────
// The session hook in index.js records these so "open in external player" can
// send the same headers the embedded player used. Capped to avoid unbounded growth.
const binCache = new Map(); // bare binary name -> resolved path | null
const streamMeta = new Map(); // url -> { referer, origin, userAgent }
const STREAM_META_MAX = 50;
// Header values end up in player command lines / config: strip control chars
// (no header or option injection via CR/LF) and cap the length.
const cleanHeader = (v, max = 4096) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : "";

function hasStreamMeta(url) {
  return streamMeta.has(url);
}

function rememberStreamMeta(url, meta = {}) {
  if (typeof url !== "string" || !url) return;
  if (!streamMeta.has(url) && streamMeta.size >= STREAM_META_MAX) {
    streamMeta.delete(streamMeta.keys().next().value);
  }
  const web = (v) => (/^https?:\/\//i.test(v) ? v : "");
  streamMeta.set(url, {
    referer: web(cleanHeader(meta.referer, 2048)),
    origin: web(cleanHeader(meta.origin, 512)),
    userAgent: cleanHeader(meta.userAgent, 512),
  });
}

const isHttpUrl = (u) => {
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
};

function register(getMainWindow, { writeSecretMigration }) {
  // ── Open file at specific timestamp in mpv / VLC ─────────────────────────

  // Extensions considered safe to pass to an external media player.
  // This also gates the shell.openPath fallback.
  const ALLOWED_MEDIA_EXTENSIONS = new Set([
    ".mp4",
    ".mkv",
    ".avi",
    ".mov",
    ".webm",
    ".m4v",
    ".ts",
    ".m2ts",
    ".m3u8",
  ]);

  const ALLOWED_SUBTITLE_EXTENSIONS = new Set([
    ".srt",
    ".ass",
    ".ssa",
    ".vtt",
    ".sub",
    ".idx",
    ".sup",
  ]);

  // Validate a path: must have an allowed extension and must resolve to a
  // real absolute path (prevents path-traversal tricks like "../../bin/sh").
  const validateMediaPath = (p, allowedExts) => {
    if (typeof p !== "string" || !p) return null;
    const ext = path.extname(p).toLowerCase();
    if (!allowedExts.has(ext)) return null;
    try {
      // fs.realpathSync throws if the file doesn't exist
      const real = fs.realpathSync(p);
      // Re-check extension after resolving symlinks
      if (!allowedExts.has(path.extname(real).toLowerCase())) return null;
      return real;
    } catch {
      return null;
    }
  };

  ipcMain.handle(
    "open-path-at-time",
    (_, { filePath, seconds, subtitlePaths }) => {
      // ── Validate filePath ─────────────────────────────────────────────────
      const safeFilePath = validateMediaPath(
        filePath,
        ALLOWED_MEDIA_EXTENSIONS,
      );
      if (!safeFilePath) return; // silently drop invalid paths

      const sec = Math.floor(seconds || 0);
      const platform = process.platform;

      const resolveBin = (bin) => {
        if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
        const whichCmd = platform === "win32" ? "where" : "which";
        try {
          const result = spawnSync(whichCmd, [bin], { encoding: "utf8" });
          if (result.status === 0 && result.stdout.trim()) {
            return result.stdout.trim().split("\n")[0].trim();
          }
        } catch {}
        return null;
      };

      const tryLaunch = (bin, args) => {
        const resolved = resolveBin(bin);
        if (!resolved) return false;
        try {
          spawn(resolved, args, { detached: true, stdio: "ignore" }).unref();
          return true;
        } catch {
          return false;
        }
      };

      const vlcPaths =
        platform === "win32"
          ? [
              "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
              "C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe",
              "vlc",
            ]
          : platform === "darwin"
            ? ["/Applications/VLC.app/Contents/MacOS/VLC", "vlc"]
            : ["/usr/bin/vlc", "/usr/local/bin/vlc", "/snap/bin/vlc", "vlc"];

      const mpvPaths =
        platform === "win32"
          ? ["mpv", "C:\\Program Files\\mpv\\mpv.exe"]
          : platform === "darwin"
            ? ["/opt/homebrew/bin/mpv", "/usr/local/bin/mpv", "mpv"]
            : ["/usr/bin/mpv", "/usr/local/bin/mpv", "/snap/bin/mpv", "mpv"];

      // ── Validate subtitle paths ───────────────────────────────────────────
      // Each subtitle path is independently validated.
      const subFilePaths = Array.isArray(subtitlePaths)
        ? subtitlePaths
            .map((sp) => (typeof sp === "string" ? sp : sp?.path))
            .map((sp) => validateMediaPath(sp, ALLOWED_SUBTITLE_EXTENSIONS))
            .filter(Boolean)
        : [];
      const mpvSubArgs = subFilePaths.map((p) => `--sub-file=${p}`);
      const vlcSubArgs =
        subFilePaths.length > 0 ? [`--sub-file=${subFilePaths[0]}`] : [];

      if (sec > 0) {
        for (const mpv of mpvPaths) {
          if (tryLaunch(mpv, [`--start=${sec}`, ...mpvSubArgs, safeFilePath]))
            return;
        }
        for (const vlc of vlcPaths) {
          if (
            tryLaunch(vlc, [`--start-time=${sec}`, ...vlcSubArgs, safeFilePath])
          )
            return;
        }
      } else if (mpvSubArgs.length > 0) {
        for (const mpv of mpvPaths) {
          if (tryLaunch(mpv, [...mpvSubArgs, safeFilePath])) return;
        }
        for (const vlc of vlcPaths) {
          if (tryLaunch(vlc, [...vlcSubArgs, safeFilePath])) return;
        }
      }
      shell.openPath(safeFilePath);
    },
  );

  // ── Open a live stream URL (m3u8) in an external player (mpv / VLC) ────────
  ipcMain.handle("open-stream-external", async (_, { url, title, subtitles } = {}) => {
    if (!isHttpUrl(url)) return { ok: false, error: "Invalid stream URL" };

    const platform = process.platform;
    const meta = streamMeta.get(url) || {};
    const safeTitle =
      typeof title === "string" ? title.replace(/[\r\n]/g, " ").slice(0, 200) : "";
    const subUrls = (Array.isArray(subtitles) ? subtitles : [])
      .map((s) => (typeof s === "string" ? s : s?.url))
      .filter(isHttpUrl);

    const resolveBin = (bin) => {
      if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
      if (binCache.has(bin)) return binCache.get(bin);
      try {
        const r = spawnSync(platform === "win32" ? "where" : "which", [bin], {
          encoding: "utf8",
        });
        if (r.status === 0 && r.stdout.trim()) {
          const found = r.stdout.trim().split(/\r?\n/)[0].trim();
          binCache.set(bin, found);
          return found;
        }
      } catch {}
      return null;
    };
    // Launch and wait for a short time.
    // The player's output goes to a log FILE (not a pipe) so it is fully
    // independent of this app: quitting MadCineAma will not close the player
    const tryLaunch = (bin, args) => {
      const resolved = resolveBin(bin);
      if (!resolved) return Promise.resolve(null);
      return new Promise((resolve) => {
        const logPath = path.join(
          os.tmpdir(),
          `madcineama_player_${process.pid}_${Date.now()}.log`,
        );
        let fd = null;
        let done = false;
        const finish = (v) => {
          if (done) return;
          done = true;
          resolve(v);
        };
        const closeFd = () => {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {}
            fd = null;
          }
        };
        const removeLog = () => {
          try {
            fs.unlinkSync(logPath);
          } catch {}
        };
        try {
          fd = fs.openSync(logPath, "a", 0o600);
          const child = spawn(resolved, args, {
            detached: true,
            stdio: ["ignore", fd, fd],
            windowsHide: false,
          });
          child.on("error", () => {
            closeFd();
            removeLog();
            finish(null);
          });
          child.on("exit", (code, signal) => {
            closeFd();
            let text = "";
            try {
              text = fs.readFileSync(logPath, "utf8").slice(-4000);
            } catch {}
            removeLog();
            const lines = text
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean);
            const key = [...lines]
              .reverse()
              .find((l) =>
                /error|failed|forbidden|denied|unable|invalid|unknown option/i.test(l),
              );
            const tail = lines.slice(-3).join(" | ");
            const detail = key && !tail.includes(key) ? `${key} | ${tail}` : tail;
            // After the startup window this only cleans up; finish() is a no-op
            finish({
              failed: true,
              error: `${detail || "No output"} (exit ${code ?? signal})`.slice(0, 400),
            });
          });
          setTimeout(() => {
            if (done) return;
            closeFd(); // the child keeps its own copy of the descriptor
            child.unref();
            finish({ failed: false });
          }, 2500);
        } catch {
          closeFd();
          removeLog();
          finish(null);
        }
      });
    };

    const mpvPaths =
      platform === "win32"
        ? ["mpv", "C:\\Program Files\\mpv\\mpv.exe"]
        : platform === "darwin"
          ? ["/opt/homebrew/bin/mpv", "/usr/local/bin/mpv", "mpv"]
          : ["/usr/bin/mpv", "/usr/local/bin/mpv", "/snap/bin/mpv", "mpv"];
    const vlcPaths =
      platform === "win32"
        ? [
            "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
            "C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe",
            "vlc",
          ]
        : platform === "darwin"
          ? ["/Applications/VLC.app/Contents/MacOS/VLC", "vlc"]
          : ["/usr/bin/vlc", "/usr/local/bin/vlc", "/snap/bin/vlc", "vlc"];

    const mpvArgs = ["--ytdl=no", "--msg-level=all=warn"];
    if (meta.referer) mpvArgs.push(`--referrer=${meta.referer}`);
    if (meta.userAgent) mpvArgs.push(`--user-agent=${meta.userAgent}`);
    if (meta.origin) mpvArgs.push(`--http-header-fields=Origin: ${meta.origin}`);
    if (safeTitle) mpvArgs.push(`--force-media-title=${safeTitle}`);
    subUrls.forEach((u) => mpvArgs.push(`--sub-file=${u}`));
    mpvArgs.push("--", url);

    // VLC cannot load remote subtitle files via CLI, so subtitles are skipped.
    const vlcArgs = [];
    if (meta.referer) vlcArgs.push(`--http-referrer=${meta.referer}`);
    if (meta.userAgent) vlcArgs.push(`--http-user-agent=${meta.userAgent}`);
    if (safeTitle) vlcArgs.push(`--meta-title=${safeTitle}`);
    vlcArgs.push(url);

    let lastError = null;
    for (const bin of mpvPaths) {
      const r = await tryLaunch(bin, mpvArgs);
      if (!r) continue;
      if (!r.failed) return { ok: true, player: "mpv" };
      lastError = r.error;
      break; // mpv exists but failed; the same stream would fail in VLC too
    }
    if (!lastError) {
      for (const bin of vlcPaths) {
        const r = await tryLaunch(bin, vlcArgs);
        if (!r) continue;
        if (!r.failed) return { ok: true, player: "vlc" };
        lastError = r.error;
        break;
      }
    }
    if (lastError) {
      const sent = [
        meta.referer && "Referer",
        meta.origin && "Origin",
        meta.userAgent && "User-Agent",
      ].filter(Boolean);
      return {
        ok: false,
        error: `${lastError} [sent: ${sent.join(", ") || "no captured headers"}]`,
      };
    }
    return {
      ok: false,
      error: "No external player found. Install mpv or VLC and try again.",
    };
  });

  // ── Window controls (custom Windows titlebar) ─────────────────────────────
  ipcMain.handle("window-minimize", () => {
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed()) mw.minimize();
  });

  ipcMain.handle("window-toggle-maximize", () => {
    const mw = getMainWindow();
    if (!mw || mw.isDestroyed()) return;
    if (mw.isMaximized()) mw.unmaximize();
    else mw.maximize();
  });

  ipcMain.handle("window-close", () => {
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed()) mw.close();
  });

  ipcMain.handle("window-is-maximized", () => {
    const mw = getMainWindow();
    return mw ? mw.isMaximized() : false;
  });

  // Push maximize state to the renderer so WindowTitlebar doesn't need to poll
  const pushMaximized = (v) => {
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed()) mw.webContents.send("window-maximized", v);
  };
  const mwForEvents = getMainWindow();
  if (mwForEvents) {
    mwForEvents.on("maximize", () => pushMaximized(true));
    mwForEvents.on("unmaximize", () => pushMaximized(false));
    mwForEvents.on("enter-full-screen", () => pushMaximized(true));
    mwForEvents.on("leave-full-screen", () => pushMaximized(false));
  }

  ipcMain.handle("quit-app", () => {
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed()) mw.close();
  });

  ipcMain.handle("get-platform", () => process.platform);

  // ── Get video duration via ffprobe ────────────────────────────────────────
  ipcMain.handle("get-video-duration", async (_, filePath) => {
    if (!filePath) return { ok: false };
    const platform = process.platform;

    // Probe paths for ffprobe
    const probePaths =
      platform === "win32"
        ? ["ffprobe", "C:\\ffmpeg\\bin\\ffprobe.exe"]
        : platform === "darwin"
          ? ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "ffprobe"]
          : ["/usr/bin/ffprobe", "/usr/local/bin/ffprobe", "ffprobe"];

    for (const probe of probePaths) {
      try {
        const result = spawnSync(
          probe,
          [
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            filePath,
          ],
          { encoding: "utf8", timeout: 8000 },
        );
        if (result.status === 0) {
          const secs = parseFloat(result.stdout.trim());
          if (!isNaN(secs) && secs > 0) return { ok: true, duration: secs };
        }
      } catch {}
    }

    // Fallback: try ffmpeg -i and parse Duration line
    const ffmpegPaths =
      platform === "win32"
        ? ["ffmpeg", "C:\\ffmpeg\\bin\\ffmpeg.exe"]
        : platform === "darwin"
          ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"]
          : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"];

    for (const ff of ffmpegPaths) {
      try {
        const r = spawnSync(ff, ["-i", filePath], {
          encoding: "utf8",
          timeout: 8000,
        });
        const combined = (r.stdout || "") + (r.stderr || "");
        const m = combined.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
        if (m) {
          const secs =
            parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]);
          if (secs > 0) return { ok: true, duration: secs };
        }
      } catch {}
    }

    return { ok: false };
  });

  // ── Auto-updater ──────────────────────────────────────────────────────────
  ipcMain.handle("detect-update-format", () => {
    if (process.platform === "win32") return "exe";
    if (process.platform === "darwin") return "dmg";
    if (process.platform === "linux") {
      if (process.env.APPIMAGE) return "appimage";
      const isArch =
        spawnSync("which", ["pacman"], { encoding: "utf8" }).status === 0;
      return isArch ? "pacman" : "deb";
    }
    return null;
  });

  ipcMain.handle("download-and-install-update", async (_, { url, format }) => {
    try {
      const ALLOWED_FORMATS = [
        "exe",
        "deb",
        "pacman",
        "dmg",
        "dmg_arm64",
        "appimage",
      ];
      if (!ALLOWED_FORMATS.includes(format)) {
        return { ok: false, error: "Invalid format" };
      }

      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, error: "Invalid URL" };
      }

      // Same check for every trusted source (GitHub, Codeberg, ...)
      // see TRUSTED_UPDATE_SOURCES above.
      const trustedSource = findTrustedUpdateSource(parsed);
      if (!trustedSource) {
        return { ok: false, error: "Unauthorized update source" };
      }
      const ALLOWED_REDIRECT_HOSTS = trustedSource.redirectHosts;

      _updateAbortController = new AbortController();
      const { signal } = _updateAbortController;

      const ext =
        format === "exe"
          ? ".exe"
          : format === "deb"
            ? ".deb"
            : format === "pacman"
              ? ".pacman"
              : format === "dmg"
                ? ".dmg"
                : ".AppImage";
      const destPath = path.join(os.tmpdir(), `madcineama-update${ext}`);

      await new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error("Cancelled"));

        const doRequest = (reqUrl, redirectDepth = 0) => {
          // Guard against infinite redirect loops.
          if (redirectDepth > 5) {
            return reject(new Error("Too many redirects"));
          }
          let reqParsed;
          try {
            reqParsed = new URL(reqUrl);
          } catch {
            return reject(new Error("Invalid redirect URL"));
          }
          if (!ALLOWED_REDIRECT_HOSTS.includes(reqParsed.hostname)) {
            return reject(
              new Error(`Untrusted redirect host: ${reqParsed.hostname}`),
            );
          }

          const lib = reqUrl.startsWith("https") ? https : http;
          const req = lib.get(
            reqUrl,
            {
              headers: {
                "User-Agent": "MadCineAma-AutoUpdater",
                Accept: "application/octet-stream",
              },
            },
            (res) => {
              if (
                res.statusCode >= 300 &&
                res.statusCode < 400 &&
                res.headers.location
              ) {
                res.resume();
                const next = res.headers.location.startsWith("http")
                  ? res.headers.location
                  : new URL(res.headers.location, reqUrl).toString();
                doRequest(next, redirectDepth + 1);
                return;
              }
              if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode}`));
              }

              const total = parseInt(res.headers["content-length"] || "0", 10);
              let downloaded = 0;
              const file = fs.createWriteStream(destPath);

              res.on("data", (chunk) => {
                if (signal.aborted) {
                  req.destroy();
                  file.destroy();
                  reject(new Error("Cancelled"));
                  return;
                }
                downloaded += chunk.length;
                file.write(chunk);
                const percent =
                  total > 0 ? Math.round((downloaded / total) * 100) : 0;
                const mb = (downloaded / 1e6).toFixed(1);
                const totalMb =
                  total > 0 ? `/ ${(total / 1e6).toFixed(1)} MB` : "";
                const mw = getMainWindow();
                if (mw && !mw.isDestroyed()) {
                  mw.webContents.send("update-progress", {
                    percent,
                    label: `Downloading… ${mb} MB ${totalMb}`,
                  });
                }
              });
              res.on("end", () => {
                file.end();
                file.on("finish", resolve);
                file.on("error", reject);
              });
              res.on("error", reject);
              req.on("error", reject);
            },
          );
          req.on("error", reject);
        };

        doRequest(url);
      });

      if (signal.aborted) return { ok: false, error: "Cancelled" };

      // ── Helper: send "Installing…" to renderer ──────────────────────────────
      const sendInstalling = () => {
        const mw = getMainWindow();
        if (mw && !mw.isDestroyed()) {
          mw.webContents.send("update-progress", {
            percent: 100,
            label: "Installing…",
          });
        }
      };

      if (format === "appimage") {
        sendInstalling();
        fs.chmodSync(destPath, 0o755);
        const currentAppImage = process.env.APPIMAGE;
        if (currentAppImage) {
          const scriptPath = path.join(os.tmpdir(), "madcineama-update.sh");
          const pid = process.pid;
          const target = currentAppImage;
          const scriptContent =
            [
              "#!/bin/sh",
              `while kill -0 ${pid} 2>/dev/null; do sleep 0.2; done`,
              `mv -f "${destPath}" "${target}"`,
              `chmod +x "${target}"`,
              `"${target}" &`,
            ].join("\n") + "\n";
          fs.writeFileSync(scriptPath, scriptContent, { mode: 0o755 });
          spawn("sh", [scriptPath], {
            detached: true,
            stdio: "ignore",
          }).unref();
        } else {
          spawn(destPath, [], { detached: true, stdio: "ignore" }).unref();
        }
        writeSecretMigration();
        app.exit(0);
      } else if (format === "pacman") {
        sendInstalling();
        // Give the renderer a moment to process the IPC message and show
        // "Installing…" before spawnSync blocks the main thread
        await new Promise((r) => setTimeout(r, 150));
        fs.chmodSync(destPath, 0o644);
        const pacmanLaunchers = [
          { bin: "pkexec", args: ["pacman", "-U", "--noconfirm", destPath] },
          { bin: "pamac-installer", args: [destPath] },
        ];
        let launched = false;
        for (const { bin, args } of pacmanLaunchers) {
          try {
            const which = spawnSync("which", [bin], { encoding: "utf8" });
            if (which.status !== 0) continue;
            // spawnSync, to wait for pacman to finish before relaunching
            const result = spawnSync(bin, args, { stdio: "inherit" });
            if (result.status === 0) {
              launched = true;
              break;
            }
          } catch {
            continue;
          }
        }
        if (launched) {
          writeSecretMigration();
          app.relaunch();
          app.exit(0);
        } else {
          shell.openPath(destPath);
        }
      } else if (format === "deb") {
        sendInstalling();
        await new Promise((r) => setTimeout(r, 150));
        fs.chmodSync(destPath, 0o644);
        const debLaunchers = [
          { bin: "pkexec", args: ["dpkg", "-i", destPath] },
          { bin: "pkexec", args: ["apt", "install", "-y", destPath] },
          { bin: "gdebi-gtk", args: [destPath] },
          { bin: "pkexec", args: ["gdebi", "-n", destPath] },
        ];
        let launched = false;
        for (const { bin, args } of debLaunchers) {
          try {
            const which = spawnSync(
              process.platform === "win32" ? "where" : "which",
              [bin],
              { encoding: "utf8" },
            );
            if (which.status !== 0) continue;
            // spawnSync, to wait for dpkg to finish before relaunching
            const result = spawnSync(bin, args, { stdio: "inherit" });
            if (result.status === 0) {
              launched = true;
              break;
            }
          } catch {
            continue;
          }
        }
        if (launched) {
          writeSecretMigration();
          app.relaunch();
          app.exit(0);
        } else {
          shell.openPath(destPath);
        }
      } else if (format === "exe") {
        sendInstalling();
        spawn(destPath, [], { detached: true, stdio: "ignore" }).unref();
        app.exit(0);
      } else if (format === "dmg") {
        sendInstalling();
        spawn("hdiutil", ["attach", destPath], {
          detached: true,
          stdio: "ignore",
        }).unref();
      }

      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      _updateAbortController = null;
    }
  });

  ipcMain.handle("cancel-update", () => {
    _updateAbortController?.abort();
  });

  // ── Proxy release-note images through the main process ───────────────────
  // Codeberg (and GitHub) release images are blocked by Electron's renderer
  // CSP. Fetch them here in the main process and return a base64 data-URI.

  const ALLOWED_IMAGE_HOSTS = new Set([
    "codeberg.org",
    "github.com",
    "user-images.githubusercontent.com",
    "private-user-images.githubusercontent.com",
    "objects.githubusercontent.com",
  ]);
  const IMAGE_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB

  const fetchImageSecure = (url, resolve, redirectDepth = 0) => {
    if (redirectDepth > 1) return resolve(null);
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return resolve(null);
    }
    if (parsed.protocol !== "https:") return resolve(null);
    if (!ALLOWED_IMAGE_HOSTS.has(parsed.hostname)) return resolve(null);

    https
      .get(
        url,
        { headers: { "User-Agent": "MadCineAma-ReleaseNotes" } },
        (res) => {
          if (
            res.statusCode >= 300 &&
            res.statusCode < 400 &&
            res.headers.location
          ) {
            res.resume();
            const next = res.headers.location.startsWith("http")
              ? res.headers.location
              : new URL(res.headers.location, url).toString();
            return fetchImageSecure(next, resolve, redirectDepth + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return resolve(null);
          }
          const ct = res.headers["content-type"] || "";
          if (!ct.startsWith("image/")) {
            res.resume();
            return resolve(null);
          }

          const chunks = [];
          let total = 0;
          res.on("data", (c) => {
            total += c.length;
            if (total > IMAGE_SIZE_LIMIT) {
              res.destroy();
              return resolve(null);
            }
            chunks.push(c);
          });
          res.on("end", () =>
            resolve(
              `data:${ct};base64,${Buffer.concat(chunks).toString("base64")}`,
            ),
          );
          res.on("error", () => resolve(null));
        },
      )
      .on("error", () => resolve(null));
  };

  ipcMain.handle(
    "fetch-release-image",
    (_, { url }) => new Promise((resolve) => fetchImageSecure(url, resolve)),
  );

  // ── Query video progress across all webview frames ────────────────────────
  // executeJavaScript on a webview only reaches the top frame.
  // VidSrc / 2embed nest the player inside cross-origin iframes, iterate
  // all frames from the main process where same-origin restrictions don't apply.
  ipcMain.handle("query-video-progress", async (_, webContentsId) => {
    try {
      const { webContents } = require("electron");
      const wc = webContents.fromId(webContentsId);
      if (!wc || wc.isDestroyed()) return null;

      // Recursively collect all frames
      const allFrames = [];
      const collect = (frame) => {
        allFrames.push(frame);
        for (const child of frame.frames || []) collect(child);
      };
      collect(wc.mainFrame);

      const JS = `
        (() => {
          // DeVideoSrc exposes window.meinecloudPlayer (sync getters). Prefer it,
          // fall back to the plain <video> lookup if it is missing / async.
          const P = window.meinecloudPlayer;
          if (P && typeof P.getCurrentTime === 'function') {
            try {
              const t = P.getCurrentTime();
              const d = P.getDuration();
              const paused = P.getPaused();
              if (typeof t === 'number' && typeof d === 'number' && typeof paused === 'boolean') {
                if (!(d > 0) || d === Infinity || paused) return null;
                return { currentTime: t, duration: d, recentUserSeek: false, lastUserSeekTo: null };
              }
            } catch (e) {}
          }
          const v = document.querySelector('video');
          if (!v || !v.duration || v.duration === Infinity || v.paused) return null;
          if (!v._seekTracked) {
            v._seekTracked = true;
            v.addEventListener('seeked', () => {
              v._lastUserSeek = Date.now();
              v._lastUserSeekTo = v.currentTime;
            });
          }
          return {
            currentTime: v.currentTime,
            duration: v.duration,
            recentUserSeek: v._lastUserSeek ? (Date.now() - v._lastUserSeek < 6000) : false,
            lastUserSeekTo: v._lastUserSeekTo ?? null,
          };
        })()
      `;

      for (const frame of allFrames) {
        try {
          const result = await frame.executeJavaScript(JS);
          if (result && result.duration > 0) return result;
        } catch {}
      }
      return null;
    } catch {
      return null;
    }
  });
}

// ── Central audio-device-change recovery (macOS HDMI/TV fix) ─────────────────
// When the user switches audio output (e.g. Speakers → HDMI TV), Chromium
// suspends every AudioContext in every session.

function registerAudioDeviceRecovery() {
  if (process.platform !== "darwin") return; // only needed on macOS

  const { session, webContents, ipcMain: ipc } = require("electron");

  const RECOVERY_JS = `
    (() => {
      async function recoverAudio() {
        const ctxs = window.__audioContexts || [];
        for (const ctx of ctxs) {
          try { if (ctx.state === 'suspended') await ctx.resume(); } catch {}
        }
        const v = document.querySelector('video');
        if (!v || v.paused) return;
        const t = v.currentTime;
        try {
          v.pause();
          await new Promise(r => setTimeout(r, 80));
          v.currentTime = t;
          await v.play();
        } catch {}
      }
      recoverAudio();
    })()
  `;

  const recoverAllWebContents = () => {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed()) continue;
      wc.executeJavaScript(RECOVERY_JS).catch(() => {});
      try {
        for (const frame of wc.mainFrame?.framesInSubtree ?? []) {
          try {
            frame.executeJavaScript(RECOVERY_JS);
          } catch {}
        }
      } catch {}
    }
  };

  // Hook 1: Chromium's built-in device-selection event
  session.defaultSession.on(
    "select-audio-device",
    (event, details, callback) => {
      callback(""); // let Chromium pick the default, don't block
      setTimeout(recoverAllWebContents, 150);
    },
  );

  // Hook 2: renderer sends this when navigator.mediaDevices fires "devicechange"
  ipc.on("audio-device-changed", () => setTimeout(recoverAllWebContents, 150));
}

// ── Google Cast (Chromecast) support ─────────────────────────────────────────
// Uses the chrome.cast API available in Electron (Chromium-based).
// Allows casting video playback to Cast-enabled devices (Chromecast, Android TV, Google TV, etc.).

const CAST_STATUS_IDLE = "idle";
const CAST_STATUS_CONNECTING = "connecting";
const CAST_STATUS_CONNECTED = "connected";
const CAST_STATUS_DISCONNECTED = "disabled";

function registerCastSupport(getMainWindow) {
  // Cast session state
  let castSession = null;
  let castReceiver = null;
  let castApi = null;
  let castStatus = CAST_STATUS_IDLE;

  // Cast receiver options - we'll use the default receiver
  const castOptions = {
    receiverApplicationId: "0F65423A", // Chrome Cast default receiver ID
    autoJoinPolicy: "OR_JOIN", // Auto-join castable sessions
  };

  // Initialize the Cast API
  function initCastApi() {
    if (typeof window === "undefined" || !window.chrome || !window.chrome.cast) {
      console.log("Chrome Cast API not available");
      return false;
    }

    // Initialize with the options
    window.chrome.cast.initialize(
      () => {
        console.log("Cast API initialized successfully");
        castApi = window.chrome.cast;
        castStatus = CAST_STATUS_IDLE;
        // Notify renderer of initialization
        if (getMainWindow) {
          getMainWindow().webContents.send("cast-initialized", { status: castStatus });
        }
      },
      (error) => {
        console.error("Cast API initialization error:", error);
        castStatus = CAST_STATUS_IDLE;
        if (getMainWindow) {
          getMainWindow().webContents.send("cast-initialized", { status: castStatus, error: error.message });
        }
      },
      castOptions
    );
    return true;
  }

  // Start discovery of cast devices
  function startDiscovery() {
    if (!castApi) {
      if (!initCastApi()) return;
    }

    castApi.startDiscovery(
      (entities) => {
        // Send discovered devices to renderer
        if (getMainWindow()) {
          const devices = entities.map((e) => ({
            id: e.sessionId,
            name: e.name,
            statusText: e.statusText,
            sessionId: e.sessionId,
          }));
          getMainWindow().webContents.send("cast-devices-updated", { devices });
        }
      },
      (error) => {
        console.error("Cast discovery error:", error);
        if (getMainWindow()) {
          getMainWindow().webContents.send("cast-error", { error: error.message });
        }
      }
    );
  }

  // Connect to a specific cast device
  function connectToDevice(deviceId) {
    if (!castApi || castStatus !== CAST_STATUS_IDLE) return;

    castStatus = CAST_STATUS_CONNECTING;
    if (getMainWindow()) {
      getMainWindow().webContents.send("cast-status-changed", { status: castStatus });
    }

    const sessionRequest = new window.chrome.cast.SessionRequest(
      new window.chrome.cast.ApiConfig(
        {},
        (session) => onCastSessionUpdated(session),
        (error) => onCastError(error)
      )
    );

    const apiConfig = new window.chrome.cast.ApiConfig(
      sessionRequest,
      onCastStatusUpdated,
      onCastError
    );

    castApi = window.chrome.cast;
    castApi.session = null;
    castApi.initialize(apiConfig, onCastApiInitialized, onCastApiInitializedError);

    function onCastApiInitialized() {
      castApi.sessionRequest = sessionRequest;
      castApi.connect(deviceId, onCastConnected, onCastError);
    }

    function onCastConnected(session) {
      castSession = session;
      castStatus = CAST_STATUS_CONNECTED;
      castReceiver = session.receiver;

      if (getMainWindow()) {
        getMainWindow().webContents.send("cast-status-changed", {
          status: castStatus,
          sessionId: session.sessionId,
          receiverName: session.receiver.name,
        });
      }

      console.log("Cast connected to device:", session.receiver.name);
    }

    function onCastError(error) {
      castStatus = CAST_STATUS_DISCONNECTED;
      castSession = null;

      if (getMainWindow()) {
        getMainWindow().webContents.send("cast-status-changed", {
          status: castStatus,
          error: error ? error.message : "Unknown error",
        });
      }

      console.error("Cast error:", error);
    }

    function onCastStatusUpdated(isSubscribed) {
      // Status update from Cast API
    }
  }

  // Send media to the connected cast device
  function sendMediaToCast(mediaUrl, title, subtitle) {
    if (!castSession || castStatus !== CAST_STATUS_CONNECTED) {
      console.error("No active cast session");
      return false;
    }

    const mediaInfo = new window.chrome.cast.MediaInfo(mediaUrl, title);
    mediaInfo.contentType = "video/mp4"; // or application/m3u8 for HLS
    mediaInfo.streamType = "BUFFERED";

    // Add metadata if available
    if (subtitle) {
      mediaInfo.subtitle = subtitle;
    }

    const mediaEntity = new window.chrome.cast.MediaEntity(
      "",
      title,
      "",
      ""
    );
    mediaInfo.entity = mediaEntity;

    // Load and play the media
    castSession.loadMedia(
      mediaInfo,
      (status) => {
        console.log("Media loaded on cast device:", status);
        if (getMainWindow()) {
          getMainWindow().webContents.send("cast-media-loaded", { status });
        }
      },
      (error) => {
        console.error("Error loading media:", error);
        if (getMainWindow()) {
          getMainWindow().webContents.send("cast-error", { error: error.message });
        }
      }
    );

    return true;
  }

  // Pause/resume playback on cast device
  function toggleCastPlayback() {
    if (!castSession || castStatus !== CAST_STATUS_CONNECTED) return;

    if (castSession.mediaStatus) {
      if (castSession.mediaStatus.isPlaying) {
        castSession.pause();
      } else {
        castSession.play();
      }
    }

    if (getMainWindow()) {
      getMainWindow().webContents.send("cast-playback-toggled", {
        isPlaying: castSession.mediaStatus ? castSession.mediaStatus.isPlaying : false,
      });
    }
  }

  // Seek to a position on cast device
  function seekCast(position) {
    if (!castSession || castStatus !== CAST_STATUS_CONNECTED) return;

    if (castSession.mediaStatus) {
      castSession.seek(position);
    }
  }

  // ── IPC handlers ──────────────────────────────────────────────────────

  // Note: These are registered in the main process via ipcMain.handle
  // The actual handler registration happens when this function is called
  // with the main window object

  // Expose functions for IPC
  return {
    initCastApi,
    startDiscovery,
    connectToDevice,
    sendMediaToCast,
    toggleCastPlayback,
    seekCast,
    getCastStatus: () => castStatus,
    getCastSession: () => castSession,
  };
}

module.exports = {
  register,
  registerAudioDeviceRecovery,
  registerCastSupport,
  rememberStreamMeta,
  hasStreamMeta,
};
