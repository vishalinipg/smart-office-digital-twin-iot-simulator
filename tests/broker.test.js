const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateTopicFilter,
  isValidTopicFilter,
  topicMatches,
  customTopicMatches,
  createBroker
} = require('../js/communication/simulated-broker.js');
const { createSimulationApp } = require('../js/main.js');
const { SENSOR_REGISTRY } = require('../js/config/sensors.js');

// ─── 1. MQTT-style topic filter validation & separate custom wildcards ───

test('validateTopicFilter accepts valid MQTT-style filters including literal empty levels', () => {
  const valid = [
    '#',
    '+',
    'office/zone-a/temp',
    'office/+/temp',
    'office/#',
    'office/zone-a/#',
    '+/+',
    'office/',        // trailing empty level (literal, not prefix)
    '/office',        // leading empty level
    'office//temp',   // empty intermediate level
    'office/+/+'
  ];
  for (const f of valid) {
    assert.equal(isValidTopicFilter(f), true, `Expected valid filter: "${f}"`);
    assert.equal(validateTopicFilter(f).reason, null);
  }
});

test('validateTopicFilter rejects invalid MQTT-style filters and custom wildcards', () => {
  const invalid = [
    '',
    null,
    undefined,
    123,
    '*',                  // custom wildcard, not valid MQTT
    'office/*/temp',      // custom wildcard
    'office/#/temp',      // # not final level
    'office/##',          // # not occupying entire level
    'office/zone#',       // # mixed with text
    'office/#extra',      // # mixed with text
    'office/zone+/temp',  // + mixed with text
    'office/+zone/temp',  // + mixed with text
    '++',                 // + mixed with +
    'office/zone\0a'      // null character
  ];
  for (const f of invalid) {
    assert.equal(isValidTopicFilter(f), false, `Expected invalid filter: ${JSON.stringify(f)}`);
  }
});

test('topicMatches enforces strict MQTT-style rules and empty topic levels', () => {
  assert.equal(topicMatches('office/zone-a/temp', 'office/zone-a/temp'), true);
  assert.equal(topicMatches('office/+/temp', 'office/zone-b/temp'), true);
  assert.equal(topicMatches('office/+/temp', 'office/zone-b/co2'), false);
  assert.equal(topicMatches('office/#', 'office/zone-e/temp'), true);
  assert.equal(topicMatches('office/zone-a/#', 'office/zone-a'), true); // parent match
  assert.equal(topicMatches('energy/#', 'office/zone-a/temp'), false);

  // Empty topic levels match literally, NOT as prefix wildcards
  assert.equal(topicMatches('security/', 'security/rfid/server'), false);
  assert.equal(topicMatches('security/', 'security/'), true);
  assert.equal(topicMatches('/office', '/office'), true);
  assert.equal(topicMatches('/office', 'office'), false);
  assert.equal(topicMatches('office//temp', 'office//temp'), true);
  assert.equal(topicMatches('office//temp', 'office/a/temp'), false);
  assert.equal(topicMatches('office/+/temp', 'office//temp'), true);
  assert.equal(topicMatches('office/+/temp', 'office/temp'), false);

  // Custom wildcards live strictly in customTopicMatches
  assert.equal(topicMatches('*', 'office/zone-a/temp'), false);
  assert.equal(customTopicMatches('*', 'office/zone-a/temp'), true);
  assert.equal(customTopicMatches('security/', 'security/rfid/server'), true);
});

test('broker.subscribe rejects invalid MQTT-style filters and allows explicit custom mode', () => {
  const broker = createBroker();
  assert.throws(() => broker.subscribe('bad1', 'office/#/temp', () => {}), TypeError);
  assert.throws(() => broker.subscribe('bad2', 'office/zone+/temp', () => {}), TypeError);
  assert.throws(() => broker.subscribe('bad3', '', () => {}), TypeError);
  assert.throws(() => broker.subscribe('bad4', '*', () => {}), TypeError);
  assert.throws(() => broker.subscribe('bad5', 'office/temp', 'not-a-function'), TypeError);
  assert.equal(broker.getStats().subscriberCount, 0);

  // Opt-in custom mode works separately
  const received = [];
  broker.subscribe('custom-prefix', 'security/', (msg) => received.push(msg.topic), { matchMode: 'custom' });
  broker.publish('security/rfid/server', 'LOCKED', { zone: 'E', qos: 1 });
  assert.deepEqual(received, ['security/rfid/server']);
});

