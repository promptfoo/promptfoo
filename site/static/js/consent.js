/**
 * Lightweight cookie consent banner.
 * Blocks analytics/tracking scripts until the user opts in.
 * Only shown to EU/EEA/UK visitors (detected via Cloudflare CF-IPCountry header).
 * Non-EU visitors get scripts immediately unless they decline or open settings.
 *
 * To reopen the banner, call window.__pf_manage_cookies() or click the
 * "Cookie Settings" footer link (which navigates to #manage-cookies).
 * Withdrawing consent after acceptance reloads the page to stop trackers.
 */
(function () {
  var COOKIE = 'pf_consent';
  var DAYS = 365;
  var settingsTrigger;

  // EU-27 + EEA (IS, LI, NO) + UK + CH
  var EU_COUNTRIES =
    'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH';

  function getCookie(name) {
    var m = document.cookie.match(new RegExp('(^| )' + name + '=([^;]+)'));
    return m ? m[2] : null;
  }

  function setCookie(name, v) {
    var d = new Date();
    d.setTime(d.getTime() + DAYS * 864e5);
    document.cookie =
      name + '=' + v + ';path=/;expires=' + d.toUTCString() + ';SameSite=Lax;Secure';
  }

  function loadScripts() {
    if (window.__pf_scripts_loaded) return;
    window.__pf_scripts_loaded = true;

    var g = document.createElement('script');
    g.async = true;
    g.src = 'https://www.googletagmanager.com/gtag/js?id=G-3TS8QLZQ93';
    document.head.appendChild(g);

    var s = document.createElement('script');
    s.async = true;
    s.src = '/js/scripts.js';
    document.head.appendChild(s);
  }

  function isEU() {
    var country = getCookie('pf_country');
    if (!country) return false; // Default to non-EU if no country cookie
    return EU_COUNTRIES.indexOf(country) !== -1;
  }

  function injectStyles() {
    if (document.getElementById('cc-styles')) return;
    var style = document.createElement('style');
    style.id = 'cc-styles';
    style.textContent =
      'html:has(#cc-banner){scroll-padding-bottom:calc(var(--pf-consent-height) + 6px)}' +
      '#cc-banner{position:fixed;bottom:0;left:0;right:0;z-index:9999;' +
      'background:#1a1a1a;color:#e0e0e0;font-family:Inter,system-ui,sans-serif;' +
      'font-size:14px;padding:14px 20px;display:flex;align-items:center;' +
      'justify-content:space-between;gap:16px;box-shadow:0 -2px 8px rgba(0,0,0,.2)}' +
      '#cc-banner a{color:#ff7a7a;text-decoration:underline}' +
      '#cc-btns{display:flex;gap:8px;flex-shrink:0}' +
      '#cc-btns button{border:none;border-radius:4px;padding:8px 16px;font-size:14px;' +
      'font-weight:500;cursor:pointer;font-family:inherit}' +
      '#cc-accept{background:#cb3434;color:#fff}#cc-accept:hover{background:#b32e2e}' +
      '#cc-decline{background:transparent;color:#ccc;border:1px solid #555!important}' +
      '#cc-decline:hover{border-color:#999!important}' +
      '@media(max-width:600px){#cc-banner{flex-direction:column;text-align:center}' +
      '#cc-btns{justify-content:center}}';
    document.head.appendChild(style);
  }

  function showBanner() {
    var existing = document.getElementById('cc-banner');
    if (existing) return existing;
    injectStyles();

    var scriptsWereLoaded = !!window.__pf_scripts_loaded;

    var banner = document.createElement('div');
    banner.id = 'cc-banner';
    banner.tabIndex = -1;
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Cookie consent');
    banner.innerHTML =
      '<span>We use cookies for analytics to improve our site. ' +
      '<a href="/privacy/">Privacy policy</a></span>' +
      '<div id="cc-btns">' +
      '<button id="cc-decline">Decline</button>' +
      '<button id="cc-accept">Accept</button>' +
      '</div>';
    document.body.appendChild(banner);

    // Leave space below the footer even when the banner wraps or the text is zoomed.
    function measure() {
      var height = Math.ceil(banner.getBoundingClientRect().height);
      var root = document.documentElement;
      // Keep the last row in view when Cookie settings reopens the banner at page end.
      var atEnd =
        window.scrollY > 0 && window.scrollY + window.innerHeight >= root.scrollHeight - 1;
      root.style.setProperty('--pf-consent-height', height + 'px');
      if (atEnd) window.scrollTo({ top: root.scrollHeight, behavior: 'instant' });
    }
    measure();
    var observer = window.ResizeObserver && new ResizeObserver(measure);
    if (observer) {
      observer.observe(banner, { box: 'border-box' });
    } else {
      window.addEventListener('resize', measure);
    }

    function dismiss() {
      if (observer) observer.disconnect();
      window.removeEventListener('resize', measure);
      document.documentElement.style.removeProperty('--pf-consent-height');
      banner.remove();
      if (settingsTrigger) settingsTrigger.focus();
      settingsTrigger = null;
    }

    document.getElementById('cc-accept').addEventListener('click', function () {
      setCookie(COOKIE, '1');
      dismiss();
      loadScripts();
    });

    document.getElementById('cc-decline').addEventListener('click', function () {
      setCookie(COOKIE, '0');
      dismiss();
      // If trackers were already running, reload to stop them
      if (scriptsWereLoaded) {
        window.location.reload();
      }
    });
    return banner;
  }

  // Expose global method to reopen preferences (used by footer link)
  window.__pf_manage_cookies = function () {
    var banner = showBanner();
    if (!banner.contains(document.activeElement)) {
      settingsTrigger = document.activeElement;
      banner.focus({ preventScroll: true });
    }
  };

  // Handle #manage-cookies hash (footer link)
  function checkHash() {
    if (window.location.hash === '#manage-cookies') {
      window.__pf_manage_cookies();
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }
  window.addEventListener('hashchange', checkHash);

  var consent = getCookie(COOKIE);
  var openSettings = window.location.hash === '#manage-cookies';
  if (!openSettings && consent !== '0' && (consent === '1' || !isEU())) {
    loadScripts();
    return;
  }
  if (!openSettings && consent === '0') return;

  var showOnReady = openSettings ? checkHash : showBanner;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', showOnReady);
  } else {
    showOnReady();
  }
})();
