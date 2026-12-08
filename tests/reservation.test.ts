import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { acceptArrival, appointment, bookAppointment, objection, plan, request, resolution,
  returned, sampleKey, setup } from '../examples/scenario.js';
import { createDeskServer } from '../src/desk/server.js';
import { verifyAppointment } from '../src/custody/appointment.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { encodeSurvey } from '../src/protocol/survey.js';
import { decodeEnvelope } from '../src/protocol/format.js';

function fixture(t: TestContext) {
  const desk = setup();
  t.after(() => desk.close());
  return desk;
}

test('a reservation credential proves the appointment only and never moves custody', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const booked = bookAppointment(desk);
  assert.equal(booked.repeated, false);
  const token = verifyAppointment(booked.token, sampleKey);
  assert.equal(token.id, appointment.id);
  assert.equal(token.carrier, appointment.carrier);
  assert.equal(token.surveyId, returned.id);
  const view = desk.lookup(plan.id);
  assert.equal(view.loan.custodian, plan.host);
  assert.equal(view.loan.status, 'held');
  assert.equal(view.reservation?.status, 'active');
  assert.equal(view.reservation?.usable, true);
  assert.equal(view.reservation?.expired, false);
  assert.equal(view.handoff, null);
  assert.throws(() => verifyReceipt(booked.token, sampleKey), /wrong purpose/);
  const without = setup(':memory:');
  t.after(() => without.close());
  acceptArrival(without);
  without.intake.accept(encodeSurvey(returned));
  assert.throws(() => without.custody.issue(request), /pickup reservation is required/);
});

test('an arriving objection detains the item and blocks handoff while the original token stays verifiable', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const booked = bookAppointment(desk);
  const raised = desk.appointments.raise(objection);
  assert.equal(raised.repeated, false);
  assert.equal(raised.objection.state, 'open');
  const view = desk.lookup(plan.id);
  assert.equal(view.reservation?.status, 'detained');
  assert.equal(view.reservation?.usable, false);
  assert.equal(view.loan.custodian, plan.host);
  assert.equal(view.objections[0].id, objection.id);
  assert.ok(desk.appointments.appointmentToken(appointment.id).equals(booked.token));
  assert.doesNotThrow(() => verifyAppointment(booked.token, sampleKey));
  assert.throws(() => desk.custody.issue(request), /detained/);
  assert.deepEqual(desk.history(plan.id, 0, 20).map(event => event.action), [
    'loan-opened', 'arrival-recorded', 'return-measured', 'reservation-booked', 'objection-raised',
  ]);
});

test('resolving the objection reopens the appointment and allows the handoff once', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  bookAppointment(desk);
  desk.appointments.raise(objection);
  assert.throws(() => desk.custody.issue(request), /detained/);
  const settled = desk.appointments.resolve(resolution);
  assert.equal(settled.repeated, false);
  assert.equal(settled.objection.state, 'resolved');
  const view = desk.lookup(plan.id);
  assert.equal(view.reservation?.status, 'active');
  assert.equal(view.reservation?.usable, true);
  const issued = desk.custody.issue(request);
  assert.equal(issued.repeated, false);
  assert.equal(desk.lookup(plan.id).loan.custodian, plan.owner);
  assert.equal(desk.lookup(plan.id).reservation, null);
  assert.throws(() => desk.custody.issue({ ...request, id: 'HANDOFF-2' }), /outside the handoff stage/);
  assert.deepEqual(desk.history(plan.id, 0, 20).map(event => event.action), [
    'loan-opened', 'arrival-recorded', 'return-measured', 'reservation-booked', 'objection-raised',
    'objection-resolved', 'handoff-issued',
  ]);
});

