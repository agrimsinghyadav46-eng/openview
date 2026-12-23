export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

// shortcut: small built-in denylist, upgrade to a breached-password corpus (e.g. HIBP k-anonymity) later.
const COMMON_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  'passw0rd',
  'qwerty123',
  'qwertyuiop',
  '1234567890',
  '123456789',
  'letmein123',
  'iloveyou123',
  'welcome123',
  'admin12345',
  'administrator',
  'abc123456',
  'trading123',
  'tvultra123',
]);

/** Returns a human-readable problem, or null when the password is acceptable. */
export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`;
  }

  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 3) {
    return 'Password must mix at least three of: lowercase, uppercase, digits, symbols.';
  }
  if (new Set(password).size < 5) {
    return 'Password has too many repeated characters.';
  }

  const lowered = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lowered) || COMMON_PASSWORDS.has(lowered.replace(/[^a-z0-9]/g, ''))) {
    return 'Password is too common.';
  }
  return null;
}
