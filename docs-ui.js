let docCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const docState = {
  documensoConfigured: false,
  templates: [],
  documents: [],
  invoices: [],
  fields: [],
  refreshSeq: 0,
};

async function dApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function renderDocsView() {
  const esc = docCtx.escapeHtml;
  const authNote = document.getElementById('docs-auth-notice');
  const body = document.getElementById('docs-workspace-content');
  if (!authNote || !body) return;

  if (!docCtx.store?.session) {
    authNote.classList.remove('hidden');
    body.classList.add('hidden');
    return;
  }
  authNote.classList.add('hidden');
  body.classList.remove('hidden');

  const statusBadge = document.getElementById('documenso-status-pill');
  if (statusBadge) {
    statusBadge.textContent = docState.documensoConfigured
      ? 'Self-Hosted Documenso Connected'
      : 'Documenso: Set DOCUMENSO_API_URL & DOCUMENSO_API_KEY';
    statusBadge.className = docState.documensoConfigured ? 'pill pill-green' : 'pill pill-amber';
  }

  // Documents list
  const tbody = document.getElementById('docs-list-tbody');
  if (tbody) {
    tbody.innerHTML = docState.documents.length
      ? docState.documents
          .map((d) => {
            const pill =
              d.status === 'completed'
                ? 'pill-green'
                : d.status === 'declined' || d.status === 'voided'
                ? 'pill-amber'
                : 'pill-blue';
            const total = Number(d.pricingJson?.totalCents || 0);
            return `
              <tr>
                <td>
                  <strong>${esc(d.title)}</strong>
                  <div class="muted" style="font-size:0.72rem;">${esc(d.mode)} · ${esc(d.signingOrder)} · SHA-256: <code>${esc((d.originalPdfSha256 || '').slice(0, 12))}…</code></div>
                  ${d.isWormLocked ? '<span class="pill pill-green" style="font-size:0.68rem;">WORM Sealed</span>' : ''}
                </td>
                <td><span class="pill ${pill}">${esc(d.status)}</span><div class="muted" style="font-size:0.72rem;">${(d.signers || []).length} signer(s)</div></td>
                <td>$${(total / 100).toFixed(2)}</td>
                <td>
                  <div class="row-inline" style="gap:4px;flex-wrap:wrap;">
                    ${d.status === 'draft' ? `<button type="button" class="btn btn-primary btn-sm" data-send-doc="${esc(d.id)}">Send via Documenso</button>` : ''}
                    ${['sent', 'viewed', 'partially_signed'].includes(d.status) ? `<button type="button" class="btn btn-secondary btn-sm" data-remind-doc="${esc(d.id)}">Remind</button>` : ''}
                    ${d.status === 'completed' ? `<a class="btn btn-secondary btn-sm" href="/api/docs/${esc(d.id)}/certificate" target="_blank">Cert PDF</a>` : ''}
                    <button type="button" class="btn btn-secondary btn-sm" data-inv-doc="${esc(d.id)}">→ Invoice</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-ver-doc="${esc(d.id)}">Verify</button>
                    ${d.status !== 'voided' && d.status !== 'completed' ? `<button type="button" class="btn btn-secondary btn-sm" data-void-doc="${esc(d.id)}">Void</button>` : ''}
                  </div>
                </td>
              </tr>`;
          })
          .join('')
      : `<tr><td colspan="4" class="muted">No proposals or contracts yet.</td></tr>`;

    tbody.querySelectorAll('[data-send-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await dApi(`/api/docs/${btn.getAttribute('data-send-doc')}/send`, { method: 'POST' });
          docCtx.showToast('Sent envelope via self-hosted Documenso!');
          await refreshDocsView();
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });

    tbody.querySelectorAll('[data-remind-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await dApi(`/api/docs/${btn.getAttribute('data-remind-doc')}/remind`, { method: 'POST' });
          docCtx.showToast(`Sent reminder to ${res.remindedCount || 0} signer(s).`);
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });

    tbody.querySelectorAll('[data-inv-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await dApi(`/api/docs/${btn.getAttribute('data-inv-doc')}/convert-to-invoice`, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          docCtx.showToast(`Created invoice ${res.invoice?.invoiceNumber}!`);
          await refreshDocsView();
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });

    tbody.querySelectorAll('[data-ver-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await dApi(`/api/docs/${btn.getAttribute('data-ver-doc')}/verify-integrity`);
          docCtx.showToast(`SHA-256 Verified (${res.eventCount} immutable events, WORM: ${res.isWormLocked})`);
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });

    tbody.querySelectorAll('[data-void-doc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await dApi(`/api/docs/${btn.getAttribute('data-void-doc')}/void`, { method: 'POST', body: '{}' });
          docCtx.showToast('Document voided.');
          await refreshDocsView();
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }

  // Invoices list
  const invBody = document.getElementById('docs-invoices-tbody');
  if (invBody) {
    invBody.innerHTML = docState.invoices.length
      ? docState.invoices
          .map(
            (inv) => `
            <tr>
              <td><strong>${esc(inv.invoiceNumber)}</strong><div class="muted" style="font-size:0.72rem;">Due: ${esc(inv.dueDate || '—')}${inv.isRecurring ? ` · Recurring (${esc(inv.billingInterval)})` : ''}</div></td>
              <td><span class="pill ${inv.status === 'paid' ? 'pill-green' : 'pill-amber'}">${esc(inv.status)}</span></td>
              <td>$${(inv.amountPaidCents / 100).toFixed(2)} / $${(inv.totalCents / 100).toFixed(2)}</td>
              <td>
                <div class="row-inline" style="gap:4px;">
                  ${inv.status !== 'paid' ? `<button type="button" class="btn btn-primary btn-sm" data-pay-inv="${esc(inv.id)}" data-due="${inv.totalCents - inv.amountPaidCents}">Mark Paid</button><button type="button" class="btn btn-secondary btn-sm" data-remind-inv="${esc(inv.id)}">Remind</button>` : ''}
                  ${inv.receiptPdfSha256 ? `<a class="btn btn-secondary btn-sm" href="/api/invoices/${esc(inv.id)}/receipt" target="_blank">Receipt PDF</a>` : ''}
                </div>
              </td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="muted">No invoices yet. Convert any signed proposal to an invoice.</td></tr>`;

    invBody.querySelectorAll('[data-remind-inv]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await dApi(`/api/invoices/${btn.getAttribute('data-remind-inv')}/remind`, { method: 'POST' });
          docCtx.showToast('Invoice reminder recorded.');
          await refreshDocsView();
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });

    invBody.querySelectorAll('[data-pay-inv]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const due = Math.max(100, Number(btn.getAttribute('data-due') || 100));
          await dApi(`/api/invoices/${btn.getAttribute('data-pay-inv')}/record-payment`, {
            method: 'POST',
            body: JSON.stringify({ amountCents: due, paymentType: 'full', method: 'stripe' }),
          });
          docCtx.showToast('Payment recorded & PDF receipt generated!');
          await refreshDocsView();
        } catch (err) {
          docCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }
}

