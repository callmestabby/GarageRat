'use strict';

// How the firmware's entities appear in Homey. A device only gets the capabilities whose entity its
// firmware has: Security+ 1.0 and dry contact builds have fewer than Security+ 2.0 ones.

// Every device has these, from the door itself
const DOOR_CAPABILITIES = ['garagedoor_closed', 'door_state', 'door_position', 'button.stop'];
// Maintenance actions that need no entity
const APP_CAPABILITIES = ['button.update_firmware'];

const setLight = (client, entity, value) => client.setLight(entity, value);
const setSwitch = (client, entity, value) => client.setSwitch(entity, value);
const setLock = (client, entity, value) => client.setLock(entity, value);

/**
 * ids:   the entity's name in the board configs, in lower case with underscores
 * write: sends a new value; without it the capability is read only
 */
const CAPABILITIES = {
  alarm_obstruction: { platform: 'binary_sensor', ids: ['obstruction'] },
  alarm_motion: { platform: 'binary_sensor', ids: ['motion'] },
  alarm_close_refused: { platform: 'binary_sensor', ids: ['close_refused'] },
  alarm_manually_operated: { platform: 'binary_sensor', ids: ['manually_operated'] },
  opener_light: { platform: 'light', ids: ['light'], write: setLight },
  remotes_locked: { platform: 'lock', ids: ['lock_remotes'], write: setLock },
  auto_close_hold: { platform: 'switch', ids: ['auto_close_hold'], write: setSwitch },
  auto_close_time: {
    platform: 'select',
    ids: ['auto_close_time'],
    write: (client, entity, value) => {
      if (!entity.options.includes(value) || value === 'Other') throw new Error('Pick Off or a number of minutes');
      client.setSelect(entity, value);
    },
  },
  auto_close_state: { platform: 'text_sensor', ids: ['auto_close_state'] },
  auto_close_at: { platform: 'text_sensor', ids: ['auto_close_at'], format: 'time' },
  opener_battery: { platform: 'text_sensor', ids: ['opener_battery'] },
  learn_mode: { platform: 'switch', ids: ['learn'], write: setSwitch },
  parking_laser: { platform: 'switch', ids: ['laser'], write: setSwitch },
  status_led: { platform: 'switch', ids: ['led'], write: setSwitch },
  vehicle_detected: { platform: 'binary_sensor', ids: ['vehicle_detected'] },
  vehicle_arriving: { platform: 'binary_sensor', ids: ['vehicle_arriving'] },
  vehicle_leaving: { platform: 'binary_sensor', ids: ['vehicle_leaving'] },
  measure_vehicle_distance: { platform: 'sensor', ids: ['vehicle_distance_actual_filtered'] },
  wall_button: { platform: 'binary_sensor', ids: ['button'] },
  light_button: { platform: 'binary_sensor', ids: ['light_button'] },
  motor_running: { platform: 'binary_sensor', ids: ['motor'] },
  input_open: { platform: 'binary_sensor', ids: ['dry_contact_open', 'open_limit_switch'] },
  input_close: { platform: 'binary_sensor', ids: ['dry_contact_close', 'close_limit_switch'] },
  input_light: { platform: 'binary_sensor', ids: ['dry_contact_light'] },
  meter_openings: { platform: 'sensor', ids: ['openings'] },
  measure_paired_devices: { platform: 'sensor', ids: ['paired_devices'] },
  measure_encoder: { platform: 'sensor', ids: ['encoder'] },
  measure_voltage: { platform: 'sensor', ids: ['voltage'] },
  measure_signal_strength: { platform: 'sensor', ids: ['wifi_signal'] },
  'button.restart': { platform: 'button', ids: ['restart'], button: true },
  'button.sync': { platform: 'button', ids: ['sync'], button: true },
  'button.reset_calibration': { platform: 'button', ids: ['encoder_calibration_reset'], button: true },
};

// The opener ignores a ratgdo whose client ID or rolling code is wrong, so Flows can read these but
// not set them
const READ_ONLY_NUMBERS = ['rolling_code_counter', 'client_id'];

/** The capabilities for a list of entities, in the order Homey shows them. */
function capabilitiesFor(entities) {
  const matching = Object.entries(CAPABILITIES)
    .filter(([, spec]) => entities.some((entity) => entity.platform === spec.platform && spec.ids.includes(entity.id)))
    .map(([capability]) => capability);
  return [...DOOR_CAPABILITIES, ...matching, ...APP_CAPABILITIES];
}

/** The capability that shows an entity, if there is one. */
function capabilityFor(entity) {
  return Object.keys(CAPABILITIES).find((capability) => {
    const spec = CAPABILITIES[capability];
    return !spec.button && spec.platform === entity.platform && spec.ids.includes(entity.id);
  });
}

/**
 * The door's state from the cover's. A door that stopped part-way is idle too, only its position
 * tells the difference.
 */
function doorState({ position, operation }) {
  if (operation !== 'idle') return operation;
  if (position <= 0) return 'closed';
  return position >= 1 ? 'open' : 'stopped';
}

/** An entity's state as text and number, for the Flow cards that work with any entity. */
function describeState(entity, state) {
  if (state === null || state === undefined) return { text: '', number: 0 };
  if (entity.platform === 'cover') {
    return { text: doorState(state), number: Math.round(state.position * 100) };
  }
  if (typeof state === 'boolean') {
    const words = entity.platform === 'lock' ? ['unlocked', 'locked'] : ['off', 'on'];
    return { text: words[Number(state)], number: Number(state) };
  }
  if (typeof state === 'number') {
    const rounded = Number(state.toFixed(3)); // the device sends 32 bit floats
    return { text: String(rounded), number: rounded };
  }
  return { text: state, number: Number.parseFloat(state) || 0 };
}

module.exports = {
  CAPABILITIES,
  DOOR_CAPABILITIES,
  APP_CAPABILITIES,
  READ_ONLY_NUMBERS,
  capabilitiesFor,
  capabilityFor,
  doorState,
  describeState,
};
