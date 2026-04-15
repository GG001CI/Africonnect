// ============================================================
// AfriConnect — Serveur Chat (Node.js + Socket.io)
// ============================================================
// Commandes pour démarrer :
//   npm init -y
//   npm install express socket.io pg redis jsonwebtoken bcrypt dotenv cors
//   node server.js

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const redis = require('redis');
require('dotenv').config();

// ── Application & serveur HTTP ──────────────────────────────
const app = express();
const server = http.createServer(app);
app.use(express.json());
app.use(require('cors')({ origin: process.env.ALLOWED_ORIGINS?.split(',') }));

// ── PostgreSQL ──────────────────────────────────────────────
const db = new Pool({
  host:     process.env.DB_HOST,
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  port:     5432,
  max: 20,                // max 20 connexions simultanées
  idleTimeoutMillis: 30000,
});

// ── Redis (cache conversations actives) ────────────────────
const redisClient = redis.createClient({ url: process.env.REDIS_URL });
redisClient.connect().then(() => console.log('Redis connecté'));

// ── Socket.io ──────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: process.env.ALLOWED_ORIGINS?.split(','), methods: ['GET', 'POST'] },
  pingTimeout: 60000,    // 60s avant de déconnecter (connexions lentes)
  pingInterval: 25000,
});

// ── Middleware : vérifier le token JWT à la connexion ──────
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Non authentifié'));

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.userId = decoded.userId;

    // Charger les infos utilisateur
    const { rows } = await db.query(
      'SELECT id, full_name, country_code, university FROM users WHERE id = $1',
      [decoded.userId]
    );
    if (!rows.length) return next(new Error('Utilisateur introuvable'));
    socket.user = rows[0];

    next();
  } catch (err) {
    next(new Error('Token invalide'));
  }
});

