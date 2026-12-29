undefined
it('flags missing comparison subjects even when they appear as citation numbers', () => {
  const sources = [src(503, 'https://example.com/a')];
  const decision = computeConfidence({
    query: 'What is the difference between HTTP 429 and 503?',
    answerText: 'HTTP 429 means too many requests. [503]',
    claims: [claim('HTTP 429 means too many requests. [503]', [503])],
    sources,
    citedSources: sources,
    hasConflicts: false,
    sentinelHit: false,
    isIdentityQuery: false,
  });
  expect(decision.answerComplete).toBe(false);
  expect(decision.missingParts).toContain('evidence about 503');
  expect(decision.abstained).toBe(true);
});
