import mongoose from 'mongoose';
import { Driver } from '../models/DriverModel';
import OfferModel from '../models/offerModel';
import { ONE_ACTIVE_TRIP_INDEX, Trip } from '../models/TripModel';
import { normalizeAmount, sameAmount } from '../lib/money';
import { findScheduleConflict, SCHEDULE_CONFLICT_ERROR, statusOnAccept } from '../SocketEvent/scheduledTrips';
import type { CaptainAvailability } from './availability';
import { stateForStatus } from './availability';

/**
 * The ONE acceptance implementation. trip:accept, offer:accept and
 * POST /api/trips/accept all call this service.
 *
 * Invariants (see docs/atomic-trip-acceptance.md):
 *  1. One trip, one captain: single-document conditional claim
 *     ({ status ∈ open, driverId: null }).
 *  2. One active trip per captain: partial unique index
 *     one_active_trip_per_driver; the claim fails with E11000 → CAPTAIN_BUSY.
 *  3. Cancelled/completed trips are never claimed: status is in the filter.
 *  4. The fare is the rider's offer (version-checked in the same filter) or a
 *     counter-party-confirmed offer; a captain cannot set it.
 *  5. Callers pass the authenticated captain; retries by the winner return
 *     ALREADY_ACCEPTED_BY_YOU without side effects.
 * Side effects (notifications, Redis availability, dispatch) run after the
 * commit and only for a new acceptance.
 */

export type AcceptResult =
  | 'ACCEPTED'
  | 'ALREADY_ACCEPTED_BY_YOU'
  | 'TRIP_ALREADY_ASSIGNED'
  | 'CAPTAIN_BUSY'
  | 'OFFER_EXPIRED'
  | 'TRIP_CANCELLED'
  | 'INVALID_STATE'
  | 'UNAUTHORIZED'
  | 'PRICE_CONFLICT'
  | 'SCHEDULE_CONFLICT'
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'ACCEPTANCE_UNAVAILABLE';

export interface AcceptOutcome {
  result: AcceptResult;
  /** true only for ACCEPTED / ALREADY_ACCEPTED_BY_YOU */
  success: boolean;
  /** true only when this call made the assignment (side effects allowed) */
  created: boolean;
  message: string;
  trip?: any;
  offer?: any;
  agreedFare?: number;
  currentOfferVersion?: number;
}

export interface AcceptTripCommand {
  tripId: unknown;
  /** From the verified token / socket identity, never from the payload. */
  captainId: string;
  riderId?: unknown;
  amount?: unknown;
  /** riderOffer.version the captain saw (optional; stale → OFFER_EXPIRED). */
  offerVersion?: unknown;
  idempotencyKey?: unknown;
  channel: 'socket' | 'http';
}

export interface AcceptOfferCommand {
  offerId: unknown;
  /** Authenticated user accepting (the counter-party of the offer). */
  actorId: string;
}

const OPEN = ['requested', 'negotiating'];
const BUSY_MSG = 'هذا السائق غير متاح حاليا';
const CANCELLED_MSG = 'هذه الرحله تم الغائها من قبل العميل';
const MESSAGES: Record<AcceptResult, string> = {
  ACCEPTED: 'Trip accepted',
  ALREADY_ACCEPTED_BY_YOU: 'Trip already accepted by you',
  TRIP_ALREADY_ASSIGNED: 'Trip already taken or not acceptable',
  CAPTAIN_BUSY: BUSY_MSG,
  OFFER_EXPIRED: 'Offer is no longer available',
  TRIP_CANCELLED: CANCELLED_MSG,
  INVALID_STATE: 'Trip cannot be accepted in current status',
  UNAUTHORIZED: 'Not authorized to accept this trip',
  PRICE_CONFLICT: 'amount does not match the current rider offer',
  SCHEDULE_CONFLICT: SCHEDULE_CONFLICT_ERROR,
  NOT_FOUND: 'Trip not found',
  INVALID_REQUEST: 'Invalid request',
  ACCEPTANCE_UNAVAILABLE: 'Trip acceptance is temporarily unavailable',
};

