import { normalizeMemoryText } from './memory-tokenizer.mjs';

const DECISION_PATTERN = /(?:为什么|为何|裁决|决定|决策|取舍|权威|依据|原因|\bwhy\b|\bdecision\b|\btrade[ -]?off\b|\brationale\b|\bchoose\b|\bchosen\b|\bshould\s+we\b)/iu;
// A path segment may carry route parameters (`[id]`, `[...slug]`), route groups (`(english)`),
// full-width parenthesized qualifiers (`\uFF082026-11\uFF09`), asset scales (`@2x`), Swift category
// extensions (`+Send`), and multi-dot basenames (`ModelBrowser.test.tsx`, `firestore.indexes.json`).
// Split into a fast Unicode regex for ordinary paths and a bracket-aware regex (using a compact
// negated punctuation class so V8 does not compile 16 copies of Unicode property tables) invoked
// only when the text actually carries brackets or parentheses.
const PATH_EXTENSIONS = 'c|cc|cpp|css|go|h|html|java|js|json|jsx|kt|kts|md|mjs|mm|py|sh|sql|swift|ts|tsx|xml|ya?ml';
const SIMPLE_PATH_PATTERN = new RegExp(
  `(?:[a-z]:)?[\\\\/]?[\\p{L}\\p{N}_.@+-]+(?:[\\\\/][\\p{L}\\p{N}_.@+-]+)+|\\b[\\p{L}\\p{N}_@+-]+(?:\\.[\\p{L}\\p{N}_@+-]+)*\\.(?:${PATH_EXTENSIONS})\\b`,
  'giu',
);
const BRACKET_CHAR = String.raw`[^\s/\\[\]()\uFF08\uFF09,;:!?'"<>]`;
const BRACKET_GROUP = `(?:\\[${BRACKET_CHAR}+\\]|\\(${BRACKET_CHAR}+\\)|\\uFF08${BRACKET_CHAR}+\\uFF09)`;
const BRACKET_SEGMENT = `(?:${BRACKET_CHAR}+(?:${BRACKET_GROUP}+${BRACKET_CHAR}+)*${BRACKET_GROUP}*|${BRACKET_GROUP}+(?:${BRACKET_CHAR}+${BRACKET_GROUP}+)*${BRACKET_CHAR}*)`;
const BRACKET_PATH_PATTERN = new RegExp(
  `(?:[a-z]:)?[\\\\/]?${BRACKET_SEGMENT}(?:[\\\\/]${BRACKET_SEGMENT})+|(?:^|[\\s(\\[])(${BRACKET_SEGMENT}\\.(?:${PATH_EXTENSIONS}))(?![A-Za-z0-9_-])`,
  'giu',
);
const ERROR_PATTERN = /\b(?:[A-Za-z][A-Za-z0-9]*(?:Error|Exception)|E\d{3,}|(?:ERR(?:OR)?|E)[_-][A-Z0-9_.-]{2,}|(?=[A-Z0-9_.-]*[_-])(?=[A-Z0-9_.-]*\d)[A-Z][A-Z0-9_.-]*|[1-9]\d{3,})\b/g;
const STRUCTURED_IDENTIFIER_PATTERN = /\b[A-Za-z][A-Za-z0-9]*(?:[._:-][A-Za-z0-9]+)+\b|\b[A-Za-z0-9]*[a-z][A-Z][A-Za-z0-9]*\b|\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b/g;

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function rawMatches(query, pattern) {
  return unique([...String(query || '').matchAll(pattern)].map((match) => match[0]));
}

function normalizedMatches(query, pattern) {
  return rawMatches(query, pattern).map(normalizeMemoryText);
}

function rawPathMatches(query) {
  const text = String(query || '');
  if (!text.includes('/') && !text.includes('\\') && !text.includes('.')) return [];
  const pattern = (text.includes('[') || text.includes('(') || text.includes('\uFF08'))
    ? BRACKET_PATH_PATTERN
    : SIMPLE_PATH_PATTERN;
  const matches = [];
  for (const match of text.matchAll(pattern)) matches.push(match[1] || match[0]);
  return unique(matches);
}

