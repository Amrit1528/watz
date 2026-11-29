import {
  MadCineAmaLogo,
  HomeIcon,
  SearchIcon,
  HistoryIcon,
  DownloadsQueueIcon,
  SettingsIcon,
  BackIcon,
  HelpIcon,
  QuitIcon,
} from "./Icons";
import { IS_APK_MODE } from "../utils/platform";

export default function TopBar({
  page,
  onNavigate,
  onSearch,
  canGoBack,
  onBack,
  activeDownloads,
  onShowShortcuts,
}) {
  return (
    <div className="topbar">
      <div className="topbar-logo" onClick={() => onNavigate("home")} title="MadCineAma">
        <MadCineAmaLogo />
      </div>
      <div className="topbar-nav">
        {canGoBack && (
          <button
            className="topbar-btn"
            onClick={onBack}
            title="Back"
          >
            <BackIcon />
          </button>
        )}
        <button
          className="topbar-btn"
          onClick={onSearch}
          title="Search"
        >
          <SearchIcon />
        </button>
        <button
          className={`topbar-btn ${page === "home" ? "active" : ""}`}
          onClick={() => onNavigate("home")}
          title="Home"
        >
          <HomeIcon />
        </button>
        <button
          className={`topbar-btn ${page === "history" ? "active" : ""}`}
          onClick={() => onNavigate("history")}
          title="Library & History"
        >
          <HistoryIcon />
        </button>
        {!IS_APK_MODE && (
          <button
            className={`topbar-btn ${page === "downloads" ? "active" : ""}`}
            onClick={() => onNavigate("downloads")}
            title="Downloads"
            style={{ position: "relative" }}
          >
            <DownloadsQueueIcon />
            {activeDownloads > 0 && (
              <span className="topbar-badge">{activeDownloads}</span>
            )}
          </button>
        )}
        <button
          className="topbar-btn"
          onClick={onShowShortcuts}
          title="Help & Shortcuts"
        >
          <HelpIcon />
        </button>
        {!IS_APK_MODE && (
          <button
            className={`topbar-btn ${page === "settings" ? "active" : ""}`}
            onClick={() => onNavigate("settings")}
            title="Settings"
          >
            <SettingsIcon />
          </button>
        )}
        {!IS_APK_MODE && (
          <button
            className="topbar-btn"
            onClick={() => window.electron?.quitApp?.()}
            title="Quit"
            style={{ color: "#e53e3e" }}
          >
            <QuitIcon />
          </button>
        )}
      </div>
    </div>
  );
}