/** HTTP status per result (POST /api/trips/accept). */
export const HTTP_STATUS: Record<AcceptResult, number> = {
  ACCEPTED: 200,
  ALREADY_ACCEPTED_BY_YOU: 200,
  TRIP_ALREADY_ASSIGNED: 409,
  CAPTAIN_BUSY: 409,
  OFFER_EXPIRED: 409,
  TRIP_CANCELLED: 409,
  INVALID_STATE: 400,
  UNAUTHORIZED: 403,
  PRICE_CONFLICT: 409,
  SCHEDULE_CONFLICT: 409,
  NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  ACCEPTANCE_UNAVAILABLE: 503,
};

const out = (result: AcceptResult, extra: Partial<AcceptOutcome> = {}): AcceptOutcome => ({
  result,
  success: result === 'ACCEPTED' || result === 'ALREADY_ACCEPTED_BY_YOU',
  created: result === 'ACCEPTED',
  message: extra.message ?? MESSAGES[result],
  ...extra,
});

const isActiveTripDuplicate = (err: any) =>
  err?.code === 11000 && (!err?.keyPattern || 'driverId' in err.keyPattern) && String(err?.message || '').includes(ONE_ACTIVE_TRIP_INDEX);

const isTransient = (err: any) =>
  !!err?.hasErrorLabel?.('TransientTransactionError') || !!err?.hasErrorLabel?.('RetryableWriteError') || err?.name === 'MongoNetworkError';

const transactionsUnsupported = (err: any) =>
  err?.code === 20 || /Transaction numbers are only allowed|replica set member or mongos/i.test(String(err?.message || ''));

export type AcceptedHook = (trip: any, captainId: string) => void | Promise<void>;

export interface AcceptanceOptions {
  availability?: CaptainAvailability | null;
  /** Called after a NEW acceptance commits (dispatch, notifications…). */
  onAccepted?: AcceptedHook[];
  env?: NodeJS.ProcessEnv;
}

export class AcceptanceService {
  private indexOk: boolean | null = null;
  private indexCheckedAt = 0;
  private readonly hooks: AcceptedHook[];
  private readonly availability: CaptainAvailability | null;
  private readonly env: NodeJS.ProcessEnv;
  readonly stats = { accepted: 0, idempotent: 0, busy: 0, conflicts: 0, retries: 0, hookErrors: 0 };

  constructor(opts: AcceptanceOptions = {}) {
    this.availability = opts.availability ?? null;
    this.hooks = opts.onAccepted ?? [];
    this.env = opts.env ?? process.env;
  }

  addHook(h: AcceptedHook) {
    this.hooks.push(h);
  }

  /** Trips without a rider offer: 'allow' (captain amount, recorded as unconfirmed) or 'reject'. */
  private get unpricedPolicy() {
    return String(this.env.ACCEPT_UNPRICED_TRIPS || 'allow').toLowerCase() === 'reject' ? 'reject' : 'allow';
  }

  /** offer:accept needs a transaction: 'required' (default) fails closed without one; 'off' uses compensation. */
  private get transactionsMode() {
    return String(this.env.ACCEPT_TRANSACTIONS || 'required').toLowerCase() === 'off' ? 'off' : 'required';
  }

  /** The unique index is the authority for INVARIANT 2: refuse to accept without it. */
  async ensureIndex(): Promise<boolean> {
    if (this.indexOk && Date.now() - this.indexCheckedAt < 10 * 60_000) return true;
    if (this.indexOk === false && Date.now() - this.indexCheckedAt < 30_000) return this.allowWithoutIndex();
    try {
      this.indexOk = await Trip.collection.indexExists(ONE_ACTIVE_TRIP_INDEX);
    } catch {
      this.indexOk = false;
    }
    this.indexCheckedAt = Date.now();
    if (!this.indexOk) console.error(`[acceptance] index ${ONE_ACTIVE_TRIP_INDEX} missing: see docs/captain-reservation-consistency.md`);
    return this.indexOk || this.allowWithoutIndex();
  }