export function extractMemoryPathAnchors(query) {
  return rawPathMatches(query).map((value) => normalizeMemoryText(value).replaceAll('\\', '/'));
}

export function extractMemoryErrorAnchors(query) {
  return normalizedMatches(query, ERROR_PATTERN);
}

export function extractMemoryIdentifierAnchors(query) {
  const paths = extractMemoryPathAnchors(query);
  const errors = new Set(extractMemoryErrorAnchors(query));
  return normalizedMatches(query, STRUCTURED_IDENTIFIER_PATTERN)
    .filter((value) => !errors.has(value) && !paths.some((pathValue) => pathValue.includes(value)));
}

function splitCamelCase(value) {
  return String(value || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

export function memoryIdentifierFragments(value, { includePlain = false } = {}) {
  const raw = String(value || '');
  const structured = rawMatches(raw, STRUCTURED_IDENTIFIER_PATTERN);
  const paths = rawPathMatches(raw);
  const errors = rawMatches(raw, ERROR_PATTERN);
  const sources = [...structured, ...paths, ...errors];
  if (includePlain) sources.push(raw);

  const fragments = [];
  for (const source of sources) {
    const camelSplit = splitCamelCase(source);
    fragments.push(normalizeMemoryText(source));
    for (const part of camelSplit.split(/[^A-Za-z0-9]+/)) {
      const normalized = normalizeMemoryText(part);
      if (normalized.length >= 3) fragments.push(normalized);
    }
  }
  return unique(fragments).filter((fragment) => /^[a-z0-9]{3,64}$/.test(fragment));
}

function hasNaturalLanguage(query, recognizedAnchors) {
  let remainder = normalizeMemoryText(query);
  for (const anchor of recognizedAnchors.sort((left, right) => right.length - left.length)) {
    remainder = remainder.replaceAll(anchor, ' ');
  }
  if ([...remainder.matchAll(/\p{Script=Han}+/gu)].some((match) => [...match[0]].length >= 2)) return true;
  const words = remainder.match(/[A-Za-z]{2,}/g) || [];
  return words.length >= 2;
}

export function classifyMemoryQuery(query) {
  const raw = String(query || '').trim();
  if (!raw) throw new Error('memory query must not be empty');

  const paths = extractMemoryPathAnchors(raw);
  // A query that is one path and nothing else is a path, whatever its segments happen to spell. The
  // Edit/Write hook sends exactly that shape, and a directory or file name that also matches the
  // error or decision pattern (a work-package folder such as `WORK-20261009-...`, a file named
  // after a ruling) used to turn the query mixed: every lexical lane ran, use-time trust validation
  // fanned out through the graph, and the hook's P95 went from 31ms to 127ms on those edits while
  // the n-gram lanes handed back pointers that only shared a syllable with the path.
  if (paths.length > 0) {
    // Bracketed route segments such as `[providerId]` split one path into two anchors; the segment
    // between them is part of the file's location, not a second question.
    let remainder = normalizeMemoryText(raw).replaceAll('\\', '/').replace(/\[[^\]\s]*\]/gu, ' ');
    for (const anchor of [...paths].sort((left, right) => right.length - left.length)) remainder = remainder.replaceAll(anchor, ' ');
    if (!/[\p{L}\p{N}]/u.test(remainder)) return ['path'];
  }
  const errors = extractMemoryErrorAnchors(raw);
  const identifiers = extractMemoryIdentifierAnchors(raw);
  const primary = [];
  if (identifiers.length > 0) primary.push('identifier');
  if (paths.length > 0) primary.push('path');
  if (errors.length > 0) primary.push('error');
  if (hasNaturalLanguage(raw, [...paths, ...errors, ...identifiers])) primary.push('natural');
  if (DECISION_PATTERN.test(raw)) primary.push('decision');
  if (primary.length === 0) primary.push('natural');
  if (primary.length > 1) primary.push('mixed');
  return primary;
}
