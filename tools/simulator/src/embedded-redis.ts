/**
 * tools/simulator/src/embedded-redis.ts
 * In-memory Redis RESP (Redis Serialization Protocol) TCP Server.
 * Supports the exact commands used by Pilot:
 * EVAL, SET (NX, PX, EX), GET, HSET, HGET, HDEL, XGROUP, XADD, XREADGROUP, XAUTOCLAIM, XACK, PUBLISH, SUBSCRIBE.
 */

import net from 'net';

interface StreamMessage {
  id: string;
  fields: string[];
  deliveredTo?: string;
  deliveredAt?: number;
  acked: boolean;
}

export class EmbeddedRedisServer {
  private server: net.Server | null = null;
  private port: number;

  // Key-value store
  private strings = new Map<string, { value: string; expiresAt?: number }>();
  private hashes = new Map<string, Map<string, string>>();

  // Streams
  private streams = new Map<string, StreamMessage[]>();
  private consumerGroups = new Map<
    string,
    Map<string, { consumers: Map<string, StreamMessage[]>; lastDeliveredId: string }>
  >();

  // PubSub
  private subscribers = new Map<string, Set<net.Socket>>();

  constructor(port = 6379) {
    this.port = port;
  }

  public start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => {
        let buffer: Buffer = Buffer.alloc(0);

        socket.on('data', (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]) as Buffer;
          this.processBuffer(socket, buffer, (remaining) => {
            buffer = remaining as Buffer;
          });
        });

        socket.on('close', () => {
          for (const subs of this.subscribers.values()) {
            subs.delete(socket);
          }
        });

        socket.on('error', () => {});
      });

      this.server.listen(this.port, () => {
        const addr = this.server?.address();
        this.port = typeof addr === 'object' && addr ? addr.port : this.port;
        console.log(`[EmbeddedRedisServer] RESP TCP server listening on port ${this.port}`);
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

  private processBuffer(
    socket: net.Socket,
    buf: Buffer,
    setRemaining: (rem: Buffer) => void
  ): void {
    let offset = 0;

    while (offset < buf.length) {
      if (buf[offset] !== 42) { // '*'
        offset++;
        continue;
      }

      // Read array length *<count>\r\n
      const lineEnd = buf.indexOf('\r\n', offset);
      if (lineEnd === -1) break;

      const argCount = parseInt(buf.toString('utf8', offset + 1, lineEnd), 10);
      let cur = lineEnd + 2;
      const args: string[] = [];
      let parsedAll = true;

      for (let i = 0; i < argCount; i++) {
        if (cur >= buf.length || buf[cur] !== 36) { // '$'
          parsedAll = false;
          break;
        }
        const lenEnd = buf.indexOf('\r\n', cur);
        if (lenEnd === -1) {
          parsedAll = false;
          break;
        }
        const strLen = parseInt(buf.toString('utf8', cur + 1, lenEnd), 10);
        cur = lenEnd + 2;
        if (cur + strLen + 2 > buf.length) {
          parsedAll = false;
          break;
        }
        args.push(buf.toString('utf8', cur, cur + strLen));
        cur += strLen + 2;
      }

      if (!parsedAll) break;
      offset = cur;

      this.handleCommand(socket, args);
    }

    setRemaining(buf.subarray(offset));
  }

  private handleCommand(socket: net.Socket, args: string[]): void {
    if (args.length === 0) return;
    const cmd = args[0].toUpperCase();

    // Clean expired keys
    const now = Date.now();

    if (cmd === 'INFO' || cmd === 'PING') {
      if (cmd === 'PING') {
        socket.write('+PONG\r\n');
      } else {
        socket.write('+redis_version:7.0.0\r\n');
      }
      return;
    }

    if (cmd === 'SUBSCRIBE') {
      const channel = args[1];
      if (!this.subscribers.has(channel)) {
        this.subscribers.set(channel, new Set());
      }
      this.subscribers.get(channel)!.add(socket);
      socket.write(`*3\r\n$9\r\nsubscribe\r\n$${channel.length}\r\n${channel}\r\n:1\r\n`);
      return;
    }

    if (cmd === 'PUBLISH') {
      const channel = args[1];
      const message = args[2];
      const subs = this.subscribers.get(channel);
      let count = 0;
      if (subs) {
        for (const sub of subs) {
          try {
            sub.write(
              `*3\r\n$7\r\nmessage\r\n$${channel.length}\r\n${channel}\r\n$${message.length}\r\n${message}\r\n`
            );
            count++;
          } catch {}
        }
      }
      socket.write(`:${count}\r\n`);
      return;
    }

    if (cmd === 'GET') {
      const key = args[1];
      const item = this.strings.get(key);
      if (!item || (item.expiresAt && item.expiresAt <= now)) {
        this.strings.delete(key);
        socket.write('$-1\r\n');
      } else {
        socket.write(`$${item.value.length}\r\n${item.value}\r\n`);
      }
      return;
    }

    if (cmd === 'SET') {
      const key = args[1];
      const val = args[2];
      let nx = false;
      let px: number | undefined;
      let ex: number | undefined;

      for (let i = 3; i < args.length; i++) {
        const opt = args[i].toUpperCase();
        if (opt === 'NX') nx = true;
        if (opt === 'PX' && i + 1 < args.length) px = parseInt(args[++i], 10);
        if (opt === 'EX' && i + 1 < args.length) ex = parseInt(args[++i], 10) * 1000;
      }

      const existing = this.strings.get(key);
      const isExistingValid = existing && (!existing.expiresAt || existing.expiresAt > now);

      if (nx && isExistingValid) {
        socket.write('$-1\r\n');
        return;
      }

      let expiresAt: number | undefined;
      if (px) expiresAt = now + px;
      else if (ex) expiresAt = now + ex;

      this.strings.set(key, { value: val, expiresAt });
      socket.write('+OK\r\n');
      return;
    }

    if (cmd === 'HGET') {
      const key = args[1];
      const field = args[2];
      const hash = this.hashes.get(key);
      const val = hash?.get(field);
      if (val !== undefined) {
        socket.write(`$${val.length}\r\n${val}\r\n`);
      } else {
        socket.write('$-1\r\n');
      }
      return;
    }

    if (cmd === 'HSET') {
      const key = args[1];
      if (!this.hashes.has(key)) {
        this.hashes.set(key, new Map());
      }
      const hash = this.hashes.get(key)!;
      for (let i = 2; i < args.length; i += 2) {
        hash.set(args[i], args[i + 1]);
      }
      socket.write(':1\r\n');
      return;
    }

    if (cmd === 'HDEL') {
      const key = args[1];
      const field = args[2];
      const hash = this.hashes.get(key);
      if (hash) hash.delete(field);
      socket.write(':1\r\n');
      return;
    }

    if (cmd === 'XGROUP') {
      const sub = args[1]?.toUpperCase();
      if (sub === 'CREATE') {
        const streamKey = args[2];
        const groupName = args[3];
        if (!this.consumerGroups.has(streamKey)) {
          this.consumerGroups.set(streamKey, new Map());
        }
        const groups = this.consumerGroups.get(streamKey)!;
        groups.set(groupName, { consumers: new Map(), lastDeliveredId: '0-0' });
        socket.write('+OK\r\n');
      } else {
        socket.write('+OK\r\n');
      }
      return;
    }

    if (cmd === 'XADD') {
      const streamKey = args[1];
      const fields = args.slice(3);
      if (!this.streams.has(streamKey)) {
        this.streams.set(streamKey, []);
      }
      const id = `${Date.now()}-${this.streams.get(streamKey)!.length}`;
      this.streams.get(streamKey)!.push({ id, fields, acked: false });
      socket.write(`$${id.length}\r\n${id}\r\n`);
      return;
    }

    if (cmd === 'XREADGROUP') {
      // XREADGROUP GROUP <group> <consumer> COUNT <n> BLOCK <ms> STREAMS <stream> >
      const groupName = args[2];
      const consumerName = args[3];
      let count = 20;
      let streamIdx = 4;

      for (let i = 4; i < args.length; i++) {
        if (args[i].toUpperCase() === 'COUNT') count = parseInt(args[++i], 10);
        if (args[i].toUpperCase() === 'STREAMS') {
          streamIdx = i + 1;
          break;
        }
      }

      const streamKey = args[streamIdx];
      const stream = this.streams.get(streamKey) || [];

      // Unacked messages not yet delivered to this consumer
      const unacked = stream.filter((m) => !m.acked && !m.deliveredTo).slice(0, count);

      for (const m of unacked) {
        m.deliveredTo = consumerName;
        m.deliveredAt = Date.now();
      }

      if (unacked.length === 0) {
        socket.write('*-1\r\n');
        return;
      }

      // Format: *1\r\n *2\r\n $key\r\n *<count>\r\n ...
      let resp = `*1\r\n*2\r\n$${streamKey.length}\r\n${streamKey}\r\n*${unacked.length}\r\n`;
      for (const m of unacked) {
        resp += `*2\r\n$${m.id.length}\r\n${m.id}\r\n*${m.fields.length}\r\n`;
        for (const f of m.fields) {
          resp += `$${f.length}\r\n${f}\r\n`;
        }
      }
      socket.write(resp);
      return;
    }

    if (cmd === 'XAUTOCLAIM') {
      // XAUTOCLAIM <stream> <group> <consumer> <min-idle-ms> <start> COUNT <count>
      const streamKey = args[1];
      const consumerName = args[3];
      const minIdle = parseInt(args[4], 10) || 6000;
      let count = 20;
      for (let i = 5; i < args.length; i++) {
        if (args[i].toUpperCase() === 'COUNT') count = parseInt(args[++i], 10);
      }

      const stream = this.streams.get(streamKey) || [];
      const idleJobs = stream.filter(
        (m) => !m.acked && m.deliveredTo && m.deliveredAt && now - m.deliveredAt >= minIdle
      ).slice(0, count);

      for (const m of idleJobs) {
        m.deliveredTo = consumerName;
        m.deliveredAt = Date.now();
      }

      let resp = `*2\r\n$3\r\n0-0\r\n*${idleJobs.length}\r\n`;
      for (const m of idleJobs) {
        resp += `*2\r\n$${m.id.length}\r\n${m.id}\r\n*${m.fields.length}\r\n`;
        for (const f of m.fields) {
          resp += `$${f.length}\r\n${f}\r\n`;
        }
      }
      socket.write(resp);
      return;
    }

    if (cmd === 'XACK') {
      const streamKey = args[1];
      const ids = args.slice(3);
      const stream = this.streams.get(streamKey) || [];
      let count = 0;
      for (const id of ids) {
        const msg = stream.find((m) => m.id === id);
        if (msg) {
          msg.acked = true;
          count++;
        }
      }
      socket.write(`:${count}\r\n`);
      return;
    }

    if (cmd === 'EVAL') {
      // Geofence Atomic Lua simulation
      // KEYS: [state_key, stream_key]
      // ARGV: [seq, ts, dist, stop_id, stop_idx, parents_json, run_id, trip_id, bus_id]
      const stateKey = args[3];
      const streamKey = args[4];
      const seq = parseInt(args[5], 10);
      const ts = parseInt(args[6], 10);
      const dist = parseFloat(args[7]);
      const stopId = args[8];
      const stopIdx = parseInt(args[9], 10);
      const parentsJson = args[10];
      const runId = args[11];
      const tripId = args[12];
      const busId = args[13];

      if (!this.hashes.has(stateKey)) {
        this.hashes.set(stateKey, new Map());
      }
      const state = this.hashes.get(stateKey)!;

      // 1. Seq check
      const lastSeq = parseInt(state.get('last_seq') || '0', 10);
      if (seq <= lastSeq) {
        socket.write(`*2\r\n$11\r\nIGNORED_SEQ\r\n$${String(lastSeq).length}\r\n${lastSeq}\r\n`);
        return;
      }
      state.set('last_seq', String(seq));
      state.set('last_ts', String(ts));

      // 2. Cursor check
      let cursor = parseInt(state.get('cursor') || '0', 10);
      if (stopIdx !== cursor) {
        socket.write(`*2\r\n$14\r\nIGNORED_CURSOR\r\n$${String(cursor).length}\r\n${cursor}\r\n`);
        return;
      }

      // 3. Armed & closest
      let armed = parseInt(state.get('armed') || '1', 10);
      let closest = parseFloat(state.get('closest_approach') || '99999999');
      if (dist < closest) {
        closest = dist;
        state.set('closest_approach', String(closest));
      }

      // 4. Re-arm beyond 1000m
      if (dist > 1000) {
        armed = 1;
        state.set('armed', '1');
      }

      // 5. Entering 500m while armed
      let triggered = false;
      if (dist <= 500 && armed === 1) {
        armed = 0;
        state.set('armed', '0');
        triggered = true;

        // Add one job per parent to Redis stream
        const parents = JSON.parse(parentsJson) as Array<{ studentId: string; parentId: string; channel: string; phone?: string }>;
        if (!this.streams.has(streamKey)) {
          this.streams.set(streamKey, []);
        }
        const stream = this.streams.get(streamKey)!;
        for (const p of parents) {
          const fields = [
            'runId', runId,
            'tripId', tripId,
            'busId', busId,
            'stopId', stopId,
            'stopIndex', String(stopIdx),
            'studentId', p.studentId,
            'parentId', p.parentId,
            'channel', p.channel,
            'phone', p.phone || '',
            'gpsTime', String(ts),
          ];
          stream.push({
            id: `${Date.now()}-${stream.length}`,
            fields,
            acked: false,
          });
        }
      }

      // 6. Advance cursor at <= 50m or skipped stop (>= closest + 200m)
      let advance = false;
      if (dist <= 50) {
        advance = true;
      } else if (armed === 0 && dist >= closest + 200) {
        advance = true;
      }

      if (advance) {
        cursor += 1;
        state.set('cursor', String(cursor));
        state.set('armed', '1');
        state.delete('closest_approach');
      }

      const status = triggered ? 'TRIGGERED' : 'OK';
      socket.write(
        `*4\r\n$${status.length}\r\n${status}\r\n$${String(cursor).length}\r\n${cursor}\r\n$${String(armed).length}\r\n${armed}\r\n$${String(dist).length}\r\n${dist}\r\n`
      );
      return;
    }

    if (cmd === 'QUIT') {
      socket.write('+OK\r\n');
      socket.end();
      return;
    }

    socket.write('+OK\r\n');
  }
}
