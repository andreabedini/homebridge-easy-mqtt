import { CharacteristicValue, PrimitiveTypes } from 'homebridge';

import { HomeKitAccessory } from './abstract/base.js';

import { ValveAccessory } from './valve.js';

import { strings } from '../i18n/i18n.js';

import { ValveType } from '../model/enums.js';
import { HKAccessoryType, HKCharacteristicKey, MQTTAccessoryDependency } from '../model/homekit.js';
import { IrrigationSystemConfig, IrrigationValveConfig, ValveConfig } from '../model/types.js';

import { assert } from '../tools/validation.js';

// How long a HomeKit request to activate the whole system waits before it is
// published. If a valve is turned on within this time, the request is dropped:
// the user asked for that valve, not for the whole system.
const SYSTEM_ACTIVE_SETTLE_MS = 1000;

export class IrrigationSystemAccessory extends HomeKitAccessory<IrrigationSystemConfig> {

  private readonly valveAccessories: ValveAccessory[] = [];

  // Last system state received on topicGetActive, if configured.
  private systemTopicActive: boolean = false;

  private pendingSystemActive?: NodeJS.Timeout;

  protected getAccessoryType(): HKAccessoryType {
    return HKAccessoryType.IrrigationSystem;
  }

  constructor(dependency: MQTTAccessoryDependency<IrrigationSystemConfig>) {
    super(dependency);

    this.setupTopicless(HKCharacteristicKey.ProgramMode, dependency.Characteristic.ProgramMode.NO_PROGRAM_SCHEDULED);
    this.setupTopicless(HKCharacteristicKey.Active, dependency.Characteristic.Active.INACTIVE,
      dependency.config.topicSetActive !== undefined ? (value) => this.onSystemActiveSet(value) : undefined);
    this.setupTopicless(HKCharacteristicKey.InUse, dependency.Characteristic.InUse.NOT_IN_USE);

    if (!this.assert('valves', 'valueActive', 'valueInactive', 'valueInUse')) {
      return;
    }

    if (dependency.config.topicGetActive !== undefined) {
      this.addTopicHandlers([{ topic: dependency.config.topicGetActive, handler: (async (_topic: string, value: PrimitiveTypes) => {
        this.systemTopicActive = value === this.getPrimitiveValue('valueActive');
        this.logIfDesired(this.systemTopicActive ? strings.irrigation.systemActive : strings.irrigation.systemInactive);
        this.updateState();
      }).bind(this) }]);
    }

    const valves = dependency.config.valves ?? [];

    valves?.forEach( (config: IrrigationValveConfig, index: number) => {

      if (config.name === undefined) {
        this.log.error(strings.irrigation.badValveConfig, this.name, '\'name\'');
        return;
      }

      if (!assert(dependency.log, config.name, config, 'topicGetValveInUse', 'topicGetValveActive', 'topicSetValveActive')) {
        return;
      }

      const valveConfig = {
        info: {
          ...(dependency.config.info),
          id: config.id ?? `${this.identifier}_${index + 1}`,
          name: config.name,
          type: HKAccessoryType.Valve,
        },
        mqtt: dependency.config.mqtt,
        disableLogging: dependency.config.disableLogging,
        valveType: dependency.config.valveType ?? ValveType.IRRIGATION,
        minimumDuration: dependency.config.minimumDuration,
        maximumDuration: dependency.config.maximumDuration,
        simulateDuration: dependency.config.simulateDuration,
        topicGetValveActive: config.topicGetValveActive,
        topicSetValveActive: config.topicSetValveActive,
        topicGetValveInUse: config.topicGetValveInUse,
        topicGetValveRemainingDuration: config.topicGetValveRemainingDuration,
        topicGetValveSetDuration: config.topicGetValveSetDuration,
        topicSetValveSetDuration: config.topicSetValveSetDuration,
        valueActive: dependency.config.valueActive,
        valueInactive: dependency.config.valueInactive,
        valueInUse: dependency.config.valueInUse,
      } as ValveConfig;

      const valveAccessory = new ValveAccessory( { ...dependency, config: valveConfig, isGrouped: true },
        (active) => this.onValveActiveSet(active));
      valveAccessory.service.setCharacteristic(dependency.Characteristic.ServiceLabelIndex, index + 1);
      valveAccessory.service.setCharacteristic(dependency.Characteristic.IsConfigured, dependency.Characteristic.IsConfigured.CONFIGURED);
      this.service.addLinkedService(valveAccessory.service);

      this.valveAccessories.push(valveAccessory);

      valveAccessory.service.getCharacteristic(dependency.Characteristic.Active).on('change', () => this.updateState());
      valveAccessory.service.getCharacteristic(dependency.Characteristic.InUse).on('change', () => this.updateState());
    });

    const keepSubtypes = new Set(this.valveAccessories.map(accessory => accessory.service.subtype!));
    for (const service of [...dependency.platformAccessory.services]) {
      if (service.UUID === dependency.Service.Valve.UUID && service.subtype && !keepSubtypes.has(service.subtype)) {
        dependency.platformAccessory.removeService(service);
      }
    }

    this.updateState();
  }

