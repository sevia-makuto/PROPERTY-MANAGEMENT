
const pool = require("../config/db");

/**
 * Convert a PostgreSQL date into YYYY-MM-DD
 * without shifting the calendar date because of timezone conversion.
 */
function toDateString(value) {
    if (value instanceof Date) {
        const year = value.getFullYear();
        const month = String(value.getMonth() + 1).padStart(2, "0");
        const day = String(value.getDate()).padStart(2, "0");

        return `${year}-${month}-${day}`;
    }

    return String(value).slice(0, 10);
}

/**
 * Convert YYYY-MM-DD into a UTC Date.
 */
function parseDate(value) {
    const [year, month, day] = value.split("-").map(Number);

    return new Date(Date.UTC(year, month - 1, day));
}

/**
 * Format a UTC Date as YYYY-MM-DD.
 */
function formatDate(date) {
    return date.toISOString().slice(0, 10);
}

function daysBetween(startDate, endDate) {
    const millisecondsPerDay = 24 * 60 * 60 * 1000;

    return Math.round(
        (parseDate(endDate) - parseDate(startDate)) /
        millisecondsPerDay
    );
}

function getMonthStart(date) {
    const parsed = parseDate(date);

    return formatDate(
        new Date(
            Date.UTC(
                parsed.getUTCFullYear(),
                parsed.getUTCMonth(),
                1
            )
        )
    );
}

function getNextMonthStart(date) {
    const parsed = parseDate(date);

    return formatDate(
        new Date(
            Date.UTC(
                parsed.getUTCFullYear(),
                parsed.getUTCMonth() + 1,
                1
            )
        )
    );
}

function laterDate(first, second) {
    return first > second ? first : second;
}

function earlierDate(first, second) {
    return first < second ? first : second;
}

function calculateProratedRent(monthlyRent, chargeableDays, daysInMonth) {
    const amount =
        Number(monthlyRent) * chargeableDays / daysInMonth;

    return (
        Math.round((amount + Number.EPSILON) * 100) / 100
    ).toFixed(2);
}

async function generateRentChargesForActiveLeases() {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const dateResult = await client.query(
            "SELECT CURRENT_DATE AS today"
        );

        const today = toDateString(dateResult.rows[0].today);

        const leaseResult = await client.query(
            `
            SELECT
                l.id AS lease_id,
                l.start_date,
                l.end_date,
                l.monthly_rent,
                pt.id AS property_tenant_id,
                p.rent_grace_period_days
            FROM leases l
            JOIN units u
                ON u.id = l.unit_id
            JOIN properties p
                ON p.id = u.property_id
            JOIN property_tenants pt
                ON pt.tenant_id = l.tenant_id
               AND pt.property_id = p.id
            WHERE l.status = 'active'
              AND pt.status = 'active'
              AND p.is_active = TRUE
            FOR UPDATE OF l, pt
            `
        );

        let generatedCount = 0;
        let skippedCount = 0;

        for (const lease of leaseResult.rows) {
            const leaseStart = toDateString(lease.start_date);

            const leaseEnd = lease.end_date
                ? toDateString(lease.end_date)
                : null;

            const monthlyRent = Number(lease.monthly_rent);

            if (leaseStart > today) {
                continue;
            }

            let monthCursor = getMonthStart(leaseStart);

            while (monthCursor <= today) {
                const nextMonth = getNextMonthStart(monthCursor);

                const periodStart = laterDate(
                    monthCursor,
                    leaseStart
                );

                let periodEnd = nextMonth;

                if (leaseEnd) {
                    periodEnd = earlierDate(
                        periodEnd,
                        leaseEnd
                    );
                }

                if (periodStart < periodEnd) {
                    const chargeableDays = daysBetween(
                        periodStart,
                        periodEnd
                    );

                    const daysInMonth = daysBetween(
                        monthCursor,
                        nextMonth
                    );

                    const amountDue = calculateProratedRent(
                        monthlyRent,
                        chargeableDays,
                        daysInMonth
                    );

                    const dueDate = periodStart;

                    const insertResult = await client.query(
                        `
                        INSERT INTO rent_charges (
                            lease_id,
                            property_tenant_id,
                            period_start,
                            period_end,
                            amount_due,
                            due_date,
                            grace_period_days
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7)
                        ON CONFLICT (
                            lease_id,
                            period_start,
                            period_end
                        )
                        DO NOTHING
                        RETURNING id
                        `,
                        [
                            lease.lease_id,
                            lease.property_tenant_id,
                            periodStart,
                            periodEnd,
                            amountDue,
                            dueDate,
                            lease.rent_grace_period_days
                        ]
                    );

                    if (insertResult.rowCount > 0) {
                        generatedCount++;
                    } else {
                        skippedCount++;
                    }
                }

                monthCursor = nextMonth;
            }
        }

        await client.query("COMMIT");

        return {
            success: true,
            message: "Rent charge generation completed.",
            generatedCount,
            skippedCount
        };

    } catch (error) {
        await client.query("ROLLBACK");

        console.error("Rent charge generation failed:", error);

        throw error;

    } finally {
        client.release();
    }
}

module.exports = {
    generateRentChargesForActiveLeases
};
