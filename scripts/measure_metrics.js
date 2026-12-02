#!/usr/bin/env node
/**
 * Task 8 Software Metrics & Performance Evaluation script.
 * Measures static code metrics (SLOC, function counts, approximate McCabe
 * cyclomatic complexity) for baseline vs enhanced Kutt files, and benchmarks
 * in-memory click classification latency (NF1 verification).
 */
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");

const ROOT = path.resolve(__dirname, "..");

function walkJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkJsFiles(fullPath));
    } else if (/\.(js|hbs|css)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function analyzeSource(source) {
  const lines = source.split(/\r?\n/);
  let sloc = 0;
  let comments = 0;
  let inBlock = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (inBlock) {
      comments += 1;
      if (line.includes("*/")) inBlock = false;
      continue;
    }
    if (line.startsWith("/*")) {
      comments += 1;
      if (!line.includes("*/")) inBlock = true;
      continue;
    }
    if (line.startsWith("//") || line.startsWith("<!--")) {
      comments += 1;
      continue;
    }
    sloc += 1;
  }
  // Approximate McCabe cyclomatic complexity: 1 + decision points
  const decisionRegex = /\b(if|else if|for|while|case|catch)\b|\?\s*[^:]+\s*:|&&|\|\|/g;
  const decisions = (source.match(decisionRegex) || []).length;
  const functions = (source.match(/\bfunction\b|=>/g) || []).length;
  return { totalLines: lines.length, sloc, comments, functions, complexity: 1 + decisions };
}

function summarizeDirectory(relDirs) {
  let totals = { files: 0, totalLines: 0, sloc: 0, comments: 0, functions: 0, complexity: 0 };
  for (const rel of relDirs) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    for (const file of walkJsFiles(abs)) {
      const stats = analyzeSource(fs.readFileSync(file, "utf8"));
      totals.files += 1;
      totals.totalLines += stats.totalLines;
      totals.sloc += stats.sloc;
      totals.comments += stats.comments;
      totals.functions += stats.functions;
      if (file.endsWith(".js")) totals.complexity += stats.complexity;
    }
  }
  return totals;
}

function measureModuleComplexity(relPaths) {
  return relPaths.map((rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const stats = analyzeSource(src);
    return { module: rel, ...stats };
  });
}

function measureGitBaselineStats(baselineCommit = "029da42") {
  const rawFiles = execSync(`git ls-tree -r --name-only ${baselineCommit} -- server custom`, { cwd: ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .filter((f) => /\.(js|hbs|css)$/.test(f));

  let totals = { files: 0, totalLines: 0, sloc: 0, comments: 0, functions: 0, complexity: 0 };
  for (const rel of rawFiles) {
    const src = execSync(`git show ${baselineCommit}:${rel}`, { cwd: ROOT, encoding: "utf8" });
    const stats = analyzeSource(src);
    totals.files += 1;
    totals.totalLines += stats.totalLines;
    totals.sloc += stats.sloc;
    totals.comments += stats.comments;
    totals.functions += stats.functions;
    if (rel.endsWith(".js")) totals.complexity += stats.complexity;
  }
  return totals;
}

function benchmarkClassification(iterations = 5000) {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "benchmark-secret-key-at-least-32-chars";
  const clickQuality = require("../server/services/clickQuality.service");
  const samples = [
    { ip: "203.0.113.10", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", headers: { "accept-language": "en-GB", accept: "text/html" } },
    { ip: "198.51.100.25", ua: "Googlebot/2.1 (+http://www.google.com/bot.html)", headers: {} },
    { ip: "192.0.2.99", ua: "curl/8.4.0", headers: {} }
  ];

  // Warmup
  for (let i = 0; i < 200; i += 1) {
    const s = samples[i % samples.length];
    clickQuality.classifyClick({ linkId: `warm-${i % 20}`, ip: s.ip, userAgent: s.ua, headers: s.headers });
  }

  const durationsMs = [];
  const startTotal = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const s = samples[i % samples.length];
    const t0 = performance.now();
    clickQuality.classifyClick({ linkId: `bench-${i % 100}`, ip: `203.0.113.${(i % 200) + 1}`, userAgent: s.ua, headers: s.headers });
    durationsMs.push(performance.now() - t0);
  }
  const totalMs = performance.now() - startTotal;
  durationsMs.sort((a, b) => a - b);
  const p50 = durationsMs[Math.floor(iterations * 0.5)];
  const p95 = durationsMs[Math.floor(iterations * 0.95)];
  const p99 = durationsMs[Math.floor(iterations * 0.99)];

  return {
    iterations,
    totalMs: Number(totalMs.toFixed(3)),
    avgMs: Number((totalMs / iterations).toFixed(5)),
    p50Ms: Number(p50.toFixed(5)),
    p95Ms: Number(p95.toFixed(5)),
    p99Ms: Number(p99.toFixed(5)),
    throughputPerSec: Math.round((iterations / totalMs) * 1000)
  };
}

const baseline = measureGitBaselineStats("029da42");
const enhancedServerAndCustom = summarizeDirectory(["server", "custom"]);
const enhancedWithTests = summarizeDirectory(["server", "custom", "tests"]);
const newModules = measureModuleComplexity([
  "server/services/clickQuality.service.js",
  "server/services/anomaly.service.js",
  "server/services/webhook.service.js",
  "server/services/linkHealth.service.js",
  "server/services/metrics.service.js",
  "server/services/urlSafety.js",
  "server/handlers/intelligence.handler.js"
]);
const benchmark = benchmarkClassification(5000);

console.log(JSON.stringify({
  baseline_029da42: baseline,
  enhanced_server_custom: enhancedServerAndCustom,
  enhanced_all_with_tests: enhancedWithTests,
  new_modules_metrics: newModules,
  classification_benchmark: benchmark
}, null, 2));