  override teardown() {
    this.cancelPendingSystemActive();
    super.teardown();
  }

  // Called only for HomeKit writes. State updates from MQTT or from the valves
  // go through updateState() and never publish, so the system never sends a
  // command on its own.
  private onSystemActiveSet(value: CharacteristicValue) {

    if (value !== this.Characteristic.Active.ACTIVE) {
      this.cancelPendingSystemActive();
      this.logIfDesired(strings.irrigation.systemInactiveSet);
      this.publish(this.config.topicSetActive!, this.getPrimitiveValue('valueInactive')!);
      return;
    }

    if (this.anyValveActive()) {
      this.logIfDesired(strings.irrigation.systemActiveIgnoredRunning);
      return;
    }

    this.cancelPendingSystemActive();
    this.pendingSystemActive = setTimeout(() => {
      this.pendingSystemActive = undefined;
      if (this.anyValveActive()) {
        this.logIfDesired(strings.irrigation.systemActiveIgnoredValve);
        return;
      }
      this.logIfDesired(strings.irrigation.systemActiveSet);
      this.publish(this.config.topicSetActive!, this.getPrimitiveValue('valueActive')!);
    }, SYSTEM_ACTIVE_SETTLE_MS);
  }

  // Called only for HomeKit writes to a valve's Active.
  private onValveActiveSet(active: boolean) {
    if (active && this.pendingSystemActive !== undefined) {
      this.cancelPendingSystemActive();
      this.logIfDesired(strings.irrigation.systemActiveIgnoredValve);
    }
  }

  private cancelPendingSystemActive() {
    if (this.pendingSystemActive !== undefined) {
      clearTimeout(this.pendingSystemActive);
      this.pendingSystemActive = undefined;
    }
  }

  private anyValveActive(): boolean {
    return this.valveAccessories.some( valve =>
      valve.service.getCharacteristic(this.Characteristic.Active).value === this.Characteristic.Active.ACTIVE);
  }

  private updateState() {

    let active: boolean = this.systemTopicActive;
    let inUse: boolean = false;

    this.valveAccessories.forEach( valve => {
      active = active || valve.service.getCharacteristic(this.Characteristic.Active).value === this.Characteristic.Active.ACTIVE;
      inUse = inUse || valve.service.getCharacteristic(this.Characteristic.InUse).value === this.Characteristic.InUse.IN_USE;
    });

    this.onUpdate(HKCharacteristicKey.Active, active ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE);
    this.onUpdate(HKCharacteristicKey.InUse, inUse ? this.Characteristic.InUse.IN_USE : this.Characteristic.InUse.NOT_IN_USE);
  }
}
