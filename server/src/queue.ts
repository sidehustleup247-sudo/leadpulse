import { Queue, Worker, type Job as BullJob } from 'bullmq';
import { eq } from 'drizzle-orm';
import { getRedis } from './redis.js';
import { withTenantDb } from './db/index.js';
import { jobs } from './db/schema.js';
import { executeProspectingJob } from './crm/finder-service.js';
import { executeCampaignDispatch } from './email/dispatch.js';

export const DEFAULT_QUEUE_NAME = 'leadpulse-jobs';

export interface LeadPulseJobPayload {
  dbJobId: string;
  workspaceId: string;
  actorUserId: string;
  jobType: string;
  data: Record<string, unknown>;
}

let queueInstance: Queue<LeadPulseJobPayload> | null = null;

export function getJobQueue(): Queue<LeadPulseJobPayload> {
  if (queueInstance) return queueInstance;
  queueInstance = new Queue<LeadPulseJobPayload>(DEFAULT_QUEUE_NAME, {
    connection: getRedis(),
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 86_400, count: 500 },
      removeOnFail: { age: 7 * 86_400, count: 1000 },
    },
  });
  return queueInstance;
}

export async function enqueueWorkspaceJob(params: {
  workspaceId: string;
  actorUserId: string;
  jobType: string;
  idempotencyKey?: string;
  payload: Record<string, unknown>;
  delayMs?: number;
}) {
  const dbRow = await withTenantDb(
    { userId: params.actorUserId, workspaceId: params.workspaceId },
    async (tx) => {
      const inserted = await tx
        .insert(jobs)
        .values({
          workspaceId: params.workspaceId,
          queueName: DEFAULT_QUEUE_NAME,
          jobType: params.jobType,
          idempotencyKey: params.idempotencyKey ?? null,
          payloadJson: params.payload,
          status: 'queued',
        })
        .onConflictDoNothing()
        .returning();
      return inserted[0] ?? null;
    }
  );

  if (!dbRow) {
    return { deduplicated: true, job: null };
  }

  await getJobQueue().add(
    params.jobType,
    {
      dbJobId: dbRow.id,
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      jobType: params.jobType,
      data: params.payload,
    },
    { jobId: dbRow.id, ...(params.delayMs && params.delayMs > 0 ? { delay: Math.round(params.delayMs) } : {}) }
  );

  return { deduplicated: false, job: dbRow };
}

export function startJobWorker(): Worker<LeadPulseJobPayload> {
  const worker = new Worker<LeadPulseJobPayload>(
    DEFAULT_QUEUE_NAME,
    async (bullJob: BullJob<LeadPulseJobPayload>) => {
      const { dbJobId, workspaceId, actorUserId, jobType, data } = bullJob.data;
      await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
        await tx
          .update(jobs)
          .set({
            status: 'running',
            attempts: bullJob.attemptsMade + 1,
            updatedAt: new Date(),
          })
          .where(eq(jobs.id, dbJobId));
      });

      // Step 1 supported job handlers (Step 2+ registers email, SMS, workflow, and finder handlers here)
      if (jobType === 'system.ping') {
        console.log(`[worker] system.ping ok for workspace=${workspaceId}`, data);
      } else if (jobType === 'prospecting.search' && typeof data.prospectingJobId === 'string') {
        await executeProspectingJob({
          jobId: data.prospectingJobId,
          workspaceId,
          actorUserId,
        });
      } else if (jobType === 'email.campaign.send' && typeof data.campaignId === 'string') {
        await executeCampaignDispatch({
          campaignId: data.campaignId,
          workspaceId,
          actorUserId,
        });
      } else if (jobType === 'workflow.resume' && typeof data.enrollmentId === 'string') {
        const { runEnrollmentFromNode } = await import('./workflows/runner.js');
        await runEnrollmentFromNode({
          enrollmentId: data.enrollmentId,
          workspaceId,
          actorUserId,
        });
      } else if (jobType === 'call.transcribe' && typeof data.callId === 'string') {
        const { executeCallTranscriptionJob } = await import('./calls/service.js');
        await executeCallTranscriptionJob({
          callId: data.callId,
          workspaceId,
          actorUserId,
          transcriptTextOverride: typeof data.transcriptText === 'string' ? data.transcriptText : undefined,
        });
      } else if (jobType === 'social.post.publish' && typeof data.postId === 'string') {
        const { executeSocialPostPublish } = await import('./social-planner/planner-service.js');
        await executeSocialPostPublish({
          postId: data.postId,
          workspaceId,
          actorUserId,
        });
      } else {
        throw new Error(`Unsupported jobType: ${jobType}`);
      }

      await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
        await tx
          .update(jobs)
          .set({
            status: 'completed',
            completedAt: new Date(),
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(jobs.id, dbJobId));
      });
    },
    {
      connection: getRedis(),
      concurrency: 5,
    }
  );

  worker.on('failed', async (bullJob, err) => {
    if (!bullJob) return;
    const { dbJobId, workspaceId, actorUserId } = bullJob.data;
    const exhausted = bullJob.attemptsMade >= (bullJob.opts.attempts ?? 5);
    await withTenantDb({ userId: actorUserId, workspaceId }, async (tx) => {
      await tx
        .update(jobs)
        .set({
          status: exhausted ? 'dead_letter' : 'failed',
          attempts: bullJob.attemptsMade,
          lastError: err.message,
          updatedAt: new Date(),
        })
        .where(eq(jobs.id, dbJobId));
    }).catch((updateErr) => console.error('[worker] failed to update job row:', updateErr));
  });

  return worker;
}

export async function closeQueue(): Promise<void> {
  if (queueInstance) {
    await queueInstance.close().catch(() => undefined);
    queueInstance = null;
  }
}
