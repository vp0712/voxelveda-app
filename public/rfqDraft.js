// Shared by the quote form and its server-side link generator.
(() => {
  'use strict';

  const services = Object.freeze({
    printing: 'Industrial 3D printing',
    scanning: '3D scanning and reverse engineering',
    cad: 'CAD and product design',
    finishing: 'Post-processing and functional finishing',
    tooling: 'Tooling and fixtures',
    batch: 'Small-batch manufacturing',
    prototype: 'Prototyping'
  });

  function buildFragment(draft) {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft) ||
        Object.keys(draft).some(key => key !== 'service' && key !== 'quantity') ||
        !Object.hasOwn(draft, 'service') || typeof draft.service !== 'string' || !Object.hasOwn(services, draft.service)) {
      throw new TypeError('Choose a listed service and an optional quantity.');
    }
    const { service, quantity } = draft;
    if (quantity !== undefined && (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000000)) {
      throw new RangeError('Quantity must be a whole number between 1 and 1,000,000.');
    }
    return '#vv-rfq=' + service + (quantity === undefined ? '' : '&qty=' + quantity);
  }

  function applyDraft(document, location) {
    // Accept only the canonical fragment. No free text, contact details or consent flags.
    const match = /^#vv-rfq=([a-z]{1,20})(?:&qty=([1-9]\d{0,6}))?$/.exec(location.hash);
    if (!match || !Object.hasOwn(services, match[1]) || (match[2] && Number(match[2]) > 1000000)) return false;
    const application = document.getElementById('customerApplication');
    const quantity = document.getElementById('customerQuantity');
    const status = document.getElementById('customerStatus');
    if (!application || !quantity || !status || application.value || quantity.value ||
        document.getElementById('privacyAccepted')?.checked) return false;

    application.value = services[match[1]];
    if (match[2]) quantity.value = match[2];
    status.textContent = match[2]
      ? 'Draft only. Review the service and quantity, then add your project and contact details before submitting.'
      : 'Draft only. Review the service and add your project and contact details. Enter a quantity or leave it blank for 1.';
    return true;
  }

  const api = Object.freeze({ services, buildFragment, applyDraft });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.VoxelRfqDraft = api;
})();
