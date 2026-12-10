import { createSocket, type Socket } from "node:dgram";

/**
 * A minimal authoritative DNS server on loopback UDP for tests: it answers TXT queries from a
 * map and NXDOMAIN for anything else. Search's resolver talks to it with the real DNS wire
 * protocol (node:dns Resolver with setServers), so the ownership check is exercised end to end
 * without depending on external DNS.
 */
export interface DnsFixture {
  port: number;
  server: string;
  /** name (lowercase, no trailing dot) -> TXT strings */
  txt: Map<string, string[]>;
  queries: { name: string; type: number }[];
  close(): Promise<void>;
}

function readName(buf: Buffer, offset: number): { name: string; end: number } {
  const labels: string[] = [];
  let i = offset;
  for (;;) {
    const len = buf[i]!;
    if (len === 0) return { name: labels.join(".").toLowerCase(), end: i + 1 };
    if ((len & 0xc0) !== 0) throw new Error("compressed names are not expected in a question");
    labels.push(buf.subarray(i + 1, i + 1 + len).toString("latin1"));
    i += 1 + len;
  }
}

export async function startDnsFixture(): Promise<DnsFixture> {
  const txt = new Map<string, string[]>();
  const queries: { name: string; type: number }[] = [];
  const socket: Socket = createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
    try {
      const id = msg.readUInt16BE(0);
      const q = readName(msg, 12);
      const type = msg.readUInt16BE(q.end);
      const question = msg.subarray(12, q.end + 4);
      queries.push({ name: q.name, type });
      const values = type === 16 ? txt.get(q.name) : undefined;
      const answers: Buffer[] = [];
      for (const v of values ?? []) {
        const chunks: Buffer[] = [];
        const raw = Buffer.from(v, "utf8");
        for (let i = 0; i < raw.length || i === 0; i += 255) {
          const part = raw.subarray(i, i + 255);
          chunks.push(Buffer.from([part.length]), part);
          if (raw.length === 0) break;
        }
        const rdata = Buffer.concat(chunks);
        const rr = Buffer.alloc(12);
        rr.writeUInt16BE(0xc00c, 0); // pointer to the question name
        rr.writeUInt16BE(16, 2); // TXT
        rr.writeUInt16BE(1, 4); // IN
        rr.writeUInt32BE(0, 6); // TTL
        rr.writeUInt16BE(rdata.length, 10);
        answers.push(rr, rdata);
      }
      const known = values !== undefined || [...txt.keys()].some((k) => k === q.name);
      const header = Buffer.alloc(12);
      header.writeUInt16BE(id, 0);
      header.writeUInt16BE(known ? 0x8580 : 0x8583, 2); // response, authoritative, RD+RA; NXDOMAIN when unknown
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(values?.length ?? 0, 6);
      header.writeUInt16BE(0, 8);
      header.writeUInt16BE(0, 10);
      socket.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
    } catch {
      /* malformed query: no answer */
    }
  });
  await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
  const port = socket.address().port;
  return { port, server: `127.0.0.1:${port}`, txt, queries, close: () => new Promise((r) => socket.close(() => r())) };
}
