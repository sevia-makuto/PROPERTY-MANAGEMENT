
const pool = require("../config/db");

async function updateLeaseStatuses() {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // 1. Activate scheduled leases whose start date has arrived
        const activated = await client.query(
            `UPDATE leases
             SET
                status = 'active',
                updated_at = NOW()
             WHERE status = 'scheduled'
             AND start_date <= CURRENT_DATE
             RETURNING id`
        );

        // 2. End active leases whose end date has arrived
        const ended = await client.query(
            `UPDATE leases
             SET
                status = 'ended',
                updated_at = NOW()
             WHERE status = 'active'
             AND end_date IS NOT NULL
             AND end_date <= CURRENT_DATE
             RETURNING id`
        );

        await client.query("COMMIT");

        console.log(
            `Lease lifecycle update completed. ` +
            `Activated: ${activated.rowCount}, ` +
            `Ended: ${ended.rowCount}`
        );

        return {
            activated: activated.rowCount,
            ended: ended.rowCount,
        };

    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Lease lifecycle update failed:",
            error.message
        );

        throw error;

    } finally {
        client.release();
    }
}

module.exports = { updateLeaseStatuses };
