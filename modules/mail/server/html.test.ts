import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanHtml, cleanStyle, fillPictures } from "./html.ts";

/* Cleaning a message's HTML (MAIL-060): what runs, calls out or covers the page goes; text, tables and pictures stay. */

test("scripts, forms, frames, handlers and outside style sheets are removed, text and tables kept", () => {
  const { html } = cleanHtml(`<html><head><title>T</title><link rel="stylesheet" href="https://evil.example/s.css"><script>alert(1)</script></head>
    <body onload="steal()"><p class="x" onclick="steal()" style="color: red">Hello <b>Bob</b> &amp; all</p>
    <form action="https://evil.example/"><p>Inside a form</p><input name="password"><button>Go</button></form>
    <iframe src="https://evil.example/"></iframe><object data="x"></object>
    <table border="1"><tr><td colspan="2">cell</td></tr></table>
    <a href="javascript:alert(1)">bad</a> <a href="https://example.com/a?b=1&amp;c=2">good</a> <a href="mailto:a@example.com">mail</a>
    <svg><script>alert(2)</script></svg><SCRIPT SRC=x></SCRIPT><img src=x onerror=alert(3)></body></html>`);
  assert.doesNotMatch(html, /script|alert|onclick|onload|onerror|<form|<input|<button|iframe|object|<link|<title|javascript:|<svg/i);
  assert.match(html, /<p class="x" style="color: red">Hello <b>Bob<\/b> &amp; all<\/p>/);
  assert.match(html, /<p>Inside a form<\/p>/);
  assert.match(html, /<table border="1"><tr><td colspan="2">cell<\/td><\/tr><\/table>/);
  assert.match(html, /<a>bad<\/a>/);
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">good<\/a>/);
  assert.match(html, /<a href="mailto:a@example.com" target="_blank" rel="noopener noreferrer">mail<\/a>/);
});

test("remote pictures and a tracking pixel are held back by their place, inline ones named by their Content-ID", () => {
  const cleaned = cleanHtml(`<p>Logo <img src="https://sender.example/logo.png" alt="Logo"></p>
    <img src="cid:part1@example" alt="Inline"><img src="//sender.example/logo.png"><img src="http://track.example/open?u=7" width="1" height="1">
    <img src="data:image/png;base64,iVBORw0KGgo="><img src="data:image/svg+xml;base64,PHN2Zz4=">`);
  assert.deepEqual(cleaned.remote, ["https://sender.example/logo.png", "http://track.example/open?u=7"]);
  assert.deepEqual(cleaned.inline, ["part1@example"]);
  assert.doesNotMatch(cleaned.html, /sender\.example|track\.example|svg/);
  assert.match(cleaned.html, /<img alt="Logo" data-remote="0">/);
  assert.match(cleaned.html, /<img data-remote="0">/);
  assert.match(cleaned.html, /<img width="1" height="1" data-remote="1">/);
  assert.match(cleaned.html, /<img alt="Inline" data-cid="part1@example">/);
  assert.match(cleaned.html, /<img src="data:image\/png;base64,iVBORw0KGgo=">/);
  // Shown on request, the pictures come as data addresses; anything else is not put in.
  const filled = fillPictures(cleaned.html, { cid: { "part1@example": "data:image/png;base64,AAAA" }, remote: { 0: "data:image/gif;base64,R0lG", 1: "https://track.example/" } });
  assert.match(filled, /<img alt="Inline" src="data:image\/png;base64,AAAA">/);
  assert.match(filled, /<img alt="Logo" src="data:image\/gif;base64,R0lG">/);
  assert.match(filled, /<img width="1" height="1" data-remote="1">/);
});

test("styles keep their look and lose what calls out or runs", () => {
  assert.equal(cleanStyle("color: red; background: url(https://track.example/p.gif)").trim(), "color: red; background: none");
  assert.match(cleanStyle("@import url(https://x.example/s.css); p { width: expression(alert(1)); behavior: url(x.htc) }"), /^ p \{ width: \(alert\(1\)\); +\}$/);
  assert.equal(cleanStyle("position: fixed; top: 0"), "position:static; top: 0");
  assert.equal(cleanStyle("background:url(&#104;ttps://x.example/a)"), "background:none");
  const { html } = cleanHtml(`<style>@import "https://x.example/a.css"; .a { background-image: url('https://x.example/b.png') } </style><div style="background:url(https://x.example/c)">x</div>`);
  assert.doesNotMatch(html, /x\.example/);
  assert.match(html, /<style> \.a \{ background-image: none \} <\/style>/);
});

test("markup that does not close, or tries to, cannot break out of what is drawn", () => {
  assert.equal(cleanHtml("<div><p>open").html, "<div><p>open</p></div>");
  assert.equal(cleanHtml("<b>x</div></b>").html, "<b>x</b>");
  assert.equal(cleanHtml("a < b > c").html, "a &lt; b &gt; c");
  assert.equal(cleanHtml(`<p title="a&quot; onmouseover=&quot;x">t</p>`).html, `<p title="a&quot; onmouseover=&quot;x">t</p>`);
  assert.equal(cleanHtml("<!-- <script>x</script> -->ok<![CDATA[<script>]]>").html, "ok");
  assert.equal(cleanHtml("<script>never ends").html, "");
});
