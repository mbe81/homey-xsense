'use strict';

module.exports = {
  async getStatus({ homey }) {
    return homey.app.getStatus();
  },

  async requestUpdate({ homey }) {
    homey.app.requestUpdate();
    return true;
  },
};