// ── Événements Socket.io ───────────────────────────────────
io.on('connection', async (socket) => {
  console.log(`Connecté : ${socket.user.full_name} (${socket.userId})`);

  // Marquer l'utilisateur comme "en ligne" dans Redis
  await redisClient.set(`online:${socket.userId}`, '1', { EX: 300 });

  // Rejoindre automatiquement toutes les conversations de l'utilisateur
  const { rows: convs } = await db.query(
    'SELECT conversation_id FROM participants WHERE user_id = $1',
    [socket.userId]
  );
  convs.forEach(c => socket.join(`conv:${c.conversation_id}`));

  // ────────────────────────────────────────────────────────
  // ÉVÉNEMENT : Envoyer un message
  // ────────────────────────────────────────────────────────
  socket.on('send_message', async (data, callback) => {
    const { conversationId, content, type = 'text', fileUrl, replyToId } = data;

    try {
      // 1. Vérifier que l'utilisateur est bien membre de cette conversation
      const { rows: check } = await db.query(
        'SELECT 1 FROM participants WHERE conversation_id = $1 AND user_id = $2',
        [conversationId, socket.userId]
      );
      if (!check.length) return callback({ error: 'Accès refusé' });

      // 2. Sauvegarder le message en base de données
      const { rows } = await db.query(
        `INSERT INTO messages (id, conversation_id, sender_id, content, type, file_url, reply_to_id, sent_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, NOW())
         RETURNING *`,
        [conversationId, socket.userId, content, type, fileUrl || null, replyToId || null]
      );
      const message = rows[0];

      // 3. Mettre à jour l'horodatage de la conversation (pour le tri de la liste)
      await db.query(
        'UPDATE conversations SET last_message_at = NOW() WHERE id = $1',
        [conversationId]
      );

      // 4. Construire le payload complet avec les infos de l'expéditeur
      const payload = {
        ...message,
        sender: {
          id:          socket.userId,
          full_name:   socket.user.full_name,
          country_code: socket.user.country_code,
        },
      };

      // 5. Diffuser à tous les membres de la conversation
      io.to(`conv:${conversationId}`).emit('new_message', payload);

      // 6. Pour les membres hors ligne → envoyer une notification push
      await notifyOfflineMembers(conversationId, socket.userId, message);

      // 7. Confirmer l'envoi à l'expéditeur
      callback({ success: true, messageId: message.id });

    } catch (err) {
      console.error('Erreur send_message:', err);
      callback({ error: 'Erreur serveur' });
    }
  });

  // ────────────────────────────────────────────────────────
  // ÉVÉNEMENT : Marquer les messages comme lus
  // ────────────────────────────────────────────────────────
  socket.on('mark_read', async ({ conversationId }) => {
    await db.query(
      `UPDATE participants SET last_read_at = NOW()
       WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, socket.userId]
    );
    // Notifier les autres membres que les messages sont lus (double coche bleue)
    socket.to(`conv:${conversationId}`).emit('messages_read', {
      conversationId,
      readBy: socket.userId,
      readAt: new Date(),
    });
  });

  // ────────────────────────────────────────────────────────
  // ÉVÉNEMENT : "Est en train d'écrire..."
  // ────────────────────────────────────────────────────────
  socket.on('typing_start', ({ conversationId }) => {
    socket.to(`conv:${conversationId}`).emit('user_typing', {
      userId: socket.userId,
      name: socket.user.full_name,
      conversationId,
    });
  });

  socket.on('typing_stop', ({ conversationId }) => {
    socket.to(`conv:${conversationId}`).emit('user_stop_typing', {
      userId: socket.userId,
      conversationId,
    });
  });

  // ────────────────────────────────────────────────────────
  // DÉCONNEXION
  // ────────────────────────────────────────────────────────
  socket.on('disconnect', async () => {
    await redisClient.del(`online:${socket.userId}`);
    // Mettre à jour last_seen_at en base
    await db.query(
      'UPDATE users SET last_seen_at = NOW() WHERE id = $1',
      [socket.userId]
    );
    console.log(`Déconnecté : ${socket.user.full_name}`);
  });
});

// ── REST API : Historique des messages (pagination) ────────
app.get('/api/conversations/:id/messages', verifyToken, async (req, res) => {
  const { id } = req.params;
  const { before, limit = 50 } = req.query;    // before = timestamp pour la pagination

  // Vérifier l'accès
  const { rows: access } = await db.query(
    'SELECT 1 FROM participants WHERE conversation_id = $1 AND user_id = $2',
    [id, req.userId]
  );
  if (!access.length) return res.status(403).json({ error: 'Accès refusé' });

  // Charger les messages (du plus récent au plus ancien)
  const query = before
    ? `SELECT m.*, u.full_name as sender_name, u.country_code as sender_country
       FROM messages m JOIN users u ON m.sender_id = u.id
       WHERE m.conversation_id = $1 AND m.sent_at < $2
       ORDER BY m.sent_at DESC LIMIT $3`
    : `SELECT m.*, u.full_name as sender_name, u.country_code as sender_country
       FROM messages m JOIN users u ON m.sender_id = u.id
       WHERE m.conversation_id = $1
       ORDER BY m.sent_at DESC LIMIT $2`;

  const params = before ? [id, before, limit] : [id, limit];
  const { rows } = await db.query(query, params);

  res.json({ messages: rows.reverse() });   // renvoyer dans l'ordre chronologique
});

// ── REST API : Créer une conversation ─────────────────────
app.post('/api/conversations', verifyToken, async (req, res) => {
  const { type, name, participantIds } = req.body;
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO conversations (id, type, name, created_by, last_message_at)
       VALUES (gen_random_uuid(), $1, $2, $3, NOW()) RETURNING *`,
      [type, name || null, req.userId]
    );
    const conv = rows[0];

    // Ajouter tous les participants (y compris le créateur)
    const allParticipants = [...new Set([req.userId, ...participantIds])];
    for (const uid of allParticipants) {
      await client.query(
        `INSERT INTO participants (conversation_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, NOW())`,
        [conv.id, uid, uid === req.userId ? 'admin' : 'member']
      );
    }

    await client.query('COMMIT');
    res.json({ conversation: conv });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Erreur création conversation' });
  } finally {
    client.release();
  }
});

// ── Fonction : Notifications push hors ligne ───────────────
async function notifyOfflineMembers(conversationId, senderId, message) {
  const { rows: members } = await db.query(
    `SELECT user_id FROM participants
     WHERE conversation_id = $1 AND user_id != $2`,
    [conversationId, senderId]
  );

  for (const member of members) {
    const isOnline = await redisClient.exists(`online:${member.user_id}`);
    if (!isOnline) {
      // TODO : intégrer Firebase Cloud Messaging (FCM) ici
      // fcm.send({ token: member.fcm_token, notification: { body: message.content } })
      console.log(`Notification push à envoyer à : ${member.user_id}`);
    }
  }
}

// ── Middleware : Vérifier le JWT (REST) ───────────────────
function verifyToken(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Non authentifié' });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = decoded.userId;
    next();
  } catch {
    res.status(401).json({ error: 'Token invalide' });
  }
}

// ── Démarrage ──────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`AfriConnect serveur démarré sur le port ${PORT}`);
});