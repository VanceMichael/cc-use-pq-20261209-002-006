import { sealAppointment, type AppointmentToken } from './appointment.js';
import { DeskFault, digest, integer, text, token } from '../protocol/format.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';
import { Conservation } from '../conservation/assessment.js';

export interface AppointmentRequest {
  id: string;
  objectId: string;
  surveyId: string;
  carrier: string;
  from: string;
  to: string;
  issuedAt: number;
  expiresAt: number;
  seal: string;
}

export interface AppointmentResult {
  token: Buffer;
  repeated: boolean;
}

export interface ObjectionRequest {
  id: string;
  objectId: string;
  surveyId: string;
  reviewer: string;
  institution: string;
  evidence: string;
  raisedAt: number;
}

export interface ResolutionRequest {
  id: string;
  resolvedAt: number;
  resolution: string;
}

export interface ReservationSummary {
  id: string;
  surveyId: string;
  carrier: string;
  issuedAt: number;
  expiresAt: number;
  status: 'active' | 'detained' | 'released';
  expired: boolean;
  usable: boolean;
}

export interface ObjectionSummary {
  id: string;
  surveyId: string;
  reviewer: string;
  institution: string;
  evidence: string;
  raisedAt: number;
  state: 'open' | 'resolved';
  resolvedAt: number | null;
  resolution: string | null;
}

const MAX_TIME = 8_640_000_000_000_000;

interface ReservationRow {
  id: string;
  request_sha: string;
  object_id: string;
  survey_id: string;
  carrier: string;
  issued_at: number | bigint;
  expires_at: number | bigint;
  status: 'active' | 'detained' | 'released';
  token: Uint8Array;
}

interface ObjectionRow {
  id: string;
  request_sha: string;
  object_id: string;
  survey_id: string;
  reviewer: string;
  institution: string;
  evidence: string;
  raised_at: number | bigint;
  state: 'open' | 'resolved';
  resolved_at: number | bigint | null;
  resolution: string | null;
}

