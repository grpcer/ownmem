#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { isMemoryCliEntry } from '../memory-cli-entry.mjs';
import { loadMemoryRecallCases } from '../memory-evaluation-cases.mjs';
import {
  readFeedbackInbox,
  readMissDismissalReceipts,
  readMissResolutionReceipts,
  summarizeFeedback,
} from '../memory-feedback.mjs';
import { loadMemoryTopics } from '../memory-schema.mjs';
import { loadMemoryDocPaths, resolveMemoryDir } from '../memory-paths.mjs';
import { formatSwapNomination, nominateSwapOut } from '../memory-swap-nomination.mjs';

// Public core packages omit host telemetry; instrumentation health is optional.
let readMemoryObservabilityEvents = null;
let collectInstrumentationHealth = null;
let formatInstrumentationHealth = null;
try {
  const observability = await import('../memory-observability.mjs');
  readMemoryObservabilityEvents = observability.readMemoryObservabilityEvents;
} catch {
  // Continue all other health checks when the local event reader is absent.
}
try {
  const instrumentation = await import('../memory-instrumentation-health.mjs');
  collectInstrumentationHealth = instrumentation.collectInstrumentationHealth;
  formatInstrumentationHealth = instrumentation.formatInstrumentationHealth;
} catch {
  // Without the instrumentation adapter the report omits that block.
}

const DEFAULT_ROOT = process.cwd();

function parseArgs(args) {
  const result = { root: DEFAULT_ROOT, memoryDir: null, casesFile: '', feedbackFile: '', usageFile: '', json: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--root') result.root = path.resolve(args[++index]);
    else if (argument === '--memory-dir') result.memoryDir = args[++index];
    else if (argument === '--cases-file') result.casesFile = args[++index];
    else if (argument === '--feedback-file') result.feedbackFile = args[++index];
    else if (argument === '--usage-file') result.usageFile = args[++index];
    else if (argument === '--json') result.json = true;
    else throw new Error(`unknown option: ${argument}`);
  }
  result.memoryDir = resolveMemoryDir(result.root, result.memoryDir);
  result.feedbackFile = path.resolve(
    result.root,
    result.feedbackFile || '.local-test/memory-recall-feedback.jsonl',
  );
  result.usageFile = path.resolve(
    result.root,
    result.usageFile || '.local-test/memory-recall-usage.jsonl',
  );
  return result;
}

function increment(target, key, amount = 1) {
  target[key] = (target[key] || 0) + amount;
}

export function summarizeUsage(file) {
  const summary = { total: 0, abstained: 0, with_hits: 0, invalid: 0, abstain_rate: 0 };
  if (!existsSync(file)) return summary;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try {
      const entry = JSON.parse(line);
      const valid = entry.schema === 'ownmem-recall-usage/v1'
        && typeof entry.recordedAt === 'string'
        && !Number.isNaN(Date.parse(entry.recordedAt))
        && /^[a-f0-9]{64}$/.test(entry.query_sha256)
        && typeof entry.abstained === 'boolean'
        && Array.isArray(entry.returned)
        && entry.returned.every((item) => (
          item && typeof item.name === 'string' && item.name.length > 0 && Number.isFinite(item.score)
        ))
        && entry.abstained === (entry.returned.length === 0)
        && !Object.hasOwn(entry, 'query');
      if (!valid) {
        summary.invalid += 1;
        continue;
      }
      summary.total += 1;
      if (entry.abstained) summary.abstained += 1;
      else summary.with_hits += 1;
    } catch {
      summary.invalid += 1;
    }
  }
  summary.abstain_rate = summary.total === 0 ? 0 : summary.abstained / summary.total;
  return summary;
}

