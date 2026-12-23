import { MongoClient, Db, Collection } from 'mongodb';
import { DeliveryLogRecord } from '@school-bus/shared';

export class MongoDeliveryStorage {
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private collection: Collection<DeliveryLogRecord> | null = null;
  private uri: string;
  private inMemoryFallback: DeliveryLogRecord[] = [];

  constructor(uri = 'mongodb://localhost:27017/school_bus_alerts') {
    this.uri = uri;
  }

  public async connect(): Promise<void> {
    try {
      this.client = new MongoClient(this.uri, {
        serverSelectionTimeoutMS: 2000,
        connectTimeoutMS: 2000,
      });
      await this.client.connect();
      this.db = this.client.db();
      this.collection = this.db.collection<DeliveryLogRecord>('deliveries');

      // Unique index on the final delivery record per run, trip and student
      await this.collection.createIndex(
        { runId: 1, tripId: 1, studentId: 1 },
        { unique: true }
      );
      console.log('[MongoDeliveryStorage] Connected to MongoDB and ensured unique index');
    } catch (err) {
      console.warn('[MongoDeliveryStorage] MongoDB connection not available, using in-memory store:', (err as Error).message);
      this.client = null;
      this.db = null;
      this.collection = null;
    }
  }

  public async logDelivery(record: DeliveryLogRecord): Promise<boolean> {
    if (this.collection) {
      try {
        await this.collection.insertOne({ ...record });
        return true;
      } catch (err: unknown) {
        // Unique index violation or duplicate
        if ((err as { code?: number }).code === 11000) {
          console.warn(`[MongoDeliveryStorage] Duplicate delivery rejected by unique index for student: ${record.studentId}`);
          return false;
        }
        throw err;
      }
    } else {
      // In-memory unique enforcement
      const exists = this.inMemoryFallback.some(
        (r) => r.runId === record.runId && r.tripId === record.tripId && r.studentId === record.studentId
      );
      if (exists) {
        console.warn(`[MongoDeliveryStorage] In-memory duplicate rejected for student: ${record.studentId}`);
        return false;
      }
      this.inMemoryFallback.push({ ...record });
      return true;
    }
  }

  public async getDeliveriesForRun(runId: string): Promise<DeliveryLogRecord[]> {
    if (this.collection) {
      return this.collection.find({ runId }).toArray();
    }
    return this.inMemoryFallback.filter((r) => r.runId === runId);
  }

  public async reset(runId?: string): Promise<void> {
    if (this.collection) {
      if (runId) {
        await this.collection.deleteMany({ runId });
      } else {
        await this.collection.deleteMany({});
      }
    }
    if (runId) {
      this.inMemoryFallback = this.inMemoryFallback.filter((r) => r.runId !== runId);
    } else {
      this.inMemoryFallback = [];
    }
  }

  public async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
    }
  }
}
