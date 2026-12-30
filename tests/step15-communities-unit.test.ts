import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEventIcs,
  buildNestedCommentTree,
  calculateLevelFromXp,
  checkContentSafety,
  extractMentions,
} from '../server/src/communities/helpers.js';

test('Step 15 Unit: Skool-style calculateLevelFromXp maps Levels 1 through 9 accurately', () => {
  assert.equal(calculateLevelFromXp(0), 1);
  assert.equal(calculateLevelFromXp(9), 1);
  assert.equal(calculateLevelFromXp(10), 2);
  assert.equal(calculateLevelFromXp(30), 3);
  assert.equal(calculateLevelFromXp(75), 4);
  assert.equal(calculateLevelFromXp(150), 5);
  assert.equal(calculateLevelFromXp(300), 6);
  assert.equal(calculateLevelFromXp(600), 7);
  assert.equal(calculateLevelFromXp(1200), 8);
  assert.equal(calculateLevelFromXp(2500), 9);
  assert.equal(calculateLevelFromXp(99999), 9);
});

test('Step 15 Unit: extractMentions & checkContentSafety block profanity and excessive links', () => {
  assert.deepEqual(extractMentions('Hey @Alice and @bob_2, cc @alice!'), ['alice', 'bob_2']);
  assert.equal(checkContentSafety({ text: 'Clean update with https://example.com', maxLinks: 2 }).ok, true);
  assert.equal(
    checkContentSafety({ text: 'Too many: https://a.com https://b.com https://c.com', maxLinks: 2 }).ok,
    false
  );
  assert.equal(
    checkContentSafety({ text: 'Do not use forbiddenphrase here', profanityWords: ['forbiddenphrase'] }).ok,
    false
  );
});

test('Step 15 Unit: buildEventIcs produces valid RFC 5545 calendar invite & nested comment tree nests replies', () => {
  const ics = buildEventIcs({
    id: 'evt-1',
    title: 'Weekly Q&A, Live!',
    description: 'Line 1\nLine 2',
    startsAt: new Date('2026-12-31T15:00:00.000Z'),
    endsAt: new Date('2026-12-31T16:00:00.000Z'),
    meetingUrl: 'https://zoom.us/j/123',
  });
  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /DTSTART:20261231T150000Z/);
  assert.match(ics, /SUMMARY:Weekly Q&A\\, Live!/);
  assert.match(ics, /END:VCALENDAR/);

  const tree = buildNestedCommentTree([
    { id: 'c1', parentCommentId: null, authorUserId: 'u1', authorName: 'A', bodyText: 'Root', mentionsJson: [], likesCount: 0, status: 'published', createdAt: new Date() },
    { id: 'c2', parentCommentId: 'c1', authorUserId: 'u2', authorName: 'B', bodyText: 'Reply', mentionsJson: [], likesCount: 0, status: 'published', createdAt: new Date() },
    { id: 'c3', parentCommentId: 'c2', authorUserId: 'u1', authorName: 'A', bodyText: 'Nested', mentionsJson: [], likesCount: 0, status: 'published', createdAt: new Date() },
  ]);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].replies.length, 1);
  assert.equal(tree[0].replies[0].replies[0].bodyText, 'Nested');
});
