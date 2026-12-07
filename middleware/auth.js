const jwt = require('jsonwebtoken');
const User = require('../models/User');

// ----------------------------------------------------------------
// ENFORCE_AUTH switch (Vercel environment variable)
//   not set / "false" -> older app versions without a login token still work
//   "true"            -> every protected request MUST carry a valid token
// ----------------------------------------------------------------
const isEnforced = () => String(process.env.ENFORCE_AUTH || '').toLowerCase() === 'true';

// The secret comes ONLY from the environment. No built-in fallback,
// because a known fallback would let anyone forge login tokens.
const getSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) return null;
  return secret;
};

// Create a login token. Returns null if JWT_SECRET is not configured,
// so login keeps working (without a token) instead of crashing.
const signToken = (user) => {
  const secret = getSecret();
  if (!secret) {
    console.error('JWT_SECRET is missing or shorter than 32 characters - no token issued.');
    return null;
  }
  // Only the user id goes in the token. Role and approval status are
  // always read fresh from the database.
  return jwt.sign({ userId: String(user._id) }, secret, { expiresIn: '30d' });
};

const isAdminUser = (user) => !!user && /admin/i.test(String(user.role || ''));

// Reads "Authorization: Bearer <token>" and, if valid, sets req.user.
// Never blocks the request by itself.
const attachUser = async (req, res, next) => {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return next();

    const secret = getSecret();
    if (!secret) return next();

    const payload = jwt.verify(header.slice(7).trim(), secret);
    const user = await User.findById(payload.userId).select(
      'role status isApproved phone fullName'
    );

    // Unknown, pending or rejected accounts are treated as not logged in
    if (user && user.status !== 'pending' && user.status !== 'rejected' && user.isApproved !== false) {
      req.user = {
        id: String(user._id),
        role: user.role,
        phone: user.phone || '',
        name: user.fullName || '',
        isAdmin: isAdminUser(user),
      };
    }
    return next();
  } catch (err) {
    // Bad or expired token: behave as if not logged in
    return next();
  }
};

// Use on routes that must have a logged-in user, always
const requireAuth = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      authRequired: true,
      message: 'Please log in again to continue.',
    });
  }
  return next();
};

const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      authRequired: true,
      message: 'Please log in again to continue.',
    });
  }
  if (!req.user.isAdmin) {
    return res.status(403).json({ success: false, message: 'Admin access required.' });
  }
  return next();
};

// May the caller act on this user's account?
//   token present  -> only their own account, or any account if admin
//   no token       -> allowed only while ENFORCE_AUTH is off (older app versions)
const checkAccess = (req, targetUserId) => {
  if (req.user) {
    if (req.user.isAdmin || String(req.user.id) === String(targetUserId)) {
      return { ok: true, verified: true };
    }
    return { ok: false, status: 403, message: 'You can only access your own account.' };
  }
  if (isEnforced()) {
    return {
      ok: false,
      status: 401,
      authRequired: true,
      message: 'Please log in again to continue.',
    };
  }
  return { ok: true, verified: false };
};

module.exports = {
  isEnforced,
  signToken,
  isAdminUser,
  attachUser,
  requireAuth,
  requireAdmin,
  checkAccess,
};
