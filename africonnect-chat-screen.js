// ============================================================
// AfriConnect — Client Chat React Native
// ============================================================
// Installation :
//   npx create-expo-app AfriConnect
//   cd AfriConnect
//   npm install socket.io-client @react-native-async-storage/async-storage
//   npm install expo-image-picker expo-document-picker expo-notifications

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, TextInput, FlatList, TouchableOpacity,
  StyleSheet, KeyboardAvoidingView, Platform, ActivityIndicator
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { io } from 'socket.io-client';

const SERVER_URL = 'https://api.africonnect.app'; // Remplace par ton serveur

// ── Hook : Connexion Socket.io ─────────────────────────────
export function useChat(conversationId) {
  const socketRef = useRef(null);
  const [messages, setMessages]         = useState([]);
  const [isConnected, setIsConnected]   = useState(false);
  const [typingUsers, setTypingUsers]   = useState([]);
  const [isLoading, setIsLoading]       = useState(true);

  // Connexion au serveur
  useEffect(() => {
    let socket;

    async function connect() {
      const token = await AsyncStorage.getItem('auth_token');
      if (!token) return;

      socket = io(SERVER_URL, {
        auth: { token },
        transports: ['websocket'],   // Éviter le polling HTTP (plus lent)
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 10000, // Attendre max 10s entre les tentatives
      });

      socket.on('connect', () => {
        console.log('Socket connecté');
        setIsConnected(true);
        loadHistory();              // Charger l'historique dès la connexion
      });

      socket.on('disconnect', () => {
        console.log('Socket déconnecté, reconnexion...');
        setIsConnected(false);
      });

      // Nouveau message reçu
      socket.on('new_message', (message) => {
        setMessages(prev => [...prev, message]);
        // Marquer automatiquement comme lu si l'écran est actif
        socket.emit('mark_read', { conversationId });
      });

      // Indicateur de frappe
      socket.on('user_typing', ({ name }) => {
        setTypingUsers(prev => prev.includes(name) ? prev : [...prev, name]);
      });

      socket.on('user_stop_typing', ({ userId }) => {
        setTypingUsers(prev => prev.filter(u => u.userId !== userId));
      });

      socketRef.current = socket;
    }

    connect();
    return () => socket?.disconnect();
  }, [conversationId]);

  // Charger l'historique via REST API (les 50 derniers messages)
  async function loadHistory() {
    try {
      const token = await AsyncStorage.getItem('auth_token');
      const res = await fetch(
        `${SERVER_URL}/api/conversations/${conversationId}/messages`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const data = await res.json();
      setMessages(data.messages || []);
    } catch (err) {
      console.error('Erreur chargement historique:', err);
    } finally {
      setIsLoading(false);
    }
  }

  // Envoyer un message
  const sendMessage = useCallback((content, type = 'text', fileUrl = null) => {
    if (!socketRef.current?.connected) {
      // Mode hors ligne : stocker localement et envoyer dès la reconnexion
      queueOfflineMessage({ conversationId, content, type, fileUrl });
      return;
    }
    socketRef.current.emit('send_message',
      { conversationId, content, type, fileUrl },
      (response) => {
        if (response.error) console.error('Erreur envoi:', response.error);
      }
    );
  }, [conversationId]);

  // Indicateur de frappe
  const startTyping  = () => socketRef.current?.emit('typing_start',  { conversationId });
  const stopTyping   = () => socketRef.current?.emit('typing_stop',   { conversationId });

  return { messages, isConnected, isLoading, typingUsers, sendMessage, startTyping, stopTyping };
}

// ── File d'attente hors ligne ──────────────────────────────
async function queueOfflineMessage(message) {
  const existing = JSON.parse(await AsyncStorage.getItem('offline_queue') || '[]');
  existing.push({ ...message, queuedAt: Date.now() });
  await AsyncStorage.setItem('offline_queue', JSON.stringify(existing));
}

async function flushOfflineQueue(socket) {
  const queue = JSON.parse(await AsyncStorage.getItem('offline_queue') || '[]');
  if (!queue.length) return;

  for (const msg of queue) {
    await new Promise((resolve) => {
      socket.emit('send_message', msg, () => resolve());
    });
  }
  await AsyncStorage.removeItem('offline_queue');
  console.log(`${queue.length} message(s) hors ligne envoyés`);
}

// ── Composant : Bulle de message ───────────────────────────
function MessageBubble({ message, currentUserId }) {
  const isMine = message.sender_id === currentUserId;

  return (
    <View style={[styles.bubbleWrapper, isMine ? styles.myWrapper : styles.theirWrapper]}>
      {!isMine && (
        <Text style={styles.senderName}>
          {message.sender?.full_name} · {message.sender?.country_code}
        </Text>
      )}
      <View style={[styles.bubble, isMine ? styles.myBubble : styles.theirBubble]}>
        <Text style={[styles.bubbleText, isMine ? styles.myText : styles.theirText]}>
          {message.content}
        </Text>
      </View>
      <Text style={[styles.timeText, isMine ? styles.myTime : styles.theirTime]}>
        {new Date(message.sent_at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
        {isMine && '  ✓✓'}
      </Text>
    </View>
  );
}

// ── Composant : Écran de chat principal ───────────────────
export default function ChatScreen({ route }) {
  const { conversationId, conversationName, currentUserId } = route.params;
  const [inputText, setInputText] = useState('');
  const flatListRef = useRef(null);
  const typingTimer = useRef(null);

  const {
    messages, isConnected, isLoading,
    typingUsers, sendMessage, startTyping, stopTyping
  } = useChat(conversationId);

  // Scroller vers le bas quand un nouveau message arrive
  useEffect(() => {
    if (messages.length > 0) {
      setTimeout(() => flatListRef.current?.scrollToEnd({ animated: true }), 100);
    }
  }, [messages]);

  function handleSend() {
    const text = inputText.trim();
    if (!text) return;
    sendMessage(text);
    setInputText('');
    stopTyping();
  }

  function handleTyping(text) {
    setInputText(text);
    startTyping();
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(stopTyping, 2000); // Arrêter après 2s d'inactivité
  }

  if (isLoading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" />
        <Text style={styles.loadingText}>Chargement des messages...</Text>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={90}
    >
      {/* Barre de statut connexion */}
      {!isConnected && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineText}>Hors ligne — Les messages seront envoyés dès la reconnexion</Text>
        </View>
      )}

      {/* Liste des messages */}
      <FlatList
        ref={flatListRef}
        data={messages}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <MessageBubble message={item} currentUserId={currentUserId} />
        )}
        contentContainerStyle={styles.messagesList}
        showsVerticalScrollIndicator={false}
      />

      {/* Indicateur "est en train d'écrire..." */}
      {typingUsers.length > 0 && (
        <Text style={styles.typingIndicator}>
          {typingUsers.join(', ')} est en train d'écrire...
        </Text>
      )}

      {/* Barre d'envoi */}
      <View style={styles.inputBar}>
        <TouchableOpacity style={styles.attachBtn}>
          <Text style={styles.attachIcon}>+</Text>
        </TouchableOpacity>

        <TextInput
          style={styles.input}
          value={inputText}
          onChangeText={handleTyping}
          placeholder="Message..."
          multiline
          maxLength={2000}
        />

        <TouchableOpacity
          style={[styles.sendBtn, !inputText.trim() && styles.sendBtnDisabled]}
          onPress={handleSend}
          disabled={!inputText.trim()}
        >
          <Text style={styles.sendIcon}>›</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

// ── Styles ─────────────────────────────────────────────────
const BLUE = '#378ADD';
const BLUE_LIGHT = '#E6F1FB';

const styles = StyleSheet.create({
  container:         { flex: 1, backgroundColor: '#F8F8F6' },
  loadingContainer:  { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  loadingText:       { color: '#888', fontSize: 14 },

  offlineBanner:     { backgroundColor: '#FEF3C7', padding: 8, alignItems: 'center' },
  offlineText:       { fontSize: 12, color: '#92400E' },

  messagesList:      { paddingHorizontal: 16, paddingVertical: 12, gap: 6 },

  bubbleWrapper:     { marginVertical: 2, maxWidth: '78%' },
  myWrapper:         { alignSelf: 'flex-end', alignItems: 'flex-end' },
  theirWrapper:      { alignSelf: 'flex-start', alignItems: 'flex-start' },

  senderName:        { fontSize: 11, color: '#888', marginBottom: 2, marginLeft: 4 },

  bubble:            { borderRadius: 14, paddingHorizontal: 14, paddingVertical: 9 },
  myBubble:          { backgroundColor: BLUE_LIGHT, borderBottomRightRadius: 4 },
  theirBubble:       { backgroundColor: '#fff', borderBottomLeftRadius: 4, borderWidth: 0.5, borderColor: '#ddd' },

  bubbleText:        { fontSize: 14, lineHeight: 20 },
  myText:            { color: '#0C447C' },
  theirText:         { color: '#1a1a1a' },

  timeText:          { fontSize: 11, color: '#aaa', marginTop: 2 },
  myTime:            { textAlign: 'right', marginRight: 4 },
  theirTime:         { textAlign: 'left', marginLeft: 4 },

  typingIndicator:   { paddingHorizontal: 20, paddingBottom: 4, fontSize: 12, color: '#888', fontStyle: 'italic' },

  inputBar:          { flexDirection: 'row', alignItems: 'flex-end', padding: 12, gap: 8,
                       borderTopWidth: 0.5, borderTopColor: '#E0E0E0', backgroundColor: '#fff' },
  attachBtn:         { width: 36, height: 36, borderRadius: 18, backgroundColor: '#F0F0F0',
                       alignItems: 'center', justifyContent: 'center' },
  attachIcon:        { fontSize: 22, color: '#666', lineHeight: 26 },
  input:             { flex: 1, minHeight: 36, maxHeight: 120, paddingHorizontal: 14,
                       paddingVertical: 8, backgroundColor: '#F5F5F5', borderRadius: 20,
                       fontSize: 14, color: '#1a1a1a' },
  sendBtn:           { width: 36, height: 36, borderRadius: 18, backgroundColor: BLUE,
                       alignItems: 'center', justifyContent: 'center' },
  sendBtnDisabled:   { backgroundColor: '#ccc' },
  sendIcon:          { fontSize: 22, color: '#fff', fontWeight: '500', lineHeight: 28, paddingLeft: 2 },
});
