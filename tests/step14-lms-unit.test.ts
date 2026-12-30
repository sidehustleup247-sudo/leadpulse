import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildBunnySignedHlsUrl,
  mintSignedPlaybackToken,
  verifySignedPlaybackToken,
} from '../server/src/lms/video-provider.js';
import {
  buildCourseCertificatePdfBytes,
  evaluateDripUnlock,
  gradeQuizAttempt,
} from '../server/src/lms/service.js';
import { validateWorkflowGraph } from '../server/src/workflows/engine.js';

test('Step 14 Unit: signed video playback tokens enforce HMAC integrity, playbackId match, and strict expiry', () => {
  const secret = 'test_secret_1234567890_abcdef';
  const now = 1_700_000_000;
  const { token, expiresAtUnix } = mintSignedPlaybackToken({
    playbackId: 'pb_abc123',
    viewerUserId: 'usr_1',
    ttlSeconds: 60,
    nowUnix: now,
    secret,
  });
  assert.equal(expiresAtUnix, now + 60);

  // Valid at t+30s
  const ok = verifySignedPlaybackToken({ token, expectedPlaybackId: 'pb_abc123', nowUnix: now + 30, secret });
  assert.equal(ok.valid, true);
  assert.equal(ok.viewerUserId, 'usr_1');

  // Expired at t+61s
  const exp = verifySignedPlaybackToken({ token, expectedPlaybackId: 'pb_abc123', nowUnix: now + 61, secret });
  assert.equal(exp.valid, false);
  assert.match(exp.reason || '', /expired/i);

  // Wrong playback ID
  const wrongPid = verifySignedPlaybackToken({ token, expectedPlaybackId: 'pb_other', nowUnix: now + 10, secret });
  assert.equal(wrongPid.valid, false);

  // Tampered signature
  const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  const badSig = verifySignedPlaybackToken({ token: tampered, expectedPlaybackId: 'pb_abc123', nowUnix: now + 10, secret });
  assert.equal(badSig.valid, false);

  // Bunny CDN signed HLS URL format
  const bunnyUrl = buildBunnySignedHlsUrl({
    cdnHost: 'vz-123.b-cdn.net',
    videoId: 'vid-xyz',
    tokenSecurityKey: 'bunny_key',
    expiresAtUnix: now + 300,
  });
  assert.match(bunnyUrl, /^https:\/\/vz-123\.b-cdn\.net\/vid-xyz\/playlist\.m3u8\?token=[A-Za-z0-9_-]+&expires=/);
});

test('Step 14 Unit: evaluateDripUnlock supports immediate, days_after_enroll, specific_date, and prereq_quiz', () => {
  const enrolledAt = new Date('2026-01-01T00:00:00.000Z');
  const map = new Map([['quiz-1', 'lesson-q1']]);

  assert.equal(
    evaluateDripUnlock({
      dripMode: 'immediate',
      dripDays: 0,
      dripAt: null,
      prereqQuizId: null,
      enrolledAt,
      passedQuizLessonIds: new Set(),
      quizIdToLessonId: map,
      now: enrolledAt,
    }).unlocked,
    true
  );

  assert.equal(
    evaluateDripUnlock({
      dripMode: 'days_after_enroll',
      dripDays: 7,
      dripAt: null,
      prereqQuizId: null,
      enrolledAt,
      passedQuizLessonIds: new Set(),
      quizIdToLessonId: map,
      now: new Date('2026-01-04T00:00:00.000Z'),
    }).unlocked,
    false
  );
  assert.equal(
    evaluateDripUnlock({
      dripMode: 'days_after_enroll',
      dripDays: 7,
      dripAt: null,
      prereqQuizId: null,
      enrolledAt,
      passedQuizLessonIds: new Set(),
      quizIdToLessonId: map,
      now: new Date('2026-01-09T00:00:00.000Z'),
    }).unlocked,
    true
  );

  assert.equal(
    evaluateDripUnlock({
      dripMode: 'specific_date',
      dripDays: 0,
      dripAt: new Date('2026-02-01T00:00:00.000Z'),
      prereqQuizId: null,
      enrolledAt,
      passedQuizLessonIds: new Set(),
      quizIdToLessonId: map,
      now: new Date('2026-01-15T00:00:00.000Z'),
    }).unlocked,
    false
  );

  assert.equal(
    evaluateDripUnlock({
      dripMode: 'prereq_quiz',
      dripDays: 0,
      dripAt: null,
      prereqQuizId: 'quiz-1',
      enrolledAt,
      passedQuizLessonIds: new Set(),
      quizIdToLessonId: map,
    }).unlocked,
    false
  );
  assert.equal(
    evaluateDripUnlock({
      dripMode: 'prereq_quiz',
      dripDays: 0,
      dripAt: null,
      prereqQuizId: 'quiz-1',
      enrolledAt,
      passedQuizLessonIds: new Set(['lesson-q1']),
      quizIdToLessonId: map,
    }).unlocked,
    true
  );
});

test('Step 14 Unit: quiz grading, PDF completion certificate & Step 10 workflow LMS nodes', async () => {
  const qs = [
    { id: 'q1', prompt: '2+2?', options: ['3', '4'], correctIndex: 1 },
    { id: 'q2', prompt: 'Capital of France?', options: ['Paris', 'Rome'], correctIndex: 0 },
  ];
  assert.equal(gradeQuizAttempt({ questions: qs, answers: { q1: 1, q2: 1 }, passPercent: 70 }).passed, false);
  assert.equal(gradeQuizAttempt({ questions: qs, answers: { q1: 1, q2: 1 }, passPercent: 70 }).scorePercent, 50);
  assert.equal(gradeQuizAttempt({ questions: qs, answers: { q1: 1, q2: 0 }, passPercent: 70 }).passed, true);

  const cert = await buildCourseCertificatePdfBytes({
    courseTitle: 'LeadPulse Mastery',
    recipientName: 'Ada Lovelace',
    recipientEmail: 'ada@example.test',
    verificationCode: 'CERT-ABCDEF123456',
    issuedAt: new Date('2026-12-31T00:00:00.000Z'),
    verifyUrl: 'http://127.0.0.1:8080/certificates/verify/CERT-ABCDEF123456',
  });
  assert.ok(cert.bytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
  assert.equal(cert.sha256, crypto.createHash('sha256').update(cert.bytes).digest('hex'));

  const graphCheck = validateWorkflowGraph({
    nodes: [
      { id: 't1', type: 'trigger', label: 'Course Done', x: 0, y: 0, config: { eventType: 'course.completed' } },
      { id: 'a1', type: 'grant_offer', label: 'Grant Bonus', x: 180, y: 0, config: { offerId: 'offer_bonus' } },
      { id: 'a2', type: 'revoke_offer', label: 'Revoke Trial', x: 360, y: 0, config: { offerId: 'offer_trial' } },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'a1', branch: 'default', label: '' },
      { id: 'e2', source: 'a1', target: 'a2', branch: 'default', label: '' },
    ],
  });
  assert.equal(graphCheck.valid, true);
  assert.deepEqual(graphCheck.triggerTypes, ['course.completed']);
});
