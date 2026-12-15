import React, { useEffect, useRef, useState } from "react";
import { fetchDictationFixtures, type DictationFixturesResponse } from "../api";

import { DICTATION_FIXTURES, evaluateDictationRewrite } from "../../shared/dictationClassifier";
import "./dictation.css";

const initialEmail = "Hi Maya,\n\nThanks for sending the renewal draft. ";
const initialChat = "Quick sync before noon: ";

function TranscriptPreview() {
  const sample = DICTATION_FIXTURES.find((item) => item.id === "material_amount_error")!;
  const [spoken, setSpoken] = useState(sample.rawTranscript);
  const [rewrite, setRewrite] = useState(sample.polishedRewrite);
  const decision = spoken.trim() && rewrite.trim() ? evaluateDictationRewrite(spoken, rewrite) : null;
  const verdict = {
    AUTO_INSERT: "Ready to insert",
    CONFIRM_SELF_CORRECTION: "Confirm the correction",
    HOLD_FOR_REVIEW: "Review before inserting"
  };
  return (
    <div className="dict-preview" data-testid="transcript-preview">
      <div className="dict-row">
        <h3 id="preview-title">Compare a transcript</h3>
        <select
          aria-label="Load sample"
          value=""
          onChange={(e) => {
            const fixture = DICTATION_FIXTURES.find((item) => item.id === e.target.value);
            if (fixture) {
              setSpoken(fixture.rawTranscript);
              setRewrite(fixture.polishedRewrite);
            }
          }}
        >
          <option value="" disabled>
            Load sample
          </option>
          {DICTATION_FIXTURES.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </select>
      </div>
      <p>Edit either side to check for changes. This preview stays local and leaves both drafts untouched.</p>
      <div className="dict-grid">
        <label>
          Spoken transcript
          <textarea
            aria-label="Spoken transcript"
            value={spoken}
            maxLength={600}
            onChange={(e) => setSpoken(e.target.value)}
          />
        </label>
        <label>
          Proposed rewrite
          <textarea
            aria-label="Proposed rewrite"
            value={rewrite}
            maxLength={600}
            onChange={(e) => setRewrite(e.target.value)}
          />
        </label>
      </div>
      <div
        className="dict-verdict"
        aria-live="polite"
        data-testid="preview-verdict"
        data-action={decision?.action}
      >
        <strong>{decision ? verdict[decision.action] : "Enter both versions to compare them."}</strong>
        {decision?.changes.map((c, i) => (
          <p key={i}>
            <b>
              {c.rawFragment} → {c.rewriteFragment}
            </b>{" "}
            · {c.explanation}
          </p>
        ))}
        {decision?.action === "AUTO_INSERT" && <p>No change was flagged by the local checks.</p>}
      </div>
    </div>
  );
}

export const MockComposerView: React.FC<{ resetEpoch: number }> = ({ resetEpoch }) => {
  const [extLoaded, setExtLoaded] = useState<boolean>(
    () => document.documentElement.dataset.speechifyDictationExt === "loaded"
  );
  const previousReset = useRef(resetEpoch);
  const preview = useRef<HTMLDialogElement>(null);
  const [emailBody, setEmailBody] = useState(initialEmail);
  const [chatBody, setChatBody] = useState(initialChat);
  const [focusedComposer, setFocusedComposer] = useState<"email" | "chat" | null>("email");
  const [fixturesData, setFixturesData] = useState<DictationFixturesResponse | null>(null);

  useEffect(() => {
    const checkExt = () => {
      setExtLoaded(document.documentElement.dataset.speechifyDictationExt === "loaded");
    };
    checkExt();

    window.addEventListener("speechify-dictation-ext-ready", checkExt);
    return () => {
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
    if (previousReset.current !== resetEpoch) {
      previousReset.current = resetEpoch;
      window.dispatchEvent(new Event("speechify-reset-dictation"));
    }
    setEmailBody(initialEmail);
    setChatBody(initialChat);
    setFocusedComposer("email");
    refreshAudit();
  }, [resetEpoch]);

  useEffect(() => {
    const onAudit = () => refreshAudit();
    window.addEventListener("speechify-dictation-audit-updated", onAudit);
    return () => window.removeEventListener("speechify-dictation-audit-updated", onAudit);
  }, []);

  return (
    <section className="dict-workspace" aria-label="Dictation Review">
      <div className="dict-row dict-head" data-testid="dictation-toolbar">
        <div>
          <div className="dict-heading">
            <h2 className="view-title">Dictation review</h2>
            <span className="dict-mode" data-testid="extension-status-pill">
              {extLoaded ? "Extension active" : "Preview only"}
            </span>
          </div>
          <p>
            {extLoaded
              ? "Choose a draft and dictate a sample. Review important changes before they land."
              : "Load dist/extension in Chrome and reload to try insertion and audio readback."}
          </p>
        </div>
        {extLoaded && (
          <div className="dict-tools">
            <button className="btn" type="button" onClick={() => preview.current?.showModal()}>
              Try your own text
            </button>
            <button
              type="button"
              className="btn"
              data-testid="reset-composers-btn"
              onClick={() => {
                setEmailBody(initialEmail);
                setChatBody(initialChat);
                setFocusedComposer("email");
                window.dispatchEvent(new Event("speechify-reset-dictation"));
              }}
            >
              Reset drafts
            </button>
          </div>
        )}
      </div>
      {extLoaded ? (
        <>
          <dialog ref={preview} aria-labelledby="preview-title" className="dict-modal">
            <TranscriptPreview />
            <button type="button" className="btn" onClick={() => preview.current?.close()}>
              Back to drafts
            </button>
          </dialog>
          <div className="dict-grid" data-testid="composers-grid">
            <article
              className="dict-composer"
              data-testid="composer-card-email"
              data-selected={focusedComposer === "email"}
            >
              <div className="dict-row">
                <h3>
                  <svg
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    aria-hidden="true"
                  >
                    <rect x="2" y="5" width="20" height="14" rx="3" />
                    <path d="m3 7 9 6 9-6" />
                  </svg>
                  Email draft
                </h3>
                <span data-testid="focus-badge-email">
                  {focusedComposer === "email" ? "Focused" : "Inactive"}
                </span>
              </div>
              <div className="dict-sub">
                <b>To</b> Maya Chen <span>·</span> Q3 renewal
              </div>
              <textarea
                id="composer-email"
                data-testid="composer-email"
                value={emailBody}
                onFocus={() => setFocusedComposer("email")}
                onChange={(e) => setEmailBody(e.target.value)}
                aria-label="Email draft"
              />
            </article>
            <article
              className="dict-composer"
              data-testid="composer-card-chat"
              data-selected={focusedComposer === "chat"}
            >
              <div className="dict-row">
                <h3>
                  <svg
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    aria-hidden="true"
                  >
                    <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 3V7a3 3 0 0 1 3-3Z" />
                    <path d="M7 9h10M7 13h6" />
                  </svg>
                  Team chat
                </h3>
                <span data-testid="focus-badge-chat">
                  {focusedComposer === "chat" ? "Focused" : "Inactive"}
                </span>
              </div>
              <div className="dict-sub">
                <b># product-ops</b>
              </div>
              <div className="dict-message">
                <span>AL</span>
                <div>
                  <b>Alex</b> Can we confirm the renewal fee?
                </div>
              </div>
              <textarea
                id="composer-chat"
                data-testid="composer-chat"
                value={chatBody}
                onFocus={() => setFocusedComposer("chat")}
                onChange={(e) => setChatBody(e.target.value)}
                aria-label="Team chat"
              />
            </article>
          </div>
          <div id="dict-dock-slot" />
        </>
      ) : (
        <TranscriptPreview key={resetEpoch} />
      )}
      <details className="tech-drawer" data-testid="dictation-technical-details">
        <summary>
          <span>Technical details</span>
          <span className="pill pill-neutral mono">
            {fixturesData?.fixtures.length ?? 5} sample phrases · local only
          </span>
        </summary>
        <div className="tech-drawer-body">
          <p className="card-desc" style={{ margin: 0 }}>
            Unpacked Chrome Manifest V3 extension (<code className="mono">dist/extension</code>) scoped
            strictly to <code className="mono">http://127.0.0.1/*</code> and{" "}
            <code className="mono">http://localhost/*</code> with zero broad permissions. Pending reviews bind
            to the exact <code className="mono">HTMLTextAreaElement</code> instance, selection range, and text
            snapshot.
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
