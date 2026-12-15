import { DICTATION_FIXTURES, evaluateDictationRewrite } from "../shared/dictationClassifier.js";
import type { DictationFixture, DictationFixtureId, DictationReviewDecision } from "../shared/types.js";

interface PendingTargetBinding {
  /** Exact DOM node instance that initiated dictation */
  element: HTMLTextAreaElement;
  pageUrl: string;
  fieldId: string;
  selectionStart: number;
  selectionEnd: number;
  snapshotText: string;
}

interface PendingReviewState {
  fixture: DictationFixture;
  decision: DictationReviewDecision;
  binding: PendingTargetBinding;
  status: "ACTIVE" | "PAUSED_OTHER_FIELD" | "TARGET_DRIFTED" | "INVALIDATED_DETACHED";
  driftReason: string | null;
  currentFocusedFieldId: string | null;
}

declare const chrome: {
  runtime?: {
    getURL?: (path: string) => string;
  };
};

const COMPOSER_SELECTOR = "#composer-email, #composer-chat";

function isComposerElement(el: Element | null): el is HTMLTextAreaElement {
  return el instanceof HTMLTextAreaElement && (el.id === "composer-email" || el.id === "composer-chat");
}

function composerLabel(fieldId: string | null | undefined): string {
  if (fieldId === "composer-email") return "Email draft";
  if (fieldId === "composer-chat") return "Team chat";
  return fieldId || "Draft";
}

function insertTextAtSelection(
  el: HTMLTextAreaElement,
  textToInsert: string,
  selStart: number,
  selEnd: number
): void {
  const before = el.value.slice(0, selStart);
  const after = el.value.slice(selEnd);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before) && !/^\s/.test(textToInsert);
  const needsTrailingSpace = /^[\p{L}\p{N}]/u.test(after) && !/\s$/.test(textToInsert);
  const insertion = (needsLeadingSpace ? " " : "") + textToInsert + (needsTrailingSpace ? " " : "");
  const nextValue = `${before}${insertion}${after}`;
  const nextCaret = before.length + insertion.length;

  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  if (nativeSetter) {
    nativeSetter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }

  el.focus();
  el.setSelectionRange(nextCaret, nextCaret);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function getAudioUrl(filename: string): string {
  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getURL === "function") {
    return chrome.runtime.getURL(`audio/${filename}`);
  }
  return `/api/audio/${filename}`;
}

function postLocalAudit(payload: {
  fixtureId: string;
  targetFieldId: string;
  action: string;
  outcome: string;
  insertedText: string;
}): void {
  fetch("/api/dictation/audit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(() => {
      window.dispatchEvent(new CustomEvent("speechify-dictation-audit-updated"));
    })
    .catch(() => {
      // Non-blocking audit log
    });
}

function quoteChange(text: string, fragment: string): string {
  const start = text.toLowerCase().indexOf(fragment.toLowerCase());
  const quote = document.createElement("span");
  if (!fragment || start < 0) {
    quote.textContent = text;
  } else {
    const mark = document.createElement("mark");
    mark.textContent = text.slice(start, start + fragment.length);
    quote.append(text.slice(0, start), mark, text.slice(start + fragment.length));
  }
  return quote.innerHTML;
}

async function drawWaveform(url: string, canvas: HTMLCanvasElement) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Audio unavailable");
  const context = new OfflineAudioContext(1, 1, 16000);
  const buffer = await context.decodeAudioData(await res.arrayBuffer());
  const samples = buffer.getChannelData(0);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const bars = 64;
  const stride = samples.length / bars;
  ctx.fillStyle = "#2f43fa";
  for (let i = 0; i < bars; i++) {
    let peak = 0;
    for (let j = Math.floor(i * stride); j < Math.floor((i + 1) * stride); j++) {
      peak = Math.max(peak, Math.abs(samples[j]));
    }
    const height = Math.max(4, Math.sqrt(peak) * canvas.height);
    ctx.beginPath();
    ctx.roundRect(i * 6, (canvas.height - height) / 2, 4, height, 2);
    ctx.fill();
  }
}

