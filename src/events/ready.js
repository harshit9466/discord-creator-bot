const logger = require('../utils/logger');
const creatorRepo = require('../db/creatorRepository');
const statusFlow = require('../interactions/statusFlow');
const inactivity = require('../services/inactivity');

const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly is plenty for a return date, not a live deadline

async function runBreakCheckins(client) {
  const due = await creatorRepo.getCreatorsOnBreakPastReturn().catch((err) => {
    logger.error('Break check-in query failed:', { error: err.message });
    return [];
  });
  for (const creator of due) {
    await statusFlow.sendBreakCheckin(client, creator);
  }
  if (due.length) logger.info(`Sent ${due.length} break check-in(s).`);
}

// Both checks share one tick (and one set of DB round-trips per hour) instead of
// each owning a timer; one failing never skips the other.
async function runHourlyChecks(client) {
  await runBreakCheckins(client).catch((err) => logger.error('Break check-in run failed:', { error: err.message }));
  await inactivity.runAutoArchive(client).catch((err) => logger.error('Inactivity auto-archive run failed:', { error: err.message }));
}

module.exports = {
  name: 'clientReady',
  once: true,
  execute(client) {
    logger.info(`Logged in as ${client.user.tag}`);
    setInterval(() => runHourlyChecks(client), CHECK_INTERVAL_MS);
    runHourlyChecks(client);
  },
};
