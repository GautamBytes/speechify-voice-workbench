import React, { useState } from "react";
import { resetWorkbenchDemo } from "./api";
import { MockComposerView } from "./components/MockComposerView";
import { ReadingOrderRepairView } from "./components/ReadingOrderRepairView";
import { StreamingSandboxView } from "./components/StreamingSandboxView";

type TabId = "streaming" | "pdf" | "dictation";

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    const tab = new URLSearchParams(location.search).get("view");
    return tab === "pdf" || tab === "dictation" ? tab : "streaming";
  });
  const [error, setError] = useState("");
  function navigate(tab: TabId) {
    const url = new URL(location.href);
    url.searchParams.set("view", tab);
    history.replaceState(null, "", url);
    setActiveTab(tab);
    window.scrollTo(0, 0);
  }
  const [resetEpoch, setResetEpoch] = useState(0);
  const [resetting, setResetting] = useState(false);

  const handleReset = async () => {
    setResetting(true);
    try {
      setError("");
      await resetWorkbenchDemo();
      setResetEpoch((n) => n + 1);
    } catch {
      setError("Could not reset the samples. Check the local server and try again.");
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-group">
            <div className="brand-mark" aria-hidden="true">
              <svg
                width="32"
                height="32"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
              >
                <path d="M2 11v2M7 7v10M12 3v18M17 6v12M22 10v4" />
              </svg>
            </div>
            <h1 className="brand-title">
              Speechify <span>Lab</span>
            </h1>
          </div>

          <nav className="tab-nav" aria-label="Workbench demos">
            <button
              type="button"
              data-testid="tab-streaming"
              aria-current={activeTab === "streaming" ? "page" : undefined}
              className={`tab-btn ${activeTab === "streaming" ? "active" : ""}`}
              onClick={() => navigate("streaming")}
            >
              Streaming
            </button>

            <button
              type="button"
              data-testid="tab-pdf"
              aria-current={activeTab === "pdf" ? "page" : undefined}
              className={`tab-btn ${activeTab === "pdf" ? "active" : ""}`}
              onClick={() => navigate("pdf")}
            >
              PDF reader
            </button>

            <button
              type="button"
              data-testid="tab-dictation"
              aria-current={activeTab === "dictation" ? "page" : undefined}
              className={`tab-btn ${activeTab === "dictation" ? "active" : ""}`}
              onClick={() => navigate("dictation")}
            >
              Dictation
            </button>
          </nav>

          <div className="topbar-actions">
            <span className="prototype-tag">Local prototype</span>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="reset-demo-btn"
              disabled={resetting}
              onClick={() => void handleReset()}
            >
              {resetting ? "Resetting..." : "Reset"}
            </button>
          </div>
        </div>
      </header>

      <main className="app-shell">
        {error && <p role="alert">{error}</p>}
        {activeTab === "streaming" && <StreamingSandboxView resetEpoch={resetEpoch} />}
        {activeTab === "pdf" && <ReadingOrderRepairView resetEpoch={resetEpoch} />}
        {activeTab === "dictation" && <MockComposerView resetEpoch={resetEpoch} />}
      </main>
    </>
  );
};
