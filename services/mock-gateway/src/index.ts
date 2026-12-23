import express, { Request, Response } from 'express';
import cors from 'cors';
import http from 'http';
import { SmsRecord, SmsSendRequest } from '@school-bus/shared';

export class MockSmsGateway {
  private records: SmsRecord[] = [];
  private seenIdempotencyKeys = new Set<string>();
  private app: express.Application;
  private server: http.Server | null = null;
  private port: number;

  constructor(port = 4001) {
    this.port = port;
    this.app = express();
    this.configureMiddleware();
    this.configureRoutes();
  }

  private configureMiddleware(): void {
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
  }

  private configureRoutes(): void {
    // Health check
    this.app.get('/health', (_req: Request, res: Response) => {
      res.status(200).json({
        status: 'ok',
        port: this.port,
        totalRecords: this.records.length,
      });
    });

    // Send SMS (supports both /sms/send and /api/sms/send)
    const handleSendSms = (req: Request, res: Response) => {
      try {
        const data = req.body as SmsSendRequest;
        const headerKey = req.headers['x-idempotency-key'] as string | undefined;
        if (headerKey && !data.idempotencyKey) {
          data.idempotencyKey = headerKey;
        }

        const result = this.handleSend(data);
        const statusCode = result.status === 'REJECTED_DUPLICATE' ? 409 : 200;
        res.status(statusCode).json(result);
      } catch (err: unknown) {
        res.status(400).json({ success: false, error: (err as Error).message });
      }
    };
    this.app.post('/sms/send', handleSendSms);
    this.app.post('/api/sms/send', handleSendSms);

    // Get SMS records (support both /sms/records and /api/sms/records)
    const handleGetRecords = (req: Request, res: Response) => {
      const runId = req.query.runId as string | undefined;
      const records = runId ? this.getRecordsForRun(runId) : this.getRecords();
      res.status(200).json({ records, count: records.length });
    };
    this.app.get('/sms/records', handleGetRecords);
    this.app.get('/api/sms/records', handleGetRecords);

    // Reset records (support both /sms/reset and /api/sms/reset)
    const handleResetRecords = (req: Request, res: Response) => {
      const runId = req.body?.runId as string | undefined;
      this.reset(runId);
      res.status(200).json({ success: true, message: 'SMS gateway records reset' });
    };
    this.app.post('/sms/reset', handleResetRecords);
    this.app.post('/api/sms/reset', handleResetRecords);

    // Stats summary
    this.app.get('/sms/stats', (req: Request, res: Response) => {
      const runId = req.query.runId as string | undefined;
      const records = runId ? this.getRecordsForRun(runId) : this.getRecords();

      const delivered = records.filter((r) => r.status === 'DELIVERED').length;
      const rejected = records.filter((r) => r.status === 'REJECTED_DUPLICATE').length;

      const perStudent: Record<string, number> = {};
      const perPod: Record<string, number> = {};

      for (const r of records) {
        if (r.status === 'DELIVERED') {
          perStudent[r.studentId] = (perStudent[r.studentId] || 0) + 1;
          perPod[r.podId] = (perPod[r.podId] || 0) + 1;
        }
      }

      res.status(200).json({
        total: records.length,
        delivered,
        rejected,
        uniqueStudents: Object.keys(perStudent).length,
        perStudent,
        perPod,
      });
    });
  }

  public getRecords(): SmsRecord[] {
    return [...this.records];
  }

  public getRecordsForRun(runId: string): SmsRecord[] {
    return this.records.filter((r) => r.runId === runId);
  }

  public reset(runId?: string): void {
    if (runId) {
      this.records = this.records.filter((r) => r.runId !== runId);
      this.seenIdempotencyKeys.clear();
      for (const r of this.records) {
        if (r.idempotencyKey && r.status === 'DELIVERED') {
          this.seenIdempotencyKeys.add(r.idempotencyKey);
        }
      }
    } else {
      this.records = [];
      this.seenIdempotencyKeys.clear();
    }
  }

  public handleSend(req: SmsSendRequest): {
    success: boolean;
    status: 'DELIVERED' | 'REJECTED_DUPLICATE';
    error?: string;
    record: SmsRecord;
  } {
    const isDuplicate = req.idempotencyKey ? this.seenIdempotencyKeys.has(req.idempotencyKey) : false;

    const record: SmsRecord = {
      id: `sms-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
      idempotencyKey: req.idempotencyKey,
      runId: req.runId,
      tripId: req.tripId,
      stopId: req.stopId,
      studentId: req.studentId,
      parentId: req.parentId,
      phone: req.phone,
      message: req.message,
      podId: req.podId,
      receivedAt: Date.now(),
      status: isDuplicate ? 'REJECTED_DUPLICATE' : 'DELIVERED',
    };

    this.records.push(record);

    if (isDuplicate) {
      return {
        success: false,
        status: 'REJECTED_DUPLICATE',
        error: `Duplicate request for idempotencyKey: ${req.idempotencyKey}`,
        record,
      };
    }

    if (req.idempotencyKey) {
      this.seenIdempotencyKeys.add(req.idempotencyKey);
    }

    return {
      success: true,
      status: 'DELIVERED',
      record,
    };
  }

  public start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, () => {
        const address = this.server?.address();
        const actualPort = typeof address === 'object' && address ? address.port : this.port;
        this.port = actualPort;
        if (this.server) {
          this.server.keepAliveTimeout = 65000;
          this.server.headersTimeout = 66000;
        }
        console.log(`[MockSmsGateway] Express server running on port ${this.port}`);
        resolve(this.port);
      });

      this.server.on('error', reject);
    });
  }

  public stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        if (typeof (this.server as any).closeAllConnections === 'function') {
          (this.server as any).closeAllConnections();
        }
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  public getApp(): express.Application {
    return this.app;
  }
}

if (process.env.RUN_STANDALONE === 'true' || require.main === module) {
  const port = parseInt(process.env.PORT || '4001', 10);
  const gateway = new MockSmsGateway(port);
  gateway.start().catch((err) => {
    console.error('Failed to start MockSmsGateway:', err);
    process.exit(1);
  });
}
