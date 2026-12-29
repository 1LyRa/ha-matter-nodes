import { ServerNode, Environment, ClosureTag, ClosurePanelTag } from '@matter/main';
import {
  OnOffPlugInUnitDevice,
  TemperatureSensorDevice,
  HumiditySensorDevice,
  OnOffLightDevice,
  DimmableLightDevice,
  ColorTemperatureLightDevice,
  ExtendedColorLightDevice,
  ThermostatDevice,
  PumpDevice,
  AirPurifierDevice,
  FanDevice,
  ClosureDevice,
  ClosurePanelDevice,
  RoboticVacuumCleanerDevice,
  RoboticVacuumCleanerRequirements,
} from '@matter/main/devices';
import { PowerSourceServer } from '@matter/main/behaviors/power-source';
import { OnOffServer } from '@matter/main/behaviors/on-off';
import { FanControlServer } from '@matter/main/behaviors/fan-control';
import { ThermostatServer } from '@matter/main/behaviors/thermostat';
import { ThermostatUserInterfaceConfigurationServer } from '@matter/main/behaviors/thermostat-user-interface-configuration';
import { PumpConfigurationAndControlServer } from '@matter/main/behaviors/pump-configuration-and-control';
import { HepaFilterMonitoringServer } from '@matter/main/behaviors/hepa-filter-monitoring';
import { ActivatedCarbonFilterMonitoringServer } from '@matter/main/behaviors/activated-carbon-filter-monitoring';
import { AirQualityServer } from '@matter/main/behaviors/air-quality';
import { Pm25ConcentrationMeasurementServer } from '@matter/main/behaviors/pm25-concentration-measurement';
import { Pm10ConcentrationMeasurementServer } from '@matter/main/behaviors/pm10-concentration-measurement';
import { TemperatureMeasurementServer } from '@matter/main/behaviors/temperature-measurement';
import { RelativeHumidityMeasurementServer } from '@matter/main/behaviors/relative-humidity-measurement';
import { ClosureControlServer } from '@matter/main/behaviors/closure-control';
import { ClosureDimensionServer } from '@matter/main/behaviors/closure-dimension';
import { RvcRunModeServer } from '@matter/main/behaviors/rvc-run-mode';
import { RvcCleanModeServer } from '@matter/main/behaviors/rvc-clean-mode';
import { ModeUtils } from '@matter/main/behaviors/mode-base';
import { OperationalStateUtils } from '@matter/main/behaviors/operational-state';
import {
  Thermostat,
  FanControl,
  PumpConfigurationAndControl,
  HepaFilterMonitoring,
  ActivatedCarbonFilterMonitoring,
  AirQuality,
  Pm25ConcentrationMeasurement,
  Pm10ConcentrationMeasurement,
  ClosureControl,
  ClosureDimension,
  ModeBase,
  OperationalState,
  RvcRunMode,
  RvcCleanMode,
  RvcOperationalState,
} from '@matter/main/clusters';
import { StatusCode, StatusResponseError } from '@matter/main/types';
import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';

function isStateAvailable(state) {
  return state !== 'unavailable' && state !== 'unknown' && state !== undefined && state !== null;
}

function isLocalMatterContext(context) {
  return Boolean(context && context.offline === true);
}

function calculateDeviceAvailability(dev) {
  if (!dev) return false;
  if (!dev.entityStates || dev.entityStates.size === 0) {
    return dev.isAvailable !== false;
  }

  if (dev.deviceKind === 'sensor') {
    const primaryIds = [dev.tempEntity, dev.humidEntity, dev.occEntity].filter(Boolean);
    if (primaryIds.length > 0) {
      // Sensor is available if AT LEAST ONE primary measurement entity is available
      return primaryIds.some((id) => isStateAvailable(dev.entityStates.get(id)));
    }
    // If no primary environmental measurements, check any entity in device
    return Array.from(dev.entityStates.values()).some(isStateAvailable);
  }

  if (dev.deviceKind === 'purifier') {
    const primaryId = dev.fanEntity || dev.powerEntity || dev.entityId;
    return isStateAvailable(dev.entityStates.get(primaryId));
  }

  if (dev.deviceKind === 'climate') {
    return isStateAvailable(dev.entityStates.get(dev.entityId));
  }

  if (dev.deviceKind === 'vacuum') {
    return isStateAvailable(dev.entityStates.get(dev.entityId));
  }

  if (dev.isMultiLight && Array.isArray(dev.channels) && dev.channels.length > 0) {
    return dev.channels.some((ch) => isStateAvailable(dev.entityStates.get(ch.entityId)));
  }

  const primaryId = dev.entityId;
  if (dev.entityStates.has(primaryId)) {
    return isStateAvailable(dev.entityStates.get(primaryId));
  }
  return isStateAvailable(dev.rawState);
}

function isFountainOrPump(entityId, stateObj) {
  const lowerId = (entityId || '').toLowerCase();
  const lowerName = (stateObj?.attributes?.friendly_name || '').toLowerCase();
  const deviceClass = stateObj?.attributes?.device_class || '';

  // Canonical helper fountains
  const knownFountains = ['switch.bedroom_fountain', 'switch.living_room_fountain'];
  if (knownFountains.includes(lowerId)) return true;

  // Auxiliary or raw power entities are not pump devices themselves
  if (lowerId.includes('raw_power') || lowerName.includes('raw power')) {
    return false;
  }

  if (deviceClass === 'pump') return true;

  const patterns = ['fountain', 'pump', 'фонтан', 'насос', 'помпа'];
  if (patterns.some((p) => lowerId.includes(p) || lowerName.includes(p))) {
    return true;
  }
  return false;
}

function convertTemperatureToMatter(value, unit) {
  if (value === null || value === undefined || isNaN(value)) return null;
  let celsius = Number(value);
  if (unit === '°F' || unit === 'F') {
    celsius = (celsius - 32) * (5 / 9);
  }
  return Math.round(celsius * 100);
}

function convertMatterToTemperature(value, unit) {
  if (value === null || value === undefined || isNaN(value)) return null;
  let celsius = value / 100;
  if (unit === '°F' || unit === 'F') {
    return Math.round(((celsius * 9) / 5 + 32) * 10) / 10;
  }
  return Math.round(celsius * 10) / 10;
}

function snapTemperatureToStep(value, step) {
  if (value === null || value === undefined || isNaN(value)) return value;
  const num = Number(value);
  if (!step || isNaN(step) || step <= 0) {
    return Math.round(num * 10) / 10;
  }
  const decimals = (String(step).split('.')[1] || '').length;
  const snapped = Math.round(num / step) * step;
  return Number(snapped.toFixed(Math.max(1, decimals)));
}

function detectClimateKind(entityId, friendlyName, supportedModes = [], hasFanSupport = false) {
  const combined = `${entityId || ''} ${friendlyName || ''}`.toLowerCase();
  const hasCool = supportedModes.includes('cool');
  const hasDry = supportedModes.includes('dry');
  const hasFanOnly = supportedModes.includes('fan_only');

  if (
    hasFanSupport ||
    (hasCool && (hasDry || hasFanOnly)) ||
    /(?:air[_\s-]?conditioner|\bac\b|mini[_\s-]?split|heat[_\s-]?pump_ac)/i.test(combined)
  ) {
    return 'ac';
  }
  return 'thermostat';
}

function haHvacActionToRunningState(hvacAction) {
  switch (String(hvacAction || '').toLowerCase()) {
    case 'heating':
    case 'preheating':
      return { heat: true, cool: false, fan: false };
    case 'cooling':
      return { heat: false, cool: true, fan: false };
    case 'fan':
      return { heat: false, cool: false, fan: true };
    case 'drying':
      return { heat: false, cool: true, fan: true };
    case 'idle':
    case 'off':
    default:
      return { heat: false, cool: false, fan: false };
  }
}

function haHvacActionToRunningMode(hvacAction, hvacMode, dev) {
  const action = String(hvacAction || '').toLowerCase();
  if ((action === 'heating' || action === 'preheating') && dev.hasHeat) {
    return Thermostat.ThermostatRunningMode.Heat;
  }
  if (action === 'cooling' && dev.hasCool) {
    return Thermostat.ThermostatRunningMode.Cool;
  }
  if (action === 'idle' || action === 'off') {
    return Thermostat.ThermostatRunningMode.Off;
  }
  if (hvacMode === 'heat' && dev.hasHeat) {
    return Thermostat.ThermostatRunningMode.Heat;
  }
  if (hvacMode === 'cool' && dev.hasCool) {
    return Thermostat.ThermostatRunningMode.Cool;
  }
  return Thermostat.ThermostatRunningMode.Off;
}

function computeThermostatSetpointBounds(dev) {
  const rawMinM = convertTemperatureToMatter(dev.minTemp, dev.tempUnit);
  const rawMaxM = convertTemperatureToMatter(dev.maxTemp, dev.tempUnit);
  const deadband = dev.hasAuto ? 150 : 0; // 1.5°C when AutoMode is enabled

  // Heating-only thermostat: honor full HA min_temp / max_temp range (e.g. 5°C - 35°C)
  if (dev.hasHeat && !dev.hasCool) {
    const heatMin = rawMinM !== null ? Math.max(-27315, Math.min(3500, rawMinM)) : 700;
    const heatMax = rawMaxM !== null ? Math.max(heatMin + 100, Math.min(5000, rawMaxM)) : 3000;
    return { heatMin, heatMax, coolMin: 1600, coolMax: 3200, deadband: 0 };
  }

  // Cooling-only climate unit: honor full HA min_temp / max_temp range
  if (dev.hasCool && !dev.hasHeat) {
    const coolMin = rawMinM !== null ? Math.max(-27315, Math.min(3500, rawMinM)) : 1600;
    const coolMax = rawMaxM !== null ? Math.max(coolMin + 100, Math.min(5000, rawMaxM)) : 3200;
    return { heatMin: 700, heatMax: 3000, coolMin, coolMax, deadband: 0 };
  }

  // Dual heating & cooling (with or without AutoMode): maintain Matter deadband invariant
  // minCool - minHeat >= deadband and maxCool - maxHeat >= deadband while preserving persisted defaults
  const heatMin = rawMinM !== null ? Math.min(700, Math.max(-27315, rawMinM)) : 700;
  const heatMax = 3000;
  const coolMin = 1600;
  const coolMax = rawMaxM !== null ? Math.max(3200, Math.min(5000, rawMaxM)) : 3200;
  return { heatMin, heatMax, coolMin, coolMax, deadband };
}

function haModeToMatterSystemMode(mode) {
  switch (mode) {
    case 'off': return Thermostat.SystemMode.Off;
    case 'cool': return Thermostat.SystemMode.Cool;
    case 'heat': return Thermostat.SystemMode.Heat;
    case 'emergency_heat': return Thermostat.SystemMode.EmergencyHeat;
    case 'auto':
    case 'heat_cool': return Thermostat.SystemMode.Auto;
    case 'fan_only': return Thermostat.SystemMode.FanOnly;
    case 'dry': return Thermostat.SystemMode.Dry;
    case 'sleep': return Thermostat.SystemMode.Sleep;
    default: return Thermostat.SystemMode.Off;
  }
}

function matterSystemModeToHa(mode, supported = []) {
  switch (mode) {
    case Thermostat.SystemMode.Off: return 'off';
    case Thermostat.SystemMode.Cool: return supported.includes('cool') ? 'cool' : (supported.find((m) => m !== 'off') || 'off');
    case Thermostat.SystemMode.Heat: return supported.includes('heat') ? 'heat' : (supported.find((m) => m !== 'off') || 'off');
    case Thermostat.SystemMode.EmergencyHeat: return supported.includes('emergency_heat') ? 'emergency_heat' : (supported.includes('heat') ? 'heat' : 'off');
    case Thermostat.SystemMode.Auto:
      return supported.includes('auto')
        ? 'auto'
        : (supported.includes('heat_cool')
          ? 'heat_cool'
          : (supported.includes('heat') ? 'heat' : (supported.includes('cool') ? 'cool' : 'off')));
    case Thermostat.SystemMode.FanOnly: return supported.includes('fan_only') ? 'fan_only' : 'off';
    case Thermostat.SystemMode.Dry: return supported.includes('dry') ? 'dry' : 'off';
    case Thermostat.SystemMode.Sleep: return supported.includes('sleep') ? 'sleep' : 'off';
    default: return 'off';
  }
}

function haFanModesToMatterSequence(modes = []) {
  const lower = modes.map((m) => String(m).toLowerCase());
  const hasAuto = lower.some((m) => m.includes('auto'));
  const hasLow = lower.some((m) => m.includes('low') || m === '1' || m.includes('quiet'));
  const hasMedium = lower.some((m) => m.includes('med') || m.includes('mid') || m === '2');
  if (hasAuto) {
    if (hasLow && hasMedium) return FanControl.FanModeSequence.OffLowMedHighAuto;
    if (hasLow) return FanControl.FanModeSequence.OffLowHighAuto;
    return FanControl.FanModeSequence.OffHighAuto;
  }
  if (hasLow && hasMedium) return FanControl.FanModeSequence.OffLowMedHigh;
  if (hasLow) return FanControl.FanModeSequence.OffLowHigh;
  return FanControl.FanModeSequence.OffHigh;
}

function resolveFanPresetMode(presetModes = [], targetMode = null) {
  if (!targetMode || !Array.isArray(presetModes) || presetModes.length === 0) return null;
  const targetLower = String(targetMode).toLowerCase();
  if (targetLower === 'off' || targetLower === 'none' || targetLower === 'unknown' || targetLower === 'unavailable') {
    return null;
  }
  return presetModes.find((m) => String(m).toLowerCase() === targetLower) || null;
}

function shouldRestorePresetOnTurnOn(presetMode, percentage = null) {
  if (!presetMode) return false;
  const lower = String(presetMode).toLowerCase();
  if (lower === 'off' || lower === 'none' || lower === 'unknown' || lower === 'unavailable') {
    return false;
  }
  // For manual speed tiers (low/medium/high) when a numeric percentage is known,
  // bare fan.turn_on preserves the exact speed percentage instead of snapping to the tier default.
  // For non-speed presets (auto, sleep_wind, natural_wind, etc.), pass preset_mode explicitly
  // so integrations like Matter Fan don't write percentSetting and exit auto/special modes.
  if (percentage !== null && percentage !== undefined && (lower === 'low' || lower === 'medium' || lower === 'high')) {
    return false;
  }
  return true;
}

function resolvePurifierMatterFanMode(isOn, fanMode, percentage = null) {
  if (!isOn) return FanControl.FanMode.Off;
  if (fanMode) {
    const m = haFanModeToMatter(fanMode);
    if (
      m === FanControl.FanMode.Auto ||
      m === FanControl.FanMode.Low ||
      m === FanControl.FanMode.Medium ||
      m === FanControl.FanMode.High
    ) {
      return m;
    }
  }
  if (percentage !== null && percentage !== undefined) {
    if (percentage <= 33) return FanControl.FanMode.Low;
    if (percentage <= 66) return FanControl.FanMode.Medium;
  }
  return FanControl.FanMode.High;
}

function haFanModeToMatter(mode) {
  if (!mode) return FanControl.FanMode.Auto;
  const m = String(mode).toLowerCase();
  if (m === 'off') return FanControl.FanMode.Off;
  if (m.includes('low') || m === '1' || m.includes('quiet') || m.includes('min')) return FanControl.FanMode.Low;
  if (m.includes('med') || m.includes('mid') || m === '2') return FanControl.FanMode.Medium;
  if (m.includes('high') || m === '3' || m.includes('turbo') || m.includes('max')) return FanControl.FanMode.High;
  if (m.includes('auto')) return FanControl.FanMode.Auto;
  return FanControl.FanMode.On;
}

function sortFanSpeeds(modes) {
  const rank = (mode) => {
    const m = String(mode).toLowerCase().replace(/[-_]/g, ' ').trim();
    if (m === 'off') return 0;
    if (m.includes('mute') || m.includes('silent') || m.includes('quiet') || m.includes('whisper') || m.includes('sleep') || m.includes('night') || m.includes('eco')) return 10;
    if (m.includes('mid low') || m.includes('medium low') || m.includes('low mid') || m.includes('low medium') || m === '2') return 30;
    if (m.includes('low') || m.includes('min') || m === '1') return 20;
    if (m.includes('mid high') || m.includes('medium high') || m.includes('high mid') || m.includes('high medium') || m === '4') return 50;
    if (m.includes('mid') || m.includes('med') || m.includes('normal') || m.includes('standard') || m === '3') return 40;
    if (m.includes('turbo') || m.includes('boost') || m.includes('strong') || m.includes('full') || m.includes('max') || m === '6') return 70;
    if (m.includes('high') || m === '5') return 60;
    if (m.includes('auto')) return 100;
    return 45;
  };

  return [...modes].sort((a, b) => rank(a) - rank(b));
}

function haFanModesToSpeeds(modes = []) {
  const speeds = (modes || []).filter((m) => {
    const l = String(m).toLowerCase();
    return l !== 'off' && l !== 'auto';
  });
  if (speeds.length === 0) return ['low', 'medium', 'high'];
  return sortFanSpeeds(speeds);
}

function getOrderedFanSettings(supportedModes = []) {
  const speeds = haFanModesToSpeeds(supportedModes);
  const autoMode = (supportedModes || []).find((m) => String(m).toLowerCase() === 'auto');
  if (!autoMode) {
    return speeds;
  }
  const half = Math.floor(speeds.length / 2);
  const lower = speeds.slice(0, half);
  const higher = speeds.slice(half);
  return [...lower, autoMode, ...higher];
}

function matterFanModeToHa(matterMode, supportedModes = []) {
  if (!supportedModes || supportedModes.length === 0) return 'auto';
  const speeds = haFanModesToSpeeds(supportedModes);
  const findMatch = (pattern) => speeds.find((item) => String(item).toLowerCase().includes(pattern));

  switch (matterMode) {
    case FanControl.FanMode.Off:
      return supportedModes.find((m) => String(m).toLowerCase() === 'off') || null;
    case FanControl.FanMode.Low:
      return findMatch('low') || findMatch('1') || findMatch('quiet') || findMatch('mute') || findMatch('min') || speeds[0];
    case FanControl.FanMode.Medium:
      return findMatch('med') || findMatch('mid') || findMatch('2') || speeds[Math.floor(speeds.length / 2)] || speeds[0];
    case FanControl.FanMode.High:
      return findMatch('high') || findMatch('3') || findMatch('turbo') || findMatch('max') || speeds[speeds.length - 1];
    case FanControl.FanMode.Auto:
      return supportedModes.find((m) => String(m).toLowerCase() === 'auto') || 'auto';
    default:
      return speeds[0] || 'auto';
  }
}

function haFanModeToPercent(mode, supportedModes = []) {
  if (!mode || String(mode).toLowerCase() === 'off') return 0;
  if (String(mode).toLowerCase() === 'auto') return 50;
  const list = getOrderedFanSettings(supportedModes);
  const idx = list.findIndex((s) => String(s).toLowerCase() === String(mode).toLowerCase());
  if (idx === -1) {
    const m = haFanModeToMatter(mode);
    if (m === FanControl.FanMode.Low) return 25;
    if (m === FanControl.FanMode.Medium) return 65;
    if (m === FanControl.FanMode.High) return 100;
    return 50;
  }
  return Math.round(((idx + 1) / list.length) * 100);
}

function percentToHaFanMode(percent, supportedModes = []) {
  if (!supportedModes || supportedModes.length === 0) return 'auto';
  if (percent === 0 && supportedModes.some((m) => String(m).toLowerCase() === 'off')) {
    return supportedModes.find((m) => String(m).toLowerCase() === 'off');
  }
  const autoMode = supportedModes.find((m) => String(m).toLowerCase() === 'auto');
  if (autoMode && percent >= 45 && percent <= 55) {
    return autoMode;
  }
  const list = getOrderedFanSettings(supportedModes);
  if (list.length === 0) return autoMode || 'auto';

  let best = list[0];
  let minDiff = 999;
  for (let i = 0; i < list.length; i++) {
    const targetPct = String(list[i]).toLowerCase() === 'auto'
      ? 50
      : Math.round(((i + 1) / list.length) * 100);
    const diff = Math.abs(targetPct - percent);
    if (diff < minDiff) {
      minDiff = diff;
      best = list[i];
    }
  }
  return best;
}

function haFanModeToSpeed(mode, supportedModes = []) {
  if (!mode || String(mode).toLowerCase() === 'off') return 0;
  const list = getOrderedFanSettings(supportedModes);
  const idx = list.findIndex((s) => String(s).toLowerCase() === String(mode).toLowerCase());
  if (idx === -1) {
    if (String(mode).toLowerCase() === 'auto') {
      return Math.ceil(list.length / 2);
    }
    const m = haFanModeToMatter(mode);
    if (m === FanControl.FanMode.Low) return 1;
    if (m === FanControl.FanMode.Medium) return Math.ceil(list.length / 2);
    if (m === FanControl.FanMode.High) return list.length;
    return 1;
  }
  return idx + 1;
}

function speedToHaFanMode(speed, supportedModes = []) {
  if (!supportedModes || supportedModes.length === 0) return 'auto';
  if (speed === 0 && supportedModes.some((m) => String(m).toLowerCase() === 'off')) {
    return supportedModes.find((m) => String(m).toLowerCase() === 'off');
  }
  const list = getOrderedFanSettings(supportedModes);
  const idx = Math.max(0, Math.min(list.length - 1, speed - 1));
  return list[idx];
}

function convertHumidityToMatter(value) {
  if (value === null || value === undefined || isNaN(value)) return null;
  return Math.round(Number(value) * 100);
}

function convertBatteryToMatter(value) {
  if (value === null || value === undefined || isNaN(value)) return null;
  return Math.min(200, Math.max(0, Math.round(Number(value) * 2)));
}

function getSensorBaseId(entityId) {
  // Strip sensor role keywords and preserve any numeric instance suffix
  // e.g. sensor.presence_multi_sensor_fp300_temperature_2 -> sensor.presence_multi_sensor_fp300_2
  // binary_sensor.presence_multi_sensor_fp300_occupancy_2 -> sensor.presence_multi_sensor_fp300_2
  // sensor.presence_multi_sensor_fp300_humidity -> sensor.presence_multi_sensor_fp300
  const normalized = entityId.replace(/^(?:binary_sensor|sensor)\./i, 'sensor.');
  return normalized.replace(/_(?:temperature|temp|humidity|humid|battery|bat|battery_level|battery_voltage|battery_type|illuminance|illum|occupancy|motion|presence|power|energy|voltage|current)(?:_(\d+))?$/i, (match, num) => {
    return num ? `_${num}` : '';
  });
}

function cleanDeviceFriendlyName(name, deviceName) {
  const devName = (deviceName || '').trim();
  let str = (name && name.trim()) ? name.trim() : devName;
  if (!str) return '';

  if (devName && devName.length > 2) {
    const withoutSuffix = str.replace(/\s*[-–—:]?\s*\b(?:raw\s*power|power)\b$/gi, '').trim();
    if (withoutSuffix.toLowerCase() === devName.toLowerCase()) {
      return devName;
    }
    const regex = new RegExp(`^(?:${devName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*)+$`, 'i');
    if (regex.test(withoutSuffix)) {
      return devName;
    }
  }

  // Strip trailing raw power / power
  if (str.length > 5) {
    str = str.replace(/\s*[-–—:]?\s*\b(?:raw\s*power|power)\b$/gi, '').trim();
  }

  // Strip extraneous "new" artifact inserted by some integrations
  str = str.replace(/\bnew\b/gi, '').replace(/\s+/g, ' ').trim();

  // If words are duplicated e.g. 'Air conditioner Air conditioner' or 'Bedroom fountain Bedroom fountain'
  const words = str.split(/\s+/);
  if (words.length >= 2 && words.length % 2 === 0) {
    const firstHalf = words.slice(0, words.length / 2).join(' ');
    const secondHalf = words.slice(words.length / 2).join(' ');
    if (firstHalf.toLowerCase() === secondHalf.toLowerCase()) {
      str = firstHalf;
    }
  }
  str = str.replace(/^(.+?)\s+\1\b/i, '$1');
  return str.trim();
}

function extractSensorBaseFriendly(rawFriendly, deviceName) {
  if (deviceName && deviceName.trim()) return cleanDeviceFriendlyName(deviceName);
  if (!rawFriendly) return '';
  const cleaned = cleanDeviceFriendlyName(rawFriendly);
  return cleaned
    .replace(/\s*[-–—:]?\s*(?:Temperature|Humidity|Battery|Battery Level|Battery Voltage|Battery Type|Illuminance|Occupancy|Motion|Presence|Power|Energy|Voltage|Current|temp|humid|bat)(?:\s+\d+)?$/i, '')
    .trim();
}

function isAirPurifier(entityId, stateObj) {
  if (!entityId) return false;
  const lowerId = entityId.toLowerCase();
  const friendlyName = (stateObj?.attributes?.friendly_name || '').toLowerCase();
  const patterns = [
    'purifier', 'air_purifier', 'humidify_cool', 'de_nox', 'formaldehyde',
    'air_cleaner', 'aircleaner', 'очиститель', 'воздухоочиститель'
  ];
  return patterns.some((p) => lowerId.includes(p) || friendlyName.includes(p));
}

function detectClosureType(entityId, stateObj, regEntry, haClient) {
  const domain = (entityId || '').split('.')[0];
  const deviceClass = (stateObj?.attributes?.device_class || '').toLowerCase();
  const icon = (stateObj?.attributes?.icon || '').toLowerCase();
  const lowerId = (entityId || '').toLowerCase();
  const lowerName = (stateObj?.attributes?.friendly_name || '').toLowerCase();
  const regDevice = regEntry?.device_id ? haClient?.deviceRegistry?.get(regEntry.device_id) : null;
  const devName = (regDevice?.name_by_user || regDevice?.name || '').toLowerCase();
  const devModel = (regDevice?.model || '').toLowerCase();

  // Check Gate first (so entities like lock.garage_door_opener named "Gate" with mdi:gate resolve to Gate)
  if (
    deviceClass === 'gate' ||
    icon.includes('gate') ||
    /\b(?:gate|ворота|kapija)\b/i.test(lowerName) ||
    /\b(?:gate|ворота|kapija)\b/i.test(devName) ||
    /\bgate\b/i.test(lowerId)
  ) {
    return 'gate';
  }
  if (
    deviceClass === 'garage' ||
    icon.includes('garage') ||
    /garage/i.test(lowerName) ||
    /garage/i.test(devName) ||
    /garage/i.test(lowerId) ||
    /garage/i.test(devModel)
  ) {
    return 'garage_door';
  }
  if (
    deviceClass === 'door' ||
    domain === 'lock' ||
    /\bdoor\b/i.test(lowerName) ||
    /\bdoor\b/i.test(devName) ||
    /\bdoor\b/i.test(lowerId)
  ) {
    return 'door';
  }
  if (deviceClass === 'window') {
    return 'window';
  }
  if (['shade', 'blind', 'curtain', 'shutter', 'awning'].includes(deviceClass)) {
    return 'covering';
  }
  return 'barrier';
}

function getClosureTagForType(closureType) {
  switch (closureType) {
    case 'gate':
      return ClosureTag.Gate;
    case 'garage_door':
      return ClosureTag.GarageDoor;
    case 'door':
      return ClosureTag.Door;
    case 'window':
      return ClosureTag.Window;
    case 'covering':
      return ClosureTag.Covering;
    default:
      return ClosureTag.Barrier;
  }
}

