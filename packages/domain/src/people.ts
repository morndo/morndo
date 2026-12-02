// People own devices. A missing person id on an existing row belongs to the owner.
export const OWNER_ID = "owner";
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60_000;

export type PersonState = "invited" | "active" | "removed";

export type Person = {
  id: string;
  name: string;
  shortName: string;
  email: string | null;
  role: string | null;
  state: PersonState;
  invitedAt: number;
  joinedAt: number | null;
  removedAt: number | null;
  invitedBy: string;
};

export function personMaySignIn(personId: string | null | undefined, state: PersonState | undefined): boolean {
  return personId == null || state === "invited" || state === "active";
}