// ─── 2. Separate packet loss and PUBACK loss + retries ───

test('Packet loss drops QoS 1 message BEFORE subscribers and queues for retry', () => {
  const broker = createBroker();
  const received = [];
  broker.subscribe('telemetry-store', 'office/#', (msg) => received.push(msg));

  const m1 = broker.publish('office/zone-a/temp', '23.1°C', { zone: 'A', qos: 1, dropPacket: true });
  assert.equal(m1.dropped, true);
  assert.equal(m1.delivered, false);
  assert.equal(m1.acked, false);
  assert.equal(received.length, 0);

  const statsAfterDrop = broker.getStats();
  assert.equal(statsAfterDrop.packetLossCount, 1);
  assert.equal(statsAfterDrop.ackLossCount, 0);
  assert.equal(statsAfterDrop.deliveredCount, 0);
  assert.equal(statsAfterDrop.pendingCount, 1);

  // QoS 0 dropped packet is not queued for retry
  const m0 = broker.publish('office/zone-a/lux', '300lx', { zone: 'A', qos: 0, dropPacket: true });
  assert.equal(m0.dropped, true);
  assert.equal(broker.getStats().packetLossCount, 2);
  assert.equal(broker.getStats().pendingCount, 1);

  // Recovery delivers the previously dropped QoS 1 packet for the first time
  const recovered = broker.processRetries(false);
  assert.equal(recovered, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].packetId, m1.packetId);
  assert.equal(received[0].dup, true); // retransmission flag set
  assert.equal(broker.getStats().firstDeliveries, 1);
  assert.equal(broker.getStats().duplicateDeliveries, 0);
  assert.equal(broker.getStats().pendingCount, 0);
});

test('packetDropProb triggers packet loss before subscriber delivery', () => {
  const broker = createBroker({ networkRng: () => 0.1 });
  const received = [];
  broker.subscribe('s1', 'office/#', (m) => received.push(m));

  const res = broker.publish('office/zone-a/temp', '22°C', { qos: 1, packetDropProb: 0.5 });
  assert.equal(res.dropped, true);
  assert.equal(received.length, 0);
  assert.equal(broker.getStats().packetLossCount, 1);
  assert.equal(broker.getStats().ackLossCount, 0);
});

test('Lost PUBACK delivers to subscribers, tracks ackLossCount separately, and queues retry', () => {
  const broker = createBroker();
  const received = [];
  broker.subscribe('telemetry-store', 'office/#', (msg) => received.push(msg));

  const m1 = broker.publish('office/zone-b/co2', '580 ppm', { zone: 'B', qos: 1, dropAck: true });
  assert.equal(m1.dropped, false);
  assert.equal(m1.delivered, true);
  assert.equal(m1.ackLost, true);
  assert.equal(m1.acked, false);
  assert.equal(received.length, 1);

  const stats = broker.getStats();
  assert.equal(stats.packetLossCount, 0);
  assert.equal(stats.ackLossCount, 1);
  assert.equal(stats.deliveredCount, 1);
  assert.equal(stats.firstDeliveries, 1);
  assert.equal(stats.duplicateDeliveries, 0);
  assert.equal(stats.pendingCount, 1);

  // Recovery republishes with dup=true and same packetId
  const recovered = broker.processRetries(false);
  assert.equal(recovered, 1);
  assert.equal(broker.getStats().pendingCount, 0);
  assert.equal(broker.getStats().acked, 1);
  assert.equal(broker.getStats().deliveredCount, 2);
  assert.equal(broker.getStats().firstDeliveries, 1);
  assert.equal(broker.getStats().duplicateDeliveries, 1);
  // Idempotent default skipped re-invoking handler
  assert.equal(received.length, 1);
});

