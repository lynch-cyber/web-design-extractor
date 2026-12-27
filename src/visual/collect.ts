import type { Page } from "playwright";
import type { BoundingBox } from "../core/types.js";

/**
 * Browser-side visual snapshot collection (Milestone 2).
 *
 * Reads computed styles + DOM geometry only. Page text is never
 * collected (only lengths), selectors are rebuilt from sanitized
 * tag/id/class tokens, and every list is capped so a huge page
 * cannot blow up memory or the database. Website content stays
 * untrusted data: nothing here is interpreted as instructions.
 */

export const MAX_VISUAL_ELEMENTS = 3_000;
export const MAX_VISUAL_CANDIDATES = 400;
export const MAX_INLINE_CSS_BYTES = 200_000;

export interface CollectedObservation {
  property: string;
  value: string;
  count: number;
  context: string;
  selector: string;
}

export interface CollectedCandidate {
  tag: string;
  role: string;
  inputType: string;
  classes: string[];
  selector: string;
  boundingBox: BoundingBox;
  visible: boolean;
  display: string;
  position: string;
  flexDirection: string;
  gridTemplateColumns: string;
  gap: string;
  childCount: number;
  linkCount: number;
  buttonCount: number;
  hasHeading: boolean;
  textLength: number;
  styles: Record<string, string>;
}

export interface PageVisualSnapshot {
  pageUrl: string;
  viewport: string;
  width: number;
  height: number;
  scrollWidth: number;
  elementCount: number;
  truncated: boolean;
  observations: CollectedObservation[];
  candidates: CollectedCandidate[];
  /** <style> contents (capped); parsed as CSS data in Node. */
  inlineCss: string[];
  /** @media condition texts readable via CSSOM (same-origin). */
  mediaQueries: string[];
  bodyFontSize: string;
  headingFontSize: string;
}

