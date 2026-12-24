/** common.js set up for the made-up Acme workplace. */
const common = require("../../common.js");
const { ACME } = require("./worker.js");

common.applySettings(ACME);
module.exports = common;
