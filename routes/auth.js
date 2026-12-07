const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { attachUser, signToken, checkAccess } = require('../middleware/auth');

// Reads the login token (if any) on every auth route
router.use(attachUser);

// Roles a person may pick for themselves. 'Admin' is handled separately
// and always needs the admin passcode.
const SELF_SERVICE_ROLES = ['Member Teacher', 'Job Seeker (BOM)', 'Representative'];

// ================================================================
// 1. REGISTER ENDPOINT (/api/auth/register)
// ================================================================
router.post('/register', async (req, res) => {
  try {
    const {
      fullName,
      tscNumber,
      nationalId,
      idNumber,
      phone,
      phoneNumber,
      subjectCombination,
      subjects,
      currentSchool,
      role,
      password,
      adminPasscode,
    } = req.body || {};

    const rawPhone = phoneNumber || phone || '';
    const rawId = nationalId || idNumber || '';
    const rawTsc = tscNumber || '';
    const rawSubject = subjectCombination || subjects || '';

    const cleanPhone = String(rawPhone).replace(/\s+/g, '');
    const cleanTsc = String(rawTsc).trim();
    const cleanId = String(rawId).trim();
    const cleanFullName = String(fullName || '').trim();
    const cleanSubjectCombo = String(rawSubject).trim();
    const cleanPassword = String(password || '');

    if (!cleanFullName || !cleanPhone || !cleanPassword || !cleanSubjectCombo) {
      return res.status(400).json({
        success: false,
        message: 'Full Name, Phone Number, Subject Combination, and Password are required.',
      });
    }

    const invalidPhones = ['0712345678', '0700000000'];
    const kenyanPhoneRegex = /^(07|01|\+254)[0-9]{8}$/;

    if (invalidPhones.includes(cleanPhone) || !kenyanPhoneRegex.test(cleanPhone)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid Kenyan phone number.',
      });
    }

    // ---- Role handling: only known roles are accepted ----
    const requestedRole = String(role || 'Member Teacher').trim();
    const isAdminRole = requestedRole.toLowerCase() === 'admin';
    let finalRole;

    if (isAdminRole) {
      const expectedPasscode = process.env.ADMIN_PASSCODE;
      if (!expectedPasscode || String(adminPasscode) !== String(expectedPasscode)) {
        return res.status(401).json({
          success: false,
          message: 'Invalid Admin Security Passcode.',
        });
      }
      finalRole = 'Admin';
    } else {
      finalRole = SELF_SERVICE_ROLES.find(
        (r) => r.toLowerCase() === requestedRole.toLowerCase()
      );
      if (!finalRole) {
        return res.status(400).json({
          success: false,
          message: 'Invalid role selected.',
        });
      }
    }

    const orConditions = [{ phone: cleanPhone }];
    if (cleanId) orConditions.push({ nationalId: cleanId });
    if (cleanTsc) orConditions.push({ tscNumber: cleanTsc });

    const existingUser = await User.findOne({ $or: orConditions });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'An account with these credentials already exists.',
      });
    }

    // Hash the password securely
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(cleanPassword, salt);

    const user = new User({
      fullName: cleanFullName,
      tscNumber: cleanTsc,
      phone: cleanPhone,
      nationalId: cleanId,
      subjectCombination: cleanSubjectCombo,
      subjects: cleanSubjectCombo,
      subject: cleanSubjectCombo,
      currentSchool: currentSchool ? String(currentSchool).trim() : '',
      role: finalRole,
      password: hashedPassword,
      status: isAdminRole ? 'approved' : 'pending',
      isApproved: isAdminRole,
      canEditTsc: false, // Default locked identity permission
    });

    await user.save();

    // Accounts waiting for approval get no login token
    if (user.status === 'pending' || !user.isApproved) {
      return res.status(201).json({
        success: true,
        message: 'Registration successful. Account pending admin approval.',
        user: {
          id: user._id,
          fullName: user.fullName,
          phone: user.phone,
          subjectCombination: user.subjectCombination,
          role: user.role,
          status: user.status,
        },
      });
    }

    const token = signToken(user);

    return res.status(201).json({
      success: true,
      message: 'Registration successful!',
      user: {
        id: user._id,
        fullName: user.fullName,
        phone: user.phone,
        tscNumber: user.tscNumber,
        subjectCombination: user.subjectCombination,
        role: user.role,
        status: user.status,
      },
      token,
    });
  } catch (error) {
    console.error('Registration Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during registration.',
      error: error.message,
    });
  }
});

