'use strict';

const Homey = require('homey');
const { inspect, normalizeMac, DEFAULT_PORT } = require('../../lib/esphome-client');
const {
  CAPABILITIES, DOOR_CAPABILITIES, APP_CAPABILITIES, READ_ONLY_NUMBERS, capabilitiesFor, describeState,
} = require('../../lib/entities');

class RatgdoDriver extends Homey.Driver {
  async onInit() {
    this.registerFlowCards();

    // The strategy is used here instead of in the driver's manifest, where Homey would mark a device
    // as unavailable without it: mDNS often does not get through to a server in a container
    this.discovery = this.homey.discovery.getStrategy('ratgdo');
    const follow = (result) => {
      result.on('addressChanged', () => this.onDiscovered(result));
      this.onDiscovered(result);
    };
    this.discovery.on('result', follow);
    Object.values(this.discovery.getDiscoveryResults()).forEach(follow);
  }

  onDiscovered(result) {
    const device = this.getDevices().find((entry) => entry.getData().id === this.idOf(result));
    device?.onDiscovered(result.address, result.port);
  }

  idOf(result) {
    return normalizeMac(result.txt?.mac ?? result.id);
  }

  // Pairing

  async onPair(session) {
    let manual = null;

    session.setHandler('manual', async ({ address, encryptionKey }) => {
      const [, host, port] = /^([^:/\s]+)(?::(\d+))?$/.exec(String(address).trim()) ?? [];
      if (!host) throw new Error(this.homey.__('pair.invalid_address'));
      const settings = {
        address: host, port: Number(port) || DEFAULT_PORT, encryption_key: String(encryptionKey ?? '').trim(),
      };
      const { deviceInfo, entities } = await inspect({
        host: settings.address, port: settings.port, encryptionKey: settings.encryption_key,
      });
      if (!entities.some(({ platform }) => platform === 'cover')) throw new Error(this.homey.__('pair.no_door'));
      manual = {
        name: deviceInfo.friendlyName || deviceInfo.name,
        data: { id: deviceInfo.mac },
        settings,
        capabilities: capabilitiesFor(entities),
      };
    });

    session.setHandler('search', async () => {
      manual = null;
    });

    session.setHandler('list_devices', async () => {
      if (manual) return [manual];
      return Object.values(this.discovery.getDiscoveryResults()).map((result) => ({
        name: result.txt.friendly_name || result.name || 'ratgdo',
        data: { id: this.idOf(result) },
        settings: { address: result.address, port: Number(result.port) || DEFAULT_PORT },
        // The rest follows as soon as the device is connected
        capabilities: [...DOOR_CAPABILITIES, 'alarm_obstruction', ...APP_CAPABILITIES],
      }));
    });
  }

  // Flow

  registerFlowCards() {
    const { flow } = this.homey;

    flow.getDeviceTriggerCard('door_became')
      .registerRunListener(async (args, state) => args.state === state.state);
    flow.getConditionCard('door_state_is')
      .registerRunListener(async ({ device, state }) => device.getCapabilityValue('door_state') === state);
    flow.getConditionCard('door_position_above')
      .registerRunListener(async ({ device, position }) => device.getCapabilityValue('door_position') > position);
    flow.getActionCard('door_stop').registerRunListener(async ({ device }) => device.stopDoor());
    flow.getActionCard('door_set_position')
      .registerRunListener(async ({ device, position }) => device.moveDoor(position));

    for (const { id } of this.homey.manifest.flow.conditions) {
      const capability = id.replace(/^is_/, '');
      if (id === capability || !CAPABILITIES[capability]) continue;
      flow.getConditionCard(id)
        .registerRunListener(async ({ device }) => device.getCapabilityValue(capability) === true);
    }
    for (const { id } of this.homey.manifest.flow.actions) {
      const capability = id.replace(/^switch_/, '');
      if (id === capability || !CAPABILITIES[capability]) continue;
      flow.getActionCard(id).registerRunListener(async ({ device, state }) => {
        const value = state === 'toggle' ? !device.getCapabilityValue(capability) : state === 'on';
        device.write(capability, value);
      });
    }

    flow.getConditionCard('auto_close_state_is')
      .registerRunListener(async ({ device, state }) => device.getCapabilityValue('auto_close_state') === state);
    flow.getActionCard('auto_close_set_time')
      .registerRunListener(async ({ device, time }) => device.write('auto_close_time', time));
    flow.getConditionCard('opener_battery_is')
      .registerRunListener(async ({ device, state }) => device.getCapabilityValue('opener_battery') === state);

    this.registerEntityCards(flow);

    flow.getConditionCard('firmware_update_exists')
      .registerRunListener(async ({ device }) => {
        await device.checkFirmware();
        return device.updateAvailable;
      });
    flow.getActionCard('firmware_install').registerRunListener(async ({ device }) => {
      await device.checkFirmware();
      if (device.updateAvailable || device.isCustomBuild) await device.startUpdate();
    });
  }

  /** The cards that work with any entity, for what has no card of its own. */
  registerEntityCards(flow) {
    const suggest = (card, accept = () => true) => card
      .registerArgumentAutocompleteListener('entity', async (query, { device }) => device.listEntities()
        .filter((entity) => accept(entity) && entity.name.toLowerCase().includes(query.toLowerCase()))
        .map((entity) => ({ id: String(entity.key), name: entity.name })));
    const hasState = ({ platform }) => platform !== 'button';
    const describe = ({ device, entity }) => {
      const found = device.entityByKey(entity.id);
      return describeState(found, device.client.state(found));
    };

    suggest(flow.getDeviceTriggerCard('entity_changed'), hasState)
      .registerRunListener(async (args, state) => Number(args.entity.id) === state.entity);
    suggest(flow.getConditionCard('entity_is'), hasState)
      .registerRunListener(async (args) => describe(args).text.toLowerCase() === args.value.trim().toLowerCase());
    suggest(flow.getConditionCard('entity_above'), hasState)
      .registerRunListener(async (args) => describe(args).number > args.value);

    suggest(flow.getActionCard('entity_press'), ({ platform }) => platform === 'button')
      .registerRunListener(async ({ device, entity }) => device.client.pressButton(device.entityByKey(entity.id)));
    suggest(flow.getActionCard('entity_switch'), ({ platform }) => platform === 'switch')
      .registerRunListener(async ({ device, entity, state }) => {
        const found = device.entityByKey(entity.id);
        const value = state === 'toggle' ? !device.client.state(found) : state === 'on';
        device.client.setSwitch(found, value);
      });
    suggest(
      flow.getActionCard('entity_set_number'),
      ({ platform, id }) => platform === 'number' && !READ_ONLY_NUMBERS.includes(id),
    ).registerRunListener(async ({ device, entity, value }) => {
      const found = device.entityByKey(entity.id);
      if (value < found.min || value > found.max) {
        throw new Error(this.homey.__('error.out_of_range', { min: found.min, max: found.max }));
      }
      device.client.setNumber(found, value);
    });
    suggest(flow.getActionCard('entity_select'), ({ platform }) => platform === 'select')
      .registerRunListener(async ({ device, entity, option }) => {
        const found = device.entityByKey(entity.id);
        const match = found.options.find((entry) => entry.toLowerCase() === option.trim().toLowerCase());
        if (!match) throw new Error(this.homey.__('error.unknown_option', { options: found.options.join(', ') }));
        device.client.setSelect(found, match);
      });
  }
}

module.exports = RatgdoDriver;
