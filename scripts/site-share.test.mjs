// The Share link page (site/share/index.html): its one script, run against a pretend page.
// What it must never do is offer a button to an address the link's sender chose, other than a
// plain http page on a home-network address.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../site/share/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

/** Runs the page's script for this address and returns the elements it touched. */
function open(href, languages = ["en-US"]) {
  const els = {};
  const el = (id) => (els[id] ??= { id, hidden: id === "bad" || id === "open-lan", href: "#" });
  const location = new URL(href);
  vm.runInNewContext(script, {
    URL,
    URLSearchParams,
    navigator: { languages },
    location: { href: location.href, hash: location.hash },
    document: {
      documentElement: {},
      getElementById: el,
      querySelectorAll: () => [],
    },
  });
  return { app: el("open-app"), lan: el("open-lan"), bad: el("bad") };
}

const page = "https://ps5upload.phantomptr.com/share/";
const link = (lan) => `${page}#room=abcdefgh1234&fp=AA11${lan === undefined ? "" : `&lan=${encodeURIComponent(lan)}`}`;

test("a whole link opens in the app", () => {
  const { app, lan, bad } = open(link());
  assert.equal(bad.hidden, true);
  assert.equal(lan.hidden, true);
  assert.equal(app.href, `ps5upload://receive?link=${encodeURIComponent(link())}`);
});

test("a link without its room or fingerprint says so and offers nothing to open", () => {
  for (const href of [page, `${page}#room=abcdefgh1234`, `${page}#room=short&fp=AA11`, `${page}#room=${"a".repeat(65)}&fp=AA11`]) {
    const { app, lan, bad } = open(href);
    assert.equal(bad.hidden, false, href);
    assert.equal(app.hidden, true, href);
    assert.equal(lan.hidden, true, href);
  }
});

test("the same Wi-Fi button goes to a home-network address", () => {
  for (const host of ["192.168.1.20:19113", "10.0.0.5:19113", "172.16.4.4", "172.31.255.1", "169.254.10.10", "100.64.0.1", "100.127.3.3"]) {
    const { lan } = open(link(`http://${host}/share/`));
    assert.equal(lan.hidden, false, host);
    assert.equal(lan.href, `http://${host}/share/#room=abcdefgh1234&fp=AA11`, host);
  }
});

test("the same Wi-Fi button is never offered for anywhere else", () => {
  const elsewhere = [
    // Names that only start like a home address.
    "http://10.example.com/share/",
    "http://192.168.example.com/share/",
    "http://172.16.example.com/share/",
    "http://169.254.example.com/share/",
    "http://100.64.example.com/share/",
    "http://10.0.0.5.example.com/share/",
    // Public addresses, other schemes, other pages.
    "http://8.8.8.8/share/",
    "http://172.32.0.1/share/",
    "http://100.128.0.1/share/",
    "https://192.168.1.20/share/",
    "javascript:alert(1)//192.168.1.20/share/",
    "http://192.168.1.20/other",
    "http://example.com/share/",
    "not an address",
    "",
  ];
  for (const address of elsewhere) {
    const { lan } = open(link(address));
    assert.equal(lan.hidden, true, address);
    assert.equal(lan.href, "#", address);
  }
});
