/** The dashboard's Start session dialog. The dashboard supplies the choices and sends the request. */
(() => {
  'use strict';

  function create({ onOpen, onClose, start, onStartError }) {
    const toggle = document.getElementById('launcher-toggle');
    const dialog = document.getElementById('launcher');
    const profile = document.getElementById('profile');
    const cancel = document.getElementById('launcher-cancel');
    const submit = document.getElementById('start');
    const error = document.getElementById('launcher-error');
    let previous;
    let opening = 0;
    let pending = false;
    let connected = false;
    let ready = false;

    function close() {
      if (!dialog.open) return;
      toggle.setAttribute('aria-expanded', 'false');
      dialog.close();
      error.textContent = '';
      onClose();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      if (document.activeElement === document.body) toggle.focus();
    }

    // Keep the current focus until showModal so a mouse user can return to it.
    toggle.addEventListener('mousedown', event => {
      if (event.button === 0) event.preventDefault();
    });
    toggle.addEventListener('click', () => {
      if (dialog.open) { close(); return; }
      if (toggle.hidden) return;
      opening++;
      previous = document.activeElement;
      error.textContent = '';
      toggle.setAttribute('aria-expanded', 'true');
      dialog.showModal();
      dialog.scrollTop = 0;
      profile.focus();
      onOpen();
    });
    cancel.addEventListener('click', close);
    // Let the browser dismiss an open select or list of suggestions first.
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    // A modal's backdrop (including the toggle beneath it) receives clicks
    // on the dialog itself. Neither a window blur nor a field blur is a click.
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX >= box.right ||
          event.clientY < box.top || event.clientY >= box.bottom) close();
    });
    dialog.addEventListener('keydown', event => {
      // Let the search field clear its text before Escape dismisses the dialog.
      if (event.key === 'Escape' && event.target.type === 'search' && event.target.value) {
        event.preventDefault();
        event.target.value = '';
        event.target.dispatchEvent(new window.Event('input', { bubbles: true }));
        return;
      }
      if (event.key === 'Enter' && event.repeat) event.preventDefault();
      if (event.key !== 'Tab') return;
      const first = event.shiftKey ? profile : cancel;
      if (event.target !== first) return;
      event.preventDefault();
      (event.shiftKey ? cancel : profile).focus();
    });

    function showMessage(message) {
      error.textContent = message;
      if (!message) return;
      // Only reveal the actions if the focused field can stay in view too.
      const field = dialog.querySelector('input:focus, select:focus');
      const before = dialog.scrollTop;
      error.parentElement.scrollIntoView({ block: 'nearest' });
      if (field && field.getBoundingClientRect().top < dialog.getBoundingClientRect().top) dialog.scrollTop = before;
    }

    async function launch(recentFolder) {
      // A recent folder button is itself an explicit replacement choice.
      if (!dialog.open || pending || !connected || (!ready && !recentFolder)) return;
      const current = opening;
      pending = true;
      submit.setAttribute('aria-disabled', 'true');
      onStartError('');
      try {
        await start(recentFolder, {
          refuse: message => onStartError(current === opening && dialog.open
            ? message : `The earlier start was refused: ${message}`),
          started() {
            // An earlier request must not dismiss a newly opened panel.
            if (current !== opening || !dialog.open) return false;
            close();
            return true;
          },
        });
      } finally {
        pending = false;
        submit.removeAttribute('aria-disabled');
      }
    }

    submit.addEventListener('click', event => {
      if (event.detail > 1) event.preventDefault();
    });
    dialog.addEventListener('submit', event => {
      event.preventDefault();
      void launch();
    });
    return {
      get open() { return dialog.open; },
      setAvailable(available, valid) {
        toggle.hidden = !available;
        ready = valid;
        submit.disabled = !ready || !connected;
      },
      setConnected(value) {
        connected = value;
        submit.disabled = !ready || !connected;
      },
      launch, showMessage,
    };
  }

  globalThis.ShellPuppetDashboardLauncher = { create };
})();
