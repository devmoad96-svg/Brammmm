import {
  doc,
  FieldValue,
  runTransaction,
  serverTimestamp,
  writeBatch,
  type DocumentReference,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type { AdminReservation, PaymentStatus, ReservationStatus } from '../data/adminMockData';

export type OfferRedemptionErrorCode =
  | 'OFFER_NOT_FOUND'
  | 'OFFER_INACTIVE'
  | 'OFFER_DISABLED_CHECKOUT'
  | 'OFFER_EXHAUSTED'
  | 'OFFER_NOT_STARTED'
  | 'OFFER_EXPIRED'
  | 'OFFER_MIN_NIGHTS'
  | 'OFFER_SCOPE_MISMATCH';

export class OfferRedemptionError extends Error {
  code: OfferRedemptionErrorCode;
  constructor(code: OfferRedemptionErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'OfferRedemptionError';
    this.code = code;
  }
}

export interface AtomicOfferRedemptionOptions {
  offerId: string;
  code?: string;
  title?: string;
  discountAmount: number;
  apartments: { id: string; category: string }[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof FieldValue) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Strip undefined values recursively from plain objects/arrays while preserving Firestore FieldValue/Timestamp sentinels. */
export function stripUndefined<T>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (isPlainObject(input)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) {
        out[key] = stripUndefined(value);
      }
    }
    return out as T;
  }
  return input;
}

export function sanitizeFirestoreId(raw: string, fallback = 'item'): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 120);
  return clean || fallback;
}

export interface AvailabilityBlockDoc {
  ref: string;
  aptNumber: number;
  aptNumbers: number[];
  checkIn: string;
  checkOut: string;
  status: ReservationStatus;
}

export function normalizeAptNumbers(
  primaryAptNumber: number,
  aptNumbers?: number[]
): number[] {
  const source =
    Array.isArray(aptNumbers) && aptNumbers.length > 0 ? aptNumbers : [primaryAptNumber];
  const unique = Array.from(
    new Set(
      source
        .map((n) => Math.trunc(Number(n)))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 9999)
    )
  ).slice(0, 77);
  if (unique.length > 0) return unique;
  const fallback = Math.trunc(Number(primaryAptNumber));
  return Number.isFinite(fallback) && fallback >= 1 && fallback <= 9999 ? [fallback] : [1];
}

function validateLiveOfferSnapshot(
  raw: Record<string, unknown>,
  checkIn: string,
  nights: number,
  apartments: { id: string; category: string }[]
): { used: number; code: string } {
  const active = raw.active === true;
  if (!active) throw new OfferRedemptionError('OFFER_INACTIVE');

  const applyInBooking = raw.applyInBooking === true;
  if (!applyInBooking) throw new OfferRedemptionError('OFFER_DISABLED_CHECKOUT');

  const used = Math.max(0, Math.round(Number(raw.used) || 0));
  const limit = Math.max(0, Math.round(Number(raw.limit) || 0));
  if (limit > 0 && used >= limit) throw new OfferRedemptionError('OFFER_EXHAUSTED');

  const validFrom = typeof raw.validFrom === 'string' ? raw.validFrom : '';
  const validTo = typeof raw.validTo === 'string' ? raw.validTo : '';
  if (validFrom && checkIn < validFrom) throw new OfferRedemptionError('OFFER_NOT_STARTED');
  if (validTo && checkIn > validTo) throw new OfferRedemptionError('OFFER_EXPIRED');

  const minNights = Math.max(1, Math.round(Number(raw.minNights) || 1));
  if (nights < minNights) throw new OfferRedemptionError('OFFER_MIN_NIGHTS');

  const scope = raw.scope === 'categories' || raw.scope === 'apartments' ? raw.scope : 'all';
  if (scope === 'categories') {
    const categories = Array.isArray(raw.categories)
      ? raw.categories.filter((c): c is string => typeof c === 'string')
      : [];
    if (categories.length === 0 || !apartments.some((apt) => categories.includes(apt.category))) {
      throw new OfferRedemptionError('OFFER_SCOPE_MISMATCH');
    }
  } else if (scope === 'apartments') {
    const apartmentIds = Array.isArray(raw.apartmentIds)
      ? raw.apartmentIds.filter((id): id is string => typeof id === 'string')
      : [];
    if (apartmentIds.length === 0 || !apartments.some((apt) => apartmentIds.includes(apt.id))) {
      throw new OfferRedemptionError('OFFER_SCOPE_MISMATCH');
    }
  }

  const code = typeof raw.code === 'string' ? raw.code.trim().toUpperCase().slice(0, 40) : '';
  return { used, code };
}

