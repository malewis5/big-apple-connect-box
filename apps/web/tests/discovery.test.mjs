// Run against a production build: pnpm start, then node --test tests/discovery.test.mjs
import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";

const origin = process.env.TEST_ORIGIN ?? "http://127.0.0.1:3000";

async function read(path, accept) {
  const response = await fetch(origin + path, { headers: { accept }, redirect: "error" });
  assert.equal(response.status, 200, path);
  assert.equal(response.headers.get("content-type").split(";")[0], accept, path);
  return response.text();
}

it("identifies the same product in search metadata, visible copy and agent documents", async () => {
  const { document } = new JSDOM(await read("/", "text/html")).window;
  const graph = JSON.parse(document.querySelector(`script[type="application/ld+json"]`).textContent)["@graph"];
  const page = graph.find((node) => node["@type"] === "WebPage");
  const guide = graph.find((node) => node["@type"] === "HowTo");
  const heading = document.querySelector("#how-title").textContent;
  const intro = document.querySelector("h1 + p").textContent;
  assert.equal(page.keywords, "Internet speed tests");
  assert.equal(document.title, `Big Apple Connect Box: ${page.keywords} for NYCHA residents`);
  assert.equal(page.name, document.title);
  for (const name of ["og:title", "twitter:title"]) {
    assert.equal(document.querySelector(`meta[property="${name}"], meta[name="${name}"]`).content, document.title);
  }
  assert.match(intro, /Big Apple Connect Box runs internet speed tests/);
  assert.match(heading, /Big Apple Connect Box/);
  assert.equal(guide.name, heading);
  assert.equal(guide.description, intro);
  const markdown = await read("/index.md", "text/markdown");
  assert.equal(await read("/", "text/markdown"), markdown);
  assert.ok(markdown.includes(`title: ${JSON.stringify(document.title)}`));
  assert.ok(markdown.includes(intro));
  for (const text of [markdown, await read("/llms.txt", "text/plain")]) {
    assert.ok(text.includes(`## ${heading}\n`));
  }
});