test('processRetries keeps pending packets if retry attempt itself suffers packet/ACK loss', () => {
  const broker = createBroker();
  let calls = 0;
  broker.subscribe('s1', 'office/#', () => { calls++; });

  broker.publish('office/zone-a/temp', '24°C', { qos: 1, dropPacket: true });
  assert.equal(calls, 0);

  // Retry fails again with dropPacket: true
  const rec1 = broker.processRetries({ dropPacket: true });
  assert.equal(rec1, 0);
  assert.equal(calls, 0);
  assert.equal(broker.getStats().packetLossCount, 2);
  assert.equal(broker.getStats().pendingCount, 1);

  // Retry delivers but ACK drops
  const rec2 = broker.processRetries({ dropAck: true });
  assert.equal(rec2, 0);
  assert.equal(calls, 1);
  assert.equal(broker.getStats().ackLossCount, 1);
  assert.equal(broker.getStats().pendingCount, 1);

  // Final recovery ACKs cleanly; idempotent consumer avoids repeat side effect
  const rec3 = broker.processRetries(false);
  assert.equal(rec3, 1);
  assert.equal(calls, 1);
  assert.equal(broker.getStats().pendingCount, 0);
  assert.equal(broker.getStats().duplicateDeliveries, 1);
});

// ─── 3. Idempotency clarity ───

test('Non-idempotent subscriber receives duplicate deliveries with isDuplicate & alreadyProcessed meta', () => {
  const broker = createBroker();
  const events = [];
  broker.subscribe('raw-logger', 'security/#', (msg, meta) => {
    events.push({ id: msg.packetId, dup: msg.dup, isDup: meta.isDuplicate, already: meta.alreadyProcessed });
  }, { idempotent: false });

  const m1 = broker.publish('security/rfid/server', 'DENIED', { zone: 'E', qos: 1, dropAck: true });
  broker.processRetries(false);

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { id: m1.packetId, dup: false, isDup: false, already: false });
  assert.deepEqual(events[1], { id: m1.packetId, dup: true, isDup: true, already: true });
  const stats = broker.getStats();
  assert.equal(stats.deliveredCount, 2);
  assert.equal(stats.firstDeliveries, 1);
  assert.equal(stats.duplicateDeliveries, 1);
});

test('Idempotent consumer skips duplicate handler execution while keeping delivery counters distinct', () => {
  const broker = createBroker();
  let sideEffects = 0;
  broker.subscribe('security-audit', 'security/#', () => { sideEffects++; }, { idempotent: true });

  broker.publish('security/rfid/server', 'DENIED', { zone: 'E', qos: 1, dropAck: true });
  assert.equal(sideEffects, 1);

  broker.processRetries(false);
  assert.equal(sideEffects, 1);
  const stats = broker.getStats();
  assert.equal(stats.deliveredCount, 2);
  assert.equal(stats.firstDeliveries, 1);
  assert.equal(stats.duplicateDeliveries, 1);
});

// ─── 4. Subscriber exception isolation ───

test('Throwing subscriber does not block other subscribers and error is tracked visibly', () => {
  const captured = [];
  const broker = createBroker({
    onSubscriberError: (err, sub, msg) => captured.push({ id: sub.consumerId, packetId: msg.packetId, msg: err.message })
  });

  const good1 = [];
  const good2 = [];
  let badAttempts = 0;

  broker.subscribe('good-first', 'office/#', (m) => good1.push(m.packetId));
  const badSub = broker.subscribe('flaky', 'office/#', () => {
    badAttempts++;
    if (badAttempts === 1) throw new Error('boom-handler');
  });
  broker.subscribe('good-last', 'office/#', (m) => good2.push(m.packetId));

  const m1 = broker.publish('office/zone-a/temp', '23°C', { qos: 1, dropAck: true });
  assert.deepEqual(good1, [m1.packetId]);
  assert.deepEqual(good2, [m1.packetId]);
  assert.equal(badSub.errorCount, 1);
  assert.equal(broker.getStats().subscriberErrors, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].id, 'flaky');
  assert.equal(captured[0].msg, 'boom-handler');
  assert.equal(broker.getRecentErrors()[0].message, 'boom-handler');

  // Retry: good subscribers ignore duplicate, failed subscriber retries & succeeds
  broker.processRetries(false);
  assert.deepEqual(good1, [m1.packetId]);
  assert.deepEqual(good2, [m1.packetId]);
  assert.equal(badAttempts, 2);
  assert.equal(broker.getStats().subscriberErrors, 1);
});

