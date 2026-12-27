import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_NAMES } from "../src/mcp/tools.js";

/**
 * Milestone 5 skill validation: the three Agent Skills in skills/
 * must stay valid, triggerable, honest about tools/endpoints, and
 * free of secrets. Tool names are checked against the real MCP
 * registry (src/mcp/tools.ts) and REST paths against the routes
 * actually registered in src/api/app.ts, so skills cannot drift
 * into claiming capabilities that do not exist.
 */

const root = process.cwd();
const skillsDir = path.join(root, "skills");
const EXPECTED_SKILLS = [
  "analyze-design",
  "extract-website",
  "recreate-website",
];

interface Skill {
  dir: string;
  raw: string;
  frontmatter: Record<string, string>;
  metadata: Record<string, string>;
  body: string;
}

/** Minimal parser for the flat frontmatter subset skills use. */
function parseSkill(dir: string, raw: string): Skill {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  expect(
    match,
    `${dir}/SKILL.md must start with YAML frontmatter`,
  ).toBeTruthy();
  const frontmatter: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  let inMetadata = false;
  for (const line of (match as RegExpMatchArray)[1].split("\n")) {
    if (!line.trim()) continue;
    const nested = line.match(/^ {2}([\w-]+):\s*(.*)$/);
    const top = line.match(/^([\w-]+):\s*(.*)$/);
    if (inMetadata && nested) {
      metadata[nested[1]] = nested[2].replace(/^"|"$/g, "");
    } else if (top) {
      inMetadata = top[1] === "metadata";
      if (!inMetadata) frontmatter[top[1]] = top[2];
    } else {
      throw new Error(`${dir}: unparseable frontmatter line: ${line}`);
    }
  }
  return {
    dir,
    raw,
    frontmatter,
    metadata,
    body: (match as RegExpMatchArray)[2],
  };
}

async function loadSkills(): Promise<Skill[]> {
  const entries = await readdir(skillsDir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  expect(dirs).toEqual(EXPECTED_SKILLS);
  return Promise.all(
    dirs.map(async (dir) =>
      parseSkill(
        dir,
        await readFile(path.join(skillsDir, dir, "SKILL.md"), "utf8"),
      ),
    ),
  );
}

/** REST routes actually registered by the API app. */
async function registeredRoutes(): Promise<Set<string>> {
  const app = await readFile(path.join(root, "src/api/app.ts"), "utf8");
  const routes = new Set<string>();
  for (const m of app.matchAll(
    /app\.(get|post|delete|put|patch)\("([^"]+)"/g,
  )) {
    routes.add(`${m[1].toUpperCase()} ${m[2]}`);
  }
  expect(routes.size).toBeGreaterThan(5);
  return routes;
}

describe("Agent Skills (Milestone 5)", () => {
  it("frontmatter is valid and complete for every skill", async () => {
    for (const skill of await loadSkills()) {
      const fm = skill.frontmatter;
      // Agent Skills spec: name 1-64 chars, lowercase/hyphens,
      // no leading/trailing/consecutive hyphens, matches directory.
      expect(fm.name, skill.dir).toBe(skill.dir);
      expect(fm.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(fm.name.length).toBeLessThanOrEqual(64);
      // Description is the trigger: non-empty, bounded, says when.
      expect(fm.description?.length, skill.dir).toBeGreaterThan(40);
      expect(fm.description.length).toBeLessThanOrEqual(1024);
      expect(fm.description).toMatch(/use when/i);
      expect(fm.license, skill.dir).toBeTruthy();
      expect(fm.compatibility?.length, skill.dir).toBeGreaterThan(10);
      expect(fm.compatibility.length).toBeLessThanOrEqual(500);
      expect(skill.metadata.version, skill.dir).toMatch(/^\d+\.\d+\.\d+$/);
      expect(skill.body.trim().length, skill.dir).toBeGreaterThan(500);
      expect(skill.raw.split("\n").length, skill.dir).toBeLessThan(500);
    }
  });

  it("only mentions MCP tools that exist, and covers all of them", async () => {
    const mentioned = new Set<string>();
    for (const skill of await loadSkills()) {
      for (const m of skill.raw.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
        // snake_case backticked tokens are tool-name claims; field
        // names like job_id/export_id are inputs, not tools.
        if (m[1].endsWith("_id")) continue;
        expect(
          MCP_TOOL_NAMES as readonly string[],
          `${skill.dir} mentions unknown tool ${m[1]}`,
        ).toContain(m[1]);
        mentioned.add(m[1]);
      }
    }
    expect([...mentioned].sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("only mentions REST endpoints that exist", async () => {
    const routes = await registeredRoutes();
    for (const skill of await loadSkills()) {
      for (const m of skill.raw.matchAll(
        /\b(GET|POST|DELETE|PUT|PATCH)\s+(\/[^\s`|]+)/g,
      )) {
        const route = `${m[1]} ${m[2].replace(/\/:[^/]+/g, "/:id")}`;
        expect(
          routes,
          `${skill.dir} mentions unknown route ${route}`,
        ).toContain(route);
      }
    }
  });

  it("every skill states rights and safety boundaries", async () => {
    for (const skill of await loadSkills()) {
      const text = skill.raw.toLowerCase();
      expect(text, skill.dir).toContain("untrusted");
      expect(text, skill.dir).toMatch(/reuse rights|not a reuse|rights to/);
      expect(text, skill.dir).toMatch(/authorized|permission/);
      expect(text, skill.dir).toMatch(/bypass|paywall|captcha|login/);
    }
  });

  it("no skill contains secret-like material", async () => {
    const secretPatterns = [
      /wde_[A-Za-z0-9_-]{16,}/, // real WDE API key shape
      /Bearer\s+[A-Za-z0-9._-]{16,}/,
      /sk-[A-Za-z0-9]{20,}/,
      /AKIA[0-9A-Z]{16}/,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /(password|api[_-]?key|secret)\s*[:=]\s*["'][^"'\s]{8,}["']/i,
    ];
    for (const skill of await loadSkills()) {
      for (const pattern of secretPatterns) {
        expect(skill.raw, `${skill.dir} matches ${pattern}`).not.toMatch(
          pattern,
        );
      }
    }
  });
});