export function collectMemoryHealth(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const memoryDir = resolveMemoryDir(root, options.memoryDir);
  const absoluteMemoryDir = path.resolve(root, memoryDir);
  const topics = loadMemoryTopics({ root, memoryDir });
  const validTopics = topics.filter((topic) => topic.record);
  const activeNames = new Set(validTopics.map((topic) => topic.record.name));
  // No cases file is a question nobody asked, not a corpus that scored zero. The loader keeps the
  // three outcomes apart and never throws, so a checkout without a fixture still gets a full report.
  const loaded = loadMemoryRecallCases({ root, memoryDir, casesFile: options.casesFile });
  const corpus = loaded.cases;
  const evaluationError = loaded.reason;
  const expectedTopics = new Set((corpus?.golden || []).flatMap((testCase) => (
    Array.isArray(testCase.expected) ? testCase.expected : [testCase.expected]
  )));

  const byType = {};
  const byScope = {};
  const evaluatedByScope = {};
  let bytes = 0;
  let topicsWithCodeEvidence = 0;
  let codeEvidenceEntries = 0;
  let symbolAnchors = 0;
  let coarseAnchors = 0;
  let testReferences = 0;
  // The Edit/Write hook reaches a memory through two routes: the compiler indexes `path` and
  // `basename` exact anchors out of code_evidence[].path, and authority-doc path anchors out of the
  // authority_docs the configured doc_catalog resolves to an existing file. A topic with neither is
  // unreachable from that surface no matter what it says, so this is the hook's actual coverage and
  // belongs in the report rather than in a one-off count. Split by type because the gap is not
  // uniform: a preference or a feedback rule is about how to work, has no code it is evidence
  // about, and is not missing anything by having none.
  //
  // Of the topics the hook cannot reach, only some have anything to anchor to. A topic whose text
  // names a file that exists in the repository could carry that path; one that names no repository
  // file has nothing, and counting it as a gap asks for an anchor that would have to be invented.
  // The two are reported apart so the first number is work and the second is a description.
  const pathAnchorExempt = new Set(['preference', 'feedback']);
  const repositoryPathPattern = /(?<![\p{L}\p{N}_./-])(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_-]+\.[A-Za-z0-9]{1,8}(?![\p{L}\p{N}_./-])/gu;
  const namesRepositoryFile = (content) => [...content.matchAll(repositoryPathPattern)]
    .some((match) => existsSync(path.join(root, match[0])));
  const docPaths = loadMemoryDocPaths(root, memoryDir);
  let topicsWithPathAnchor = 0;
  let topicsWithAuthorityDocAnchorOnly = 0;
  let topicsWithoutPathAnchorNamingFile = 0;
  let topicsWithoutPathAnchorNoFile = 0;
  let topicsWithoutPathAnchorExempt = 0;
  for (const topic of validTopics) {
    const metadata = topic.record.metadata;
    bytes += Buffer.byteLength(topic.content);
    increment(byType, metadata.type);
    for (const scope of metadata.scopes) increment(byScope, scope);
    if (metadata.code_evidence.length > 0) topicsWithCodeEvidence += 1;
    if (metadata.code_evidence.some((evidence) => typeof evidence.path === 'string' && evidence.path.length > 0)) {
      topicsWithPathAnchor += 1;
    } else if (metadata.authority_docs.some((docId) => docPaths.has(docId))) {
      topicsWithPathAnchor += 1;
      topicsWithAuthorityDocAnchorOnly += 1;
    } else if (pathAnchorExempt.has(metadata.type)) {
      topicsWithoutPathAnchorExempt += 1;
    } else if (namesRepositoryFile(topic.content)) {
      topicsWithoutPathAnchorNamingFile += 1;
    } else {
      topicsWithoutPathAnchorNoFile += 1;
    }
    for (const evidence of metadata.code_evidence) {
      codeEvidenceEntries += 1;
      if (evidence.symbols.length > 0) symbolAnchors += evidence.symbols.length;
      else coarseAnchors += 1;
      testReferences += evidence.tests.length;
    }
    if (expectedTopics.has(topic.record.name)) {
      for (const scope of metadata.scopes) increment(evaluatedByScope, scope);
    }
  }

  const l2 = {};
  for (const entry of readdirSync(absoluteMemoryDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^MEMORY-.*\.md$/.test(entry.name)) continue;
    const text = readFileSync(path.join(absoluteMemoryDir, entry.name), 'utf8');
    l2[entry.name] = text.split(/\r?\n/).filter((line) => line.startsWith('- [')).length;
  }

  // Stream 1 of three only: the retrieval verdicts and their review queue. The outcome receipt and
  // the weak self-attribution label are separate files with separate denominators and are reported
  // by `ownmem report`, which is window-scoped; folding them in here would put three different
  // questions behind one `feedback` key. The verdict buckets come from summarizeFeedback rather
  // than a list spelled out here, so a verdict renamed in that module is renamed here too.
  const feedbackFile = options.feedbackFile || path.join(root, '.local-test/memory-recall-feedback.jsonl');
  const usageFile = options.usageFile || path.join(root, '.local-test/memory-recall-usage.jsonl');
  const events = observedEvents(root, options);
  const feedback = readFeedbackInbox(feedbackFile, activeNames);
  // Same source of truth as memory-feedback-review: a miss that recall already fixed is not open work.
  const resolutionFile = options.resolutionFile
    || path.join(root, '.local-test/memory-miss-resolution-receipts.jsonl');
  const resolvedLines = new Set(readMissResolutionReceipts(resolutionFile).entries.map((entry) => entry.feedback_line));
  // And the same for a ruled-on coverage gap: health reporting it as open work after the ruling would
  // put this command and memory-feedback-review at different numbers for the same queue.
  const dismissalFile = options.dismissalFile
    || path.join(root, '.local-test/memory-miss-dismissal-receipts.jsonl');
  const dismissedLines = new Set(readMissDismissalReceipts(dismissalFile).entries.map((entry) => entry.feedback_line));
  const largestTopics = validTopics
    .map((topic) => ({ name: topic.record.name, bytes: Buffer.byteLength(topic.content) }))
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, 10);

  return {
    schema: 'ownmem.health/v1',
    generated_at: new Date().toISOString(),
    corpus: {
      active_topics: topics.length,
      valid_topics: validTopics.length,
      active_bytes: bytes,
      schema_errors: topics.flatMap((topic) => topic.issues).filter((item) => item.level === 'error').length,
      schema_warnings: topics.flatMap((topic) => topic.issues).filter((item) => item.level === 'warning').length,
      by_type: byType,
      by_scope: byScope,
      l2_hooks: l2,
      largest_topics: largestTopics,
    },
    evidence: {
      topics_with_code_evidence: topicsWithCodeEvidence,
      code_evidence_entries: codeEvidenceEntries,
      symbol_anchors: symbolAnchors,
      coarse_anchors: coarseAnchors,
      test_references: testReferences,
      path_anchor_reach: {
        reachable: topicsWithPathAnchor,
        via_authority_doc: topicsWithAuthorityDocAnchorOnly,
        unanchored_naming_file: topicsWithoutPathAnchorNamingFile,
        unanchored_no_file: topicsWithoutPathAnchorNoFile,
        exempt: topicsWithoutPathAnchorExempt,
      },
    },
    // Who should leave when the count quota binds. Reported unconditionally rather than only on a
    // full corpus: the answer is what makes "archive one to add one" a decision instead of a wall,
    // and it is worth being able to look at it before hitting the wall.
    swap_nomination: nominateSwapOut({
      memoryDirectory: absoluteMemoryDir,
      observabilityDirectory: path.resolve(root, options.observabilityDirectory || '.local-test/memory-observability'),
      topics: validTopics,
    }),
    evaluation: {
      available: Boolean(corpus),
      status: loaded.status,
      source: corpus ? loaded.file : null,
      searched: loaded.searched,
      cases_sha256: loaded.sha256,
      error: evaluationError,
      golden_cases: corpus?.golden.length ?? null,
      negative_cases: corpus?.negative.length ?? null,
      unique_expected_topics: corpus ? expectedTopics.size : null,
      topic_coverage: corpus && validTopics.length > 0 ? expectedTopics.size / validTopics.length : null,
      evaluated_by_scope: evaluatedByScope,
      unevaluated_topics: corpus ? Math.max(0, validTopics.length - expectedTopics.size) : null,
    },
    feedback: {
      file_exists: existsSync(feedbackFile),
      ...summarizeFeedback(feedback, { resolvedLines, dismissedLines }),
    },
    usage: {
      file_exists: existsSync(usageFile),
      ...summarizeUsage(usageFile),
      // The usage log is opt-in, so on most installs it does not exist while the telemetry ledger
      // holds every recall. Without this count the line read "unavailable" next to a report of
      // 1255 recalls in the same week -- as if nobody used the thing.
      telemetry_recalls: events ? events.filter((event) => event.event === 'recall.completed').length : null,
      telemetry_first_day: events ? firstEventDay(events) : null,
    },
    // Report constant placeholders and never-observed producers; use null when the surface is absent.
    instrumentation: instrumentationHealth(events, options),
  };
}