function getReviewCopy(pending: PendingReviewState): {
  title: string;
  badge: string;
  spokenLabel: string;
  spokenValue: string;
  proposedLabel: string;
  proposedValue: string;
  primaryCta: string;
} {
  const change = pending.decision.changes[0];
  if (pending.decision.action === "CONFIRM_SELF_CORRECTION") {
    return {
      title: "Spoken self-correction detected",
      badge: "Self-correction",
      spokenLabel: "Spoken correction",
      spokenValue:
        pending.fixture.rawTranscript.match(/\$[\d,]+/g)?.join(" → ") ?? pending.fixture.rawTranscript,
      proposedLabel: "Final intended text",
      proposedValue: change?.rewriteFragment ?? pending.fixture.polishedRewrite,
      primaryCta: `Insert ${change?.rewriteFragment ?? "text"}`
    };
  }
  if (change?.kind === "AMOUNT_CHANGED") {
    return {
      title: "Amount changed before insert",
      badge: "Hold · Review",
      spokenLabel: "Spoken amount",
      spokenValue: change.rawFragment,
      proposedLabel: "Proposed amount",
      proposedValue: change.rewriteFragment,
      primaryCta: "Keep spoken amount"
    };
  }
  if (change?.kind === "DATE_CHANGED") {
    return {
      title: "Date changed before insert",
      badge: "Hold · Review",
      spokenLabel: "Spoken date",
      spokenValue: change.rawFragment,
      proposedLabel: "Proposed date",
      proposedValue: change.rewriteFragment,
      primaryCta: "Keep spoken date"
    };
  }
  if (change?.kind === "NEGATION_FLIPPED") {
    return {
      title: "Instruction wording flipped before insert",
      badge: "Hold · Review",
      spokenLabel: "Spoken wording",
      spokenValue: pending.fixture.rawTranscript.split(" ").slice(0, 3).join(" "),
      proposedLabel: "Proposed rewrite",
      proposedValue: pending.fixture.polishedRewrite.split(" ")[0],
      primaryCta: "Keep spoken wording"
    };
  }
  return {
    title: "Material change detected before insert",
    badge: "Hold · Review",
    spokenLabel: "Spoken text",
    spokenValue: change?.rawFragment ?? pending.fixture.rawTranscript,
    proposedLabel: "Proposed rewrite",
    proposedValue: change?.rewriteFragment ?? pending.fixture.polishedRewrite,
    primaryCta: "Keep spoken wording"
  };
}

