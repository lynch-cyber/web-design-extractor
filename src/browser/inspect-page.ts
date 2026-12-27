import { chromium, type Browser } from "playwright";
import type { PageSnapshot } from "../core/types.js";

export async function inspectPage(url: string): Promise<PageSnapshot> {
  const browser: Browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ acceptDownloads: false });
    const page = await context.newPage();
    const assets = new Map<string, PageSnapshot["assets"][number]>();

    page.on("response", (response) => {
      const request = response.request();
      const resourceType = request.resourceType();
      const contentType = response.headers()["content-type"] ?? "";
      const assetType = contentType.includes("image/svg")
        ? "svg"
        : contentType.startsWith("image/")
          ? "image"
          : contentType.includes("font")
            ? "font"
            : contentType.includes("text/css")
              ? "stylesheet"
              : contentType.startsWith("video/")
                ? "video"
                : contentType.startsWith("audio/")
                  ? "audio"
                  : resourceType === "stylesheet"
                    ? "stylesheet"
                    : "other";
      if (
        ["image", "svg", "font", "stylesheet", "video", "audio"].includes(
          assetType,
        )
      ) {
        assets.set(response.url(), {
          sourceUrl: response.url(),
          assetType: assetType as any,
          mimeType: contentType,
          pageUrl: page.url(),
          sourceContext: { resourceType, status: response.status() },
        });
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(1500);
    const dom = await page.evaluate(() => {
      const urls = new Set<string>();
      document.querySelectorAll("img,source,video,audio").forEach((el) => {
        for (const attr of ["src", "srcset", "poster"]) {
          const value = el.getAttribute(attr);
          if (!value) continue;
          if (attr === "srcset")
            value.split(",").forEach((x) => {
              const candidate = x.trim().split(/\s+/)[0];
              try {
                urls.add(new URL(candidate, location.href).href);
              } catch {}
            });
          else {
            try {
              urls.add(new URL(value, location.href).href);
            } catch {}
          }
        }
      });
      document.querySelectorAll("*").forEach((el) => {
        const bg = getComputedStyle(el).backgroundImage;
        for (const match of bg.matchAll(/url\(["']?(.*?)["']?\)/g)) {
          try {
            urls.add(new URL(match[1], location.href).href);
          } catch {}
        }
      });
      const colors = new Set<string>();
      const fonts = new Set<string>();
      document.querySelectorAll("body,body *").forEach((el) => {
        const s = getComputedStyle(el);
        if (s.color) colors.add(s.color);
        if (s.backgroundColor && s.backgroundColor !== "rgba(0, 0, 0, 0)")
          colors.add(s.backgroundColor);
        if (s.fontFamily) fonts.add(s.fontFamily);
      });
      return {
        title: document.title,
        urls: [...urls],
        colors: [...colors],
        fonts: [...fonts],
      };
    });

    for (const assetUrl of dom.urls) {
      if (!assets.has(assetUrl))
        assets.set(assetUrl, {
          sourceUrl: assetUrl,
          assetType: "other",
          pageUrl: page.url(),
          sourceContext: { discovery: "dom-or-css" },
        });
    }

    return {
      url: page.url(),
      title: dom.title,
      assets: [...assets.values()],
      colors: dom.colors,
      fonts: dom.fonts,
    };
  } finally {
    await browser.close();
  }
}
