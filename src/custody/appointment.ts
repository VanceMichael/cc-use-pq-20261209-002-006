import { createHmac } from 'node:crypto';
import { decodeEnvelope, DeskFault, encodeEnvelope, Reader, sameDigest, token, Writer } from '../protocol/format.js';

export interface AppointmentToken {
  id: string;
  objectId: string;
  surveyId: string;
  surveyFingerprint: string;
  carrier: string;
  from: string;
  to: string;
  issuedAt: number;
  expiresAt: number;
  seal: string;
}

const MAX_TIME = 8_640_000_000_000_000;

function identity(credential: AppointmentToken): Buffer {
  const writer = new Writer();
  writer.byte(1);
  for (const [label, value] of [
    ['reservation id', credential.id], ['object id', credential.objectId], ['survey id', credential.surveyId],
    ['carrier', credential.carrier], ['custodian', credential.from], ['receiver', credential.to],
    ['seal', credential.seal],
  ] as const) {
    writer.string(token(value, label), label, 40);
  }
  writer.time(credential.issuedAt);
  writer.time(credential.expiresAt);
  if (!/^[a-f0-9]{64}$/.test(credential.surveyFingerprint)) {
    throw new DeskFault('invalid', 'survey fingerprint is invalid');
  }
  writer.bytes(Buffer.from(credential.surveyFingerprint, 'hex'));
  return writer.finish();
}

function readIdentity(reader: Reader): AppointmentToken {
  if (reader.byte() !== 1) {
    throw new DeskFault('invalid', 'reservation identity is missing');
  }
  const id = token(reader.string('reservation id', 40), 'reservation id');
  const objectId = token(reader.string('object id', 40), 'object id');
  const surveyId = token(reader.string('survey id', 40), 'survey id');
  const carrier = token(reader.string('carrier', 40), 'carrier');
  const from = token(reader.string('custodian', 40), 'custodian');
  const to = token(reader.string('receiver', 40), 'receiver');
  const seal = token(reader.string('seal', 40), 'seal');
  const issuedAt = reader.time();
  const expiresAt = reader.time();
  if (expiresAt <= issuedAt) {
    throw new DeskFault('invalid', 'reservation window must end after it starts');
  }
  if (expiresAt > MAX_TIME) {
    throw new DeskFault('invalid', 'reservation expiry is outside its permitted range');
  }
  const surveyFingerprint = reader.take(32).toString('hex');
  reader.end();
  return { id, objectId, surveyId, surveyFingerprint, carrier, from, to, issuedAt, expiresAt, seal };
}

function sign(key: Buffer, data: Buffer): Buffer {
  if (key.length !== 32) {
    throw new DeskFault('invalid', 'reservation verification key must be 32 bytes');
  }
  return createHmac('sha256', key).update(data).digest();
}

export function sealAppointment(credential: AppointmentToken, key: Buffer): Buffer {
  if (credential.expiresAt <= credential.issuedAt) {
    throw new DeskFault('invalid', 'reservation window must end after it starts');
  }
  const data = encodeEnvelope('reservation', [identity(credential)]);
  return Buffer.concat([data, sign(key, data)]);
}

export function verifyAppointment(bytes: Buffer, key: Buffer): AppointmentToken {
  if (bytes.length < 32) {
    throw new DeskFault('invalid', 'reservation signature is truncated');
  }
  const data = bytes.subarray(0, bytes.length - 32);
  const proof = bytes.subarray(data.length);
  const { records } = decodeEnvelope(data, 'reservation');
  if (!sameDigest(proof, sign(key, data))) {
    throw new DeskFault('forbidden', 'reservation signature could not be verified');
  }
  if (records.length !== 1) {
    throw new DeskFault('invalid', 'reservation packet must contain one identity record');
  }
  return readIdentity(records[0]);
}