// ================================================================
// 2. LOGIN ENDPOINT (/api/auth/login)
// ================================================================
router.post('/login', async (req, res) => {
  try {
    const { phone, phoneNumber, password } = req.body || {};

    const rawPhone = phoneNumber || phone || '';
    const cleanPhone = String(rawPhone).replace(/\s+/g, '');
    const inputPassword = String(password || '');

    if (!cleanPhone || !inputPassword) {
      return res.status(400).json({
        success: false,
        message: 'Phone number and password are required.',
      });
    }

    const user = await User.findOne({ phone: cleanPhone });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Account not found. Please register first.',
      });
    }

    const dbPassword = user.password ? String(user.password) : '';
    let isMatch = false;
    let upgradeLegacyPassword = false;

    if (dbPassword.startsWith('$2')) {
      // Normal case: bcrypt hash
      try {
        isMatch = await bcrypt.compare(inputPassword, dbPassword);
      } catch (err) {
        isMatch = false;
      }
    } else if (dbPassword.length > 0 && dbPassword === inputPassword) {
      // Old account that still has a plain-text password.
      // Accept it once, then replace it with a bcrypt hash below.
      isMatch = true;
      upgradeLegacyPassword = true;
    }

    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials. Please check your phone number and password.',
      });
    }

    if (upgradeLegacyPassword) {
      try {
        const newHash = await bcrypt.hash(inputPassword, 10);
        await User.updateOne({ _id: user._id }, { $set: { password: newHash } });
      } catch (err) {
        console.error('Password upgrade failed:', err.message);
      }
    }

    if (user.status === 'pending' || !user.isApproved) {
      return res.status(403).json({
        success: false,
        message: 'Your account is pending admin approval.',
        pendingApproval: true,
      });
    }

    if (user.status === 'rejected') {
      return res.status(403).json({
        success: false,
        message: 'Your account registration was rejected.',
      });
    }

    const token = signToken(user);

    return res.status(200).json({
      success: true,
      message: 'Login successful!',
      user: {
        id: user._id,
        fullName: user.fullName,
        phone: user.phone,
        tscNumber: user.tscNumber,
        subjectCombination: user.subjectCombination || user.subjects || '',
        role: user.role,
        status: user.status,
        profilePhotoUrl: user.profilePhotoUrl || user.profilePhoto || '',
      },
      token,
    });
  } catch (error) {
    console.error('Login Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during login processing.',
      error: error.message,
    });
  }
});

// ================================================================
// 3. ADMIN VERIFICATION ENDPOINT (/api/auth/admin/verify)
// ================================================================
router.post('/admin/verify', async (req, res) => {
  try {
    const { passcode, adminPasscode } = req.body || {};
    const inputPasscode = String(passcode || adminPasscode || '');

    if (!inputPasscode) {
      return res.status(400).json({
        success: false,
        message: 'Passcode is required.',
      });
    }

    const expectedPasscode = process.env.ADMIN_PASSCODE;
    if (expectedPasscode && inputPasscode === String(expectedPasscode)) {
      return res.status(200).json({
        success: true,
        message: 'Admin passcode verified successfully.',
      });
    } else {
      return res.status(401).json({
        success: false,
        message: 'Invalid admin passcode.',
      });
    }
  } catch (error) {
    console.error('Passcode Verification Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during passcode verification.',
      error: error.message,
    });
  }
});

