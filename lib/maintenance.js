'use strict';

/**
 * Commands offered as maintenance actions: buttons in the device settings
 * (Homey "maintenanceAction" button capabilities), so a detector can be
 * tested or muted without making a Flow.
 */
const MAINTENANCE_ACTIONS = {
  self_test: {
    capability: 'button.self_test',
    options: {
      maintenanceAction: true,
      title: { en: 'Run a self test', nl: 'Zelftest uitvoeren' },
      desc: {
        en: 'The detector beeps and reports the result.',
        nl: 'De melder piept en meldt het resultaat.',
      },
    },
  },
  mute: {
    capability: 'button.mute',
    options: {
      maintenanceAction: true,
      title: { en: 'Mute the alarm', nl: 'Alarm dempen' },
    },
  },
};

/** Maintenance actions for the commands a device supports: [{ command, capability, options }] */
function maintenanceActionsFor(commandNames) {
  return Object.entries(MAINTENANCE_ACTIONS)
    .filter(([command]) => commandNames.includes(command))
    .map(([command, action]) => ({ command, ...action }));
}

module.exports = { maintenanceActionsFor };
