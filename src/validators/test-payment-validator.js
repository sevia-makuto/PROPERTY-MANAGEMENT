
const { recordPaymentSchema } = require("./src/validators/paymentValidators");

const validPayment = {
    property_tenant_id: "543b875b-5113-49b7-8f92-40d15e4d4d45",
    amount: 9000,
    payment_method: "cash",
    payment_reference: "CASH-001",
};

const invalidPayment = {
    property_tenant_id: "invalid-id",
    amount: -500,
    payment_method: "bitcoin",
};

console.log("TEST 1: Valid payment");

const validResult = recordPaymentSchema.safeParse(validPayment);

console.log(validResult.success);
console.log(validResult.data);

console.log("\nTEST 2: Invalid payment");

const invalidResult = recordPaymentSchema.safeParse(invalidPayment);

console.log(invalidResult.success);
console.log(invalidResult.error?.issues);
