import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { PlayIcon, SearchIcon, CloseIcon, HistoryIcon } from "../components/Icons";
import { imgUrl } from "../utils/api";
import SearchModal from "../components/SearchModal";
import { setGamepadFocus } from "../utils/gamepadSpatialNav";

export default function HomePage({
  trending,
  trendingTV,
  loading,
  onSelect,
  offline,
  onRetry,
  apiKey,
  inProgress,
  progress,
  history,
  onHistory,
  onOpenSearch,
}) {
  const hero = trending && trending.length > 0 ? trending[0] : null;

  const [showSearch, setShowSearch] = useState(false);
  const watchNowRef = useRef(null);
  const firstContinueRef = useRef(null);
  const firstTrendingRef = useRef(null);

  const trendingItems = useMemo(() => {
    const movies = (trending || []).map((i) => ({ ...i, media_type: i.media_type || "movie" }));
    const tv = (trendingTV || []).map((i) => ({ ...i, media_type: i.media_type || "tv" }));
    const merged = [];
    const max = Math.max(movies.length, tv.length);
    for (let i = 0; i < max; i++) {
      if (movies[i]) merged.push(movies[i]);
      if (tv[i]) merged.push(tv[i]);
    }
    return merged.slice(0, 12);
  }, [trending, trendingTV]);

  useEffect(() => {
    const tid = setTimeout(() => {
      const target =
        watchNowRef.current || firstContinueRef.current || firstTrendingRef.current;
      if (target) {
        try { target.focus(); } catch {}
        try { setGamepadFocus(target, { scroll: false }); } catch {}
      }
    }, 120);
    return () => clearTimeout(tid);
  }, [hero?.id, trendingItems.length, inProgress?.length]);

  if (offline) {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: 16, color: "var(--text2)" }}>
        <div style={{ fontSize: 48 }}>📡</div>
        <div style={{ fontSize: 20, fontWeight: 600, color: "var(--text)" }}>No internet connection</div>
        <button className="btn btn-primary" onClick={onRetry}>Retry</button>
      </div>
    );
  }

  return (
    <div
      style={{
        position: "relative",
        height: "100%",
        overflow: "auto",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {/* Top-right search + history */}
      <div
        style={{
          position: "absolute",
          top: 12,
          right: 12,
          zIndex: 10,
          display: "flex",
          gap: 8,
        }}
      >
        <button
          className="btn btn-primary"
          onClick={() => setShowSearch(true)}
          style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 16px", fontSize: 16 }}
        >
          <SearchIcon width={20} height={20} />
          Search
        </button>
        <button
          className="btn btn-secondary"
          onClick={() => onHistory && onHistory()}
          style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 16px", fontSize: 16 }}
        >
          <HistoryIcon width={20} height={20} />
          History
        </button>
      </div>

      {/* Continue Watching */}
      {inProgress && inProgress.length > 0 && (
        <div style={{ padding: "12px 24px", zIndex: 5 }}>
          <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8, color: "var(--text)" }}>
            Continue Watching
          </div>
          <div style={{ display: "flex", gap: 12, overflowX: "auto", paddingBottom: 8 }}>
            {inProgress.slice(0, 10).map((h, idx) => (
              <div
                key={h._pk || h.id}
                ref={idx === 0 ? firstContinueRef : undefined}
                role="button"
                tabIndex={0}
                onClick={() => onSelect && onSelect(h)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect && onSelect(h);
                  }
                }}
                style={{
                  minWidth: 160,
                  cursor: "pointer",
                  background: "var(--surface2)",
                  borderRadius: 8,
                  overflow: "hidden",
                }}
              >
                <img
                  src={h.poster_path ? imgUrl(h.poster_path, "w185") : ""}
                  alt=""
                  style={{ width: "100%", height: 90, objectFit: "cover" }}
                />
                <div style={{ padding: 6, fontSize: 12 }}>
                  {h.title || h.name}
                </div>
                <div
                  style={{
                    height: 4,
                    background: "var(--surface3)",
                    width: "100%",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${progress?.[h._pk] || 0}%`,
                      background: "var(--red, #e50914)",
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Hero / Watch Now */}
      <div
        style={{
          height: 360,
          position: "relative",
          backgroundImage: hero ? `url(${imgUrl(hero.backdrop_path, "w1280")})` : "none",
          backgroundSize: "cover",
          backgroundPosition: "center",
          overflow: "hidden",
          flexShrink: 0,
        }}
      >
        {loading && (
          <div className="loader" style={{ height: "100%" }}>
            <div className="spinner" />
          </div>
        )}
        {!loading && hero && (
          <div
            style={{
              position: "absolute",
              bottom: 0,
              left: 0,
              right: 0,
              padding: 24,
              background: "linear-gradient(transparent, rgba(0,0,0,0.85))",
              color: "white",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <PlayIcon width={28} height={28} />
              <button
                ref={watchNowRef}
                className="btn btn-primary"
                onClick={() => onSelect && onSelect(hero)}
                style={{ fontSize: 20, fontWeight: 700, padding: "10px 24px" }}
              >
                Watch Now
              </button>
            </div>
            <div style={{ marginTop: 8, fontSize: 18, opacity: 0.9 }}>
              {hero.title || hero.name}
            </div>
          </div>
        )}
      </div>

      {/* Recently watched (history) */}
      {history && history.length > 0 && (
        <div style={{ padding: "8px 12px", background: "var(--surface)", borderTop: "1px solid var(--border)", flexShrink: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6, color: "var(--text)" }}>Recently Watched</div>
          <div style={{ display: "flex", gap: 10, overflowX: "auto", paddingBottom: 4 }}>
            {history.slice(0, 12).map((h, idx) => (
              <div
                key={`hist_${h.media_type}_${h.id}_${idx}`}
                onClick={() => onSelect && onSelect(h)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect && onSelect(h); } }}
                style={{ flex: "0 0 auto", width: 80, cursor: "pointer", textAlign: "center" }}
              >
                <img
                  style={{ width: 80, height: 115, borderRadius: 4, objectFit: "cover" }}
                  src={h.poster_path ? imgUrl(h.poster_path, "w185") : ""}
                  alt={h.title || h.name}
                />
                <div style={{ fontSize: 10, marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {h.title || h.name}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Horizontal trending row (no vertical scroll) */}
      {!loading && trendingItems.length > 0 && (
        <div
          style={{
            height: 150,
            padding: "8px 12px",
            background: "var(--surface)",
            borderTop: "1px solid var(--border)",
            overflowX: "auto",
            overflowY: "hidden",
            display: "flex",
            gap: 10,
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          {trendingItems.map((item, index) => {
            const title = item.title || item.name;
            return (
              <div
                ref={index === 0 ? firstTrendingRef : undefined}
                key={`${item.media_type}_${item.id}_${index}`}
                onClick={() => onSelect && onSelect(item)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect && onSelect(item);
                  }
                }}
                style={{
                  flex: "0 0 auto",
                  width: 90,
                  cursor: "pointer",
                  textAlign: "center",
                }}
              >
                <img
                  style={{ width: 90, height: 130, borderRadius: 4, objectFit: "cover" }}
                  src={item.poster_path ? imgUrl(item.poster_path, "w342") : ""}
                  alt={title}
                />
                <div style={{ fontSize: 11, marginTop: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {title}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showSearch && (
        <SearchModal
          apiKey={apiKey}
          onSelect={(r) => {
            setShowSearch(false);
            onSelect && onSelect(r);
          }}
          onClose={() => setShowSearch(false)}
          offline={offline}
        />
      )}
    </div>
  );
}
