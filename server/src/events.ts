import { EventEmitter } from 'node:events';
import { withTenantDb } from './db/index.js';
import { auditLogs } from './db/schema.js';

export type DomainEventType =
  | 'contact.created'
  | 'contact.updated'
  | 'contact.merged'
  | 'contact.deleted'
  | 'company.created'
  | 'opportunity.created'
  | 'opportunity.stage_changed'
  | 'opportunity.won'
  | 'opportunity.lost'
  | 'task.created'
  | 'task.completed'
  | 'prospect.promoted'
  | 'import.completed'
  | 'score.recalculated'
  | 'form.published'
  | 'form.submitted'
  | 'funnel.published'
  | 'payment.succeeded'
  | 'payment.refunded'
  | 'subscription.cancelled'
  | 'ab.winner_promoted'
  | 'site.created'
  | 'page.published'
  | 'page.rolled_back'
  | 'blog.published'
  | 'domain.added'
  | 'domain.verified'
  | 'message.received'
  | 'message.sent'
  | 'conversation.updated'
  | 'email.domain_verified'
  | 'email.campaign_dispatched'
  | 'email.unsubscribed'
  | 'email.bounced'
  | 'sms.sent'
  | 'sms.received'
  | 'sms.dnd_updated'
  | 'whatsapp.received'
  | 'social.comment_matched'
  | 'ai.replied'
  | 'ai.escalated'
  | 'ai.paused'
  | 'ai.resumed'
  | 'ad_lead.received'
  | 'intent_signal.high'
  | 'social_post.published'
  | 'social_post.failed'
  | 'affiliate.signup'
  | 'affiliate.commission_created'
  | 'affiliate.commission_clawed_back'
  | 'affiliate.payout_paid'
  | 'cart.abandoned'
  | 'order.fulfilled'
  | 'order.cancelled'
  | 'dialer.disposition'
  | 'mailbox.circuit_breaker_tripped'
  | 'mailbox.reply_paused'
  | 'enrichment.completed'
  | 'webinar.registered'
  | 'webinar.attended'
  | 'webinar.missed'
  | 'ticket.created'
  | 'ticket.resolved'
  | 'ticket.sla_breached'
  | 'kb.article_published'
  | 'wallet.debited'
  | 'booking.created'
  | 'booking.rescheduled'
  | 'booking.cancelled'
  | 'booking.no_show'
  | 'tag.added'
  | 'tag.removed'
  | 'workflow.published'
  | 'workflow.enrolled'
  | 'workflow.goal_exited'
  | 'workflow.failed'
  | 'call.missed'
  | 'call.ended'
  | 'call.recorded'
  | 'call.transcribed'
  | 'review.received'
  | 'review.negative_alert'
  | 'review.replied'
  | 'review.request_sent'
  | 'document.sent'
  | 'document.viewed'
  | 'document.signed'
  | 'document.declined'
  | 'document.voided'
  | 'invoice.created'
  | 'invoice.paid'
  | 'invoice.overdue'
  | 'offer.granted'
  | 'offer.revoked'
  | 'course.completed'
  | 'community.post_created'
  | 'community.comment_created'
  | 'community.xp_leveled_up'
  | 'community.report_created';

export interface DomainEvent<T extends Record<string, unknown> = Record<string, unknown>> {
  type: DomainEventType;
  workspaceId: string;
  actorUserId: string;
  entityType: string;
  entityId?: string;
  payload: T;
  ipAddress?: string | null;
  occurredAt: string;
}

class DomainEventDispatcher {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  on(type: DomainEventType | '*', handler: (event: DomainEvent) => void | Promise<void>) {
    this.emitter.on(type, (evt: DomainEvent) => {
      Promise.resolve(handler(evt)).catch((err) => {
        console.error(`[domainEvents] listener failed for ${evt.type}:`, err);
      });
    });
  }

  async emit(input: Omit<DomainEvent, 'occurredAt'>): Promise<DomainEvent> {
    const event: DomainEvent = {
      ...input,
      occurredAt: new Date().toISOString(),
    };

    // Persist every domain event to workspace audit_logs under RLS for replay & observability
    try {
      await withTenantDb(
        { userId: event.actorUserId, workspaceId: event.workspaceId },
        async (tx) => {
          await tx.insert(auditLogs).values({
            workspaceId: event.workspaceId,
            actorUserId: event.actorUserId,
            action: event.type,
            entityType: event.entityType,
            entityId: event.entityId ?? null,
            metadataJson: event.payload,
            ipAddress: event.ipAddress ?? null,
          });
        }
      );
    } catch (err) {
      console.error(`[domainEvents] audit persist failed for ${event.type}:`, err);
    }

    // Dispatch to any future automation / workflow subscribers
    this.emitter.emit(event.type, event);
    this.emitter.emit('*', event);
    return event;
  }
}

export const domainEvents = new DomainEventDispatcher();