  private allowWithoutIndex() {
    return String(this.env.ACCEPT_ALLOW_WITHOUT_ACTIVE_INDEX || '').toLowerCase() === 'true';
  }

  /** Classifies a trip the caller could not (or need not) claim. */
  private classify(trip: any, captainId: string): AcceptOutcome {
    if (!trip) return out('NOT_FOUND');
    if (trip.driverId === captainId && !['cancelled', 'completed'].includes(trip.status))
      return out('ALREADY_ACCEPTED_BY_YOU', { trip, agreedFare: trip.fare });
    if (trip.status === 'cancelled') return out('TRIP_CANCELLED', { trip });
    if (trip.driverId) return out('TRIP_ALREADY_ASSIGNED', { trip });
    if (!OPEN.includes(trip.status)) return out('INVALID_STATE', { trip });
    return out('INVALID_STATE', { trip, message: MESSAGES.TRIP_ALREADY_ASSIGNED });
  }

  private async afterCommit(trip: any, captainId: string) {
    this.stats.accepted++;
    if (this.availability && trip.status !== 'scheduled') await this.availability.set(captainId, stateForStatus(trip.status));
    for (const h of this.hooks) {
      try {
        await h(trip, captainId);
      } catch {
        this.stats.hookErrors++;
      }
    }
  }

  // ------------------------------------------------------------------ trip:accept / POST /trips/accept

  async acceptTrip(cmd: AcceptTripCommand): Promise<AcceptOutcome> {
    const { captainId } = cmd;
    if (!captainId) return out('UNAUTHORIZED');
    if (typeof cmd.tripId !== 'string' || !mongoose.Types.ObjectId.isValid(cmd.tripId))
      return out('INVALID_REQUEST', { message: 'Invalid tripId format' });
    const tripId = cmd.tripId;
    if (!(await this.ensureIndex())) return out('ACCEPTANCE_UNAVAILABLE');

    const amount = cmd.amount === undefined || cmd.amount === null ? undefined : normalizeAmount(cmd.amount);
    if (amount === null) return out('INVALID_REQUEST', { message: 'amount must be a positive number' });
    let offerVersion: number | undefined;
    if (cmd.offerVersion !== undefined && cmd.offerVersion !== null) {
      if (typeof cmd.offerVersion !== 'number' || !Number.isSafeInteger(cmd.offerVersion))
        return out('INVALID_REQUEST', { message: 'offerVersion must be an integer' });
      offerVersion = cmd.offerVersion;
    }

    if (!(await Driver.exists({ driverId: captainId }))) return out('NOT_FOUND', { message: 'Driver not found' });
    const trip: any = await Trip.findById(tripId).lean();
    if (!trip) return out('NOT_FOUND');
    if (cmd.riderId !== undefined && cmd.riderId !== null && cmd.riderId !== trip.riderId)
      return out('INVALID_REQUEST', { message: 'Rider does not match this trip' });
    if (trip.driverId || !OPEN.includes(trip.status)) {
      const c = this.classify(trip, captainId);
      if (c.result === 'ALREADY_ACCEPTED_BY_YOU') this.stats.idempotent++;
      return c;
    }

    // ---- price (INVARIANT 4) ----
    const filter: Record<string, unknown> = { _id: tripId, status: { $in: OPEN }, driverId: null };
    let fare: number;
    let fareSource: string;
    let riderOfferVersion: number | undefined;
    const ro = trip.riderOffer;
    if (ro && typeof ro.amount === 'number') {
      if (offerVersion !== undefined && offerVersion !== ro.version)
        return out('OFFER_EXPIRED', { message: 'The rider changed the price; accept the current offer', currentOfferVersion: ro.version, agreedFare: ro.amount });
      if (amount !== undefined && !sameAmount(amount, ro.amount)) {
        this.stats.conflicts++;
        return out('PRICE_CONFLICT', { agreedFare: ro.amount, currentOfferVersion: ro.version });
      }
      fare = ro.amount;
      fareSource = 'rider_offer';
      riderOfferVersion = ro.version;
      // The price must still be the one we validated when the claim lands.
      filter['riderOffer.version'] = ro.version;
    } else {
      if (this.unpricedPolicy === 'reject' || amount === undefined)
        return out('PRICE_CONFLICT', { message: amount === undefined ? 'amount is required: this trip has no rider offer' : 'This trip has no rider offer to accept' });
      fare = amount;
      fareSource = 'captain_unconfirmed';
      filter.riderOffer = { $exists: false };
    }

    const nextStatus = statusOnAccept(trip);
    if (trip.isScheduled && (await findScheduleConflict(captainId, trip))) return out('SCHEDULE_CONFLICT');

    const now = new Date();
    const update = {
      $set: {
        driverId: captainId,
        status: nextStatus,
        fare,
        acceptedAt: now,
        acceptance: {
          captainId,
          at: now,
          fare,
          fareSource,
          riderOfferVersion,
          channel: cmd.channel,
          idempotencyKey: typeof cmd.idempotencyKey === 'string' ? cmd.idempotencyKey.slice(0, 128) : undefined,
        },
      },
      $inc: { version: 1 },
    };

    for (let attempt = 1; ; attempt++) {
      try {
        const claimed = await Trip.findOneAndUpdate(filter, update, { new: true });
        if (claimed) {
          await this.afterCommit(claimed, captainId);
          return out('ACCEPTED', { trip: claimed, agreedFare: claimed.fare });
        }
        break;
      } catch (err) {
        if (isActiveTripDuplicate(err)) {
          this.stats.busy++;
          return out('CAPTAIN_BUSY');
        }
        if (isTransient(err) && attempt < 3) {
          this.stats.retries++;
          continue;
        }
        throw err;
      }
    }

    // Lost the race (or the price/state changed): say exactly why.
    const fresh: any = await Trip.findById(tripId).lean();
    const priceChanged = ro ? fresh?.riderOffer?.version !== ro.version : !!fresh?.riderOffer;
    if (fresh && !fresh.driverId && OPEN.includes(fresh.status) && priceChanged)
      return out('OFFER_EXPIRED', { message: 'The rider changed the price; accept the current offer', currentOfferVersion: fresh.riderOffer?.version, agreedFare: fresh.riderOffer?.amount });
    const c = this.classify(fresh, captainId);
    if (c.result === 'ALREADY_ACCEPTED_BY_YOU') this.stats.idempotent++;
    return c;
  }