export async function collectVisualSnapshot(
  page: Page,
  viewport: string,
): Promise<PageVisualSnapshot> {
  const pageUrl = page.url();
  const raw = await page.evaluate(
    (limits: {
      maxElements: number;
      maxCandidates: number;
      maxCss: number;
    }) => {
      const cleanToken = (token: string): string =>
        /^-?[_a-zA-Z][_a-zA-Z0-9-]*$/.test(token) ? token : "";
      const describe = (el: Element): string => {
        let s = el.tagName.toLowerCase();
        const id = el.id ? cleanToken(el.id) : "";
        if (id) s += `#${id}`;
        const cls = [...el.classList]
          .map(cleanToken)
          .filter(Boolean)
          .slice(0, 3)
          .join(".");
        if (cls) s += `.${cls}`;
        return s.slice(0, 120);
      };
      const cleanValue = (value: string): string =>
        value
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .trim()
          .slice(0, 200);
      const contextOf = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        const cls = [...el.classList].join(" ").toLowerCase();
        const role = (el.getAttribute("role") ?? "").toLowerCase();
        if (tag === "body" || tag === "html") return "body";
        if (
          tag === "button" ||
          role === "button" ||
          (tag === "input" &&
            ["submit", "button"].includes(
              (el.getAttribute("type") ?? "").toLowerCase(),
            )) ||
          (tag === "a" && /(^|[-_\s])(btn|button|cta)([-_\s]|$)/.test(cls))
        )
          return "button";
        if (tag === "a") return "link";
        if (/^h[1-6]$/.test(tag)) return "heading";
        if (["input", "select", "textarea"].includes(tag)) return "input";
        if (tag === "header" || role === "banner") return "header";
        if (tag === "nav" || role === "navigation") return "navigation";
        if (tag === "footer" || role === "contentinfo") return "footer";
        if (tag === "form") return "form";
        if (/(^|[-_\s])card([-_\s]|$)/.test(cls) || tag === "article")
          return "card";
        if (
          /(^|[-_\s])(badge|tag|chip|alert|success|warning|danger|error|info)([-_\s]|$)/.test(
            cls,
          )
        )
          return "semantic";
        if (["section", "div", "aside", "main", "li"].includes(tag))
          return "surface";
        return "text";
      };
      const isVisible = (el: Element, style: CSSStyleDeclaration): boolean => {
        if (style.display === "none" || style.visibility === "hidden")
          return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      /* ---- aggregated computed-style observations ---- */
      const observed = new Map<string, CollectedObservation>();
      const addObs = (
        property: string,
        value: string,
        context: string,
        selector: string,
      ): void => {
        const cleaned = cleanValue(value);
        if (!cleaned) return;
        const key = `${property}|${cleaned}|${context}`;
        const existing = observed.get(key);
        if (existing) existing.count += 1;
        else
          observed.set(key, {
            property,
            value: cleaned,
            count: 1,
            context,
            selector,
          });
      };

      const elements = document.querySelectorAll("body, body *");
      const limit = Math.min(elements.length, limits.maxElements);
      for (let i = 0; i < limit; i++) {
        const el = elements[i] as Element;
        const style = getComputedStyle(el);
        if (!isVisible(el, style)) continue;
        const context = contextOf(el);
        const selector = describe(el);
        addObs("color", style.color, context, selector);
        if (
          style.backgroundColor &&
          style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
          style.backgroundColor !== "transparent"
        )
          addObs("background-color", style.backgroundColor, context, selector);
        if (parseFloat(style.borderTopWidth) > 0)
          addObs("border-color", style.borderTopColor, context, selector);
        const family = style.fontFamily
          ?.split(",")[0]
          ?.trim()
          .replace(/^["']|["']$/g, "");
        if (family) addObs("font-family", family, context, selector);
        addObs("font-size", style.fontSize, context, selector);
        addObs("font-weight", style.fontWeight, context, selector);
        addObs("line-height", style.lineHeight, context, selector);
        if (style.letterSpacing && style.letterSpacing !== "normal")
          addObs("letter-spacing", style.letterSpacing, context, selector);
        for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
          const padding = style[`padding${side}` as keyof CSSStyleDeclaration];
          if (typeof padding === "string" && parseFloat(padding) > 0)
            addObs("padding", padding, context, selector);
          const margin = style[`margin${side}` as keyof CSSStyleDeclaration];
          if (typeof margin === "string" && parseFloat(margin) > 0)
            addObs("margin", margin, context, selector);
        }
        if (style.rowGap && style.rowGap !== "normal")
          addObs("gap", style.rowGap, context, selector);
        if (style.columnGap && style.columnGap !== "normal")
          addObs("gap", style.columnGap, context, selector);
        if (style.borderTopLeftRadius !== "0px")
          addObs("border-radius", style.borderTopLeftRadius, context, selector);
        if (style.boxShadow && style.boxShadow !== "none")
          addObs("box-shadow", style.boxShadow, context, selector);
      }

      /* ---- layout / component candidates ---- */
      const candidateSelector = [
        "header",
        "nav",
        "footer",
        "main",
        "section",
        "article",
        "form",
        "dialog",
        "ul",
        "ol",
        "button",
        "input",
        "select",
        "textarea",
        "[role='banner']",
        "[role='navigation']",
        "[role='contentinfo']",
        "[role='main']",
        "[role='dialog']",
        "[role='button']",
        "[class*='card']",
        "[class*='btn']",
        "[class*='button']",
        "[class*='hero']",
        "[class*='badge']",
        "[class*='navbar']",
        "[class*='menu']",
        "a[class*='cta']",
      ].join(",");
      const candidateEls = new Set<Element>(
        document.querySelectorAll(candidateSelector),
      );
      // Grid/flex containers with several children (layout regions),
      // bounded by the same element scan limit.
      for (
        let i = 0;
        i < limit && candidateEls.size < limits.maxCandidates;
        i++
      ) {
        const el = elements[i] as Element;
        if (el.children.length < 3) continue;
        const display = getComputedStyle(el).display;
        if (display === "grid" || display === "flex") candidateEls.add(el);
      }

      const candidates: CollectedCandidate[] = [];
      for (const el of candidateEls) {
        if (candidates.length >= limits.maxCandidates) break;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        candidates.push({
          tag: el.tagName.toLowerCase(),
          role: (el.getAttribute("role") ?? "").toLowerCase().slice(0, 40),
          inputType: (el.getAttribute("type") ?? "").toLowerCase().slice(0, 40),
          classes: [...el.classList]
            .map(cleanToken)
            .filter(Boolean)
            .slice(0, 8),
          selector: describe(el),
          boundingBox: {
            x: Math.round(rect.x),
            y: Math.round(rect.y + window.scrollY),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          visible: isVisible(el, style),
          display: style.display,
          position: style.position,
          flexDirection: style.flexDirection,
          gridTemplateColumns: cleanValue(style.gridTemplateColumns),
          gap: cleanValue(style.gap),
          childCount: el.children.length,
          linkCount: el.querySelectorAll("a[href]").length,
          buttonCount: el.querySelectorAll("button, [role='button']").length,
          hasHeading: Boolean(el.querySelector("h1, h2")),
          textLength: (el.textContent ?? "").trim().length,
          styles: {
            color: cleanValue(style.color),
            "background-color": cleanValue(style.backgroundColor),
            "font-family": cleanValue(
              style.fontFamily
                .split(",")[0]
                ?.trim()
                .replace(/^["']|["']$/g, "") ?? "",
            ),
            "font-size": cleanValue(style.fontSize),
            "font-weight": cleanValue(style.fontWeight),
            padding: cleanValue(style.padding),
            "border-radius": cleanValue(style.borderTopLeftRadius),
            "box-shadow": cleanValue(style.boxShadow),
            "border-color": cleanValue(style.borderTopColor),
          },
        });
      }

      /* ---- inline CSS + readable media queries ---- */
      const inlineCss: string[] = [];
      let cssBytes = 0;
      document.querySelectorAll("style").forEach((el) => {
        const text = el.textContent ?? "";
        if (cssBytes + text.length <= limits.maxCss) {
          inlineCss.push(text);
          cssBytes += text.length;
        }
      });
      const mediaQueries: string[] = [];
      for (const sheet of [...document.styleSheets]) {
        try {
          for (const rule of [...sheet.cssRules]) {
            if (rule instanceof CSSMediaRule) {
              mediaQueries.push(rule.conditionText.slice(0, 200));
            }
          }
        } catch {
          /* cross-origin stylesheet: downloaded CSS covers it */
        }
        if (mediaQueries.length >= 100) break;
      }

      const heading = document.querySelector("h1, h2");
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        elementCount: elements.length,
        truncated:
          elements.length > limits.maxElements ||
          candidateEls.size > limits.maxCandidates,
        observations: [...observed.values()].slice(0, 2_000),
        candidates,
        inlineCss,
        mediaQueries,
        bodyFontSize: document.body
          ? getComputedStyle(document.body).fontSize
          : "",
        headingFontSize: heading ? getComputedStyle(heading).fontSize : "",
      };
    },
    {
      maxElements: MAX_VISUAL_ELEMENTS,
      maxCandidates: MAX_VISUAL_CANDIDATES,
      maxCss: MAX_INLINE_CSS_BYTES,
    },
  );
  return { pageUrl, viewport, ...raw };
}