function mapHaStateToClosure(domain, rawState) {
  const s = String(rawState || '').toLowerCase();
  if ((domain === 'lock' && s === 'locked') || (domain === 'cover' && s === 'closed')) {
    return {
      isOpen: false,
      isMoving: false,
      position: ClosureControl.CurrentPosition.FullyClosed,
      targetPosition: ClosureControl.TargetPosition.MoveToFullyClosed,
      secureState: true,
      mainState: ClosureControl.MainState.Stopped,
      countdownTime: 0,
      currentErrorList: [],
    };
  }
  if ((domain === 'lock' && (s === 'unlocked' || s === 'open')) || (domain === 'cover' && s === 'open')) {
    return {
      isOpen: true,
      isMoving: false,
      position: ClosureControl.CurrentPosition.FullyOpened,
      targetPosition: ClosureControl.TargetPosition.MoveToFullyOpen,
      secureState: false,
      mainState: ClosureControl.MainState.Stopped,
      countdownTime: 0,
      currentErrorList: [],
    };
  }
  if (s === 'locking' || s === 'closing') {
    return {
      isOpen: true,
      isMoving: true,
      position: ClosureControl.CurrentPosition.PartiallyOpened,
      targetPosition: ClosureControl.TargetPosition.MoveToFullyClosed,
      secureState: false,
      mainState: ClosureControl.MainState.Moving,
      countdownTime: null,
      currentErrorList: [],
    };
  }
  if (s === 'unlocking' || s === 'opening') {
    return {
      isOpen: true,
      isMoving: true,
      position: ClosureControl.CurrentPosition.PartiallyOpened,
      targetPosition: ClosureControl.TargetPosition.MoveToFullyOpen,
      secureState: false,
      mainState: ClosureControl.MainState.Moving,
      countdownTime: null,
      currentErrorList: [],
    };
  }
  if (s === 'jammed') {
    return {
      isOpen: true,
      isMoving: false,
      position: ClosureControl.CurrentPosition.PartiallyOpened,
      targetPosition: null,
      secureState: false,
      mainState: ClosureControl.MainState.Error,
      countdownTime: null,
      currentErrorList: [ClosureControl.ClosureError.PhysicallyBlocked],
    };
  }
  return {
    isOpen: false,
    isMoving: false,
    position: null,
    targetPosition: null,
    secureState: null,
    mainState: ClosureControl.MainState.Stopped,
    countdownTime: 0,
    currentErrorList: [],
  };
}

function getClosurePanelMeta(closureType) {
  if (closureType === 'garage_door' || closureType === 'covering') {
    return {
      tag: ClosurePanelTag.Lift,
      translationDirection: ClosureDimension.TranslationDirection.Downward,
    };
  }
  return {
    tag: ClosurePanelTag.Sliding,
    translationDirection: ClosureDimension.TranslationDirection.Leftward,
  };
}

function mapClosureStateToDimension(closureState, prevDimPos = null) {
  if (!closureState) {
    return { currentPos: null, targetPos: null };
  }
  if (closureState.position === ClosureControl.CurrentPosition.FullyClosed) {
    return { currentPos: 10000, targetPos: 10000 };
  }
  if (closureState.position === ClosureControl.CurrentPosition.FullyOpened) {
    return { currentPos: 0, targetPos: 0 };
  }
  if (closureState.isMoving) {
    return {
      currentPos: prevDimPos,
      targetPos: closureState.targetPosition === ClosureControl.TargetPosition.MoveToFullyOpen ? 0 : 10000,
    };
  }
  return { currentPos: null, targetPos: null };
}