function initExtension(): void {
  if (document.documentElement.dataset.speechifyDictationExt === "loaded") {
    return;
  }
  document.documentElement.dataset.speechifyDictationExt = "loaded";
  window.dispatchEvent(new CustomEvent("speechify-dictation-ext-ready"));

  let lastFocusedComposer: HTMLTextAreaElement | null = null;
  let pending: PendingReviewState | null = null;
  let toastMessage: { text: string; warn?: boolean } | null = null;
  let readbackAudio: HTMLAudioElement | null = null;
  let readbackPlaying = false;
  let waveFrame = 0;

  const dock = document.createElement("aside");
  dock.id = "sdrev-dock";
  dock.className = "sdrev-dock is-idle";
  dock.setAttribute("data-testid", "sdrev-dock");
  dock.setAttribute("aria-label", "Dictation review dock");
  dock.hidden = true;
  document.body.appendChild(dock);

  const evaluateBindingIntegrity = (
    binding: PendingTargetBinding
  ): { ok: boolean; detached: boolean; reason: string | null } => {
    const label = composerLabel(binding.fieldId);
    if (!binding.element.isConnected) {
      return {
        ok: false,
        detached: true,
        reason: `Original ${label} was closed or replaced. Pending insert invalidated; any new draft stays untouched.`
      };
    }
    const currentById = document.getElementById(binding.fieldId);
    if (currentById !== binding.element) {
      return {
        ok: false,
        detached: true,
        reason: `${label} was replaced by a new composer instance. Pending insert invalidated.`
      };
    }
    if (window.location.href !== binding.pageUrl) {
      return {
        ok: false,
        detached: false,
        reason: "Page URL changed while review was pending."
      };
    }
    if (binding.element.value !== binding.snapshotText) {
      return {
        ok: false,
        detached: false,
        reason: `${label} text was edited while review was pending.`
      };
    }
    if (
      binding.element.selectionStart !== binding.selectionStart ||
      binding.element.selectionEnd !== binding.selectionEnd
    ) {
      return {
        ok: false,
        detached: false,
        reason: `Cursor in ${label} moved while review was pending.`
      };
    }
    return { ok: true, detached: false, reason: null };
  };

  const syncReadbackButton = () => {
    const btn = dock.querySelector('[data-testid="sdrev-readback-btn"]') as HTMLButtonElement | null;
    if (!btn) return;
    btn.textContent = readbackPlaying ? "Playing original..." : "Hear original";
    btn.setAttribute("aria-pressed", readbackPlaying ? "true" : "false");
  };

  const stopReadback = () => {
    cancelAnimationFrame(waveFrame);
    if (readbackAudio) {
      readbackAudio.pause();
      readbackAudio.src = "";
      readbackAudio = null;
    }
    readbackPlaying = false;
    syncReadbackButton();
  };

  const invalidateIfOriginalRemoved = (): boolean => {
    if (!pending) return false;
    if (pending.status === "INVALIDATED_DETACHED") return true;
    const currentById = document.getElementById(pending.binding.fieldId);
    if (!pending.binding.element.isConnected || currentById !== pending.binding.element) {
      stopReadback();
      const label = composerLabel(pending.binding.fieldId);
      pending.status = "INVALIDATED_DETACHED";
      pending.driftReason = `Original ${label} was closed or replaced. Pending insert invalidated; any new draft stays untouched.`;
      postLocalAudit({
        fixtureId: pending.fixture.id,
        targetFieldId: pending.binding.fieldId,
        action: pending.decision.action,
        outcome: "INVALIDATED_COMPOSER_REMOVED",
        insertedText: ""
      });
      return true;
    }
    return false;
  };

  const playReadback = (fixture: DictationFixture) => {
    stopReadback();
    const url = getAudioUrl(fixture.readbackAudioFile);
    const audio = new Audio(url);
    readbackAudio = audio;
    readbackPlaying = true;
    // Update the existing button in place so keyboard focus never drops to document.body
    syncReadbackButton();
    const wave = dock.querySelector<HTMLCanvasElement>(".sdrev-wave");
    if (wave) {
      wave.hidden = false;
      void drawWaveform(url, wave).catch(() => {
        wave.hidden = true;
      });
      const track = () => {
        if (readbackAudio !== audio || !readbackPlaying) return;
        const fraction = audio.duration ? audio.currentTime / audio.duration : 0;
        wave.style.setProperty("--elapsed", fraction * 100 + "%");
        waveFrame = requestAnimationFrame(track);
      };
      track();
    }
    const finishReadback = (failed: boolean) => {
      if (readbackAudio !== audio) return;
      cancelAnimationFrame(waveFrame);
      readbackAudio = null;
      readbackPlaying = false;
      syncReadbackButton();
      if (wave) wave.hidden = true;
      if (failed) {
        const status = dock.querySelector(".sdrev-audio-status");
        if (status) status.textContent = "Audio unavailable. Try again.";
      }
    };
    audio.addEventListener("ended", () => finishReadback(false), { once: true });
    audio.addEventListener("error", () => finishReadback(true), { once: true });
    audio.play().catch(() => finishReadback(true));
  };

  const syncDockVisibility = () => {
    const slot = document.getElementById("dict-dock-slot");
    if (slot && dock.parentNode !== slot) slot.appendChild(dock);
    const hasComposers = !!slot && document.querySelector(COMPOSER_SELECTOR) !== null;
    dock.hidden = !hasComposers;
    if (lastFocusedComposer && !lastFocusedComposer.isConnected) {
      lastFocusedComposer = null;
    }
    if (hasComposers && !lastFocusedComposer) {
      const emailEl = document.getElementById("composer-email");
      if (isComposerElement(emailEl)) {
        lastFocusedComposer = emailEl;
        if (document.activeElement !== emailEl) {
          emailEl.setSelectionRange(emailEl.value.length, emailEl.value.length);
        }
      }
    }
  };

  const handleDictateFixture = (fixtureId: DictationFixtureId) => {
    stopReadback();
    toastMessage = null;

    const fixture = DICTATION_FIXTURES.find((f) => f.id === fixtureId);
    if (!fixture) return;

    const activeEl = isComposerElement(document.activeElement)
      ? document.activeElement
      : lastFocusedComposer && lastFocusedComposer.isConnected
        ? lastFocusedComposer
        : null;

    if (!activeEl || !activeEl.isConnected) {
      toastMessage = { text: "Focus Email draft or Team chat first.", warn: true };
      render();
      return;
    }

    lastFocusedComposer = activeEl;
    const decision = evaluateDictationRewrite(
      fixture.rawTranscript,
      fixture.polishedRewrite,
      fixture.safeOriginalCleaned
    );

    if (decision.action === "AUTO_INSERT") {
      insertTextAtSelection(
        activeEl,
        decision.recommendedText,
        activeEl.selectionStart ?? activeEl.value.length,
        activeEl.selectionEnd ?? activeEl.value.length
      );
      pending = null;
      toastMessage = {
        text: `Inserted directly into ${composerLabel(activeEl.id)} (formatting cleanup only).`
      };
      postLocalAudit({
        fixtureId: fixture.id,
        targetFieldId: activeEl.id,
        action: decision.action,
        outcome: "INSERTED_DIRECTLY",
        insertedText: decision.recommendedText
      });
      render();
      return;
    }

    const binding: PendingTargetBinding = {
      element: activeEl,
      pageUrl: window.location.href,
      fieldId: activeEl.id,
      selectionStart: activeEl.selectionStart ?? activeEl.value.length,
      selectionEnd: activeEl.selectionEnd ?? activeEl.value.length,
      snapshotText: activeEl.value
    };

    pending = {
      fixture,
      decision,
      binding,
      status: "ACTIVE",
      driftReason: null,
      currentFocusedFieldId: activeEl.id
    };
    render();
  };

  const handleApplyPending = (textChoice: "SAFE_ORIGINAL" | "POLISHED_REWRITE") => {
    if (!pending) return;
    stopReadback();

    if (invalidateIfOriginalRemoved()) {
      toastMessage = {
        text: "Blocked: original draft was closed. New draft left untouched.",
        warn: true
      };
      render();
      return;
    }

    if (
      pending.status === "PAUSED_OTHER_FIELD" ||
      (isComposerElement(document.activeElement) && document.activeElement !== pending.binding.element)
    ) {
      pending.status = "PAUSED_OTHER_FIELD";
      toastMessage = {
        text: `Blocked: return focus to ${composerLabel(pending.binding.fieldId)} before inserting.`,
        warn: true
      };
      render();
      return;
    }

    const integrity = evaluateBindingIntegrity(pending.binding);
    if (!integrity.ok) {
      pending.status = integrity.detached ? "INVALIDATED_DETACHED" : "TARGET_DRIFTED";
      pending.driftReason = integrity.reason;
      toastMessage = {
        text: integrity.detached
          ? "Original draft was replaced. New draft left untouched."
          : "Draft changed while review was pending. Left untouched.",
        warn: true
      };
      postLocalAudit({
        fixtureId: pending.fixture.id,
        targetFieldId: pending.binding.fieldId,
        action: pending.decision.action,
        outcome: integrity.detached ? "INVALIDATED_COMPOSER_REMOVED" : "BLOCKED_TARGET_DRIFT",
        insertedText: ""
      });
      render();
      return;
    }

    const targetEl = pending.binding.element;
    const textToInsert =
      textChoice === "SAFE_ORIGINAL" ? pending.fixture.safeOriginalCleaned : pending.fixture.polishedRewrite;

    insertTextAtSelection(
      targetEl,
      textToInsert,
      pending.binding.selectionStart,
      pending.binding.selectionEnd
    );

    const insertedFieldId = pending.binding.fieldId;
    const fixtureId = pending.fixture.id;
    const action = pending.decision.action;

    pending = null;
    toastMessage = {
      text: `Inserted into ${composerLabel(insertedFieldId)}.`
    };
    postLocalAudit({
      fixtureId,
      targetFieldId: insertedFieldId,
      action,
      outcome: `APPROVED_${textChoice}`,
      insertedText: textToInsert
    });
    render();
  };

  const handleRebindAndInsert = () => {
    if (!pending) return;
    stopReadback();

    if (invalidateIfOriginalRemoved()) {
      toastMessage = {
        text: "Cannot rebind: original draft was closed. New draft left untouched.",
        warn: true
      };
      render();
      return;
    }

    const el = pending.binding.element;
    const textToInsert = pending.decision.recommendedText;
    insertTextAtSelection(
      el,
      textToInsert,
      el.selectionStart ?? el.value.length,
      el.selectionEnd ?? el.value.length
    );
    const fieldId = el.id;
    const fixtureId = pending.fixture.id;
    const action = pending.decision.action;
    pending = null;
    toastMessage = {
      text: `Rebound to current cursor in ${composerLabel(fieldId)} and inserted.`
    };
    postLocalAudit({
      fixtureId,
      targetFieldId: fieldId,
      action,
      outcome: "REBOUND_AND_INSERTED",
      insertedText: textToInsert
    });
    render();
  };

  const handleCopyRecovery = async () => {
    if (!pending) return;
    const text = pending.decision.recommendedText;
    const original = pending;
    try {
      await navigator.clipboard.writeText(text);
      if (pending !== original) return;
      toastMessage = { text: "Text copied. Draft left untouched." };
    } catch {
      if (pending !== original) return;
      toastMessage = { text: "Clipboard access unavailable.", warn: true };
    }
    render();
  };

  const handleDiscard = () => {
    stopReadback();
    pending = null;
    toastMessage = { text: "Pending dictation discarded. Draft unchanged." };
    render();
  };

  window.addEventListener("speechify-reset-dictation", () => {
    stopReadback();
    pending = null;
    toastMessage = null;
    selectedFixtureId = "material_amount_error";
    lastFocusedComposer = null;
    render();
  });

  let selectedFixtureId: DictationFixtureId = "material_amount_error";

  const render = () => {
    syncDockVisibility();
    if (dock.hidden) return;

    // Preserve keyboard focus inside the dock across any full re-render
    const focusedDockTestId =
      document.activeElement instanceof HTMLElement && dock.contains(document.activeElement)
        ? document.activeElement.getAttribute("data-testid")
        : null;

    const isExpanded = pending !== null;
    dock.className = `sdrev-dock ${isExpanded ? "is-expanded" : "is-idle"}`;

    const activeLabel = composerLabel(lastFocusedComposer?.id ?? "composer-email");
    const optionsHtml = DICTATION_FIXTURES.map(
      (f) => `<option value="${f.id}" ${f.id === selectedFixtureId ? "selected" : ""}>${f.label}</option>`
    ).join("");

    let reviewHtml = "";
    if (pending) {
      const boundLabel = composerLabel(pending.binding.fieldId);

      if (pending.status === "INVALIDATED_DETACHED") {
        reviewHtml = `
          <div class="sdrev-review-panel is-invalid" data-testid="sdrev-review-card" data-status="INVALIDATED_DETACHED" role="region" aria-label="Pending dictation invalidated">
            <div class="sdrev-review-top">
              <div class="sdrev-review-title">Pending insert invalidated — original ${boundLabel} was closed</div>
              <span class="sdrev-status-badge hold">Invalidated</span>
            </div>
            <div class="sdrev-review-sub">
              ${pending.driftReason ?? `Original ${boundLabel} was replaced. The new draft stays untouched.`}
            </div>
            <div class="sdrev-actions">
              <button type="button" class="sdrev-btn" data-sdrev-action="copy" data-testid="sdrev-copy-btn">
                Copy text
              </button>
              <button type="button" class="sdrev-btn" data-sdrev-action="cancel" data-testid="sdrev-dismiss-invalid-btn">
                Dismiss
              </button>
            </div>
          </div>
        `;
      } else if (pending.status === "PAUSED_OTHER_FIELD") {
        const otherLabel = composerLabel(pending.currentFocusedFieldId);
        reviewHtml = `
          <div class="sdrev-review-panel is-paused" data-testid="sdrev-review-card" data-status="PAUSED_OTHER_FIELD" role="region" aria-label="Pending dictation paused">
            <div class="sdrev-review-top">
              <div class="sdrev-review-title">Paused — focus moved to ${otherLabel}</div>
              <span class="sdrev-status-badge paused">Nothing inserted</span>
            </div>
            <div class="sdrev-review-sub">
              Pending insert stays bound to <strong>${boundLabel}</strong>. Return focus to <strong>${boundLabel}</strong> to review and apply.
            </div>
            <div class="sdrev-actions">
              <button type="button" class="sdrev-btn" data-sdrev-action="cancel" data-testid="sdrev-cancel-btn">
                Discard
              </button>
            </div>
          </div>
        `;
      } else if (pending.status === "TARGET_DRIFTED") {
        reviewHtml = `
          <div class="sdrev-review-panel is-invalid" data-testid="sdrev-review-card" data-status="TARGET_DRIFTED" role="region" aria-label="Target changed">
            <div class="sdrev-review-top">
              <div class="sdrev-review-title">${boundLabel} changed while review was pending</div>
              <span class="sdrev-status-badge hold">Left untouched</span>
            </div>
            <div class="sdrev-review-sub">
              ${pending.driftReason ?? "Original text or selection changed."} Choose a recovery action:
            </div>
            <div class="sdrev-actions">
              <button type="button" class="sdrev-btn sdrev-btn-primary" data-sdrev-action="rebind" data-testid="sdrev-rebind-btn">
                Rebind to cursor &amp; insert
              </button>
              <button type="button" class="sdrev-btn" data-sdrev-action="copy" data-testid="sdrev-copy-btn">
                Copy text
              </button>
              <button type="button" class="sdrev-btn" data-sdrev-action="cancel" data-testid="sdrev-cancel-btn">
                Discard
              </button>
            </div>
          </div>
        `;
      } else {
        const isSelfCorr = pending.decision.action === "CONFIRM_SELF_CORRECTION";
        const copy = getReviewCopy(pending);
        const spoken = pending.fixture.rawTranscript;
        const spokenTarget = isSelfCorr ? copy.proposedValue : copy.spokenValue;
        reviewHtml = `
          <div class="sdrev-review-panel ${isSelfCorr ? "is-self-correction" : "is-hold"}" data-testid="sdrev-review-card" data-status="${pending.decision.action}" role="region" aria-label="Dictation review">
            <div class="sdrev-review-top">
              <div class="sdrev-review-title">${copy.title}</div>
              <span class="sdrev-audio-status" role="status"></span>
              <canvas class="sdrev-wave" data-testid="sdrev-wave" width="384" height="60" aria-hidden="true" hidden></canvas>
              <span class="sdrev-status-badge ${isSelfCorr ? "self" : "hold"}">${copy.badge}</span>
            </div>

            <div class="sdrev-compare-grid">
              <div class="sdrev-compare-card spoken">
                <div class="sdrev-compare-label">${copy.spokenLabel}</div>
                <div class="sdrev-compare-value good">${copy.spokenValue}</div>
                <div class="sdrev-compare-quote">&ldquo;${quoteChange(spoken, spokenTarget)}&rdquo;</div>
              </div>
              <div class="sdrev-compare-card ${isSelfCorr ? "proposed-ok" : "proposed"}">
                <div class="sdrev-compare-label">${copy.proposedLabel}</div>
                <div class="sdrev-compare-value ${isSelfCorr ? "accent" : "bad"}">${copy.proposedValue}</div>
                <div class="sdrev-compare-quote">&ldquo;${quoteChange(pending.fixture.polishedRewrite, copy.proposedValue)}&rdquo;</div>
              </div>
            </div>

            <div class="sdrev-actions">
              ${
                isSelfCorr
                  ? `<button type="button" class="sdrev-btn sdrev-btn-primary" data-sdrev-action="apply-rewrite" data-testid="sdrev-apply-safe-btn">
                      ${copy.primaryCta}
                    </button>`
                  : `<button type="button" class="sdrev-btn sdrev-btn-primary" data-sdrev-action="apply-safe" data-testid="sdrev-apply-safe-btn">
                      ${copy.primaryCta}
                    </button>`
              }
              <button type="button" class="sdrev-btn" data-sdrev-action="readback" data-testid="sdrev-readback-btn" aria-pressed="${readbackPlaying ? "true" : "false"}">
                ${readbackPlaying ? "Playing original..." : "Hear original"}
              </button>
              ${
                !isSelfCorr
                  ? `<button type="button" class="sdrev-btn" data-sdrev-action="apply-rewrite" data-testid="sdrev-apply-rewrite-btn">
                      Accept rewrite
                    </button>`
                  : ""
              }
              <button type="button" class="sdrev-btn" data-sdrev-action="cancel" data-testid="sdrev-cancel-btn">
                Discard
              </button>
            </div>
          </div>
        `;
      }
    }

    const toastHtml = toastMessage
      ? `<div class="sdrev-toast ${toastMessage.warn ? "warn" : ""}" data-testid="sdrev-toast" role="status">${toastMessage.text}</div>`
      : "";

    dock.innerHTML = `
      <div class="sdrev-bar">
        <span class="sdrev-bar-brand">
          <span class="sdrev-bar-icon" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/>
              <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
              <path d="M12 19v2"/>
            </svg>
          </span>
          Dictation
        </span>
        <span class="sdrev-target-pill" data-testid="sdrev-target-pill">${
          pending
            ? pending.status === "INVALIDATED_DETACHED"
              ? "Invalidated"
              : `Bound: ${composerLabel(pending.binding.fieldId)}`
            : activeLabel
        }</span>
        <select class="sdrev-select" id="sdrev-fixture-select" data-testid="sdrev-fixture-select" aria-label="Dictation phrase">
          ${optionsHtml}
        </select>
        <button type="button" class="sdrev-btn sdrev-btn-primary" data-sdrev-action="dictate" data-testid="sdrev-dictate-btn">
          Dictate sample
        </button>
      </div>
      ${reviewHtml}
      ${toastHtml}
    `;

    const selectEl = dock.querySelector("#sdrev-fixture-select") as HTMLSelectElement | null;
    if (selectEl) {
      selectEl.addEventListener("change", () => {
        selectedFixtureId = selectEl.value as DictationFixtureId;
      });
    }

    dock.querySelectorAll("[data-sdrev-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.getAttribute("data-sdrev-action");
        if (action === "dictate") {
          handleDictateFixture(selectedFixtureId);
        } else if (action === "readback" && pending) {
          playReadback(pending.fixture);
        } else if (action === "apply-safe") {
          handleApplyPending("SAFE_ORIGINAL");
        } else if (action === "apply-rewrite") {
          handleApplyPending("POLISHED_REWRITE");
        } else if (action === "rebind") {
          handleRebindAndInsert();
        } else if (action === "copy") {
          handleCopyRecovery();
        } else if (action === "cancel") {
          handleDiscard();
        }
      });
    });

    if (focusedDockTestId) {
      const target = dock.querySelector(`[data-testid="${focusedDockTestId}"]`) as HTMLElement | null;
      if (target) {
        target.focus({ preventScroll: true });
      }
    }
  };

  // Keyboard shortcut: Escape cleanly discards pending review without mutating any draft
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && pending && !dock.hidden && !document.querySelector(".dict-modal[open]")) {
      ev.preventDefault();
      handleDiscard();
    }
  });

  document.addEventListener("focusin", (ev) => {
    const target = ev.target as Element | null;
    if (!isComposerElement(target)) return;

    lastFocusedComposer = target;

    if (pending) {
      stopReadback();
      if (invalidateIfOriginalRemoved()) {
        pending.currentFocusedFieldId = target.id;
        render();
        return;
      }

      if (target !== pending.binding.element) {
        pending.status = "PAUSED_OTHER_FIELD";
        pending.currentFocusedFieldId = target.id;
        render();
      } else {
        pending.currentFocusedFieldId = target.id;
        const integrity = evaluateBindingIntegrity(pending.binding);
        if (integrity.ok) {
          pending.status = "ACTIVE";
          pending.driftReason = null;
        } else {
          pending.status = integrity.detached ? "INVALIDATED_DETACHED" : "TARGET_DRIFTED";
          pending.driftReason = integrity.reason;
        }
        render();
      }
    } else {
      render();
    }
  });

  document.addEventListener("input", (ev) => {
    const target = ev.target as Element | null;
    if (!pending || !isComposerElement(target)) return;
    if (invalidateIfOriginalRemoved()) {
      render();
      return;
    }
    if (target === pending.binding.element) {
      const integrity = evaluateBindingIntegrity(pending.binding);
      if (!integrity.ok) {
        pending.status = integrity.detached ? "INVALIDATED_DETACHED" : "TARGET_DRIFTED";
        pending.driftReason = integrity.reason;
        render();
      }
    }
  });

  const observer = new MutationObserver(() => {
    const wasHidden = dock.hidden;
    const wasInvalidated = pending?.status === "INVALIDATED_DETACHED";
    const isNowInvalidated = invalidateIfOriginalRemoved();
    const newlyInvalidated = !wasInvalidated && isNowInvalidated;
    syncDockVisibility();
    if (!dock.hidden && (wasHidden || newlyInvalidated)) {
      render();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  syncDockVisibility();
  render();
}

initExtension();