// ─── 5. Queue overflow policies, maxRetries & recovery ───

test('drop-newest policy rejects excess pending messages explicitly and recovers retained ones', () => {
  const broker = createBroker({ maxQueueSize: 50, overflowPolicy: 'drop-newest' });
  const received = [];
  broker.subscribe('store', 'office/#', (m) => received.push(m.packetId));

  for (let i = 0; i < 80; i++) {
    broker.publish('office/zone-b/co2', `${500 + i}ppm`, { zone: 'B', qos: 1, dropPacket: true });
  }

  const mid = broker.getStats();
  assert.equal(mid.pendingCount, 50);
  assert.equal(mid.queueOverflowCount, 30);
  assert.equal(mid.droppedRetryCount, 0);
  assert.equal(mid.droppedCount, 30);

  const recovered = broker.processRetries(false);
  assert.equal(recovered, 50);
  assert.equal(received.length, 50);
  assert.equal(received[0], 1);
  assert.equal(received[49], 50);
  assert.equal(broker.getStats().pendingCount, 0);
});

test('drop-oldest policy evicts oldest retry entries and separates overflow vs droppedRetryCount', () => {
  const broker = createBroker({ maxQueueSize: 50, overflowPolicy: 'drop-oldest' });
  const received = [];
  broker.subscribe('store', 'office/#', (m) => received.push(m.packetId));

  for (let i = 0; i < 80; i++) {
    broker.publish('office/zone-b/co2', `${500 + i}ppm`, { zone: 'B', qos: 1, dropPacket: true });
  }

  const mid = broker.getStats();
  assert.equal(mid.pendingCount, 50);
  assert.equal(mid.queueOverflowCount, 30);
  assert.equal(mid.droppedRetryCount, 30);
  assert.equal(mid.droppedCount, 30);

  const recovered = broker.processRetries(false);
  assert.equal(recovered, 50);
  assert.equal(received[0], 31);
  assert.equal(received[49], 80);
});

test('maxRetries evicts unrecoverable pending entries and tracks droppedRetryCount', () => {
  const broker = createBroker({ maxRetries: 2 });
  broker.publish('office/zone-a/temp', '22°C', { qos: 1, dropAck: true });

  broker.processRetries(true); // retry 1
  assert.equal(broker.getStats().pendingCount, 1);
  broker.processRetries(true); // retry 2
  assert.equal(broker.getStats().pendingCount, 1);
  broker.processRetries(true); // exceeds maxRetries -> evicted

  const stats = broker.getStats();
  assert.equal(stats.pendingCount, 0);
  assert.equal(stats.droppedRetryCount, 1);
  assert.equal(stats.queueOverflowCount, 0);
  assert.equal(stats.droppedCount, 1);
});

test('Default finite queue retains 200 pending QoS 1 messages during outage and recovers all', () => {
  const broker = createBroker();
  const uniqueIds = new Set();
  broker.subscribe('telemetry-store', 'office/#', (msg) => uniqueIds.add(msg.packetId), { idempotent: true });

  for (let i = 0; i < 200; i++) {
    broker.publish('office/zone-a/temp', `${22 + (i % 3)}°C`, { zone: 'A', qos: 1, dropAck: true });
  }

  assert.equal(broker.pendingAcks.length, 200);
  assert.equal(broker.getStats().queueOverflowCount, 0);
  assert.equal(broker.getStats().droppedCount, 0);

  const recovered = broker.processRetries(false);
  assert.equal(recovered, 200);
  assert.equal(broker.pendingAcks.length, 0);
  assert.equal(uniqueIds.size, 200);
  assert.equal(broker.getStats().firstDeliveries, 200);
  assert.equal(broker.getStats().duplicateDeliveries, 200);
});

// ─── 6. Long-running deduplication cleanup ───

