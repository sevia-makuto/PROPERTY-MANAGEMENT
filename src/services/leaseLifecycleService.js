
const pool = require("../config/db");

const {
    generateRentChargesForActiveLeases
} = require("./rentChargeService");

async function updateLeaseStatuses() {
    let activatedCount = 0;
    let endedCount = 0;

    // STEP 1: Activate scheduled leases.
    const activationClient = await pool.connect();

    try {
        await activationClient.query("BEGIN");

        const activated = await activationClient.query(
            `
            UPDATE leases
            SET
                status = 'active',
                updated_at = NOW()
            WHERE status = 'scheduled'
              AND start_date <= CURRENT_DATE
            RETURNING id
            `
        );

        activatedCount = activated.rowCount;

        await activationClient.query("COMMIT");

    } catch (error) {
        await activationClient.query("ROLLBACK");
        throw error;

    } finally {
        activationClient.release();
    }

    // STEP 2: Generate rent charges before ending expired leases.
    const rentGeneration =
        await generateRentChargesForActiveLeases();

    // STEP 3: End leases whose exclusive end date has arrived.
    const endingClient = await pool.connect();

    try {
        await endingClient.query("BEGIN");

        const ended = await endingClient.query(
            `
            UPDATE leases
            SET
                status = 'ended',
                updated_at = NOW()
            WHERE status = 'active'
              AND end_date IS NOT NULL
              AND end_date <= CURRENT_DATE
            RETURNING id
            `
        );

        endedCount = ended.rowCount;

        await endingClient.query("COMMIT");

    } catch (error) {
        await endingClient.query("ROLLBACK");
        throw error;

    } finally {
        endingClient.release();
    }

    console.log(
        "Lease lifecycle update completed. " +
        `Activated: ${activatedCount}, ` +
        `Rent charges generated: ${rentGeneration.generatedCount}, ` +
        `Existing charges skipped: ${rentGeneration.skippedCount}, ` +
        `Ended: ${endedCount}`
    );

    return {
        activated: activatedCount,
        rentChargesGenerated: rentGeneration.generatedCount,
        existingChargesSkipped: rentGeneration.skippedCount,
        ended: endedCount
    };
}

module.exports = {
    updateLeaseStatuses
};
