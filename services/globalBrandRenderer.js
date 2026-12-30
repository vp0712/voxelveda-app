'use strict';

const BRAND_CSS = '/global-brand.css?v=20261009-navy-blue';
const BRAND_JS = '/global-brand.js?v=20261009-navy-blue';
const WORKSPACE_CSS = '/workspace-theme.css?v=20261009-navy-blue';
const BUSINESS_HUB_CSS = '/business-hub.css?v=20261028-weekly-html';
const BUSINESS_HUB_CONTENT_CSS = '/business-hub-content.css?v=20261029-content';
const BUSINESS_HUB_JS = '/business-hub-shell.js?v=20261028-shell';
const DOCUMENT_EMAIL_CSS = '/document-email.css?v=20261112';
const DOCUMENT_EMAIL_JS = '/document-email.js?v=20261112';
const ACTION_ICONS_CSS = '/action-icons.css?v=20261113';
const ACTION_ICONS_JS = '/action-icons.js?v=20261213-lucide';
const CANONICAL_LOGO = '/logo.png';

function canonicalizeLogoPaths(html) {
  return String(html || '')
    .replace(/(?:\.\/|\/)?voxel-veda-logo\.png(?:\?[^"'\s>]*)?/gi, CANONICAL_LOGO)
    .replace(/(?:\.\/|\/)?Frame(?:%20| )1\.png(?:\?[^"'\s>]*)?/gi, CANONICAL_LOGO)
    .replace(/(?:\.\/|\/)?og-image\.png(?:\?[^"'\s>]*)?/gi, CANONICAL_LOGO)
    .replace(/(?:https?:)?\/\/logo\.png(?:\?[^"'\s>]*)?/gi, CANONICAL_LOGO);
}

function injectGlobalBrand(html) {
  let rendered = canonicalizeLogoPaths(html);
  if (!rendered) return rendered;
  const googleContinuation = /<section\b[^>]*\bdata-google-continuation\b/i.test(rendered);
  const authEntry = googleContinuation || /<form\b[^>]*\bid=["'](?:loginForm|registerForm|recoveryForm|passwordTokenForm|mfaForm)["']/i.test(rendered);
  const authDeviceEntry = googleContinuation || /<form\b[^>]*\bid=["'](?:loginForm|mfaForm)["']/i.test(rendered);
  rendered=rendered.replace(/<link\b[^>]*href=["']\/?(?:advanced-theme|role-portal)\.css(?:\?[^"']*)?["'][^>]*>/gi, '');
  rendered=rendered.replace(/(["'])(\/?style\.css)(?:\?[^"'\s>]*)?\1/g, '$1$2?v=20261009-navy-blue$1');
  // Canonicalize existing links before adding them to prevent duplicated styles.
  rendered=rendered.replace(/(["'])\/workspace-theme\.css(?:\?[^"'\s>]*)?\1/g, '$1'+WORKSPACE_CSS+'$1');
  rendered=rendered.replace(/(["'])\/global-brand\.css(?:\?[^"'\s>]*)?\1/g, '$1'+BRAND_CSS+'$1');

  // One appearance contract for every portal, including generated and role pages.
  // Additive metadata never changes role, permission, hidden or workflow attributes.
  rendered = rendered.replace(/<body([^>]*)>/i, (match, attributes) =>
    /\bdata-vv-theme\s*=/i.test(attributes) ? match : `<body${attributes} data-vv-theme="navy-blue">`);
  if (/<meta\b[^>]*name=["']theme-color["'][^>]*>/i.test(rendered)) {
    rendered = rendered.replace(/<meta\b[^>]*name=["']theme-color["'][^>]*>/gi,
      '<meta name="theme-color" content="#F7F8FA">');
  } else {
    rendered = rendered.replace(/<\/head>/i, '  <meta name="theme-color" content="#F7F8FA">\n</head>');
  }

  if (!rendered.includes(BRAND_CSS)) rendered = rendered.replace(/<\/head>/i, `  <link rel="stylesheet" href="${BRAND_CSS}">\n</head>`);
  if (!rendered.includes(WORKSPACE_CSS)) rendered = rendered.replace(/<\/head>/i, `  <link rel="stylesheet" href="${WORKSPACE_CSS}">\n</head>`);
  if (!rendered.includes('/workspace-theme.js')) rendered = rendered.replace(/<head([^>]*)>/i, '<head$1>\n<script src="/workspace-theme.js?v=20261009-navy-blue"></script>');

  const loaderMarkup = `\n<div id="vvGlobalBrandPresence" aria-hidden="true"><img src="${CANONICAL_LOGO}" alt=""></div>\n<div id="vvGlobalBrandLoader" aria-hidden="true" role="status" aria-live="polite" aria-label="Voxel Veda is loading">\n  <div class="vv-brand-loader-scene">\n    <div class="vv-brand-orbit" aria-hidden="true">\n      <span class="vv-brand-orbit-ring vv-brand-orbit-ring-one"></span>\n      <span class="vv-brand-orbit-ring vv-brand-orbit-ring-two"></span>\n      <span class="vv-brand-orbit-ring vv-brand-orbit-ring-three"></span>\n      <span class="vv-brand-scan-line"></span>\n      <div class="vv-brand-loader-logo-stage">\n        <img class="vv-brand-loader-logo" src="${CANONICAL_LOGO}" alt="Voxel Veda">\n      </div>\n    </div>\n    <div class="vv-brand-loader-pill">\n      <span class="vv-brand-loader-dot" aria-hidden="true"></span>\n      <span class="vv-brand-loader-label">Voxel Veda</span>\n    </div>\n    <p class="vv-brand-loader-context" id="vvGlobalBrandLoaderContext">Loading securely…</p>\n  </div>\n</div>\n`;

  if (!rendered.includes('id="vvGlobalBrandLoader"')) rendered = rendered.replace(/<body([^>]*)>/i, (match) => `${match}${loaderMarkup}`);
  if (!rendered.includes(BRAND_JS)) rendered = rendered.replace(/<\/body>/i, `  <script src="${BRAND_JS}" defer></script>\n</body>`);
  if (!rendered.includes('/responsive-foundation.css')) rendered=rendered.replace(/<\/head>/i,'<link rel="stylesheet" href="/responsive-foundation.css">\n</head>');
  if (!authEntry && !rendered.includes('/responsive-foundation.js')) rendered=rendered.replace(/<\/body>/i,'<script src="/responsive-foundation.js" defer></script>\n</body>');
  // Every retained page uses the same overlay lifecycle, including Android Back
  // handling for the dedicated-page navigation drawer and foreground feedback.
  if (!authEntry) {
    if(!rendered.includes('/workspace-overlays.js'))rendered=rendered.replace(/<\/head>/i,'<script src="/workspace-overlays.js" defer></script>\n</head>');
    if(!rendered.includes('/action-feedback.js'))rendered=rendered.replace(/<\/head>/i,'<link rel="stylesheet" href="/action-feedback.css"><script src="/action-feedback.js" defer></script>\n</head>');
    if(!rendered.includes('/workspace-dialog.js'))rendered=rendered.replace(/<\/head>/i,'<link rel="stylesheet" href="/workspace-dialog.css"><script src="/workspace-dialog.js" defer></script>\n</head>');
    if(!rendered.includes('/invoice-detail.js'))rendered=rendered.replace(/<\/head>/i,'<link rel="stylesheet" href="/invoice-detail.css"><script src="/invoice-detail.js" defer></script>\n</head>');
  }
  if(!rendered.includes('/android-app.js'))rendered=rendered.replace(/<\/head>/i,'<script src="/android-app.js" defer></script>\n</head>');
  if((!authEntry || authDeviceEntry) && !rendered.includes('/device-notices.js'))rendered=rendered.replace(/<\/head>/i,
    '<link rel="stylesheet" href="/device-notices.css"><script src="/native-device-push.js" defer></script><script src="/device-notices.js" defer></script>\n</head>');
  // Report readers need the shared PDF helper. Public authentication/profile
  // pages keep their existing form lifecycle and must not gain its interceptors.
  if(!rendered.includes('/operations-ui.js')&&/\bclass=["'][^"']*\bdocument-reader\b/.test(rendered))rendered=rendered.replace(/<\/head>/i,
    '<script src="/operations-ui.js" defer></script>\n</head>');
  if(!authEntry && !rendered.includes('/document-email.js'))rendered=rendered.replace(/<\/head>/i,
    `<link rel="stylesheet" href="${DOCUMENT_EMAIL_CSS}"><script src="${DOCUMENT_EMAIL_JS}" defer></script>\n</head>`);
  if(!authEntry && !rendered.includes('/action-icons.js'))rendered=rendered.replace(/<\/head>/i,
    `<link rel="stylesheet" href="${ACTION_ICONS_CSS}"><script src="${ACTION_ICONS_JS}" defer></script>\n</head>`);
  // Keep the shared presentation last, after retained role/module styles. It
  // never rewrites permissions, chart configuration or business navigation.
  if (!rendered.includes(BUSINESS_HUB_CONTENT_CSS)) rendered = rendered.replace(/<\/head>/i,
    `<link rel="stylesheet" href="${BUSINESS_HUB_CONTENT_CSS}">\n</head>`);
  if (!rendered.includes(BUSINESS_HUB_CSS)) rendered = rendered.replace(/<\/head>/i,
    `<link rel="stylesheet" href="${BUSINESS_HUB_CSS}">\n</head>`);
  if (!authEntry && !rendered.includes('/business-hub-shell.js')) rendered = rendered.replace(/<\/body>/i,
    `<script src="${BUSINESS_HUB_JS}" defer></script>\n</body>`);
  return rendered;
}

module.exports = { BRAND_CSS, BRAND_JS, WORKSPACE_CSS, BUSINESS_HUB_CSS, BUSINESS_HUB_CONTENT_CSS, BUSINESS_HUB_JS, DOCUMENT_EMAIL_CSS, DOCUMENT_EMAIL_JS, ACTION_ICONS_CSS, ACTION_ICONS_JS, CANONICAL_LOGO, canonicalizeLogoPaths, injectGlobalBrand };
