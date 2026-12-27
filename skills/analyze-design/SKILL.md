---
name: analyze-design
description: Analyze extracted website screenshots, DOM observations, and design tokens to explain visual hierarchy, layout, typography, color, spacing, and reusable UI patterns. Use when a user wants a design audit or wants to understand a reference website before coding.
license: MIT
compatibility: Requires extraction results from Web Design Extractor.
metadata:
  author: web-design-extractor
  version: "0.1.0"
---

# Analyze website design

> Status (v0.8.0): design tokens, layout regions, inferred
> component patterns and responsive changes are produced
> (Milestone 2) with confidence + evidence — read them from
> `GET /v1/extractions/:id/design|components`, manifest `design.*`,
> or `design-system/*.json`. Components are inferred visual
> patterns, not source components; do not claim certainty beyond
> the stated confidence.

1. Read the extraction summary and inspect desktop and mobile screenshots.
2. Retrieve design tokens and component observations.
3. Group observations into page regions: header/navigation, hero, content sections, cards, forms, CTA, footer.
4. Explain hierarchy, alignment, spacing rhythm, typography scale, color roles, borders, radii, shadows, and responsive changes.
5. Distinguish observed facts from inferred patterns. Include confidence and evidence.
6. Identify missing or ambiguous information instead of inventing values.
7. Produce a concise implementation brief and token mapping suitable for frontend work.

Never assert access to original source components or design files unless the extraction explicitly provides them.
