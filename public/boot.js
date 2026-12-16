(function () {
  const body = document.body;
  if (!body) return;
  try {
    const token = localStorage.getItem('senderz.deviceToken') || '';
    body.classList.add(token ? 'app-page' : 'pairing-page');
  } catch {
    body.classList.add('pairing-page');
  }
  const ua = navigator.userAgent || '';
  const phone =
    /iPhone|iPod|Android/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  body.dataset.device = phone ? 'phone' : 'desktop';
})();