test('Deduplication state stays bounded after completed transactions while preserving in-flight IDs', () => {
  const broker = createBroker({ maxDedupSize: 100 });
  let inFlightCalls = 0;
  const sub = broker.subscribe('telemetry-store', 'office/#', (msg) => {
    if (msg.packetId === 1) inFlightCalls++;
  }, { idempotent: true });

  // Hold 1 in-flight packet awaiting retry
  const inFlight = broker.publish('office/zone-e/temp', '40°C', { zone: 'E', qos: 1, dropAck: true });
  assert.equal(inFlightCalls, 1);

  // Publish 2,000 completed messages
  for (let i = 0; i < 2000; i++) {
    broker.publish('office/zone-a/temp', `${22 + (i % 5)}°C`, { zone: 'A', qos: 1 });
  }

  const stats = broker.getStats();
  assert.equal(stats.inFlightDedupSize, 1);
  assert.ok(stats.completedDedupSize <= 100, `Expected completed dedup <= 100, got ${stats.completedDedupSize}`);
  // Bounded to maxDedupSize completed entries + 1 protected in-flight entry
  assert.ok(sub.processedIds.size <= 101, `Expected subscriber processedIds <= 101, got ${sub.processedIds.size}`);
  assert.ok(stats.dedupEvictedCount > 0);

  // Confirm in-flight message is still detected as duplicate and side effect is not repeated
  const recovered = broker.processRetries(false);
  assert.equal(recovered, 1);
  assert.equal(inFlightCalls, 1);
  assert.equal(broker.getStats().duplicateDeliveries, 1);
  assert.equal(broker.getStats().inFlightDedupSize, 0);
  assert.equal(broker.pendingAcks.length, 0);
  assert.equal(inFlight.packetId, 1);
});

// ─── 7. Reset behaviour ───

test('reset clears all counters, queues, dedup sets, and error logs while preserving subscribers', () => {
  const broker = createBroker();
  broker.subscribe('good', 'office/#', () => {});
  broker.subscribe('bad', 'office/#', () => { throw new Error('fail'); });

  broker.publish('office/zone-a/temp', '22°C', { qos: 1, dropPacket: true });
  broker.publish('office/zone-a/temp', '23°C', { qos: 1, dropAck: true });
  broker.publish('office/zone-a/temp', '24°C', { qos: 1 });

  broker.reset();
  const stats = broker.getStats();
  assert.equal(stats.subscriberCount, 2);
  assert.equal(stats.published, 0);
  assert.equal(stats.acked, 0);
  assert.equal(stats.retried, 0);
  assert.equal(stats.packetLossCount, 0);
  assert.equal(stats.ackLossCount, 0);
  assert.equal(stats.droppedCount, 0);
  assert.equal(stats.queueOverflowCount, 0);
  assert.equal(stats.droppedRetryCount, 0);
  assert.equal(stats.pendingCount, 0);
  assert.equal(stats.deliveredCount, 0);
  assert.equal(stats.firstDeliveries, 0);
  assert.equal(stats.duplicateDeliveries, 0);
  assert.equal(stats.subscriberErrors, 0);
  assert.equal(stats.dedupSize, 0);
  assert.equal(stats.dedupEvictedCount, 0);
  assert.equal(broker.getRecentErrors().length, 0);
  assert.equal(broker.subscribers[0].receivedCount, 0);
  assert.equal(broker.subscribers[1].errorCount, 0);
});

// ─── 8. End-to-end integration with main simulation app ───

test('Simulation tick publishes telemetry for all 36 registered endpoints cleanly', () => {
  const app = createSimulationApp({ headless: true });
  const before = app.broker.getStats().published;
  app.runSimulationTick(true, false);
  const stats = app.broker.getStats();

  assert.equal(SENSOR_REGISTRY.length, 36);
  assert.equal(stats.subscriberCount, 4);
  assert.ok(stats.published - before >= 36);
  assert.ok(stats.firstDeliveries >= 36);
  assert.equal(stats.packetLossCount, 0);
  assert.equal(stats.ackLossCount, 0);
  assert.equal(stats.subscriberErrors, 0);
  assert.ok('office/zone-a/temp' in app.S.brokerInbox);
  assert.ok('energy/main/power' in app.S.brokerInbox);
});
