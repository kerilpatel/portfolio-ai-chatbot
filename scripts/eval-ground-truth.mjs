/**
 * Regenerates eval/ground-truth.txt, the facts the eval's judge grades
 * against. Run after editing about-me.ts or the corpus; the unit tests fail
 * until you do, so the judge never works from stale facts.
 *
 * Usage: npm run eval:ground-truth
 */
import { writeFileSync } from "node:fs";

import { GROUND_TRUTH_FILE, buildGroundTruth } from "../eval/ground-truth.ts";

writeFileSync(GROUND_TRUTH_FILE, buildGroundTruth());
console.log(`wrote ${GROUND_TRUTH_FILE.pathname}`);