export async function createAtomicBooking(
  reservation: AdminReservation,
  aptNumbers: number[],
  offerRedemption?: AtomicOfferRedemptionOptions
): Promise<void> {
  const ref = sanitizeFirestoreId(reservation.ref);
  const resolvedApts = normalizeAptNumbers(
    reservation.aptNumber,
    aptNumbers.length > 0 ? aptNumbers : reservation.aptNumbers
  );
  const primaryApt = resolvedApts[0];
  const count = Math.max(1, Math.min(77, resolvedApts.length));
  const safeOfferId = offerRedemption?.offerId
    ? sanitizeFirestoreId(offerRedemption.offerId, '')
    : '';
  const safeDiscountAmount = Math.max(
    0,
    Math.min(50000000, Math.round(offerRedemption?.discountAmount ?? reservation.discountAmount ?? 0))
  );

  const resPayload = stripUndefined({
    ref,
    guestAr: reservation.guestAr.slice(0, 160),
    guestEn: (reservation.guestEn || reservation.guestAr).slice(0, 160),
    idNumber: reservation.idNumber.slice(0, 40),
    phone: reservation.phone.slice(0, 40),
    aptNumber: primaryApt,
    aptNumbers: resolvedApts,
    apt: reservation.apt.slice(0, 240),
    aptEn: (reservation.aptEn || reservation.apt).slice(0, 240),
    apartmentsCount: count,
    guestCount: Math.max(1, Math.min(100, reservation.guestCount || 1)),
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
    nights: Math.max(1, Math.min(365, reservation.nights)),
    pricePerNight: Math.max(1, Math.round(reservation.pricePerNight)),
    total: Math.max(1, Math.round(reservation.total)),
    source: reservation.source.slice(0, 80),
    sourceEn: reservation.sourceEn.slice(0, 80),
    notes: reservation.notes ? reservation.notes.slice(0, 1000) : undefined,
    appliedOfferId: safeOfferId || undefined,
    appliedOfferCode: (offerRedemption?.code ?? reservation.appliedOfferCode ?? '')
      .trim()
      .toUpperCase()
      .slice(0, 40) || undefined,
    appliedOfferTitle: (offerRedemption?.title ?? reservation.appliedOfferTitle ?? '')
      .trim()
      .slice(0, 160) || undefined,
    discountAmount: safeOfferId ? safeDiscountAmount : undefined,
    status: reservation.status,
    payment: reservation.payment,
    createdAt: reservation.createdAt.slice(0, 64),
    serverCreatedAt: serverTimestamp(),
  });

  const availPayload = {
    ref,
    aptNumber: primaryApt,
    aptNumbers: resolvedApts,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
    status: reservation.status,
    createdAt: serverTimestamp(),
  };

  if (safeOfferId && offerRedemption) {
    try {
      await runTransaction(db, async (tx) => {
        const offerRef = doc(db, 'offers', safeOfferId);
        const offerSnap = await tx.get(offerRef);
        if (!offerSnap.exists()) {
          throw new OfferRedemptionError('OFFER_NOT_FOUND');
        }
        const liveData = offerSnap.data() as Record<string, unknown>;
        const { used: currentUsed, code: liveCode } = validateLiveOfferSnapshot(
          liveData,
          reservation.checkIn,
          Math.max(1, Math.min(365, reservation.nights)),
          offerRedemption.apartments
        );

        const finalResPayload = stripUndefined({
          ...resPayload,
          appliedOfferId: safeOfferId,
          appliedOfferCode: liveCode || undefined,
          discountAmount: safeDiscountAmount,
        });

        tx.set(doc(db, 'reservations', ref), finalResPayload);
        tx.set(doc(db, 'availability', ref), availPayload);
        tx.set(doc(db, 'offer_redemptions', ref), {
          ref,
          offerId: safeOfferId,
          code: liveCode,
          discountAmount: safeDiscountAmount,
          checkIn: reservation.checkIn,
          status: reservation.status,
          createdAt: serverTimestamp(),
        });
        tx.update(offerRef, {
          used: currentUsed + 1,
          lastRedemptionRef: ref,
          updatedAt: serverTimestamp(),
        });
      });
      return;
    } catch (error) {
      if (error instanceof OfferRedemptionError) {
        throw error;
      }
      handleFirestoreError(error, OperationType.CREATE, `reservations/${ref}`);
    }
  }

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'reservations', ref), resPayload);
    batch.set(doc(db, 'availability', ref), availPayload);
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `reservations/${ref}`);
  }
}

