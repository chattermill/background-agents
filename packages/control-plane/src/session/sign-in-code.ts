/**
 * In-session sign-in codes (Antigravity's Google sign-in).
 *
 * While the harness waits for a code, the owner's next message that looks like
 * one is stored and broadcast as {@link SIGN_IN_CODE_PLACEHOLDER}; the code
 * itself is held on the message only until it is sent to the sandbox.
 */

/** What the transcript shows in place of a sign-in code. */
export const SIGN_IN_CODE_PLACEHOLDER = "Sign-in code sent";

// Mirrors `looks_like_code` in sandbox_runtime/harness/antigravity/signin.py:
// a message the harness would redeem as a code is the one kept out of history.
const SIGN_IN_CODE = /^\S{20,4096}$/;

export function looksLikeSignInCode(text: string): boolean {
  return SIGN_IN_CODE.test(text.trim());
}
