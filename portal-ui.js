(function () {
  var state = { user: null, activeProductId: null, activeLessonId: null };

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
    document.getElementById('portal-user-badge').classList.add('hidden');
    document.getElementById('portal-logout-btn').classList.add('hidden');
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
      document.getElementById('portal-library-view').classList.remove('hidden');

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
              '<div class="progress-bar"><div class="progress-fill" style="width:' + item.progressPercent + '%;"></div></div>' +
              '<div class="muted" style="font-size:.76rem;margin-bottom:12px;">' + item.completedLessons + ' / ' + item.totalLessons + ' lessons (' + item.progressPercent + '%)</div>' +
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
              '<div style="font-weight:700;font-size:1.1rem;margin-bottom:8px;">$' + (o.priceCents / 100).toFixed(2) + ' ' + esc(o.currency) +
              (o.billingType === 'subscription' ? ' / ' + esc(o.billingInterval || 'mo') : o.billingType === 'payment_plan' ? ' (' + o.installmentCount + ' payments)' : '') +
              '</div>' +
              '<div class="muted" style="font-size:.76rem;">Includes ' + o.bundledCount + ' course(s)' + (o.couponCode ? ' · Coupon: ' + esc(o.couponCode) : '') + '</div>' +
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
          '<a class="btn btn-primary btn-sm" href="/api/portal/certificates/' + esc(data.certificate.id) + '/pdf" target="_blank">Download Certificate PDF</a> ' +
          '<a class="btn btn-secondary btn-sm" href="/certificates/verify/' + esc(data.certificate.verificationCode) + '" target="_blank">Verify</a>';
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

  document.getElementById('portal-back-btn').addEventListener('click', function () {
    state.activeLessonId = null;
    loadLibrary();
  });

  loadLibrary();
})();
