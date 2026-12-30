import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAggregateRatingSchema,
  buildPrintableQrSvg,
  draftReviewReply,
} from '../server/src/reviews/providers.js';

test('draftReviewReply tailors tone to 5-star, 4-star, and negative reviews', () => {
  const r5 = draftReviewReply({ reviewerName: 'Alice Smith', rating: 5, comment: 'Amazing!', businessName: 'Acme Dental' });
  assert.ok(r5.includes('Alice') && r5.includes('5-star') && r5.includes('Acme Dental'));

  const r4 = draftReviewReply({ reviewerName: 'Bob', rating: 4, comment: 'Good service', businessName: 'Acme Dental' });
  assert.ok(r4.includes('Bob') && r4.includes('5th star'));

  const r2 = draftReviewReply({ reviewerName: 'Carol', rating: 2, comment: 'Long wait', businessName: 'Acme Dental' });
  assert.ok(r2.includes('Carol') && r2.toLowerCase().includes('sorry'));
});

test('buildAggregateRatingSchema computes accurate AggregateRating JSON-LD', () => {
  assert.equal(buildAggregateRatingSchema({ businessName: 'Acme', ratings: [] }), null);
  const schema = buildAggregateRatingSchema({ businessName: 'Acme Dental', ratings: [5, 4, 5, 2] });
  assert.equal(schema?.['@type'], 'LocalBusiness');
  assert.equal(schema?.aggregateRating.ratingValue, 4);
  assert.equal(schema?.aggregateRating.reviewCount, 4);
});

test('buildPrintableQrSvg generates deterministic valid SVG markup', () => {
  const s1 = buildPrintableQrSvg('https://g.page/r/example/review');
  const s2 = buildPrintableQrSvg('https://g.page/r/example/review');
  assert.equal(s1, s2);
  assert.ok(s1.startsWith('<svg ') && s1.endsWith('</svg>'));
  assert.ok(s1.includes('<rect'));
});
