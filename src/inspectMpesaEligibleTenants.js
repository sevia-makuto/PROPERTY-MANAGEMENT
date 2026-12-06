
const pool = require("./config/db");

async function inspectEligibleTenants() {
    try {
        const result = await pool.query(`
            SELECT
                pt.id AS property_tenant_id,
                tp.user_id AS tenant_user_id,
                p.property_name,
                p.town,
                u.unit_number,
                tp.phone AS registered_phone,
                pt.status AS association_status,
                l.status AS lease_status,
                l.start_date,
                l.end_date
            FROM property_tenants pt
            JOIN tenant_profiles tp
                ON tp.id = pt.tenant_id
            JOIN properties p
                ON p.id = pt.property_id
            JOIN leases l
                ON l.property_tenant_id = pt.id
                AND l.tenant_id = pt.tenant_id
                AND l.property_id = pt.property_id
            JOIN units u
                ON u.id = l.unit_id
                AND u.property_id = p.id
            WHERE pt.status = 'active'
              AND p.is_active = TRUE
              AND l.status = 'active'
              AND l.start_date <= CURRENT_DATE
              AND (l.end_date IS NULL OR l.end_date > CURRENT_DATE)
              AND u.status = 'active'
            ORDER BY p.property_name, u.unit_number
        `);

        console.log("\nEligible M-Pesa test tenants:");
        console.table(result.rows);

        console.log("\nNumber of eligible tenants:", result.rowCount);

    } catch (error) {
        console.error("Inspection failed:", error.message);
    } finally {
        await pool.end();
    }
}

inspectEligibleTenants();
