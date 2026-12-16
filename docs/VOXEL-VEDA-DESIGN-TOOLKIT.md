# Voxel Veda design toolkit

The workspace uses Express, HTML, CSS, and browser JavaScript. Capacitor hosts the mobile shell. Use the local [Voxel Veda UI review skill](../.agents/skills/voxelveda-ui-review/SKILL.md) for design changes.

| Tool | Use in this repository |
| --- | --- |
| [Lucide 1.91.0](https://github.com/lucide-icons/lucide/tree/1.91.0) | Seven local SVG glyphs are used in the existing action renderer. Keep semantic action keys and accessible names. Preserve the [upstream notices](licenses/LUCIDE.txt) when adding glyphs. |
| [shadcn/ui](https://github.com/shadcn-ui/ui) | Reference for button hierarchy, form states, dialog focus, and dropdown interaction. Implement matching behavior with the native workspace components. |
| [Magic UI](https://github.com/magicuidesign/magicui) | Reference for useful feedback and restrained micro-interactions. Keep dense operational rows visually stable. |
| [Animate UI](https://github.com/imskyleen/animate-ui) | Reference for menu, tab, and disclosure motion. Use native CSS and respect reduced motion. Check its Commons Clause before copying code. |
| [Astryx](https://github.com/meta/astryx) | Reference for design tokens, component states, and light/dark consistency. Its runtime requires React 19 or later. |
| [Dembrandt](https://github.com/dembrandt/dembrandt/tree/6d9e6808ee1594cac4ae4c5bc2c4735686f04b99) | Optional developer CLI for extracting tokens and layout data from a local or authorized build. Use synthetic data and keep generated output outside application assets. |
| [Dembrandt Skills](https://github.com/dembrandt/dembrandt-skills/tree/639cdf6f70f696524224a8bceaa71ca34ed421ec) | Review button states, component consistency, accessibility, UI density, and responsive behavior. Read the focused skill source or invoke it if installed in Codex. |
| [design.how](https://github.com/arla6ka/design.how/tree/1ce5304466db2ba47a7a7524603e86df77c702bd) | Apply `ui-review` to actual browser evidence. Use `build-design-system` guidance when shared tokens need work. Use the existing project Git workflow for changes. |

Lucide geometry comes from the official `eye`, `mail`, `credit-card`, `pencil`, `qr-code`, `archive`, and `circle-check-big` SVGs. Voxel Veda's renderer applies its existing mask and theming. The other tools are design or developer references and add no browser dependencies. If a feature is already implemented, verify it against the current request before changing it.

Run Dembrandt on a local development server with Node 20 or newer and a supported Chromium. For example, with the app listening on port 3000:

```sh
npx --yes dembrandt@0.47.0 http://127.0.0.1:3000/login --wcag --json-only > /tmp/voxelveda-sign-in-tokens.json
```

Use browser interaction checks for semantic names, focus, layout, and behavior that a token extract cannot verify.

## Prompt for Codex

```text
$voxelveda-ui-review

Work in vp0712/voxelveda-app. Read AGENTS.md and the Voxel Veda design toolkit.
Start at /admin?view=invoices and use the current code and screenshot as evidence.
Compare confirmed Sumvori changes from the available notes, PRs, or commits
with equivalent Voxel Veda workflows. Continue with verified issues when that
history is unavailable.

Use Lucide for compatible icon updates. Use shadcn/ui for component interaction
patterns, Magic UI and Animate UI for purposeful feedback and motion, and
Astryx for token and theme consistency. Apply Dembrandt Skills and design.how
to the rendered screens. Use Dembrandt when a local or authorized token audit
would clarify a finding. Implement applicable changes through the existing
HTML, CSS, and browser JavaScript components.

Verify seven authorised invoice actions can fit in one horizontal row on
a wide desktop, the narrow layout exposes View and More actions, and 10, 99,
100, and 999 each stay on one line. Check visual density, action placement,
keyboard, touch, responsive reflow, loading/error feedback, and role-specific
behavior across the affected routes. Keep Voxel Veda's branding and business
workflows. Fix verified problems, run the existing tests, and deliver an
interactive private preview with desktop, tablet, and phone evidence when
available. Report the URLs, actual test results, and remaining blockers in Gujarati.
```
