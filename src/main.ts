import { readOfflinePacket, explainReceipt } from './desk/inspection.js';
import { CollectionDesk } from './desk/desk.js';
import { createDeskServer } from './desk/server.js';
import { verifyAppointment } from './custody/appointment.js';
import { verifyReceipt } from './custody/receipt.js';
import { decodeSurvey } from './protocol/survey.js';
import { detectEnvelopeKind, MAX_PACKET, integer } from './protocol/format.js';

function loadKey(): Buffer {
  const hex = process.env.DESK_KEY ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('DESK_KEY must contain 32 bytes in hexadecimal');
  }
  return Buffer.from(hex, 'hex');
}

async function run(args: string[]): Promise<void> {
  switch (args[0] ?? 'serve') {
    case 'serve': {
      if (args.length > 1) {
        throw new Error('Usage: npm start -- serve');
      }
      const path = process.env.DESK_DATABASE ?? 'collection.sqlite';
      const port = integer(Number(process.env.DESK_PORT ?? '8080'), 'port', 0, 65_535);
      const desk = new CollectionDesk(path, loadKey());
      const server = createDeskServer(desk);
      server.once('error', error => {
        desk.close();
        console.error(error.message);
        process.exitCode = 1;
      });
      const stop = () => server.close(() => desk.close());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address !== 'string') {
          console.log(`Collection desk listening on http://127.0.0.1:${address.port}`);
        }
      });
      return;
    }
    case 'verify': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- verify CREDENTIAL');
      }
      const bytes = await readOfflinePacket(args[1], MAX_PACKET + 32);
      const kind = detectEnvelopeKind(bytes.subarray(0, bytes.length - 32));
      if (kind === 'reservation') {
        const token = verifyAppointment(bytes, loadKey());
        const now = Date.now();
        console.log(JSON.stringify({
          kind,
          ...token,
          expired: now > token.expiresAt,
          finalDelivery: false,
          now,
        }, null, 2));
        return;
      }
      if (kind === 'handoff') {
        const receipt = verifyReceipt(bytes, loadKey());
        console.log(JSON.stringify({ kind, ...receipt, finalDelivery: true }, null, 2));
        return;
      }
      throw new Error('the credential is a survey packet, not an appointment or a handoff receipt');
    }
    case 'inspect-survey': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- inspect-survey SURVEY');
      }
      const survey = decodeSurvey(await readOfflinePacket(args[1], MAX_PACKET));
      console.log(JSON.stringify(survey, null, 2));
      return;
    }
    case 'check-pair': {
      if (args.length !== 4) {
        throw new Error('Usage: npm start -- check-pair RECEIPT ARRIVAL RETURN');
      }
      const receiptBytes = await readOfflinePacket(args[1], MAX_PACKET + 32);
      if (detectEnvelopeKind(receiptBytes.subarray(0, receiptBytes.length - 32)) !== 'handoff') {
        throw new Error('check-pair requires a completed handoff receipt, not a pickup reservation');
      }
      const receipt = verifyReceipt(receiptBytes, loadKey());
      const arrival = decodeSurvey(await readOfflinePacket(args[2], MAX_PACKET));
      const returned = decodeSurvey(await readOfflinePacket(args[3], MAX_PACKET));
      const result = explainReceipt(receipt, arrival, returned);
      console.log(JSON.stringify(result, null, 2));
      if (!result.consistent) {
        process.exitCode = 2;
      }
      return;
    }
    default:
      throw new Error('Usage: npm start -- serve | verify CREDENTIAL | inspect-survey SURVEY | check-pair RECEIPT ARRIVAL RETURN');
  }
}

void run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
