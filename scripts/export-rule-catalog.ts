/**
 * Writes the built-in rule catalog as JSON, for the pgfence.com docs pages that give
 * every rule an anchor (`/docs/checks/<page>/#<ruleId>`), so each finding's docsUrl
 * lands on its own row.
 *
 * Usage: npx tsx scripts/export-rule-catalog.ts > ../pgfence-website/src/data/rule-catalog.json
 */
import { RULE_CATALOG } from '../src/rule-catalog.js';

const rules = Object.entries(RULE_CATALOG)
  .map(([id, meta]) => ({ id, page: meta.page, title: meta.title, description: meta.description }))
  .sort((a, b) => a.id.localeCompare(b.id));

process.stdout.write(`${JSON.stringify({ rules }, null, 2)}\n`);
