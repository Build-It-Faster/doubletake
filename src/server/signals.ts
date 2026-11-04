import { SignJWT } from 'jose';
import type { ParticipantRow } from './state';
export const signalKey = (participant: ParticipantRow) => new TextEncoder().encode(participant.token_hash);
export async function signalTicket(participant: ParticipantRow) {
  return new SignJWT({ room: participant.room }).setProtectedHeader({ alg: 'HS256' }).setSubject(participant.id).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime('1m').sign(signalKey(participant));
}
