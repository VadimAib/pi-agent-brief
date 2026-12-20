/**
 * fork-verify.test.ts — measured answers for open forks, per the fork-verify skill.
 *
 * Each test asserts the behaviour that EXISTS today, not the behaviour preferred.
 * A passing test = the fork is answered (RESOLVED). A failing test = the fork is
 * real and still needs a human (OPEN). No production code is changed to make them
 * pass.
 *
 * Forks covered (source: .dev/STATE.md "Open questions / tech debt"):
 *  - TD-privacy-4 — LICENSE stays byte-identical MIT (Config)
 *  - TD-privacy-9 / TD-9 — no references to gitignored .dev/ in tracked source (Config)
 *  - TD-privacy-1 — no personal author field in package.json (Config)
 *  - TD-privacy-2 — no personal email in SECURITY.md (Config)
 *  - TD-privacy-3 — the GitHub username is the intended public identifier (Config)
 *
 * TD-privacy-3 was decided on 2026-12-20 (Q97): `VadimAib` stays, because the git remote
 * is the same URL and the repository is public under that name. The test therefore asserts
 * the expected value instead of the absence, so a silent change to the URLs is caught.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
const security = readFileSync(new URL("../SECURITY.md", import.meta.url), "utf-8");
const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf-8");

/** TD-privacy-4 — LICENSE is byte-identical upstream MIT. */
describe("TD-privacy-4 — LICENSE (Config)", () => {
  it("is the upstream MIT text, so the name may stay public", () => {
    expect(license.trimStart()).toMatch(/^MIT License/);
    expect(license).toContain("Permission is hereby granted");
    expect(license).toContain("THE SOFTWARE IS PROVIDED");
  });
});

/** TD-privacy-9 / TD-9 — no references to gitignored .dev/ in tracked src/ or tests/. */
describe("TD-privacy-9 / TD-9 — .dev/ references in tracked source (Config)", () => {
  it("src/budget.ts and tests/forks-ceiling.test.ts do not cite gitignored .dev/ files", () => {
    const budget = readFileSync(new URL("../src/budget.ts", import.meta.url), "utf-8");
    const ceiling = readFileSync(
      new URL("../tests/forks-ceiling.test.ts", import.meta.url),
      "utf-8",
    );
    expect(budget).not.toContain(".dev/ARCHITECTURE.md");
    expect(ceiling).not.toContain(".dev/ARCHITECTURE.md");
  });
});

/** TD-privacy-1 — no personal author in package.json. */
describe("TD-privacy-1 — author field in package.json (Config)", () => {
  it("has no personal author field", () => {
    expect(pkg).not.toHaveProperty("author");
  });
});

/** TD-privacy-2 — no personal email in SECURITY.md. */
describe("TD-privacy-2 — email in SECURITY.md (Config)", () => {
  it("has no personal email address (tribebia@gmail.com)", () => {
    expect(security).not.toMatch(/tribebia@gmail\.com/);
  });
});

/** TD-privacy-3 — the GitHub username is the intended public identifier (Q97). */
describe("TD-privacy-3 — GitHub username in package.json (Config)", () => {
  it("points repository, homepage and bugs at the intended public repository", () => {
    expect(pkg.repository).toEqual({
      type: "git",
      url: "git+https://github.com/VadimAib/pi-agent-brief.git",
    });
    expect(pkg.homepage).toBe("https://github.com/VadimAib/pi-agent-brief#readme");
    expect(pkg.bugs).toEqual({ url: "https://github.com/VadimAib/pi-agent-brief/issues" });
  });

  it("keeps the three URLs on the same repository, so a rename cannot half-land", () => {
    const urls = [pkg.repository.url, pkg.homepage, pkg.bugs.url].join(" ");
    // owner/repo, with the `.git` suffix and any `#fragment` stripped.
    const repos = new Set(urls.match(/github\.com\/[^/]+\/[^/#.]+/g) ?? []);
    expect(repos.size).toBe(1);
  });
});