function observedEvents(root, options) {
  if (!readMemoryObservabilityEvents) return null;
  try {
    return readMemoryObservabilityEvents({
      root,
      ...(options.observabilityDirectory ? { directory: options.observabilityDirectory } : {}),
    }).events;
  } catch {
    return null;
  }
}

function firstEventDay(events) {
  let first = null;
  for (const event of events) {
    const day = typeof event.recorded_at === 'string' ? event.recorded_at.slice(0, 10) : null;
    if (day && (first === null || day < first)) first = day;
  }
  return first;
}

function instrumentationHealth(events, options) {
  if (!events || !collectInstrumentationHealth) return null;
  try {
    return collectInstrumentationHealth(events, {
      ...(options.minimumSamples ? { minimumSamples: options.minimumSamples } : {}),
    });
  } catch {
    return null;
  }
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const report = await collectMemoryHealth(options);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `Memory health: ${report.corpus.valid_topics}/${report.corpus.active_topics} schema-valid, `
    + `${report.corpus.active_bytes}B, ${report.evaluation.available
      ? `${report.evaluation.unique_expected_topics}/${report.corpus.active_topics} topics evaluated (${report.evaluation.topic_coverage === null ? 'n/a' : `${(report.evaluation.topic_coverage * 100).toFixed(1)}%`})`
      : `evaluation unavailable (${report.evaluation.error})`}\n`,
  );
  // The usage log is opt-in (`recall --usage-file`); an install that never wrote one has no usage
  // sample, and printing `0 query(s), 0.0% abstained` there reports a measurement nobody took.
  process.stdout.write(report.usage.file_exists
    ? `Usage: ${report.usage.total} query(s), ${(report.usage.abstain_rate * 100).toFixed(1)}% abstained, `
      + `${report.usage.invalid} invalid\n`
    : report.usage.telemetry_recalls > 0
      ? `Usage: ${report.usage.telemetry_recalls} recall(s) in telemetry since ${report.usage.telemetry_first_day} `
        + '(no opt-in usage log; rates and funnels are in `report`)\n'
      : 'Usage: unavailable (no usage log and no recall in telemetry)\n');
  process.stdout.write(
    `Evidence: ${report.evidence.topics_with_code_evidence} topics, ${report.evidence.symbol_anchors} symbol anchor(s), `
    + `${report.evidence.coarse_anchors} coarse anchor(s), ${report.evidence.test_references} test reference(s)\n`,
  );
  process.stdout.write(
    `Path-anchor reach (Edit/Write hook): ${report.evidence.path_anchor_reach.reachable} reachable `
    + `(${report.evidence.path_anchor_reach.via_authority_doc} via authority doc only), `
    + `${report.evidence.path_anchor_reach.unanchored_naming_file} name a repository file but carry no anchor, `
    + `${report.evidence.path_anchor_reach.unanchored_no_file} name no repository file, `
    + `${report.evidence.path_anchor_reach.exempt} exempt (preference/feedback)\n`,
  );
  process.stdout.write(formatSwapNomination(report.swap_nomination));
  process.stdout.write(
    `Feedback: ${report.feedback.total} entries, ${report.feedback.actionable} actionable, `
    + `${report.feedback.invalid} invalid\n`,
  );
  process.stdout.write(`Largest topics: ${report.corpus.largest_topics.slice(0, 5).map((item) => `${item.name}=${item.bytes}B`).join(', ')}\n`);
  if (report.instrumentation && formatInstrumentationHealth) {
    process.stdout.write(`${formatInstrumentationHealth(report.instrumentation)}\n`);
  }
}

if (isMemoryCliEntry(import.meta.url)) {
  run().catch((error) => {
    process.stderr.write(`memory-health: ${error.message}\n`);
    process.exitCode = 1;
  });
}