export async function updateReservationAdmin(
  reservation: AdminReservation,
  aptNumbers?: number[]
): Promise<void> {
  const ref = sanitizeFirestoreId(reservation.ref);
  const resolvedApts = normalizeAptNumbers(
    reservation.aptNumber,
    aptNumbers && aptNumbers.length > 0 ? aptNumbers : reservation.aptNumbers
  );
  const primaryApt = resolvedApts[0];
  const count = Math.max(1, Math.min(77, resolvedApts.length));

  try {
    const batch = writeBatch(db);
    batch.update(
      doc(db, 'reservations', ref),
      stripUndefined({
        guestAr: reservation.guestAr.slice(0, 160),
        guestEn: (reservation.guestEn || reservation.guestAr).slice(0, 160),
        idNumber: reservation.idNumber.slice(0, 40),
        phone: reservation.phone.slice(0, 40),
        aptNumber: primaryApt,
        aptNumbers: resolvedApts,
        apt: reservation.apt.slice(0, 240),
        aptEn: (reservation.aptEn || reservation.apt).slice(0, 240),
        apartmentsCount: count,
        guestCount: Math.max(1, Math.min(100, reservation.guestCount || 1)),
        checkIn: reservation.checkIn,
        checkOut: reservation.checkOut,
        nights: Math.max(1, Math.min(365, reservation.nights)),
        pricePerNight: Math.max(1, Math.round(reservation.pricePerNight)),
        total: Math.max(1, Math.round(reservation.total)),
        source: reservation.source.slice(0, 80),
        sourceEn: reservation.sourceEn.slice(0, 80),
        notes: reservation.notes ? reservation.notes.slice(0, 1000) : '',
        status: reservation.status,
        payment: reservation.payment,
        appliedOfferId: reservation.appliedOfferId
          ? sanitizeFirestoreId(reservation.appliedOfferId)
          : undefined,
        appliedOfferCode: reservation.appliedOfferCode
          ? reservation.appliedOfferCode.trim().toUpperCase().slice(0, 40)
          : undefined,
        appliedOfferTitle: reservation.appliedOfferTitle
          ? reservation.appliedOfferTitle.trim().slice(0, 160)
          : undefined,
        discountAmount:
          typeof reservation.discountAmount === 'number'
            ? Math.max(0, Math.min(50000000, Math.round(reservation.discountAmount)))
            : undefined,
      })
    );
    batch.update(doc(db, 'availability', ref), {
      aptNumber: primaryApt,
      aptNumbers: resolvedApts,
      checkIn: reservation.checkIn,
      checkOut: reservation.checkOut,
      status: reservation.status,
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `reservations/${ref}`);
  }
}

export async function updateReservationStatusCloud(
  refId: string,
  status: ReservationStatus
): Promise<void> {
  const ref = sanitizeFirestoreId(refId);
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'reservations', ref), { status });
    batch.update(doc(db, 'availability', ref), { status });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `reservations/${ref}`);
  }
}

export async function updateReservationPaymentCloud(
  refId: string,
  payment: PaymentStatus
): Promise<void> {
  const ref = sanitizeFirestoreId(refId);
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'reservations', ref), { payment });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `reservations/${ref}`);
  }
}

export async function deleteReservationCloud(refId: string): Promise<void> {
  const ref = sanitizeFirestoreId(refId);
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'reservations', ref));
    batch.delete(doc(db, 'availability', ref));
    batch.delete(doc(db, 'offer_redemptions', ref));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `reservations/${ref}`);
  }
}

/** Commit an array of Firestore set operations safely within the 500-op batch limit. */
export async function commitChunkedSets(
  entries: { ref: DocumentReference; data: Record<string, unknown> }[]
): Promise<void> {
  const CHUNK_SIZE = 400;
  for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
    const slice = entries.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const entry of slice) {
      batch.set(entry.ref, stripUndefined(entry.data));
    }
    await batch.commit();
  }
}
