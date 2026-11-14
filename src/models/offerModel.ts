import mongoose, { Schema } from 'mongoose';
import { IOffer } from '../interfaces/IOffer';

const OfferSchema = new Schema<IOffer>(
  {
    tripId: { type: String, required: true, index: true },
    riderId: { type: String, required: true },
    driverId: { type: String, required: true },
    amount: { type: Number, required: true },
    role: { type: String, enum: ['driver', 'rider'], required: true },
    status: {
      type: String,
      enum: ['negotiating', 'accepted', 'cancelled'],
      default: 'negotiating',
    },
    // Optional: an offer cannot be accepted after this time (OFFER_TTL_MS).
    expiresAt: { type: Date },
  },
  { timestamps: true },
);

const OfferModel = mongoose.model<IOffer>('Offer', OfferSchema);
export default OfferModel;
