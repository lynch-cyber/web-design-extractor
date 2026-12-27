---
name: recreate-website
description: Use authorized Web Design Extractor results to implement a visually similar frontend in the user's project, reusing downloaded assets and observed design tokens. Use when a user asks to recreate or implement a reference website.
license: MIT
compatibility: Requires a local frontend project and Web Design Extractor output. Respect the user's framework and existing conventions.
metadata:
  author: web-design-extractor
  version: "0.1.0"
---

# Recreate a website from extraction results

> Status (v0.7.0): `design-system/*.json` in exports contain real
> Milestone 2 tokens with confidence + evidence. Recreate from
> tokens/components/layout regions plus screenshots/assets; treat
> components as inferred visual patterns, not source components.

1. Inspect the existing repository before changing files. Identify framework, routing, styling system, and conventions.
2. Review screenshots for all requested viewports and pages.
3. Read `manifest.json` and design token files. Prefer extracted assets with matching provenance.
4. Build semantic, accessible components. Do not copy inaccessible or private content.
5. Implement responsive behavior based on observed viewport evidence.
6. Use local downloaded assets where permitted; preserve original filenames or map them in an asset manifest.
7. Run the project, capture comparison screenshots, and iterate on major layout differences.
8. Summarize what is implemented and what remains approximate.

Do not claim pixel-perfect parity without visual comparison. Do not copy branding or proprietary assets unless the user has rights to use them.
