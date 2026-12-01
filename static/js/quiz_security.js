/**
 * LearnMate Quiz Security & Anti-Cheating Protection Module
 *
 * Implements strongest browser-supported exam protections:
 * - Pre-quiz full-screen entry gate & exit detection
 * - Accidental exit / refresh / navigation warnings (beforeunload, popstate, link interception)
 * - Keyboard shortcut blocking (note: OS-level shortcuts like Alt+F4 / Ctrl+W cannot be
 *   completely blocked by browser JavaScript in all contexts; we pair keydown blocking
 *   with beforeunload confirmation where supported)
 * - Right-click & text copy prevention on quiz content
 * - Real-time answer auto-save to backend + localStorage fallback
 * - Tab switching & window blur detection with debounced violation logging
 * - Custom confirmation modal & double-submit prevention
 */
(function () {
    'use strict';

    document.addEventListener('DOMContentLoaded', function () {
        const configEl = document.getElementById('quiz-security-config');
        const quizForm = document.getElementById('quiz-form');
        if (!configEl || !quizForm) return;

        let config = {};
        try {
            config = JSON.parse(configEl.textContent || '{}');
        } catch (err) {
            console.error('Failed to parse quiz security config:', err);
            return;
        }

        const quizGateEl = document.getElementById('quiz-security-gate');
        const quizWorkspaceEl = document.getElementById('quiz-workspace');
        const startQuizBtn = document.getElementById('start-protected-quiz-btn');
        const timerEl = document.getElementById('quiz-timer');
        const autosaveStatusEl = document.getElementById('autosave-status');
        const answeredCountEl = document.getElementById('answered-count');
        const tabSwitchBadgeEl = document.getElementById('tab-switch-counter');
        const fullscreenBadgeEl = document.getElementById('fullscreen-status-badge');
        const reenterFullscreenBtn = document.getElementById('reenter-fullscreen-btn');
        const openSubmitModalBtn = document.getElementById('open-submit-modal-btn');
        const confirmSubmitBtn = document.getElementById('confirm-submit-quiz-btn');
        const autoSubmittedInput = document.getElementById('auto-submitted-input');
        const submittingOverlay = document.getElementById('quiz-submitting-overlay');
        const shortcutToastEl = document.getElementById('security-toast-banner');
        const shortcutToastTextEl = document.getElementById('security-toast-text');

        const securityModalEl = document.getElementById('securityWarningModal');
        const securityModalTitle = document.getElementById('securityWarningModalTitle');
        const securityModalBody = document.getElementById('securityWarningModalBody');
        const securityModalMeta = document.getElementById('securityWarningModalMeta');
        const securityModalPrimaryBtn = document.getElementById('securityWarningPrimaryBtn');
        const securityModalContinueBtn = document.getElementById('securityWarningContinueBtn');
        const confirmSubmitModalEl = document.getElementById('confirmSubmitModal');
        const confirmSubmitSummary = document.getElementById('confirm-submit-summary');

        const securityWarningModal = securityModalEl && window.bootstrap
            ? new window.bootstrap.Modal(securityModalEl, { backdrop: 'static', keyboard: false })
            : null;
        const confirmSubmitModal = confirmSubmitModalEl && window.bootstrap
            ? new window.bootstrap.Modal(confirmSubmitModalEl)
            : null;

        const storageKey = `learnmate_quiz_${config.studentId}_${config.attemptId}`;
        const totalQuestions = document.querySelectorAll('.quiz-question-card').length;

        let quizStarted = false;
        let isSubmitting = false;
        let timerInterval = null;
        let timeRemaining = typeof config.remainingSeconds === 'number' ? config.remainingSeconds : 600;
        let tabSwitchCount = config.tabSwitchCount || 0;
        let fullscreenExitCount = config.fullscreenExitCount || 0;
        let lastTabViolationTime = 0;
        let lastShortcutViolationTime = 0;
        let toastTimeout = null;
        let ignoreNextBlurUntil = 0;

        function getCsrfToken() {
            const inputToken = quizForm.querySelector('input[name="csrfmiddlewaretoken"]');
            if (inputToken && inputToken.value) return inputToken.value;
            const name = 'csrftoken';
            if (document.cookie) {
                const cookies = document.cookie.split(';');
                for (let i = 0; i < cookies.length; i++) {
                    const c = cookies[i].trim();
                    if (c.startsWith(name + '=')) {
                        return decodeURIComponent(c.substring(name.length + 1));
                    }
                }
            }
            return '';
        }

        function isFullscreenSupported() {
            const docEl = document.documentElement;
            return Boolean(
                docEl.requestFullscreen ||
                docEl.webkitRequestFullscreen ||
                docEl.mozRequestFullScreen ||
                docEl.msRequestFullscreen
            );
        }

        function isInFullscreen() {
            return Boolean(
                document.fullscreenElement ||
                document.webkitFullscreenElement ||
                document.mozFullScreenElement ||
                document.msFullscreenElement
            );
        }

        function requestAppFullscreen() {
            const docEl = document.documentElement;
            try {
                if (docEl.requestFullscreen) {
                    return docEl.requestFullscreen();
                } else if (docEl.webkitRequestFullscreen) {
                    return Promise.resolve(docEl.webkitRequestFullscreen());
                } else if (docEl.mozRequestFullScreen) {
                    return Promise.resolve(docEl.mozRequestFullScreen());
                } else if (docEl.msRequestFullscreen) {
                    return Promise.resolve(docEl.msRequestFullscreen());
                }
            } catch (err) {
                return Promise.reject(err);
            }
            return Promise.reject(new Error('Fullscreen API not supported'));
        }

        function showSecurityToast(message) {
            if (!shortcutToastEl || !shortcutToastTextEl) return;
            shortcutToastTextEl.textContent = message;
            shortcutToastEl.classList.remove('d-none');
            if (toastTimeout) clearTimeout(toastTimeout);
            toastTimeout = setTimeout(() => {
                shortcutToastEl.classList.add('d-none');
            }, 3500);
        }

        function showSecurityWarningModal(options) {
            if (!securityWarningModal) {
                showSecurityToast(options.message);
                return;
            }
            if (securityModalTitle) securityModalTitle.textContent = options.title || 'Quiz Security Warning';
            if (securityModalBody) securityModalBody.textContent = options.message || '';
            if (securityModalMeta) {
                if (options.meta) {
                    securityModalMeta.textContent = options.meta;
                    securityModalMeta.classList.remove('d-none');
                } else {
                    securityModalMeta.classList.add('d-none');
                }
            }
            if (securityModalPrimaryBtn) {
                if (options.showFullscreenBtn && isFullscreenSupported()) {
                    securityModalPrimaryBtn.classList.remove('d-none');
                } else {
                    securityModalPrimaryBtn.classList.add('d-none');
                }
            }
            if (securityModalContinueBtn) {
                securityModalContinueBtn.textContent = options.continueText || 'I Understand, Continue Quiz';
            }
            securityWarningModal.show();
        }

        function updateFullscreenBadge() {
            if (!fullscreenBadgeEl) return;
            if (!config.securityEnabled || !config.fullscreenRequired) {
                fullscreenBadgeEl.classList.add('d-none');
                return;
            }
            fullscreenBadgeEl.classList.remove('d-none');
            if (isInFullscreen()) {
                fullscreenBadgeEl.className = 'badge bg-success-subtle text-success border border-success-subtle px-2 py-1';
                fullscreenBadgeEl.innerHTML = '<i class="bi bi-arrows-fullscreen me-1"></i>Full-Screen Active';
                if (reenterFullscreenBtn) reenterFullscreenBtn.classList.add('d-none');
            } else {
                fullscreenBadgeEl.className = 'badge bg-warning-subtle text-dark border border-warning px-2 py-1';
                fullscreenBadgeEl.innerHTML = '<i class="bi bi-fullscreen-exit me-1"></i>Full-Screen Exited';
                if (reenterFullscreenBtn && isFullscreenSupported()) {
                    reenterFullscreenBtn.classList.remove('d-none');
                }
            }
        }

        function updateTabSwitchBadge() {
            if (!tabSwitchBadgeEl) return;
            if (!config.securityEnabled || !config.tabSwitchDetection) {
                tabSwitchBadgeEl.classList.add('d-none');
                return;
            }
            tabSwitchBadgeEl.classList.remove('d-none');
            const maxAllowed = config.maxTabSwitches || 0;
            const limitText = maxAllowed > 0 ? ` / ${maxAllowed}` : '';
            tabSwitchBadgeEl.textContent = `Tab Switches: ${tabSwitchCount}${limitText}`;
            if (tabSwitchCount > 0) {
                tabSwitchBadgeEl.className = 'badge bg-danger text-white px-2 py-1';
            } else {
                tabSwitchBadgeEl.className = 'badge bg-light text-dark border px-2 py-1';
            }
        }

        function updateAnsweredCounter() {
            const checkedRadios = quizForm.querySelectorAll('input[type="radio"]:checked');
            const count = checkedRadios.length;
            if (answeredCountEl) {
                answeredCountEl.textContent = `${count} / ${totalQuestions} Answered`;
            }
            // Update visual selected highlight on labels
            quizForm.querySelectorAll('.quiz-option-label').forEach(lbl => {
                const radio = lbl.querySelector('input[type="radio"]');
                lbl.classList.toggle('quiz-option-selected', Boolean(radio && radio.checked));
            });
            return count;
        }

        function saveDraftLocal(questionId, value) {
            try {
                const current = JSON.parse(localStorage.getItem(storageKey) || '{}');
                current[String(questionId)] = value;
                localStorage.setItem(storageKey, JSON.stringify(current));
            } catch (err) {
                // Ignore storage quota errors
            }
        }

        function clearDraftLocal() {
            try {
                localStorage.removeItem(storageKey);
            } catch (err) {
                // Ignore
            }
        }

        function restoreUnsyncedLocalDrafts() {
            try {
                const draft = JSON.parse(localStorage.getItem(storageKey) || '{}');
                Object.keys(draft).forEach(qId => {
                    const val = draft[qId];
                    const existingChecked = quizForm.querySelector(`input[name="question_${qId}"]:checked`);
                    if (!existingChecked && ['A', 'B', 'C', 'D'].includes(val)) {
                        const radio = quizForm.querySelector(`input[name="question_${qId}"][value="${val}"]`);
                        if (radio) {
                            radio.checked = true;
                            autosaveAnswerToServer(qId, val);
                        }
                    }
                });
            } catch (err) {
                // Ignore malformed localStorage
            }
            updateAnsweredCounter();
        }

        function setAutosaveState(state, text) {
            if (!autosaveStatusEl) return;
            autosaveStatusEl.classList.remove('text-muted', 'text-warning', 'text-success', 'text-danger');
            if (state === 'saving') {
                autosaveStatusEl.classList.add('text-warning');
                autosaveStatusEl.innerHTML = `<i class="bi bi-cloud-arrow-up me-1"></i>${text}`;
            } else if (state === 'saved') {
                autosaveStatusEl.classList.add('text-success');
                autosaveStatusEl.innerHTML = `<i class="bi bi-cloud-check-fill me-1"></i>${text}`;
            } else if (state === 'error') {
                autosaveStatusEl.classList.add('text-danger');
                autosaveStatusEl.innerHTML = `<i class="bi bi-exclamation-circle me-1"></i>${text}`;
            } else {
                autosaveStatusEl.classList.add('text-muted');
                autosaveStatusEl.innerHTML = `<i class="bi bi-shield-check me-1"></i>${text}`;
            }
        }

        function autosaveAnswerToServer(questionId, selectedAnswer) {
            if (isSubmitting) return;
            setAutosaveState('saving', 'Saving answer...');
            fetch(config.autosaveUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': getCsrfToken(),
                    'X-Requested-With': 'XMLHttpRequest'
                },
                body: JSON.stringify({
                    attempt_id: config.attemptId,
                    question_id: questionId,
                    selected_answer: selectedAnswer
                })
            })
                .then(res => res.json().then(data => ({ ok: res.ok, data })))
                .then(({ ok, data }) => {
                    if (ok && data.status === 'saved') {
                        const now = new Date();
                        const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                        setAutosaveState('saved', `Saved at ${timeStr}`);
                    } else {
                        setAutosaveState('error', data.message || 'Save failed');
                    }
                })
                .catch(() => {
                    setAutosaveState('error', 'Offline backup saved');
                });
        }

        function reportViolation(violationType, details) {
            if (!config.securityEnabled || isSubmitting || !quizStarted) {
                return Promise.resolve(null);
            }
            return fetch(config.violationUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': getCsrfToken(),
                    'X-Requested-With': 'XMLHttpRequest'
                },
                body: JSON.stringify({
                    attempt_id: config.attemptId,
                    violation_type: violationType,
                    details: details || ''
                })
            })
                .then(res => res.json())
                .then(data => {
                    if (typeof data.tab_switch_count === 'number') {
                        tabSwitchCount = data.tab_switch_count;
                        updateTabSwitchBadge();
                    }
                    if (typeof data.fullscreen_exit_count === 'number') {
                        fullscreenExitCount = data.fullscreen_exit_count;
                    }
                    if (data.auto_submit) {
                        finalizeQuizSubmission(true, 'Maximum allowed tab-switch warnings exceeded. Submitting quiz according to security policy.');
                    }
                    return data;
                })
                .catch(() => null);
        }

        function handleTabSwitchViolation(source) {
            if (!quizStarted || isSubmitting || !config.securityEnabled || !config.tabSwitchDetection) return;
            const now = Date.now();
            if (now < ignoreNextBlurUntil) return;
            if (now - lastTabViolationTime < 1200) return;
            lastTabViolationTime = now;

            reportViolation('tab_switch', `Triggered via ${source}`).then(data => {
                if (data && data.auto_submit) return;
                const currentCount = data && typeof data.tab_switch_count === 'number'
                    ? data.tab_switch_count
                    : tabSwitchCount + 1;
                const maxAllowed = config.maxTabSwitches || 0;
                const metaText = maxAllowed > 0
                    ? `Recorded Violation #${currentCount} (Allowed warnings: ${maxAllowed})`
                    : `Recorded Violation #${currentCount}`;

                showSecurityWarningModal({
                    title: 'Tab Switching Detected',
                    message: 'Warning! Do not switch tabs during the examination.',
                    meta: metaText,
                    showFullscreenBtn: config.fullscreenRequired && !isInFullscreen(),
                    continueText: 'Return to Quiz'
                });
            });
        }

        function handleBeforeUnload(e) {
            if (!quizStarted || isSubmitting) return;
            const warning = 'Your quiz is in progress. Are you sure you want to leave?';
            e.preventDefault();
            e.returnValue = warning;
            return warning;
        }

        function formatTimer(sec) {
            const safeSec = Math.max(0, sec);
            const m = Math.floor(safeSec / 60);
            const s = safeSec % 60;
            return `${m < 10 ? '0' + m : m}:${s < 10 ? '0' + s : s}`;
        }

        function startTimer() {
            if (!timerEl) return;
            timerEl.textContent = formatTimer(timeRemaining);
            if (timeRemaining <= 0) {
                finalizeQuizSubmission(true, 'Time is up! Submitting your quiz now.');
                return;
            }
            timerInterval = setInterval(function () {
                if (isSubmitting) {
                    clearInterval(timerInterval);
                    return;
                }
                timeRemaining--;
                timerEl.textContent = formatTimer(timeRemaining);
                if (timeRemaining <= 60) {
                    timerEl.classList.add('quiz-timer-urgent');
                }
                if (timeRemaining <= 0) {
                    clearInterval(timerInterval);
                    finalizeQuizSubmission(true, 'Time is up! Submitting your quiz now.');
                }
            }, 1000);
        }

        function finalizeQuizSubmission(isAuto, noticeText) {
            if (isSubmitting) return;
            isSubmitting = true;

            if (timerInterval) {
                clearInterval(timerInterval);
                timerInterval = null;
            }

            window.removeEventListener('beforeunload', handleBeforeUnload);

            if (securityWarningModal) {
                try { securityWarningModal.hide(); } catch (err) {}
            }
            if (confirmSubmitModal) {
                try { confirmSubmitModal.hide(); } catch (err) {}
            }

            if (autoSubmittedInput) {
                autoSubmittedInput.value = isAuto ? '1' : '0';
            }

            if (openSubmitModalBtn) {
                openSubmitModalBtn.disabled = true;
                openSubmitModalBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Submitting...';
            }
            if (confirmSubmitBtn) {
                confirmSubmitBtn.disabled = true;
            }

            if (submittingOverlay) {
                const overlayMsg = document.getElementById('quiz-submitting-message');
                if (overlayMsg && noticeText) {
                    overlayMsg.textContent = noticeText;
                }
                submittingOverlay.classList.remove('d-none');
            }

            clearDraftLocal();

            // Submit after painting lock overlay while inputs remain enabled in DOM for POST payload
            setTimeout(function () {
                quizForm.submit();
            }, 80);
        }

        function activateQuizSession() {
            if (quizStarted) return;
            quizStarted = true;

            if (quizGateEl) quizGateEl.classList.add('d-none');
            if (quizWorkspaceEl) quizWorkspaceEl.classList.remove('d-none');

            // Lock browser history back button during active quiz
            try {
                window.history.pushState({ quizProtected: true }, '', window.location.href);
            } catch (err) {}

            window.addEventListener('beforeunload', handleBeforeUnload);

            document.body.classList.add('quiz-mode-active');
            updateFullscreenBadge();
            updateTabSwitchBadge();
            restoreUnsyncedLocalDrafts();
            startTimer();
        }

        // Answer change auto-save listeners
        quizForm.addEventListener('change', function (e) {
            if (isSubmitting) {
                e.preventDefault();
                return;
            }
            const target = e.target;
            if (target && target.type === 'radio' && target.name && target.name.startsWith('question_')) {
                const questionId = target.name.replace('question_', '');
                const val = target.value;
                updateAnsweredCounter();
                saveDraftLocal(questionId, val);
                autosaveAnswerToServer(questionId, val);
            }
        });

        // Prevent direct form submit bypassing confirmation modal
        quizForm.addEventListener('submit', function (e) {
            if (!isSubmitting) {
                e.preventDefault();
                if (openSubmitModalBtn) openSubmitModalBtn.click();
            }
        });

        // Submit button -> Custom Bootstrap confirmation modal
        if (openSubmitModalBtn) {
            openSubmitModalBtn.addEventListener('click', function () {
                if (isSubmitting) return;
                const answered = updateAnsweredCounter();
                const unanswered = Math.max(0, totalQuestions - answered);
                if (confirmSubmitSummary) {
                    if (unanswered > 0) {
                        confirmSubmitSummary.innerHTML = `You have answered <strong>${answered} of ${totalQuestions}</strong> questions. <span class="text-danger fw-semibold">${unanswered} question(s) are unanswered.</span>`;
                    } else {
                        confirmSubmitSummary.innerHTML = `You have answered all <strong>${totalQuestions}</strong> questions. Ready to lock and submit your quiz?`;
                    }
                }
                if (confirmSubmitModal) {
                    confirmSubmitModal.show();
                } else {
                    finalizeQuizSubmission(false);
                }
            });
        }

        if (confirmSubmitBtn) {
            confirmSubmitBtn.addEventListener('click', function () {
                finalizeQuizSubmission(false, 'Locking answers and grading your quiz...');
            });
        }

        // Prevent accidental navigation via page/navbar links while quiz is active
        document.addEventListener('click', function (e) {
            if (!quizStarted || isSubmitting) return;
            const link = e.target.closest('a[href]');
            if (!link) return;
            const href = link.getAttribute('href') || '';
            if (href === '#' || href.startsWith('javascript:')) return;

            e.preventDefault();
            e.stopPropagation();
            showSecurityWarningModal({
                title: 'Navigation Blocked',
                message: 'Your quiz is in progress. Are you sure you want to leave? Please submit your quiz before navigating away.',
                showFullscreenBtn: false,
                continueText: 'Stay on Quiz'
            });
        }, true);

        // Prevent accidental Back button navigation
        window.addEventListener('popstate', function () {
            if (!quizStarted || isSubmitting) return;
            try {
                window.history.pushState({ quizProtected: true }, '', window.location.href);
            } catch (err) {}
            showSecurityWarningModal({
                title: 'Navigation Blocked',
                message: 'Your quiz is in progress. Please submit your quiz before leaving this page.',
                showFullscreenBtn: false,
                continueText: 'Continue Quiz'
            });
            reportViolation('navigation_attempt', 'Browser back navigation attempted');
        });

        // Keyboard shortcut & right-click / copy blocking
        if (config.securityEnabled && config.blockShortcuts) {
            document.addEventListener('keydown', function (e) {
                if (!quizStarted || isSubmitting) return;

                const key = (e.key || '').toLowerCase();
                const code = e.keyCode || e.which;
                const ctrlOrCmd = e.ctrlKey || e.metaKey;

                const isBlocked =
                    code === 116 || key === 'f5' ||                           // F5
                    (ctrlOrCmd && key === 'r') ||                             // Ctrl+R / Ctrl+Shift+R
                    (ctrlOrCmd && key === 'w') ||                             // Ctrl+W
                    (e.altKey && (code === 115 || key === 'f4')) ||           // Alt+F4
                    (ctrlOrCmd && key === 'u') ||                             // Ctrl+U
                    (ctrlOrCmd && key === 's') ||                             // Ctrl+S
                    (ctrlOrCmd && key === 'p') ||                             // Ctrl+P
                    (ctrlOrCmd && ['c', 'x', 'a'].includes(key)) ||           // Copy/Cut/SelectAll
                    code === 123 || key === 'f12' ||                          // F12 DevTools
                    (ctrlOrCmd && e.shiftKey && ['i', 'j', 'c'].includes(key)) ||
                    code === 27 || key === 'escape';                          // Escape

                if (isBlocked) {
                    e.preventDefault();
                    e.stopPropagation();
                    showSecurityToast('Keyboard shortcut blocked during active examination.');
                    const now = Date.now();
                    if (now - lastShortcutViolationTime > 4000) {
                        lastShortcutViolationTime = now;
                        reportViolation('shortcut_attempt', `Blocked key: ${e.key || code}`);
                    }
                    return false;
                }
            }, true);

            document.addEventListener('contextmenu', function (e) {
                if (!quizStarted || isSubmitting) return;
                e.preventDefault();
                showSecurityToast('Right-click menu is disabled during the quiz.');
            });

            if (quizWorkspaceEl) {
                ['copy', 'cut', 'selectstart', 'dragstart'].forEach(evtName => {
                    quizWorkspaceEl.addEventListener(evtName, function (e) {
                        if (!quizStarted || isSubmitting) return;
                        e.preventDefault();
                        if (evtName === 'copy' || evtName === 'cut') {
                            showSecurityToast('Copying quiz content is disabled.');
                        }
                    });
                });
            }
        }

        // Tab switch & window minimize / blur detection
        if (config.securityEnabled && config.tabSwitchDetection) {
            document.addEventListener('visibilitychange', function () {
                if (document.hidden || document.visibilityState === 'hidden') {
                    handleTabSwitchViolation('visibilitychange');
                }
            });

            window.addEventListener('blur', function () {
                // Defer slightly so internal focus shifts or fullscreen transitions settle
                setTimeout(function () {
                    if (!document.hasFocus()) {
                        handleTabSwitchViolation('window_blur');
                    }
                }, 150);
            });
        }

        // Full-screen monitoring
        function onFullscreenChange() {
            if (!quizStarted || isSubmitting) return;
            updateFullscreenBadge();
            if (config.securityEnabled && config.fullscreenRequired && !isInFullscreen()) {
                ignoreNextBlurUntil = Date.now() + 800;
                reportViolation('fullscreen_exit', 'Student exited full-screen mode').then(() => {
                    showSecurityWarningModal({
                        title: 'Full-Screen Mode Exited',
                        message: 'Warning! You exited full-screen mode. Please re-enter full-screen mode to continue your examination.',
                        meta: `Full-screen exits recorded: ${fullscreenExitCount}`,
                        showFullscreenBtn: true,
                        continueText: 'Continue Quiz'
                    });
                });
            }
        }

        document.addEventListener('fullscreenchange', onFullscreenChange);
        document.addEventListener('webkitfullscreenchange', onFullscreenChange);

        function enterFullscreenAndContinue() {
            ignoreNextBlurUntil = Date.now() + 1000;
            requestAppFullscreen()
                .then(() => {
                    updateFullscreenBadge();
                    if (securityWarningModal) {
                        try { securityWarningModal.hide(); } catch (err) {}
                    }
                })
                .catch(() => {
                    updateFullscreenBadge();
                    showSecurityToast('Full-screen mode was blocked by browser settings.');
                });
        }

        if (reenterFullscreenBtn) {
            reenterFullscreenBtn.addEventListener('click', enterFullscreenAndContinue);
        }
        if (securityModalPrimaryBtn) {
            securityModalPrimaryBtn.addEventListener('click', enterFullscreenAndContinue);
        }

        // Start button / Initial gate handling
        if (config.securityEnabled && config.fullscreenRequired && quizGateEl) {
            if (!isFullscreenSupported()) {
                const noteEl = document.getElementById('fullscreen-unsupported-note');
                if (noteEl) noteEl.classList.remove('d-none');
                if (startQuizBtn) {
                    startQuizBtn.innerHTML = '<i class="bi bi-shield-lock-fill me-2"></i>Start Protected Quiz';
                }
            }

            if (startQuizBtn) {
                startQuizBtn.addEventListener('click', function () {
                    ignoreNextBlurUntil = Date.now() + 1000;
                    if (isFullscreenSupported()) {
                        requestAppFullscreen()
                            .then(() => {
                                activateQuizSession();
                            })
                            .catch(() => {
                                // Allow starting if browser denies fullscreen (e.g. mobile/iframe)
                                activateQuizSession();
                            });
                    } else {
                        activateQuizSession();
                    }
                });
            }
        } else {
            activateQuizSession();
        }
    });
})();