  // ------------------------------------------------------------------ offer:accept

  /**
   * Accepting an explicit offer (offers collection): the counter-party
   * confirms the offer's amount. Trip claim + offer status change are one
   * MongoDB transaction.
   */
  async acceptOffer(cmd: AcceptOfferCommand): Promise<AcceptOutcome> {
    if (!cmd.actorId) return out('UNAUTHORIZED');
    if (typeof cmd.offerId !== 'string' || !mongoose.Types.ObjectId.isValid(cmd.offerId))
      return out('INVALID_REQUEST', { message: 'Invalid offerId format' });
    if (!(await this.ensureIndex())) return out('ACCEPTANCE_UNAVAILABLE');

    const offer: any = await OfferModel.findById(cmd.offerId).lean();
    if (!offer) return out('NOT_FOUND', { message: 'Offer not found' });
    const isCounterParty =
      (offer.role === 'driver' && offer.riderId === cmd.actorId) || (offer.role === 'rider' && offer.driverId === cmd.actorId);
    if (!isCounterParty) return out('UNAUTHORIZED', { message: 'Not authorized to accept this offer' });

    const captainId: string = offer.driverId;
    const trip: any = await Trip.findById(offer.tripId).lean();
    if (!trip) return out('NOT_FOUND');
    if (offer.status === 'accepted' && trip.driverId === captainId) {
      this.stats.idempotent++;
      return out('ALREADY_ACCEPTED_BY_YOU', { trip, offer, agreedFare: trip.fare });
    }
    if (offer.status !== 'negotiating')
      return out('OFFER_EXPIRED', { message: `Cannot accept an offer with status "${offer.status}"`, offer });
    if (offer.expiresAt && new Date(offer.expiresAt).getTime() <= Date.now()) return out('OFFER_EXPIRED', { offer });
    if (trip.driverId || !OPEN.includes(trip.status)) return this.classify(trip, captainId);
    if (!(await Driver.exists({ driverId: captainId }))) return out('NOT_FOUND', { message: 'Driver not found' });

    const fare = normalizeAmount(offer.amount);
    if (fare === null) return out('PRICE_CONFLICT', { message: 'Offer amount is invalid' });
    const nextStatus = statusOnAccept(trip);
    if (trip.isScheduled && (await findScheduleConflict(captainId, trip))) return out('SCHEDULE_CONFLICT');

    const now = new Date();
    const tripFilter = { _id: trip._id, status: { $in: OPEN }, driverId: null };
    const tripUpdate = {
      $set: {
        driverId: captainId,
        status: nextStatus,
        fare,
        acceptedAt: now,
        acceptance: {
          captainId,
          at: now,
          fare,
          fareSource: offer.role === 'driver' ? 'captain_offer_confirmed_by_rider' : 'rider_offer_confirmed_by_captain',
          offerId: String(offer._id),
          channel: 'offer',
        },
      },
      $inc: { version: 1 },
    };
    const offerFilter = {
      _id: offer._id,
      status: 'negotiating',
      $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }],
    };

    let claimed: any = null;
    let acceptedOffer: any = null;
    let failure: AcceptOutcome | null = null;
    const body = async (session?: mongoose.ClientSession) => {
      failure = null;
      acceptedOffer = await OfferModel.findOneAndUpdate(offerFilter, { $set: { status: 'accepted' } }, { new: true, session });
      if (!acceptedOffer) {
        failure = out('OFFER_EXPIRED', { offer });
        if (session) await session.abortTransaction();
        return;
      }
      claimed = await Trip.findOneAndUpdate(tripFilter, tripUpdate, { new: true, session });
      if (!claimed) {
        failure = this.classify(await Trip.findById(trip._id).session(session ?? null).lean(), captainId);
        if (session) await session.abortTransaction();
        else await OfferModel.updateOne({ _id: offer._id, status: 'accepted' }, { $set: { status: 'negotiating' } }); // compensation
      }
    };

    try {
      if (this.transactionsMode === 'off') {
        await body();
      } else {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(() => body(session), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        } finally {
          await session.endSession();
        }
      }
    } catch (err) {
      if (isActiveTripDuplicate(err)) {
        this.stats.busy++;
        if (this.transactionsMode === 'off') await OfferModel.updateOne({ _id: offer._id, status: 'accepted' }, { $set: { status: 'negotiating' } });
        return out('CAPTAIN_BUSY');
      }
      if (transactionsUnsupported(err)) {
        console.error('[acceptance] offer:accept needs MongoDB transactions (replica set); set ACCEPT_TRANSACTIONS=off to accept compensation');
        return out('ACCEPTANCE_UNAVAILABLE');
      }
      throw err;
    }
    if (failure) return failure;
    if (!claimed) return out('INVALID_STATE');

    // Close the trip's other open offers (they can no longer win).
    await OfferModel.updateMany({ tripId: String(trip._id), _id: { $ne: offer._id }, status: 'negotiating' }, { $set: { status: 'cancelled' } }).catch(() => undefined);
    await this.afterCommit(claimed, captainId);
    return out('ACCEPTED', { trip: claimed, offer: acceptedOffer, agreedFare: claimed.fare });
  }
}

/** Socket ack for an outcome (keeps the existing `success` / `err` / `error` / `trip` fields). */
export const toAck = (o: AcceptOutcome) =>
  o.success
    ? { success: true, trip: o.trip, offer: o.offer, result: o.result, idempotent: o.result === 'ALREADY_ACCEPTED_BY_YOU' }
    : {
        success: false,
        err: o.message,
        error: o.message,
        code: o.result,
        trip: o.trip,
        offer: o.offer,
        agreedFare: o.agreedFare,
        currentOfferVersion: o.currentOfferVersion,
      };