test('an objection arriving before its reservation is retained and blocks the later booking until resolved', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(returned));
  const raised = desk.appointments.raise(objection);
  assert.equal(raised.objection.state, 'open');
  assert.equal(desk.lookup(plan.id).reservation, null);
  assert.throws(() => desk.appointments.book(appointment), /open objection/);
  assert.equal(desk.lookup(plan.id).reservation, null);
  desk.appointments.resolve(resolution);
  const booked = desk.appointments.book(appointment);
  assert.equal(booked.repeated, false);
  assert.equal(desk.lookup(plan.id).reservation?.status, 'active');
  assert.doesNotThrow(() => desk.custody.issue(request));
});

test('matching replays of every message are idempotent, including across the detention cycle', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const first = bookAppointment(desk);
  assert.deepEqual(desk.appointments.book(appointment), { token: first.token, repeated: true });
  const raised = desk.appointments.raise(objection);
  assert.deepEqual(desk.appointments.raise(objection).objection, raised.objection);
  assert.equal(desk.appointments.raise(objection).repeated, true);
  const settled = desk.appointments.resolve(resolution);
  assert.deepEqual(desk.appointments.resolve(resolution).objection, settled.objection);
  assert.equal(desk.appointments.resolve(resolution).repeated, true);
  const issued = desk.custody.issue(request);
  assert.deepEqual(desk.custody.issue(request), { receipt: issued.receipt, repeated: true });
  assert.equal(desk.history(plan.id, 0, 20).filter(event => event.action === 'handoff-issued').length, 1);
});

test('replayed messages with different bytes under the same id are rejected', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  bookAppointment(desk);
  assert.throws(() => desk.appointments.book({ ...appointment, seal: 'SEAL-99' }), /different appointment/);
  desk.appointments.raise(objection);
  assert.throws(() => desk.appointments.raise({ ...objection, evidence: '替换后的说法' }), /different statement/);
  desk.appointments.resolve(resolution);
  assert.throws(
    () => desk.appointments.resolve({ ...resolution, resolution: '另一种结论' }),
    /different resolution/,
  );
});

test('a second open reservation is refused while one is active, detained, or after delivery', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  bookAppointment(desk);
  assert.throws(() => desk.appointments.book({ ...appointment, id: 'PICKUP-2' }), /open pickup reservation/);
  desk.appointments.raise(objection);
  assert.throws(() => desk.appointments.book({ ...appointment, id: 'PICKUP-2' }), /open pickup reservation/);
  desk.appointments.resolve(resolution);
  desk.custody.issue(request);
  assert.throws(() => desk.appointments.book({ ...appointment, id: 'PICKUP-2' }), /reservation stage/);
});

test('an expired appointment cannot be treated as delivery, but re-booking after it is allowed', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(returned));
  desk.appointments.book({ ...appointment, issuedAt: 420, expiresAt: 480 });
  assert.throws(() => desk.custody.issue({ ...request, issuedAt: 490 }), /expired/);
  const view = desk.lookup(plan.id);
  assert.equal(view.reservation?.expired, true);
  assert.equal(view.reservation?.usable, false);
  assert.throws(() => desk.appointments.book({ ...appointment, id: 'PICKUP-2' }), /open pickup reservation/);
  desk.appointments.raise({ ...objection, raisedAt: 430 });
  desk.appointments.resolve({ ...resolution, resolvedAt: 440 });
  assert.throws(() => desk.custody.issue(request), /expired/);
});

test('newer return measurements release the old appointment so two delivery outcomes can never coexist', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  bookAppointment(desk);
  desk.appointments.raise(objection);
  const later = { ...returned, id: 'RET-2', observedAt: 460 };
  desk.intake.accept(encodeSurvey(later));
  const view = desk.lookup(plan.id);
  assert.equal(view.reservation, null);
  assert.equal(view.objections[0].state, 'open');
  assert.throws(() => desk.custody.issue({ ...request, surveyId: later.id, issuedAt: 480 }),
    /pickup reservation is required/);
  // The open objection targets the superseded RET-1 evidence, not the new RET-2 packet.
  desk.appointments.book({ ...appointment, surveyId: 'RET-2', id: 'PICKUP-2', issuedAt: 475, expiresAt: 900 });
  assert.equal(desk.lookup(plan.id).reservation?.status, 'active');
  assert.doesNotThrow(() => desk.custody.issue({ ...request, surveyId: 'RET-2', id: 'HANDOFF-2', issuedAt: 480 }));
  assert.equal(desk.lookup(plan.id).loan.status, 'returned');
  assert.deepEqual(desk.history(plan.id, 0, 20).filter(event => event.action === 'reservation-released').length, 1);
});

