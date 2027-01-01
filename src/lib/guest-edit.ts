/**
 * Edit tokens for anonymous comments.
 *
 * A signed-in author proves a comment is theirs with a session. An anonymous
 * one has nothing to show later: the ghost user is keyed on ip_hash + name, and
 * neither half is a secret. Everyone behind one office or carrier NAT shares
 * the hash, and the name is printed on the page. Authorizing an edit on the
 * ghost would let a stranger on the same Wi-Fi rewrite or delete a comment by
 * typing its author's name.
 *
 * So the POST that creates an anonymous comment hands back a token for that one
 * comment, and holding it is the proof. Only the browser that posted ever sees
 * it.
 *
 * The token is an HMAC of the comment id. Nothing is stored: no migration, no
 * KV write per comment, nothing in a D1 export that could be replayed, and a
 * forged token is refused before any D1 read. It carries no expiry of its own
 * because the route already enforces `edit_window_minutes` from `created_at`,
 * so an operator who shortens the window shortens it for tokens already out.
 *
 * Signed with JWT_SECRET, which every install already has. The prefix keeps the
 * message apart from that secret's other use: `signPayload` signs base64url,
 * which cannot contain a colon. Rotating the secret retires outstanding tokens,
 * which costs a reader at most one edit window.
 */
import { constantTimeEqual, hmacHex } from "./hmac";

/** Request header carrying the token. Also listed in the CORS preflight. */
export const GUEST_EDIT_HEADER = "x-garrul-edit-token";

export const signGuestEdit = (secret: string, commentId: string): Promise<string> =>
	hmacHex(secret, `garrul:guest-edit:v1:${commentId}`);

/** False, never a throw, without a secret: an unset key must not verify anything. */
export const verifyGuestEdit = async (
	secret: string | undefined,
	commentId: string,
	token: string,
): Promise<boolean> =>
	!!secret && constantTimeEqual(await signGuestEdit(secret, commentId), token);
