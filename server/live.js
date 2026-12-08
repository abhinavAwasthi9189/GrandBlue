'use strict';

// Shared WebSocket fan-out for the live group view.
//
// This lives in a plain module rather than as Fastify decorators because
// Fastify plugins are encapsulated: a decorator added inside server/study.js is
// not visible to sibling plugins (server/studyRuns.js, server/goals.js). Every
// plugin can require this module and reach the same connections.

const { getMemberState } = require('./studyState');
const { GROUP_COLORS } = require('./colors');
const runEngine = require('./runEngine');

// groupId -> Set of open WebSocket connections.
const connections = new Map();

function addConnection(ws) {
  if (!connections.has(ws.groupId)) connections.set(ws.groupId, new Set());
  connections.get(ws.groupId).add(ws);
}

function removeConnection(ws) {
  const set = connections.get(ws.groupId);
  if (set) {
    set.delete(ws);
    if (set.size === 0) connections.delete(ws.groupId);
  }
}

// Send a message to everyone in one group, adding the server clock.
function broadcast(groupId, message) {
  const set = connections.get(groupId);
  if (!set) return;
  const data = JSON.stringify(Object.assign(message, { server_now_ms: Date.now() }));
  for (const ws of set) if (ws.readyState === 1) ws.send(data);
}

// Tell every group the user belongs to that the user's state changed.
function broadcastUser(db, userId) {
  const groups = db.prepare(
    "SELECT m.group_id, m.color_index FROM memberships m WHERE m.user_id = ? AND m.status = 'active'"
  ).all(userId);
  const state = getMemberState(db, userId);
  for (const g of groups) {
    broadcast(g.group_id, {
      type: 'update',
      member: Object.assign({}, state, {
        color: GROUP_COLORS[g.color_index] || GROUP_COLORS[0],
      }),
    });
  }
}

// Send a `run_update` to every WebSocket the user has open (any group). This is
// the user's own channel; unlike the group messages it may include goal/task
// names.
function broadcastUserRun(db, userId) {
  const payload = JSON.stringify({
    type: 'run_update',
    run: runEngine.runView(db, runEngine.getActiveRun(db, userId), Date.now()),
    server_now_ms: Date.now(),
  });
  for (const set of connections.values()) {
    for (const ws of set) {
      if (ws.userId === userId && ws.readyState === 1) ws.send(payload);
    }
  }
}

// Check if a user has any open WebSocket connection (app is visible).
function userHasConnections(userId) {
  for (const set of connections.values()) {
    for (const ws of set) {
      if (ws.userId === userId) return true;
    }
  }
  return false;
}

module.exports = { connections, addConnection, removeConnection, broadcast, broadcastUser, broadcastUserRun, userHasConnections };
