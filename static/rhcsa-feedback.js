(() => {
  "use strict";

  const API_URL = "/api/rhcsa/feedback";

  const styles = `
    .rhcsa-feedback-control {
      display: flex;
      align-items: center;
      gap: 8px;
      position: relative;
    }

    .rhcsa-feedback-label {
      color: #cbd5e1;
      font-size: 13px;
      white-space: nowrap;
    }

    .rhcsa-feedback-stars {
      display: flex;
      gap: 3px;
    }

    .rhcsa-feedback-star {
      padding: 2px;
      border: 0;
      background: transparent;
      color: #64748b;
      font-size: 22px;
      cursor: pointer;
      line-height: 1;
    }

    .rhcsa-feedback-star.active,
    .rhcsa-feedback-star:hover {
      color: #f5b942;
    }

    .rhcsa-feedback-popup {
      display: none;
      position: absolute;
      z-index: 1000;
      top: calc(100% + 10px);
      right: 0;
      width: 300px;
      padding: 16px;
      border: 1px solid #344154;
      border-radius: 8px;
      background: #172231;
      color: #dce6f3;
      box-shadow: 0 8px 25px rgba(0, 0, 0, .35);
    }

    .rhcsa-feedback-popup.open {
      display: block;
    }

    .rhcsa-feedback-popup h4 {
      margin: 0 0 12px;
      font-size: 15px;
    }

    .rhcsa-feedback-popup textarea {
      width: 100%;
      min-height: 85px;
      box-sizing: border-box;
      margin: 8px 0 12px;
      padding: 10px;
      border: 1px solid #475569;
      border-radius: 5px;
      background: #0f1724;
      color: #e2e8f0;
      font: inherit;
      resize: vertical;
    }

    .rhcsa-feedback-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .rhcsa-feedback-submit {
      padding: 8px 14px;
      border: 0;
      border-radius: 5px;
      background: #2563eb;
      color: #fff;
      font-weight: 600;
      cursor: pointer;
    }

    .rhcsa-feedback-submit:disabled {
      opacity: .6;
      cursor: wait;
    }

    .rhcsa-feedback-status {
      min-height: 18px;
      font-size: 12px;
      color: #aab8ca;
    }

    .rhcsa-feedback-status.error {
      color: #f87171;
    }

    .rhcsa-feedback-status.success {
      color: #4ade80;
    }
  `;

  function addStyles() {
    if (document.getElementById("rhcsaFeedbackStyles")) return;

    const style = document.createElement("style");
    style.id = "rhcsaFeedbackStyles";
    style.textContent = styles;
    document.head.appendChild(style);
  }

  function getCurrentDocumentName() {
    const content = document.getElementById("documentContent");

    if (content?.dataset.documentName) {
      return content.dataset.documentName;
    }

    if (content?.dataset.name) {
      return content.dataset.name;
    }

    const selectedItem = document.querySelector(
      "#documentList [data-document-name].active, " +
      "#documentList [data-name].active, " +
      "#documentList .active[data-document]"
    );

    if (selectedItem) {
      return (
        selectedItem.dataset.documentName ||
        selectedItem.dataset.name ||
        selectedItem.dataset.document ||
        ""
      );
    }

    return "";
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {})
      },
      ...options
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.success === false) {
      throw new Error(data.error || "Unable to process feedback.");
    }

    return data;
  }

  function initialize() {
    const progressActions = document.querySelector(
      "#progressPanel .progress-actions"
    );

    if (!progressActions || document.getElementById("rhcsaFeedbackControl")) {
      return;
    }

    addStyles();

    const control = document.createElement("div");
    control.id = "rhcsaFeedbackControl";
    control.className = "rhcsa-feedback-control";

    control.innerHTML = `
      <span class="rhcsa-feedback-label">Rate this document</span>

      <div class="rhcsa-feedback-stars" role="radiogroup"
           aria-label="Document rating">
        ${[1, 2, 3, 4, 5].map(value => `
          <button
            type="button"
            class="rhcsa-feedback-star"
            data-rating="${value}"
            role="radio"
            aria-label="${value} out of 5 stars"
            aria-checked="false">★</button>
        `).join("")}
      </div>
    `;

    const popup = document.createElement("div");
    popup.id = "rhcsaFeedbackPopup";
    popup.className = "rhcsa-feedback-popup";

    popup.innerHTML = `
      <h4>Share your feedback</h4>

      <textarea
        id="rhcsaFeedbackComment"
        maxlength="2000"
        placeholder="Share your feedback..."></textarea>

      <div class="rhcsa-feedback-footer">
        <span
          id="rhcsaFeedbackStatus"
          class="rhcsa-feedback-status"
          role="status"
          aria-live="polite"></span>

        <button
          type="button"
          id="rhcsaFeedbackSubmit"
          class="rhcsa-feedback-submit">Submit</button>
      </div>
    `;

    control.appendChild(popup);
    progressActions.appendChild(control);

    const stars = control.querySelectorAll(".rhcsa-feedback-star");
    const commentInput = popup.querySelector("#rhcsaFeedbackComment");
    const submitButton = popup.querySelector("#rhcsaFeedbackSubmit");
    const statusText = popup.querySelector("#rhcsaFeedbackStatus");

    let selectedRating = 0;
    let activeDocument = "";

    function setStatus(message, error = false) {
      statusText.textContent = message;
      statusText.className =
        `rhcsa-feedback-status${error ? " error" : message ? " success" : ""}`;
    }

    function renderStars(rating) {
      stars.forEach(star => {
        const value = Number(star.dataset.rating);

        star.classList.toggle("active", value <= rating);
        star.setAttribute(
          "aria-checked",
          String(value === rating)
        );
      });
    }

    function resetRating() {
      selectedRating = 0;
      commentInput.value = "";
      renderStars(0);
      setStatus("");
    }

    async function loadFeedback(documentName) {
      if (!documentName) return;

      activeDocument = documentName;
      resetRating();

      const params = new URLSearchParams({
        name: documentName
      });

      try {
        const data = await request(
          `${API_URL}?${params.toString()}`
        );

        if (activeDocument !== documentName) return;

        if (data.feedback) {
          selectedRating = Number(data.feedback.rating) || 0;
          commentInput.value = data.feedback.feedback || "";
          renderStars(selectedRating);
        }
      } catch (error) {
        setStatus(error.message, true);
      }
    }

    stars.forEach(star => {
      star.addEventListener("click", () => {
        selectedRating = Number(star.dataset.rating);
        renderStars(selectedRating);
        popup.classList.add("open");
      });
    });

    submitButton.addEventListener("click", async () => {
      const documentName = getCurrentDocumentName();

      if (!documentName) {
        setStatus("Select a document first.", true);
        return;
      }

      if (!selectedRating) {
        setStatus("Select a star rating first.", true);
        return;
      }

      submitButton.disabled = true;
      setStatus("Submitting...");

      try {
        await request(API_URL, {
          method: "POST",
          body: JSON.stringify({
            name: documentName,
            rating: selectedRating,
            feedback: commentInput.value.trim()
          })
        });

        setStatus("Feedback saved.");
      } catch (error) {
        setStatus(error.message, true);
      } finally {
        submitButton.disabled = false;
      }
    });

    document.addEventListener("click", event => {
      if (!control.contains(event.target)) {
        popup.classList.remove("open");
      }
    });

    let previousDocument = "";

    const content = document.getElementById("documentContent");

    if (content) {
      const observer = new MutationObserver(() => {
        const currentDocument = getCurrentDocumentName();

        if (currentDocument && currentDocument !== previousDocument) {
          previousDocument = currentDocument;
          loadFeedback(currentDocument);
        }
      });

      observer.observe(content, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-document-name", "data-name"]
      });
    }

    document.addEventListener("rhcsa:document-selected", event => {
      const documentName = event.detail?.name;

      if (documentName) {
        previousDocument = documentName;
        loadFeedback(documentName);
      }
    });

    const initialDocument = getCurrentDocumentName();

    if (initialDocument) {
      previousDocument = initialDocument;
      loadFeedback(initialDocument);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize);
  } else {
    initialize();
  }
})();
