import React, { useEffect, useState } from "react";
import { fetchDictationFixtures, type DictationFixturesResponse } from "../api";

export const MockComposerView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [extLoaded, setExtLoaded] = useState<boolean>(
    () => document.documentElement.dataset.speechifyDictationExt === "loaded"
  );
  const [emailBody, setEmailBody] = useState(
    "Hi Maya,\n\nThanks for sending the renewal draft. "
  );
  const [chatBody, setChatBody] = useState("Quick sync before noon: ");
  const [focusedComposer, setFocusedComposer] = useState<"email" | "chat" | null>("email");
  const [fixturesData, setFixturesData] = useState<DictationFixturesResponse | null>(null);

  useEffect(() => {
    const checkExt = () => {
      setExtLoaded(document.documentElement.dataset.speechifyDictationExt === "loaded");
    };
    checkExt();
    const timer = window.setInterval(checkExt, 400);
    window.addEventListener("speechify-dictation-ext-ready", checkExt);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("speechify-dictation-ext-ready", checkExt);
    };
  }, []);

  const refreshAudit = () => {
    fetchDictationFixtures()
      .then((d) => setFixturesData(d))
      .catch(() => {
        // non-blocking
      });
  };

  useEffect(() => {
    setEmailBody("Hi Maya,\n\nThanks for sending the renewal draft. ");
    setChatBody("Quick sync before noon: ");
    refreshAudit();
  }, [resetEpoch]);

  useEffect(() => {
    const onAudit = () => refreshAudit();
    window.addEventListener("speechify-dictation-audit-updated", onAudit);
    return () => window.removeEventListener("speechify-dictation-audit-updated", onAudit);
  }, []);

  return (
    <section aria-label="Dictation Review">
      {/* Compact Top Status Bar */}
      <div className="toolbar-bar" data-testid="dictation-toolbar">
        <div className="toolbar-group">
          <span
            className={`pill ${extLoaded ? "pill-success" : "pill-warning"}`}
            data-testid="extension-status-pill"
          >
            {extLoaded ? "Extension active" : "Extension not loaded"}
          </span>
          <span className="card-desc" style={{ margin: 0 }}>
            {extLoaded
              ? "Click a draft below and use the dictation dock at the bottom of the window."
              : "Load unpacked from dist/extension in chrome://extensions, then reload."}
          </span>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-sm"
            data-testid="reset-composers-btn"
            onClick={() => {
              setEmailBody("Hi Maya,\n\nThanks for sending the renewal draft. ");
              setChatBody("Quick sync before noon: ");
            }}
          >
            Reset drafts
          </button>
        </div>
      </div>

      {/* Side-by-Side User-Facing Composers (Both Visible Above the Dock at 1440 x 900) */}
      <div className="composers-grid" data-testid="composers-grid">
        <div
          className={`composer-card ${focusedComposer === "email" ? "is-focused" : ""}`}
          data-testid="composer-card-email"
        >
          <div className="composer-head">
            <div>
              <h2 className="composer-title">Email draft</h2>
              <div className="composer-sub">To: Maya · Q3 renewal fee &amp; rollout schedule</div>
            </div>
            <span
              className={`pill ${focusedComposer === "email" ? "pill-accent" : "pill-neutral"}`}
              data-testid="focus-badge-email"
            >
              {focusedComposer === "email" ? "Focused" : "Inactive"}
            </span>
          </div>

          <textarea
            id="composer-email"
            data-testid="composer-email"
            className="composer-textarea"
            value={emailBody}
            onFocus={() => setFocusedComposer("email")}
            onChange={(e) => setEmailBody(e.target.value)}
            aria-label="Email draft"
          />
        </div>

        <div
          className={`composer-card ${focusedComposer === "chat" ? "is-focused" : ""}`}
          data-testid="composer-card-chat"
        >
          <div className="composer-head">
            <div>
              <h2 className="composer-title">Team chat</h2>
              <div className="composer-sub">#product-ops · Switch here mid-review to test isolation</div>
            </div>
            <span
              className={`pill ${focusedComposer === "chat" ? "pill-accent" : "pill-neutral"}`}
              data-testid="focus-badge-chat"
            >
              {focusedComposer === "chat" ? "Focused" : "Inactive"}
            </span>
          </div>

          <textarea
            id="composer-chat"
            data-testid="composer-chat"
            className="composer-textarea"
            value={chatBody}
            onFocus={() => setFocusedComposer("chat")}
            onChange={(e) => setChatBody(e.target.value)}
            aria-label="Team chat"
          />
        </div>
      </div>

      {/* Collapsible Technical Details */}
      <details className="tech-drawer" data-testid="dictation-technical-details">
        <summary>
          <span>Technical details</span>
          <span className="pill pill-neutral mono">
            #composer-email · #composer-chat · {fixturesData?.fixtures.length ?? 5} fixtures
          </span>
        </summary>
        <div className="tech-drawer-body">
          <p className="card-desc" style={{ margin: 0 }}>
            Unpacked Chrome Manifest V3 extension (<code className="mono">dist/extension</code>)
            scoped strictly to <code className="mono">http://127.0.0.1/*</code> and{" "}
            <code className="mono">http://localhost/*</code> with zero broad permissions. Pending
            reviews bind to the exact <code className="mono">HTMLTextAreaElement</code> instance,
            selection range, and text snapshot.
          </p>

          <div className="table-scroll" aria-label="Dictation fixtures">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Fixture</th>
                  <th>Spoken transcript</th>
                  <th>Simulated rewrite</th>
                  <th>Review behavior</th>
                </tr>
              </thead>
              <tbody>
                {fixturesData?.fixtures.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <strong>{f.label}</strong>
                    </td>
                    <td>&ldquo;{f.rawTranscript}&rdquo;</td>
                    <td>&ldquo;{f.polishedRewrite}&rdquo;</td>
                    <td>
                      {f.id === "fast_path_cleanup" ? (
                        <span className="pill pill-success">Direct insert</span>
                      ) : f.id === "spoken_self_correction" ? (
                        <span className="pill pill-accent">Self-correction</span>
                      ) : (
                        <span className="pill pill-danger">Hold for review</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </section>
  );
};