export class Appointments {
  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
    private readonly key: Buffer,
  ) {
    if (key.length !== 32) {
      throw new DeskFault('invalid', 'reservation signing key must be 32 bytes');
    }
  }

  private static hash(input: readonly unknown[]): string {
    return digest(JSON.stringify(input)).toString('hex');
  }

  private static reservationHash(request: AppointmentRequest): string {
    return Appointments.hash([
      request.id, request.objectId, request.surveyId, request.carrier, request.from,
      request.to, request.issuedAt, request.expiresAt, request.seal,
    ]);
  }

  private static objectionHash(request: ObjectionRequest): string {
    return Appointments.hash([
      request.id, request.objectId, request.surveyId, request.reviewer, request.institution,
      request.evidence, request.raisedAt,
    ]);
  }

  private static resolutionHash(request: ResolutionRequest): string {
    return Appointments.hash([request.id, request.resolvedAt, request.resolution]);
  }

  private row(id: string): ReservationRow {
    const row = this.db.query.prepare('SELECT * FROM reservations WHERE id=?').get(id) as ReservationRow | undefined;
    if (!row || !(row.token instanceof Uint8Array)) {
      throw new DeskFault('missing', 'pickup reservation not found');
    }
    return row;
  }

  private objectionRow(id: string): ObjectionRow {
    const row = this.db.query.prepare('SELECT * FROM objections WHERE id=?').get(id) as ObjectionRow | undefined;
    if (!row) {
      throw new DeskFault('missing', 'objection not found');
    }
    return row;
  }

  static summarize(row: ReservationRow, now: number): ReservationSummary {
    const status = row.status;
    const expired = now > Number(row.expires_at);
    const usable = status === 'active' && !expired;
    return {
      id: row.id,
      surveyId: row.survey_id,
      carrier: row.carrier,
      issuedAt: Number(row.issued_at),
      expiresAt: Number(row.expires_at),
      status,
      expired,
      usable,
    };
  }

  private static summarizeObjection(row: ObjectionRow): ObjectionSummary {
    return {
      id: row.id,
      surveyId: row.survey_id,
      reviewer: row.reviewer,
      institution: row.institution,
      evidence: row.evidence,
      raisedAt: Number(row.raised_at),
      state: row.state,
      resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
      resolution: row.resolution,
    };
  }

  book(request: AppointmentRequest): AppointmentResult {
    for (const [label, value] of [
      ['reservation id', request.id], ['object id', request.objectId], ['survey id', request.surveyId],
      ['carrier', request.carrier], ['custodian', request.from], ['receiver', request.to],
      ['seal', request.seal],
    ] as const) {
      token(value, label);
    }
    integer(request.issuedAt, 'reservation time', 0, MAX_TIME);
    integer(request.expiresAt, 'reservation expiry', request.issuedAt + 1, MAX_TIME);
    const requestHash = Appointments.reservationHash(request);
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha,token FROM reservations WHERE id=?').get(request.id);
      if (old) {
        if (old.request_sha !== requestHash || !(old.token instanceof Uint8Array)) {
          throw new DeskFault('conflict', 'reservation id already identifies a different appointment');
        }
        return { token: Buffer.from(old.token), repeated: true };
      }
      const loan = this.catalogue.loan(request.objectId);
      if (loan.status !== 'held') {
        throw new DeskFault('conflict', 'object is outside the reservation stage');
      }
      this.catalogue.requireOpen(request.carrier);
      this.catalogue.requireOpen(request.from);
      this.catalogue.requireOpen(request.to);
      if (loan.custodian !== request.from || loan.owner !== request.to) {
        throw new DeskFault('forbidden', 'reservation participants do not match custody and ownership');
      }
      const latest = this.db.query.prepare(`SELECT id,observed_at,fingerprint FROM surveys
        WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1`).get(loan.id) as
        { id: string; observed_at: number | bigint; fingerprint: string } | undefined;
      if (!latest || latest.id !== request.surveyId) {
        throw new DeskFault('conflict', 'reservation must use the latest return survey');
      }
      const assessment = this.conservation.get(request.surveyId);
      if (assessment.state === 'hold') {
        throw new DeskFault('conflict', 'outstanding conservation review blocks reservation');
      }
      const earliest = Math.max(Number(latest.observed_at), assessment.clearance?.decidedAt ?? 0);
      if (request.issuedAt < earliest || request.expiresAt > loan.dueAt) {
        throw new DeskFault('conflict', 'reservation is outside the authorized time window');
      }
      const open = this.db.query.prepare(
        "SELECT id FROM reservations WHERE object_id=? AND status IN ('active','detained')",
      ).get(loan.id);
      if (open) {
        throw new DeskFault('conflict', 'an open pickup reservation already exists for this object');
      }
      const disputed = this.db.query.prepare(
        "SELECT id FROM objections WHERE survey_id=? AND state='open'",
      ).get(request.surveyId);
      if (disputed) {
        throw new DeskFault('conflict', 'an open objection covers this evidence');
      }
      const tokenPayload: AppointmentToken = {
        id: request.id,
        objectId: request.objectId,
        surveyId: request.surveyId,
        surveyFingerprint: String(latest.fingerprint),
        carrier: request.carrier,
        from: request.from,
        to: request.to,
        issuedAt: request.issuedAt,
        expiresAt: request.expiresAt,
        seal: request.seal,
      };
      const signed = sealAppointment(tokenPayload, this.key);
      this.db.query.prepare('INSERT INTO reservations VALUES(?,?,?,?,?,?,?,?,?)')
        .run(request.id, requestHash, loan.id, request.surveyId, request.carrier,
          request.issuedAt, request.expiresAt, 'active', signed);
      this.db.log(loan.id, 'reservation-booked', request.id, request.issuedAt);
      return { token: signed, repeated: false };
    });
  }

  raise(request: ObjectionRequest): { objection: ObjectionSummary; repeated: boolean } {
    for (const [label, value] of [
      ['objection id', request.id], ['object id', request.objectId], ['survey id', request.surveyId],
      ['reviewer', request.reviewer], ['reviewing institution', request.institution],
    ] as const) {
      token(value, label);
    }
    text(request.evidence, 'objection explanation', 512);
    integer(request.raisedAt, 'objection time', 0, MAX_TIME);
    const requestHash = Appointments.objectionHash(request);
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha FROM objections WHERE id=?').get(request.id);
      if (old) {
        if (old.request_sha !== requestHash) {
          throw new DeskFault('conflict', 'objection id already identifies a different statement');
        }
        return { objection: Appointments.summarizeObjection(this.objectionRow(request.id)), repeated: true };
      }
      const survey = this.db.query.prepare('SELECT * FROM surveys WHERE id=?').get(request.surveyId);
      if (!survey || survey.phase !== 'return' || String(survey.object_id) !== request.objectId) {
        throw new DeskFault('missing', 'return survey for the objected evidence was not found');
      }
      const loan = this.catalogue.loan(request.objectId);
      if (loan.status === 'returned') {
        throw new DeskFault('conflict', 'a completed handoff can no longer be detained');
      }
      this.catalogue.requireOpen(request.institution);
      if (loan.owner !== request.institution || survey.instrument === request.reviewer) {
        throw new DeskFault('forbidden', 'objection requires a separate reviewer from the owning institution');
      }
      if (request.raisedAt < Number(survey.observed_at)) {
        throw new DeskFault('conflict', 'objection time predates the disputed evidence');
      }
      const clash = this.db.query.prepare(
        "SELECT id FROM objections WHERE survey_id=? AND state='open'",
      ).get(request.surveyId);
      if (clash) {
        throw new DeskFault('conflict', 'an open objection already covers this evidence');
      }
      this.db.query.prepare('INSERT INTO objections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(request.id, requestHash, loan.id, request.surveyId, request.reviewer, request.institution,
          request.evidence, request.raisedAt, 'open', null, null);
      const detained = this.db.query.prepare(
        "SELECT id FROM reservations WHERE object_id=? AND survey_id=? AND status='active'",
      ).get(loan.id, request.surveyId);
      if (detained) {
        this.db.query.prepare("UPDATE reservations SET status='detained' WHERE id=?")
          .run(String(detained.id));
      }
      this.db.log(loan.id, 'objection-raised', request.id, request.raisedAt);
      return { objection: Appointments.summarizeObjection(this.objectionRow(request.id)), repeated: false };
    });
  }

  resolve(request: ResolutionRequest): { objection: ObjectionSummary; repeated: boolean } {
    token(request.id, 'objection id');
    text(request.resolution, 'resolution explanation', 512);
    integer(request.resolvedAt, 'resolution time', 0, MAX_TIME);
    const requestHash = Appointments.resolutionHash(request);
    return this.db.write(() => {
      const current = this.objectionRow(request.id);
      if (current.state === 'resolved') {
        const stored = Appointments.resolutionHash({
          id: current.id,
          resolvedAt: Number(current.resolved_at),
          resolution: String(current.resolution),
        });
        if (stored !== requestHash) {
          throw new DeskFault('conflict', 'a different resolution already closed this objection');
        }
        return { objection: Appointments.summarizeObjection(current), repeated: true };
      }
      if (request.resolvedAt < Number(current.raised_at)) {
        throw new DeskFault('conflict', 'resolution time predates the objection');
      }
      this.db.query.prepare('UPDATE objections SET state=?,resolved_at=?,resolution=? WHERE id=?')
        .run('resolved', request.resolvedAt, request.resolution, request.id);
      this.db.query.prepare(
        "UPDATE reservations SET status='active' WHERE object_id=? AND survey_id=? AND status='detained'",
      ).run(current.object_id, current.survey_id);
      this.db.log(String(current.object_id), 'objection-resolved', request.id, request.resolvedAt);
      return { objection: Appointments.summarizeObjection(this.objectionRow(request.id)), repeated: false };
    });
  }

  /** A newer return measurement voids any appointment bound to the superseded evidence. */
  supersede(objectId: string, observedAt: number): void {
    const rows = this.db.query.prepare(
      "SELECT id FROM reservations WHERE object_id=? AND status IN ('active','detained')",
    ).all(objectId) as { id: string }[];
    for (const row of rows) {
      this.db.query.prepare("UPDATE reservations SET status='released' WHERE id=?").run(row.id);
      this.db.log(objectId, 'reservation-released', row.id, observedAt);
    }
  }

  /** Called by the handoff service inside its own write transaction. */
  requireUsable(objectId: string, surveyId: string, handoffAt: number): ReservationRow {
    const row = this.db.query.prepare(
      "SELECT * FROM reservations WHERE object_id=? AND status IN ('active','detained') ORDER BY issued_at DESC LIMIT 1",
    ).get(objectId) as ReservationRow | undefined;
    if (!row) {
      throw new DeskFault('conflict', 'a valid pickup reservation is required before physical handoff');
    }
    if (row.survey_id !== surveyId) {
      throw new DeskFault('conflict', 'pickup reservation is bound to superseded evidence');
    }
    if (row.status === 'detained') {
      throw new DeskFault('conflict', 'object is detained by an outstanding objection');
    }
    if (handoffAt < Number(row.issued_at)) {
      throw new DeskFault('conflict', 'handoff predates its pickup reservation');
    }
    if (handoffAt > Number(row.expires_at)) {
      throw new DeskFault('conflict', 'pickup reservation has expired');
    }
    return row;
  }

  consume(objectId: string): void {
    this.db.query.prepare(
      "UPDATE reservations SET status='released' WHERE object_id=? AND status IN ('active','detained')",
    ).run(objectId);
  }

  appointmentToken(id: string): Buffer {
    token(id, 'reservation id');
    return this.db.read(() => Buffer.from(this.row(id).token));
  }

  openReservation(objectId: string, now: number): ReservationSummary | null {
    const row = this.db.query.prepare(
      "SELECT * FROM reservations WHERE object_id=? AND status IN ('active','detained') ORDER BY issued_at DESC LIMIT 1",
    ).get(objectId) as ReservationRow | undefined;
    return row ? Appointments.summarize(row, now) : null;
  }

  objections(objectId: string): ObjectionSummary[] {
    const rows = this.db.query.prepare('SELECT * FROM objections WHERE object_id=? ORDER BY raised_at,id')
      .all(objectId) as unknown as ObjectionRow[];
    return rows.map(Appointments.summarizeObjection);
  }
}
