(function (global) {
  'use strict';

  const DEFAULT_MAX_QUEUE_SIZE = 1000;
  const DEFAULT_MAX_DEDUP_SIZE = 500;
  const DEFAULT_MAX_ERROR_LOG = 50;

  /**
   * Validates an MQTT-style topic filter without custom extensions (`*` or trailing-`/` prefix).
   * Rules enforced:
   * - Filter must be a non-empty string with no null character (`\0`).
   * - `*` is rejected in MQTT-style mode (use `{ matchMode: 'custom' }` for custom `*` wildcards).
   * - `#` (multi-level wildcard) may appear only as the entire final level.
   * - `+` (single-level wildcard) must occupy an entire level by itself.
   * - Empty topic levels (leading `/`, trailing `/`, or `//`) are structurally valid levels
   *   matching only empty-string topic levels literally (not prefix matching).
   *
   * @param {string} filter
   * @returns {{ valid: boolean, reason: string | null }}
   */
  function validateTopicFilter(filter) {
    if (typeof filter !== 'string' || filter.length === 0) {
      return { valid: false, reason: 'EMPTY_OR_NON_STRING_FILTER' };
    }
    if (filter.indexOf('\0') !== -1) {
      return { valid: false, reason: 'NULL_CHARACTER_NOT_ALLOWED' };
    }
    if (filter.indexOf('*') !== -1) {
      return { valid: false, reason: 'CUSTOM_WILDCARD_NOT_ALLOWED_IN_MQTT_MODE' };
    }
    const levels = filter.split('/');
    for (let i = 0; i < levels.length; i++) {
      const level = levels[i];
      if (level.indexOf('#') !== -1) {
        if (level !== '#') {
          return { valid: false, reason: 'HASH_MUST_OCCUPY_ENTIRE_LEVEL' };
        }
        if (i !== levels.length - 1) {
          return { valid: false, reason: 'HASH_MUST_BE_FINAL_LEVEL' };
        }
      }
      if (level.indexOf('+') !== -1 && level !== '+') {
        return { valid: false, reason: 'PLUS_MUST_OCCUPY_ENTIRE_LEVEL' };
      }
    }
    return { valid: true, reason: null };
  }

  function isValidTopicFilter(filter) {
    return validateTopicFilter(filter).valid;
  }

  /**
   * Strict MQTT-style topic matching (`+` single-level, `#` final multi-level including parent).
   * Does NOT apply custom `*` or trailing-`/` prefix wildcards.
   */
  function topicMatches(filter, topic) {
    if (!isValidTopicFilter(filter)) return false;
    if (typeof topic !== 'string' || topic.length === 0 || topic.indexOf('\0') !== -1) {
      return false;
    }
    if (filter === '#' || filter === topic) return true;
    const fParts = filter.split('/');
    const tParts = topic.split('/');
    for (let i = 0; i < fParts.length; i++) {
      const fp = fParts[i];
      if (fp === '#') {
        return true; // matches zero or more remaining levels
      }
      if (i >= tParts.length) return false;
      if (fp !== '+' && fp !== tParts[i]) return false;
    }
    return fParts.length === tParts.length;
  }

  /**
   * Legacy/custom wildcard helper kept intentionally separate from strict MQTT-style matching.
   * Supports `*` (match all) and trailing-`/` prefix matching (e.g. `security/`).
   */
  function customTopicMatches(filter, topic) {
    if (typeof filter !== 'string' || filter.length === 0) return false;
    if (typeof topic !== 'string' || topic.length === 0 || topic.indexOf('\0') !== -1) {
      return false;
    }
    if (filter === '*') return true;
    if (filter.endsWith('/')) return topic.startsWith(filter);
    return topicMatches(filter, topic);
  }

  function pruneSetFifo(set, maxSize, protectedSet) {
    let evicted = 0;
    if (set.size <= maxSize) return 0;
    for (const id of set) {
      if (set.size <= maxSize) break;
      if (protectedSet && protectedSet.has(id)) continue;
      set.delete(id);
      evicted++;
    }
    return evicted;
  }

  /**
   * Creates an in-browser Pub/Sub broker simulating MQTT-style QoS 1 semantics.
   * Note: This is NOT a full MQTT protocol implementation (no TCP framing, broker sessions,
   * keep-alive, WILL messages, or retained messages).
   *
   * Options:
   * - networkRng: () => number in [0, 1) for probabilistic packet/ACK loss
   * - onVisualPacket: (zone, acked, dup) => void
   * - onSubscriberError: (err, subscriber, msg) => void
   * - maxQueueSize: finite pending QoS 1 retry queue capacity (default 1000)
   * - overflowPolicy: 'drop-newest' (default) | 'drop-oldest'
   * - maxRetries: optional max retry attempts per pending packet before eviction (default Infinity)
   * - maxDedupSize: max completed packet IDs retained per broker/subscriber (default 500)
   */
  function createBroker(options = {}) {
    const networkRng = typeof options.networkRng === 'function' ? options.networkRng : (() => 0.99);
    const onVisualPacket = typeof options.onVisualPacket === 'function' ? options.onVisualPacket : null;
    const onSubscriberError = typeof options.onSubscriberError === 'function' ? options.onSubscriberError : null;

    const maxQueueSize =
      typeof options.maxQueueSize === 'number' && Number.isFinite(options.maxQueueSize) && options.maxQueueSize > 0
        ? Math.floor(options.maxQueueSize)
        : DEFAULT_MAX_QUEUE_SIZE;
    const overflowPolicy = options.overflowPolicy === 'drop-oldest' ? 'drop-oldest' : 'drop-newest';
    const maxRetries =
      typeof options.maxRetries === 'number' && options.maxRetries >= 0
        ? options.maxRetries
        : Infinity;
    const maxDedupSize =
      typeof options.maxDedupSize === 'number' && Number.isFinite(options.maxDedupSize) && options.maxDedupSize > 0
        ? Math.floor(options.maxDedupSize)
        : DEFAULT_MAX_DEDUP_SIZE;

    const subscribers = [];
    const pendingAcks = [];
    const inFlightPacketIds = new Set();
    const completedPacketIds = new Set();
    const recentSubscriberErrors = [];

    function markCompleted(packetId) {
      inFlightPacketIds.delete(packetId);
      completedPacketIds.delete(packetId); // refresh recency
      completedPacketIds.add(packetId);
      broker.dedupEvictedCount += pruneSetFifo(completedPacketIds, maxDedupSize);
    }

    function enqueuePending(entry) {
      if (pendingAcks.some(p => p.packetId === entry.packetId)) {
        return true;
      }
      if (pendingAcks.length >= maxQueueSize) {
        broker.queueOverflowCount++;
        if (overflowPolicy === 'drop-oldest') {
          const evicted = pendingAcks.shift();
          inFlightPacketIds.delete(evicted.packetId);
          broker.droppedRetryCount++;
          broker.droppedCount++;
          pendingAcks.push(entry);
          inFlightPacketIds.add(entry.packetId);
          return true;
        }
        // 'drop-newest': reject incoming packet from retry queue explicitly
        broker.droppedCount++;
        return false;
      }
      pendingAcks.push(entry);
      inFlightPacketIds.add(entry.packetId);
      return true;
    }

    const broker = {
      nextPacketId: 1,
      published: 0,
      acked: 0,
      retried: 0,
      packetLossCount: 0,
      ackLossCount: 0,
      droppedCount: 0,
      queueOverflowCount: 0,
      droppedRetryCount: 0,
      deliveredCount: 0,
      firstDeliveries: 0,
      duplicateDeliveries: 0,
      subscriberErrors: 0,
      dedupEvictedCount: 0,
      lastTickMsgs: 0,
      maxQueueSize,
      overflowPolicy,
      maxDedupSize,
      get subscribers() { return subscribers; },
      get pendingAcks() { return pendingAcks; },

      /**
       * Registers a subscriber.
       *
       * Topic validation:
       * - Default (`matchMode: 'mqtt'`): strictly validates filter with `validateTopicFilter`
       *   and throws TypeError on invalid filters.
       * - Opt-in (`matchMode: 'custom'`): accepts `*` or trailing-`/` prefix matching.
       *
       * Idempotency contract:
       * - `idempotent: true` (default): duplicate deliveries of an already-processed packetId
       *   do NOT re-invoke `handler`. Counters (`receivedCount`, `duplicateCount`,
       *   `deliveredCount`, `duplicateDeliveries`) still increment for visibility.
       * - `idempotent: false`: duplicate deliveries DO invoke `handler` with
       *   `meta = { consumerId, isDuplicate: true, alreadyProcessed: true }`.
       */
      subscribe(consumerId, topicFilter, handler, subOpts = {}) {
        if (typeof consumerId === 'function') {
          subOpts = topicFilter || {};
          handler = consumerId;
          consumerId = `consumer-${subscribers.length + 1}`;
          topicFilter = '#';
        } else if (typeof topicFilter === 'function') {
          subOpts = handler || {};
          handler = topicFilter;
          topicFilter = consumerId;
          consumerId = `consumer-${subscribers.length + 1}`;
        }
        if (typeof handler !== 'function') {
          throw new TypeError('Subscriber handler must be a function');
        }
        const matchMode = subOpts.matchMode === 'custom' ? 'custom' : 'mqtt';
        if (matchMode === 'mqtt') {
          const check = validateTopicFilter(topicFilter);
          if (!check.valid) {
            throw new TypeError(`Invalid MQTT-style topic filter "${topicFilter}": ${check.reason}`);
          }
        } else if (typeof topicFilter !== 'string' || topicFilter.length === 0) {
          throw new TypeError(`Invalid custom topic filter "${topicFilter}": EMPTY_OR_NON_STRING_FILTER`);
        }

        const entry = {
          consumerId,
          topicFilter,
          matchMode,
          handler,
          idempotent: subOpts.idempotent !== false,
          processedIds: new Set(),
          receivedCount: 0,
          uniqueCount: 0,
          duplicateCount: 0,
          errorCount: 0
        };
        subscribers.push(entry);
        return entry;
      },

      publish(topic, payload, opts = {}) {
        const zone = opts.zone || 'A';
        const qos = opts.qos !== undefined ? opts.qos : 1;
        const dup = !!opts.dup;
        const dropPacket = !!opts.dropPacket || (opts.packetDropProb > 0 && networkRng() < opts.packetDropProb);
        const dropAck = !dropPacket && (!!opts.dropAck || (opts.ackDropProb > 0 && networkRng() < opts.ackDropProb));
        const packetId = opts.existingPacketId || this.nextPacketId++;

        this.published++;
        this.lastTickMsgs++;

        const isBrokerDup = inFlightPacketIds.has(packetId) || completedPacketIds.has(packetId);
        const msg = {
          packetId,
          topic,
          payload,
          zone,
          qos,
          dup,
          delivered: false,
          dropped: false,
          ackLost: false,
          acked: false,
          retries: opts.retries || 0
        };

        // 1. Packet loss BEFORE subscriber delivery
        if (dropPacket) {
          this.packetLossCount++;
          msg.dropped = true;
          if (qos === 1) {
            enqueuePending({ packetId, topic, payload, zone, qos, retries: opts.retries || 0 });
          }
          if (onVisualPacket) onVisualPacket(zone, false, dup);
          return msg;
        }

        // 2. Deliver to matching subscribers with per-subscriber exception isolation
        msg.delivered = true;
        for (let i = 0; i < subscribers.length; i++) {
          const sub = subscribers[i];
          const matched = sub.matchMode === 'custom'
            ? customTopicMatches(sub.topicFilter, topic)
            : topicMatches(sub.topicFilter, topic);
          if (!matched) continue;

          sub.receivedCount++;
          this.deliveredCount++;

          const alreadyProcessed = sub.processedIds.has(packetId);
          if (alreadyProcessed) {
            sub.duplicateCount++;
            this.duplicateDeliveries++;
            if (!sub.idempotent) {
              try {
                sub.handler(msg, { consumerId: sub.consumerId, isDuplicate: true, alreadyProcessed: true });
              } catch (err) {
                sub.errorCount++;
                this.subscriberErrors++;
                recentSubscriberErrors.push({
                  consumerId: sub.consumerId,
                  packetId,
                  topic,
                  message: err && err.message ? err.message : String(err)
                });
                if (recentSubscriberErrors.length > DEFAULT_MAX_ERROR_LOG) recentSubscriberErrors.shift();
                if (onSubscriberError) onSubscriberError(err, sub, msg);
              }
            }
          } else {
            sub.uniqueCount++;
            this.firstDeliveries++;
            let succeeded = false;
            try {
              sub.handler(msg, { consumerId: sub.consumerId, isDuplicate: isBrokerDup && dup, alreadyProcessed: false });
              succeeded = true;
            } catch (err) {
              sub.errorCount++;
              this.subscriberErrors++;
              recentSubscriberErrors.push({
                consumerId: sub.consumerId,
                packetId,
                topic,
                message: err && err.message ? err.message : String(err)
              });
              if (recentSubscriberErrors.length > DEFAULT_MAX_ERROR_LOG) recentSubscriberErrors.shift();
              if (onSubscriberError) onSubscriberError(err, sub, msg);
            }
            if (succeeded) {
              sub.processedIds.add(packetId);
              this.dedupEvictedCount += pruneSetFifo(sub.processedIds, maxDedupSize, inFlightPacketIds);
            }
          }
        }

        // 3. QoS 1 acknowledgement / retry queue lifecycle
        if (qos === 1) {
          if (dropAck) {
            this.ackLossCount++;
            msg.ackLost = true;
            enqueuePending({ packetId, topic, payload, zone, qos, retries: opts.retries || 0 });
          } else {
            msg.acked = true;
            this.acked++;
            markCompleted(packetId);
          }
        }

        if (onVisualPacket) onVisualPacket(zone, msg.acked || qos === 0, dup);
        return msg;
      },

      /**
       * Processes pending QoS 1 retries.
       * Accepts either boolean `dropAck` (legacy signature) or `{ dropPacket, dropAck, packetDropProb, ackDropProb }`.
       * Returns number of pending messages successfully acknowledged during this pass.
       */
      processRetries(retryOpts = false) {
        if (!pendingAcks.length) return 0;
        const holdOnly = retryOpts === true;
        const cfg = typeof retryOpts === 'object' && retryOpts !== null
          ? retryOpts
          : { dropAck: !!retryOpts, dropPacket: false };

        if (holdOnly) {
          for (let i = pendingAcks.length - 1; i >= 0; i--) {
            const p = pendingAcks[i];
            p.retries++;
            if (p.retries > maxRetries) {
              pendingAcks.splice(i, 1);
              inFlightPacketIds.delete(p.packetId);
              this.droppedRetryCount++;
              this.droppedCount++;
              continue;
            }
            this.retried++;
            this.lastTickMsgs++;
          }
          return 0;
        }

        const toRepublish = pendingAcks.splice(0, pendingAcks.length);
        let recovered = 0;
        for (let i = 0; i < toRepublish.length; i++) {
          const p = toRepublish[i];
          p.retries++;
          if (p.retries > maxRetries) {
            inFlightPacketIds.delete(p.packetId);
            this.droppedRetryCount++;
            this.droppedCount++;
            continue;
          }
          this.retried++;
          inFlightPacketIds.delete(p.packetId); // re-added if retry fails again
          const res = this.publish(p.topic, p.payload, {
            zone: p.zone,
            qos: p.qos,
            dup: true,
            existingPacketId: p.packetId,
            retries: p.retries,
            dropPacket: !!cfg.dropPacket,
            dropAck: !!cfg.dropAck,
            packetDropProb: cfg.packetDropProb || 0,
            ackDropProb: cfg.ackDropProb || 0
          });
          if (res.acked) recovered++;
        }
        return recovered;
      },

      getRecentErrors() {
        return recentSubscriberErrors.slice();
      },

      getStats() {
        return {
          subscriberCount: subscribers.length,
          published: this.published,
          acked: this.acked,
          retried: this.retried,
          packetLossCount: this.packetLossCount,
          ackLossCount: this.ackLossCount,
          droppedCount: this.droppedCount,
          queueOverflowCount: this.queueOverflowCount,
          droppedRetryCount: this.droppedRetryCount,
          pendingCount: pendingAcks.length,
          deliveredCount: this.deliveredCount,
          firstDeliveries: this.firstDeliveries,
          duplicateDeliveries: this.duplicateDeliveries,
          subscriberErrors: this.subscriberErrors,
          dedupSize: inFlightPacketIds.size + completedPacketIds.size,
          inFlightDedupSize: inFlightPacketIds.size,
          completedDedupSize: completedPacketIds.size,
          dedupEvictedCount: this.dedupEvictedCount,
          lastTickMsgs: this.lastTickMsgs
        };
      },

      reset() {
        this.nextPacketId = 1;
        this.published = 0;
        this.acked = 0;
        this.retried = 0;
        this.packetLossCount = 0;
        this.ackLossCount = 0;
        this.droppedCount = 0;
        this.queueOverflowCount = 0;
        this.droppedRetryCount = 0;
        this.deliveredCount = 0;
        this.firstDeliveries = 0;
        this.duplicateDeliveries = 0;
        this.subscriberErrors = 0;
        this.dedupEvictedCount = 0;
        this.lastTickMsgs = 0;
        pendingAcks.length = 0;
        inFlightPacketIds.clear();
        completedPacketIds.clear();
        recentSubscriberErrors.length = 0;
        for (let i = 0; i < subscribers.length; i++) {
          subscribers[i].receivedCount = 0;
          subscribers[i].uniqueCount = 0;
          subscribers[i].duplicateCount = 0;
          subscribers[i].errorCount = 0;
          subscribers[i].processedIds.clear();
        }
      }
    };

    return broker;
  }

  const api = {
    DEFAULT_MAX_QUEUE_SIZE,
    DEFAULT_MAX_DEDUP_SIZE,
    validateTopicFilter,
    isValidTopicFilter,
    topicMatches,
    customTopicMatches,
    createBroker
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SmartOffice = global.SmartOffice || {};
  Object.assign(global.SmartOffice, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
