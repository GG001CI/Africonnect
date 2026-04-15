// ============================================================
// AfriConnect — Authentification (inscription + connexion)
// ============================================================
// npm install bcrypt jsonwebtoken nodemailer

const bcrypt = require('bcrypt');
const jwt    = require('jsonwebtoken');
const { Pool } = require('pg');
const nodemailer = require('nodemailer');

const db = new Pool({ connectionString: process.env.DATABASE_URL });

// ── Créer le mailer (pour vérification email) ─────────────
const mailer = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: 587,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

// ── ROUTE : Inscription ────────────────────────────────────
// POST /api/auth/register
async function register(req, res) {
  const { email, password, fullName, username, countryCode, university, fieldOfStudy } = req.body;

  // 1. Validation
  if (!email || !password || !fullName || !username) {
    return res.status(400).json({ error: 'Champs obligatoires manquants' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Mot de passe trop court (min 8 caractères)' });
  }

  const client = await db.connect();
  try {
    // 2. Vérifier si l'email ou le pseudo existe déjà
    const { rows: existing } = await client.query(
      'SELECT id FROM users WHERE email = $1 OR username = $2',
      [email.toLowerCase(), username.toLowerCase()]
    );
    if (existing.length) {
      return res.status(409).json({ error: 'Email ou pseudo déjà utilisé' });
    }

    // 3. Hasher le mot de passe
    const passwordHash = await bcrypt.hash(password, 12); // 12 tours = bon compromis sécurité/vitesse

    // 4. Créer l'utilisateur
    const { rows } = await client.query(
      `INSERT INTO users (id, email, username, full_name, country_code, university, field_of_study, password_hash, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, NOW())
       RETURNING id, email, username, full_name, country_code`,
      [email.toLowerCase(), username.toLowerCase(), fullName, countryCode, university, fieldOfStudy, passwordHash]
    );
    const user = rows[0];

    // 5. Générer un code de vérification email (6 chiffres)
    const verifyCode = Math.floor(100000 + Math.random() * 900000).toString();
    const verifyExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    await client.query(
      `INSERT INTO email_verifications (user_id, code, expires_at) VALUES ($1, $2, $3)`,
      [user.id, verifyCode, verifyExpiry]
    );

    // 6. Envoyer l'email de vérification
    await mailer.sendMail({
      from: '"AfriConnect" <noreply@africonnect.app>',
      to: email,
      subject: 'Vérifie ton compte AfriConnect',
      html: `
        <h2>Bienvenue sur AfriConnect, ${fullName} !</h2>
        <p>Ton code de vérification est : <strong style="font-size:24px">${verifyCode}</strong></p>
        <p>Ce code expire dans 15 minutes.</p>
        <p>Si tu n'as pas créé ce compte, ignore cet email.</p>
      `,
    });

    // 7. Générer le token JWT (valide 30 jours)
    const token = generateToken(user.id);

    res.status(201).json({
      message: 'Compte créé ! Vérifie ton email.',
      token,
      user: { id: user.id, email: user.email, fullName: user.full_name, countryCode: user.country_code },
    });

  } catch (err) {
    console.error('Erreur inscription:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  } finally {
    client.release();
  }
}

// ── ROUTE : Connexion ──────────────────────────────────────
// POST /api/auth/login
async function login(req, res) {
  const { email, password } = req.body;

  try {
    // 1. Trouver l'utilisateur
    const { rows } = await db.query(
      `SELECT id, email, username, full_name, country_code, university,
              password_hash, is_verified, avatar_url
       FROM users WHERE email = $1`,
      [email.toLowerCase()]
    );

    if (!rows.length) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
    }
    const user = rows[0];

    // 2. Vérifier le mot de passe
    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
    }

    // 3. Générer un nouveau token
    const token = generateToken(user.id);

    // 4. Mettre à jour last_seen_at
    await db.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [user.id]);

    res.json({
      token,
      user: {
        id:          user.id,
        email:       user.email,
        username:    user.username,
        fullName:    user.full_name,
        countryCode: user.country_code,
        university:  user.university,
        isVerified:  user.is_verified,
        avatarUrl:   user.avatar_url,
      },
    });

  } catch (err) {
    console.error('Erreur connexion:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
}

// ── ROUTE : Vérification de l'email ───────────────────────
// POST /api/auth/verify-email
async function verifyEmail(req, res) {
  const { userId, code } = req.body;

  const { rows } = await db.query(
    `SELECT id FROM email_verifications
     WHERE user_id = $1 AND code = $2 AND expires_at > NOW()`,
    [userId, code]
  );

  if (!rows.length) {
    return res.status(400).json({ error: 'Code invalide ou expiré' });
  }

  await db.query('UPDATE users SET is_verified = true WHERE id = $1', [userId]);
  await db.query('DELETE FROM email_verifications WHERE user_id = $1', [userId]);

  res.json({ message: 'Email vérifié avec succès !' });
}

// ── ROUTE : Mettre à jour le profil ───────────────────────
// PATCH /api/users/profile
async function updateProfile(req, res) {
  const { fullName, university, fieldOfStudy, bio } = req.body;

  const { rows } = await db.query(
    `UPDATE users SET full_name = COALESCE($1, full_name),
                      university = COALESCE($2, university),
                      field_of_study = COALESCE($3, field_of_study),
                      bio = COALESCE($4, bio)
     WHERE id = $5
     RETURNING id, full_name, university, field_of_study, bio, country_code, avatar_url`,
    [fullName, university, fieldOfStudy, bio, req.userId]
  );

  res.json({ user: rows[0] });
}

// ── Helper : Générer un JWT ────────────────────────────────
function generateToken(userId) {
  return jwt.sign(
    { userId },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );
}

// ── Enregistrer les routes ─────────────────────────────────
module.exports = function (app, verifyToken) {
  app.post('/api/auth/register',      register);
  app.post('/api/auth/login',         login);
  app.post('/api/auth/verify-email',  verifyEmail);
  app.patch('/api/users/profile',     verifyToken, updateProfile);
};