export async function refreshDocsView() {
  if (!docCtx.store?.session) {
    docState.documents = [];
    docState.invoices = [];
    renderDocsView();
    return;
  }
  const seq = ++docState.refreshSeq;
  try {
    const data = await dApi('/api/docs/overview');
    if (seq !== docState.refreshSeq) return;
    docState.documensoConfigured = Boolean(data.documensoConfigured);
    docState.templates = data.templates || [];
    docState.documents = data.documents || [];
    docState.invoices = data.invoices || [];
    renderDocsView();
  } catch (err) {
    if (seq === docState.refreshSeq) docCtx.showToast(err, { type: 'error' });
  }
}

export function initDocsModule(ctx) {
  docCtx = ctx;

  document.getElementById('docs-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const signers = [
      {
        roleName: 'Client',
        fullName: f.signer1Name.value.trim(),
        email: f.signer1Email.value.trim(),
        signingOrder: 1,
        requireOtpChannel: f.requireOtp.value,
      },
    ];
    if (f.signer2Email.value.trim()) {
      signers.push({
        roleName: 'Company Rep',
        fullName: f.signer2Name.value.trim() || 'Company Rep',
        email: f.signer2Email.value.trim(),
        signingOrder: 2,
        requireOtpChannel: 'none',
      });
    }

    const items = [
      {
        description: f.itemDesc.value.trim() || 'Service Retainer',
        quantity: 1,
        unitPriceCents: Math.round(Number(f.itemPrice.value || 0) * 100),
        taxRatePercent: Number(f.taxPct.value || 0),
      },
    ];

    let uploadedPdfBase64;
    const pdfInput = f.pdfFile;
    if (f.mode.value === 'pdf_upload' && pdfInput?.files?.[0]) {
      const buf = await pdfInput.files[0].arrayBuffer();
      let bin = '';
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      uploadedPdfBase64 = btoa(bin);
    }

    const submitBtn = f.querySelector('button[type="submit"]');
    const fb = window.__lpFeedback;
    const run = async () => {
      try {
        const res = await dApi('/api/docs', {
          method: 'POST',
          body: JSON.stringify({
            title: f.title.value.trim(),
            mode: f.mode.value,
            uploadedPdfBase64,
            signingOrder: f.signingOrder.value,
            sections: [{ heading: 'Scope & Terms', body: f.scopeBody.value.trim() }],
            items,
            discountCents: Math.round(Number(f.discountDollars.value || 0) * 100),
            signers,
            fields: [
              { signerIndex: 0, fieldType: 'signature', label: 'Client Signature', pageNumber: 1, x: 48, y: 520 },
            ],
          }),
        });
        const linkBox = document.getElementById('docs-created-links');
        if (linkBox) {
          const esc = docCtx.escapeHtml;
          linkBox.innerHTML =
            `<div style="width:100%;">` +
            `<div><strong>Created! SHA-256:</strong> <code>${esc(res.originalPdfSha256.slice(0, 18))}…</code></div>` +
            (res.signingLinks || [])
              .map((l) => `<div>${esc(l.roleName)} (#${l.signingOrder}): <a href="${esc(l.signingUrl)}" target="_blank">${esc(l.signingUrl)}</a></div>`)
              .join('') +
            `</div>`;
          linkBox.classList.remove('hidden');
        }
        f.reset();
        docCtx.showToast('Proposal created with SHA-256 hash & single-use signing link!', { type: 'success' });
        await refreshDocsView();
      } catch (err) {
        docCtx.showToast(err, { type: 'error', context: 'creating proposal', retry: run });
      }
    };
    await (fb ? fb.withButtonLoading(submitBtn, 'Creating...', run) : run());
  });

  document.getElementById('btn-docs-refresh')?.addEventListener('click', () => {
    void refreshDocsView();
  });

  renderDocsView();
}