test('an open objection on the exact evidence blocks a reservation even after the appointment expired', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(returned));
  desk.appointments.raise(objection);
  assert.throws(() => desk.appointments.book(
    { ...appointment, id: 'PICKUP-2', issuedAt: 475, expiresAt: 900 },
  ), /open objection/);
  desk.appointments.resolve(resolution);
  assert.doesNotThrow(() => desk.appointments.book(
    { ...appointment, id: 'PICKUP-2', issuedAt: 475, expiresAt: 900 },
  ));
});

test('objections require the owning institution and cannot target a delivered loan', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  bookAppointment(desk);
  assert.throws(() => desk.appointments.raise({ ...objection, institution: 'HOST' }), /separate reviewer/);
  assert.throws(() => desk.appointments.raise({ ...objection, reviewer: 'METER-A' }), /separate reviewer/);
  assert.throws(() => desk.appointments.raise({ ...objection, raisedAt: 300 }), /predates the disputed/);
  assert.throws(() => desk.appointments.raise({ ...objection, surveyId: 'RET-NOPE' }), /not found/);
  desk.custody.issue(request);
  assert.throws(() => desk.appointments.raise({ ...objection, id: 'OBJECTION-2' }), /completed handoff/);
});

test('the reservation packet uses its own signed envelope kind and fails on tampering', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const booked = bookAppointment(desk);
  const { kind } = decodeEnvelope(booked.token.subarray(0, booked.token.length - 32), 'reservation');
  assert.equal(kind, 'reservation');
  const damaged = Buffer.from(booked.token);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => verifyAppointment(damaged, sampleKey), /could not be verified/);
  assert.throws(() => verifyAppointment(booked.token, Buffer.alloc(32)), /could not be verified/);
});

async function server(t: TestContext) {
  const desk = setup();
  const listener = createDeskServer(desk);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  t.after(async () => {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
    desk.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const get = (path: string) => fetch(url + path);
  const post = (path: string, data: unknown) => fetch(url + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  });
  return { desk, get, post };
}

test('HTTP exposes the reservation, objection and resolution flow with replay status codes', async t => {
  const app = await server(t);
  acceptArrival(app.desk);
  app.desk.intake.accept(encodeSurvey(returned));
  const first = await app.post('/reservations', appointment);
  assert.equal(first.status, 201);
  const token = Buffer.from(await first.arrayBuffer());
  const replay = await app.post('/reservations', appointment);
  assert.equal(replay.status, 200);
  assert.deepEqual(Buffer.from(await replay.arrayBuffer()), token);
  const stored = await app.get('/reservations/PICKUP-1/token');
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), token);
  const objected = await app.post('/objections', objection);
  assert.equal(objected.status, 201);
  assert.equal((await objected.json()).state, 'open');
  assert.equal(app.desk.lookup(plan.id).reservation?.status, 'detained');
  const blocked = await app.post('/handoffs', request);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /detained/);
  const settled = await app.post('/objections/OBJECTION-1/resolution', {
    resolvedAt: resolution.resolvedAt, resolution: resolution.resolution,
  });
  assert.equal(settled.status, 201);
  assert.equal((await settled.json()).state, 'resolved');
  const delivered = await app.post('/handoffs', request);
  assert.equal(delivered.status, 201);
  const receipt = Buffer.from(await delivered.arrayBuffer());
  assert.doesNotThrow(() => verifyReceipt(receipt, sampleKey));
});
