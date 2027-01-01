(function () {
  var state = { user: null, activeProductId: null, activeLessonId: null, activeCommunityId: null, activeSpaceId: null, commWs: null };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg, isErr) {
    var el = document.getElementById('portal-toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'status-banner ' + (isErr ? 'warn' : 'ok');
    el.classList.remove('hidden');
  }

  async function api(url, opts) {
    var r = await fetch(url, Object.assign({ credentials: 'include', headers: { 'Content-Type': 'application/json' } }, opts || {}));
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) {
      var e = new Error(d.error || 'Request failed (' + r.status + ')');
      e.status = r.status;
      throw e;
    }
    return d;
  }

  function showAuth() {
    document.getElementById('portal-auth-card').classList.remove('hidden');
    document.getElementById('portal-library-view').classList.add('hidden');
    document.getElementById('portal-course-view').classList.add('hidden');
    document.getElementById('portal-community-view')?.classList.add('hidden');
    document.getElementById('portal-nav-courses')?.classList.add('hidden');
    document.getElementById('portal-nav-community')?.classList.add('hidden');
    document.getElementById('portal-user-badge').classList.add('hidden');
    document.getElementById('portal-logout-btn').classList.add('hidden');
    if (state.commWs) { try { state.commWs.close(); } catch (e) {} state.commWs = null; }
  }

  function ensureCommunityWs() {
    if (state.commWs || !state.user) return;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var ws = new WebSocket(proto + '//' + location.host + '/ws/community');
    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg.type === 'community.post.created' || msg.type === 'community.comment.created' || msg.type === 'community.reaction.updated') {
          if (state.activeCommunityId && state.activeSpaceId && !document.getElementById('portal-community-view').classList.contains('hidden')) {
            loadSpacePosts(state.activeCommunityId, state.activeSpaceId);
          }
        } else if (msg.type === 'community.xp.updated' && msg.userId === state.user.id) {
          document.getElementById('portal-comm-my-level').textContent = 'Lvl ' + msg.level + ' · ' + msg.xpTotal + ' XP';
          if (msg.leveledUp) showToast('Level Up! You reached Community Level ' + msg.level + '!');
        }
      } catch (e) {}
    };
    ws.onclose = function () { state.commWs = null; };
    state.commWs = ws;
  }

  async function loadLibrary() {
    try {
      var data = await api('/api/portal/library');
      state.user = data.user;
      if (data.workspace && data.workspace.name) {
        document.getElementById('portal-brand-name').textContent = data.workspace.name + ' Portal';
      }
      var badge = document.getElementById('portal-user-badge');
      badge.textContent = data.user.email;
      badge.classList.remove('hidden');
      document.getElementById('portal-logout-btn').classList.remove('hidden');
      document.getElementById('portal-auth-card').classList.add('hidden');
      document.getElementById('portal-course-view').classList.add('hidden');
      document.getElementById('portal-community-view')?.classList.add('hidden');
      document.getElementById('portal-nav-courses')?.classList.remove('hidden');
      document.getElementById('portal-nav-community')?.classList.remove('hidden');
      document.getElementById('portal-library-view').classList.remove('hidden');
      ensureCommunityWs();

      var enrolledBox = document.getElementById('portal-enrolled-grid');
      enrolledBox.innerHTML = (data.enrolled || []).length
        ? data.enrolled.map(function (item) {
            return (
              '<div class="card">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
              '<span class="pill pill-blue">' + esc(item.product.productType) + '</span>' +
              (item.certificate ? '<span class="pill pill-green">Certified</span>' : '') +
              '</div>' +
              '<h3 style="margin:10px 0 4px;">' + esc(item.product.title) + '</h3>' +
              '<p class="muted" style="font-size:.84rem;margin:0 0 8px;">' + esc(item.product.description || 'Structured learning track.') + '</p>' +
              '<div class="progress-bar" role="progressbar" aria-valuenow="' + item.progressPercent + '" aria-valuemin="0" aria-valuemax="100"><div class="progress-fill" style="width:' + item.progressPercent + '%;transition:width 320ms cubic-bezier(0.22,1,0.36,1);"></div></div>' +
              '<div class="muted" style="font-size:.76rem;margin-bottom:12px;font-variant-numeric:tabular-nums;">' + item.completedLessons + ' / ' + item.totalLessons + ' lessons (' + item.progressPercent + '%)</div>' +
              '<button type="button" class="btn btn-primary btn-sm" data-open-course="' + esc(item.product.id) + '" style="width:100%;">Open Course</button>' +
              '</div>'
            );
          }).join('')
        : '<div class="card muted">No active courses yet. Check available offers below.</div>';

      enrolledBox.querySelectorAll('[data-open-course]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          openCourse(btn.getAttribute('data-open-course'));
        });
      });

      var sellBox = document.getElementById('portal-cross-sell-grid');
      sellBox.innerHTML = (data.crossSellOffers || []).length
        ? data.crossSellOffers.map(function (o) {
            return (
              '<div class="card" style="border-style:dashed;">' +
              '<span class="pill pill-amber">' + (o.locked ? 'Locked Offer' : 'Published Offer') + '</span>' +
              '<h3 style="margin:10px 0 4px;">' + esc(o.title) + '</h3>' +
              '<p class="muted" style="font-size:.84rem;margin:0 0 10px;">' + esc(o.crossSellHeadline || o.description || 'Upgrade to unlock bundled courses.') + '</p>' +
              '<div style="font-weight:700;font-size:1.1rem;margin-bottom:8px;font-variant-numeric:tabular-nums;">$' + (o.priceCents / 100).toFixed(2) + ' ' + esc(o.currency) +
              (o.billingType === 'subscription' ? ' / ' + esc(o.billingInterval || 'mo') : o.billingType === 'payment_plan' ? ' (' + o.installmentCount + ' payments)' : '') +
              '</div>' +
              '<div class="muted" style="font-size:.76rem;margin-bottom:10px;">Includes ' + o.bundledCount + ' course(s)' + (o.couponCode ? ' · Coupon: ' + esc(o.couponCode) : '') + '</div>' +
              '<button type="button" class="btn btn-secondary btn-sm" style="width:100%;" disabled>Available via Checkout Link</button>' +
              '</div>'
            );
          }).join('')
        : '<div class="card muted">All published offers unlocked!</div>';
    } catch (err) {
      if (err.status === 401) showAuth();
      else showToast(err.message, true);
    }
  }

  async function openCourse(productId) {
    try {
      var data = await api('/api/portal/courses/' + encodeURIComponent(productId));
      state.activeProductId = productId;
      document.getElementById('portal-library-view').classList.add('hidden');
      document.getElementById('portal-course-view').classList.remove('hidden');
      document.getElementById('portal-course-title').textContent = data.product.title;
      document.getElementById('portal-course-progress-fill').style.width = data.progressPercent + '%';
      document.getElementById('portal-course-progress-label').textContent = data.progressPercent + '% complete';

      var certBox = document.getElementById('portal-cert-box');
      if (data.certificate) {
        certBox.classList.remove('hidden');
        certBox.innerHTML =
          '<div style="display:flex;align-items:center;gap:10px;padding:12px 14px;border:1px solid var(--success,#2D6A4F);background:var(--success-soft,#E6F1EC);color:var(--success-text,#1F4E3A);border-radius:10px;flex-wrap:wrap;">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="8.5 12.5 11 15 15.5 9.5"/></svg>' +
          '<strong style="margin-right:auto;">Course completed — certificate ready</strong>' +
          '<a class="btn btn-primary btn-sm" href="/api/portal/certificates/' + esc(data.certificate.id) + '/pdf" target="_blank">Download Certificate PDF</a> ' +
          '<a class="btn btn-secondary btn-sm" href="/certificates/verify/' + esc(data.certificate.verificationCode) + '" target="_blank">Verify</a>' +
          '</div>';
      } else {
        certBox.classList.add('hidden');
      }

      var list = document.getElementById('portal-outline-list');
      list.innerHTML = (data.modules || []).map(function (m) {
        return (
          '<div style="margin-bottom:12px;">' +
          '<div style="font-weight:700;font-size:.86rem;margin-bottom:6px;">' + esc(m.title) + '</div>' +
          (m.lessons || []).map(function (l) {
            return (
              '<div class="lesson-row' + (l.unlocked ? '' : ' locked') + (l.id === state.activeLessonId ? ' active' : '') + '" data-lesson-id="' + esc(l.id) + '" data-unlocked="' + (l.unlocked ? '1' : '0') + '">' +
              '<div><div style="font-size:.84rem;font-weight:600;">' + (l.completed ? '✓ ' : l.unlocked ? '' : '🔒 ') + esc(l.title) + '</div>' +
              '<div class="muted" style="font-size:.72rem;">' + esc(l.lessonType) + (l.lockReason ? ' · ' + esc(l.lockReason) : '') + '</div></div>' +
              '</div>'
            );
          }).join('') +
          '</div>'
        );
      }).join('');

      list.querySelectorAll('[data-lesson-id]').forEach(function (el) {
        el.addEventListener('click', function () {
          if (el.getAttribute('data-unlocked') !== '1') {
            showToast('This lesson is currently locked by drip or quiz rules.', true);
            return;
          }
          openLesson(el.getAttribute('data-lesson-id'));
        });
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function openLesson(lessonId) {
    try {
      state.activeLessonId = lessonId;
      var data = await api('/api/portal/lessons/' + encodeURIComponent(lessonId));
      var l = data.lesson;
      var stage = document.getElementById('portal-lesson-stage');

      var html = '<h2 style="margin:0 0 6px;">' + esc(l.title) + '</h2>' +
        '<div class="muted" style="margin-bottom:12px;">Type: ' + esc(l.lessonType) + '</div>';

      if (l.videoPlaybackId) {
        html += '<div id="portal-video-box" class="status-banner ok" style="margin-bottom:12px;display:block;">' +
          '<strong>Protected Stream Ready</strong> — <button type="button" class="btn btn-primary btn-sm" id="btn-fetch-signed-video">Request Short-Lived Signed URL</button>' +
          '<div id="signed-video-url-out" class="muted" style="font-size:.74rem;margin-top:6px;word-break:break-all;"></div></div>';
      }
      if (l.audioUrl) {
        html += '<audio controls style="width:100%;margin-bottom:12px;" src="' + esc(l.audioUrl) + '"></audio>';
      }
      if (l.contentText) {
        html += '<div style="white-space:pre-wrap;line-height:1.6;margin-bottom:14px;">' + esc(l.contentText) + '</div>';
      }
      if (l.attachmentFilename) {
        html += '<div class="field"><span class="pill pill-blue">PDF Download: ' + esc(l.attachmentFilename) + '</span></div>';
      }
      if (data.quiz) {
        html += '<form id="portal-quiz-form" class="card" style="margin-bottom:14px;background:var(--surface-muted);">' +
          '<h3 style="margin:0 0 8px;">Quiz: ' + esc(data.quiz.title) + ' (Pass: ' + data.quiz.passPercent + '%)</h3>' +
          (data.quiz.questions || []).map(function (q) {
            return '<div style="margin-bottom:10px;"><div style="font-weight:600;margin-bottom:4px;">' + esc(q.prompt) + '</div>' +
              (q.options || []).map(function (opt, idx) {
                return '<label style="display:block;font-size:.86rem;"><input type="radio" name="q_' + esc(q.id) + '" value="' + idx + '" required /> ' + esc(opt) + '</label>';
              }).join('') + '</div>';
          }).join('') +
          '<button type="submit" class="btn btn-primary btn-sm">Submit Quiz</button></form>';
      }
      if (l.lessonType === 'homework' || l.homeworkPrompt) {
        html += '<form id="portal-hw-form" style="margin-bottom:14px;">' +
          '<label><strong>Homework:</strong> ' + esc(l.homeworkPrompt || 'Submit your response below.') + '</label>' +
          '<textarea name="hw" rows="3" placeholder="Type your homework submission..." required></textarea>' +
          '<button type="submit" class="btn btn-secondary btn-sm" style="margin-top:6px;">Submit Homework</button></form>';
      }

      html += '<button type="button" id="btn-mark-complete" class="btn btn-primary" style="margin-bottom:18px;">Mark Lesson Complete</button>';

      html += '<div style="border-top:1px solid var(--border);padding-top:14px;">' +
        '<h3 style="margin:0 0 8px;font-size:1rem;">Lesson Q&amp;A Comments</h3>' +
        '<form id="portal-comment-form" class="row-inline" style="margin-bottom:10px;">' +
        '<input type="text" name="body" placeholder="Ask a question about this lesson..." style="flex:1;" required />' +
        '<button type="submit" class="btn btn-secondary btn-sm">Post</button></form>' +
        '<div id="portal-comments-list">' +
        (l.commentsJson || []).map(function (c) {
          return '<div class="comment-item"><strong>' + esc(c.authorName) + '</strong>: ' + esc(c.body) + '</div>';
        }).join('') +
        '</div></div>';

      stage.innerHTML = html;

      var vBtn = document.getElementById('btn-fetch-signed-video');
      if (vBtn) {
        vBtn.addEventListener('click', async function () {
          try {
            var s = await api('/api/portal/lessons/' + encodeURIComponent(lessonId) + '/playback');
            document.getElementById('signed-video-url-out').textContent =
              'Provider: ' + s.provider + ' · Expires: ' + s.expiresAtIso + ' · URL: ' + s.signedUrl;
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      document.getElementById('btn-mark-complete').addEventListener('click', async function () {
        try {
          var res = await api('/api/portal/lessons/' + encodeURIComponent(lessonId) + '/complete', { method: 'POST' });
          showToast(res.courseDone ? 'Course completed! PDF Certificate generated.' : 'Lesson marked complete.');
          await openCourse(state.activeProductId);
        } catch (err) {
          showToast(err.message, true);
        }
      });

      var qf = document.getElementById('portal-quiz-form');
      if (qf) {
        qf.addEventListener('submit', async function (e) {
          e.preventDefault();
          var answers = {};
          (data.quiz.questions || []).forEach(function (q) {
            var picked = qf.querySelector('input[name="q_' + q.id + '"]:checked');
            if (picked) answers[q.id] = Number(picked.value);
          });
          try {
            var res = await api('/api/portal/lessons/' + encodeURIComponent(lessonId) + '/quiz-submit', {
              method: 'POST',
              body: JSON.stringify({ answers: answers }),
            });
            showToast('Quiz score: ' + res.graded.scorePercent + '% (' + (res.graded.passed ? 'PASSED' : 'Try again') + ')', !res.graded.passed);
            await openCourse(state.activeProductId);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      var hf = document.getElementById('portal-hw-form');
      if (hf) {
        hf.addEventListener('submit', async function (e) {
          e.preventDefault();
          try {
            await api('/api/portal/lessons/' + encodeURIComponent(lessonId) + '/homework', {
              method: 'POST',
              body: JSON.stringify({ homeworkText: hf.hw.value.trim() }),
            });
            showToast('Homework submitted!');
            await openCourse(state.activeProductId);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      var cf = document.getElementById('portal-comment-form');
      cf.addEventListener('submit', async function (e) {
        e.preventDefault();
        try {
          await api('/api/portal/lessons/' + encodeURIComponent(lessonId) + '/comments', {
            method: 'POST',
            body: JSON.stringify({ body: cf.body.value.trim() }),
          });
          cf.reset();
          await openLesson(lessonId);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  document.getElementById('portal-magic-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.currentTarget;
    try {
      await api('/api/portal/auth/magic-link', {
        method: 'POST',
        body: JSON.stringify({ email: f.email.value.trim(), workspaceSlug: f.workspaceSlug.value.trim() || undefined }),
      });
      showToast('Magic sign-in link sent! Check email (dev sink in local mode).');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('portal-pw-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.currentTarget;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: f.email.value.trim(), password: f.password.value }),
      });
      await loadLibrary();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('portal-logout-btn').addEventListener('click', async function () {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(function () {});
    showAuth();
  });

  async function loadCommunity() {
    document.getElementById('portal-library-view').classList.add('hidden');
    document.getElementById('portal-course-view').classList.add('hidden');
    document.getElementById('portal-community-view').classList.remove('hidden');
    ensureCommunityWs();
    try {
      var data = await api('/api/portal/communities');
      var comms = data.communities || [];
      if (!comms.length) {
        document.getElementById('portal-posts-feed').innerHTML = '<div class="card muted">No community created yet. Ask an admin to create one in 12. Communities.</div>';
        return;
      }
      var c = comms[0];
      state.activeCommunityId = c.id;
      document.getElementById('portal-comm-name').textContent = c.name;
      if (c.description) document.getElementById('portal-comm-sub').textContent = c.description;
      if (c.member) document.getElementById('portal-comm-my-level').textContent = 'Lvl ' + c.member.level + ' · ' + c.member.xpTotal + ' XP';

      var spList = document.getElementById('portal-spaces-list');
      spList.innerHTML = (c.spaces || []).map(function (s) {
        return '<div class="lesson-row' + (s.locked ? ' locked' : '') + (s.id === state.activeSpaceId ? ' active' : '') + '" data-space-id="' + esc(s.id) + '" data-locked="' + (s.locked ? '1' : '0') + '">' +
          '<span>' + esc(s.icon) + ' ' + esc(s.name) + (s.locked ? ' 🔒' : '') + '</span></div>';
      }).join('');
      spList.querySelectorAll('[data-space-id]').forEach(function (el) {
        el.addEventListener('click', function () {
          if (el.getAttribute('data-locked') === '1') { showToast('This space requires an Offer upgrade.', true); return; }
          state.activeSpaceId = el.getAttribute('data-space-id');
          loadSpacePosts(c.id, state.activeSpaceId);
        });
      });

      var firstUnlocked = (c.spaces || []).find(function (s) { return !s.locked; });
      if (!state.activeSpaceId && firstUnlocked) state.activeSpaceId = firstUnlocked.id;
      if (state.activeSpaceId) await loadSpacePosts(c.id, state.activeSpaceId);

      await loadLeaderboard(c.id, document.getElementById('portal-lb-period').value || 'all');
      await loadEvents(c.id);
      await loadDirectory(c.id);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function loadSpacePosts(communityId, spaceId) {
    try {
      var q = document.getElementById('portal-post-search')?.value?.trim() || '';
      var data = await api('/api/portal/communities/' + encodeURIComponent(communityId) + '/spaces/' + encodeURIComponent(spaceId) + '/posts' + (q ? '?q=' + encodeURIComponent(q) : ''));
      document.getElementById('portal-active-space-title').textContent = (data.space.icon || '') + ' ' + data.space.name;
      var feed = document.getElementById('portal-posts-feed');
      feed.innerHTML = (data.posts || []).length
        ? data.posts.map(function (p) {
            var pollHtml = p.pollJson
              ? '<div style="margin:8px 0;padding:8px;background:var(--surface-muted);border-radius:8px;"><strong>' + esc(p.pollJson.question) + '</strong>' +
                (p.pollJson.options || []).map(function (o) {
                  return '<div style="margin-top:4px;"><button type="button" class="btn btn-secondary btn-sm" data-vote-post="' + esc(p.id) + '" data-vote-opt="' + esc(o.id) + '">' + esc(o.label) + ' (' + (o.voterIds || []).length + ')</button></div>';
                }).join('') + '</div>'
              : '';
            var renderComments = function (nodes, depth) {
              return (nodes || []).map(function (c) {
                return '<div class="comment-item" style="margin-left:' + (depth * 14) + 'px;"><strong>' + esc(c.authorName) + '</strong>: ' + esc(c.bodyText) + renderComments(c.replies, depth + 1) + '</div>';
              }).join('');
            };
            return '<div class="card" style="padding:16px;margin-bottom:12px;">' +
              '<div class="row-inline" style="justify-content:space-between;">' +
              '<strong>' + (p.isPinned ? '📌 ' : '') + esc(p.title || p.authorName) + '</strong>' +
              '<span class="muted" style="font-size:.74rem;">' + esc(p.authorName) + '</span></div>' +
              '<p style="margin:8px 0;white-space:pre-wrap;">' + esc(p.bodyText) + '</p>' + pollHtml +
              '<div class="row-inline" style="gap:6px;margin:8px 0;">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-react-post="' + esc(p.id) + '" data-emoji="👍">👍 ' + (p.likesCount || 0) + '</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-report-post="' + esc(p.id) + '">Report</button>' +
              '</div>' +
              '<div>' + renderComments(p.comments, 0) + '</div>' +
              '<form class="row-inline" data-comment-post="' + esc(p.id) + '" style="margin-top:8px;">' +
              '<input type="text" name="bodyText" placeholder="Write a comment..." style="flex:1;padding:6px 10px;font-size:.82rem;" required />' +
              '<button type="submit" class="btn btn-secondary btn-sm">Reply</button></form></div>';
          }).join('')
        : '<div class="card muted">No posts in this space yet. Start the discussion!</div>';

      feed.querySelectorAll('[data-react-post]').forEach(function (b) {
        b.addEventListener('click', async function () {
          await api('/api/portal/reactions', { method: 'POST', body: JSON.stringify({ targetType: 'post', targetId: b.getAttribute('data-react-post'), emoji: b.getAttribute('data-emoji') }) });
          await loadSpacePosts(communityId, spaceId);
        });
      });
      feed.querySelectorAll('[data-vote-post]').forEach(function (b) {
        b.addEventListener('click', async function () {
          await api('/api/portal/posts/' + b.getAttribute('data-vote-post') + '/vote', { method: 'POST', body: JSON.stringify({ optionId: b.getAttribute('data-vote-opt') }) });
          await loadSpacePosts(communityId, spaceId);
        });
      });
      feed.querySelectorAll('[data-report-post]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var reason = window.prompt('Reason for reporting this post?', 'Spam / inappropriate');
          if (!reason) return;
          await api('/api/portal/communities/' + communityId + '/reports', { method: 'POST', body: JSON.stringify({ targetType: 'post', targetId: b.getAttribute('data-report-post'), reason: reason }) });
          showToast('Report submitted to moderation queue.');
        });
      });
      feed.querySelectorAll('[data-comment-post]').forEach(function (form) {
        form.addEventListener('submit', async function (e) {
          e.preventDefault();
          await api('/api/portal/posts/' + form.getAttribute('data-comment-post') + '/comments', { method: 'POST', body: JSON.stringify({ bodyText: form.bodyText.value.trim() }) });
          form.reset();
          await loadSpacePosts(communityId, spaceId);
        });
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function loadLeaderboard(communityId, period) {
    var data = await api('/api/portal/communities/' + encodeURIComponent(communityId) + '/leaderboard?period=' + encodeURIComponent(period));
    document.getElementById('portal-leaderboard-list').innerHTML = (data.leaderboard || []).map(function (row, i) {
      return '<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">' +
        '<span>#' + (i + 1) + ' ' + esc(row.displayName) + ' (L' + row.level + ')</span><strong>' + row.xp + ' XP</strong></div>';
    }).join('') || 'No XP yet.';
  }

  async function loadEvents(communityId) {
    var data = await api('/api/portal/communities/' + encodeURIComponent(communityId) + '/events');
    document.getElementById('portal-events-list').innerHTML = (data.events || []).map(function (ev) {
      return '<div style="padding:6px 0;border-bottom:1px solid var(--border);"><strong>' + esc(ev.title) + '</strong>' +
        '<div class="muted">' + esc(new Date(ev.startsAt).toLocaleString()) + ' (' + esc(ev.timezone) + ') · ' + ev.goingCount + ' going</div>' +
        '<a href="/api/portal/events/' + esc(ev.id) + '/ics" style="font-size:.74rem;">Download .ics</a></div>';
    }).join('') || '<span class="muted">No upcoming events.</span>';
  }

  async function loadDirectory(communityId) {
    var data = await api('/api/portal/communities/' + encodeURIComponent(communityId) + '/members');
    document.getElementById('portal-directory-list').innerHTML = (data.members || []).map(function (m) {
      return '<div style="padding:8px;border:1px solid var(--border);border-radius:8px;font-size:.78rem;"><strong>' + esc(m.displayName || 'Member') + '</strong><div>Lvl ' + m.level + ' · ' + m.xpTotal + ' XP</div></div>';
    }).join('');
  }

  document.getElementById('portal-nav-courses')?.addEventListener('click', loadLibrary);
  document.getElementById('portal-nav-community')?.addEventListener('click', loadCommunity);
  document.getElementById('portal-lb-period')?.addEventListener('change', function (e) {
    if (state.activeCommunityId) loadLeaderboard(state.activeCommunityId, e.target.value);
  });
  document.getElementById('portal-post-search')?.addEventListener('input', function () {
    if (state.activeCommunityId && state.activeSpaceId) loadSpacePosts(state.activeCommunityId, state.activeSpaceId);
  });
  document.getElementById('portal-comm-digest')?.addEventListener('change', async function (e) {
    if (!state.activeCommunityId) return;
    await api('/api/portal/communities/' + state.activeCommunityId + '/notification-prefs', { method: 'PUT', body: JSON.stringify({ emailDigest: e.target.value }) });
    showToast('Digest preference saved.');
  });
  document.getElementById('portal-post-form')?.addEventListener('submit', async function (e) {
    e.preventDefault();
    if (!state.activeCommunityId || !state.activeSpaceId) return;
    var f = e.currentTarget;
    try {
      var opts = f.pollOptions.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      await api('/api/portal/communities/' + state.activeCommunityId + '/spaces/' + state.activeSpaceId + '/posts', {
        method: 'POST',
        body: JSON.stringify({
          title: f.title.value.trim(),
          bodyText: f.bodyText.value.trim(),
          pollQuestion: f.pollQuestion.value.trim() || undefined,
          pollOptions: opts.length >= 2 ? opts : undefined,
        }),
      });
      f.reset();
      showToast('Post published!');
      await loadSpacePosts(state.activeCommunityId, state.activeSpaceId);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('portal-back-btn').addEventListener('click', function () {
    state.activeLessonId = null;
    loadLibrary();
  });

  loadLibrary();
})();
