---
name: voxelveda-ui-review
description: Audit and improve Voxel Veda's screens, record actions, spacing, accessibility, motion, and responsive layouts. Use when polishing invoice registers, dashboards, forms, menus, dialogs, or mobile and desktop workflows in this repository.
---

# Voxel Veda UI review

Read [the project instructions](../../../AGENTS.md), [team workflow](../../../.ai-team/TEAM.md), and [design toolkit](../../../docs/VOXEL-VEDA-DESIGN-TOOLKIT.md). Inspect the current revision before changing a screen. The app serves HTML, CSS, and browser JavaScript from Express, with a Capacitor shell for mobile.

1. Reproduce the issue through the normal entry point. Capture the actual rendered baseline with a test role and synthetic data. Record the route, role, state, and CSS viewport. Trace the layout and event handlers before editing.
2. Use the design.how UI review workflow for browser evidence and the Dembrandt Skills review criteria for button states, density, responsive behavior, and accessibility. When available, use the Dembrandt CLI on an isolated fixture to inspect styles. The app's established component behavior and tokens guide the implementation.
3. Apply the smallest reusable fix. Reuse the app's table, toolbar, dialog, action, icon, and theme assets. Use the linked component libraries to study interaction patterns. Preserve Voxel Veda's logo, navigation, charts, permission checks, role/status actions, and document workflows.
4. Verify desktop, tablet, and phone rendering with the longest realistic labels and relevant loading, error, empty, and populated states. Check all six button states when applicable: rest, hover, pressed, focus, disabled, and loading. Use the keyboard to verify visible focus, Escape, and focus restoration. Check touch targets, reduced motion, and scroll constraints.
5. For invoices, verify the existing single horizontal action row when the content width allows, accessible More actions on constrained widths, and whole row numbers such as 10, 99, 100, and 999. Run the repository's responsive invoice browser scenario. Use before/after screenshots and record what the actual build and tests covered.
6. Provide the changed routes, test results, reviewed captures, and preview URL when available. State live, fixture, emulated, and physical-device coverage accurately.