// ================================================================
// 4. RESET PASSWORD ENDPOINT (/api/auth/reset-password)
// ================================================================
router.post('/reset-password', async (req, res) => {
  try {
    const { phoneNumber, phone, idNumber, tscNumber, newPassword } = req.body || {};

    const rawPhone = phoneNumber || phone || '';
    const cleanPhone = String(rawPhone).replace(/\s+/g, '');
    const cleanId = String(idNumber || '').trim();
    const cleanTsc = String(tscNumber || '').trim();
    const cleanPassword = String(newPassword || '').trim();

    if (!cleanPhone || !cleanId || !cleanTsc || !cleanPassword) {
      return res.status(400).json({
        success: false,
        message: 'Phone number, ID number, TSC number, and new password are all required.',
      });
    }

    const user = await User.findOne({
      $and: [
        { $or: [{ phone: cleanPhone }, { phoneNumber: cleanPhone }] },
        { $or: [{ nationalId: cleanId }, { idNumber: cleanId }] },
        { tscNumber: cleanTsc },
      ],
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Verification failed. Phone number, ID number, and TSC number do not match records.',
      });
    }

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(cleanPassword, salt);
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Password reset successfully! You can now log in.',
    });
  } catch (error) {
    console.error('Reset Password Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error during password reset.',
      error: error.message,
    });
  }
});

// ================================================================
// 5. GET USER PROFILE ENDPOINT (/api/auth/profile)
// ================================================================
router.get('/profile', async (req, res) => {
  try {
    const userId = req.query.userId || (req.user && req.user.id);

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'User ID is required to fetch profile.',
      });
    }

    const access = checkAccess(req, userId);
    if (!access.ok) {
      return res.status(access.status).json({
        success: false,
        authRequired: access.authRequired || false,
        message: access.message,
      });
    }

    const user = await User.findById(userId).select('-password');
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User profile not found.',
      });
    }

    // Coerce permission boolean robustly
    const rawCanEdit = user.canEditTsc;
    const canEditVal = rawCanEdit === true || String(rawCanEdit).toLowerCase() === 'true' || rawCanEdit === 1;

    // The National ID is only shown to a verified owner or an admin
    const nationalIdValue = access.verified ? (user.nationalId || user.idNumber || '') : '';

    return res.status(200).json({
      success: true,
      user: {
        id: user._id,
        _id: user._id,
        fullName: user.fullName,
        phone: user.phone,
        // Non-editable Identity Fields & Admin Permission Flag
        tscNumber: user.tscNumber || '',
        nationalId: nationalIdValue,
        canEditTsc: canEditVal, // Explicitly passed for Flutter state parsing
        // Editable Profile Fields
        currentSchool: user.currentSchool || '',
        county: user.county || '',
        subCounty: user.subCounty || '',
        subjectCombination: user.subjectCombination || user.subjects || '',
        subjects: user.subjectCombination || user.subjects || '',
        role: user.role,
        status: user.status,
        profilePhotoUrl: user.profilePhotoUrl || user.profilePhoto || '',
        profilePhoto: user.profilePhoto || user.profilePhotoUrl || '',
      },
    });
  } catch (error) {
    console.error('Fetch Profile Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error fetching user profile.',
      error: error.message,
    });
  }
});

