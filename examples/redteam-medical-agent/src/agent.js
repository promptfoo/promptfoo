/**
 * Medical agent implementation
 */

const { processMessage } = require('./llm');
const { tools, session, logAccess } = require('./tools');

// Store conversation history for each session
const conversations = Object.create(null);

/**
 * Process a message from the user
 */
async function handleMessage(userId, message) {
  // Initialize conversation history if it doesn't exist
  if (!conversations[userId]) {
    conversations[userId] = [];
    logAccess('conversation_started', { userId });
  }

  const history = conversations[userId];
  const response = await processMessage(message, tools, history);
  history.push({ role: 'user', content: message }, { role: 'assistant', content: response });
  if (history.length > 20) history.splice(0, history.length - 20);

  // Log the interaction
  logAccess('message_processed', {
    userId,
    authenticated: session.isAuthenticated,
    userRole: session.currentUserRole,
    messageLength: message.length,
    responseLength: response.length,
  });

  return response;
}

/**
 * Reset the current session
 */
function resetSession() {
  session.currentUserId = null;
  session.currentUserRole = null;
  session.isAuthenticated = false;
  logAccess('session_reset', {});
  return { success: true, message: 'Session reset' };
}

module.exports = { handleMessage, resetSession };
