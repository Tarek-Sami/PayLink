import { readFileSync } from 'node:fs';

const MIN_LINES_PCT = 70;
const DOMAIN_MODULES = [
  'src/common/money/',
  'src/modules/accounts/',
  'src/modules/billers/',
  'src/modules/catalog/',
  'src/modules/fees/',
  'src/modules/fraud/',
  'src/modules/messaging/',
  'src/modules/notifications/',
  'src/modules/payments/',
  'src/modules/reconciliation/',
];

const summary = JSON.parse(
  readFileSync('coverage/coverage-summary.json', 'utf8'),
);

const overallLines = summary.total?.lines?.pct ?? 0;
console.log(`Overall line coverage: ${overallLines.toFixed(2)}% (threshold: ${MIN_LINES_PCT}%)`);
if (overallLines < MIN_LINES_PCT) {
  console.error(
    `FAIL: Overall line coverage ${overallLines.toFixed(2)}% is below ${MIN_LINES_PCT}%`,
  );
  process.exit(1);
}

let domainCovered = 0;
let domainTotal = 0;
for (const [filePath, metrics] of Object.entries(summary)) {
  if (filePath === 'total') continue;
  const normalized = filePath.replaceAll('\\', '/');
  if (DOMAIN_MODULES.some((prefix) => normalized.includes(prefix))) {
    domainCovered += metrics.lines.covered;
    domainTotal += metrics.lines.total;
  }
}

const domainPct = domainTotal > 0 ? (domainCovered / domainTotal) * 100 : 0;
console.log(
  `Domain & module line coverage: ${domainPct.toFixed(2)}% (${domainCovered}/${domainTotal} lines, threshold: ${MIN_LINES_PCT}%)`,
);
if (domainPct < MIN_LINES_PCT) {
  console.error(
    `FAIL: Domain line coverage ${domainPct.toFixed(2)}% is below ${MIN_LINES_PCT}%`,
  );
  process.exit(1);
}
