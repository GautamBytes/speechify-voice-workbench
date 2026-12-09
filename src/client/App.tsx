import React, { useState } from "react";
import { resetWorkbenchDemo } from "./api";
import { MockComposerView } from "./components/MockComposerView";
import { ReadingOrderRepairView } from "./components/ReadingOrderRepairView";
import { StreamingSandboxView } from "./components/StreamingSandboxView";

type TabId = "streaming" | "pdf" | "dictation";

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>("streaming");
  const [resetEpoch, setResetEpoch] = useState(0);
  const [resetting, setResetting] = useState(false);

  const handleReset = async () => {
    setResetting(true);
    try {
      await resetWorkbenchDemo();
      setResetEpoch((n) => n + 1);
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
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                <path d="M4 12v0M8 8v8M12 5v14M16 9v6M20 12v0" />
              </svg>
            </div>
            <h1 className="brand-title">Speechify Voice Workbench</h1>
            <span className="prototype-tag">Independent prototype</span>
          </div>

          <nav className="tab-nav" aria-label="Workbench demos">
            <button
              type="button"
              data-testid="tab-streaming"
              aria-current={activeTab === "streaming" ? "page" : undefined}
              className={`tab-btn ${activeTab === "streaming" ? "active" : ""}`}
              onClick={() => setActiveTab("streaming")}
            >
              Streaming API Sandbox
            </button>

            <button
              type="button"
              data-testid="tab-pdf"
              aria-current={activeTab === "pdf" ? "page" : undefined}
              className={`tab-btn ${activeTab === "pdf" ? "active" : ""}`}
              onClick={() => setActiveTab("pdf")}
            >
              Reading Order Repair
            </button>

            <button
              type="button"
              data-testid="tab-dictation"
              aria-current={activeTab === "dictation" ? "page" : undefined}
              className={`tab-btn ${activeTab === "dictation" ? "active" : ""}`}
              onClick={() => setActiveTab("dictation")}
            >
              Dictation Review
            </button>
          </nav>

          <div className="topbar-actions">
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
        {activeTab === "streaming" && <StreamingSandboxView resetEpoch={resetEpoch} />}
        {activeTab === "pdf" && <ReadingOrderRepairView resetEpoch={resetEpoch} />}
        {activeTab === "dictation" && <MockComposerView resetEpoch={resetEpoch} />}
      </main>
    </>
  );
};
