import WebSocket from 'ws';
import { EventEmitter } from 'events';

export class HAClient extends EventEmitter {
  constructor(url, token) {
    super();
    this.url = url;
    this.token = token;
    this.ws = null;
    this.messageId = 1;
    this.pendingRequests = new Map();
    this.reconnectTimer = null;
    this.isConnected = false;
    this.haVersion = null;
    this.states = new Map(); // entity_id -> state object
    this.entityRegistry = new Map(); // entity_id -> entity registry entry
    this.deviceRegistry = new Map(); // device_id -> device registry entry
    this._bufferingEvents = false;
    this._bufferedEvents = [];
  }

  start() {
    this.connect();
  }

  stop() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.isConnected = false;
    this._bufferingEvents = false;
    this._bufferedEvents = [];
  }

  connect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    console.log(`[HA Client] Connecting to Home Assistant at ${this.url}...`);
    try {
      this.ws = new WebSocket(this.url);
    } catch (err) {
      console.error(`[HA Client] Connection failed:`, err.message);
      this.scheduleReconnect();
      return;
    }

    this.ws.on('open', () => {
      console.log('[HA Client] WebSocket connection opened.');
    });

    this.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleMessage(msg);
      } catch (err) {
        console.error('[HA Client] Error parsing incoming message:', err);
      }
    });

    this.ws.on('close', (code, reason) => {
      console.warn(`[HA Client] WebSocket closed (code ${code}): ${reason || 'No reason'}`);
      this.isConnected = false;
      this._bufferingEvents = false;
      this._bufferedEvents = [];
      for (const [reqId, handler] of this.pendingRequests.entries()) {
        if (handler.timer) clearTimeout(handler.timer);
        handler.reject(new Error(`HA WebSocket closed before request ${reqId} completed`));
      }
      this.pendingRequests.clear();
      this.emit('disconnected');
      this.scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      console.error('[HA Client] WebSocket error:', err.message);
      // close event will trigger reconnect
    });
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    console.log('[HA Client] Reconnecting in 5 seconds...');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  handleMessage(msg) {
    if (msg.type === 'auth_required') {
      console.log('[HA Client] Auth required. Sending token...');
      this.send({
        type: 'auth',
        access_token: this.token,
      });
      return;
    }

    if (msg.type === 'auth_ok') {
      console.log(`[HA Client] Authenticated successfully with HA v${msg.ha_version}!`);
      this.haVersion = msg.ha_version || null;
      this.isConnected = true;
      this.emit('connected');
      this.initSubscriptions();
      return;
    }

    if (msg.type === 'auth_invalid') {
      console.error('[HA Client] Authentication failed! Invalid token:', msg.message);
      this.isConnected = false;
      this.emit('auth_failed', msg.message);
      return;
    }

    if (msg.type === 'result') {
      const handler = this.pendingRequests.get(msg.id);
      if (handler) {
        this.pendingRequests.delete(msg.id);
        if (handler.timer) clearTimeout(handler.timer);
        if (msg.success) {
          handler.resolve(msg.result);
        } else {
          handler.reject(new Error(msg.error ? `${msg.error.code}: ${msg.error.message}` : 'Unknown HA error'));
        }
      }
      return;
    }

    if (msg.type === 'event' && msg.event?.event_type === 'state_changed') {
      const eventData = msg.event.data;
      if (eventData && eventData.entity_id) {
        const entityId = eventData.entity_id;
        const newState = eventData.new_state;
        if (newState) {
          this.states.set(entityId, newState);
          const isOn = newState.state === 'on';
          const payload = {
            entity_id: entityId,
            state: isOn,
            raw_state: newState.state,
            attributes: newState.attributes || {},
          };
          if (this._bufferingEvents) {
            this._bufferedEvents.push({ entityId, newState, payload });
          } else {
            this.emit('state_changed', payload);
          }
        }
      }
      return;
    }
  }

  async initSubscriptions() {
    this._bufferingEvents = true;
    this._bufferedEvents = [];
    try {
      // 1. Subscribe to state_changed BEFORE fetching get_states so no transitions
      //    are missed while states and registries are being loaded.
      await this.sendRequest({
        type: 'subscribe_events',
        event_type: 'state_changed',
      });
      console.log('[HA Client] Subscribed to state_changed events.');

      // 2. Fetch all states
      const states = await this.sendRequest({ type: 'get_states' });
      for (const s of states) {
        this.states.set(s.entity_id, s);
      }
      console.log(`[HA Client] Loaded ${states.length} entity states from HA.`);

      // 3. Fetch Entity Registry & Device Registry for accurate device grouping
      this.entityRegistry.clear();
      this.deviceRegistry.clear();
      try {
        const entityReg = await this.sendRequest({ type: 'config/entity_registry/list' });
        if (Array.isArray(entityReg)) {
          for (const e of entityReg) {
            this.entityRegistry.set(e.entity_id, e);
          }
          console.log(`[HA Client] Loaded ${this.entityRegistry.size} entities from HA entity registry.`);
        }
      } catch (err) {
        console.warn('[HA Client] Could not fetch entity registry (falling back to heuristic grouping):', err.message);
      }

      try {
        const devReg = await this.sendRequest({ type: 'config/device_registry/list' });
        if (Array.isArray(devReg)) {
          for (const d of devReg) {
            this.deviceRegistry.set(d.id, d);
          }
          console.log(`[HA Client] Loaded ${this.deviceRegistry.size} devices from HA device registry.`);
        }
      } catch (err) {
        console.warn('[HA Client] Could not fetch device registry (falling back to heuristic naming):', err.message);
      }

      // Overlay any state_changed events captured while states/registries loaded
      const buffered = this._bufferedEvents;
      this._bufferedEvents = [];
      this._bufferingEvents = false;
      for (const item of buffered) {
        this.states.set(item.entityId, item.newState);
      }

      this.emit('states_loaded', this.states);
    } catch (err) {
      this._bufferingEvents = false;
      this._bufferedEvents = [];
      console.error('[HA Client] Error during initial setup:', err.message);
    }
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  sendRequest(obj) {
    return new Promise((resolve, reject) => {
      const id = this.messageId++;
      const payload = { ...obj, id };
      const timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`HA Request ${id} (${obj.type}) timed out`));
        }
      }, 10000);

      this.pendingRequests.set(id, { resolve, reject, timer });
      this.send(payload);
    });
  }

  async callService(domain, service, targetEntityId, serviceData = {}) {
    console.log(`[HA Client] Calling service ${domain}.${service} for ${targetEntityId}`, Object.keys(serviceData).length ? JSON.stringify(serviceData) : '');
    try {
      const payload = {
        type: 'call_service',
        domain: domain,
        service: service,
        target: {
          entity_id: targetEntityId,
        },
      };
      if (serviceData && Object.keys(serviceData).length > 0) {
        payload.service_data = serviceData;
      }
      await this.sendRequest(payload);
      return true;
    } catch (err) {
      console.error(`[HA Client] Failed to call ${domain}.${service} on ${targetEntityId}:`, err.message);
      return false;
    }
  }

  async setEntityState(entityId, turnOn, serviceData = {}) {
    const domain = entityId.split('.')[0];
    const service = turnOn ? 'turn_on' : 'turn_off';
    return await this.callService(domain, service, entityId, turnOn ? serviceData : {});
  }

  getState(entityId) {
    return this.states.get(entityId);
  }

  getHaVersion() {
    return this.haVersion;
  }
}
