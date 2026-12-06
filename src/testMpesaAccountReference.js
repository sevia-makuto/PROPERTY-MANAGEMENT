
function createAccountReference(transactionId) {
    const reference = String(transactionId)
        .replace(/-/g, "")
        .slice(0, 12)
        .toUpperCase();

    if (!/^[A-F0-9]{12}$/.test(reference)) {
        throw new Error(
            "Could not generate a valid M-Pesa account reference."
        );
    }

    return reference;
}

const testIds = [
    "4cb4d112-8f98-47ee-8a6f-5f88489150db",
    "a8563336-35d0-4786-b20b-634f11a895a6",
    "6f843bc3-3f6a-4c14-81d5-dbdb28942a91",
];

console.log("\nM-Pesa Account Reference Tests:");

for (const id of testIds) {
    const reference = createAccountReference(id);

    console.log({
        transactionId: id,
        accountReference: reference,
        length: reference.length,
        valid: /^[A-F0-9]{12}$/.test(reference),
    });
}