function formatVacuumSelectOptionLabel(rawOption) {
  const str = String(rawOption || '').trim();
  if (!str) return '';
  const lower = str.toLowerCase();
  if (lower === 'vacuum') return 'Vacuum Only';
  if (lower === 'mop') return 'Mop Only';
  if (lower === 'vacuum_and_mop' || lower === 'vac_and_mop') return 'Vacuum & Mop';
  if (lower === 'vacuum_then_mop' || lower === 'vac_then_mop') return 'Vacuum then Mop';
  if (!str.includes('_')) return str;
  return str
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function inferRvcCleanModeTags(label, isFavorite = false, rawOption = '') {
  const combined = `${label || ''} ${rawOption || ''}`.toLowerCase();
  const tags = [];
  const pushTag = (val) => {
    if (!tags.some((t) => t.value === val)) {
      tags.push({ value: val });
    }
  };

  if (/vacuum[_\s-]*then[_\s-]*mop|vac[_\s-]*then[_\s-]*mop/i.test(combined)) {
    pushTag(RvcCleanMode.ModeTag.VacuumThenMop);
    pushTag(RvcCleanMode.ModeTag.Vacuum);
    pushTag(RvcCleanMode.ModeTag.Mop);
    return tags;
  }

  if (/\b(?:deep|max|intense|heavy|scrub|turbo|thorough)\b/i.test(combined)) {
    pushTag(RvcCleanMode.ModeTag.DeepClean);
  } else if (/\b(?:quick|fast|rapid|express|spot|light)\b/i.test(combined)) {
    pushTag(RvcCleanMode.ModeTag.Quick);
  } else if (/\b(?:quiet|silent|whisper|night|eco)\b/i.test(combined)) {
    pushTag(RvcCleanMode.ModeTag.Quiet);
  } else if (/\b(?:auto|regular|normal|standard|daily|default)\b/i.test(combined) || isFavorite) {
    pushTag(RvcCleanMode.ModeTag.Auto);
  }

  const mentionsVacuum = /\bvac(?:uum)?\b/i.test(combined);
  const mentionsMop = /\bmop(?:ping)?\b/i.test(combined);

  if (mentionsVacuum && mentionsMop) {
    pushTag(RvcCleanMode.ModeTag.Vacuum);
    pushTag(RvcCleanMode.ModeTag.Mop);
  } else if (mentionsMop && !mentionsVacuum) {
    pushTag(RvcCleanMode.ModeTag.Mop);
  } else if (mentionsVacuum && !mentionsMop) {
    pushTag(RvcCleanMode.ModeTag.Vacuum);
  } else {
    pushTag(RvcCleanMode.ModeTag.Vacuum);
    pushTag(RvcCleanMode.ModeTag.Mop);
  }

  return tags;
}

function buildVacuumCleanModes(favorites = [], cleaningModeOptions = []) {
  const modes = [];
  const usedLabels = new Set();
  const usedTagKeys = new Set();

  const makeUniqueLabel = (rawLabel, fallbackSuffix) => {
    let base = String(rawLabel || '').trim().slice(0, 64);
    if (!base) base = 'Clean';
    if (!usedLabels.has(base.toLowerCase())) {
      usedLabels.add(base.toLowerCase());
      return base;
    }
    if (fallbackSuffix) {
      const suffixed = `${base.slice(0, 64 - fallbackSuffix.length - 3)} (${fallbackSuffix})`;
      if (!usedLabels.has(suffixed.toLowerCase())) {
        usedLabels.add(suffixed.toLowerCase());
        return suffixed;
      }
    }
    let idx = 2;
    while (usedLabels.has(`${base} ${idx}`.toLowerCase())) idx++;
    const numbered = `${base.slice(0, 60)} ${idx}`;
    usedLabels.add(numbered.toLowerCase());
    return numbered;
  };

  const ensureDistinctTags = (tags, modeIdx) => {
    const key = tags.map((t) => `${t.mfgCode ?? ''}:${t.value}`).sort().join(',');
    if (!usedTagKeys.has(key)) {
      usedTagKeys.add(key);
      return tags;
    }
    const augmented = [...tags, { mfgCode: 0xfff1, value: 0x8000 + modeIdx }];
    const augKey = augmented.map((t) => `${t.mfgCode ?? ''}:${t.value}`).sort().join(',');
    usedTagKeys.add(augKey);
    return augmented;
  };

  // 1. Add user-defined Favorites / Routines first (e.g. "Regular", "Deep")
  if (Array.isArray(favorites)) {
    for (const fav of favorites) {
      if (!fav || (!fav.name && !fav.id)) continue;
      const modeIdx = modes.length;
      const label = makeUniqueLabel(fav.name || fav.id, 'Routine');
      const rawTags = inferRvcCleanModeTags(label, true);
      const modeTags = ensureDistinctTags(rawTags, modeIdx);
      modes.push({
        mode: modeIdx,
        label,
        modeTags,
        kind: 'favorite',
        favoriteId: fav.id || null,
        buttonEntityId: fav.buttonEntityId || null,
        haOption: null,
      });
    }
  }

  // 2. Add standard cleaning modes from companion select entity (e.g. select.roomba_prime_cleaning_mode)
  if (Array.isArray(cleaningModeOptions)) {
    for (const opt of cleaningModeOptions) {
      const formatted = formatVacuumSelectOptionLabel(opt);
      if (!formatted) continue;
      const modeIdx = modes.length;
      const label = makeUniqueLabel(formatted, 'Mode');
      const rawTags = inferRvcCleanModeTags(formatted, false, opt);
      const modeTags = ensureDistinctTags(rawTags, modeIdx);
      modes.push({
        mode: modeIdx,
        label,
        modeTags,
        kind: 'select',
        favoriteId: null,
        buttonEntityId: null,
        haOption: String(opt),
      });
    }
  }

  // 3. Ensure Matter SupportedModes minimum constraint (2 to 255 entries)
  if (modes.length === 0) {
    modes.push({
      mode: 0,
      label: makeUniqueLabel('Auto', 'Mode'),
      modeTags: ensureDistinctTags([
        { value: RvcCleanMode.ModeTag.Auto },
        { value: RvcCleanMode.ModeTag.Vacuum },
      ], 0),
      kind: 'default',
      favoriteId: null,
      buttonEntityId: null,
      haOption: null,
    });
  }
  if (modes.length === 1) {
    const modeIdx = modes.length;
    modes.push({
      mode: modeIdx,
      label: makeUniqueLabel('Deep Clean', 'Mode'),
      modeTags: ensureDistinctTags([
        { value: RvcCleanMode.ModeTag.DeepClean },
        { value: RvcCleanMode.ModeTag.Vacuum },
      ], modeIdx),
      kind: 'default',
      favoriteId: null,
      buttonEntityId: null,
      haOption: null,
    });
  }

  return modes.slice(0, 255);
}

function mapHaVacuumStateToMatter(rawState, attributes = {}, battery = null) {
  const s = String(rawState || '').toLowerCase();
  const statusAttr = String(attributes?.status || '').toLowerCase();
  const midMissionRecharge = Boolean(attributes?.mid_mission_recharge);

  let operationalState = RvcOperationalState.OperationalState.Stopped;
  let runMode = 0; // 0 = Idle, 1 = Cleaning
  let isActive = false;
  let isError = false;

  if (s === 'cleaning') {
    operationalState = RvcOperationalState.OperationalState.Running;
    runMode = 1;
    isActive = true;
  } else if (s === 'paused') {
    operationalState = RvcOperationalState.OperationalState.Paused;
    runMode = 1;
    isActive = false;
  } else if (s === 'returning') {
    operationalState = RvcOperationalState.OperationalState.SeekingCharger;
    runMode = midMissionRecharge ? 1 : 0;
    isActive = true;
  } else if (s === 'docked') {
    const isCharging = statusAttr.includes('charg') || (battery !== null && !isNaN(battery) && Number(battery) < 100);
    operationalState = isCharging
      ? RvcOperationalState.OperationalState.Charging
      : RvcOperationalState.OperationalState.Docked;
    runMode = midMissionRecharge ? 1 : 0;
    isActive = false;
  } else if (s === 'charging') {
    operationalState = RvcOperationalState.OperationalState.Charging;
    runMode = midMissionRecharge ? 1 : 0;
    isActive = false;
  } else if (s === 'error') {
    operationalState = RvcOperationalState.OperationalState.Error;
    runMode = 0;
    isActive = false;
    isError = true;
  } else {
    operationalState = RvcOperationalState.OperationalState.Stopped;
    runMode = 0;
    isActive = false;
  }

  return { operationalState, runMode, isActive, isError };
}

function mapPm25ToMatterAirQuality(pm25, aqiState) {
  if (typeof aqiState === 'string') {
    const s = aqiState.toLowerCase();
    if (s.includes('good') || s === '1') return AirQuality.AirQualityEnum.Good;
    if (s.includes('fair') || s === '2') return AirQuality.AirQualityEnum.Fair;
    if (s.includes('moderate') || s === '3') return AirQuality.AirQualityEnum.Moderate;
    if (s.includes('very poor') || s === '5') return AirQuality.AirQualityEnum.VeryPoor;
    if (s.includes('extremely poor') || s === '6') return AirQuality.AirQualityEnum.ExtremelyPoor;
    if (s.includes('poor') || s === '4') return AirQuality.AirQualityEnum.Poor;
  }
  if (pm25 !== null && pm25 !== undefined && !isNaN(pm25)) {
    const v = Number(pm25);
    if (v <= 12) return AirQuality.AirQualityEnum.Good;
    if (v <= 35) return AirQuality.AirQualityEnum.Fair;
    if (v <= 55) return AirQuality.AirQualityEnum.Moderate;
    if (v <= 150) return AirQuality.AirQualityEnum.Poor;
    if (v <= 250) return AirQuality.AirQualityEnum.VeryPoor;
    return AirQuality.AirQualityEnum.ExtremelyPoor;
  }
  return AirQuality.AirQualityEnum.Good;
}

function parseFilterLife(stateObj) {
  if (!stateObj) return null;
  const raw = String(stateObj.state ?? stateObj.raw_state ?? '').trim().toLowerCase();
  if (!raw || raw === 'unavailable' || raw === 'unknown') return null;

  const num = parseFloat(raw);
  if (!isNaN(num)) {
    const unit = (stateObj.attributes?.unit_of_measurement || '').toLowerCase();
    if (unit.includes('h') && num > 100) {
      return Math.max(0, Math.min(100, Math.round((num / 4000) * 100)));
    }
    if (unit.includes('d') && num > 100) {
      return Math.max(0, Math.min(100, Math.round((num / 365) * 100)));
    }
    return Math.max(0, Math.min(100, Math.round(num)));
  }

  if (/^(?:good|ok|normal|clean|fresh)$/i.test(raw)) return 100;
  if (/^(?:warning|low|replace_soon)$/i.test(raw)) return 20;
  if (/^(?:replace|expired|bad|change|critical)$/i.test(raw)) return 5;
  return null;
}

function isChildOrAuxiliaryEntity(entityId, stateObj, regEntry, allStatesMap, haClient) {
  if (!entityId) return false;

  const lowerId = entityId.toLowerCase();

  // Canonical fountain helper switches are never child or auxiliary
  if (lowerId === 'switch.bedroom_fountain' || lowerId === 'switch.living_room_fountain') {
    return false;
  }

  // Any other entity for bedroom or living room fountain is auxiliary to the canonical helper switch
  if (allStatesMap) {
    if (allStatesMap.has('switch.bedroom_fountain') && lowerId.includes('bedroom_fountain') && lowerId !== 'switch.bedroom_fountain') {
      return true;
    }
    if (allStatesMap.has('switch.living_room_fountain') && lowerId.includes('living_room_fountain') && lowerId !== 'switch.living_room_fountain') {
      return true;
    }
  }

  if (isFountainOrPump(entityId, stateObj)) return false;

  const domain = entityId.split('.')[0];
  const baseName = entityId.split('.')[1] || '';
  const friendlyName = (stateObj?.attributes?.friendly_name || '').toLowerCase();

  // 1. Authoritative: HA Entity Registry category
  // In Home Assistant, entities explicitly marked "config" or "diagnostic" are secondary child entities
  if (regEntry?.entity_category === 'config' || regEntry?.entity_category === 'diagnostic') {
    return true;
  }

  // 2. Child entity patterns in entity_id
  const childPatterns = [
    /(?:^|_)child_?lock(?:_\d+)?$/i,
    /(?:^|_)(?:audible_|visual_)?alarm(?:_enabled|_sound|_volume|_timeout|_mode)?(?:_\d+)?$/i,
    /(?:^|_)(?:buzzer|beeper|siren|chime)(?:_enabled|_volume|_sound)?(?:_\d+)?$/i,
    /(?:^|_)raw_?power(?:_\d+)?$/i,
    /(?:^|_)(?:indicator(?:_light)?|status_led|backlight|night_light|display_light)(?:_\d+)?$/i,
    /(?:^|_)led(?:_\d+)?$/i,
    /(?:^|_)(?:power_outage_memory|power_on_state|power_on_behavior|power_recovery)(?:_\d+)?$/i,
    /(?:^|_)(?:auto_off|auto_close|inching|interlock|do_not_disturb|dnd)(?:_\d+)?$/i,
    /(?:^|_)(?:tamper|pairing_mode|self_test|test_mode)(?:_\d+)?$/i,
    /(?:^|_)(?:sensitivity|hold_time|detection_distance|radar_sensitivity|motion_sensitivity)(?:_\d+)?$/i,
    /(?:^|_)(?:firmware|identify)(?:_\d+)?$/i,
    // Vacuum auxiliary controls and schedules
    /(?:^|_)(?:pad_dry|dry_pad|mop_pad|clean_pad|empty_dustbin|self_empty|dock_wash|auto_empty)(?:_\d+)?$/i,
    /(?:^|_)schedule(?:_\d+)?/i,
    // Automation helper flags
    /(?:^|_)owned(?:_\d+)?$/i,
    /(?:^|_)roomba_.*_owned/i,
  ];

  if (childPatterns.some((pattern) => pattern.test(lowerId))) {
    return true;
  }

  // Child patterns in friendly_name
  const childFriendlyPatterns = [
    /\bchild\s*lock\b/i,
    /\b(?:audible|visual)?\s*alarm\s*(?:enabled|sound|volume|timeout|melody)?\b/i,
    /\b(?:buzzer|beeper|siren|chime)\b/i,
    /\braw\s*power\b/i,
    /\bindicator(?:\s+light)?\b/i,
    /\bstatus\s*led\b/i,
    /\bbacklight\b/i,
    /\bnight\s*light\b/i,
    /\bauto[- ]off\b/i,
    /\bauto[- ]close\b/i,
    /\bpower[- ]on state\b/i,
    /\bpower outage memory\b/i,
    /\bdo not disturb\b/i,
    /\bself[- ]test\b/i,
    /\bidentify\b/i,
    /\bsensitivity\b/i,
    /\bhold time\b/i,
    /\bdry pad\b/i,
    /\bpad dry\b/i,
    /\bschedule\b/i,
    /\bowned\b/i,
  ];

  if (childFriendlyPatterns.some((pattern) => pattern.test(friendlyName))) {
    return true;
  }

  // 3. Sensor device auxiliary switch check:
  // If the entity is a switch, but its name or device indicates it is an alarm/setting switch on a sensor device
  if (domain === 'switch') {
    const isSensorDeviceSwitch = /(?:leak|moisture|water_leak|smoke|presence|occupancy|motion|door|window|contact|vibration|temp(?:erature)?|humid(?:ity)?)_sensor/i.test(lowerId) ||
      /\b(?:leak|moisture|water leak|presence|occupancy|smoke|door|contact)\s*sensor\b/i.test(friendlyName);
    if (isSensorDeviceSwitch) {
      return true;
    }
  }

  // 4. Parent match heuristic:
  // If stripping auxiliary suffix yields another entity that exists in HA states
  if (domain === 'switch' && allStatesMap) {
    const stripped = baseName.replace(/_(?:child_lock|raw_power|indicator(?:_light)?|status_led|led|backlight|buzzer|alarm_enabled|audible_alarm_enabled|visual_alarm_enabled|power_outage_memory)(?:_\d+)?$/i, '');
    if (stripped !== baseName) {
      if (allStatesMap.has(`switch.${stripped}`) || allStatesMap.has(`light.${stripped}`) || allStatesMap.has(`climate.${stripped}`)) {
        return true;
      }
    }
  }

  // 5. HA Device Registry association check
  if (regEntry?.device_id && haClient?.entityRegistry) {
    const deviceEntities = [];
    for (const [eId, reg] of haClient.entityRegistry.entries()) {
      if (reg.device_id === regEntry.device_id && eId !== entityId) {
        deviceEntities.push(eId);
      }
    }
    if ((domain === 'switch' || domain === 'input_boolean') && deviceEntities.some((id) => id.startsWith('vacuum.'))) {
      return true;
    }
    if (domain === 'switch' && deviceEntities.some((id) => id.startsWith('climate.'))) {
      return true;
    }
    if (domain === 'switch' && deviceEntities.some((id) => id.startsWith('light.'))) {
      return true;
    }
    if (domain === 'switch' && deviceEntities.length > 0 && deviceEntities.every((id) => id.startsWith('sensor.') || id.startsWith('binary_sensor.') || id.startsWith('switch.'))) {
      const electricalClasses = new Set(['power', 'current', 'voltage', 'energy', 'power_factor', 'apparent_power', 'reactive_power']);
      const envSensorClasses = new Set([
        'temperature', 'humidity', 'illuminance', 'pm25', 'pm10', 'co2', 'aqi',
        'volatile_organic_compounds', 'moisture', 'motion', 'occupancy', 'presence',
        'door', 'window', 'opening', 'smoke', 'gas', 'carbon_monoxide', 'vibration',
      ]);
      let hasElectricalSensor = false;
      let hasEnvOrSecuritySensor = false;

      for (const id of deviceEntities) {
        if (!id.startsWith('sensor.') && !id.startsWith('binary_sensor.')) continue;
        const sibReg = haClient.entityRegistry.get(id);
        const dc = allStatesMap?.get(id)?.attributes?.device_class || sibReg?.device_class || sibReg?.original_device_class;

        if ((dc && electricalClasses.has(dc)) || /_(?:power|current|voltage|energy|consumption)(?:_\d+)?$/i.test(id)) {
          hasElectricalSensor = true;
        }

        if (sibReg?.entity_category !== 'config' && sibReg?.entity_category !== 'diagnostic') {
          if (id.startsWith('binary_sensor.')) {
            hasEnvOrSecuritySensor = true;
          } else if (!/_(?:device|internal|chip|mcu)_temp(?:erature)?(?:_\d+)?$/i.test(id) && dc && envSensorClasses.has(dc)) {
            hasEnvOrSecuritySensor = true;
          }
        }
      }

      if (!hasElectricalSensor && hasEnvOrSecuritySensor) {
        return true;
      }
    }
  }

  // 6. Mobile app / phone tracking switches and helpers
  if (regEntry?.platform === 'mobile_app' || /^(?:switch|input_boolean)\.(?:pixel|iphone|sm_|galaxy|ipad|phone|tablet|watch)_/i.test(entityId)) {
    return true;
  }

  return false;
}

function findParentDeviceId(entityId, regEntry, allStatesMap, haClient) {
  const domain = entityId.split('.')[0];
  const baseName = entityId.split('.')[1] || '';
  const lowerId = entityId.toLowerCase();

  // Direct mapping for auxiliary fountain switches to canonical helpers
  if (allStatesMap) {
    if (allStatesMap.has('switch.bedroom_fountain') && lowerId.includes('bedroom_fountain') && lowerId !== 'switch.bedroom_fountain') {
      return 'switch.bedroom_fountain';
    }
    if (allStatesMap.has('switch.living_room_fountain') && lowerId.includes('living_room_fountain') && lowerId !== 'switch.living_room_fountain') {
      return 'switch.living_room_fountain';
    }
  }

  // 1. Check Device Registry
  if (regEntry?.device_id && haClient?.entityRegistry) {
    for (const [eId, reg] of haClient.entityRegistry.entries()) {
      if (reg.device_id === regEntry.device_id && eId !== entityId) {
        const otherDomain = eId.split('.')[0];
        if (['climate', 'light', 'switch', 'binary_sensor', 'sensor'].includes(otherDomain) && reg.entity_category !== 'config' && reg.entity_category !== 'diagnostic') {
          return eId;
        }
      }
    }
  }

  // 2. Heuristic base name
  const stripped = baseName.replace(/_(?:child_lock|raw_power|indicator(?:_light)?|status_led|led|backlight|buzzer|alarm_enabled|audible_alarm_enabled|visual_alarm_enabled|power_outage_memory)(?:_\d+)?$/i, '');
  if (stripped !== baseName) {
    for (const d of ['switch', 'light', 'climate', 'binary_sensor', 'sensor']) {
      const candidate = `${d}.${stripped}`;
      if (allStatesMap && allStatesMap.has(candidate)) {
        return candidate;
      }
    }
  }

  // 3. Prefix matching heuristic (e.g. bedroom_fountain_new_bedroom_fountain_raw_power -> switch.bedroom_fountain)
  if (allStatesMap) {
    for (const candidate of allStatesMap.keys()) {
      if (candidate !== entityId) {
        const candBase = candidate.split('.')[1] || '';
        if (candBase && baseName.startsWith(candBase) && (baseName.includes('raw_power') || baseName.includes('child_lock') || baseName.includes('alarm_enabled'))) {
          return candidate;
        }
      }
    }
  }

  return null;
}

function getLightBaseId(entityId, regEntry) {
  if (regEntry?.device_id) {
    return `device_${regEntry.device_id}`;
  }
  return entityId.replace(/_(?:light|channel|relay)?_?(\d+)$/i, '');
}

function extractLightBaseFriendly(rawFriendly, deviceName) {
  if (deviceName && deviceName.trim()) return cleanDeviceFriendlyName(deviceName);
  if (!rawFriendly) return '';
  const cleaned = cleanDeviceFriendlyName(rawFriendly);
  return cleaned
    .replace(/\s*[-–—:]?\s*(?:Light\s*\(\d+\)|Light\s*\d+|Channel\s*\d+|\d+)$/i, '')
    .trim();
}

function getLightDeviceClass(lightType) {
  if (lightType === 'extended_color') {
    return ExtendedColorLightDevice;
  } else if (lightType === 'color_temp') {
    return ColorTemperatureLightDevice;
  } else if (lightType === 'dimmable') {
    return DimmableLightDevice;
  }
  return OnOffLightDevice;
}

function buildLightEndpointConfig(channel, id) {
  const initialLevel = channel.brightness ? Math.max(1, Math.min(254, Math.round((channel.brightness / 255) * 254))) : 254;
  const minM = channel.minMireds || 153;
  const maxM = channel.maxMireds || 500;
  const initialMireds = channel.colorTemp ? Math.max(minM, Math.min(maxM, channel.colorTemp)) : 250;

  const endpointConfig = {
    id: id || 'light',
    onOff: { onOff: channel.isOn },
  };

  if (channel.lightType === 'dimmable' || channel.lightType === 'color_temp' || channel.lightType === 'extended_color') {
    endpointConfig.levelControl = { currentLevel: initialLevel };
  }

  if (channel.lightType === 'color_temp' || channel.lightType === 'extended_color') {
    endpointConfig.colorControl = {
      colorMode: 2,
      colorTempPhysicalMinMireds: minM,
      colorTempPhysicalMaxMireds: maxM,
      colorTemperatureMireds: initialMireds,
      coupleColorTempToLevelMinMireds: minM,
    };
    if (channel.lightType === 'extended_color' && channel.xyColor) {
      endpointConfig.colorControl.currentX = Math.round(channel.xyColor[0] * 65536);
      endpointConfig.colorControl.currentY = Math.round(channel.xyColor[1] * 65536);
      endpointConfig.colorControl.colorMode = 1;
    }
  }

  return endpointConfig;
}

export class MatterManager {
  constructor(config, haClient) {
    this.config = config;
    this.haClient = haClient;
    this.nodes = new Map(); // deviceId -> { node, endpoints, info, updateFromHA }
    this.discoveredDevices = new Map(); // deviceId -> device object
    this.entityToDeviceId = new Map(); // entityId -> deviceId
    this.showAllSensors = config.showAllSensors ?? false;
    this.lastStates = null;
    this.enabledEntitiesFile = path.join(this.config.storagePath, 'enabled_entities.json');
    this.enabledConfig = this.loadEnabledConfig();

    if (this.config.storagePath) {
      if (!fs.existsSync(this.config.storagePath)) {
        fs.mkdirSync(this.config.storagePath, { recursive: true });
      }
      Environment.default.vars.set('path.root', this.config.storagePath);
      console.log(`[Matter Manager] Root storage set to: ${this.config.storagePath}`);
    }
  }

  loadEnabledConfig() {
    try {
      if (fs.existsSync(this.enabledEntitiesFile)) {
        const raw = fs.readFileSync(this.enabledEntitiesFile, 'utf8');
        const data = JSON.parse(raw);
        console.log(`[Matter Manager] Loaded ${Object.keys(data).length} saved device configurations.`);
        return data;
      }
    } catch (err) {
      console.warn('[Matter Manager] Could not load enabled_entities.json:', err.message);
    }
    return {};
  }

  setShowAllSensors(showAll) {
    this.showAllSensors = !!showAll;
    console.log(`[Matter Manager] showAllSensors set to: ${this.showAllSensors}`);
    if (this.lastStates) {
      this.syncWithHAStates(this.lastStates);
    }
  }

  saveEnabledConfig() {
    try {
      const dir = path.dirname(this.enabledEntitiesFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.enabledEntitiesFile, JSON.stringify(this.enabledConfig, null, 2), 'utf8');
    } catch (err) {
      console.error('[Matter Manager] Failed to save enabled_entities.json:', err.message);
    }
  }

  allocatePortAndDiscriminator(deviceId) {
    if (this.enabledConfig[deviceId]?.port && this.enabledConfig[deviceId]?.discriminator != null) {
      return {
        port: this.enabledConfig[deviceId].port,
        discriminator: this.enabledConfig[deviceId].discriminator,
      };
    }

    const usedPorts = new Set(Object.values(this.enabledConfig).map((c) => c.port).filter(Boolean));
    const usedDiscs = new Set(Object.values(this.enabledConfig).map((c) => c.discriminator).filter(Boolean));

    let port = this.config.startPort || 5541;
    while (usedPorts.has(port)) {
      port++;
    }

    let discriminator = this.config.discriminatorStart || 3841;
    while (usedDiscs.has(discriminator)) {
      discriminator = (discriminator + 1) % 4096;
    }

    return { port, discriminator };
  }

  shouldIncludeEntity(entityId) {
    if (this.config.includeEntities && this.config.includeEntities.length > 0) {
      return this.config.includeEntities.includes(entityId);
    }
    if (this.config.excludeEntities && this.config.excludeEntities.includes(entityId)) {
      return false;
    }
    const domain = entityId.split('.')[0];
    return Array.isArray(this.config.filterDomains) ? this.config.filterDomains.includes(domain) : true;
  }

  async syncWithHAStates(statesMap) {
    this.lastStates = statesMap;
    console.log('[Matter Manager] Synchronizing entities and sensors with Home Assistant...');

    const previousLastFanModes = new Map();
    for (const [id, existing] of this.discoveredDevices.entries()) {
      const remembered = existing?.lastActiveFanMode || existing?.fanMode;
      if (remembered && String(remembered).toLowerCase() !== 'off') {
        previousLastFanModes.set(id, remembered);
      }
    }

    this.entityToDeviceId.clear();
    this.discoveredDevices.clear();

    const primaryDeviceIds = new Set();
    const primaryBaseIds = new Set();
    const rawLights = [];
    const rawSensors = [];
    const handledPurifierEntities = new Set();
    const purifierGroups = new Map();

    // 0. Discover and Group Air Purifiers
    for (const [entityId, stateObj] of statesMap.entries()) {
      if (!this.shouldIncludeEntity(entityId)) continue;
      if (isAirPurifier(entityId, stateObj)) {
        const reg = this.haClient?.entityRegistry?.get(entityId);
        const groupKey = reg?.device_id
          ? `dev_${reg.device_id}`
          : entityId.split('.')[1].replace(/_(?:power|auto_mode|auto|oscillation|night_mode|continuous_monitoring|speed|temperature|temp|humidity|humid|pm25|pm2_5|pm10|voc|nitrogen_dioxide|nox_level|nox_index|aqi|air_quality|hepa_filter_life|carbon_filter_life|filter_life)(?:_\d+)?$/i, '');
        if (!purifierGroups.has(groupKey)) {
          purifierGroups.set(groupKey, {
            groupKey,
            deviceId: reg?.device_id || null,
            items: [],
          });
        }
        purifierGroups.get(groupKey).items.push({ entityId, stateObj, reg });
      }
    }

    // Include any remaining companion entities on the same purifier device
    const purifierDeviceIds = new Set();
    for (const grp of purifierGroups.values()) {
      if (grp.deviceId) purifierDeviceIds.add(grp.deviceId);
    }

    if (purifierDeviceIds.size > 0 && this.haClient?.entityRegistry) {
      for (const [entityId, stateObj] of statesMap.entries()) {
        const reg = this.haClient.entityRegistry.get(entityId);
        if (reg?.device_id && purifierDeviceIds.has(reg.device_id)) {
          const groupKey = `dev_${reg.device_id}`;
          if (purifierGroups.has(groupKey)) {
            const grp = purifierGroups.get(groupKey);
            if (!grp.items.some((it) => it.entityId === entityId)) {
              grp.items.push({ entityId, stateObj, reg });
            }
          }
        }
      }
    }

    for (const [groupKey, grp] of purifierGroups.entries()) {
      let fanEntity = null;
      let powerEntity = null;
      let autoEntity = null;
      let oscillationEntity = null;
      let nightEntity = null;
      let tempEntity = null;
      let humidEntity = null;
      let pm25Entity = null;
      let pm10Entity = null;
      let vocEntity = null;
      let noxEntity = null;
      let aqiEntity = null;
      let hepaEntity = null;
      let carbonEntity = null;

      for (const item of grp.items) {
        handledPurifierEntities.add(item.entityId);
        const id = item.entityId;
        const dom = id.split('.')[0];
        const s = item.stateObj;
        const dc = s.attributes?.device_class;

        if (dom === 'fan') fanEntity = id;
        if (dom === 'switch') {
          if (/_(?:power|raw_power)(?:_\d+)?$/i.test(id)) powerEntity = id;
          else if (/_(?:auto_mode|auto)(?:_\d+)?$/i.test(id)) autoEntity = id;
          else if (/_(?:oscillation|oscillate)(?:_\d+)?$/i.test(id)) oscillationEntity = id;
          else if (/_(?:night_mode|night)(?:_\d+)?$/i.test(id)) nightEntity = id;
          else if (!powerEntity) powerEntity = id;
        }
        if (dom === 'sensor' || dom === 'binary_sensor') {
          const lowerId = id.toLowerCase();
          const friendly = (s.attributes?.friendly_name || '').toLowerCase();

          if (dc === 'temperature' || /_(?:temperature|temp)(?:_\d+)?$/i.test(lowerId) || friendly.includes('temperature')) tempEntity = id;
          else if (dc === 'humidity' || /_(?:relative_humidity|humidity)(?:_\d+)?$/i.test(lowerId) || (friendly.includes('humidity') && !friendly.includes('purifier') && !friendly.includes('humidify'))) humidEntity = id;
          else if (dc === 'pm25' || /_(?:pm2_?5)(?:_\d+)?$/i.test(lowerId) || friendly.includes('pm2.5') || friendly.includes('pm25')) pm25Entity = id;
          else if (dc === 'pm10' || /_(?:pm10)(?:_\d+)?$/i.test(lowerId) || friendly.includes('pm10')) pm10Entity = id;
          else if (dc === 'volatile_organic_compounds' || /_(?:voc|volatile_organic_compounds)(?:_\d+)?$/i.test(lowerId) || friendly.includes('voc')) vocEntity = id;
          else if (dc === 'nitrogen_dioxide' || /_(?:nitrogen_dioxide|nox|no2)(?:_\d+)?$/i.test(lowerId) || friendly.includes('nox') || friendly.includes('no2')) noxEntity = id;
          else if (dc === 'aqi' || /_(?:aqi|air_quality)(?:_\d+)?$/i.test(lowerId) || friendly.includes('aqi') || friendly.includes('air quality')) aqiEntity = id;
          else if (lowerId.includes('carbon') || friendly.includes('carbon')) carbonEntity = id;
          else if (lowerId.includes('filter') || friendly.includes('filter') || lowerId.includes('hepa') || friendly.includes('hepa')) hepaEntity = id;
        }
      }

      const primaryId = fanEntity || powerEntity || grp.items[0].entityId;
      const primaryItem = grp.items.find((it) => it.entityId === primaryId) || grp.items[0];
      const devReg = grp.deviceId ? this.haClient?.deviceRegistry?.get(grp.deviceId) : null;
      const rawFriendly = primaryItem.stateObj.attributes?.friendly_name || primaryId;
      const friendlyName = cleanDeviceFriendlyName(rawFriendly, devReg?.name_by_user || devReg?.name);

      const fanState = fanEntity ? statesMap.get(fanEntity) : null;
      const powerState = powerEntity ? statesMap.get(powerEntity) : null;
      const isOn = fanState ? (fanState.state === 'on') : (powerState ? (powerState.state === 'on') : false);
      const percentage = fanState?.attributes?.percentage ?? null;
      const presetModes = fanState?.attributes?.preset_modes || [];
      const fanMode = fanState?.attributes?.preset_mode || (autoEntity && statesMap.get(autoEntity)?.state === 'on' ? 'auto' : null);
      const lastActiveFanMode = (fanMode && String(fanMode).toLowerCase() !== 'off')
        ? fanMode
        : (previousLastFanModes.get(primaryId) || null);

      const tempVal = tempEntity && !isNaN(parseFloat(statesMap.get(tempEntity)?.state)) ? parseFloat(statesMap.get(tempEntity).state) : null;
      const humidVal = humidEntity && !isNaN(parseFloat(statesMap.get(humidEntity)?.state)) ? parseFloat(statesMap.get(humidEntity).state) : null;
      const pm25Val = pm25Entity && !isNaN(parseFloat(statesMap.get(pm25Entity)?.state)) ? parseFloat(statesMap.get(pm25Entity).state) : null;
      const pm10Val = pm10Entity && !isNaN(parseFloat(statesMap.get(pm10Entity)?.state)) ? parseFloat(statesMap.get(pm10Entity).state) : null;
      const aqiVal = aqiEntity ? statesMap.get(aqiEntity)?.state : null;
      const hepaVal = hepaEntity ? parseFilterLife(statesMap.get(hepaEntity)) : null;
      const carbonVal = carbonEntity ? parseFilterLife(statesMap.get(carbonEntity)) : null;
      const tempUnit = (tempEntity && statesMap.get(tempEntity)?.attributes?.unit_of_measurement) || '°C';

      const primaryState = statesMap.get(primaryId)?.state;
      const isAvailable = primaryState !== 'unavailable' && primaryState !== 'unknown';

      const entityStates = new Map();
      for (const item of grp.items) {
        entityStates.set(item.entityId, item.stateObj.state);
      }

      this.discoveredDevices.set(primaryId, {
        id: primaryId,
        domain: 'fan',
        deviceKind: 'purifier',
        friendlyName,
        entityId: primaryId,
        fanEntity,
        powerEntity,
        autoEntity,
        oscillationEntity,
        nightEntity,
        tempEntity,
        humidEntity,
        pm25Entity,
        pm10Entity,
        vocEntity,
        noxEntity,
        aqiEntity,
        hepaEntity,
        carbonEntity,
        entityStates,
        isOn,
        isAvailable,
        rawState: primaryState || (isOn ? 'on' : 'off'),
        percentage,
        presetModes,
        fanMode,
        lastActiveFanMode,
        temperature: tempVal,
        humidity: humidVal,
        pm25: pm25Val,
        pm10: pm10Val,
        airQuality: aqiVal,
        hepaFilter: hepaVal,
        carbonFilter: carbonVal,
        tempUnit,
        isSubEntity: false,
      });

      for (const item of grp.items) {
        this.entityToDeviceId.set(item.entityId, primaryId);
      }
    }

    for (const [entityId, stateObj] of statesMap.entries()) {
      if (!this.shouldIncludeEntity(entityId)) {
        continue;
      }
      if (handledPurifierEntities.has(entityId)) {
        continue;
      }

      const domain = entityId.split('.')[0];
      const baseName = entityId.split('.')[1] || '';

      // Track primary device affiliations from HA Entity Registry (excluding secondary/child entities)
      const reg = this.haClient?.entityRegistry?.get(entityId);
      const isSub = isChildOrAuxiliaryEntity(entityId, stateObj, reg, statesMap, this.haClient);
      if (!isSub && (domain === 'switch' || domain === 'input_boolean' || domain === 'light' || domain === 'climate' || domain === 'cover' || domain === 'lock' || domain === 'vacuum')) {
        if (reg?.device_id) primaryDeviceIds.add(reg.device_id);
        primaryBaseIds.add(baseName);
      }

      // 1. Process Switches & Input Booleans (including Fountains / Pumps)
      if (domain === 'switch' || domain === 'input_boolean') {
        const rawFriendly = stateObj.attributes?.friendly_name || entityId;
        const regDeviceName = reg?.device_id ? this.haClient?.deviceRegistry?.get(reg.device_id)?.name : null;
        const friendlyName = cleanDeviceFriendlyName(rawFriendly, regDeviceName);
        const isOn = stateObj.state === 'on';
        const isAvailable = stateObj.state !== 'unavailable' && stateObj.state !== 'unknown';
        const isPump = isFountainOrPump(entityId, stateObj);
        const isAnnounced = this.enabledConfig[entityId]?.enabled === true || this.nodes.has(entityId);

        if (isSub) {
          const parentId = findParentDeviceId(entityId, reg, statesMap, this.haClient);
          if (parentId) {
            this.entityToDeviceId.set(entityId, parentId);
          }
        }

        const isAuxFountain = (entityId !== 'switch.bedroom_fountain' && entityId.toLowerCase().includes('bedroom_fountain')) ||
                              (entityId !== 'switch.living_room_fountain' && entityId.toLowerCase().includes('living_room_fountain'));

        if ((!isSub || this.showAllSensors || isAnnounced) && !isAuxFountain) {
          const entityStates = new Map();
          entityStates.set(entityId, stateObj.state);
          this.discoveredDevices.set(entityId, {
            id: entityId,
            domain,
            deviceKind: isPump ? 'pump' : 'switch',
            friendlyName,
            isOn,
            isAvailable,
            rawState: stateObj.state,
            entityId,
            entityStates,
            isSubEntity: isSub,
          });
          this.entityToDeviceId.set(entityId, entityId);
        }
      }

      // 2. Collect Candidate Lights (to group multi-channel lights / multi-gang switches)
      if (domain === 'light') {
        const isSub = isChildOrAuxiliaryEntity(entityId, stateObj, reg, statesMap, this.haClient);
        const isAnnounced = this.enabledConfig[entityId]?.enabled === true || this.nodes.has(entityId);

        if (isSub) {
          const parentId = findParentDeviceId(entityId, reg, statesMap, this.haClient);
          if (parentId) {
            this.entityToDeviceId.set(entityId, parentId);
          }
        }

        const isAuxFountain = (entityId !== 'switch.bedroom_fountain' && entityId.toLowerCase().includes('bedroom_fountain')) ||
                              (entityId !== 'switch.living_room_fountain' && entityId.toLowerCase().includes('living_room_fountain'));

        if ((!isSub || this.showAllSensors || isAnnounced) && !isAuxFountain) {
          rawLights.push({
            entityId,
            stateObj,
            reg,
            isSub,
            isAnnounced,
          });
        }
      }

      // 3. Process Climate (Thermostats & ACs)
      if (domain === 'climate') {
        const rawFriendly = stateObj.attributes?.friendly_name || entityId;
        const regDeviceName = reg?.device_id ? this.haClient?.deviceRegistry?.get(reg.device_id)?.name : null;
        const friendlyName = cleanDeviceFriendlyName(rawFriendly, regDeviceName);
        const supportedModes = stateObj.attributes?.hvac_modes || ['off', 'heat', 'cool'];
        const hasCool = supportedModes.includes('cool');
        const hasHeat = supportedModes.includes('heat');
        const hasAuto = supportedModes.includes('auto') || supportedModes.includes('heat_cool');

        const supportedFeatures = stateObj.attributes?.supported_features || 0;
        // ClimateEntityFeature.FAN_MODE is bit 3 (value 8)
        const hasNativeFanMode = Boolean((supportedFeatures & 8) || (Array.isArray(stateObj.attributes?.fan_modes) && stateObj.attributes.fan_modes.length > 0));
        const rawFanModes = Array.isArray(stateObj.attributes?.fan_modes) ? stateObj.attributes.fan_modes : [];
        let fanMode = stateObj.attributes?.fan_mode || null;
        const presetModes = Array.isArray(stateObj.attributes?.preset_modes) ? stateObj.attributes.preset_modes : [];
        const presetMode = stateObj.attributes?.preset_mode || null;

        // Check for companion fan or select entity on the same physical device
        let companionFanEntity = null;
        let companionSelectFan = null;
        if (reg?.device_id && this.haClient?.entityRegistry) {
          for (const [eId, eReg] of this.haClient.entityRegistry.entries()) {
            if (eReg.device_id === reg.device_id && eId !== entityId) {
              if (eId.startsWith('fan.')) {
                companionFanEntity = eId;
              } else if (eId.startsWith('select.') && /fan|speed/i.test(eId)) {
                companionSelectFan = eId;
              }
            }
          }
        }

        // Fallback name-based heuristic for companion fan
        if (!companionFanEntity && statesMap) {
          const baseName = entityId.split('.')[1];
          for (const cand of [`fan.${baseName}`, `fan.${baseName}_fan`, `fan.${baseName}_speed`]) {
            if (statesMap.has(cand)) {
              companionFanEntity = cand;
              break;
            }
          }
        }

        const hasFanSupport = Boolean(
          hasNativeFanMode ||
          companionFanEntity ||
          companionSelectFan ||
          supportedModes.includes('fan_only')
        );
        const climateKind = detectClimateKind(entityId, friendlyName, supportedModes, hasFanSupport);

        let fanModes = [];
        if (hasNativeFanMode && rawFanModes.length > 0) {
          fanModes = rawFanModes;
        } else if (companionFanEntity) {
          const fanState = statesMap.get(companionFanEntity);
          fanModes = Array.isArray(fanState?.attributes?.preset_modes) && fanState.attributes.preset_modes.length > 0
            ? fanState.attributes.preset_modes
            : ['auto', 'low', 'medium', 'high'];
          if (!fanMode) fanMode = fanState?.attributes?.preset_mode || (fanState?.state === 'on' ? 'high' : 'off');
        } else if (companionSelectFan) {
          const selState = statesMap.get(companionSelectFan);
          fanModes = Array.isArray(selState?.attributes?.options) && selState.attributes.options.length > 0
            ? selState.attributes.options
            : ['auto', 'low', 'medium', 'high'];
          if (!fanMode) fanMode = selState?.state || null;
        } else if (hasFanSupport) {
          fanModes = ['auto', 'low', 'medium', 'high'];
        }

        const tempUnit = stateObj.attributes?.temperature_unit || stateObj.attributes?.unit_of_measurement || '°C';
        const currentTemp = stateObj.attributes?.current_temperature ?? null;
        const targetTemp = stateObj.attributes?.temperature ?? null;
        const targetTempLow = stateObj.attributes?.target_temp_low ?? null;
        const targetTempHigh = stateObj.attributes?.target_temp_high ?? null;
        const minTemp = stateObj.attributes?.min_temp ?? ((tempUnit === '°F' || tempUnit === 'F') ? 45 : 7);
        const maxTemp = stateObj.attributes?.max_temp ?? ((tempUnit === '°F' || tempUnit === 'F') ? 95 : 35);
        const targetTempStep = stateObj.attributes?.target_temp_step ?? null;
        const hvacMode = stateObj.state;
        const hvacAction = stateObj.attributes?.hvac_action || null;
        const isAvailable = isStateAvailable(stateObj.state);
        const isOn = isAvailable ? hvacMode !== 'off' : false;

        const entityStates = new Map();
        entityStates.set(entityId, stateObj.state);
        if (companionFanEntity) entityStates.set(companionFanEntity, statesMap.get(companionFanEntity)?.state);
        if (companionSelectFan) entityStates.set(companionSelectFan, statesMap.get(companionSelectFan)?.state);

        this.discoveredDevices.set(entityId, {
          id: entityId,
          domain,
          deviceKind: 'climate',
          climateKind,
          friendlyName,
          isOn,
          isAvailable,
          rawState: stateObj.state,
          entityStates,
          hvacMode,
          hvacAction,
          supportedModes,
          fanModes,
          fanMode,
          presetModes,
          presetMode,
          hasNativeFanMode,
          hasFanSupport,
          companionFanEntity,
          companionSelectFan,
          hasCool: hasCool || (!hasHeat && !hasCool),
          hasHeat,
          hasAuto,
          currentTemp,
          targetTemp,
          targetTempLow,
          targetTempHigh,
          minTemp,
          maxTemp,
          targetTempStep,
          tempUnit,
          entityId,
        });
        this.entityToDeviceId.set(entityId, entityId);
        if (companionFanEntity) {
          this.entityToDeviceId.set(companionFanEntity, entityId);
        }
        if (companionSelectFan) {
          this.entityToDeviceId.set(companionSelectFan, entityId);
        }
      }

      // 3b. Process Standalone Fans
      if (domain === 'fan') {
        if (handledPurifierEntities.has(entityId) || this.entityToDeviceId.has(entityId)) {
          continue;
        }
        const rawFriendly = stateObj.attributes?.friendly_name || entityId;
        const regDeviceName = reg?.device_id ? this.haClient?.deviceRegistry?.get(reg.device_id)?.name : null;
        const friendlyName = cleanDeviceFriendlyName(rawFriendly, regDeviceName);
        const isOn = stateObj.state === 'on';
        const percentage = stateObj.attributes?.percentage ?? null;
        const fanMode = stateObj.attributes?.preset_mode ?? null;
        const presetModes = stateObj.attributes?.preset_modes || [];
        const lastActiveFanMode = (fanMode && String(fanMode).toLowerCase() !== 'off')
          ? fanMode
          : (previousLastFanModes.get(entityId) || null);
        const isSub = isChildOrAuxiliaryEntity(entityId, stateObj, reg, statesMap, this.haClient);
        const isAnnounced = this.enabledConfig[entityId]?.enabled === true || this.nodes.has(entityId);

        const isAvailable = stateObj.state !== 'unavailable' && stateObj.state !== 'unknown';

        if (!isSub || this.showAllSensors || isAnnounced) {
          const entityStates = new Map();
          entityStates.set(entityId, stateObj.state);
          this.discoveredDevices.set(entityId, {
            id: entityId,
            domain: 'fan',
            deviceKind: 'fan',
            friendlyName,
            isOn,
            isAvailable,
            rawState: stateObj.state,
            entityStates,
            percentage,
            fanMode,
            lastActiveFanMode,
            presetModes,
            entityId,
            isSubEntity: isSub,
          });
          this.entityToDeviceId.set(entityId, entityId);
        }
      }

      // 3c. Process Gates, Garage Doors, Doors & Covers (Matter 1.5 ClosureDevice)
      if (domain === 'cover' || domain === 'lock') {
        if (this.entityToDeviceId.has(entityId)) {
          continue;
        }
        const regDevice = reg?.device_id ? this.haClient?.deviceRegistry?.get(reg.device_id) : null;
        const regDeviceName = regDevice?.name_by_user || regDevice?.name || null;
        const rawFriendly = stateObj.attributes?.friendly_name || entityId;
        const friendlyName = cleanDeviceFriendlyName(rawFriendly, regDeviceName);
        const closureType = detectClosureType(entityId, stateObj, reg, this.haClient);
        const closureState = mapHaStateToClosure(domain, stateObj.state);
        const isAvailable = isStateAvailable(stateObj.state);
        const isAnnounced = this.enabledConfig[entityId]?.enabled === true || this.nodes.has(entityId);

        if (isSub) {
          const parentId = findParentDeviceId(entityId, reg, statesMap, this.haClient);
          if (parentId) {
            this.entityToDeviceId.set(entityId, parentId);
          }
        }

        if (!isSub || this.showAllSensors || isAnnounced) {
          const entityStates = new Map();
          entityStates.set(entityId, stateObj.state);
          this.discoveredDevices.set(entityId, {
            id: entityId,
            domain,
            deviceKind: 'closure',
            closureType,
            friendlyName,
            entityId,
            isOn: closureState.isOpen,
            isOpen: closureState.isOpen,
            isMoving: closureState.isMoving,
            closureState,
            isAvailable,
            rawState: stateObj.state,
            entityStates,
            isSubEntity: isSub,
          });
          this.entityToDeviceId.set(entityId, entityId);
        }
      }

      // 3d. Process Robotic Vacuum Cleaners (Matter RoboticVacuumCleanerDevice 0x0074)
      if (domain === 'vacuum') {
        if (this.entityToDeviceId.has(entityId)) {
          continue;
        }
        const regDevice = reg?.device_id ? this.haClient?.deviceRegistry?.get(reg.device_id) : null;
        const regDeviceName = regDevice?.name_by_user || regDevice?.name || null;
        const rawFriendly = stateObj.attributes?.friendly_name || entityId;
        const friendlyName = cleanDeviceFriendlyName(rawFriendly, regDeviceName);
        const platform = reg?.platform || null;

        // Discover companion entities on the same physical device (favorites, clean mode select, battery)
        const favoriteButtonsById = new Map();
        const extraFavoriteButtons = [];
        let cleaningModeEntity = null;
        let batteryEntity = null;

        if (reg?.device_id && this.haClient?.entityRegistry) {
          for (const [eId, eReg] of this.haClient.entityRegistry.entries()) {
            if (eReg.device_id !== reg.device_id || eId === entityId) continue;
            const eState = statesMap.get(eId);
            if (!eState) continue;
            const eDom = eId.split('.')[0];
            const lowerEId = eId.toLowerCase();

            if (eDom === 'button' && (lowerEId.includes('favorite') || eState.attributes?.favorite_id)) {
              const favId = eState.attributes?.favorite_id || null;
              if (favId) {
                favoriteButtonsById.set(String(favId), eId);
              } else {
                extraFavoriteButtons.push({ entityId: eId, stateObj: eState });
              }
            } else if (eDom === 'select' && /(?:clean(?:ing)?_?mode|mop_?mode)/i.test(lowerEId)) {
              if (!cleaningModeEntity || lowerEId.includes('cleaning_mode') || lowerEId.includes('clean_mode')) {
                cleaningModeEntity = eId;
              }
            } else if (eDom === 'sensor') {
              const dc = eState.attributes?.device_class || eReg.device_class || eReg.original_device_class;
              if (
                (dc === 'battery' || /_battery(?:_\d+)?$/i.test(lowerEId)) &&
                !/voltage|type|state|status|charge_state/i.test(lowerEId) &&
                !isNaN(parseFloat(eState.state))
              ) {
                batteryEntity = eId;
              }
            }
          }
        }

        // Assemble favorites/routines list (from attributes.favorites + companion favorite buttons)
        const favorites = [];
        const seenFavIds = new Set();
        const rawFavorites = Array.isArray(stateObj.attributes?.favorites) ? stateObj.attributes.favorites : [];
        for (const fav of rawFavorites) {
          if (!fav || (!fav.id && !fav.name)) continue;
          const favId = fav.id ? String(fav.id) : null;
          if (favId) seenFavIds.add(favId);
          favorites.push({
            id: favId,
            name: String(fav.name || fav.id).trim(),
            buttonEntityId: favId ? (favoriteButtonsById.get(favId) || null) : null,
          });
        }

        for (const [favId, btnId] of favoriteButtonsById.entries()) {
          if (seenFavIds.has(favId)) continue;
          const btnState = statesMap.get(btnId);
          const rawBtnName = btnState?.attributes?.friendly_name || btnId;
          const extracted = rawBtnName.replace(/^.*?(?:favorite|routine)\s*[-–—:]\s*/i, '').trim() || rawBtnName;
          favorites.push({
            id: favId,
            name: extracted,
            buttonEntityId: btnId,
          });
        }

        for (const item of extraFavoriteButtons) {
          const rawBtnName = item.stateObj?.attributes?.friendly_name || item.entityId;
          const extracted = rawBtnName.replace(/^.*?(?:favorite|routine)\s*[-–—:]\s*/i, '').trim() || rawBtnName;
          favorites.push({
            id: null,
            name: extracted,
            buttonEntityId: item.entityId,
          });
        }

        const cleaningModeState = cleaningModeEntity ? statesMap.get(cleaningModeEntity) : null;
        const cleaningModeOptions = Array.isArray(cleaningModeState?.attributes?.options)
          ? cleaningModeState.attributes.options
          : [];
        const haCleanMode = cleaningModeState?.state && isStateAvailable(cleaningModeState.state)
          ? cleaningModeState.state
          : null;

        const cleanModes = buildVacuumCleanModes(favorites, cleaningModeOptions);

        // Preserve previously selected clean mode across HA reconnects if still valid
        const existingNodeEntry = this.nodes.get(entityId);
        let selectedCleanMode = 0;
        if (existingNodeEntry?.info?.selectedCleanMode !== undefined && existingNodeEntry.info.selectedCleanMode !== null) {
          if (cleanModes.some((m) => m.mode === existingNodeEntry.info.selectedCleanMode)) {
            selectedCleanMode = existingNodeEntry.info.selectedCleanMode;
          }
        } else if (favorites.length === 0 && haCleanMode) {
          const match = cleanModes.find((m) => m.haOption && m.haOption.toLowerCase() === haCleanMode.toLowerCase());
          if (match) selectedCleanMode = match.mode;
        }
        const selectedCleanModeEntry = cleanModes.find((m) => m.mode === selectedCleanMode) || cleanModes[0];

        let battery = null;
        if (stateObj.attributes?.battery_level !== undefined && !isNaN(parseFloat(stateObj.attributes.battery_level))) {
          battery = parseFloat(stateObj.attributes.battery_level);
        } else if (batteryEntity) {
          const batNum = parseFloat(statesMap.get(batteryEntity)?.state);
          if (!isNaN(batNum)) battery = batNum;
        }

        const vacuumMapped = mapHaVacuumStateToMatter(stateObj.state, stateObj.attributes, battery);
        const isAvailable = isStateAvailable(stateObj.state);

        const entityStates = new Map();
        entityStates.set(entityId, stateObj.state);
        if (cleaningModeEntity) entityStates.set(cleaningModeEntity, cleaningModeState?.state);
        if (batteryEntity) entityStates.set(batteryEntity, statesMap.get(batteryEntity)?.state);

        this.discoveredDevices.set(entityId, {
          id: entityId,
          domain: 'vacuum',
          deviceKind: 'vacuum',
          platform,
          friendlyName,
          entityId,
          cleaningModeEntity,
          batteryEntity,
          favorites,
          cleanModes,
          selectedCleanMode,
          selectedCleanModeLabel: selectedCleanModeEntry?.label || 'Auto',
          haCleanMode,
          battery,
          vacuumState: stateObj.state,
          vacuumStatus: stateObj.attributes?.status || null,
          midMissionRecharge: Boolean(stateObj.attributes?.mid_mission_recharge),
          vacuumMapped,
          isOn: vacuumMapped.isActive,
          isAvailable,
          rawState: stateObj.state,
          entityStates,
          isSubEntity: false,
        });

        this.entityToDeviceId.set(entityId, entityId);
        if (cleaningModeEntity) {
          this.entityToDeviceId.set(cleaningModeEntity, entityId);
        }
        if (batteryEntity) {
          this.entityToDeviceId.set(batteryEntity, entityId);
        }
      }

      // 4. Collect Candidate Sensors (Temperature, Humidity, Battery, Occupancy, Illuminance)
      if (domain === 'sensor' || domain === 'binary_sensor') {
        // Exclude mobile app / phone tracker sensors
        const isMobileDevice = /^(?:sensor|binary_sensor)\.(?:pixel|iphone|sm_|galaxy|ipad|phone|tablet|watch)_/i.test(entityId) ||
          reg?.platform === 'mobile_app';
        if (isMobileDevice) continue;

        // Exclude vacuum cleaner battery sensors
        const isVacuum = /^(?:sensor|binary_sensor)\..*?(?:roomba|vacuum|dreame|roborock).*?battery/i.test(entityId);
        if (isVacuum) continue;

        const deviceClass = stateObj.attributes?.device_class;
        const unit = stateObj.attributes?.unit_of_measurement;
        const isTemp = deviceClass === 'temperature' || /_(temperature|temp)(?:_\d+)?$/i.test(entityId);
        const isHumid = deviceClass === 'humidity' || /_(humidity|humid)(?:_\d+)?$/i.test(entityId);
        const isBat = (deviceClass === 'battery' || /_(battery|bat)(?:_\d+)?$/i.test(entityId)) && !/voltage|type/i.test(entityId);
        const isIllum = deviceClass === 'illuminance' || /illuminance/i.test(entityId);
        const isOcc = deviceClass === 'occupancy' || deviceClass === 'motion' || deviceClass === 'presence' || /occupancy|motion|presence/i.test(entityId);

        let role = 'other';
        if (isTemp) role = 'temperature';
        else if (isHumid) role = 'humidity';
        else if (isBat) role = 'battery';
        else if (isIllum) role = 'illuminance';
        else if (isOcc) role = 'occupancy';

        if (role !== 'other') {
          rawSensors.push({
            entityId,
            stateObj,
            role,
            unit,
          });
        }
      }
    }

    // 2b. Group Lights: Single lights remain individual, Multi-channel lights (multi-gang switches) are grouped
    const groupedLightsMap = new Map();
    for (const l of rawLights) {
      const baseId = getLightBaseId(l.entityId, l.reg);
      if (!groupedLightsMap.has(baseId)) {
        const regEntry = l.reg;
        const devReg = regEntry?.device_id ? this.haClient?.deviceRegistry?.get(regEntry.device_id) : null;
        const fallbackFriendly = extractLightBaseFriendly(l.stateObj.attributes?.friendly_name, devReg?.name_by_user || devReg?.name);
        const deviceName = devReg?.name_by_user || devReg?.name || fallbackFriendly;

        groupedLightsMap.set(baseId, {
          baseId,
          deviceId: regEntry?.device_id || null,
          friendlyName: deviceName || fallbackFriendly || baseId,
          channels: [],
        });
      }
      groupedLightsMap.get(baseId).channels.push(l);
    }

    const buildLightChannel = (l) => {
      const stateObj = l.stateObj;
      const entityId = l.entityId;
      const rawFriendly = stateObj.attributes?.friendly_name || entityId;
      const friendlyName = cleanDeviceFriendlyName(rawFriendly);
      const isOn = stateObj.state === 'on';
      const colorModes = stateObj.attributes?.supported_color_modes || [];
      const brightness = stateObj.attributes?.brightness !== undefined ? stateObj.attributes.brightness : null;

      let colorTemp = null;
      if (stateObj.attributes?.color_temp_kelvin) {
        colorTemp = Math.round(1000000 / stateObj.attributes.color_temp_kelvin);
      } else if (stateObj.attributes?.color_temp) {
        colorTemp = stateObj.attributes.color_temp;
      }

      const xyColor = stateObj.attributes?.xy_color || null;

      let minMireds = 153;
      let maxMireds = 500;
      if (stateObj.attributes?.max_color_temp_kelvin) {
        minMireds = Math.max(1, Math.round(1000000 / stateObj.attributes.max_color_temp_kelvin));
      } else if (stateObj.attributes?.min_mireds) {
        minMireds = stateObj.attributes.min_mireds;
      }

      if (stateObj.attributes?.min_color_temp_kelvin) {
        maxMireds = Math.max(minMireds, Math.round(1000000 / stateObj.attributes.min_color_temp_kelvin));
      } else if (stateObj.attributes?.max_mireds) {
        maxMireds = stateObj.attributes.max_mireds;
      }

      let lightType = 'onoff';
      const hasColor = colorModes.some((m) => ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'].includes(m));
      const hasColorTemp = colorModes.includes('color_temp') || stateObj.attributes?.color_temp_kelvin !== undefined;
      const hasBrightness = colorModes.includes('brightness') || brightness !== null;

      if (hasColor) {
        lightType = 'extended_color';
      } else if (hasColorTemp) {
        lightType = 'color_temp';
      } else if (hasBrightness) {
        lightType = 'dimmable';
      }

      const isAvailable = stateObj.state !== 'unavailable' && stateObj.state !== 'unknown';

      return {
        entityId,
        friendlyName,
        isOn,
        isAvailable,
        rawState: stateObj.state,
        brightness,
        colorTemp,
        xyColor,
        minMireds,
        maxMireds,
        lightType,
        isSub: l.isSub,
      };
    };

    for (const [baseId, grp] of groupedLightsMap.entries()) {
      if (grp.channels.length === 1) {
        // Single light
        const ch = buildLightChannel(grp.channels[0]);
        const entityId = ch.entityId;
        const entityStates = new Map();
        entityStates.set(entityId, ch.rawState);
        this.discoveredDevices.set(entityId, {
          id: entityId,
          domain: 'light',
          deviceKind: 'light',
          lightType: ch.lightType,
          friendlyName: ch.friendlyName,
          isOn: ch.isOn,
          isAvailable: ch.isAvailable,
          rawState: ch.rawState,
          brightness: ch.brightness,
          colorTemp: ch.colorTemp,
          xyColor: ch.xyColor,
          minMireds: ch.minMireds,
          maxMireds: ch.maxMireds,
          entityId,
          entityStates,
          isSubEntity: ch.isSub,
          isMultiLight: false,
        });
        this.entityToDeviceId.set(entityId, entityId);
      } else {
        // Multi-channel light device
        const channels = grp.channels.map(buildLightChannel);
        const overallOn = channels.some((c) => c.isOn);
        const overallAvailable = channels.some((c) => c.isAvailable);
        const deviceId = baseId;
        const entityStates = new Map();
        for (const ch of channels) {
          entityStates.set(ch.entityId, ch.rawState);
        }
        this.discoveredDevices.set(deviceId, {
          id: deviceId,
          domain: 'light',
          deviceKind: 'light',
          lightType: channels[0].lightType,
          friendlyName: grp.friendlyName,
          isOn: overallOn,
          isAvailable: overallAvailable,
          rawState: overallAvailable ? 'on' : 'unavailable',
          brightness: channels[0].brightness,
          colorTemp: channels[0].colorTemp,
          xyColor: channels[0].xyColor,
          minMireds: channels[0].minMireds,
          maxMireds: channels[0].maxMireds,
          entityId: channels[0].entityId,
          entityStates,
          isSubEntity: false,
          isMultiLight: true,
          channels,
        });
        this.entityToDeviceId.set(deviceId, deviceId);
        for (const ch of channels) {
          this.entityToDeviceId.set(ch.entityId, deviceId);
        }
      }
    }

    // Group sensors that belong together into physical devices
    const groupedSensors = new Map();

    for (const s of rawSensors) {
      const regEntry = this.haClient?.entityRegistry?.get(s.entityId);
      const devReg = regEntry?.device_id ? this.haClient?.deviceRegistry?.get(regEntry.device_id) : null;

      // Group key: Prefer HA device_id if available, otherwise heuristic base ID
      const baseId = regEntry?.device_id ? `device_${regEntry.device_id}` : getSensorBaseId(s.entityId);
      const rawFallback = s.stateObj.attributes?.friendly_name || s.entityId;
      const fallbackFriendly = extractSensorBaseFriendly(rawFallback);
      const rawDeviceName = devReg?.name_by_user || devReg?.name || fallbackFriendly;
      const deviceName = cleanDeviceFriendlyName(rawDeviceName);

      // Check if this sensor belongs to an existing primary device (switch, light, climate)
      const rawBaseName = s.entityId.split('.')[1]?.replace(/_(?:temperature|temp|humidity|humid|battery|bat|illuminance|occupancy|motion|presence|power|energy|voltage|current)(?:_\d+)?$/i, '');
      const belongsToPrimary = Boolean(
        (regEntry?.device_id && primaryDeviceIds.has(regEntry.device_id)) ||
        primaryBaseIds.has(rawBaseName)
      );

      if (!groupedSensors.has(baseId)) {
        groupedSensors.set(baseId, {
          baseId,
          deviceId: regEntry?.device_id || null,
          friendlyName: deviceName || baseId,
          temp: null,
          humid: null,
          bat: null,
          illum: null,
          occ: null,
          allEntities: [],
          belongsToPrimary,
        });
      }

      const group = groupedSensors.get(baseId);
      group.allEntities.push(s.entityId);
      if (belongsToPrimary) group.belongsToPrimary = true;

      if (s.role === 'temperature' && !group.temp) {
        group.temp = s;
      } else if (s.role === 'humidity' && !group.humid) {
        group.humid = s;
      } else if (s.role === 'battery' && !group.bat) {
        group.bat = s;
      } else if (s.role === 'illuminance' && !group.illum) {
        group.illum = s;
      } else if (s.role === 'occupancy' && !group.occ) {
        group.occ = s;
      }
    }

    // Add grouped sensors to discovered devices
    for (const [baseId, group] of groupedSensors.entries()) {
      const isAnnounced = this.enabledConfig[baseId]?.enabled === true || this.nodes.has(baseId);

      // By default, hide internal sensors belonging to primary devices (ACs, switches, lights) unless announced
      if (group.belongsToPrimary && !this.showAllSensors && !isAnnounced) {
        continue;
      }

      // Must have at least one primary environmental measurement (temperature, humidity, or occupancy)
      const hasPrimarySensor = Boolean(group.temp || group.humid || group.occ);
      if (!hasPrimarySensor && !this.showAllSensors && !isAnnounced) {
        continue;
      }

      const isMulti = Boolean(
        (group.temp && (group.humid || group.bat || group.occ)) ||
        (group.humid && (group.bat || group.occ))
      );

      const representativeEntityId = group.temp?.entityId || group.humid?.entityId || group.occ?.entityId || group.bat?.entityId || group.allEntities[0] || baseId;

      const entityStates = new Map();
      for (const entId of group.allEntities) {
        const st = statesMap.get(entId);
        if (st) entityStates.set(entId, st.state);
      }

      const tempEntity = group.temp?.entityId || null;
      const humidEntity = group.humid?.entityId || null;
      const batEntity = group.bat?.entityId || null;
      const occEntity = group.occ?.entityId || null;

      const deviceObj = {
        id: baseId,
        entityId: representativeEntityId,
        domain: 'sensor',
        deviceKind: 'sensor',
        friendlyName: group.friendlyName,
        tempEntity,
        humidEntity,
        batEntity,
        occEntity,
        entityStates,
        temperature: group.temp ? parseFloat(group.temp.stateObj.state) : null,
        humidity: group.humid ? parseFloat(group.humid.stateObj.state) : null,
        battery: group.bat ? parseFloat(group.bat.stateObj.state) : null,
        tempUnit: group.temp?.unit || '°C',
        isMultiSensor: !!isMulti,
        isSubSensor: !!group.belongsToPrimary,
        isSubEntity: !!group.belongsToPrimary,
      };

      const isAvailable = calculateDeviceAvailability(deviceObj);
      deviceObj.isAvailable = isAvailable;
      deviceObj.rawState = isAvailable ? 'available' : 'unavailable';

      this.discoveredDevices.set(baseId, deviceObj);

      for (const entId of group.allEntities) {
        this.entityToDeviceId.set(entId, baseId);
      }
    }

    // If showAllSensors is enabled, expose every raw sub-sensor entity individually as well
    if (this.showAllSensors) {
      for (const s of rawSensors) {
        if (!this.discoveredDevices.has(s.entityId)) {
          const friendly = s.stateObj.attributes?.friendly_name || s.entityId;
          const entityStates = new Map();
          entityStates.set(s.entityId, s.stateObj.state);
          const isAvail = isStateAvailable(s.stateObj.state);
          this.discoveredDevices.set(s.entityId, {
            id: s.entityId,
            domain: 'sensor',
            deviceKind: 'sensor',
            friendlyName: friendly,
            isAvailable: isAvail,
            rawState: s.stateObj.state,
            entityStates,
            tempEntity: s.role === 'temperature' ? s.entityId : null,
            humidEntity: s.role === 'humidity' ? s.entityId : null,
            batEntity: s.role === 'battery' ? s.entityId : null,
            temperature: s.role === 'temperature' ? parseFloat(s.stateObj.state) : null,
            humidity: s.role === 'humidity' ? parseFloat(s.stateObj.state) : null,
            battery: s.role === 'battery' ? parseFloat(s.stateObj.state) : null,
            tempUnit: s.unit || '°C',
            isMultiSensor: false,
            isSubSensor: true,
            isSubEntity: true,
          });
          this.entityToDeviceId.set(s.entityId, s.entityId);
        }
      }
    }

    // Re-sync any already running nodes
    const haVer = this.haClient?.haVersion ? String(this.haClient.haVersion).trim() : null;
    const haVerString = haVer ? (haVer.startsWith('HA') ? haVer : `HA ${haVer}`).slice(0, 64) : '1.0';

    for (const [deviceId, dev] of this.discoveredDevices.entries()) {
      if (this.nodes.has(deviceId)) {
        const entry = this.nodes.get(deviceId);
        entry.info.isAvailable = dev.isAvailable !== false;
        entry.info.rawState = dev.rawState || (dev.isOn ? 'on' : 'off');
        await this.setNodeOnlineState(deviceId, entry, dev, dev.isAvailable !== false);
        if (dev.isAvailable !== false) {
          await this.enqueueNodeSync(entry, dev);
        }
        try {
          await entry.node.set({
            basicInformation: {
              hardwareVersionString: haVerString,
              softwareVersionString: '1.9.3',
            },
          });
        } catch (_) {}
        continue;
      }

      if (this.enabledConfig[deviceId]?.enabled === true) {
        try {
          await this.startNodeForDevice(deviceId);
        } catch (err) {
          console.error(`[Matter Manager] Failed to start Matter node for [${dev.friendlyName || deviceId}] (${deviceId}):`, err.message || err);
        }
      }
    }

    console.log(`[Matter Manager] Discovered ${this.discoveredDevices.size} devices (${this.nodes.size} actively announced).`);
  }

  async startNodeForDevice(deviceId, isRetry = false) {
    if (this.nodes.has(deviceId)) {
      return this.nodes.get(deviceId).info;
    }

    const dev = this.discoveredDevices.get(deviceId);
    if (!dev) {
      throw new Error(`Device ${deviceId} not found`);
    }

    const { port, discriminator } = this.allocatePortAndDiscriminator(deviceId);

    this.enabledConfig[deviceId] = {
      port,
      discriminator,
      enabled: true,
    };
    this.saveEnabledConfig();

    const sanitizedId = deviceId.replace(/[^a-zA-Z0-9_-]/g, '_');
    console.log(`[Matter Manager] Starting Matter node for [${dev.friendlyName}] (${dev.deviceKind}) on port ${port}, discriminator ${discriminator}...`);

    let node;
    try {
      let primaryDeviceType;
      let lightDeviceClass = null;

      if (dev.deviceKind === 'pump') {
        primaryDeviceType = PumpDevice.deviceType;
      } else if (dev.deviceKind === 'purifier') {
        primaryDeviceType = AirPurifierDevice.deviceType;
      } else if (dev.deviceKind === 'fan') {
        primaryDeviceType = FanDevice.deviceType;
      } else if (dev.deviceKind === 'switch') {
        primaryDeviceType = OnOffPlugInUnitDevice.deviceType;
      } else if (dev.deviceKind === 'light') {
        if (dev.lightType === 'extended_color') {
          lightDeviceClass = ExtendedColorLightDevice;
        } else if (dev.lightType === 'color_temp') {
          lightDeviceClass = ColorTemperatureLightDevice;
        } else if (dev.lightType === 'dimmable') {
          lightDeviceClass = DimmableLightDevice;
        } else {
          lightDeviceClass = OnOffLightDevice;
        }
        primaryDeviceType = lightDeviceClass.deviceType;
      } else if (dev.deviceKind === 'climate') {
        primaryDeviceType = ThermostatDevice.deviceType;
      } else if (dev.deviceKind === 'closure') {
        primaryDeviceType = ClosureDevice.deviceType;
      } else if (dev.deviceKind === 'vacuum') {
        primaryDeviceType = RoboticVacuumCleanerDevice.deviceType;
      } else {
        primaryDeviceType = dev.tempEntity ? TemperatureSensorDevice.deviceType : HumiditySensorDevice.deviceType;
      }

      const haVer = this.haClient?.haVersion ? String(this.haClient.haVersion).trim() : null;
      const haVerString = haVer ? (haVer.startsWith('HA') ? haVer : `HA ${haVer}`).slice(0, 64) : '1.0';

      node = await ServerNode.create({
        id: sanitizedId,
        network: {
          port: port,
          ipv4: true,
        },
        commissioning: {
          passcode: this.config.passcode,
          discriminator: discriminator,
        },
        productDescription: {
          name: dev.friendlyName.slice(0, 32),
          deviceType: primaryDeviceType,
          vendorId: 0xfff1,
          productId: 0x8000 + (port % 1000),
        },
        basicInformation: {
          vendorName: 'Home Assistant',
          vendorId: 0xfff1,
          productId: 0x8000 + (port % 1000),
          nodeLabel: dev.friendlyName.slice(0, 32),
          productName: dev.friendlyName.slice(0, 32),
          productLabel: dev.friendlyName.slice(0, 64),
          serialNumber: (dev.entityId || sanitizedId).slice(0, 32),
          hardwareVersion: 1,
          hardwareVersionString: haVerString,
          softwareVersion: 1,
          softwareVersionString: '1.9.3',
        },
      });

      // Ensure stored node basic information is refreshed with current HA friendly name
      try {
        await node.set({
          basicInformation: {
            nodeLabel: dev.friendlyName.slice(0, 32),
            productName: dev.friendlyName.slice(0, 32),
            productLabel: dev.friendlyName.slice(0, 64),
            hardwareVersionString: haVerString,
            softwareVersionString: '1.9.3',
          },
        });
      } catch (err) {
        // Ignored if uninitialized
      }

      let info = null;
      const endpoints = {};
      let updateFromHA = async () => {};
      let cleanup = null;

      // Build endpoints depending on deviceKind
      if (dev.deviceKind === 'switch' || dev.deviceKind === 'pump') {
        let endpoint;
        if (dev.deviceKind === 'pump') {
          const PumpClass = PumpDevice.with(
            OnOffServer,
            PumpConfigurationAndControlServer.with(PumpConfigurationAndControl.Feature.ConstantSpeed)
          );
          endpoint = await node.add(PumpClass, {
            id: 'pump',
            onOff: { onOff: dev.isOn },
            pumpConfigurationAndControl: {
              operationMode: PumpConfigurationAndControl.OperationMode.Normal,
              effectiveOperationMode: PumpConfigurationAndControl.OperationMode.Normal,
              controlMode: PumpConfigurationAndControl.ControlMode.ConstantSpeed,
              effectiveControlMode: PumpConfigurationAndControl.ControlMode.ConstantSpeed,
              maxSpeed: 1000,
              currentSpeed: 1000,
            },
          });
          endpoints.pump = endpoint;
        } else {
          endpoint = await node.add(OnOffPlugInUnitDevice, { id: 'switch' });
          endpoints.switch = endpoint;
          if (dev.isOn) {
            await endpoint.set({ onOff: { onOff: true } });
          }
        }

        let haUpdateDepth = 0;
        const onOffEvent = endpoint.events.onOff.onOff$Changed || endpoint.events.onOff.events?.onOff$Changed;
        if (onOffEvent) {
          onOffEvent.on(async (newValue, _oldValue, context) => {
            if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
            console.log(`[Matter Node: ${dev.friendlyName}] Received command: ${newValue ? 'ON' : 'OFF'}`);
            dev.isOn = newValue;
            if (typeof info !== 'undefined' && info) info.isOn = newValue;
            await this.haClient.setEntityState(dev.entityId, newValue);
          });
        }

        updateFromHA = async (newDev) => {
          if (endpoint.state.onOff.onOff !== newDev.isOn) {
            haUpdateDepth++;
            try {
              await endpoint.set({ onOff: { onOff: newDev.isOn } });
              info.isOn = newDev.isOn;
            } finally {
              haUpdateDepth = Math.max(0, haUpdateDepth - 1);
            }
          }
        };
      } else if (dev.deviceKind === 'sensor') {
        // Temperature Endpoint (with Battery PowerSource if battery entity exists)
        if (dev.tempEntity) {
          const hasBattery = !!dev.batEntity;
          const TempClass = hasBattery
            ? TemperatureSensorDevice.with(PowerSourceServer.with('Battery'))
            : TemperatureSensorDevice;

          const tempEndpoint = await node.add(TempClass, { id: 'temperature' });
          endpoints.temp = tempEndpoint;

          const initialTemp = convertTemperatureToMatter(dev.temperature, dev.tempUnit);
          await tempEndpoint.set({
            temperatureMeasurement: {
              measuredValue: initialTemp,
              minMeasuredValue: -4000,
              maxMeasuredValue: 10000,
            },
          });

          if (hasBattery) {
            const initialBat = convertBatteryToMatter(dev.battery);
            await tempEndpoint.set({
              powerSource: {
                batPercentRemaining: initialBat,
                status: 1,
                order: 0,
                description: 'Battery',
              },
            });
          }
        }

        // Humidity Endpoint
        if (dev.humidEntity) {
          const humidEndpoint = await node.add(HumiditySensorDevice, { id: 'humidity' });
          endpoints.humid = humidEndpoint;

          const initialHumid = convertHumidityToMatter(dev.humidity);
          await humidEndpoint.set({
            relativeHumidityMeasurement: {
              measuredValue: initialHumid,
              minMeasuredValue: 0,
              maxMeasuredValue: 10000,
            },
          });
        }

        updateFromHA = async (newDev) => {
          if (endpoints.temp && newDev.temperature !== undefined) {
            const mTemp = convertTemperatureToMatter(newDev.temperature, newDev.tempUnit);
            await endpoints.temp.set({
              temperatureMeasurement: { measuredValue: mTemp },
            });
            info.temperature = newDev.temperature;
          }

          if (endpoints.temp && endpoints.temp.state.powerSource && newDev.battery !== undefined) {
            const mBat = convertBatteryToMatter(newDev.battery);
            await endpoints.temp.set({
              powerSource: { batPercentRemaining: mBat },
            });
            info.battery = newDev.battery;
          }

          if (endpoints.humid && newDev.humidity !== undefined) {
            const mHumid = convertHumidityToMatter(newDev.humidity);
            await endpoints.humid.set({
              relativeHumidityMeasurement: { measuredValue: mHumid },
            });
            info.humidity = newDev.humidity;
          }
        };
      } else if (dev.deviceKind === 'light') {
        let haUpdateDepth = 0;

        if (dev.isMultiLight && Array.isArray(dev.channels) && dev.channels.length > 1) {
          // Multi-channel light node: Add an endpoint for each physical channel
          const channelEndpoints = new Map();

          for (let i = 0; i < dev.channels.length; i++) {
            const ch = dev.channels[i];
            const epId = `light_${i + 1}`;
            const epClass = getLightDeviceClass(ch.lightType);
            const epConfig = buildLightEndpointConfig(ch, epId);

            const ep = await node.add(epClass, epConfig);
            channelEndpoints.set(ch.entityId, ep);
            endpoints[epId] = ep;

            let chDebounceTimer = null;
            const chPendingPayload = {};

            const sendChannelUpdateToHA = (turnOn, data = {}) => {
              Object.assign(chPendingPayload, data);
              if (!turnOn) {
                if (chDebounceTimer) clearTimeout(chDebounceTimer);
                chDebounceTimer = null;
                ch.isOn = false;
                this.haClient.setEntityState(ch.entityId, false);
                return;
              }

              ch.isOn = true;
              if (chDebounceTimer) clearTimeout(chDebounceTimer);
              chDebounceTimer = setTimeout(async () => {
                chDebounceTimer = null;
                const toSend = { ...chPendingPayload };
                for (const k of Object.keys(chPendingPayload)) delete chPendingPayload[k];
                console.log(`[Matter Node: ${dev.friendlyName}] Syncing channel ${ch.friendlyName} to HA:`, toSend);
                await this.haClient.setEntityState(ch.entityId, true, toSend);
              }, 80);
            };

            const chOnOffEvent = ep.events.onOff.onOff$Changed || ep.events.onOff.events?.onOff$Changed;
            if (chOnOffEvent) {
              chOnOffEvent.on(async (newValue, _oldValue, context) => {
                if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
                console.log(`[Matter Node: ${dev.friendlyName} / ${ch.friendlyName}] onOff command: ${newValue ? 'ON' : 'OFF'}`);
                sendChannelUpdateToHA(newValue);
              });
            }

            if (ep.events.levelControl?.events?.currentLevel$Changed) {
              ep.events.levelControl.events.currentLevel$Changed.on(async (newLevel, _oldLevel, context) => {
                if (haUpdateDepth > 0 || isLocalMatterContext(context) || newLevel === null || newLevel === undefined) return;
                const haBrightness = Math.max(1, Math.min(255, Math.round((newLevel / 254) * 255)));
                ch.brightness = haBrightness;
                sendChannelUpdateToHA(true, { brightness: haBrightness });
              });
            }

            if (ep.events.colorControl?.events?.colorTemperatureMireds$Changed) {
              ep.events.colorControl.events.colorTemperatureMireds$Changed.on(async (mireds, _oldMireds, context) => {
                if (haUpdateDepth > 0 || isLocalMatterContext(context) || !mireds) return;
                const kelvin = Math.round(1000000 / mireds);
                ch.colorTemp = mireds;
                sendChannelUpdateToHA(true, { color_temp_kelvin: kelvin });
              });
            }
          }

          updateFromHA = async (newDev) => {
            haUpdateDepth++;
            try {
              if (Array.isArray(newDev.channels)) {
                for (const ch of newDev.channels) {
                  const ep = channelEndpoints.get(ch.entityId);
                  if (!ep) continue;

                  if (ep.state.onOff.onOff !== ch.isOn) {
                    await ep.set({ onOff: { onOff: ch.isOn } });
                  }

                  if (ep.behaviors.supported.levelControl && ch.brightness !== null && ch.brightness !== undefined) {
                    const mLevel = Math.max(1, Math.min(254, Math.round((ch.brightness / 255) * 254)));
                    if (ep.state.levelControl.currentLevel !== mLevel) {
                      await ep.set({ levelControl: { currentLevel: mLevel } });
                    }
                  }

                  if (ep.behaviors.supported.colorControl && ch.colorTemp) {
                    const minVal = ep.state.colorControl.colorTempPhysicalMinMireds || 153;
                    const maxVal = ep.state.colorControl.colorTempPhysicalMaxMireds || 500;
                    const clampedM = Math.max(minVal, Math.min(maxVal, ch.colorTemp));
                    if (ep.state.colorControl.colorTemperatureMireds !== clampedM) {
                      await ep.set({ colorControl: { colorMode: 2, colorTemperatureMireds: clampedM } });
                    }
                  }
                }
              }
            } finally {
              haUpdateDepth = Math.max(0, haUpdateDepth - 1);
            }
          };
        } else {
          // Single light endpoint (Standard)
          const initialLevel = dev.brightness ? Math.max(1, Math.min(254, Math.round((dev.brightness / 255) * 254))) : 254;
          const minM = dev.minMireds || 153;
          const maxM = dev.maxMireds || 500;
          const initialMireds = dev.colorTemp ? Math.max(minM, Math.min(maxM, dev.colorTemp)) : 250;

          const endpointConfig = {
            id: 'light',
            onOff: { onOff: dev.isOn },
          };

          if (dev.lightType === 'dimmable' || dev.lightType === 'color_temp' || dev.lightType === 'extended_color') {
            endpointConfig.levelControl = { currentLevel: initialLevel };
          }

          if (dev.lightType === 'color_temp' || dev.lightType === 'extended_color') {
            endpointConfig.colorControl = {
              colorMode: 2,
              colorTempPhysicalMinMireds: minM,
              colorTempPhysicalMaxMireds: maxM,
              colorTemperatureMireds: initialMireds,
              coupleColorTempToLevelMinMireds: minM,
            };
            if (dev.lightType === 'extended_color' && dev.xyColor) {
              endpointConfig.colorControl.currentX = Math.round(dev.xyColor[0] * 65536);
              endpointConfig.colorControl.currentY = Math.round(dev.xyColor[1] * 65536);
              endpointConfig.colorControl.colorMode = 1;
            }
          }

          const endpoint = await node.add(lightDeviceClass, endpointConfig);
          endpoints.light = endpoint;

          let debounceTimer = null;
          const pendingPayload = {};

          const sendLightUpdateToHA = (turnOn, data = {}) => {
            Object.assign(pendingPayload, data);
            if (!turnOn) {
              if (debounceTimer) clearTimeout(debounceTimer);
              debounceTimer = null;
              dev.isOn = false;
              info.isOn = false;
              this.haClient.setEntityState(dev.entityId, false);
              return;
            }

            dev.isOn = true;
            info.isOn = true;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(async () => {
              debounceTimer = null;
              const toSend = { ...pendingPayload };
              for (const k of Object.keys(pendingPayload)) delete pendingPayload[k];
              console.log(`[Matter Node: ${dev.friendlyName}] Syncing light to HA:`, toSend);
              await this.haClient.setEntityState(dev.entityId, true, toSend);
            }, 80);
          };

          const lightOnOffEvent = endpoint.events.onOff.onOff$Changed || endpoint.events.onOff.events?.onOff$Changed;
          if (lightOnOffEvent) {
            lightOnOffEvent.on(async (newValue, _oldValue, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
              console.log(`[Matter Node: ${dev.friendlyName}] Light onOff command: ${newValue ? 'ON' : 'OFF'}`);
              sendLightUpdateToHA(newValue);
            });
          }

          if (endpoint.events.levelControl?.events?.currentLevel$Changed) {
            endpoint.events.levelControl.events.currentLevel$Changed.on(async (newLevel, _oldLevel, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context) || newLevel === null || newLevel === undefined) return;
              const haBrightness = Math.max(1, Math.min(255, Math.round((newLevel / 254) * 255)));
              console.log(`[Matter Node: ${dev.friendlyName}] Light brightness command: ${haBrightness}/255 (Matter: ${newLevel})`);
              dev.brightness = haBrightness;
              info.brightness = haBrightness;
              sendLightUpdateToHA(true, { brightness: haBrightness });
            });
          }

          if (endpoint.events.colorControl?.events?.colorTemperatureMireds$Changed) {
            endpoint.events.colorControl.events.colorTemperatureMireds$Changed.on(async (mireds, _oldMireds, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context) || !mireds) return;
              const kelvin = Math.round(1000000 / mireds);
              console.log(`[Matter Node: ${dev.friendlyName}] Light colorTemp command: ${mireds} mireds (${kelvin}K)`);
              dev.colorTemp = mireds;
              info.colorTemp = mireds;
              sendLightUpdateToHA(true, { color_temp_kelvin: kelvin });
            });
          }

          if (endpoint.events.colorControl?.events?.currentX$Changed && endpoint.events.colorControl?.events?.currentY$Changed) {
            const handleXyChange = (_newVal, _oldVal, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
              const x = endpoint.state.colorControl.currentX / 65536;
              const y = endpoint.state.colorControl.currentY / 65536;
              console.log(`[Matter Node: ${dev.friendlyName}] Light xy color command: [${x.toFixed(4)}, ${y.toFixed(4)}]`);
              dev.xyColor = [x, y];
              info.xyColor = [x, y];
              sendLightUpdateToHA(true, { xy_color: [x, y] });
            };
            endpoint.events.colorControl.events.currentX$Changed.on(handleXyChange);
            endpoint.events.colorControl.events.currentY$Changed.on(handleXyChange);
          }

          updateFromHA = async (newDev) => {
            haUpdateDepth++;
            try {
              if (endpoint.state.onOff.onOff !== newDev.isOn) {
                await endpoint.set({ onOff: { onOff: newDev.isOn } });
                info.isOn = newDev.isOn;
              }

              if (endpoints.light.behaviors.supported.levelControl && newDev.brightness !== null && newDev.brightness !== undefined) {
                const mLevel = Math.max(1, Math.min(254, Math.round((newDev.brightness / 255) * 254)));
                if (endpoint.state.levelControl.currentLevel !== mLevel) {
                  await endpoint.set({ levelControl: { currentLevel: mLevel } });
                  info.brightness = newDev.brightness;
                }
              }

              if (endpoints.light.behaviors.supported.colorControl) {
                if (newDev.colorTemp) {
                  const minVal = endpoint.state.colorControl.colorTempPhysicalMinMireds || 153;
                  const maxVal = endpoint.state.colorControl.colorTempPhysicalMaxMireds || 500;
                  const clampedM = Math.max(minVal, Math.min(maxVal, newDev.colorTemp));
                  if (endpoint.state.colorControl.colorTemperatureMireds !== clampedM) {
                    await endpoint.set({
                      colorControl: {
                        colorMode: 2,
                        colorTemperatureMireds: clampedM,
                      },
                    });
                    info.colorTemp = newDev.colorTemp;
                  }
                }
                if (newDev.xyColor && Array.isArray(newDev.xyColor) && newDev.xyColor.length === 2) {
                  const mX = Math.round(newDev.xyColor[0] * 65536);
                  const mY = Math.round(newDev.xyColor[1] * 65536);
                  if (endpoint.state.colorControl.currentX !== mX || endpoint.state.colorControl.currentY !== mY) {
                    await endpoint.set({
                      colorControl: {
                        colorMode: 1,
                        currentX: mX,
                        currentY: mY,
                      },
                    });
                    info.xyColor = newDev.xyColor;
                  }
                }
              }
            } finally {
              haUpdateDepth = Math.max(0, haUpdateDepth - 1);
            }
          };
        }
      } else if (dev.deviceKind === 'climate') {
        const features = [];
        if (dev.hasHeat) features.push(Thermostat.Feature.Heating);
        if (dev.hasCool) features.push(Thermostat.Feature.Cooling);
        if (dev.hasAuto) features.push(Thermostat.Feature.AutoMode);

        const includeOnOff = dev.climateKind === 'ac';
        const includeFanControl = Boolean(dev.hasFanSupport && Array.isArray(dev.fanModes) && dev.fanModes.length > 0);

        const behaviors = [
          ThermostatServer.with(...features),
          ThermostatUserInterfaceConfigurationServer,
        ];
        if (includeOnOff) {
          behaviors.push(OnOffServer);
        }
        if (includeFanControl) {
          behaviors.push(FanControlServer.with(FanControl.Feature.MultiSpeed, FanControl.Feature.Auto));
        }

        const ThermostatClass = ThermostatDevice.with(...behaviors);

        const bounds = computeThermostatSetpointBounds(dev);
        const localTemp = convertTemperatureToMatter(dev.currentTemp, dev.tempUnit);
        const mTarget = dev.targetTemp !== null && dev.targetTemp !== undefined
          ? convertTemperatureToMatter(dev.targetTemp, dev.tempUnit)
          : null;

        let mCool = dev.hasAuto && dev.targetTempHigh !== null && dev.targetTempHigh !== undefined
          ? convertTemperatureToMatter(dev.targetTempHigh, dev.tempUnit)
          : (mTarget !== null && (!dev.hasHeat || dev.hvacMode === 'cool') ? mTarget : 2400);

        let mHeat = dev.hasAuto && dev.targetTempLow !== null && dev.targetTempLow !== undefined
          ? convertTemperatureToMatter(dev.targetTempLow, dev.tempUnit)
          : (mTarget !== null && (!dev.hasCool || dev.hvacMode === 'heat' || dev.hvacMode === 'emergency_heat') ? mTarget : 2000);

        mHeat = Math.max(bounds.heatMin, Math.min(bounds.heatMax, mHeat));
        mCool = Math.max(bounds.coolMin, Math.min(bounds.coolMax, mCool));
        if (dev.hasAuto && mCool < mHeat + bounds.deadband) {
          mCool = Math.min(bounds.coolMax, mHeat + bounds.deadband);
          if (mCool - mHeat < bounds.deadband) {
            mHeat = Math.max(bounds.heatMin, mCool - bounds.deadband);
          }
        }

        const mControlSeq = (dev.hasHeat && dev.hasCool)
          ? Thermostat.ControlSequenceOfOperation.CoolingAndHeating
          : dev.hasCool
          ? Thermostat.ControlSequenceOfOperation.CoolingOnly
          : Thermostat.ControlSequenceOfOperation.HeatingOnly;

        const mSystemMode = haModeToMatterSystemMode(dev.hvacMode);
        const initialRunningState = haHvacActionToRunningState(dev.hvacAction);

        const tConfig = {
          localTemperature: localTemp,
          systemMode: mSystemMode,
          controlSequenceOfOperation: mControlSeq,
          thermostatRunningState: initialRunningState,
        };

        if (dev.hasCool) {
          tConfig.occupiedCoolingSetpoint = mCool;
          tConfig.absMinCoolSetpointLimit = bounds.coolMin;
          tConfig.absMaxCoolSetpointLimit = bounds.coolMax;
          tConfig.minCoolSetpointLimit = bounds.coolMin;
          tConfig.maxCoolSetpointLimit = bounds.coolMax;
        }

        if (dev.hasHeat) {
          tConfig.occupiedHeatingSetpoint = mHeat;
          tConfig.absMinHeatSetpointLimit = bounds.heatMin;
          tConfig.absMaxHeatSetpointLimit = bounds.heatMax;
          tConfig.minHeatSetpointLimit = bounds.heatMin;
          tConfig.maxHeatSetpointLimit = bounds.heatMax;
        }

        if (dev.hasAuto) {
          tConfig.minSetpointDeadBand = Math.round(bounds.deadband / 10);
          tConfig.thermostatRunningMode = haHvacActionToRunningMode(dev.hvacAction, dev.hvacMode, dev);
        }

        const endpointConfig = {
          id: 'thermostat',
          thermostat: tConfig,
          thermostatUserInterfaceConfiguration: {
            temperatureDisplayMode: (dev.tempUnit === '°F' || dev.tempUnit === 'F') ? 1 : 0,
          },
        };

        if (includeOnOff) {
          endpointConfig.onOff = {
            onOff: dev.isOn,
          };
        }

        if (includeFanControl) {
          const fanSeq = haFanModesToMatterSequence(dev.fanModes);
          const currentFM = haFanModeToMatter(dev.fanMode);
          const currentPct = haFanModeToPercent(dev.fanMode, dev.fanModes);
          const speedMax = Math.max(1, getOrderedFanSettings(dev.fanModes).length);
          const currentSpd = haFanModeToSpeed(dev.fanMode, dev.fanModes);
          endpointConfig.fanControl = {
            fanMode: currentFM,
            fanModeSequence: fanSeq,
            percentSetting: currentPct,
            percentCurrent: currentPct,
            speedMax: speedMax,
            speedSetting: currentSpd,
            speedCurrent: currentSpd,
          };
        }

        const endpoint = await node.add(ThermostatClass, endpointConfig);
        endpoints.thermostat = endpoint;

        let haUpdateDepth = 0;
        let tempDebounceTimer = null;
        let fanDebounceTimer = null;
        const pendingSetpoints = {};

        cleanup = () => {
          if (tempDebounceTimer) {
            clearTimeout(tempDebounceTimer);
            tempDebounceTimer = null;
          }
          if (fanDebounceTimer) {
            clearTimeout(fanDebounceTimer);
            fanDebounceTimer = null;
          }
        };

        const sendSetpointsToHA = () => {
          if (tempDebounceTimer) clearTimeout(tempDebounceTimer);
          tempDebounceTimer = setTimeout(async () => {
            tempDebounceTimer = null;
            try {
              const usesDualRange = Boolean(
                dev.hasAuto &&
                (dev.hvacMode === 'auto' || dev.hvacMode === 'heat_cool') &&
                (dev.targetTempLow !== null || dev.targetTempHigh !== null)
              );
              if (usesDualRange) {
                const payload = {};
                if (pendingSetpoints.cooling !== undefined) payload.target_temp_high = pendingSetpoints.cooling;
                if (pendingSetpoints.heating !== undefined) payload.target_temp_low = pendingSetpoints.heating;
                console.log(`[Matter Node: ${dev.friendlyName}] Syncing dual setpoints to HA:`, payload);
                await this.haClient.callService('climate', 'set_temperature', dev.entityId, payload);
              } else {
                const preferHeating = (dev.hasHeat && !dev.hasCool) || dev.hvacMode === 'heat' || dev.hvacMode === 'emergency_heat';
                const targetVal = preferHeating
                  ? (pendingSetpoints.heating ?? pendingSetpoints.cooling)
                  : (pendingSetpoints.cooling ?? pendingSetpoints.heating);
                if (targetVal !== undefined) {
                  console.log(`[Matter Node: ${dev.friendlyName}] Syncing target temp to HA:`, targetVal);
                  await this.haClient.callService('climate', 'set_temperature', dev.entityId, { temperature: targetVal });
                }
              }
            } finally {
              delete pendingSetpoints.cooling;
              delete pendingSetpoints.heating;
            }
          }, 120);
        };

        const tEvents = endpoint.events.thermostat;

        // Thermostat HVAC Mode changes
        const systemModeEvent = tEvents?.systemMode$Changed || tEvents?.events?.systemMode$Changed;
        if (systemModeEvent) {
          systemModeEvent.on(async (newMode, _oldMode, context) => {
            if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
            const targetHaMode = matterSystemModeToHa(newMode, dev.supportedModes);
            console.log(`[Matter Node: ${dev.friendlyName}] Thermostat systemMode changed: ${newMode} -> HA mode: ${targetHaMode}`);
            dev.hvacMode = targetHaMode;
            dev.isOn = targetHaMode !== 'off';
            if (info) {
              info.hvacMode = targetHaMode;
              info.isOn = dev.isOn;
            }
            await this.haClient.callService('climate', 'set_hvac_mode', dev.entityId, { hvac_mode: targetHaMode });
          });
        }

        // Dedicated On/Off Power Button for Air Conditioners in Google Home
        if (includeOnOff) {
          const onOffEvent = endpoint.events.onOff?.onOff$Changed || endpoint.events.onOff?.events?.onOff$Changed || endpoint.events.onOff?.events?.onOff$Changing;
          if (onOffEvent) {
            onOffEvent.on(async (newValue, _oldValue, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
              console.log(`[Matter Node: ${dev.friendlyName}] Climate power toggle command: ${newValue ? 'ON' : 'OFF'}`);
              dev.isOn = newValue;
              if (info) info.isOn = newValue;

              if (newValue) {
                try {
                  await this.haClient.callService('climate', 'turn_on', dev.entityId);
                } catch (err) {
                  const activeMode = dev.supportedModes.find((m) => m !== 'off') || (dev.hasHeat ? 'heat' : 'cool');
                  console.log(`[Matter Node: ${dev.friendlyName}] turn_on fallback to set_hvac_mode: ${activeMode}`);
                  await this.haClient.callService('climate', 'set_hvac_mode', dev.entityId, { hvac_mode: activeMode });
                }
              } else {
                try {
                  await this.haClient.callService('climate', 'turn_off', dev.entityId);
                } catch (err) {
                  console.log(`[Matter Node: ${dev.friendlyName}] turn_off fallback to set_hvac_mode: off`);
                  await this.haClient.callService('climate', 'set_hvac_mode', dev.entityId, { hvac_mode: 'off' });
                }
              }
            });
          }
        }

        // Fan Speed & Fan Mode for Climate Units with Fan Support
        if (includeFanControl && endpoint.events?.fanControl) {
          const applyFanCommand = async (targetHaMode, pct, spd) => {
            if (haUpdateDepth > 0) return;
            console.log(`[Matter Node: ${dev.friendlyName}] Fan command -> mode="${targetHaMode}", pct=${pct}%, spd=${spd}`);
            dev.fanMode = targetHaMode;
            if (info) info.fanMode = targetHaMode;

            // 1. Companion fan entity (if physical device exposes a linked fan in HA)
            if (dev.companionFanEntity) {
              try {
                if (pct !== null && pct !== undefined) {
                  await this.haClient.callService('fan', 'set_percentage', dev.companionFanEntity, { percentage: pct });
                } else {
                  await this.haClient.callService('fan', 'set_preset_mode', dev.companionFanEntity, { preset_mode: targetHaMode });
                }
                return;
              } catch (err) {
                console.warn(`[Matter Node: ${dev.friendlyName}] Companion fan service call failed:`, err.message);
              }
            }

            // 2. Companion select entity for fan speed
            if (dev.companionSelectFan) {
              try {
                await this.haClient.callService('select', 'select_option', dev.companionSelectFan, { option: targetHaMode });
                return;
              } catch (err) {
                console.warn(`[Matter Node: ${dev.friendlyName}] Companion select service call failed:`, err.message);
              }
            }

            // 3. Native climate.set_fan_mode (if supported by the climate integration)
            if (dev.hasNativeFanMode) {
              try {
                await this.haClient.callService('climate', 'set_fan_mode', dev.entityId, { fan_mode: targetHaMode });
                return;
              } catch (err) {
                console.warn(`[Matter Node: ${dev.friendlyName}] climate.set_fan_mode failed:`, err.message);
              }
            }

            // 4. Climate preset_mode fallback (e.g. low/medium/high/boost/turbo)
            if (Array.isArray(dev.presetModes) && dev.presetModes.length > 0) {
              const match = dev.presetModes.find((p) => p.toLowerCase() === targetHaMode?.toLowerCase()) ||
                (targetHaMode === 'low' && dev.presetModes.find((p) => /low|quiet|silent|eco/i.test(p))) ||
                (targetHaMode === 'high' && dev.presetModes.find((p) => /high|boost|turbo|max/i.test(p)));
              if (match) {
                try {
                  await this.haClient.callService('climate', 'set_preset_mode', dev.entityId, { preset_mode: match });
                  return;
                } catch (err) {
                  console.warn(`[Matter Node: ${dev.friendlyName}] climate.set_preset_mode failed:`, err.message);
                }
              }
            }

            // 5. Try climate.set_fan_mode safely
            try {
              await this.haClient.callService('climate', 'set_fan_mode', dev.entityId, { fan_mode: targetHaMode });
            } catch (err) {
              console.warn(`[Matter Node: ${dev.friendlyName}] AC entity does not support climate.set_fan_mode and no companion fan entity was found: ${err.message}`);
            }
          };

          const fanModeEvent = endpoint.events.fanControl.fanMode$Changed || endpoint.events.fanControl.events?.fanMode$Changed || endpoint.events.fanControl.events?.fanMode$Changing;
          if (fanModeEvent) {
            fanModeEvent.on(async (newMode, _oldMode, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
              const targetHaMode = matterFanModeToHa(newMode, dev.fanModes);
              if (!targetHaMode) return;
              await applyFanCommand(targetHaMode, null, null);
            });
          }

          const handleSpeedPercentChange = (pct, _oldPct, context) => {
            if (haUpdateDepth > 0 || isLocalMatterContext(context) || pct === null || pct === undefined) return;
            if (fanDebounceTimer) clearTimeout(fanDebounceTimer);
            fanDebounceTimer = setTimeout(async () => {
              fanDebounceTimer = null;
              const targetHaMode = percentToHaFanMode(pct, dev.fanModes);
              if (!targetHaMode) return;
              await applyFanCommand(targetHaMode, pct, null);
            }, 100);
          };

          const pctEvent = endpoint.events.fanControl.percentSetting$Changed || endpoint.events.fanControl.events?.percentSetting$Changing || endpoint.events.fanControl.events?.percentSetting$Changed;
          if (pctEvent) {
            pctEvent.on(handleSpeedPercentChange);
          }

          const spdEvent = endpoint.events.fanControl.speedSetting$Changed || endpoint.events.fanControl.events?.speedSetting$Changing || endpoint.events.fanControl.events?.speedSetting$Changed;
          if (spdEvent) {
            spdEvent.on((spd, _oldSpd, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context) || spd === null || spd === undefined) return;
              if (fanDebounceTimer) clearTimeout(fanDebounceTimer);
              fanDebounceTimer = setTimeout(async () => {
                fanDebounceTimer = null;
                const targetHaMode = speedToHaFanMode(spd, dev.fanModes);
                if (!targetHaMode) return;
                await applyFanCommand(targetHaMode, null, spd);
              }, 100);
            });
          }
        }

        // Cooling & Heating Setpoint changes (post-commit; triggered by both attribute writes and SetpointRaiseLower)
        const coolSetpointEvent = tEvents?.occupiedCoolingSetpoint$Changed || tEvents?.events?.occupiedCoolingSetpoint$Changed;
        if (coolSetpointEvent) {
          coolSetpointEvent.on((newCool, _oldCool, context) => {
            if (haUpdateDepth > 0 || isLocalMatterContext(context) || newCool === null || newCool === undefined) return;
            const haTemp = snapTemperatureToStep(convertMatterToTemperature(newCool, dev.tempUnit), dev.targetTempStep);
            console.log(`[Matter Node: ${dev.friendlyName}] Cooling setpoint command: ${newCool} (HA: ${haTemp}${dev.tempUnit})`);
            pendingSetpoints.cooling = haTemp;
            dev.targetTemp = haTemp;
            if (info) info.targetTemp = haTemp;
            sendSetpointsToHA();
          });
        }

        const heatSetpointEvent = tEvents?.occupiedHeatingSetpoint$Changed || tEvents?.events?.occupiedHeatingSetpoint$Changed;
        if (heatSetpointEvent) {
          heatSetpointEvent.on((newHeat, _oldHeat, context) => {
            if (haUpdateDepth > 0 || isLocalMatterContext(context) || newHeat === null || newHeat === undefined) return;
            const haTemp = snapTemperatureToStep(convertMatterToTemperature(newHeat, dev.tempUnit), dev.targetTempStep);
            console.log(`[Matter Node: ${dev.friendlyName}] Heating setpoint command: ${newHeat} (HA: ${haTemp}${dev.tempUnit})`);
            pendingSetpoints.heating = haTemp;
            dev.targetTemp = haTemp;
            if (info) info.targetTemp = haTemp;
            sendSetpointsToHA();
          });
        }

        updateFromHA = async (newDev) => {
          haUpdateDepth++;
          try {
            const liveBounds = computeThermostatSetpointBounds(newDev);
            const tUpdates = {};

            if (newDev.currentTemp !== undefined) {
              const mLocal = convertTemperatureToMatter(newDev.currentTemp, newDev.tempUnit);
              if (endpoint.state.thermostat.localTemperature !== mLocal) {
                tUpdates.localTemperature = mLocal;
              }
              if (info) info.currentTemp = newDev.currentTemp;
            }

            if (isStateAvailable(newDev.hvacMode)) {
              const targetMMode = haModeToMatterSystemMode(newDev.hvacMode);
              if (endpoint.state.thermostat.systemMode !== targetMMode) {
                tUpdates.systemMode = targetMMode;
              }
              if (info) {
                info.hvacMode = newDev.hvacMode;
                info.isOn = newDev.hvacMode !== 'off';
                info.hvacAction = newDev.hvacAction;
                info.presetMode = newDev.presetMode ?? null;
              }
            }

            const nextRunningState = haHvacActionToRunningState(newDev.hvacAction);
            const curRunningState = endpoint.state.thermostat.thermostatRunningState || {};
            if (
              Boolean(curRunningState.heat) !== nextRunningState.heat ||
              Boolean(curRunningState.cool) !== nextRunningState.cool ||
              Boolean(curRunningState.fan) !== nextRunningState.fan
            ) {
              tUpdates.thermostatRunningState = nextRunningState;
            }

            if (dev.hasAuto && endpoint.state.thermostat.thermostatRunningMode !== undefined) {
              const nextRunningMode = haHvacActionToRunningMode(newDev.hvacAction, newDev.hvacMode, dev);
              if (endpoint.state.thermostat.thermostatRunningMode !== nextRunningMode) {
                tUpdates.thermostatRunningMode = nextRunningMode;
              }
            }

            if (newDev.targetTemp !== null && newDev.targetTemp !== undefined) {
              const mVal = convertTemperatureToMatter(newDev.targetTemp, newDev.tempUnit);
              if (mVal !== null) {
                const applyHeat = dev.hasHeat && (!dev.hasCool || newDev.hvacMode === 'heat' || newDev.hvacMode === 'emergency_heat');
                if (applyHeat) {
                  const minH = endpoint.state.thermostat.minHeatSetpointLimit ?? liveBounds.heatMin;
                  const maxH = endpoint.state.thermostat.maxHeatSetpointLimit ?? liveBounds.heatMax;
                  const clamped = Math.max(minH, Math.min(maxH, mVal));
                  if (endpoint.state.thermostat.occupiedHeatingSetpoint !== clamped) {
                    tUpdates.occupiedHeatingSetpoint = clamped;
                  }
                  if (info) info.targetTemp = newDev.targetTemp;
                } else if (dev.hasCool) {
                  const minC = endpoint.state.thermostat.minCoolSetpointLimit ?? liveBounds.coolMin;
                  const maxC = endpoint.state.thermostat.maxCoolSetpointLimit ?? liveBounds.coolMax;
                  const clamped = Math.max(minC, Math.min(maxC, mVal));
                  if (endpoint.state.thermostat.occupiedCoolingSetpoint !== clamped) {
                    tUpdates.occupiedCoolingSetpoint = clamped;
                  }
                  if (info) info.targetTemp = newDev.targetTemp;
                }
              }
            } else if (newDev.targetTempLow !== null && newDev.targetTempHigh !== null && dev.hasAuto) {
              const rawLow = convertTemperatureToMatter(newDev.targetTempLow, newDev.tempUnit);
              const rawHigh = convertTemperatureToMatter(newDev.targetTempHigh, newDev.tempUnit);
              if (rawLow !== null && rawHigh !== null) {
                const minH = endpoint.state.thermostat.minHeatSetpointLimit ?? liveBounds.heatMin;
                const maxH = endpoint.state.thermostat.maxHeatSetpointLimit ?? liveBounds.heatMax;
                const minC = endpoint.state.thermostat.minCoolSetpointLimit ?? liveBounds.coolMin;
                const maxC = endpoint.state.thermostat.maxCoolSetpointLimit ?? liveBounds.coolMax;
                const mLow = Math.max(minH, Math.min(maxH, rawLow));
                let mHigh = Math.max(minC, Math.min(maxC, rawHigh));
                if (mHigh < mLow + liveBounds.deadband) mHigh = Math.min(maxC, mLow + liveBounds.deadband);

                if (endpoint.state.thermostat.occupiedHeatingSetpoint !== mLow) tUpdates.occupiedHeatingSetpoint = mLow;
                if (endpoint.state.thermostat.occupiedCoolingSetpoint !== mHigh) tUpdates.occupiedCoolingSetpoint = mHigh;
                if (info) {
                  info.targetTempLow = newDev.targetTempLow;
                  info.targetTempHigh = newDev.targetTempHigh;
                }
              }
            }

            if (Object.keys(tUpdates).length > 0) {
              await endpoint.set({ thermostat: tUpdates });
            }

            if (includeOnOff && endpoint.state.onOff && endpoint.state.onOff.onOff !== newDev.isOn) {
              await endpoint.set({ onOff: { onOff: newDev.isOn } });
              if (info) info.isOn = newDev.isOn;
            }

            if (includeFanControl && isStateAvailable(newDev.fanMode) && endpoint.state?.fanControl) {
              const targetFM = haFanModeToMatter(newDev.fanMode);
              const targetPct = haFanModeToPercent(newDev.fanMode, dev.fanModes);
              const targetSpd = haFanModeToSpeed(newDev.fanMode, dev.fanModes);

              const fcUpdates = {};
              const currentM = endpoint.state.fanControl.fanMode;
              if (currentM !== targetFM) fcUpdates.fanMode = targetFM;
              if (endpoint.state.fanControl.percentSetting !== targetPct) {
                fcUpdates.percentSetting = targetPct;
                fcUpdates.percentCurrent = targetPct;
              }
              if (endpoint.state.fanControl.speedSetting !== targetSpd) {
                fcUpdates.speedSetting = targetSpd;
                fcUpdates.speedCurrent = targetSpd;
              }

              if (Object.keys(fcUpdates).length > 0) {
                await endpoint.set({ fanControl: fcUpdates });
                if (info) info.fanMode = newDev.fanMode;
              }
            }
          } finally {
            haUpdateDepth = Math.max(0, haUpdateDepth - 1);
          }
        };
      } else if (dev.deviceKind === 'purifier') {
        const behaviors = [
          OnOffServer,
          FanControlServer.with(FanControl.Feature.MultiSpeed, FanControl.Feature.Auto),
          AirQualityServer.with(
            AirQuality.Feature.Fair,
            AirQuality.Feature.Moderate,
            AirQuality.Feature.VeryPoor,
            AirQuality.Feature.ExtremelyPoor
          ),
          Pm25ConcentrationMeasurementServer.with(Pm25ConcentrationMeasurement.Feature.NumericMeasurement),
          HepaFilterMonitoringServer.with(HepaFilterMonitoring.Feature.Condition, HepaFilterMonitoring.Feature.Warning),
        ];

        if (dev.pm10Entity || dev.pm10 !== null) {
          behaviors.push(
            Pm10ConcentrationMeasurementServer.with(Pm10ConcentrationMeasurement.Feature.NumericMeasurement)
          );
        }
        if (dev.carbonEntity || dev.carbonFilter !== null) {
          behaviors.push(
            ActivatedCarbonFilterMonitoringServer.with(
              ActivatedCarbonFilterMonitoring.Feature.Condition,
              ActivatedCarbonFilterMonitoring.Feature.Warning
            )
          );
        }
        if (dev.tempEntity) {
          behaviors.push(TemperatureMeasurementServer);
        }
        if (dev.humidEntity) {
          behaviors.push(RelativeHumidityMeasurementServer);
        }

        const PurifierClass = AirPurifierDevice.with(...behaviors);

        const currentPct = dev.percentage ?? (dev.isOn ? 100 : 0);
        const currentSpd = currentPct === 0 ? 0 : Math.max(1, Math.min(10, Math.round(currentPct / 10)));
        const currentFM = resolvePurifierMatterFanMode(dev.isOn, dev.fanMode, currentPct);

        const epConfig = {
          id: 'purifier',
          onOff: { onOff: !!dev.isOn },
          fanControl: {
            fanMode: currentFM,
            fanModeSequence: FanControl.FanModeSequence.OffLowMedHighAuto,
            percentSetting: currentPct,
            percentCurrent: currentPct,
            speedMax: 10,
            speedSetting: currentSpd,
            speedCurrent: currentSpd,
          },
          airQuality: {
            airQuality: mapPm25ToMatterAirQuality(dev.pm25, dev.airQuality),
          },
          pm25ConcentrationMeasurement: {
            measuredValue: dev.pm25 !== null ? Math.max(0, Math.min(1000, dev.pm25)) : 0,
            minMeasuredValue: 0,
            maxMeasuredValue: 1000,
            measurementMedium: 0, // Air
            measurementUnit: 4, // µg/m³
          },
        };

        const hVal = dev.hepaFilter !== null ? Math.max(0, Math.min(100, Math.round(dev.hepaFilter))) : 100;
        epConfig.hepaFilterMonitoring = {
          condition: hVal,
          degradationDirection: 1, // Down
          changeIndication: hVal <= 10 ? 2 : (hVal <= 20 ? 1 : 0),
          inPlaceIndicator: true,
        };

        if (dev.pm10Entity || dev.pm10 !== null) {
          epConfig.pm10ConcentrationMeasurement = {
            measuredValue: dev.pm10 !== null ? Math.max(0, Math.min(1000, dev.pm10)) : 0,
            minMeasuredValue: 0,
            maxMeasuredValue: 1000,
            measurementMedium: 0, // Air
            measurementUnit: 4, // µg/m³
          };
        }

        if (dev.carbonEntity || dev.carbonFilter !== null) {
          const cVal = dev.carbonFilter !== null ? Math.max(0, Math.min(100, Math.round(dev.carbonFilter))) : 100;
          epConfig.activatedCarbonFilterMonitoring = {
            condition: cVal,
            degradationDirection: 1, // Down
            changeIndication: cVal <= 10 ? 2 : (cVal <= 20 ? 1 : 0),
            inPlaceIndicator: true,
          };
        }

        if (dev.tempEntity) {
          epConfig.temperatureMeasurement = {
            measuredValue: convertTemperatureToMatter(dev.temperature, dev.tempUnit) ?? 2100,
            minMeasuredValue: -4000,
            maxMeasuredValue: 10000,
          };
        }

        if (dev.humidEntity) {
          epConfig.relativeHumidityMeasurement = {
            measuredValue: convertHumidityToMatter(dev.humidity) ?? 5000,
            minMeasuredValue: 0,
            maxMeasuredValue: 10000,
          };
        }

        const endpoint = await node.add(PurifierClass, epConfig);
        endpoints.purifier = endpoint;

        let haUpdateDepth = 0;
        let fanDebounceTimer = null;
        cleanup = () => {
          if (fanDebounceTimer) {
            clearTimeout(fanDebounceTimer);
            fanDebounceTimer = null;
          }
        };

        const sendPurifierPower = async (turnOn, _oldVal, context) => {
          if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
          console.log(`[Matter Node: ${dev.friendlyName}] Purifier power command: ${turnOn ? 'ON' : 'OFF'}`);
          dev.isOn = turnOn;
          if (info) info.isOn = turnOn;
          await this.setFanOrPurifierPower(dev, turnOn);
        };

        const onOffEvent = endpoint.events.onOff?.events?.onOff$Changed || endpoint.events.onOff?.events?.onOff$Changing;
        if (onOffEvent) {
          onOffEvent.on(sendPurifierPower);
        }

        const applyFanSpeed = async (pct) => {
          if (haUpdateDepth > 0 || pct === null || pct === undefined) return;
          console.log(`[Matter Node: ${dev.friendlyName}] Purifier set speed: ${pct}%`);
          dev.percentage = pct;
          if (info) info.percentage = pct;
          if (pct > 0 && !dev.isOn) {
            dev.isOn = true;
            if (info) info.isOn = true;
          }
          if (pct >= 45 && pct <= 55 && dev.autoEntity) {
            await this.haClient.setEntityState(dev.autoEntity, true);
            return;
          }
          if (dev.fanEntity) {
            await this.haClient.callService('fan', 'set_percentage', dev.fanEntity, { percentage: pct });
          }
        };

        if (endpoint.events?.fanControl) {
          const pctEvent = endpoint.events.fanControl.events?.percentSetting$Changing || endpoint.events.fanControl.events?.percentSetting$Changed;
          if (pctEvent) {
            pctEvent.on((pct, _oldPct, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
              if (fanDebounceTimer) clearTimeout(fanDebounceTimer);
              fanDebounceTimer = setTimeout(() => {
                fanDebounceTimer = null;
                applyFanSpeed(pct);
              }, 120);
            });
          }

          const spdEvent = endpoint.events.fanControl.events?.speedSetting$Changing || endpoint.events.fanControl.events?.speedSetting$Changed;
          if (spdEvent) {
            spdEvent.on((spd, _oldSpd, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context) || spd === null || spd === undefined) return;
              const pct = Math.max(0, Math.min(100, Math.round((spd / 10) * 100)));
              if (fanDebounceTimer) clearTimeout(fanDebounceTimer);
              fanDebounceTimer = setTimeout(() => {
                fanDebounceTimer = null;
                applyFanSpeed(pct);
              }, 120);
            });
          }

          const modeEvent = endpoint.events.fanControl.events?.fanMode$Changed || endpoint.events.fanControl.events?.fanMode$Changing;
          if (modeEvent) {
            modeEvent.on(async (mode, _oldMode, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
              if (mode === FanControl.FanMode.Auto) {
                console.log(`[Matter Node: ${dev.friendlyName}] Purifier fanMode: AUTO`);
                if (dev.autoEntity) {
                  dev.fanMode = 'auto';
                  dev.lastActiveFanMode = 'auto';
                  if (info) info.fanMode = 'auto';
                  await this.haClient.setEntityState(dev.autoEntity, true);
                } else if (dev.fanEntity) {
                  const autoPreset = resolveFanPresetMode(dev.presetModes, 'auto') || 'auto';
                  dev.fanMode = autoPreset;
                  dev.lastActiveFanMode = autoPreset;
                  if (info) info.fanMode = autoPreset;
                  const ok = await this.haClient.callService('fan', 'set_preset_mode', dev.fanEntity, { preset_mode: autoPreset });
                  if (!ok) {
                    await applyFanSpeed(50);
                  }
                }
              } else if (mode === FanControl.FanMode.Off) {
                await sendPurifierPower(false);
              } else if (mode === FanControl.FanMode.On) {
                await sendPurifierPower(true);
              }
            });
          }
        }

        updateFromHA = async (newDev) => {
          haUpdateDepth++;
          try {
            if (endpoint.state.onOff.onOff !== newDev.isOn) {
              await endpoint.set({ onOff: { onOff: newDev.isOn } });
              if (info) info.isOn = newDev.isOn;
            }

            if (endpoint.state?.fanControl) {
              const fcUpdates = {};
              if (newDev.percentage !== null && newDev.percentage !== undefined) {
                const spd = newDev.percentage === 0 ? 0 : Math.max(1, Math.min(10, Math.round(newDev.percentage / 10)));
                if (endpoint.state.fanControl.percentSetting !== newDev.percentage) {
                  fcUpdates.percentSetting = newDev.percentage;
                  fcUpdates.percentCurrent = newDev.percentage;
                }
                if (endpoint.state.fanControl.speedSetting !== spd) {
                  fcUpdates.speedSetting = spd;
                  fcUpdates.speedCurrent = spd;
                }
              }

              const targetFM = resolvePurifierMatterFanMode(newDev.isOn, newDev.fanMode, newDev.percentage);
              if (endpoint.state.fanControl.fanMode !== targetFM) {
                fcUpdates.fanMode = targetFM;
              }

              if (Object.keys(fcUpdates).length > 0) {
                await endpoint.set({ fanControl: fcUpdates });
                if (info) {
                  if (newDev.percentage !== null && newDev.percentage !== undefined) {
                    info.percentage = newDev.percentage;
                  }
                  info.fanMode = newDev.fanMode;
                }
              }
            }

            if (endpoint.behaviors.supported.hepaFilterMonitoring && newDev.hepaFilter !== null) {
              const hVal = Math.max(0, Math.min(100, Math.round(newDev.hepaFilter)));
              const chg = hVal <= 10 ? 2 : (hVal <= 20 ? 1 : 0);
              await endpoint.set({
                hepaFilterMonitoring: {
                  condition: hVal,
                  changeIndication: chg,
                },
              });
              if (info) info.hepaFilter = newDev.hepaFilter;
            }

            if (endpoint.behaviors.supported.activatedCarbonFilterMonitoring && newDev.carbonFilter !== null) {
              const cVal = Math.max(0, Math.min(100, Math.round(newDev.carbonFilter)));
              const chg = cVal <= 10 ? 2 : (cVal <= 20 ? 1 : 0);
              await endpoint.set({
                activatedCarbonFilterMonitoring: {
                  condition: cVal,
                  changeIndication: chg,
                },
              });
              if (info) info.carbonFilter = newDev.carbonFilter;
            }

            if (endpoint.behaviors.supported.pm25ConcentrationMeasurement && newDev.pm25 !== null) {
              const pVal = Math.max(0, Math.min(1000, newDev.pm25));
              await endpoint.set({
                pm25ConcentrationMeasurement: { measuredValue: pVal },
              });
              if (info) info.pm25 = newDev.pm25;
            }

            if (endpoint.behaviors.supported.pm10ConcentrationMeasurement && newDev.pm10 !== null) {
              const pVal = Math.max(0, Math.min(1000, newDev.pm10));
              await endpoint.set({
                pm10ConcentrationMeasurement: { measuredValue: pVal },
              });
              if (info) info.pm10 = newDev.pm10;
            }

            if (endpoint.behaviors.supported.airQuality) {
              const aq = mapPm25ToMatterAirQuality(newDev.pm25, newDev.airQuality);
              await endpoint.set({ airQuality: { airQuality: aq } });
              if (info) info.airQuality = newDev.airQuality;
            }

            if (endpoint.behaviors.supported.temperatureMeasurement && newDev.temperature !== null) {
              const mTemp = convertTemperatureToMatter(newDev.temperature, newDev.tempUnit);
              if (mTemp !== null) {
                await endpoint.set({ temperatureMeasurement: { measuredValue: mTemp } });
                if (info) info.temperature = newDev.temperature;
              }
            }

            if (endpoint.behaviors.supported.relativeHumidityMeasurement && newDev.humidity !== null) {
              const mHumid = convertHumidityToMatter(newDev.humidity);
              if (mHumid !== null) {
                await endpoint.set({ relativeHumidityMeasurement: { measuredValue: mHumid } });
                if (info) info.humidity = newDev.humidity;
              }
            }
          } finally {
            haUpdateDepth = Math.max(0, haUpdateDepth - 1);
          }
        };
      } else if (dev.deviceKind === 'fan') {
        const FanClass = FanDevice.with(
          OnOffServer,
          FanControlServer.with(FanControl.Feature.MultiSpeed, FanControl.Feature.Auto)
        );

        const currentPct = dev.percentage ?? (dev.isOn ? 100 : 0);
        const currentSpd = currentPct === 0 ? 0 : Math.max(1, Math.min(10, Math.round(currentPct / 10)));
        const currentFM = resolvePurifierMatterFanMode(dev.isOn, dev.fanMode, currentPct);

        const endpoint = await node.add(FanClass, {
          id: 'fan',
          onOff: { onOff: !!dev.isOn },
          fanControl: {
            fanMode: currentFM,
            fanModeSequence: FanControl.FanModeSequence.OffLowMedHighAuto,
            percentSetting: currentPct,
            percentCurrent: currentPct,
            speedMax: 10,
            speedSetting: currentSpd,
            speedCurrent: currentSpd,
          },
        });
        endpoints.fan = endpoint;

        let haUpdateDepth = 0;
        let fanDebounceTimer = null;
        cleanup = () => {
          if (fanDebounceTimer) {
            clearTimeout(fanDebounceTimer);
            fanDebounceTimer = null;
          }
        };

        const onOffEvent = endpoint.events.onOff?.events?.onOff$Changed || endpoint.events.onOff?.events?.onOff$Changing;
        if (onOffEvent) {
          onOffEvent.on(async (newValue, _oldValue, context) => {
            if (haUpdateDepth > 0 || isLocalMatterContext(context)) return;
            console.log(`[Matter Node: ${dev.friendlyName}] Fan onOff command: ${newValue ? 'ON' : 'OFF'}`);
            dev.isOn = newValue;
            if (info) info.isOn = newValue;
            await this.setFanOrPurifierPower(dev, newValue);
          });
        }

        const handleFanSpeedChange = (pct, _oldPct, context) => {
          if (haUpdateDepth > 0 || isLocalMatterContext(context) || pct === null || pct === undefined) return;
          if (fanDebounceTimer) clearTimeout(fanDebounceTimer);
          fanDebounceTimer = setTimeout(async () => {
            fanDebounceTimer = null;
            console.log(`[Matter Node: ${dev.friendlyName}] Fan speed command: ${pct}%`);
            dev.percentage = pct;
            if (info) info.percentage = pct;
            await this.haClient.callService('fan', 'set_percentage', dev.entityId, { percentage: pct });
          }, 100);
        };

        if (endpoint.events?.fanControl) {
          const pctEvent = endpoint.events.fanControl.events?.percentSetting$Changing || endpoint.events.fanControl.events?.percentSetting$Changed;
          if (pctEvent) {
            pctEvent.on(handleFanSpeedChange);
          }
          const spdEvent = endpoint.events.fanControl.events?.speedSetting$Changing || endpoint.events.fanControl.events?.speedSetting$Changed;
          if (spdEvent) {
            spdEvent.on((spd, _oldSpd, context) => {
              if (haUpdateDepth > 0 || isLocalMatterContext(context) || spd === null || spd === undefined) return;
              const pct = Math.max(0, Math.min(100, Math.round((spd / 10) * 100)));
              handleFanSpeedChange(pct, null, context);
            });
          }
        }

        updateFromHA = async (newDev) => {
          haUpdateDepth++;
          try {
            if (endpoint.state.onOff.onOff !== newDev.isOn) {
              await endpoint.set({ onOff: { onOff: newDev.isOn } });
              if (info) info.isOn = newDev.isOn;
            }
            if (newDev.percentage !== null && newDev.percentage !== undefined && endpoint.state?.fanControl) {
              const spd = Math.max(1, Math.min(10, Math.round(newDev.percentage / 10)));
              const fcUpdates = {};
              if (endpoint.state.fanControl.percentSetting !== newDev.percentage) {
                fcUpdates.percentSetting = newDev.percentage;
                fcUpdates.percentCurrent = newDev.percentage;
              }
              if (endpoint.state.fanControl.speedSetting !== spd) {
                fcUpdates.speedSetting = spd;
                fcUpdates.speedCurrent = spd;
              }
              if (Object.keys(fcUpdates).length > 0) {
                await endpoint.set({ fanControl: fcUpdates });
                if (info) info.percentage = newDev.percentage;
              }
            }
          } finally {
            haUpdateDepth = Math.max(0, haUpdateDepth - 1);
          }
        };
      } else if (dev.deviceKind === 'closure') {
        let movingTimer = null;
        const clearMovingTimer = () => {
          if (movingTimer) {
            clearTimeout(movingTimer);
            movingTimer = null;
          }
        };
        cleanup = () => clearMovingTimer();

        const haClient = this.haClient;
        const closureTag = getClosureTagForType(dev.closureType);

        const scheduleMovingFallback = () => {
          clearMovingTimer();
          movingTimer = setTimeout(async () => {
            movingTimer = null;
            try {
              const cur = endpoints.closure?.state?.closureControl;
              if (cur && cur.mainState === ClosureControl.MainState.Moving) {
                const curPos = cur.overallCurrentState?.position ?? null;
                let alignedTarget = null;
                if (curPos === ClosureControl.CurrentPosition.FullyOpened) {
                  alignedTarget = ClosureControl.TargetPosition.MoveToFullyOpen;
                } else if (curPos === ClosureControl.CurrentPosition.FullyClosed) {
                  alignedTarget = ClosureControl.TargetPosition.MoveToFullyClosed;
                }
                await endpoints.closure.set({
                  closureControl: {
                    mainState: ClosureControl.MainState.Stopped,
                    countdownTime: 0,
                    overallTargetState: alignedTarget !== null ? { position: alignedTarget } : null,
                  },
                });
                if (endpoints.panel) {
                  const panelCurPos = endpoints.panel.state.closureDimension?.currentState?.position ?? null;
                  await endpoints.panel.set({
                    closureDimension: {
                      targetState: panelCurPos !== null ? { position: panelCurPos } : null,
                    },
                  });
                }
              }
            } catch (err) {
              console.warn(`[Matter Node: ${dev.friendlyName}] Closure moving fallback error:`, err.message);
            }
          }, 30000);
        };

        const sendHaMoveCommand = async (wantOpen) => {
          if (dev.domain === 'lock') {
            await haClient.callService('lock', wantOpen ? 'unlock' : 'lock', dev.entityId);
          } else if (dev.domain === 'cover') {
            await haClient.callService('cover', wantOpen ? 'open_cover' : 'close_cover', dev.entityId);
          }
        };

        class CustomClosureControlServer extends ClosureControlServer.with(ClosureControl.Feature.Positioning) {
          async moveTo(request) {
            const pos = request?.position ?? this.state.overallTargetState?.position ?? null;
            if (pos === null || pos === undefined) {
              return;
            }
            if (
              pos === ClosureControl.TargetPosition.MoveToPedestrianPosition ||
              pos === ClosureControl.TargetPosition.MoveToVentilationPosition
            ) {
              throw new StatusResponseError('Unsupported target position', StatusCode.ConstraintError);
            }

            const wantOpen =
              pos === ClosureControl.TargetPosition.MoveToFullyOpen ||
              pos === ClosureControl.TargetPosition.MoveToSignaturePosition;
            const targetPos = wantOpen
              ? ClosureControl.TargetPosition.MoveToFullyOpen
              : ClosureControl.TargetPosition.MoveToFullyClosed;

            this.state.overallTargetState = { position: targetPos };

            if (endpoints.panel) {
              await endpoints.panel.set({
                closureDimension: {
                  targetState: { position: wantOpen ? 0 : 10000 },
                },
              });
            }

            const currentPos = this.state.overallCurrentState?.position;
            const alreadyAtTarget =
              (wantOpen && currentPos === ClosureControl.CurrentPosition.FullyOpened) ||
              (!wantOpen && currentPos === ClosureControl.CurrentPosition.FullyClosed);

            if (!alreadyAtTarget) {
              this.state.mainState = ClosureControl.MainState.Moving;
              this.state.countdownTime = null;
              scheduleMovingFallback();
            }

            console.log(`[Matter Node: ${dev.friendlyName}] Closure moveTo command: ${wantOpen ? 'OPEN' : 'CLOSE'} (pos=${pos})`);
            await sendHaMoveCommand(wantOpen);
          }

          async stop() {
            clearMovingTimer();
            this.state.mainState = ClosureControl.MainState.Stopped;
            this.state.countdownTime = 0;
            if (endpoints.panel) {
              const panelCurPos = endpoints.panel.state.closureDimension?.currentState?.position ?? null;
              await endpoints.panel.set({
                closureDimension: {
                  targetState: panelCurPos !== null ? { position: panelCurPos } : null,
                },
              });
            }
            console.log(`[Matter Node: ${dev.friendlyName}] Closure stop command`);
            if (dev.domain === 'cover') {
              await haClient.callService('cover', 'stop_cover', dev.entityId);
            }
          }
        }

        class CustomClosureDimensionServer extends ClosureDimensionServer.with(
          ClosureDimension.Feature.Positioning,
          ClosureDimension.Feature.Translation
        ) {
          async setTarget(request) {
            let targetDimPos;
            if (request?.position !== undefined) {
              if (typeof request.position !== 'number' || request.position < 0 || request.position > 10000) {
                throw new StatusResponseError('Position out of range', StatusCode.ConstraintError);
              }
              targetDimPos = request.position < 5000 ? 0 : 10000;
            } else {
              const fallbackPos = this.state.targetState?.position ?? null;
              if (fallbackPos === null) {
                return;
              }
              targetDimPos = fallbackPos;
            }

            const wantOpen = targetDimPos === 0;
            this.state.targetState = { position: targetDimPos };

            const targetPos = wantOpen
              ? ClosureControl.TargetPosition.MoveToFullyOpen
              : ClosureControl.TargetPosition.MoveToFullyClosed;
            const currentPos = endpoints.closure?.state?.closureControl?.overallCurrentState?.position ?? null;
            const alreadyAtTarget =
              (wantOpen && currentPos === ClosureControl.CurrentPosition.FullyOpened) ||
              (!wantOpen && currentPos === ClosureControl.CurrentPosition.FullyClosed);

            const ctrlUpdates = {
              overallTargetState: { position: targetPos },
            };
            if (!alreadyAtTarget) {
              ctrlUpdates.mainState = ClosureControl.MainState.Moving;
              ctrlUpdates.countdownTime = null;
              scheduleMovingFallback();
            }
            if (endpoints.closure) {
              await endpoints.closure.set({ closureControl: ctrlUpdates });
            }

            console.log(
              `[Matter Node: ${dev.friendlyName}] ClosureDimension setTarget command: ${wantOpen ? 'OPEN' : 'CLOSE'} (rawPos=${request?.position}, rounded=${targetDimPos})`
            );
            await sendHaMoveCommand(wantOpen);
          }

          async step(request) {
            if (
              !request ||
              (request.direction !== ClosureDimension.StepDirection.Decrease &&
                request.direction !== ClosureDimension.StepDirection.Increase) ||
              typeof request.numberOfSteps !== 'number' ||
              request.numberOfSteps < 1
            ) {
              throw new StatusResponseError('Invalid step request', StatusCode.ConstraintError);
            }
            const targetDimPos = request.direction === ClosureDimension.StepDirection.Decrease ? 0 : 10000;
            await this.setTarget({ position: targetDimPos });
          }
        }

        const initialClosure = dev.closureState || mapHaStateToClosure(dev.domain, dev.rawState);
        const endpoint = await node.add(ClosureDevice.with(CustomClosureControlServer), {
          id: 'closure',
          descriptor: {
            tagList: [closureTag],
          },
          closureControl: {
            mainState: initialClosure.mainState,
            currentErrorList: initialClosure.currentErrorList,
            countdownTime: initialClosure.countdownTime,
            overallCurrentState: {
              position: initialClosure.position,
              secureState: initialClosure.secureState,
            },
            overallTargetState:
              initialClosure.targetPosition !== null ? { position: initialClosure.targetPosition } : null,
          },
        });
        endpoints.closure = endpoint;

        const panelMeta = getClosurePanelMeta(dev.closureType);
        const initialDim = mapClosureStateToDimension(initialClosure, null);
        const panelEndpoint = await endpoint.add(ClosurePanelDevice.with(CustomClosureDimensionServer), {
          id: 'panel',
          descriptor: {
            tagList: [panelMeta.tag],
          },
          closureDimension: {
            currentState: initialDim.currentPos !== null ? { position: initialDim.currentPos } : null,
            targetState: initialDim.targetPos !== null ? { position: initialDim.targetPos } : null,
            resolution: 10000,
            stepValue: 10000,
            translationDirection: panelMeta.translationDirection,
          },
        });
        endpoints.panel = panelEndpoint;

        updateFromHA = async (newDev) => {
          const next = newDev.closureState || mapHaStateToClosure(newDev.domain, newDev.rawState);
          if (!next.isMoving) {
            clearMovingTimer();
          }

          const cur = endpoint.state.closureControl;
          const prevMainState = cur.mainState;
          const prevPos = cur.overallCurrentState?.position ?? null;
          const prevSecure = cur.overallCurrentState?.secureState ?? null;
          const prevTarget = cur.overallTargetState?.position ?? null;
          const prevErrors = Array.isArray(cur.currentErrorList) ? [...cur.currentErrorList] : [];

          const ccUpdates = {};
          if (prevMainState !== next.mainState) {
            ccUpdates.mainState = next.mainState;
          }
          if (cur.countdownTime !== next.countdownTime) {
            ccUpdates.countdownTime = next.countdownTime;
          }
          if (prevPos !== next.position || prevSecure !== next.secureState) {
            ccUpdates.overallCurrentState = {
              position: next.position,
              secureState: next.secureState,
            };
          }
          if (prevTarget !== next.targetPosition) {
            ccUpdates.overallTargetState = next.targetPosition !== null ? { position: next.targetPosition } : null;
          }
          if (
            prevErrors.length !== next.currentErrorList.length ||
            prevErrors.some((val, idx) => val !== next.currentErrorList[idx])
          ) {
            ccUpdates.currentErrorList = next.currentErrorList;
          }

          if (Object.keys(ccUpdates).length > 0) {
            await endpoint.set({ closureControl: ccUpdates });
          }

          if (endpoints.panel) {
            const curDim = endpoints.panel.state.closureDimension;
            const prevDimCurrent = curDim.currentState?.position ?? null;
            const prevDimTarget = curDim.targetState?.position ?? null;
            const nextDim = mapClosureStateToDimension(next, prevDimCurrent);
            const dimUpdates = {};
            if (prevDimCurrent !== nextDim.currentPos) {
              dimUpdates.currentState = nextDim.currentPos !== null ? { position: nextDim.currentPos } : null;
            }
            if (prevDimTarget !== nextDim.targetPos) {
              dimUpdates.targetState = nextDim.targetPos !== null ? { position: nextDim.targetPos } : null;
            }
            if (Object.keys(dimUpdates).length > 0) {
              await endpoints.panel.set({ closureDimension: dimUpdates });
            }
          }

          if (info) {
            info.isOpen = next.isOpen;
            info.isMoving = next.isMoving;
            info.isOn = next.isOpen;
            info.closureState = next;
            info.rawState = newDev.rawState;
          }

          try {
            const shouldEmitSecure = next.secureState !== null && prevSecure !== next.secureState;
            const shouldEmitMoved =
              prevMainState === ClosureControl.MainState.Moving &&
              next.mainState === ClosureControl.MainState.Stopped;
            if (shouldEmitSecure || shouldEmitMoved) {
              await endpoint.act((agent) => {
                if (shouldEmitSecure) {
                  agent.closureControl.events.secureStateChanged.emit({ secureValue: next.secureState }, agent.context);
                }
                if (shouldEmitMoved) {
                  agent.closureControl.events.movementCompleted.emit(undefined, agent.context);
                }
              });
            }
          } catch (_) {}
        };
      } else if (dev.deviceKind === 'vacuum') {
        const haClient = this.haClient;
        const cleanModes = Array.isArray(dev.cleanModes) && dev.cleanModes.length > 0
          ? dev.cleanModes
          : buildVacuumCleanModes(dev.favorites, []);
        let selectedCleanModeId = cleanModes.some((m) => m.mode === dev.selectedCleanMode)
          ? dev.selectedCleanMode
          : cleanModes[0].mode;

        const runSupportedModes = [
          { label: 'Idle', mode: 0, modeTags: [{ value: RvcRunMode.ModeTag.Idle }] },
          { label: 'Cleaning', mode: 1, modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }] },
        ];

        const cleanSupportedModes = cleanModes.map((m) => ({
          label: m.label,
          mode: m.mode,
          modeTags: m.modeTags,
        }));

        const operationalStateList = [
          { operationalStateId: RvcOperationalState.OperationalState.Stopped },
          { operationalStateId: RvcOperationalState.OperationalState.Running },
          { operationalStateId: RvcOperationalState.OperationalState.Paused },
          { operationalStateId: RvcOperationalState.OperationalState.Error },
          { operationalStateId: RvcOperationalState.OperationalState.SeekingCharger },
          { operationalStateId: RvcOperationalState.OperationalState.Charging },
          { operationalStateId: RvcOperationalState.OperationalState.Docked },
        ];

        const startVacuumWithSelectedCleanMode = async () => {
          const modeEntry = cleanModes.find((m) => m.mode === selectedCleanModeId) || cleanModes[0];
          if (modeEntry?.kind === 'favorite') {
            console.log(
              `[Matter Node: ${dev.friendlyName}] Starting favorite routine "${modeEntry.label}" (${modeEntry.favoriteId || modeEntry.buttonEntityId})`
            );
            let ok = false;
            if (modeEntry.favoriteId && (dev.platform === 'roomba_plus' || !modeEntry.buttonEntityId)) {
              ok = await haClient.callService('roomba_plus', 'run_favorite', dev.entityId, {
                favorite_id: modeEntry.favoriteId,
              });
            }
            if (!ok && modeEntry.buttonEntityId) {
              ok = await haClient.callService('button', 'press', modeEntry.buttonEntityId);
            }
            return ok;
          }

          if (modeEntry?.kind === 'select' && dev.cleaningModeEntity && modeEntry.haOption) {
            console.log(
              `[Matter Node: ${dev.friendlyName}] Setting clean mode "${modeEntry.haOption}" and starting vacuum`
            );
            await haClient.callService('select', 'select_option', dev.cleaningModeEntity, {
              option: modeEntry.haOption,
            });
          } else {
            console.log(`[Matter Node: ${dev.friendlyName}] Starting vacuum (${modeEntry?.label || 'default'})`);
          }
          return await haClient.callService('vacuum', 'start', dev.entityId);
        };

        class CustomRvcOperationalStateServer extends RoboticVacuumCleanerRequirements.RvcOperationalStateServer {
          async pause() {
            const check = OperationalStateUtils.assertRvcPause(this.state.operationalState);
            if (check.commandResponseState.errorStateId !== OperationalState.ErrorState.NoError) {
              return check;
            }
            this.state.operationalState = RvcOperationalState.OperationalState.Paused;
            console.log(`[Matter Node: ${dev.friendlyName}] RVC OperationalState command: Pause`);
            await haClient.callService('vacuum', 'pause', dev.entityId);
            return {
              commandResponseState: { errorStateId: OperationalState.ErrorState.NoError },
            };
          }

          async resume() {
            const check = OperationalStateUtils.assertRvcResume(this.state.operationalState);
            if (check.commandResponseState.errorStateId !== OperationalState.ErrorState.NoError) {
              return check;
            }
            const curRunMode = this.agent.get(CustomRvcRunModeServer).state.currentMode;
            if (
              (this.state.operationalState === RvcOperationalState.OperationalState.Docked ||
                this.state.operationalState === RvcOperationalState.OperationalState.Charging) &&
              curRunMode !== 1
            ) {
              return {
                commandResponseState: { errorStateId: OperationalState.ErrorState.CommandInvalidInState },
              };
            }
            this.state.operationalState = RvcOperationalState.OperationalState.Running;
            console.log(`[Matter Node: ${dev.friendlyName}] RVC OperationalState command: Resume`);
            await haClient.callService('vacuum', 'start', dev.entityId);
            return {
              commandResponseState: { errorStateId: OperationalState.ErrorState.NoError },
            };
          }

          async goHome() {
            if (this.state.operationalState === RvcOperationalState.OperationalState.SeekingCharger) {
              return {
                commandResponseState: { errorStateId: OperationalState.ErrorState.NoError },
              };
            }
            const check = OperationalStateUtils.assertRvcGoHome(this.state.operationalState);
            if (check.commandResponseState.errorStateId !== OperationalState.ErrorState.NoError) {
              return check;
            }
            this.state.operationalState = RvcOperationalState.OperationalState.SeekingCharger;
            console.log(`[Matter Node: ${dev.friendlyName}] RVC OperationalState command: GoHome`);
            await haClient.callService('vacuum', 'return_to_base', dev.entityId);
            return {
              commandResponseState: { errorStateId: OperationalState.ErrorState.NoError },
            };
          }
        }

        class CustomRvcRunModeServer extends RvcRunModeServer {
          async changeToMode({ newMode }) {
            const validation = ModeUtils.assertModeChange(this.state.supportedModes, this.state.currentMode, newMode);
            if (validation.status !== ModeBase.ModeChangeStatus.Success) {
              return validation;
            }
            if (newMode === this.state.currentMode) {
              return validation;
            }

            this.state.currentMode = newMode;
            if (newMode === 1) {
              // Cleaning started using whichever mode/routine is selected in RvcCleanMode
              try {
                this.agent.get(CustomRvcOperationalStateServer).state.operationalState =
                  RvcOperationalState.OperationalState.Running;
              } catch (_) {}
              await startVacuumWithSelectedCleanMode();
            } else {
              // Switching to Idle stops cleaning and returns to dock
              const rawLower = String(dev.rawState || '').toLowerCase();
              try {
                if (rawLower !== 'docked' && rawLower !== 'charging') {
                  this.agent.get(CustomRvcOperationalStateServer).state.operationalState =
                    RvcOperationalState.OperationalState.SeekingCharger;
                }
              } catch (_) {}
              console.log(`[Matter Node: ${dev.friendlyName}] RVC RunMode command: Idle (returning to base)`);
              if (rawLower !== 'docked' && rawLower !== 'charging') {
                await haClient.callService('vacuum', 'return_to_base', dev.entityId);
              }
            }
            return { status: ModeBase.ModeChangeStatus.Success, statusText: '' };
          }
        }

        class CustomRvcCleanModeServer extends RvcCleanModeServer {
          async changeToMode({ newMode }) {
            const validation = ModeUtils.assertModeChange(this.state.supportedModes, this.state.currentMode, newMode);
            if (validation.status !== ModeBase.ModeChangeStatus.Success) {
              return validation;
            }
            const modeEntry = cleanModes.find((m) => m.mode === newMode);
            this.state.currentMode = newMode;
            selectedCleanModeId = newMode;
            dev.selectedCleanMode = newMode;
            dev.selectedCleanModeLabel = modeEntry?.label || String(newMode);
            if (info) {
              info.selectedCleanMode = newMode;
              info.selectedCleanModeLabel = dev.selectedCleanModeLabel;
            }

            console.log(
              `[Matter Node: ${dev.friendlyName}] RVC CleanMode selected: "${dev.selectedCleanModeLabel}" (mode=${newMode}, kind=${modeEntry?.kind || 'default'})`
            );

            // Standard Matter flow: picking a favorite only selects it; Start (RvcRunMode -> Cleaning) runs it.
            // If a HA select-backed clean mode is picked, sync the HA select option immediately.
            if (modeEntry?.kind === 'select' && dev.cleaningModeEntity && modeEntry.haOption) {
              await haClient.callService('select', 'select_option', dev.cleaningModeEntity, {
                option: modeEntry.haOption,
              });
            }

            return { status: ModeBase.ModeChangeStatus.Success, statusText: '' };
          }
        }

        const hasBattery = dev.battery !== null && dev.battery !== undefined && !isNaN(dev.battery);
        const rvcBehaviors = [
          CustomRvcRunModeServer,
          CustomRvcCleanModeServer,
          CustomRvcOperationalStateServer,
        ];
        if (hasBattery) {
          rvcBehaviors.push(PowerSourceServer.with('Battery'));
        }

        const VacuumClass = RoboticVacuumCleanerDevice.with(...rvcBehaviors);
        const initialMapped = dev.vacuumMapped || mapHaVacuumStateToMatter(dev.rawState, {}, dev.battery);

        const rvcConfig = {
          id: 'vacuum',
          rvcRunMode: {
            supportedModes: runSupportedModes,
            currentMode: initialMapped.runMode,
          },
          rvcCleanMode: {
            supportedModes: cleanSupportedModes,
            currentMode: selectedCleanModeId,
          },
          rvcOperationalState: {
            phaseList: null,
            currentPhase: null,
            operationalStateList,
            operationalState: initialMapped.operationalState,
            operationalError: {
              errorStateId: initialMapped.isError
                ? RvcOperationalState.ErrorState.UnableToCompleteOperation
                : RvcOperationalState.ErrorState.NoError,
            },
          },
        };

        if (hasBattery) {
          rvcConfig.powerSource = {
            batPercentRemaining: convertBatteryToMatter(dev.battery),
            status: 1,
            order: 0,
            description: 'Battery',
          };
        }

        const endpoint = await node.add(VacuumClass, rvcConfig);
        endpoints.vacuum = endpoint;

        updateFromHA = async (newDev) => {
          const next = newDev.vacuumMapped || mapHaVacuumStateToMatter(newDev.rawState, {
            status: newDev.vacuumStatus,
            mid_mission_recharge: newDev.midMissionRecharge,
          }, newDev.battery);

          const prevRunMode = endpoint.state.rvcRunMode.currentMode;
          const prevOpState = endpoint.state.rvcOperationalState.operationalState;

          if (prevRunMode !== next.runMode) {
            await endpoint.set({
              rvcRunMode: { currentMode: next.runMode },
            });
          }

          const opUpdates = {};
          if (prevOpState !== next.operationalState) {
            opUpdates.operationalState = next.operationalState;
          }
          const targetErrId = next.isError
            ? RvcOperationalState.ErrorState.UnableToCompleteOperation
            : RvcOperationalState.ErrorState.NoError;
          if (endpoint.state.rvcOperationalState.operationalError?.errorStateId !== targetErrId) {
            opUpdates.operationalError = { errorStateId: targetErrId };
          }
          if (Object.keys(opUpdates).length > 0) {
            await endpoint.set({ rvcOperationalState: opUpdates });
          }

          // Only sync RvcCleanMode from HA select when explicitly flagged (so user's selected Favorite is preserved)
          if (newDev._syncCleanModeFromSelect && newDev.haCleanMode) {
            newDev._syncCleanModeFromSelect = false;
            const match = cleanModes.find(
              (m) => m.kind === 'select' && m.haOption && m.haOption.toLowerCase() === String(newDev.haCleanMode).toLowerCase()
            );
            if (match && endpoint.state.rvcCleanMode.currentMode !== match.mode) {
              selectedCleanModeId = match.mode;
              newDev.selectedCleanMode = match.mode;
              newDev.selectedCleanModeLabel = match.label;
              await endpoint.set({ rvcCleanMode: { currentMode: match.mode } });
            }
          }

          if (hasBattery && endpoint.state.powerSource && newDev.battery !== null && newDev.battery !== undefined) {
            const mBat = convertBatteryToMatter(newDev.battery);
            if (endpoint.state.powerSource.batPercentRemaining !== mBat) {
              await endpoint.set({ powerSource: { batPercentRemaining: mBat } });
            }
          }

          if (info) {
            info.isOn = next.isActive;
            info.vacuumState = newDev.vacuumState || newDev.rawState;
            info.rawState = newDev.rawState;
            info.selectedCleanMode = selectedCleanModeId;
            info.selectedCleanModeLabel = (cleanModes.find((m) => m.mode === selectedCleanModeId) || cleanModes[0])?.label || 'Auto';
            info.battery = newDev.battery;
          }

          // Emit mandatory OperationCompletion event when a cleaning run completes
          try {
            const wasActive =
              prevRunMode === 1 ||
              prevOpState === RvcOperationalState.OperationalState.Running ||
              prevOpState === RvcOperationalState.OperationalState.SeekingCharger;
            const nowFinished =
              next.runMode === 0 &&
              (next.operationalState === RvcOperationalState.OperationalState.Docked ||
                next.operationalState === RvcOperationalState.OperationalState.Charging ||
                next.operationalState === RvcOperationalState.OperationalState.Stopped);
            if (wasActive && nowFinished) {
              await endpoint.act((agent) => {
                agent.rvcOperationalState.events.operationCompletion.emit(
                  { completionErrorCode: next.isError ? RvcOperationalState.ErrorState.UnableToCompleteOperation : 0 },
                  agent.context
                );
              });
            }
          } catch (_) {}
        };
      }

      const pairingCodes = node.state.commissioning.pairingCodes || {};
      const manualPairingCode = pairingCodes.manualPairingCode || 'N/A';
      const qrPairingCode = pairingCodes.qrPairingCode || '';

      let qrCodeDataUrl = '';
      if (qrPairingCode) {
        try {
          qrCodeDataUrl = await QRCode.toDataURL(qrPairingCode, {
            margin: 1,
            width: 240,
            color: { dark: '#000000', light: '#ffffff' },
          });
        } catch (err) {
          console.warn(`[Matter Manager] QR generation failed for ${deviceId}:`, err.message);
        }
      }

      info = {
        id: deviceId,
        entityId: dev.entityId || deviceId,
        friendlyName: dev.friendlyName,
        deviceKind: dev.deviceKind,
        closureType: dev.closureType || null,
        isOpen: !!dev.isOpen,
        isMoving: !!dev.isMoving,
        closureState: dev.closureState || null,
        lightType: dev.lightType || null,
        climateKind: dev.climateKind || null,
        hasFanSupport: !!dev.hasFanSupport,
        hvacMode: dev.hvacMode || null,
        hvacAction: dev.hvacAction || null,
        presetMode: dev.presetMode || null,
        presetModes: dev.presetModes || [],
        minTemp: dev.minTemp ?? null,
        maxTemp: dev.maxTemp ?? null,
        targetTempStep: dev.targetTempStep ?? null,
        currentTemp: dev.currentTemp ?? null,
        targetTemp: dev.targetTemp ?? null,
        targetTempLow: dev.targetTempLow ?? null,
        targetTempHigh: dev.targetTempHigh ?? null,
        supportedModes: dev.supportedModes || [],
        fanModes: dev.fanModes || [],
        fanMode: dev.fanMode || null,
        percentage: dev.percentage ?? null,
        pm25: dev.pm25 ?? null,
        pm10: dev.pm10 ?? null,
        airQuality: dev.airQuality ?? null,
        hepaFilter: dev.hepaFilter ?? null,
        carbonFilter: dev.carbonFilter ?? null,
        vacuumState: dev.vacuumState || null,
        cleanModes: (dev.cleanModes || []).map((m) => ({ mode: m.mode, label: m.label, kind: m.kind })),
        selectedCleanMode: dev.selectedCleanMode ?? null,
        selectedCleanModeLabel: dev.selectedCleanModeLabel || null,
        favorites: (dev.favorites || []).map((f) => ({ id: f.id, name: f.name })),
        port,
        discriminator,
        passcode: this.config.passcode,
        manualPairingCode,
        qrPairingCode,
        qrCodeDataUrl,
        csaQrUrl: qrPairingCode ? `https://project-chip.github.io/connectedhomeip/qrcode.html?data=${encodeURIComponent(qrPairingCode)}` : '',
        isOn: dev.isOn,
        brightness: dev.brightness,
        colorTemp: dev.colorTemp,
        xyColor: dev.xyColor,
        temperature: dev.temperature,
        humidity: dev.humidity,
        battery: dev.battery,
        tempUnit: dev.tempUnit,
        isCommissioned: !!node.lifecycle.isCommissioned,
        isAnnounced: true,
        isAvailable: dev.isAvailable !== false,
        rawState: dev.rawState || (dev.isOn ? 'on' : 'off'),
      };

      await node.start();

      const activeEntry = {
        node,
        endpoints,
        info,
        updateFromHA,
        cleanup,
        offlineTimer: null,
        isTransitioning: false,
        desiredOnline: dev.isAvailable !== false,
        syncChain: Promise.resolve(),
      };

      this.nodes.set(deviceId, activeEntry);

      node.events.commissioning?.fabrics$Changed?.on?.(() => {
        info.isCommissioned = !!node.lifecycle.isCommissioned;
        console.log(`[Matter Node: ${dev.friendlyName}] Fabrics updated. Commissioned: ${info.isCommissioned}`);
        if (info.isCommissioned && dev.isAvailable === false && node.lifecycle.isOnline) {
          console.log(`[Matter Node: ${dev.friendlyName}] Commissioned node entity is offline in HA (${dev.rawState}). Scheduling Matter node offline...`);
          this.setNodeOnlineState(deviceId, activeEntry, dev, false);
        }
      });

      // If already commissioned from persistent storage and underlying HA entity is offline, schedule node offline
      if (node.lifecycle.isCommissioned && dev.isAvailable === false && node.lifecycle.isOnline) {
        console.log(`[Matter Node: ${dev.friendlyName}] Restored commissioned node is offline in HA (${dev.rawState}). Scheduling Matter node offline...`);
        this.setNodeOnlineState(deviceId, activeEntry, dev, false);
      }

      console.log(`[Matter Node: ${dev.friendlyName}] Announcing on UDP ${port}! Pairing code: ${manualPairingCode}`);
      return info;
    } catch (err) {
      console.error(`[Matter Manager] Failed to start Matter node for ${deviceId}:`, err);
      if (node) {
        try {
          await node.close();
        } catch (_) {}
      }
      if (!isRetry && (err.message?.includes('Behaviors have errors') || err.message?.includes('conformance') || err.message?.includes('BehaviorBacking'))) {
        console.warn(`[Matter Manager] Detected behavior schema mismatch or storage error for ${deviceId}. Attempting recovery by clearing cache and restarting fresh...`);
        const storageDir = path.join(this.config.storagePath, sanitizedId);
        if (fs.existsSync(storageDir)) {
          try {
            fs.rmSync(storageDir, { recursive: true, force: true });
          } catch (_) {}
        }
        return await this.startNodeForDevice(deviceId, true);
      }
      throw err;
    }
  }

  async stopNodeForDevice(deviceId) {
    if (this.enabledConfig[deviceId]) {
      this.enabledConfig[deviceId].enabled = false;
      this.saveEnabledConfig();
    }

    const entry = this.nodes.get(deviceId);
    if (entry) {
      if (entry.offlineTimer) {
        clearTimeout(entry.offlineTimer);
        entry.offlineTimer = null;
      }
      if (typeof entry.cleanup === 'function') entry.cleanup();
      console.log(`[Matter Manager] Stopping Matter node for ${deviceId}...`);
      try {
        await entry.node.close();
      } catch (err) {
        console.warn(`[Matter Manager] Error while closing node for ${deviceId}:`, err.message);
      }
      this.nodes.delete(deviceId);
    }

    // Clean up persistent storage so re-announcing always starts fresh
    const sanitizedId = deviceId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const storageDir = path.join(this.config.storagePath, sanitizedId);
    if (fs.existsSync(storageDir)) {
      try {
        fs.rmSync(storageDir, { recursive: true, force: true });
        console.log(`[Matter Manager] Cleared storage for unannounced node: ${sanitizedId}`);
      } catch (err) {
        console.warn(`[Matter Manager] Could not clear storage directory ${storageDir}:`, err.message);
      }
    }
  }

  async resetNodeForDevice(deviceId) {
    console.log(`[Matter Manager] Resetting pairing credentials for ${deviceId}...`);
    const dev = this.discoveredDevices.get(deviceId);
    if (!dev) {
      throw new Error(`Device "${deviceId}" not found.`);
    }

    const sanitizedId = deviceId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const storageDir = path.join(this.config.storagePath, sanitizedId);

    const entry = this.nodes.get(deviceId);
    if (entry) {
      if (entry.offlineTimer) {
        clearTimeout(entry.offlineTimer);
        entry.offlineTimer = null;
      }
      if (typeof entry.cleanup === 'function') entry.cleanup();
      try {
        await entry.node.close();
      } catch (err) {
        console.warn(`[Matter Manager] Error while closing node before reset:`, err.message);
      }
      this.nodes.delete(deviceId);
    }

    // Completely erase node's persistent storage to wipe all fabric credentials
    if (fs.existsSync(storageDir)) {
      try {
        fs.rmSync(storageDir, { recursive: true, force: true });
        console.log(`[Matter Manager] Successfully erased storage for node: ${sanitizedId}`);
      } catch (err) {
        console.warn(`[Matter Manager] Could not erase storage directory ${storageDir}:`, err.message);
      }
    }

    // Ensure device is marked as enabled in configuration
    if (!this.enabledConfig[deviceId]) {
      const { port, discriminator } = this.allocatePortAndDiscriminator(deviceId);
      this.enabledConfig[deviceId] = {
        enabled: true,
        port,
        discriminator,
      };
    } else {
      this.enabledConfig[deviceId].enabled = true;
    }
    this.saveEnabledConfig();

    // Start fresh node
    return await this.startNodeForDevice(deviceId);
  }

  async setNodeOnlineState(deviceId, activeEntry, dev, shouldBeOnline) {
    if (!activeEntry || !activeEntry.node) return;

    activeEntry.desiredOnline = Boolean(shouldBeOnline);

    const isCommissioned = Boolean(activeEntry.node.lifecycle.isCommissioned || activeEntry.info?.isCommissioned);
    if (!isCommissioned) {
      return;
    }

    if (shouldBeOnline) {
      // Clear any pending offline debounce timer
      if (activeEntry.offlineTimer) {
        clearTimeout(activeEntry.offlineTimer);
        activeEntry.offlineTimer = null;
      }

      if (!activeEntry.node.lifecycle.isOnline && !activeEntry.isTransitioning) {
        activeEntry.isTransitioning = true;
        try {
          console.log(`[Matter Node: ${dev.friendlyName}] Entity is back online in HA (${dev.rawState}). Bringing Matter node online...`);
          await activeEntry.node.start();
        } catch (err) {
          console.warn(`[Matter Node: ${dev.friendlyName}] Error bringing node online:`, err.message);
        } finally {
          activeEntry.isTransitioning = false;
          if (this.nodes.get(deviceId) === activeEntry && activeEntry.desiredOnline === false && activeEntry.node.lifecycle.isOnline) {
            const latestDev = this.discoveredDevices.get(deviceId) || dev;
            this.setNodeOnlineState(deviceId, activeEntry, latestDev, false);
          }
        }
      }
    } else {
      // shouldBeOnline === false
      // Debounce taking the node offline by 10s to prevent transient HA glitches / reloads from disconnecting Matter
      if (!activeEntry.node.lifecycle.isOnline || activeEntry.offlineTimer || activeEntry.isTransitioning) {
        return;
      }

      activeEntry.offlineTimer = setTimeout(async () => {
        activeEntry.offlineTimer = null;
        if (this.nodes.get(deviceId) !== activeEntry) return;
        if (!activeEntry.node.lifecycle.isOnline || activeEntry.isTransitioning) return;

        const currentDev = this.discoveredDevices.get(deviceId) || dev;
        if (activeEntry.desiredOnline || currentDev.isAvailable) return;

        activeEntry.isTransitioning = true;
        try {
          console.log(`[Matter Node: ${currentDev.friendlyName}] Entity remained offline in HA (${currentDev.rawState}). Taking Matter node offline...`);
          await activeEntry.node.stop();
        } catch (err) {
          console.warn(`[Matter Node: ${currentDev.friendlyName}] Error taking node offline:`, err.message);
        } finally {
          activeEntry.isTransitioning = false;
          if (this.nodes.get(deviceId) === activeEntry && activeEntry.desiredOnline === true && !activeEntry.node.lifecycle.isOnline) {
            const latestDev = this.discoveredDevices.get(deviceId) || currentDev;
            this.setNodeOnlineState(deviceId, activeEntry, latestDev, true);
          }
        }
      }, 10000);
    }
  }

  enqueueNodeSync(activeEntry, dev) {
    if (!activeEntry || typeof activeEntry.updateFromHA !== 'function') {
      return Promise.resolve();
    }
    const prev = activeEntry.syncChain || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (!activeEntry.node || activeEntry.node.lifecycle?.isClosed) return;
        await activeEntry.updateFromHA(dev);
      });
    activeEntry.syncChain = next;
    return next;
  }

  async handleHAStateChange(change) {
    const { entity_id, new_state } = change;
    const deviceId = this.entityToDeviceId.get(entity_id);
    if (!deviceId) return;

    const dev = this.discoveredDevices.get(deviceId);
    if (!dev) return;

    const activeEntry = this.nodes.get(deviceId);

    // Update friendly name if changed in HA (only from primary entity)
    const rawNewFriendlyName = entity_id === dev.entityId ? change.attributes?.friendly_name : null;
    if (rawNewFriendlyName) {
      const reg = this.haClient?.entityRegistry?.get(entity_id);
      const regDeviceName = reg?.device_id ? this.haClient?.deviceRegistry?.get(reg.device_id)?.name : null;
      const newFriendlyName = cleanDeviceFriendlyName(rawNewFriendlyName, regDeviceName);
      if (newFriendlyName && newFriendlyName !== dev.friendlyName) {
        dev.friendlyName = newFriendlyName;
        if (activeEntry) {
          activeEntry.info.friendlyName = newFriendlyName;
          try {
            await activeEntry.node.set({
              basicInformation: {
                nodeLabel: newFriendlyName.slice(0, 32),
                productName: newFriendlyName.slice(0, 32),
                productLabel: newFriendlyName.slice(0, 64),
              },
            });
          } catch (err) {
            console.warn(`[Matter Node: ${newFriendlyName}] Could not update basicInformation:`, err.message);
          }
        }
      }
    }

    // Track entity state in device entityStates map
    if (!dev.entityStates) dev.entityStates = new Map();
    dev.entityStates.set(entity_id, change.raw_state);

    // Compute device availability
    const isAvailable = calculateDeviceAvailability(dev);
    dev.isAvailable = isAvailable;
    dev.rawState = isAvailable ? (dev.entityStates.get(dev.entityId) || 'available') : (change.raw_state || 'unavailable');

    if (activeEntry) {
      activeEntry.info.isAvailable = isAvailable;
      activeEntry.info.rawState = dev.rawState;
      await this.setNodeOnlineState(deviceId, activeEntry, dev, isAvailable);
    }

    // Never overwrite last-known device state or push unavailable/unknown states into Matter
    if (!isStateAvailable(change.raw_state)) {
      return;
    }

    // Update discovered state (only from entities that actually map to device attributes; ignore unrelated auxiliary sub-entities)
    let stateUpdated = false;
    if (dev.deviceKind === 'switch' || dev.deviceKind === 'pump') {
      if (entity_id === dev.entityId) {
        stateUpdated = true;
        dev.isOn = change.state === true || change.raw_state === 'on';
        if (activeEntry?.info) {
          activeEntry.info.isOn = dev.isOn;
          activeEntry.info.rawState = dev.rawState;
        }
      }
    } else if (dev.deviceKind === 'light') {
      if (dev.isMultiLight && Array.isArray(dev.channels)) {
        const ch = dev.channels.find((c) => c.entityId === entity_id);
        if (ch) {
          stateUpdated = true;
          ch.isOn = change.state;
          if (change.attributes?.brightness !== undefined) ch.brightness = change.attributes.brightness;
          if (change.attributes?.color_temp_kelvin !== undefined && change.attributes.color_temp_kelvin !== null) {
            ch.colorTemp = Math.round(1000000 / change.attributes.color_temp_kelvin);
          } else if (change.attributes?.color_temp !== undefined && change.attributes.color_temp !== null) {
            ch.colorTemp = change.attributes.color_temp;
          }
          if (change.attributes?.xy_color !== undefined) ch.xyColor = change.attributes.xy_color;
          dev.isOn = dev.channels.some((c) => c.isOn);
        }
      } else if (entity_id === dev.entityId) {
        stateUpdated = true;
        dev.isOn = change.state;
        if (change.attributes?.brightness !== undefined) {
          dev.brightness = change.attributes.brightness;
        }
        if (change.attributes?.color_temp_kelvin !== undefined && change.attributes.color_temp_kelvin !== null) {
          dev.colorTemp = Math.round(1000000 / change.attributes.color_temp_kelvin);
        } else if (change.attributes?.color_temp !== undefined && change.attributes.color_temp !== null) {
          dev.colorTemp = change.attributes.color_temp;
        }
        if (change.attributes?.xy_color !== undefined) {
          dev.xyColor = change.attributes.xy_color;
        }
      }
    } else if (dev.deviceKind === 'climate') {
      if (dev.companionFanEntity === entity_id) {
        stateUpdated = true;
        if (change.attributes?.preset_mode !== undefined) {
          dev.fanMode = change.attributes.preset_mode;
        } else if (change.attributes?.percentage !== undefined) {
          dev.fanPercent = change.attributes.percentage;
        }
      } else if (dev.companionSelectFan === entity_id) {
        if (change.raw_state) {
          stateUpdated = true;
          dev.fanMode = change.raw_state;
        }
      } else if (entity_id === dev.entityId) {
        stateUpdated = true;
        dev.hvacMode = change.raw_state;
        dev.isOn = dev.hvacMode !== 'off';
        if (change.attributes?.current_temperature !== undefined) {
          dev.currentTemp = change.attributes.current_temperature;
        }
        if (change.attributes?.temperature !== undefined) {
          dev.targetTemp = change.attributes.temperature;
        }
        if (change.attributes?.target_temp_low !== undefined) {
          dev.targetTempLow = change.attributes.target_temp_low;
        }
        if (change.attributes?.target_temp_high !== undefined) {
          dev.targetTempHigh = change.attributes.target_temp_high;
        }
        if (change.attributes?.hvac_action !== undefined) {
          dev.hvacAction = change.attributes.hvac_action;
        }
        if (change.attributes?.preset_mode !== undefined) {
          dev.presetMode = change.attributes.preset_mode;
        }
        if (Array.isArray(change.attributes?.preset_modes)) {
          dev.presetModes = change.attributes.preset_modes;
        }
        if (change.attributes?.temperature_unit || change.attributes?.unit_of_measurement) {
          dev.tempUnit = change.attributes.temperature_unit || change.attributes.unit_of_measurement;
        }
        if (change.attributes?.min_temp !== undefined) {
          dev.minTemp = change.attributes.min_temp;
        }
        if (change.attributes?.max_temp !== undefined) {
          dev.maxTemp = change.attributes.max_temp;
        }
        if (change.attributes?.target_temp_step !== undefined) {
          dev.targetTempStep = change.attributes.target_temp_step;
        }
        if (change.attributes?.fan_mode !== undefined) {
          dev.fanMode = change.attributes.fan_mode;
        }
        if (change.attributes?.fan_modes !== undefined && Array.isArray(change.attributes.fan_modes) && change.attributes.fan_modes.length > 0) {
          dev.fanModes = change.attributes.fan_modes;
        }
      }
    } else if (dev.deviceKind === 'sensor') {
      const numVal = parseFloat(change.raw_state);
      if (entity_id === dev.tempEntity) {
        stateUpdated = true;
        dev.temperature = isNaN(numVal) ? null : numVal;
      } else if (entity_id === dev.humidEntity) {
        stateUpdated = true;
        dev.humidity = isNaN(numVal) ? null : numVal;
      } else if (entity_id === dev.batEntity) {
        stateUpdated = true;
        dev.battery = isNaN(numVal) ? null : numVal;
      }
    } else if (dev.deviceKind === 'purifier') {
      if (entity_id === dev.fanEntity) {
        stateUpdated = true;
        dev.isOn = change.state === true || change.raw_state === 'on';
        if (change.attributes?.percentage !== undefined) {
          dev.percentage = change.attributes.percentage;
        }
        if (Array.isArray(change.attributes?.preset_modes)) {
          dev.presetModes = change.attributes.preset_modes;
        }
        if (change.attributes?.preset_mode !== undefined) {
          dev.fanMode = change.attributes.preset_mode;
          if (change.attributes.preset_mode && String(change.attributes.preset_mode).toLowerCase() !== 'off') {
            dev.lastActiveFanMode = change.attributes.preset_mode;
          }
        }
      } else if (entity_id === dev.powerEntity) {
        stateUpdated = true;
        dev.isOn = change.state === true || change.raw_state === 'on';
      } else if (entity_id === dev.autoEntity) {
        stateUpdated = true;
        if (change.state === true || change.raw_state === 'on') {
          dev.fanMode = 'auto';
          dev.lastActiveFanMode = 'auto';
        }
      } else if (entity_id === dev.tempEntity) {
        const num = parseFloat(change.raw_state);
        if (!isNaN(num)) {
          stateUpdated = true;
          dev.temperature = num;
        }
      } else if (entity_id === dev.humidEntity) {
        const num = parseFloat(change.raw_state);
        if (!isNaN(num)) {
          stateUpdated = true;
          dev.humidity = num;
        }
      } else if (entity_id === dev.pm25Entity) {
        const num = parseFloat(change.raw_state);
        if (!isNaN(num)) {
          stateUpdated = true;
          dev.pm25 = num;
        }
      } else if (entity_id === dev.pm10Entity) {
        const num = parseFloat(change.raw_state);
        if (!isNaN(num)) {
          stateUpdated = true;
          dev.pm10 = num;
        }
      } else if (entity_id === dev.aqiEntity) {
        stateUpdated = true;
        dev.airQuality = change.raw_state;
      } else if (entity_id === dev.hepaEntity) {
        const val = parseFilterLife(change);
        if (val !== null) {
          stateUpdated = true;
          dev.hepaFilter = val;
        }
      } else if (entity_id === dev.carbonEntity) {
        const val = parseFilterLife(change);
        if (val !== null) {
          stateUpdated = true;
          dev.carbonFilter = val;
        }
      }
    } else if (dev.deviceKind === 'fan') {
      if (entity_id === dev.entityId) {
        stateUpdated = true;
        dev.isOn = change.state === true || change.raw_state === 'on';
        if (change.attributes?.percentage !== undefined) {
          dev.percentage = change.attributes.percentage;
        }
        if (Array.isArray(change.attributes?.preset_modes)) {
          dev.presetModes = change.attributes.preset_modes;
        }
        if (change.attributes?.preset_mode !== undefined) {
          dev.fanMode = change.attributes.preset_mode;
          if (change.attributes.preset_mode && String(change.attributes.preset_mode).toLowerCase() !== 'off') {
            dev.lastActiveFanMode = change.attributes.preset_mode;
          }
        }
      }
    } else if (dev.deviceKind === 'closure') {
      if (entity_id === dev.entityId) {
        stateUpdated = true;
        const nextClosure = mapHaStateToClosure(dev.domain, change.raw_state);
        dev.closureState = nextClosure;
        dev.isOpen = nextClosure.isOpen;
        dev.isMoving = nextClosure.isMoving;
        dev.isOn = nextClosure.isOpen;
        if (activeEntry?.info) {
          activeEntry.info.closureState = nextClosure;
          activeEntry.info.isOpen = nextClosure.isOpen;
          activeEntry.info.isMoving = nextClosure.isMoving;
          activeEntry.info.isOn = nextClosure.isOpen;
          activeEntry.info.rawState = dev.rawState;
        }
      }
    } else if (dev.deviceKind === 'vacuum') {
      if (entity_id === dev.entityId) {
        stateUpdated = true;
        dev.vacuumState = change.raw_state;
        if (change.attributes?.status !== undefined) {
          dev.vacuumStatus = change.attributes.status;
        }
        if (change.attributes?.mid_mission_recharge !== undefined) {
          dev.midMissionRecharge = Boolean(change.attributes.mid_mission_recharge);
        }
        if (change.attributes?.battery_level !== undefined && !isNaN(parseFloat(change.attributes.battery_level))) {
          dev.battery = parseFloat(change.attributes.battery_level);
        }
        dev.vacuumMapped = mapHaVacuumStateToMatter(
          dev.vacuumState,
          { status: dev.vacuumStatus, mid_mission_recharge: dev.midMissionRecharge },
          dev.battery
        );
        dev.isOn = dev.vacuumMapped.isActive;
      } else if (entity_id === dev.batteryEntity) {
        const numVal = parseFloat(change.raw_state);
        if (!isNaN(numVal)) {
          stateUpdated = true;
          dev.battery = numVal;
          dev.vacuumMapped = mapHaVacuumStateToMatter(
            dev.vacuumState,
            { status: dev.vacuumStatus, mid_mission_recharge: dev.midMissionRecharge },
            dev.battery
          );
        }
      } else if (entity_id === dev.cleaningModeEntity) {
        if (isStateAvailable(change.raw_state) && change.raw_state !== dev.haCleanMode) {
          stateUpdated = true;
          dev.haCleanMode = change.raw_state;
          dev._syncCleanModeFromSelect = true;
        }
      }
      if (stateUpdated && activeEntry?.info) {
        activeEntry.info.vacuumState = dev.vacuumState;
        activeEntry.info.isOn = dev.isOn;
        activeEntry.info.battery = dev.battery;
        activeEntry.info.rawState = dev.rawState;
      }
    }

    // Update live Matter node if active and online (serialized per node)
    if (stateUpdated && activeEntry && isAvailable) {
      await this.enqueueNodeSync(activeEntry, dev);
    }
  }

  getAllEntitiesInfo() {
    const result = [];

    for (const [deviceId, dev] of this.discoveredDevices.entries()) {
      const activeEntry = this.nodes.get(deviceId);

      if (activeEntry) {
        result.push({
          ...activeEntry.info,
          climateKind: activeEntry.info.climateKind ?? dev.climateKind ?? null,
          hasFanSupport: activeEntry.info.hasFanSupport ?? !!dev.hasFanSupport,
          presetMode: activeEntry.info.presetMode ?? dev.presetMode ?? null,
          presetModes: activeEntry.info.presetModes ?? dev.presetModes ?? [],
          minTemp: activeEntry.info.minTemp ?? dev.minTemp ?? null,
          maxTemp: activeEntry.info.maxTemp ?? dev.maxTemp ?? null,
          targetTempStep: activeEntry.info.targetTempStep ?? dev.targetTempStep ?? null,
          closureType: activeEntry.info.closureType ?? dev.closureType ?? null,
          isOpen: activeEntry.info.isOpen ?? !!dev.isOpen,
          isMoving: activeEntry.info.isMoving ?? !!dev.isMoving,
          closureState: activeEntry.info.closureState ?? dev.closureState ?? null,
          isSubSensor: !!dev.isSubSensor,
          isSubEntity: !!dev.isSubEntity,
          isMultiSensor: !!dev.isMultiSensor,
          isMultiLight: !!dev.isMultiLight,
          channels: dev.channels || [],
          percentage: activeEntry.info.percentage ?? dev.percentage ?? null,
          pm25: activeEntry.info.pm25 ?? dev.pm25 ?? null,
          pm10: activeEntry.info.pm10 ?? dev.pm10 ?? null,
          airQuality: activeEntry.info.airQuality ?? dev.airQuality ?? null,
          hepaFilter: activeEntry.info.hepaFilter ?? dev.hepaFilter ?? null,
          carbonFilter: activeEntry.info.carbonFilter ?? dev.carbonFilter ?? null,
          vacuumState: activeEntry.info.vacuumState ?? dev.vacuumState ?? null,
          cleanModes: activeEntry.info.cleanModes ?? (dev.cleanModes || []).map((m) => ({ mode: m.mode, label: m.label, kind: m.kind })),
          selectedCleanMode: activeEntry.info.selectedCleanMode ?? dev.selectedCleanMode ?? null,
          selectedCleanModeLabel: activeEntry.info.selectedCleanModeLabel ?? dev.selectedCleanModeLabel ?? null,
          favorites: activeEntry.info.favorites ?? (dev.favorites || []).map((f) => ({ id: f.id, name: f.name })),
          isCommissioned: !!activeEntry.node.lifecycle.isCommissioned,
          isOnline: !!activeEntry.node.lifecycle.isOnline,
          isAvailable: activeEntry.info.isAvailable ?? (dev.isAvailable !== false),
          rawState: activeEntry.info.rawState || dev.rawState || (dev.isOn ? 'on' : 'off'),
          isAnnounced: true,
        });
      } else {
        const savedConfig = this.enabledConfig[deviceId];
        result.push({
          id: deviceId,
          entityId: dev.entityId || deviceId,
          friendlyName: dev.friendlyName,
          deviceKind: dev.deviceKind,
          closureType: dev.closureType || null,
          isOpen: !!dev.isOpen,
          isMoving: !!dev.isMoving,
          closureState: dev.closureState || null,
          isSubSensor: !!dev.isSubSensor,
          isSubEntity: !!dev.isSubEntity,
          isMultiSensor: !!dev.isMultiSensor,
          isMultiLight: !!dev.isMultiLight,
          channels: dev.channels || [],
          lightType: dev.lightType || null,
          climateKind: dev.climateKind || null,
          hasFanSupport: !!dev.hasFanSupport,
          hvacMode: dev.hvacMode || null,
          hvacAction: dev.hvacAction || null,
          presetMode: dev.presetMode || null,
          presetModes: dev.presetModes || [],
          minTemp: dev.minTemp ?? null,
          maxTemp: dev.maxTemp ?? null,
          targetTempStep: dev.targetTempStep ?? null,
          currentTemp: dev.currentTemp ?? null,
          targetTemp: dev.targetTemp ?? null,
          targetTempLow: dev.targetTempLow ?? null,
          targetTempHigh: dev.targetTempHigh ?? null,
          supportedModes: dev.supportedModes || [],
          fanModes: dev.fanModes || [],
          fanMode: dev.fanMode || null,
          percentage: dev.percentage ?? null,
          pm25: dev.pm25 ?? null,
          pm10: dev.pm10 ?? null,
          airQuality: dev.airQuality ?? null,
          hepaFilter: dev.hepaFilter ?? null,
          carbonFilter: dev.carbonFilter ?? null,
          vacuumState: dev.vacuumState || null,
          cleanModes: (dev.cleanModes || []).map((m) => ({ mode: m.mode, label: m.label, kind: m.kind })),
          selectedCleanMode: dev.selectedCleanMode ?? null,
          selectedCleanModeLabel: dev.selectedCleanModeLabel || null,
          favorites: (dev.favorites || []).map((f) => ({ id: f.id, name: f.name })),
          port: savedConfig?.port || null,
          discriminator: savedConfig?.discriminator || null,
          passcode: this.config.passcode,
          manualPairingCode: null,
          qrPairingCode: null,
          qrCodeDataUrl: null,
          csaQrUrl: null,
          isOn: dev.isOn,
          isAvailable: dev.isAvailable !== false,
          rawState: dev.rawState || (dev.isOn ? 'on' : 'off'),
          brightness: dev.brightness,
          colorTemp: dev.colorTemp,
          xyColor: dev.xyColor,
          temperature: dev.temperature,
          humidity: dev.humidity,
          battery: dev.battery,
          tempUnit: dev.tempUnit,
          isCommissioned: false,
          isAnnounced: false,
        });
      }
    }

    return result.sort((a, b) => {
      if (a.isAnnounced !== b.isAnnounced) {
        return a.isAnnounced ? -1 : 1;
      }
      return a.friendlyName.localeCompare(b.friendlyName);
    });
  }

  async setFanOrPurifierPower(dev, turnOn) {
    if (!dev) return false;
    const isPurifier = dev.deviceKind === 'purifier';
    const fanTarget = isPurifier ? dev.fanEntity : dev.entityId;

    if (!turnOn) {
      if (dev.fanMode && String(dev.fanMode).toLowerCase() !== 'off') {
        dev.lastActiveFanMode = dev.fanMode;
      }
      if (fanTarget) {
        return await this.haClient.setEntityState(fanTarget, false);
      }
      if (isPurifier && dev.powerEntity) {
        return await this.haClient.setEntityState(dev.powerEntity, false);
      }
      return false;
    }

    const desiredMode = dev.lastActiveFanMode || dev.fanMode;
    const matchedPreset = shouldRestorePresetOnTurnOn(desiredMode, dev.percentage)
      ? resolveFanPresetMode(dev.presetModes, desiredMode)
      : null;

    if (fanTarget) {
      if (matchedPreset) {
        dev.fanMode = matchedPreset;
        return await this.haClient.setEntityState(fanTarget, true, { preset_mode: matchedPreset });
      }
      const ok = await this.haClient.setEntityState(fanTarget, true);
      if (ok && isPurifier && dev.autoEntity && String(desiredMode || '').toLowerCase() === 'auto') {
        await this.haClient.setEntityState(dev.autoEntity, true);
      }
      return ok;
    }

    if (isPurifier && dev.powerEntity) {
      const ok = await this.haClient.setEntityState(dev.powerEntity, true);
      if (ok && dev.autoEntity && String(desiredMode || '').toLowerCase() === 'auto') {
        await this.haClient.setEntityState(dev.autoEntity, true);
      }
      return ok;
    }

    return false;
  }

  async toggleFromWeb(deviceId, targetEntityId) {
    const dev = this.discoveredDevices.get(deviceId);
    if (!dev) return false;

    if (dev.isAvailable === false) {
      console.warn(`[Matter Manager] Cannot toggle ${dev.friendlyName}: device is offline in Home Assistant (${dev.rawState})`);
      return false;
    }

    if (targetEntityId) {
      const stateObj = this.lastStates?.get(targetEntityId);
      const newState = !(stateObj?.state === 'on');
      return await this.haClient.setEntityState(targetEntityId, newState);
    }

    if (dev.isMultiLight && Array.isArray(dev.channels) && dev.channels.length > 0) {
      const targetState = !dev.isOn;
      let allOk = true;
      for (const ch of dev.channels) {
        const ok = await this.haClient.setEntityState(ch.entityId, targetState);
        if (!ok) allOk = false;
      }
      return allOk;
    }

    if (dev.deviceKind === 'climate') {
      if (dev.hvacMode !== 'off') {
        return await this.haClient.callService('climate', 'set_hvac_mode', dev.entityId, { hvac_mode: 'off' });
      } else {
        const firstActiveMode = dev.supportedModes.find((m) => m !== 'off') || (dev.hasHeat ? 'heat' : 'cool');
        return await this.haClient.callService('climate', 'set_hvac_mode', dev.entityId, { hvac_mode: firstActiveMode });
      }
    }

    if (dev.deviceKind === 'purifier' || dev.deviceKind === 'fan') {
      const targetState = !dev.isOn;
      return await this.setFanOrPurifierPower(dev, targetState);
    }

    if (dev.deviceKind === 'switch' || dev.deviceKind === 'light' || dev.deviceKind === 'pump') {
      const newState = !dev.isOn;
      return await this.haClient.setEntityState(dev.entityId, newState);
    }

    if (dev.deviceKind === 'closure') {
      const wantOpen = !dev.isOpen;
      if (dev.domain === 'lock') {
        return await this.haClient.callService('lock', wantOpen ? 'unlock' : 'lock', dev.entityId);
      } else if (dev.domain === 'cover') {
        return await this.haClient.callService('cover', wantOpen ? 'open_cover' : 'close_cover', dev.entityId);
      }
      return false;
    }

    if (dev.deviceKind === 'vacuum') {
      const s = String(dev.vacuumState || dev.rawState || '').toLowerCase();
      if (s === 'cleaning' || s === 'returning') {
        return await this.haClient.callService('vacuum', 'return_to_base', dev.entityId);
      }
      const modeEntry = (dev.cleanModes || []).find((m) => m.mode === dev.selectedCleanMode) || dev.cleanModes?.[0];
      if (modeEntry?.kind === 'favorite') {
        let ok = false;
        if (modeEntry.favoriteId && (dev.platform === 'roomba_plus' || !modeEntry.buttonEntityId)) {
          ok = await this.haClient.callService('roomba_plus', 'run_favorite', dev.entityId, {
            favorite_id: modeEntry.favoriteId,
          });
        }
        if (!ok && modeEntry.buttonEntityId) {
          ok = await this.haClient.callService('button', 'press', modeEntry.buttonEntityId);
        }
        return ok;
      }
      if (modeEntry?.kind === 'select' && dev.cleaningModeEntity && modeEntry.haOption) {
        await this.haClient.callService('select', 'select_option', dev.cleaningModeEntity, {
          option: modeEntry.haOption,
        });
      }
      return await this.haClient.callService('vacuum', 'start', dev.entityId);
    }

    return false;
  }

  async close() {
    console.log('[Matter Manager] Closing all active Matter nodes...');
    for (const [deviceId, entry] of this.nodes.entries()) {
      if (entry.offlineTimer) {
        clearTimeout(entry.offlineTimer);
        entry.offlineTimer = null;
      }
      if (typeof entry.cleanup === 'function') entry.cleanup();
      try {
        await entry.node.close();
      } catch (err) {
        console.warn(`[Matter Manager] Error closing node for ${deviceId}:`, err.message);
      }
    }
    this.nodes.clear();
  }
}
