import { Schema, model } from 'mongoose';
import { ILocation, ITrip } from '../interfaces/ITrip';
import { TransPortTypeEnum } from '../interfaces/ICar';
const LocationSchema = new Schema<ILocation>(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    address: { type: String },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);
/*
loadDescription : String?
loadWeight:double?
carKind: String?
transportType:String?
isScheduled:Boolean?
tripTime: long?
*/

const TripSchema = new Schema<ITrip>(
  {
    riderId: { type: String, required: true, index: true },
    driverId: { type: String, index: true },
    pickup: { type: LocationSchema, required: true },
    dropoff: { type: LocationSchema, required: true },
    negotiations: [
      {
        driverId: { type: String, required: true },
        riderId: { type: String, required: true },
        count: { type: Number, default: 0 },
        lastOfferBy: { type: String, enum: ['driver', 'rider'] },
        lastAmount: { type: Number },
        updatedAt: { type: Date, default: Date.now },
      },
    ],
    // currentFareOffer: { type: Number, default: 0 }, // current price on the table
    negotiationCount: { type: Number, default: 0 }, // how many offers made
    // lastOfferBy: {
    //   type: String,
    //   enum: ['rider', 'driver', null],
    //   default: null,
    // },
    maxNegotiations: { type: Number, default: 3 },
    status: {
      type: String,
      enum: [
        'requested',
        'scheduled',
        'accepted',
        'negotiating',
        'driver_on_the_way',
        'driver_arrived',
        'running',
        'completed',
        'cancelled',
      ],
      default: 'requested',
      index: true,
    },
    fare: { type: Number },
    loadDescription: { type: String },
    loadWeight: { type: Number },
    carKind: {
      type: String,
      enum: [
        'truck',
        'hafza',
        'star',
        'talaga',
        'betena',
        'qlapa',
        'grar',
        'dnbr',
        'noQlapa',
      ],
    },
    transportType: {
      type: Number,
      enum: [
        TransPortTypeEnum.heavy,
        TransPortTypeEnum.middle,
        TransPortTypeEnum.light,
        TransPortTypeEnum.tools,
      ],
    },
    allLocations: { type: [LocationSchema], default: [] },
    isScheduled: { type: Boolean, default: false },
    tripTime: { type: Number, default: Date.now },
    completedAt: { type: Date },

    lastDriverLocation: { type: LocationSchema },
    // The rider's current price for this trip. Captains accept exactly this
    // amount; `version` changes every time the rider changes it.
    riderOffer: {
      type: new Schema(
        {
          amount: { type: Number, required: true },
          version: { type: Number, required: true },
          at: { type: Date },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // How the trip was accepted (written once, by the acceptance service).
    acceptedAt: { type: Date },
    acceptance: {
      type: new Schema(
        {
          captainId: { type: String, required: true },
          at: { type: Date, required: true },
          fare: { type: Number, required: true },
          fareSource: { type: String, required: true },
          riderOfferVersion: { type: Number },
          offerId: { type: String },
          channel: { type: String },
          idempotencyKey: { type: String },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Incremented by acceptance (optimistic version of the assignment).
    version: { type: Number, default: 0 },
    // Set when an admin completes a trip with a fare other than the agreed one.
    fareOverride: {
      type: new Schema(
        {
          amount: { type: Number, required: true },
          previousFare: { type: Number },
          by: { type: String, required: true },
          reason: { type: String, required: true },
          at: { type: Date, default: Date.now },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  {
    timestamps: true, // adds createdAt & updatedAt
  },
);

// Used by the scheduled-trip promoter (status: 'scheduled', tripTime <= x)
TripSchema.index({ status: 1, tripTime: 1 });

/**
 * Statuses in which a driver is busy with a trip. Must equal
 * ACTIVE_TRIP_STATUSES in src/SocketEvent/scheduledTrips.ts (checked by
 * tests/acceptance/constraints.test.ts); duplicated here to avoid a circular import.
 */
export const ACTIVE_ASSIGNMENT_STATUSES = ['accepted', 'driver_on_the_way', 'driver_arrived', 'running'];
export const ONE_ACTIVE_TRIP_INDEX = 'one_active_trip_per_driver';

// INVARIANT 2 as a database constraint: a driver can hold at most one trip in
// an active status. Every write that would give a driver a second active trip
// (accept, scheduled promotion, status update) fails with E11000, in every
// process. Requires MongoDB >= 6.0 ($in in partialFilterExpression).
TripSchema.index(
  { driverId: 1 },
  {
    name: ONE_ACTIVE_TRIP_INDEX,
    unique: true,
    partialFilterExpression: { status: { $in: ACTIVE_ASSIGNMENT_STATUSES } },
  },
);

export const Trip = model<ITrip>('Trip', TripSchema);
