/**
 * packages/shared/src/types.ts
 * Shared data types across simulator, services, and dashboard.
 * NOTE: Per specification, packages/shared contains message types and distance function only.
 * No decision or delivery logic is shared.
 */

export type ChannelType = 'SMS' | 'APP';

export interface ParentInfo {
  parentId: string;
  studentId: string;
  channel: ChannelType;
  phone?: string;
  appClosed?: boolean; // 50 of the 1,000 app parents have the app closed
}

export interface StopInfo {
  stopId: string;
  stopIndex: number; // 0, 1, 2, 3
  lat: number;
  lon: number;
  parents: ParentInfo[]; // 10 parents per stop
}

export interface RouteConfig {
  tripId: string;
  busId: string;
  stops: StopInfo[];
  isLoopBackRoute?: boolean; // Route that passes within 450m of a later stop
}

export interface BusPing {
  runId: string;
  tripId: string;
  busId: string;
  seq: number;
  timestamp: number; // Server/GPS epoch ms
  lat: number;
  lon: number;
}

export interface AlertMessage {
  alertId: string;
  runId: string;
  tripId: string;
  stopId: string;
  stopIndex: number;
  studentId: string;
  parentId: string;
  channel: ChannelType;
  busId: string;
  sentAt: number;
  podId: string;
}

export interface AppAckMessage {
  type: 'ACK';
  alertId: string;
  runId: string;
  tripId: string;
  studentId: string;
  parentId: string;
  receivedAt: number;
  podId: string;
}

export interface SmsSendRequest {
  idempotencyKey?: string; // alert:{tripId}:{studentId} in Pilot
  runId: string;
  tripId: string;
  stopId: string;
  studentId: string;
  parentId: string;
  phone: string;
  message: string;
  podId: string;
  timestamp: number;
}

export interface SmsRecord {
  id: string;
  idempotencyKey?: string;
  runId: string;
  tripId: string;
  stopId: string;
  studentId: string;
  parentId: string;
  phone: string;
  message: string;
  podId: string;
  receivedAt: number;
  status: 'DELIVERED' | 'REJECTED_DUPLICATE';
}

export interface DeliveryLogRecord {
  runId: string;
  tripId: string;
  stopId: string;
  stopIndex: number;
  studentId: string;
  parentId: string;
  podId: string;
  channel: ChannelType;
  status: 'DELIVERED' | 'DUPLICATE' | 'FAILED';
  gpsTime: number;
  deliveryTime: number;
  delayMs: number;
}