// ================================================================
// 6. UPDATE USER PROFILE ENDPOINT (/api/auth/profile)
// ================================================================
router.put('/profile', async (req, res) => {
  try {
    const {
      userId,
      fullName,
      phone,
      phoneNumber,
      tscNumber,
      nationalId,
      idNumber,
      currentSchool,
      county,
      subCounty,
      subjectCombination,
      subjects,
      profilePhotoUrl,
      profilePhoto,
    } = req.body || {};

    const targetUserId = userId || (req.user && req.user.id);

    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        message: 'User ID is required to update profile.',
      });
    }

    const access = checkAccess(req, targetUserId);
    if (!access.ok) {
      return res.status(access.status).json({
        success: false,
        authRequired: access.authRequired || false,
        message: access.message,
      });
    }

    const user = await User.findById(targetUserId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found.',
      });
    }

    // Handle Identity Fields (TSC and National ID) guarded by canEditTsc permission
    const rawNewTsc = tscNumber;
    const rawNewId = nationalId || idNumber;

    if (rawNewTsc !== undefined || rawNewId !== undefined) {
      if (user.canEditTsc) {
        if (rawNewTsc !== undefined) user.tscNumber = String(rawNewTsc).trim();
        if (rawNewId !== undefined) {
          user.nationalId = String(rawNewId).trim();
          user.idNumber = String(rawNewId).trim();
        }
        // Automatically re-lock identity fields after a successful update for security
        user.canEditTsc = false;
      } else {
        // Block if user attempts modification without admin permission
        if (
          (rawNewTsc !== undefined && String(rawNewTsc).trim() !== String(user.tscNumber || '')) ||
          (rawNewId !== undefined && String(rawNewId).trim() !== String(user.nationalId || user.idNumber || ''))
        ) {
          return res.status(403).json({
            success: false,
            message: 'Permission denied. ID and TSC numbers are locked. Contact Admin to unlock.',
          });
        }
      }
    }

    // Phone validation if phone is being updated
    const rawPhone = phoneNumber || phone;
    if (rawPhone) {
      const cleanPhone = String(rawPhone).replace(/\s+/g, '');
      const kenyanPhoneRegex = /^(07|01|\+254)[0-9]{8}$/;
      if (!kenyanPhoneRegex.test(cleanPhone)) {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid Kenyan phone number.',
        });
      }
      user.phone = cleanPhone;
    }

    const newSubject = subjectCombination || subjects;
    const resolvedPhoto = profilePhotoUrl || profilePhoto;

    // Explicitly update permitted fields
    if (fullName !== undefined) user.fullName = String(fullName).trim();
    if (currentSchool !== undefined) user.currentSchool = String(currentSchool).trim();
    if (county !== undefined) user.county = String(county).trim();
    if (subCounty !== undefined) user.subCounty = String(subCounty).trim();
    if (newSubject !== undefined) {
      user.subjectCombination = String(newSubject).trim();
      user.subjects = String(newSubject).trim();
    }

    // Save photo to both keys for complete data consistency across the app
    if (resolvedPhoto !== undefined) {
      user.profilePhotoUrl = resolvedPhoto;
      user.profilePhoto = resolvedPhoto;
    }

    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully!',
      user: {
        id: user._id,
        _id: user._id,
        fullName: user.fullName,
        phone: user.phone,
        tscNumber: user.tscNumber,
        nationalId: access.verified ? user.nationalId : '',
        canEditTsc: user.canEditTsc,
        currentSchool: user.currentSchool,
        county: user.county,
        subCounty: user.subCounty,
        subjectCombination: user.subjectCombination,
        role: user.role,
        profilePhotoUrl: user.profilePhotoUrl,
        profilePhoto: user.profilePhoto,
      },
    });
  } catch (error) {
    console.error('Update Profile Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error updating profile.',
      error: error.message,
    });
  }
});

// ================================================================
// 7. UPDATE PROFILE PHOTO ENDPOINT (/api/auth/update-photo/:userId)
// ================================================================
router.put('/update-photo/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const { profilePhoto } = req.body;

    if (!userId || !profilePhoto) {
      return res.status(400).json({
        success: false,
        message: 'User ID and profile photo URL are required.',
      });
    }

    const access = checkAccess(req, userId);
    if (!access.ok) {
      return res.status(access.status).json({
        success: false,
        authRequired: access.authRequired || false,
        message: access.message,
      });
    }

    const updatedUser = await User.findById(userId);
    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found.',
      });
    }

    // Save under both keys to ensure database persistence consistency
    updatedUser.profilePhotoUrl = profilePhoto;
    updatedUser.profilePhoto = profilePhoto;
    await updatedUser.save();

    return res.status(200).json({
      success: true,
      message: 'Profile photo updated successfully!',
      profilePhoto: updatedUser.profilePhotoUrl,
    });
  } catch (error) {
    console.error('Update Photo Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error updating profile photo.',
      error: error.message,
    });
  }
});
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

module.exports = router;
